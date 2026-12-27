import Anthropic from "@anthropic-ai/sdk";
import { Agent, setGlobalDispatcher } from "undici";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Dream } from "../src/dream/dream.ts";
import { counts } from "../src/dream/lint.ts";
import { FolderMemory } from "../src/dream/memory-dir.ts";
import { AnthropicModel } from "../src/models/anthropic.ts";
import type { Model } from "../src/ports.ts";
import { DATA, Ledger, loadVault } from "./lib.ts";

// Builds agent memory for a vault from its document list, without touching the
// folder the documents are read from. Memory goes to eval/.data/dream/<name>/.
//
//   node eval/dream.ts --name my-vault --list <docs.json> --root <folder> [--budget 30] [--concurrency 4] [--lint] [--skip-run]
//
// <docs.json> is the vault's document list ({ docs: [{ id, title, path, updated_at }] }).
// A second run reads only documents that changed, or that failed or were left
// unread when the budget ran out.

const { values } = parseArgs({
  options: { name: { type: "string" }, list: { type: "string" }, root: { type: "string" }, budget: { type: "string" }, concurrency: { type: "string" }, lint: { type: "boolean" }, "skip-run": { type: "boolean" } },
});
if (!values.name || !values.list || !values.root) throw new Error("Give --name, --list and --root.");
const budget = Number(values.budget ?? "30");

const { source, found, missing } = await loadVault(values.list, values.root);

const out = join(DATA, "dream", values.name);
await mkdir(out, { recursive: true });
const ledger = new Ledger(join(out, "usage.json"));
// A write call can think for over five minutes before its first byte. Node's fetch
// drops a body that quiet, so the timeouts are lifted; the SDK's own timeout still holds.
setGlobalDispatcher(new Agent({ bodyTimeout: 0, headersTimeout: 0 }));
const claude = new AnthropicModel({ client: new Anthropic({ maxRetries: 10 }), onUsage: ledger.record });

// Past the budget, new documents are left unread for the next run. Pages already being written, and organizing, still run.
const model: Model = {
  complete: (request) => {
    if (request.task === "extract" && ledger.spent() >= budget) throw new Error(`budget of $${budget} reached`);
    const started = Date.now();
    // A failed call's cause goes to stderr: the SDK's "Connection error." alone does not say what broke.
    return claude.complete(request).catch((e: Error & { cause?: Error & { code?: string; cause?: Error & { code?: string } } }) => {
      console.error(`[${request.task} failed after ${Math.round((Date.now() - started) / 1000)}s] ${e.message} | ${e.cause?.message ?? ""} ${e.cause?.code ?? ""} ${e.cause?.cause?.code ?? e.cause?.cause?.message ?? ""}`);
      throw e;
    });
  },
};

const dream = new Dream({
  model,
  memory: new FolderMemory(out),
  concurrency: Number(values.concurrency ?? "4"),
  onDoc: (e) => {
    ledger.save();
    console.log(`${e.done}/${e.total} ${e.title}: ${e.error ? `not read (${e.error})` : `wrote ${e.pages.join(", ") || "nothing"}${e.dropped ? `, dropped ${e.dropped} uncited lines` : ""}`}, $${ledger.spent().toFixed(2)} so far`);
  },
});
console.log(`${found} of ${found + missing.length} documents on disk. Memory goes to ${out}.`);
if (!values["skip-run"]) {
  const r = await dream.run(source);
  ledger.save();
  console.log(
    `\nRead ${r.read} (${r.unchanged} unchanged, ${r.failed.length} not read). Wrote ${r.written} pages (${r.created} new), dropped ${r.dropped} uncited lines.`,
    `\n${r.pages} pages, ${r.merges} merges, ${r.splits} splits, ${r.archived} put away, ${r.renames} renames. _index.md is ${r.indexChars} characters.`,
  );
}
if (values.lint) {
  const l = await dream.lint();
  ledger.save();
  console.log(
    `\nLint: ${counts(l)}. ${l.dropped} links dropped, their line is not on the page.`,
  );
}
console.log(`\nThis run cost $${ledger.spent().toFixed(2)}.`);
