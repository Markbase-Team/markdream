import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TOOLS } from "../src/agent/prompt.ts";
import { ClaudeCodeAgentModel, ModelAnswerError, type ModelUsage } from "../src/index.ts";

// Claude Code is a small program here. It asks our server for the tools and
// calls them the way the real one does, over HTTP, as each message tells it.

/** A program that runs `body` for each message it is sent, with `text` (the message), `rpc`, `say` and `use` (a call's usage) at hand. */
async function program(body: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "fake-claude-")), "claude");
  await writeFile(path, `#!${process.execPath}
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
const { url } = JSON.parse(require("fs").readFileSync(after("--mcp-config"), "utf8")).mcpServers.vault;
const post = (body, to = url, method = "POST") => fetch(to, { method, ...(method === "POST" && { body: JSON.stringify(body) }) });
const rpc = async (method, params) => (await (await post({ jsonrpc: "2.0", id: 1, method, params })).json()).result;
const call = (name, input) => rpc("tools/call", { name, arguments: input });
const say = (v) => console.log(JSON.stringify(v));
const use = (out) => { say({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100 } } } }); say({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: out } } }); };
const rest = (more = {}) => say({ type: "result", is_error: false, ...more });
require("readline").createInterface({ input: process.stdin }).on("line", async (line) => { const text = JSON.parse(line).message.content; ${body} });
`);
  await chmod(path, 0o755);
  return path;
}

test("gives it the tools and no others, and passes on what it calls and what that answers", async (t) => {
  const command = await program(`
    if (text === "again") { use(7); return rest(); }
    const hello = await rpc("initialize", { protocolVersion: "x" });
    const plain = await rpc("initialize");
    const news = (await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status;
    const wrong = [(await post({}, url + "x")).status, (await post({}, url, "GET")).status];
    const { tools } = await rpc("tools/list");
    const other = await rpc("ping");
    use(5);
    const both = await Promise.all([call("read", { args, hello, plain, news, wrong, tools, other, cwd: process.cwd() }), call("list")]);
    use(6);
    await call("done", { both });
    rest();`);
  const used: ModelUsage[] = [];
  const chat = new ClaudeCodeAgentModel({ command, onUsage: (u) => used.push(u) }).open("Be exact.", TOOLS);
  t.after(() => chat.close());
  const first = chat.atMost("The documents.")!;
  // Two calls made at once arrive in either order.
  const calls = await chat.send("The documents.");
  const [list, read] = ["list", "read"].map((name) => calls.find((c) => c.name === name));
  assert.deepEqual([calls.length, list!.input], [2, {}]);
  const seen = read!.input as { args: string[]; hello: object; plain: object; news: number; wrong: number[]; tools: { name: string; annotations: object }[]; other: object; cwd: string };
  const after = (flag: string) => seen.args[seen.args.indexOf(flag) + 1];
  assert.deepEqual([after("--tools"), after("--setting-sources"), after("--system-prompt"), after("--model"), after("--allowedTools")], ["", "", "Be exact.", "claude-sonnet-5-6", "mcp__vault"]);
  for (const flag of ["-p", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(seen.args.includes(flag), flag);
  assert.ok(!seen.args.some((a) => a.includes("The documents.") || a.includes("127.0.0.1")));
  assert.deepEqual([seen.hello, seen.plain].map((h) => (h as { protocolVersion: string }).protocolVersion), ["x", "2025-06-18"]);
  assert.deepEqual([seen.news, seen.wrong, seen.other], [202, [404, 405], {}]);
  assert.deepEqual(seen.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.deepEqual(seen.tools.find((t) => t.name === "read")!.annotations, { readOnlyHint: true });

  const [done] = await chat.send([{ id: read!.id, text: "words" }, { id: list!.id, text: "no", refused: true }]);
  assert.deepEqual(done!.input, { both: [{ content: [{ type: "text", text: "words" }], isError: false }, { content: [{ type: "text", text: "no" }], isError: true }] });
  assert.deepEqual(await chat.send([{ id: done!.id, text: "Good." }]), []);
  // The conversation goes on when it is told something more.
  assert.deepEqual(await chat.send("again"), []);
  assert.deepEqual(used.map((u) => [u.task, u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens]), [5, 6, 7].map((out) => ["agent", 10, out, 100, 0]));
  // What was said is known by now, and it is less than was feared.
  assert.ok(chat.atMost("again")! < first);
  assert.equal(chat.long!(), false);
  chat.close();
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(readdir(seen.cwd));
});

test("says why it could not go on", async () => {
  const failing = async (body: string) => new ClaudeCodeAgentModel({ command: await program(body), model: "claude-opus-5-6" }).open("s", TOOLS);
  for (const [body, why] of [
    [`rest({ is_error: true, result: "You are out of usage." });`, /Claude Code: You are out of usage\./],
    [`say({ type: "result", is_error: true });`, /Claude Code: the request failed\./],
    [`console.error("not signed in"); process.exit(1);`, /stopped \(exit 1\)\. not signed in$/],
  ] as const) {
    const chat = await failing(body);
    await assert.rejects(chat.send("x"), why);
    chat.close();
  }
  const declined = await failing(`rest({ stop_reason: "refusal" });`);
  await assert.rejects(declined.send("x"), ModelAnswerError);
  declined.close();
});

test("says when there is no Claude Code, and closes one that never began", async () => {
  const chat = new ClaudeCodeAgentModel({ command: "no-such-claude" }).open("s", TOOLS);
  await assert.rejects(chat.send("x"), /was not found: there is no "no-such-claude"/);
  chat.close();
  const locked = join(await mkdtemp(join(tmpdir(), "fake-claude-")), "claude");
  await writeFile(locked, "");
  const refused = new ClaudeCodeAgentModel({ command: locked }).open("s", TOOLS);
  await assert.rejects(refused.send("x"), /EACCES/);
  refused.close();
  new ClaudeCodeAgentModel().open("s", TOOLS).close();
});
