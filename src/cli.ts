#!/usr/bin/env node
import { stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { Check } from "./check/check.ts";
import { formatDisagreements } from "./check/report.ts";
import { Dream } from "./dream/dream.ts";
import { counts } from "./dream/lint.ts";
import { FolderMemory } from "./dream/memory-dir.ts";
import { AnthropicModel, type ModelUsage } from "./models/anthropic.ts";
import { ClaudeCodeAgentModel } from "./models/claude-code-agent.ts";
import { ClaudeCodeModel } from "./models/claude-code.ts";
import { compatibleAgent } from "./models/compatible-agent.ts";
import { costOf } from "./models/prices.ts";
import type { AgentModel, Model } from "./ports.ts";
import { AnthropicAgentModel } from "./models/anthropic-agent.ts";
import { FolderSource } from "./sources/files.ts";
import { AGENT_STATE_FILE, FINDINGS_FILE, FolderVault } from "./sources/folder-vault.ts";

const HELP = `markdream: agent memory from your team's documents, and where those documents disagree.

Usage
  markdream <folder>         Build agent memory from the markdown in a folder, or in an Obsidian vault.
                             An agent reads what changed, writes topic pages whose every line cites its
                             passage, an _index.md to read at session start, and _findings.md: where
                             documents disagree
  markdream check [folder]   Only find where the documents in a folder contradict each other
  markdream dream [folder]   Build memory in fixed steps instead of with an agent

None of them changes your documents. All read only what changed since the last run.

Options for a folder
  --out <dir>         Where memory is written (default: <folder>/_agents). It needs a folder of its own
  --limit <dollars>   The most it may spend this time (default: 5). What it does not get to waits for
                      the next run
  --exclude <path>    A folder or file it must not read. Can be given more than once

Options for check
  --json              Print JSON instead of text
  --strict            Exit with code 1 when any disagreement is found (for CI)
  --max-pairs <n>     Stop after comparing about n pairs of documents; the rest wait for the next run

Options for dream
  --out <dir>         As above
  --index-budget <n>  Most characters in _index.md (default: 6000)
  --lint              After filing, check the whole memory and write _lint.md: topics with no page,
                      missing links, stale citations. Links are put right on the pages

The model is Claude. Sign in with \`ant auth login\` or set ANTHROPIC_API_KEY. Or add
--claude-code to use the Claude Code on this computer, as it is signed in.
MARKDREAM_AGENT_MODEL picks another model for the agent, and MARKDREAM_EXTRACT_MODEL and
MARKDREAM_JUDGE_MODEL for dream and check. MARKDREAM_AGENT_URL has the agent use another company's model,
or one on this computer: the address of an API like OpenAI's, with MARKDREAM_AGENT_KEY and
MARKDREAM_AGENT_PRICE, the dollars for a million tokens in and out, such as 0.6,2.2.`;

type MakeModel = (onUsage?: (usage: ModelUsage) => void) => Model;

/** Claude through the API, or through the Claude Code on this computer. */
function modelMaker(claudeCode: boolean): MakeModel {
  const models = { extractModel: process.env.MARKDREAM_EXTRACT_MODEL, judgeModel: process.env.MARKDREAM_JUDGE_MODEL };
  return (onUsage) => (claudeCode ? new ClaudeCodeModel({ ...models, onUsage }) : new AnthropicModel({ ...models, onUsage }));
}

type MakeAgent = (onUsage: (usage: ModelUsage) => void) => AgentModel;

/** Claude at work with tools, through the same two, or another model behind an address of its own. */
function agentMaker(claudeCode: boolean): MakeAgent {
  const { MARKDREAM_AGENT_MODEL: model, MARKDREAM_AGENT_URL: url, MARKDREAM_AGENT_KEY: key, MARKDREAM_AGENT_PRICE: price } = process.env;
  if (url && !claudeCode) {
    if (!model) throw new Error("Set MARKDREAM_AGENT_MODEL to the model to use at MARKDREAM_AGENT_URL.");
    return (onUsage) => compatibleAgent({ model, url, key, price: price ?? "", onUsage });
  }
  return (onUsage) => new (claudeCode ? ClaudeCodeAgentModel : AnthropicAgentModel)({ onUsage, ...(model && { model }) });
}

/** A limit in dollars. One that is not a number must not mean no limit. */
function dollars(name: string, value: string): number {
  const n = Number(value);
  if (!(n > 0)) throw new Error(`${name} must be a number of dollars above 0.`);
  return n;
}

function wholeNumber(name: string, value: string | undefined, least: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < least) throw new Error(`--${name} takes a whole number, ${least} or more.`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      "max-pairs": { type: "string" },
      out: { type: "string" },
      "index-budget": { type: "string" },
      lint: { type: "boolean", default: false },
      limit: { type: "string" },
      exclude: { type: "string", multiple: true },
      "claude-code": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, arg] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  const steps = command === "dream" || command === "check";
  if (steps) {
    // They read every document, so one that was to be left out must not get this far.
    if (values.limit !== undefined || values.exclude) throw new Error(`--limit and --exclude do not go with ${command}.`);
    const claude = modelMaker(values["claude-code"]);
    const folder = resolve(arg ?? ".");
    if (command === "dream") return dream(claude, folder, values.out, wholeNumber("index-budget", values["index-budget"], 1), values.lint);
    return check(claude, folder, wholeNumber("max-pairs", values["max-pairs"], 1), values.json, values.strict);
  }
  const folder = resolve(command);
  if (arg !== undefined || !(await stat(folder).catch(() => null))?.isDirectory()) throw new Error(`There is no folder ${arg === undefined ? folder : `"${command} ${arg}"`}. Run markdream --help.`);
  for (const name of ["index-budget", "lint", "json", "strict", "max-pairs"] as const) if (values[name]) throw new Error(`--${name} does not go with a folder alone. Run markdream --help.`);
  return agentDream(agentMaker(values["claude-code"]), folder, values.out, dollars("--limit", values.limit ?? "5"), values.exclude ?? []);
}

/** Compare the documents in a folder. What it knows between runs is kept in `<folder>/.markdream/`. */
async function check(claude: MakeModel, folder: string, maxPairs: number | undefined, json: boolean, strict: boolean): Promise<number> {
  const engine = new Check({
    model: claude(),
    state: new FolderMemory(join(folder, ".markdream")),
    maxPairs,
    onDoc: (e) => console.error(`${e.done}/${e.total} ${e.title}: ${e.error ? `failed (${e.error})` : `compared with ${e.pairs}, found ${e.found}`}`),
  });
  const r = await engine.run(new FolderSource(folder));
  // Memory the dream built here says where a page rests on a passage another document disagrees with.
  await new Dream({ model: claude(), memory: new FolderMemory(join(folder, "_agents")) }).mark([...r.disagreements, ...r.upcoming]);
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    const left = [r.failed.length ? `${r.failed.length} failed` : "", r.waiting.length ? `${r.waiting.length} wait for the next run (--max-pairs)` : ""].filter(Boolean);
    console.log(`Checked ${r.checked} documents (${[`${r.unchanged} unchanged`, ...left].join(", ")}), compared ${r.pairs} pairs.\n\n${formatDisagreements(r.disagreements, r.upcoming)}`);
  }
  return r.failed.length || (strict && r.disagreements.length) ? 1 : 0;
}

/** Build or update agent memory from a folder. The memory folder is left out of what is read. */
async function dream(claude: MakeModel, folder: string, out: string | undefined, indexBudget: number | undefined, withLint: boolean): Promise<number> {
  const memoryRoot = resolve(out ?? join(folder, "_agents"));
  const memory = new FolderMemory(memoryRoot);
  // The fixed steps would read what --exclude kept from the agent.
  if ((await memory.read(AGENT_STATE_FILE)) !== null) throw new Error("An agent made this memory. Give dream a folder of its own with --out.");
  const inside = relative(folder, memoryRoot);
  const skip = inside && !inside.startsWith("..") ? `${inside.split(sep).join("/")}/` : null;
  const engine = new Dream({
    model: claude(),
    memory,
    indexBudget,
    onDoc: (e) => console.log(`${e.done}/${e.total} ${e.title}: ${e.error ? `failed (${e.error})` : e.pages.length ? `wrote ${e.pages.join(", ")}` : "nothing to file"}`),
  });
  const r = await engine.run(new FolderSource(folder, { ignore: (id) => skip !== null && id.startsWith(skip) }));
  console.log(
    `\nRead ${r.read} documents (${r.unchanged} unchanged${r.failed.length ? `, ${r.failed.length} failed` : ""}). Wrote ${r.written} pages (${r.created} new), dropped ${r.dropped} uncited lines. ${r.pages} pages, ${r.merges} merges, ${r.splits} splits, ${r.archived} put away, ${r.renames} renames.\nRead ${join(memoryRoot, "_index.md")} (${r.indexChars} characters) at the start of each session.`,
  );
  if (withLint) {
    const l = await engine.lint();
    console.log(
      `Lint: ${counts(l)}. See ${join(memoryRoot, "_lint.md")}.`,
    );
  }
  return r.failed.length ? 1 : 0;
}

/** Let an agent build or update memory from a folder. Told to stop, it finishes the document it is on and saves what it has. */
async function agentDream(agent: MakeAgent, folder: string, out: string | undefined, limit: number, exclude: string[]): Promise<number> {
  const memoryRoot = resolve(out ?? join(folder, "_agents"));
  let spent = 0;
  let stopping = false;
  const stop = () => {
    stopping = true;
    console.error("Stopping: finishing the document in progress.");
  };
  // Once each: asked again, it ends at once, and the next run saves what this one had.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, stop);
  const r = await new FolderVault(folder, { out: memoryRoot, exclude }).dream({
    model: agent((usage) => void (spent += costOf(usage) ?? Infinity)),
    limit,
    spent: () => spent,
    stopping: () => stopping,
    onProgress: (done, total) => console.log(`${done} of ${total} documents, $${spent.toFixed(2)}`),
  });
  for (const f of r.failed) console.error(`${f.id}: ${f.error}`);
  for (const slug of r.left) console.error(`${slug}.md was changed during the run, so it was left as it is.`);
  if (r.endedBy) console.log(`${r.endedBy === "limit" ? `It reached the limit of $${limit}.` : "The model stopped answering."} Run it again to go on with the rest.`);
  const nothing = r.done.length + r.failed.length === 0 && !r.endedBy;
  console.log(`\n${nothing ? "Nothing changed since the last dream." : `Through with ${r.done.length} documents, for $${spent.toFixed(2)}.`} ${r.live} pages, ${r.pages.length} changed.\nRead ${join(memoryRoot, "_index.md")} at the start of each session.`);
  if (r.open) console.log(`Documents disagree in ${r.open} places: see ${join(memoryRoot, FINDINGS_FILE)}.`);
  return r.failed.length || r.endedBy === "model" ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: Error) => {
    console.error(`markdream: ${error.message}`);
    process.exit(2);
  },
);
