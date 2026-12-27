import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pageSlugOf } from "../src/dream/dream.ts";
import { citationsOf, parsePage, stubTarget, type Page } from "../src/dream/page.ts";
import { FolderMemory } from "../src/dream/memory-dir.ts";
import { linesOf } from "../src/markdown.ts";
import { DATA, type EvalFlag } from "./lib.ts";

// How much of what the whole-document check found shows up in memory built by
// the dream.
//
//   node eval/dream-score.ts --name my-vault [--vault my-vault]
//
// --vault names the vault the flags come from, when the memory has another name.
//
// For each flag in eval/.data/vaults/<name>/flags.json, against the memory in
// eval/.data/dream/<name>/:
//   cited      both flagged passages are cited somewhere in memory
//   together   both are cited on the same page, so an agent reading it sees both
//   tied       one line cites both documents: the dream wrote the two down as related
// Lint disagreements that match no flag are listed too: new candidates, true
// or false, for a person to judge. Those between documents the check never
// tested (done.json) are outside what the flags can say anything about.

const { values } = parseArgs({ options: { name: { type: "string" }, vault: { type: "string" } } });
if (!values.name) throw new Error("Give --name.");
const vault = join(DATA, "vaults", values.vault ?? values.name);
const flags = JSON.parse(await readFile(join(vault, "flags.json"), "utf8")) as EvalFlag[];
const memory = new FolderMemory(join(DATA, "dream", values.name));

const pages: Page[] = [];
for (const path of await memory.list()) {
  const slug = pageSlugOf(path);
  const text = slug ? await memory.read(path) : null;
  if (slug && text !== null && stubTarget(text) === null) pages.push(parsePage(slug, text));
}

/** Two quotes name the same passage when one holds the other, or most of their characters' trigrams match. */
const norm = (t: string) => t.replace(/[*`_>#]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
const grams = (t: string) => new Set(Array.from({ length: Math.max(0, t.length - 2) }, (_, i) => t.slice(i, i + 3)));
function samePassage(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const gx = grams(x);
  const gy = grams(y);
  const shared = [...gx].filter((g) => gy.has(g)).length;
  return shared / Math.min(gx.size, gy.size) >= 0.6;
}

interface Cited { page: string; line: string; docId: string; quote: string }
const cited: Cited[] = pages.flatMap((p) => linesOf(p.body).flatMap((line) => citationsOf(line).map((c) => ({ page: p.slug, line, docId: c.docId, quote: c.quote }))));
const where = (docId: string, quote: string) => cited.filter((c) => c.docId === docId && samePassage(c.quote, quote));

const rows = flags.map((f) => {
  const a = where(f.testDoc, f.testQuote);
  const b = where(f.otherDoc, f.otherQuote);
  const together = a.some((x) => b.some((y) => y.page === x.page));
  const tied = pages.some((p) => linesOf(p.body).some((l) => {
    const docs = new Set(citationsOf(l).map((c) => c.docId));
    return docs.has(f.testDoc) && docs.has(f.otherDoc);
  }));
  return { f, cited: a.length > 0 && b.length > 0, oneCited: a.length > 0 || b.length > 0, together, tied };
});

const count = (kind: EvalFlag["kind"] | null, test: (r: (typeof rows)[number]) => boolean) => rows.filter((r) => (kind === null || r.f.kind === kind) && test(r)).length;
const line = (label: string, test: (r: (typeof rows)[number]) => boolean) =>
  `${label.padEnd(44)} ${String(count(null, test)).padStart(3)} / ${rows.length}   outdated ${count("outdated", test)} / ${count("outdated", () => true)}   conflict ${count("conflict", test)} / ${count("conflict", () => true)}`;

console.log(`Memory: ${pages.length} pages, ${cited.length} citations.\n`);
console.log(line("At least one flagged passage cited", (r) => r.oneCited));
console.log(line("Both flagged passages cited", (r) => r.cited));
console.log(line("Both on the same page (an agent sees both)", (r) => r.together));
console.log(line("One line cites both documents", (r) => r.tied));

console.log("\nPer flag:");
for (const r of rows) {
  const marks = [r.oneCited ? "cited1" : "", r.cited ? "cited2" : "", r.together ? "same page" : "", r.tied ? "one line" : ""].filter(Boolean).join(", ") || "nowhere";
  console.log(`- ${r.f.kind.padEnd(8)} ${marks.padEnd(48)} ${r.f.reason.slice(0, 110)}`);
}

if (!existsSync(join(DATA, "dream", values.name))) console.log("No memory yet: run eval/dream.ts first.");
