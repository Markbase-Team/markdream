import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { Check } from "../src/check/check.ts";
import { formatDisagreements } from "../src/check/report.ts";
import { FolderMemory } from "../src/dream/memory-dir.ts";
import { AnthropicModel } from "../src/models/anthropic.ts";
import type { Model } from "../src/ports.ts";
import { asJson, DATA, Ledger, loadVault } from "./lib.ts";

// Runs the whole-document check on a vault, without touching the folder its
// documents are read from. Everything goes to eval/.data/check/<name>/.
//
//   node eval/scan.ts --name my-vault --list <docs.json> --root <folder> [--budget 60]
//
// A second run reads only documents that changed, or that failed or were left
// unread when the budget ran out.

const { values } = parseArgs({
  options: { name: { type: "string" }, list: { type: "string" }, root: { type: "string" }, budget: { type: "string" } },
});
if (!values.name || !values.list || !values.root) throw new Error("Give --name, --list and --root.");
const budget = Number(values.budget ?? "60");

const { source, found, missing } = await loadVault(values.list, values.root);
console.log(`${found} documents${missing.length ? `, ${missing.length} not on disk: ${missing.join("; ")}` : ""}.`);

const out = join(DATA, "check", values.name);
await mkdir(out, { recursive: true });
const ledger = new Ledger(join(out, "usage.json"));
const claude = new AnthropicModel({ client: new Anthropic({ maxRetries: 10 }), onUsage: ledger.record });
const model: Model = {
  complete: async (request) => {
    if (ledger.spent() >= budget) throw new Error(`budget of $${budget} reached`);
    return claude.complete(request);
  },
};

const r = await new Check({
  model,
  state: new FolderMemory(out),
  onDoc: (e) => {
    ledger.save();
    console.log(`${e.done}/${e.total} ${e.title}: ${e.error ? `not checked (${e.error})` : `${e.found} found in ${e.pairs} pairs`}, $${ledger.spent().toFixed(2)} so far`);
  },
}).run(source);
await writeFile(join(out, "disagreements.json"), asJson(r.disagreements));
await writeFile(join(out, "disagreements.txt"), `${formatDisagreements(r.disagreements)}\n`);
console.log(`\nChecked ${r.checked} (${r.unchanged} unchanged, ${r.failed.length} not checked), ${r.pairs} pairs, ${r.disagreements.length} disagreements. $${ledger.spent().toFixed(2)}. Written to ${out}.`);
