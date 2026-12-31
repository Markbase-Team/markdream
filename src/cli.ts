#!/usr/bin/env node
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import type { AgentResult } from "./agent/agent.ts";
import { Check } from "./check/check.ts";
import { formatDisagreements } from "./check/report.ts";
import { Dream } from "./dream/dream.ts";
import { counts } from "./dream/lint.ts";
import { FolderMemory } from "./dream/memory-dir.ts";
import { Keys, MARKBASE, markbaseAt } from "./markbase/account.ts";
import { connect, dreamOwnVault, vaultNamed } from "./markbase/own-dream.ts";
import { agentMaker, dollars, modelMaker, type MakeAgent, type MakeModel } from "./models/choose.ts";
import { costOf } from "./models/prices.ts";
import { FolderSource } from "./sources/files.ts";
import { AGENT_STATE_FILE, FINDINGS_FILE, FolderVault } from "./sources/folder-vault.ts";

const HELP = `markdream: agent memory from your team's documents, and where those documents disagree.

Usage
  markdream <folder>         Build agent memory from the markdown in a folder, or in an Obsidian vault.
                             An agent reads what changed, writes topic pages whose every line cites its
                             passage, an _index.md to read at session start, and _findings.md: where
                             documents disagree
  markdream markbase [vault] Look after a vault you own on markbase.so. You sign in in the browser the
                             first time. It writes no topic pages: what is out of date is corrected in
                             the document, as a change you can reject, and one index says where to look
  markdream check [folder]   Only find where the documents in a folder contradict each other
  markdream dream [folder]   Build memory in fixed steps instead of with an agent

None of them changes the documents in a folder. All read only what changed since the last run.

Options for a folder
  --out <dir>         Where memory is written (default: <folder>/_agents). It needs a folder of its own
  --limit <dollars>   The most it may spend this time (default: 5). What it does not get to waits for
                      the next run
  --exclude <path>    A folder or file it must not read. Can be given more than once

Options for markbase
  --limit <dollars>   As above
  --at <address>      A Markbase of your own (default: https://markbase.so)
  --sign-out          Forget the key this computer has. Revoke it in Markbase, under API keys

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
MARKDREAM_AGENT_MODEL picks another model for the agent, MARKDREAM_AGENT_CHECK_MODEL one of its own
to judge what documents disagree on, and MARKDREAM_EXTRACT_MODEL and MARKDREAM_JUDGE_MODEL for dream and check. MARKDREAM_AGENT_URL has the agent use another company's model,
or one on this computer: the address of an API like OpenAI's, with MARKDREAM_AGENT_KEY and
MARKDREAM_AGENT_PRICE, the dollars for a million tokens in and out, such as 0.6,2.2.`;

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
      at: { type: "string" },
      "sign-out": { type: "boolean", default: false },
      "claude-code": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, arg] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  if (command !== "markbase" && (values.at !== undefined || values["sign-out"])) throw new Error("--at and --sign-out go with markbase. Run markdream --help.");
  const steps = command === "dream" || command === "check";
  if (steps) {
    // They read every document, so one that was to be left out must not get this far.
    if (values.limit !== undefined || values.exclude) throw new Error(`--limit and --exclude do not go with ${command}.`);
    const claude = modelMaker(values["claude-code"], process.env);
    const folder = resolve(arg ?? ".");
    if (command === "dream") return dream(claude, folder, values.out, wholeNumber("index-budget", values["index-budget"], 1), values.lint);
    return check(claude, folder, wholeNumber("max-pairs", values["max-pairs"], 1), values.json, values.strict);
  }
  if (command === "markbase") {
    for (const name of ["index-budget", "lint", "json", "strict", "max-pairs", "out", "exclude"] as const) if (values[name]) throw new Error(`--${name} does not go with markbase. Run markdream --help.`);
    if (positionals.length > 2) throw new Error("Put the vault's name in quotes.");
    const base = markbaseAt(values.at ?? MARKBASE);
    if (values["sign-out"]) return signOut(base);
    return markbaseDream(agentMaker(values["claude-code"], process.env), base, arg, dollars("--limit", values.limit ?? "5"));
  }
  const folder = resolve(command);
  if (arg !== undefined || !(await stat(folder).catch(() => null))?.isDirectory()) throw new Error(`There is no folder ${arg === undefined ? folder : `"${command} ${arg}"`}. Run markdream --help.`);
  for (const name of ["index-budget", "lint", "json", "strict", "max-pairs"] as const) if (values[name]) throw new Error(`--${name} does not go with a folder alone. Run markdream --help.`);
  return agentDream(agentMaker(values["claude-code"], process.env), folder, values.out, dollars("--limit", values.limit ?? "5"), values.exclude ?? []);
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
  const run = running(agent, limit);
  const r = await new FolderVault(folder, { out: memoryRoot, exclude }).dream(run);
  for (const f of r.failed) console.error(`${f.id}: ${f.error}`);
  for (const slug of r.left) console.error(`${slug}.md was changed during the run, so it was left as it is.`);
  sayWhyItEnded(r, limit);
  const nothing = r.done.length + r.failed.length === 0 && !r.endedBy;
  console.log(`\n${nothing ? "Nothing changed since the last dream." : `Through with ${r.done.length} documents, for $${run.spent().toFixed(2)}.`} ${r.live} pages, ${r.pages.length} changed.\nRead ${join(memoryRoot, "_index.md")} at the start of each session.`);
  if (r.open) console.log(`Documents disagree in ${r.open} places: see ${join(memoryRoot, FINDINGS_FILE)}.`);
  return r.failed.length || r.endedBy === "model" ? 1 : 0;
}

/** What every run of the agent has: its model, its limit, what it costs, and Ctrl+C. */
function running(agent: MakeAgent, limit: number) {
  let spent = 0;
  let stopping = false;
  const stop = () => {
    stopping = true;
    console.error("Stopping: finishing the document in progress.");
  };
  // Once each: asked again, it ends at once, and the next run saves what this one had.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, stop);
  return {
    model: agent((usage) => void (spent += costOf(usage) ?? Infinity)),
    limit,
    spent: () => spent,
    stopping: () => stopping,
    onProgress: (done: number, total: number) => console.log(`${done} of ${total} documents, $${spent.toFixed(2)}`),
  };
}

function sayWhyItEnded({ endedBy }: AgentResult, limit: number) {
  if (endedBy) console.log(`${endedBy === "limit" ? `It reached the limit of $${limit}.` : "The model stopped answering."} Run it again to go on with the rest.`);
}

const n = (count: number, thing: string) => `${count} ${thing}${count === 1 ? "" : "s"}`;

/** Where this command keeps what is about the person, and not about a folder. */
const HOME = join(homedir(), ".markdream");

/** The dream of a vault in Markbase, done here. */
async function markbaseDream(agent: MakeAgent, base: string, name: string | undefined, limit: number): Promise<number> {
  const { markbase, vaults } = await connect(new Keys(HOME), {
    base,
    open: (url) => {
      console.log(`Sign in to Markbase in your browser. If it did not open, go to:\n${url}\n`);
      openPage(url);
    },
  });
  const vault = vaultNamed(vaults, name);
  console.log(`Dreaming over ${vault.name}. Stop it with Ctrl+C: what it has done by then is saved.`);
  const { result, cost, saved } = await dreamOwnVault({ ...running(agent, limit), markbase, vault, folder: join(HOME, "runs"), onOffline: () => console.error("The connection was lost. What is done is kept, and it goes on when the connection is back.") });
  for (const f of result.failed) console.error(`${f.id}: ${f.error}`);
  sayWhyItEnded(result, limit);
  if (result.done.length + result.failed.length === 0 && !result.endedBy) console.log("Nothing changed since the last dream.");
  else {
    const { pages, documents, findings } = saved.changes;
    console.log(`\nThrough with ${n(result.read, "document")}, for $${cost.toFixed(2)}. ${n(pages.length, "page")} changed, ${n(documents.length, "document")} corrected, ${n(findings.length, "new finding")}.`);
    for (const d of documents) console.log(`  Corrected ${d.title}. Accept or reject it at ${base}/dashboard/documents/${d.id}`);
  }
  console.log(`See the vault at ${base}/dashboard/documents?vault=${vault.id}`);
  return result.failed.length || result.endedBy === "model" ? 1 : 0;
}

async function signOut(base: string): Promise<number> {
  await new Keys(HOME).set(base, null);
  console.log(`This computer has no key for ${base} any more. To end the key itself, revoke it in Markbase, under API keys.`);
  return 0;
}

/** Open a page in the person's browser. The address is printed too, for where there is none. */
function openPage(url: string) {
  const [program, ...args] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"];
  spawn(program!, [...args, url], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: Error) => {
    console.error(`markdream: ${error.message}`);
    process.exit(2);
  },
);
