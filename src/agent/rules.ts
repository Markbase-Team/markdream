import { anchorOf } from "../anchor.ts";
import { citationsOf, currentLines, lineKey, lineKeys, type Citation } from "../dream/page.ts";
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

/** What of a page would be lost if it went and only `into` stayed: passages that still hold, and a person's lines. */
export function lostWithout(body: string, into: string, textsOf: TextsOf): string[] {
  const there = lineKeys(into);
  const cited = new Set(citationsOf(into).map((c) => JSON.stringify([c.docId, c.quote])));
  const held = currentLines(body).filter((l) => citationsOf(l).some((c) => says(textsOf(c.docId).now, c) && !cited.has(JSON.stringify([c.docId, c.quote]))));
  return [...held.map(lineKey), ...uncitedLines(body).filter((l) => !there.has(l))];
}
