import { anchorOf } from "../anchor.ts";
import { citationsOf, currentLines, idIn, lineKey, lineKeys, linkOf, withoutCitations, type Citation } from "../dream/page.ts";
import { linesOf } from "../markdown.ts";

// What code holds the agent to, whatever it was told or read. A page says
// only what a document says, by a passage that is really in it, and a page
// loses nothing a person wrote on it.

/** The texts of a document a line may cite. `now` is null when it may not be read, or is gone. `before` are older ones that were read, for History. */
export interface CitedTexts {
  now: string | null;
  before: readonly string[];
}

export type TextsOf = (docId: string) => CitedTexts;

/** The most a page may say: lines, and characters of its own words. Pages that grow without end are read by nobody. */
export const PAGE_LINES = 40;
const PAGE_CHARS = 4000;
/** The most lines of the page a reader starts at, and characters of one, without its links. */
export const START_LINES = 15;

/** And of an index with no pages beside it, which leads to every document alone. */
export const INDEX_LINES = 30;
const START_CHARS = 120;
/** The most topics that are said to be in no document. */
export const MISSING = 3;

const HEADING = /^#{1,6}\s/;
const WAITING = /^\s*(?:[-*]\s)?\s*Not accepted yet: the (?:(?:line|\d+ lines) below|next (?:sentence|\d+ sentences))\.\s*$/;

/** A page's text without the notes code adds to it, which are made anew on every change. */
export const withoutNotes = (body: string) => linesOf(body).filter((l) => !WAITING.test(l)).join("\n");

/** Only leads to what comes after it ("Limits:"), so it says no fact a line could rest on. */
const isLabel = (quote: string) => /[:：][\s*_]*$/.test(quote);

/** Only names other pages ("See also: [[gpu-fleet]], [[backups]]"), so there is nothing in it to cite. */
const isLinks = (key: string) => /^(?:[-*]\s+)?(?:see(?: also)?:?\s+)?\[\[[a-z0-9-]+\]\](?:,\s*\[\[[a-z0-9-]+\]\])*\.?$/i.test(key);

const says = (text: string | null, c: Citation) => text !== null && anchorOf(text, c.quote) !== null;

/** Why a line keeps a page from being saved: for the model, and in a few words with nothing of a document, for a log. */
export interface Problem {
  why: string;
  text: string;
}

/** Why a page may not become `next`, a reason a line, or none. `was`: what it says now. `persons`: lines that a person wrote on this or another page, which may move here with a merge. */
export function problemsOf(next: string, was: string, persons: ReadonlySet<string>, textsOf: TextsOf): Problem[] {
  const before = lineKeys(was);
  const current = new Set(currentLines(next).map(lineKey));
  const problems: Problem[] = [];
  for (const line of linesOf(next)) {
    const key = lineKey(line);
    if (!key || HEADING.test(key) || isLinks(key) || before.has(key) || persons.has(key)) continue;
    const cites = citationsOf(line);
    if (cites.length === 0) {
      problems.push({ why: "no citation", text: `This line has no citation: ${key}` });
      continue;
    }
    for (const c of cites) {
      const { now, before: old } = textsOf(c.docId);
      if (isLabel(c.quote)) {
        problems.push({ why: "quote is only a label", text: `"${c.quote}" only leads to what comes after it. Quote the passage that says the fact: ${key}` });
        continue;
      }
      if (says(now, c)) continue;
      if (old.some((t) => says(t, c))) {
        if (current.has(key)) problems.push({ why: "quote only in an older version", text: `${c.docId} does not say "${c.quote}" any more, so only a line under History may cite it: ${key}` });
      } else if (now === null && old.length === 0) problems.push({ why: "no such document", text: `There is no document ${c.docId} that you can read, so copy its id again: ${key}` });
      else problems.push({ why: "quote not in its document", text: `"${c.quote}" is not in document ${c.docId}, character for character: ${key}` });
    }
  }
  const kept = lineKeys(next);
  for (const line of uncitedLines(was)) if (!kept.has(line)) problems.push({ why: "a person's line left out", text: `A person wrote this line, so it stays: ${line}` });
  return problems;
}

/** The lines of a page that say something and cite nothing. The dream writes none, so a person did. */
export function uncitedLines(body: string): string[] {
  return linesOf(withoutNotes(body)).map(lineKey).filter((l) => l && !HEADING.test(l) && !isLinks(l) && citationsOf(l).length === 0);
}

/** The lines a page says now whose passage is not in its document any more. */
export function staleLines(body: string, textsOf: TextsOf): string[] {
  return currentLines(body).filter((l) => citationsOf(l).some((c) => !says(textsOf(c.docId).now, c))).map(lineKey);
}

/** The lines a page says now that rest only on passages found to be out of date. */
export function overtakenLines(body: string, isOld: (c: Citation) => boolean): string[] {
  return currentLines(body).filter((l) => citationsOf(l).length > 0 && citationsOf(l).every(isOld)).map(lineKey);
}

/** A page with other words for some of its lines, or none, and without the headings that are left with nothing under them. */
export function rewritten(body: string, instead: ReadonlyMap<string, string | null>): string {
  const said = lineKeys(body);
  const lines = linesOf(withoutNotes(body)).flatMap((line) => {
    const next = instead.get(lineKey(line));
    if (next === undefined) return [line];
    // Several lines may have rested on one thing.
    if (next === null || said.has(next)) return [];
    said.add(next);
    return [/^\s*(?:[-*]\s+)?/.exec(line)![0] + next];
  });
  const kept: string[] = [];
  // From the end: a heading stays when it is above something that is said, or above a heading of a lower level that is.
  let level = 0;
  for (const line of lines.reverse()) {
    const depth = /^(#{1,6})\s/.exec(line)?.[1]!.length;
    if (depth !== undefined && depth >= level) continue;
    if (depth !== undefined) level = depth;
    else if (line.trim() && !isLinks(lineKey(line))) level = 7;
    kept.unshift(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The lines of a page that rest on a passage which still holds, and which `left` does not cite. */
export function lostWithout(body: string, left: string, textsOf: TextsOf): string[] {
  const cited = citationsOf(left);
  return currentLines(body).filter((l) => citationsOf(l).some((c) => says(textsOf(c.docId).now, c) && !cited.some((o) => o.docId === c.docId && o.quote.includes(c.quote)))).map(lineKey);
}

/** The lines with a source that a page no longer has word for word, or has only under History. */
export function changedLines(was: string, next: string): string[] {
  const [there, now] = [lineKeys(next), lineKeys(...currentLines(next))];
  const current = lineKeys(...currentLines(was));
  return linesOf(was).map(lineKey).filter((l) => citationsOf(l).length > 0 && !(current.has(l) ? now : there).has(l));
}

/** The lines a person wrote on a page that the other one does not have. */
export function lostWithoutPerson(body: string, into: string): string[] {
  const there = lineKeys(into);
  return uncitedLines(body).filter((l) => !there.has(l));
}

/** How long a page is, without the lines a person wrote on it. */
function sizeOf(body: string): { lines: number; chars: number } {
  const persons = new Set(uncitedLines(body));
  const lines = linesOf(withoutNotes(body)).map(lineKey).filter((l) => l && !persons.has(l) && !isLinks(l));
  return { lines: lines.length, chars: withoutCitations(lines.join("\n")).length };
}

/** Whether a page is longer than one may be. */
export const isTooLong = (body: string) => sizeOf(body).lines > PAGE_LINES || sizeOf(body).chars > PAGE_CHARS;

/** Whether a page would be too long, and no shorter than it was. */
export function growsTooLong(next: string, was: string): boolean {
  const [now, before] = [sizeOf(next), sizeOf(was)];
  return isTooLong(next) && (now.lines >= before.lines || now.chars >= before.chars);
}

/** The documents that what a page says now rests on, each with how many of its lines do, most first. */
export function sourcesOf(body: string): { docId: string; lines: number }[] {
  const counts = new Map<string, number>();
  for (const line of currentLines(body)) for (const id of new Set(citationsOf(line).map((c) => c.docId))) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts].map(([docId, lines]) => ({ docId, lines })).sort((a, b) => b.lines - a.lines);
}

/** Where a name of a page leads now: to another page, to the one document that says what it said, or nowhere. */
export type LeadsTo = { slug: string } | { docId: string; title: string } | null;

const PAGE_LINK = /\[\[([a-z0-9-]+)(?:\|([^\]\n]*))?\]\]/gi;
const DOC_LINK = /\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g;

export const docLink = (docId: string, title: string) => `[${title.replace(/[[\]]/g, "")}](${linkOf(docId)})`;

/** The names of pages a text links to. */
export const pageLinksOf = (text: string) => [...text.matchAll(PAGE_LINK)].map((m) => m[1]!);

/** A page with its links to pages that are gone put right. `leads` gives undefined for a page that is there. */
export function relinked(body: string, leads: (slug: string) => LeadsTo | undefined): string {
  return linesOf(body)
    .flatMap((line) => {
      if (!pageLinksOf(line).some((slug) => leads(slug) !== undefined)) return [line];
      if (isLinks(lineKey(line))) {
        const left = pageLinksOf(line).flatMap((slug) => {
          const to = leads(slug);
          return to === undefined ? [slug] : to && "slug" in to ? [to.slug] : [];
        });
        return left.length ? [`See also: ${[...new Set(left)].map((slug) => `[[${slug}]]`).join(", ")}`] : [];
      }
      return [
        line.replace(PAGE_LINK, (link, slug: string, label?: string) => {
          const to = leads(slug);
          return to === undefined ? link : to && "slug" in to ? `[[${to.slug}]]` : (label ?? to?.title ?? slug);
        }),
      ];
    })
    .join("\n");
}

/** What is wrong with the lines a reader starts at, or null. `opens`: whether a document can be read. */
export function startProblem(lines: readonly string[], isPage: (slug: string) => boolean, opens: (docId: string) => boolean, most = START_LINES): string | null {
  if (lines.length > most) return `At most ${most} lines: leave out what is needed least.`;
  for (const line of lines) {
    const [pages, docs] = [pageLinksOf(line), docsIn(line)];
    if (!/^- /.test(line) || pages.length + docs.length === 0) return `Each line is a bullet with a page as [[its name]] or a document as [title](id): ${line}`;
    const gone = pages.find((slug) => !isPage(slug)) ?? docs.find((id) => !opens(id));
    if (gone !== undefined) return `There is no page or document ${gone}: ${line}`;
    if (line.replace(PAGE_LINK, "").replace(DOC_LINK, "").length > START_CHARS) return `A topic in a few words, and no more: ${line}`;
  }
  return null;
}

const FOR_ALL = /\b(?:every(?:one|body|where)?|all|any(?:one|body)?|each|nobody|no one)\b|每个|每一|所有|全部|任何|一律/i;

/** The lines that say something holds without exception: it is easily read out of a sentence that did not think of one. */
export const linesForAll = (body: string): string[] => currentLines(body).filter((l) => citationsOf(l).length > 0 && FOR_ALL.test(withoutCitations(l)));

const MARK = / \((?:partly )?out of date\)(?=[,.;]|\s|$)/g;

/** A line of an index as it was written, without what `marked` said. */
export const unmarked = (line: string) => line.replace(MARK, "");

/** A line of an index that says of each document it leads to when all or a part of it is out of date. */
export const marked = (line: string, stale: (docId: string) => "all" | "part" | null): string =>
  unmarked(line).replace(DOC_LINK, (link, _title: string, to: string) => {
    const how = stale(idIn(to));
    return how === null ? link : `${link} (${how === "all" ? "" : "partly "}out of date)`;
  });

/** What is wrong with the topics that no document answers, or null. */
export function missingProblem(topics: readonly string[]): string | null {
  if (topics.length > MISSING) return `At most ${MISSING} topics in missing: the ones searched for most.`;
  const bad = topics.find((t) => t.length > START_CHARS || /[\r\n[\]<>]/.test(t));
  return bad === undefined ? null : `A topic in missing is a few plain words, with no link: ${bad}`;
}

/** The documents a line links to, by id. */
export const docsIn = (line: string) => [...line.matchAll(DOC_LINK)].map((m) => idIn(m[2]!));

/** The lines a reader starts at, as they hold now: a page that is gone gives way to where it went, and one that is not named is added. */
export function startNow(lines: readonly string[], live: readonly { slug: string; title: string }[], leads: (slug: string) => LeadsTo | undefined, opens: (docId: string) => boolean): string[] {
  const kept = lines.flatMap((line) => {
    const next = line.replace(PAGE_LINK, (link, slug: string) => {
      const to = leads(slug);
      return to === undefined ? link : to === null ? "" : "slug" in to ? `[[${to.slug}]]` : docLink(to.docId, to.title);
    });
    const docs = docsIn(next);
    return pageLinksOf(next).length + docs.length > 0 && docs.every(opens) ? [next] : [];
  });
  const named = new Set(kept.flatMap(pageLinksOf));
  return [...new Set([...kept, ...live.filter((p) => !named.has(p.slug)).map((p) => `- ${p.title}: [[${p.slug}]]`)])];
}
