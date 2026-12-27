import type { DisagreementSide, Doc, TextAnchor } from "./types.ts";

// Text anchors: find a quote in a document. A quote the model gives that is
// not in the text makes no anchor, so nothing is ever reported on words a
// document does not contain.

const CONTEXT = 32;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const lineAt = (text: string, offset: number) => text.slice(0, offset).split("\n").length;

/** The passage at `from`, `length` characters long. */
export function anchorAt(text: string, from: number, length: number): TextAnchor {
  const end = from + length;
  return { exact: text.slice(from, end), prefix: text.slice(Math.max(0, from - CONTEXT), from), suffix: text.slice(end, end + CONTEXT), line: lineAt(text, from) };
}

/** The first place `words` occur in `text`, one after the other with only `gap` between them. */
function find(text: string, words: readonly string[], gap: string, flags: string): TextAnchor | null {
  const m = words.length ? new RegExp(words.map(escape).join(gap), flags).exec(text) : null;
  return m && anchorAt(text, m.index, m[0].length);
}

/** An anchor for `quote` in `text`, whatever the spacing. Null when the text does not contain it. */
export function anchorOf(text: string, quote: string): TextAnchor | null {
  return find(text, quote.trim().split(/\s+/).filter(Boolean), "\\s+", "");
}

/**
 * `anchorOf` for a quote a model copied out of markdown: when the words are
 * not there exactly, case and markdown marks (`**`, table bars, list dashes)
 * may differ. The anchor holds the document's own words.
 */
export function looseAnchorOf(text: string, quote: string): TextAnchor | null {
  return anchorOf(text, quote) ?? find(text, quote.split(/[\s*_`>#|-]+/).filter(Boolean), "[\\s*_`>#|-]+", "i");
}

/** Every passage a side of a disagreement stands for: the one a person looks at first, then the others that say the same. */
export const passagesOf = (side: DisagreementSide): TextAnchor[] => [side.anchor, ...(side.also ?? [])];

/** Whether a document says `quote` only in a change nobody has accepted yet. */
export function isUnaccepted(doc: Pick<Doc, "text"> & { acceptedText?: string }, quote: string): boolean {
  return doc.acceptedText !== undefined && anchorOf(doc.text, quote) !== null && anchorOf(doc.acceptedText, quote) === null;
}
