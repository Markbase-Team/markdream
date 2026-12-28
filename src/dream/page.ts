import { anchorOf, passagesOf } from "../anchor.ts";
import { linesOf, splitFrontmatter } from "../markdown.ts";
import type { Disagreement, DisagreementSide } from "../types.ts";

// A memory page is a markdown file: front matter, a title, then prose the
// model writes. The file is the page: a person or another agent may edit it,
// and the next run builds on their edit. The only thing code insists on is
// that every new line cites a passage really in an anchored document.

export interface Page {
  /** Stable name and file name: lower-case words joined by hyphens. */
  slug: string;
  title: string;
  /** The area it belongs to in the index ("Infrastructure"). */
  domain: string;
  /** One sentence: what it covers and when to read it. */
  description: string;
  /** Anchored documents the page cites, by id. */
  sources: string[];
  /** ISO date of the last time the dream wrote it. */
  updated: string;
  /** The markdown under the title. */
  body: string;
  /**
   * A page a person asked for: they wrote its title and, in the description,
   * what it must cover. The dream fills it from documents but never merges,
   * renames or redescribes it, and lint reports it while no document fills it.
   */
  pinned: boolean;
  /** notes: facts grouped under headings. guide: steps in the order a person follows them. */
  kind: "notes" | "guide";
}

/** The line under every page's title: people reading the page fix the documents, not the page. */
export const SOURCE_NOTE = "> Built from the team's documents. Each line links its source. To change a line, fix the document.";

/** The slug a stub file points to, or null when the file is not a stub. */
export function stubTarget(text: string): string | null {
  const m = text.trim().match(/^MOVED TO \[\[([^\]]+)\]\]$/);
  return m ? m[1]! : null;
}

const field = (value: string | string[] | undefined) => (typeof value === "string" ? value : "");

/** A page read from its file. A file with no front matter is still a page: someone wrote it by hand. */
export function parsePage(slug: string, text: string): Page {
  const { frontmatter, body } = splitFrontmatter(text);
  const lines = linesOf(body);
  while (lines.length && !lines[0]!.trim()) lines.shift();
  const heading = lines[0]?.match(/^#\s+(.*?)\s*$/);
  if (heading) lines.shift();
  while (lines.length && !lines[0]!.trim()) lines.shift();
  if (lines[0]?.trim() === SOURCE_NOTE) lines.shift();
  const sources = frontmatter.sources;
  return {
    slug,
    title: field(frontmatter.title) || heading?.[1] || slug,
    domain: field(frontmatter.domain),
    description: field(frontmatter.description),
    sources: Array.isArray(sources) ? sources : [],
    updated: field(frontmatter.updated),
    body: lines.join("\n").trim(),
    pinned: field(frontmatter.pinned) === "true",
    kind: field(frontmatter.kind) === "guide" ? "guide" : "notes",
  };
}

/** A front matter value that reads back as itself. */
const quoted = (value: string) => `"${value.replace(/\s+/g, " ").replace(/"/g, "'").trim()}"`;

/** A page as its file. */
export function pageFile(page: Page): string {
  return [
    "---",
    `name: ${page.slug}`,
    `title: ${quoted(page.title)}`,
    `description: ${quoted(page.description)}`,
    `domain: ${quoted(page.domain || "Other")}`,
    ...(page.pinned ? ["pinned: true"] : []),
    ...(page.kind === "guide" ? ["kind: guide"] : []),
    `updated: ${page.updated}`,
    "sources:",
    ...page.sources.map((s) => `  - ${/^[\p{L}\p{N}_./][^:#"'\\]*$/u.test(s) ? s : `"${s}"`}`),
    "---",
    `# ${page.title}`,
    "",
    SOURCE_NOTE,
    "",
    page.body.trim(),
    "",
  ].join("\n");
}

/** A citation: an anchored document by id, and the exact passage the line rests on. */
export interface Citation {
  docId: string;
  quote: string;
}

// A title may hold a pair of brackets, and an id a pair of parentheses: file names do.
const CITE = /\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\(((?:[^()\n]|\([^()\n]*\))+)\)\s*:?\s*"([^"\n]+)"/g;

/** A document's id as a markdown link holds it: a file name's spaces and brackets would end the link early. */
export const linkOf = (docId: string) => docId.replace(/[%\s()<>"]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`);

/** The id a link names. One written without escapes, by a person or a careless model, is read as it is. */
export function idIn(link: string): string {
  const plain = link.trim().replace(/^<(.*)>$/, "$1");
  try {
    return decodeURIComponent(plain);
  } catch {
    return plain;
  }
}

/** Change what a page says itself, and leave the citations in it as they are. */
export function outsideCitations(text: string, change: (own: string) => string): string {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(CITE)) {
    out += change(text.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + change(text.slice(at));
}

/** Text with its citations taken out: what a page says itself, without the words it quotes. */
export const withoutCitations = (text: string) => text.replace(CITE, "");

/** The citations in a line, in order. */
export function citationsOf(line: string): Citation[] {
  return [...line.matchAll(CITE)].map((m) => ({ docId: idIn(m[1]!), quote: m[2]! }));
}

/** A line as compared between versions: spacing does not make two lines differ. */
export const lineKey = (line: string) => line.trim().replace(/\s+/g, " ");

/**
 * The texts a document may be cited from, or null when the id names no
 * document. A document's text before this run counts too, so a line that
 * moves an old value to history can still quote it.
 */
export type TextsOf = (docId: string) => readonly string[] | null;

export interface Checked {
  body: string;
  /** New lines thrown away: no citation, or a passage that is not in its document. */
  dropped: string[];
  /** Documents the kept lines cite, in order of first citation. */
  sources: string[];
}

/**
 * Keep a body's lines that are safe to keep. A line that was already on the
 * page (in `before`) stays as it is, whoever wrote it. A new line stays only
 * if it is blank, a heading, or cites at least one passage, and every passage
 * it cites is really in its document. A new heading left with nothing under it goes too.
 */
export function checkBody(body: string, before: ReadonlySet<string>, textsOf: TextsOf): Checked {
  const kept: string[] = [];
  const dropped: string[] = [];
  const sources: string[] = [];
  const cite = (line: string) => {
    for (const c of citationsOf(line)) if (textsOf(c.docId) && !sources.includes(c.docId)) sources.push(c.docId);
  };
  for (const line of linesOf(body)) {
    const key = lineKey(line);
    if (!key || /^#{1,6}\s/.test(key) || before.has(key)) {
      kept.push(line);
      cite(line);
      continue;
    }
    const cites = citationsOf(line);
    const sound = cites.length > 0 && cites.every((c) => textsOf(c.docId)?.some((t) => anchorOf(t, c.quote) !== null));
    if (sound) {
      kept.push(line);
      cite(line);
    } else {
      dropped.push(line);
    }
  }
  const filled = kept.filter((line, i) => !HEADING.test(line) || before.has(lineKey(line)) || hasContent(kept, i));
  return { body: filled.join("\n").replace(/\n{3,}/g, "\n\n").trim(), dropped, sources };
}

/** Whether anything stands under the heading at `at`, before the next heading of its level or above. */
function hasContent(lines: readonly string[], at: number): boolean {
  const level = HEADING.exec(lines[at]!)![1]!.length;
  for (const line of lines.slice(at + 1)) {
    const heading = HEADING.exec(line);
    if (heading && heading[1]!.length <= level) return false;
    if (!heading && line.trim()) return true;
  }
  return false;
}

/** The lines of a page, as compared between versions. */
export const lineKeys = (...bodies: string[]) => new Set(bodies.flatMap((b) => linesOf(b).map(lineKey)).filter(Boolean));

/** Replace links to one page with links to another, `[[old]]` and `[[old|label]]` alike. */
export function repoint(body: string, from: string, to: string): string {
  return body.replaceAll(`[[${from}]]`, `[[${to}]]`).replaceAll(`[[${from}|`, `[[${to}|`);
}

/** Headings of a page, for an outline. */
export const headingsOf = (body: string) => linesOf(body).flatMap((l) => (/^#{2,3}\s/.test(l) ? [l.replace(/^#+\s+/, "").trim()] : []));

/**
 * One change to a page, as the writer returns it. The writer names lines;
 * code makes the change, so a call costs what is new, not the whole page.
 * - add: put `line` right after the line `old`, or, with `old` empty or not
 *   on the page, at the end of the heading `section`, made if the page lacks it.
 * - replace: put `line` where `old` is; `old` moves to History.
 * - history: move `old` to History, with nothing in its place.
 */
export interface PageEdit {
  op: "add" | "replace" | "history";
  section: string;
  line: string;
  old: string;
}

export interface Applied {
  body: string;
  /** History lines code made from lines already on the page. They are as sound as the lines they came from. */
  moved: string[];
  /** Edits naming a line that is not on the page. A replace still adds its new line. */
  missed: number;
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const isHistory = (line: string) => /^#{1,6}\s+history\s*$/i.test(line.trim());

/**
 * Make a writer's edits to a page body. Lines no edit names stay exactly as
 * they are. A `summary` replaces the cited lines above the first heading,
 * the page's summary, one sentence a line so it reads as one paragraph;
 * lines a person wrote there without a citation stay below it.
 */
export function applyEdits(body: string, edits: readonly PageEdit[], today: string, summary = ""): Applied {
  const lines = body.trim() ? linesOf(body) : [];
  const fresh = summary.split("\n").map((l) => l.trim()).filter(Boolean);
  if (fresh.length) {
    let top = lines.findIndex((l) => HEADING.test(l));
    if (top === -1) top = lines.length;
    const kept = lines.slice(0, top).filter((l) => l.trim() && citationsOf(l).length === 0);
    lines.splice(0, top, ...fresh, "", ...(kept.length ? [...kept, ""] : []));
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  }
  const moved: string[] = [];
  let missed = 0;
  const find = (line: string) => {
    const key = lineKey(line);
    return key ? lines.findIndex((l) => lineKey(l) === key) : -1;
  };
  /** Where a section's own lines end: before the next heading, then back over blank lines. */
  const endOf = (at: number) => {
    let end = lines.findIndex((l, i) => i > at && HEADING.test(l));
    if (end === -1) end = lines.length;
    while (end > at + 1 && !lines[end - 1]!.trim()) end--;
    return end;
  };
  const insert = (at: number, ...added: string[]) => lines.splice(at, 0, ...added);
  const newSection = (heading: string, line: string) => {
    const history = lines.findIndex(isHistory);
    let at = history === -1 ? lines.length : history;
    while (at > 0 && !lines[at - 1]!.trim()) at--;
    insert(at, ...(at > 0 ? [""] : []), heading, line, ...(history === -1 || at < history ? [] : [""]));
  };
  const toHistory = (line: string) => {
    const entry = `- Until ${today}: ${line.trim().replace(/^[-*]\s+/, "")}`;
    moved.push(lineKey(entry));
    const at = lines.findIndex(isHistory);
    if (at === -1) newSection("## History", entry);
    else insert(endOf(at), entry);
  };
  const add = (section: string, raw: string, after = "") => {
    const line = raw.replace(/\s*\n\s*/g, " ").trim();
    if (!line || find(line) !== -1) return;
    const prev = find(after);
    if (prev !== -1) return insert(prev + 1, line);
    const name = section.trim().replace(/^#+\s*/, "") || "Notes";
    const at = lines.findIndex((l) => HEADING.exec(l)?.[2]!.trim().toLowerCase() === name.toLowerCase() && !isHistory(l));
    if (at === -1) newSection(`## ${name}`, line);
    else insert(endOf(at), line);
  };
  for (const e of edits) {
    if (e.op === "add") {
      add(e.section, e.line, e.old);
      continue;
    }
    const at = find(e.old);
    if (e.op === "replace" && at !== -1 && lineKey(e.line) === lineKey(e.old)) continue;
    if (at === -1) {
      missed++;
      if (e.op === "replace") add(e.section, e.line);
      continue;
    }
    const [old] = lines.splice(at, 1);
    if (e.op === "replace") {
      const line = e.line.replace(/\s*\n\s*/g, " ").trim();
      if (line && find(line) === -1) insert(at, line);
    }
    toHistory(old!);
  }
  return { body: lines.join("\n"), moved, missed };
}

/** A page's lines outside History, where every citation should still hold. */
export function currentLines(body: string): string[] {
  const lines: string[] = [];
  let history = false;
  for (const line of linesOf(body)) {
    if (HEADING.test(line)) history = isHistory(line);
    else if (!history) lines.push(line);
  }
  return lines;
}

/** Whether a body says anything now: a cited line outside History. */
export const saysSomething = (body: string) => currentLines(body).some((l) => citationsOf(l).length > 0);

/** Take whole sections out of a body by their headings, each with the headings under it. History stays. `taken` is empty when it has none of them. */
export function takeSections(body: string, headings: readonly string[]): { body: string; taken: string } {
  const wanted = new Set(headings.map((h) => h.replace(/^#+/, "").trim().toLowerCase()));
  const kept: string[] = [];
  const taken: string[] = [];
  /** The level of the heading being taken, or 0. */
  let level = 0;
  for (const line of linesOf(body)) {
    const heading = HEADING.exec(line);
    if (heading && (level === 0 || heading[1]!.length <= level)) level = !isHistory(line) && wanted.has(heading[2]!.trim().toLowerCase()) ? heading[1]!.length : 0;
    (level ? taken : kept).push(line);
  }
  return { body: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), taken: taken.join("\n").trim() };
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** A line that is read with the ones around it as one text: no bullet, row or quote. */
const inParagraph = (line: string) => !/^\s*(?:[-*+>|]|\d+[.)])/.test(line);

const bulletOf = (line: string) => /^\s*[-*]\s/.exec(line)?.[0] ?? "";

/** Whether a line rests on a passage a side of a disagreement stands for. */
function restsOn(line: string, side: DisagreementSide): boolean {
  const passages = passagesOf(side).map((p) => flat(p.exact));
  return citationsOf(line).some((c) => c.docId === side.docId && passages.some((p) => p.includes(flat(c.quote)) || flat(c.quote).includes(p)));
}

/**
 * The line that tells a reader the one below it is not the last word, citing
 * the other document. Markbase finds these lines by how they start, to take
 * them off when a document is made private: change both together.
 */
function markOf(d: Disagreement, other: DisagreementSide, today: string, above: string): string {
  const label = d.kind === "conflict" ? "Disputed, ask a person" : d.from && d.from > today ? `Changes on ${d.from}` : "Out of date";
  // A citation holds no double quote, so of a passage with some it takes the longest piece between them.
  const quote = flat(other.anchor.exact).split('"').reduce((a, b) => (b.length > a.length ? b : a)).trim();
  // In a paragraph the lines are read as one text, so the mark is a sentence of it. The reason names both documents: only what is out of date is pointed at.
  const what = !inParagraph(above) ? "the line below. " : label === "Out of date" ? "the next sentence. " : "";
  return `${label}: ${what}${flat(d.how).replaceAll('"', "'")} [${flat(other.title).replace(/[[\]]/g, "")}](${linkOf(other.docId)}): "${quote}"`;
}

/**
 * Say, right above every line that rests on a passage another document
 * disagrees with, what the other one says: whoever reads the line has read
 * that first, and lines are often read alone. A line that cites both sides
 * says so itself, and so does a dispute told once in its part of the page:
 * the summary, or the rest. History is left alone. `old` are the marks made
 * before, which go first: one whose disagreement was settled does not come back.
 *
 * A line that rests on a change nobody has accepted yet (`unaccepted`) says
 * that too, once for the ones that follow each other.
 */
export function markPage(body: string, found: readonly Disagreement[], old: ReadonlySet<string>, today: string, unaccepted: (c: Citation) => boolean = () => false): { body: string; marks: string[] } {
  const lines = linesOf(body).filter((l) => !old.has(lineKey(l)));
  const top = lines.findIndex((l) => HEADING.test(l));
  let past = false;
  /** The lines that count: outside History, and none in their place otherwise. */
  const current = lines.map((l) => {
    if (HEADING.test(l)) past = isHistory(l);
    return past ? "" : l;
  });
  // A passage that is out of date is not also up for debate: "ask a person" beside "out of date" says two things.
  const outdated = found.flatMap((d) => d.sides.filter((s) => s.role === "outdated" && !(d.from && d.from > today)));
  const isOutdated = (side: DisagreementSide) => outdated.some((o) => o.docId === side.docId && passagesOf(o).some((p) => p.exact.includes(side.anchor.exact) || side.anchor.exact.includes(p.exact)));
  const above = lines.map((): string[] => []);
  for (const d of found) {
    if (d.kind === "conflict" && d.sides.some(isOutdated)) continue;
    const both = current.map((l) => d.sides.every((s) => restsOn(l, s)));
    const told = (at: number) => d.kind === "conflict" && both.some((b, i) => b && i < top === at < top);
    for (const [side, other] of [d.sides, [...d.sides].reverse()] as [DisagreementSide, DisagreementSide][]) {
      if (side.role === "cause") continue;
      current.forEach((l, at) => {
        if (!both[at] && !told(at) && restsOn(l, side)) above[at]!.push(`${bulletOf(l)}${markOf(d, other, today, l)}`);
      });
    }
  }
  const waits = current.map((l) => citationsOf(l).some(unaccepted));
  waits.forEach((_, at) => {
    /** Lines in a row that wait, up to one with a mark of its own. */
    const runs = (i: number) => waits[i]! && (i === at || above[i]!.length === 0);
    if (!waits[at] || (above[at]!.length === 0 && waits[at - 1])) return;
    let end = at;
    while (end < waits.length && runs(end)) end++;
    const [first, many] = [lines[at]!, end - at];
    above[at]!.push(inParagraph(first) ? `Not accepted yet: the next ${many === 1 ? "sentence" : `${many} sentences`}.` : `${bulletOf(first)}Not accepted yet: the ${many === 1 ? "line" : `${many} lines`} below.`);
  });
  return { body: lines.flatMap((l, i) => [...above[i]!, l]).join("\n"), marks: [...new Set(above.flat().map(lineKey))] };
}
