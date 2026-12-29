import { idOf } from "../markdown.ts";
import type { Page } from "./page.ts";
import { slugOf } from "./prompts.ts";

// `_index.md`, small enough to read into every agent session.

export interface IndexStats {
  builtAt: string;
  documents: number;
  /** Lines that lead to a document which says all about a topic, so it has no page. */
  inDocuments?: readonly string[];
}

/** The first line of `_index.md`. */
export const INDEX_TITLE = "# Agent memory";

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  // Cut between words, unless one word is most of it.
  const cut = flat.slice(0, max - 2);
  const end = cut.lastIndexOf(" ");
  return `${cut.slice(0, end > max / 2 ? end : max - 3).replace(/[\s,;:]+$/, "")}...`;
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function preamble(stats: IndexStats, pages: number): string[] {
  return [
    INDEX_TITLE,
    "",
    "Read this at the start of every session. Each page below is notes on one topic, built from the team's documents. Every line cites the passage it came from.",
    "",
    "- The team's documents are anchored: they are the source of truth. Never edit one directly. When you find one wrong or out of date, mark it for a person.",
    "- Memory pages are notes for agents. Open one by its link: `[[slug]]` is the file `slug.md` next to this one.",
    "- When two documents say different things, do not pick a side: ask a person.",
    "- Memory lags the documents. Before you rely on a line that matters, read the passage it cites.",
    "",
    `Built ${stats.builtAt.slice(0, 10)} from ${plural(stats.documents, "document")}: ${plural(pages, "page")}.`,
  ];
}

const entry = (p: Page) =>
  `- [[${p.slug}]] ${oneLine(p.title, 60)}: ${oneLine(p.description || "No description yet.", 200)} (${p.pinned && !p.sources.length ? "not filled yet: no document covers it" : plural(p.sources.length, "source")})`;
/** Pages named for each domain in a split index, whatever the budget. */
const FEWEST_NAMED = 4;
const fileOf = (domain: string) => `_index/${slugOf(domain) || `domain-${idOf(domain).slice(0, 8)}`}`;
const MORE = "- More domains are listed under _index/.";

/**
 * `_index.md` and, when every page does not fit in `budget` characters, one
 * index per domain under `_index/`, the top index listing the domains. The
 * preamble is never cut: it is how an agent knows what memory is.
 */
export function renderIndex(pages: readonly Page[], stats: IndexStats, budget: number): Map<string, string> {
  const files = new Map<string, string>();
  const head = preamble(stats, pages.length);
  const inDocuments = stats.inDocuments?.length ? ["", "## In one document", "", ...stats.inDocuments] : [];
  const domains = new Map<string, Page[]>();
  for (const p of pages) domains.set(p.domain || "Other", [...(domains.get(p.domain || "Other") ?? []), p]);
  const sorted = [...domains.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, ps]) => [d, [...ps].sort((a, b) => a.slug.localeCompare(b.slug))] as const);

  const full = [...head];
  for (const [domain, ps] of sorted) full.push("", `## ${domain}`, "", ...ps.map(entry));
  full.push(...inDocuments);
  const whole = `${full.join("\n")}\n`;
  if (whole.length <= budget) {
    files.set("_index.md", whole);
    return files;
  }

  const top = [...head, "", "Too many pages to list here: each domain has its own index. Open the one your task is about.", ""];
  const fits = (lines: readonly string[]) => `${[...top, ...lines, ...inDocuments].join("\n")}\n`.length + MORE.length <= budget;
  /** One line a domain, naming at most `n` of its pages. */
  const domainLines = (n: number) =>
    sorted.map(([domain, ps]) => `- [[${fileOf(domain)}]] ${domain}: ${plural(ps.length, "page")}. ${ps.slice(0, n).map((p) => p.title).join(", ")}${ps.length > n ? ", ..." : ""}`);
  for (const [domain, ps] of sorted) files.set(`${fileOf(domain)}.md`, `# ${domain}\n\nPart of the agent memory: start at [[_index]].\n\n${ps.map(entry).join("\n")}\n`);
  // As many page titles as the budget holds: this is all an agent sees before it opens a domain.
  const most = Math.max(...sorted.map(([, ps]) => ps.length));
  let named = FEWEST_NAMED;
  while (named < most && fits(domainLines(named + 1))) named++;
  const lines = domainLines(named);
  let shown = lines.length;
  while (shown > 0 && !fits(lines.slice(0, shown))) shown--;
  top.push(...lines.slice(0, shown));
  if (shown < lines.length) top.push(MORE);
  top.push(...inDocuments);
  files.set("_index.md", `${top.join("\n")}\n`);
  return files;
}
