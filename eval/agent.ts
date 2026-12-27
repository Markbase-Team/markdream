import Anthropic from "@anthropic-ai/sdk";
import { Agent, setGlobalDispatcher } from "undici";
import { appendFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { VaultAgent } from "../src/agent/agent.ts";
import { FolderMemory } from "../src/dream/memory-dir.ts";
import { AnthropicAgentModel } from "../src/models/anthropic-agent.ts";
import type { ModelUsage } from "../src/models/anthropic.ts";
import { ClaudeCodeAgentModel } from "../src/models/claude-code-agent.ts";
import { costOf } from "../src/models/prices.ts";
import type { AgentModel } from "../src/ports.ts";
import { closest } from "../src/search.ts";
import { VaultSource, type FileEntry } from "../src/sources/vault.ts";
import type { Doc } from "../src/types.ts";
import { asJson, DATA, loadVault } from "./lib.ts";

// Lets an agent do the first run of a vault, without touching the folder the
// documents are read from. What it says and does goes to eval/.data/agent/<name>/:
// its pages, findings.json, result.json, and talk.jsonl with every request.
//
//   node eval/agent.ts --name my-vault --list <docs.json> --root <folder> --limit 8 [--model claude-sonnet-5-6] [--claude-code]
//
// With --claude-code it works through the Claude Code on this computer. The
// limit then counts what the same requests would cost through the API.
//
// Started again after it was cut off, it goes on from where it was. The limit
// is for all of it together.

const { values } = parseArgs({ options: { name: { type: "string" }, list: { type: "string" }, root: { type: "string" }, limit: { type: "string" }, model: { type: "string" }, "claude-code": { type: "boolean" } } });
const limit = Number(values.limit);
if (!values.name || !values.list || !values.root || !(limit > 0)) throw new Error("Give --name, --list, --root and --limit, the dollars it may spend.");

const { source, found, missing } = await loadVault(values.list, values.root);
const docs = new Map<string, Doc>();
for await (const d of source.list()) docs.set(d.id, d);
const out = join(DATA, "agent", values.name);
await mkdir(join(out, "pages"), { recursive: true });

// The vault, as Markbase would answer: every document changed, and no page is there yet.

const updatedAt = (d: Doc): string => String(d.updatedAt ?? "1970-01-01T00:00:00.000Z");
const entry = (d: Doc): FileEntry => ({ id: d.id, kind: "document", title: d.title ?? d.id, path: `Knowledge/${d.title ?? d.id}.md`, opens: d.text.slice(0, 300), updatedAt: updatedAt(d) });
const search = (query: string, limit: number) => closest([...docs.values()], (d) => `${d.title}\n${d.text}`, query, limit).map(entry);
const server = createServer((request, response) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const answer = (status: number, body: object) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const { pathname, searchParams } = new URL(request.url!, "http://vault");
    if (pathname === "/changes") return answer(200, { files: [...docs.values()].map((d) => ({ ...entry(d), state: "changed" })), next: null });
    if (pathname === "/pages") return answer(200, { files: [], next: null });
    if (pathname === "/search") {
      const asked = JSON.parse(Buffer.concat(chunks).toString()) as { query: string; kind?: string; limit: number };
      return answer(200, { files: asked.kind === "page" ? [] : search(asked.query, asked.limit) });
    }
    if (pathname === "/files") {
      const top = !searchParams.get("folder");
      return answer(200, { folders: top ? ["Knowledge"] : [], files: top ? [] : [...docs.values()].map(entry), next: null });
    }
    const [, , id = "", more] = pathname.split("/").map(decodeURIComponent);
    const doc = docs.get(id);
    if (!doc) return answer(404, {});
    if (more) return answer(200, { events: [{ kind: "doc.created", at: updatedAt(doc), actor: { name: "Import" }, fields: { version: 0 } }] });
    return answer(200, { id: doc.id, kind: "document", title: doc.title ?? doc.id, text: doc.text, version: "0", updatedAt: updatedAt(doc) });
  })();
});
await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// The model, with a note of everything said, and what it cost. The notes hold
// text of the documents, so they stay in eval/.data.

setGlobalDispatcher(new Agent({ bodyTimeout: 0, headersTimeout: 0 }));
const files = new FolderMemory(join(out, "state"));
const usage: ModelUsage[] = JSON.parse((await files.read("usage.json")) ?? "[]") as ModelUsage[];
const spent = () => usage.reduce((sum, u) => sum + (costOf(u) ?? Infinity), 0);
const options = {
  ...(values.model && { model: values.model }),
  onUsage: (u: ModelUsage) => {
    usage.push(u);
    writeFileSync(join(out, "state", "usage.json"), asJson(usage));
  },
};
const claude: AgentModel = values["claude-code"] ? new ClaudeCodeAgentModel(options) : new AnthropicAgentModel({ client: new Anthropic({ maxRetries: 10 }), ...options });
const note = (what: object) => appendFileSync(join(out, "talk.jsonl"), `${JSON.stringify(what)}\n`);
let conversations = 0;
const model: AgentModel = {
  open: (system, tools) => {
    const chat = claude.open(system, tools);
    const conversation = ++conversations;
    return {
      atMost: (next) => chat.atMost(next),
      close: () => chat.close(),
      send: async (next) => {
        note({ conversation, told: next });
        const calls = await chat.send(next).catch((error: Error) => {
          note({ conversation, error: error.message });
          console.error(`[conversation ${conversation}] ${error.message}`);
          throw error;
        });
        note({ conversation, calls });
        const refused = typeof next === "string" ? 0 : next.filter((a) => a.refused).length;
        console.log(`[${conversation}] ${refused ? `(${refused} refused) ` : ""}${calls.map((c) => c.name).join(", ") || "(nothing)"}, $${spent().toFixed(2)} so far`);
        return calls;
      },
    };
  },
};

await files.write("usage.json", asJson(usage));
console.log(`${found} of ${found + missing.length} documents on disk. Its work goes to ${out}.`);
const began = Date.now();
const agent = new VaultAgent({ source: new VaultSource({ url, key: "local" }, 100), model, files, limit, spent, onProgress: (done, total) => console.log(`${done} of ${total} documents`) });
const result = await agent.run();
server.close();
for (const page of result.pages) if (page.status === "live") writeFileSync(join(out, "pages", `${page.slug}.md`), `# ${page.title}\n\n${page.text}\n`);
writeFileSync(join(out, "findings.json"), asJson(result.findings));
writeFileSync(join(out, "result.json"), asJson(result));
console.log(`\nDone with ${result.done.length} documents, not with ${result.failed.length}${result.endedBy ? `, ended by the ${result.endedBy}` : ""}. ${result.pages.length} pages, ${result.findings.length} findings, ${usage.length} requests, $${spent().toFixed(2)}, ${Math.round((Date.now() - began) / 60_000)} minutes.`);
