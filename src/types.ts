// The vocabulary of Markdream. Everything here is plain data: it can be stored,
// sent over the wire, or shown to a person without a translation step.

/** A JSON value. Every answer from a model is read as one of these. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A document as a source hands it over: markdown text and who it is. */
export interface Doc {
  /** Stable id: a path for files, a row id in an app. */
  id: string;
  /** What a person calls it. Defaults to the first heading or the file name. */
  title?: string;
  text: string;
  /**
   * What `text` would say without the changes nobody has accepted yet, when it
   * has any. They are read like the rest, and what rests on them says so.
   */
  acceptedText?: string;
  /** What it said when the dream last read it, for a dream that keeps no text. */
  previousText?: string;
  /** The source's name for this text, to ask for it again once the document has changed. */
  version?: string;
  /** ISO 8601: when this text was written. Defaults to now. */
  updatedAt?: string;
}

/**
 * Where a quote sits in a text, sturdy enough to survive edits around it:
 * the exact words, a little of what comes before and after, and the line it
 * was on. Mirrors the W3C TextQuoteSelector.
 */
export interface TextAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  line: number;
}

/** conflict: nothing says which side stands. outdated: one side replaces the other. */
export type DisagreementKind = "conflict" | "outdated";

/** What a side is to its disagreement: either side of a conflict, the passage that is out of date, or the newer one. */
export type SideRole = "side" | "outdated" | "cause";

/** One side of a disagreement: the exact passage a person should look at. */
export interface DisagreementSide {
  docId: string;
  title: string;
  role: SideRole;
  anchor: TextAnchor;
  /** Every other passage of its document that says the same as this one, when there are any. A `cause` never has them. */
  also?: TextAnchor[];
  /**
   * What these exact words should say if the other side stands, to put in
   * their place. An outdated side has one, and either side of a conflict: a
   * person picks which. Left out when one new sentence would not put the
   * document right, or when it is not safe to put in place.
   */
  correction?: string;
  /** Its document says this in a change nobody has accepted yet. */
  unaccepted?: true;
}

/** Two documents that can't both be right about something. */
export interface Disagreement {
  /** The same two passages always have the same id. */
  id: string;
  kind: DisagreementKind;
  /** A short reason a person can check. */
  how: string;
  /** The day (YYYY-MM-DD) the newer side takes effect, when its document gives one. */
  from?: string;
  /** Always two, in different documents. */
  sides: DisagreementSide[];
}

/** What is wrong. */
export type FindingKind =
  | "conflict"
  | "outdated"
  | "unfilled_page"
  | "missing_page"
  | "missing_link"
  | "broken_link"
  | "orphan_page"
  | "stale_citation"
  | "unchecked_citation"
  | "mixed_page";

/** What puts it right. */
export type FindingAction = "add" | "change" | "merge" | "split" | "archive";

/** Somewhere a finding points: a document of the caller's, or a page of the dream's by its permanent id. */
export interface FindingPlace {
  in: "document" | "page";
  id: string;
  title: string;
  /** The exact passage, or null when it is the whole of it. */
  anchor: TextAnchor | null;
}

/** What a finding is about: the passage to change, or the page to merge, split or put away. */
export interface FindingTarget extends FindingPlace {
  /** What to put where the anchor is. Left out when nothing says what it should be, or it is not safe to put in place. */
  newText?: string;
  /** Its document says this in a change nobody has accepted yet. */
  unaccepted?: true;
  /** The page that has its lines now: for a merged page, and for each section a split moved. */
  into?: string;
}

/**
 * One thing the dream found, whatever found it. A target in a document is for
 * the caller to change. The dream has already done what it can to its own
 * pages (links, merges, splits and pages put away): the finding says what it
 * did, and a target's anchor is the page as it was before.
 */
export interface Finding {
  /** The same on every run that finds it. */
  id: string;
  kind: FindingKind;
  action: FindingAction;
  /** A short reason a person can check. */
  reason: string;
  /** For `add`: what the page is about, or is called. */
  title?: string;
  /** The day (YYYY-MM-DD) it holds from, when that is still to come. Nothing is to be changed before it. */
  from?: string;
  /** Empty for `add`. For a conflict, the passages of both documents: a person picks which document stands. */
  targets: FindingTarget[];
  evidence: FindingPlace[];
}
