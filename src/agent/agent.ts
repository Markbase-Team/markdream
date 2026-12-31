import { randomUUID } from "node:crypto";
import { isUpcoming, notAccepted, oneCorrectionEach, overlap, parseCompare, withAcceptance, type CheckDoc } from "../check/prompts.ts";
import { anchorOf, isUnaccepted, looseAnchorOf, passagesOf } from "../anchor.ts";
import { citationsOf, currentLines, lineKey, lineKeys, linkOf, markPage, type Citation } from "../dream/page.ts";
import { slugOf } from "../dream/prompts.ts";
import { findingOf, replacedFinding, type Replaced } from "../findings.ts";
import type { JsonObject } from "../json.ts";
import { idOf, linesOf } from "../markdown.ts";
import { inPool, StoppedError } from "../pool.ts";
import type { AgentChat, AgentModel, MemoryDir, ToolAnswer, ToolCall, ToolSpec } from "../ports.ts";
import { ModelAnswerError } from "../models/anthropic.ts";
import { schemaProblem } from "../schema.ts";
import { SourceRefusal, type FileEntry, type AgentSource, type OpenFinding, type PageEntry, type SourceFile, type TemplateEntry } from "../sources/vault.ts";
import type { Disagreement, DisagreementSide, Finding } from "../types.ts";
import { AGENT_SYSTEM, CHECK_SYSTEM, CHECK_TOOLS, INDEX_SYSTEM, INDEX_TOOLS, FILL_SYSTEM, FILL_TOOLS, FIND_SYSTEM, FIND_TOOLS, JUDGE_SYSTEM, JUDGE_TOOLS, PAGES_SYSTEM, PAGES_TOOLS, TIDY_SYSTEM, TIDY_TOOLS, TOOLS } from "./prompt.ts";
import { changedLines, docLink, docsIn, growsTooLong, INDEX_LINES, isTooLong, lostWithout, lostWithoutPerson, linesForAll, missingProblem, pageLinksOf, overtakenLines, PAGE_LINES, problemsOf, relinked, sourcesOf, staleLines, startNow, startProblem, uncitedLines, unmarked, rewritten, START_LINES, withoutNotes, type CitedTexts, type LeadsTo } from "./rules.ts";
import { asBullets, fileOf as assembled, filledIn, headOf, sectionProblem, templateOf, type Template } from "./template.ts";

// The dream as an agent. It is told which documents changed, looks at what it
// chooses, and writes its pages and what it found into the run. It changes
// nothing itself: whoever started the run saves the result.
//
// The changed documents are worked through a few at a time, each few in a
// conversation of its own, so what a run costs follows what changed and no
// conversation grows without end. What it has done so far is kept as it goes:
// a run that is cut off goes on from there, and one that reaches its spending
// limit gives what it has.
//
// Writing pages is most of the work and judging what documents disagree on the
// harder part, so the judging may have a model of its own. Then every few
// documents have three conversations: the first model reads and notes what may
// disagree, the judge is shown only those passages and rules on them, and the
// first model writes the pages and is told what was found.
//
// At the end the pages are looked at together, so that there are few and each
// is short, and it writes where a reader starts. Code sees to what must hold
// whatever the model did: no page says only what one document says.

/** Why the agent ended before it was through. */
export type EndedBy = "limit" | "model" | null;

/** A page the agent changed. */
export type AgentPage =
  | { id: string; status: "live"; slug: string; title: string; text: string; /** What it said when the run read it. Left out for a new page. */ base?: string }
  | { id: string; status: "merged" | "archived"; slug: string; title: string; into: { id: string; slug: string } | null };

/** A file it filled in from a template of a person's. */
export interface FilledPage {
  /** The page's id, as the vault gave it. */
  id: string;
  template: string;
  text: string;
  /** What it said when the run read it. Left out for a new one. */
  base?: string;
}

export interface AgentResult {
  pages: AgentPage[];
  /** Files filled in from templates that say something new. */
  filled: FilledPage[];
  /** The templates it is through with, whether or not there was anything new to say. The others wait for the next run. */
  templates: string[];
  /** What it found, and only that: one of an earlier run holds until it is in `settled`. */
  findings: Finding[];
  /** Findings of earlier runs that do not hold any more, by id. */
  settled: string[];
  /** The files on the list of changes that it is through with. The next run is told the others again. */
  done: string[];
  /** How many of them are documents that changed: the others are pages, and files that are gone. */
  read: number;
  /** Documents it tried and did not finish. */
  failed: { id: string; error: string }[];
  endedBy: EndedBy;
  /** Where a reader starts: a line for each topic, with the page or the document it is in. Empty when there is nothing to lead to. */
  start: string[];
  /** What agents searched for and no document says, a few words each. Left out when the pages were not looked at together. */
  missing?: string[];
}

/** One answer of the model, for a log. */
export interface AgentReply {
  step: "find" | "judge" | "pages" | "both" | "check" | "tidy" | "index" | "fill";
  calls: { tool: string; refused: string | null }[];
}

export interface AgentOptions {
  source: AgentSource;
  model: AgentModel;
  /** Where it keeps what it has done, until the run ends. */
  files: MemoryDir;
  /** Dollars the run may spend in all. */
  limit: number;
  /** Dollars it has spent, an earlier worker of the same run included. */
  spent: () => number;
  now?: (() => Date) | undefined;
  /** Keep topic pages too. Without it, it reports what is wrong in the documents and says where to look for what, and leaves any pages there are alone. */
  pages?: boolean;
  onProgress?: (done: number, total: number) => void;
  /** Told of each answer of the model: the tools it asked for, and why one was refused. In our words only, with nothing of a document. */
  onReply?: ((reply: AgentReply) => void) | undefined;
  /** Asked when it is through with a document. Once true, it ends with a StoppedError, and the next worker goes on from there. */
  stopping?: () => boolean;
}

/** The run cannot go on in the way it was asked for. The message is for the caller. */
export class AgentError extends Error {}

/** What it has done so far. While it is there, a run was cut off. */
export const WORK_FILE = "agent.json";
/** Changed documents in one conversation. */
const AT_ONCE = 8;
/** Of those, the ones the model reads in one conversation when a judge comes between. What it reads fills it, and a long one costs more a token. */
const READ_AT_ONCE = 4;
/** Times the model may answer in one conversation. Some ask for one thing at a time. */
const MAX_TURNS = 300;
/** Conversations in a row that may fail before the run is ended: the model is not there. */
const MAX_FAILED = 3;
/** Characters of a file that one read gives. */
const READ_CHARS = 60_000;
/** Pages named at the start of a conversation. The others are found by searching. */
const PAGES_NAMED = 200;
const MOST_FOUND = 20;
/** Documents named beside a changed one, to compare it with. */
const CLOSEST = 8;
/** Characters before and after a passage that the judge is shown. */
const AROUND = 700;
/** Documents of this run named when the pages are tidied. */
const DOCS_NAMED = 200;
/** Lines that are out of date named then. */
const OLD_NAMED = 40;
/** The part of what a run may spend that is kept for the index: without it nobody finds what the rest was read for. */
const INDEX_SHARE = 0.15;
/** And for each file to fill in, up to the most for all of them: people asked for these. */
const FILL_SHARE = 0.15;
const MOST_FILL_SHARE = 0.35;
/** A vault's index, which agents read first, for the vaults that keep it as a page. Code writes it, so the model has no page of this name. */
export const START_SLUG = "__index__";
/** And the heading its lines are under. What is above it is the vault's own. */
export const START_HEADING = "## Where to look";
/** What a model writes for the version when it means the text as it is now. */
const NO_VERSION = /^(""|''|current|latest|now|none|null|empty)$/i;
/** Tools that only look. */
const LOOKS = new Set(["list", "search", "read", "history"]);
/** How much of a page is from one document when it is said to be nearly all. */
const MOSTLY = 0.8;
/** Things out of date in one document before it is asked whether all of it is. */
const MOSTLY_OLD = 3;
/** Files read at the same time. */
const LANES = 8;

/** Do two reports speak of one line of each document? A model may quote a little more of it the second time. */
const isSamePlace = (a: Disagreement, b: Disagreement) =>
  a.kind === b.kind && a.sides.every((s) => b.sides.some((t) => t.docId === s.docId && t.role === s.role && t.anchor.line === s.anchor.line && overlap(s.anchor, t.anchor)));

/** It without the places that `own` is about. */
const withoutPlace = (d: Disagreement, own: DisagreementSide): Disagreement => ({
  ...d,
  sides: d.sides.map(({ also, ...side }) => {
    const left = side.role === "outdated" && side.docId === own.docId ? also?.filter((p) => !overlap(p, own.anchor)) : also;
    return { ...side, ...(left?.length && { also: left }) };
  }),
});

/** Two passages that may not both be right, for the judge. */
interface Note {
  id: string;
  sides: { docId: string; quote: string; also: string[] }[];
  why: string;
  ruled?: true;
}

/** Kept as it goes. */
interface Work {
  done: string[];
  failed: { id: string; error: string }[];
  pages: { [id: string]: AgentPage };
  found: Disagreement[];
  settled: string[];
  /** Whole documents that are out of date. */
  replaced: Replaced[];
  /** What it was told a disagreement is about, with the reason all reports of it have. */
  about: { [about: string]: string };
  /** The documents it was through with, to say where to look. */
  read: { id: string; title: string }[];
  /** Pages it put away because one document says what they said. */
  toDocument: { [slug: string]: { docId: string; title: string } };
  /** What it left out of the pages that were there, and why. */
  leftOut?: { page: string; lines: string[]; reason: string }[];
  start?: string[];
  missing?: string[];
  tidied?: true;
  /** Files filled in so far, by template, and the templates it is through with. */
  filled?: { [template: string]: FilledPage };
  templates?: string[];
  // Only when judging has a model of its own.
  /** Documents that were compared with the others, and what was noted. */
  compared?: string[];
  notes?: Note[];
  /** Documents whose notes were ruled on. */
  checked?: string[];
}

/** What one conversation is for. */
interface Part {
  model: AgentModel;
  system: string;
  tools: readonly ToolSpec[];
  /** The documents it is through with. */
  through: string[];
  step: AgentReply["step"];
}

/** A file being filled in. */
interface Filling {
  entry: TemplateEntry;
  template: Template;
  /** What the sections said when this conversation began, and what they say now. */
  was: string[];
  now: string[];
  /** What a person wrote under headings the template does not have. */
  others: string;
}

type ChangedDoc = (FileEntry & { state: "changed" }) | { id: string; state: "deleted" };

/** A tool does not do what it was asked. The model reads why, and tries again. `why` is for the log, so it holds nothing of a document. */
class Refusal extends Error {
  readonly why: string;
  constructor(why: string, message: string) {
    super(message);
    this.why = why;
  }
}
class LimitReached extends Error {}

const NOT_A_PAGE = "There is no page with this id. You cannot write a document: report what is wrong in it.";
const slugIn = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
/** A passage with what is around it: the headings it is under, the first row of its table, and the lines beside it. Null when the text does not have it any more. */
function around(text: string, quote: string): string | null {
  const at = anchorOf(text, quote);
  if (!at) return null;
  const lines = linesOf(text);
  const first = at.line - 1;
  const last = first + linesOf(at.exact).length - 1;
  let [start, end] = [first, last];
  for (let size = 0; start > 0 && (size += lines[start - 1]!.length) <= AROUND; ) start--;
  for (let size = 0; end < lines.length - 1 && (size += lines[end + 1]!.length) <= AROUND; ) end++;
  const above: string[] = [];
  let level = 7;
  for (let i = first - 1; i >= 0 && level > 1; i--) {
    const depth = /^(#{1,6})\s/.exec(lines[i]!)?.[1]!.length ?? 7;
    if (depth >= level) continue;
    level = depth;
    if (i < start) above.unshift(lines[i]!);
  }
  if (isRow(lines[start])) {
    let row = start;
    while (isRow(lines[row - 1])) row--;
    if (row < start) above.push(lines[row]!);
  }
  return [...above, ...(start > 0 ? ["…"] : []), ...lines.slice(start, end + 1), ...(end < lines.length - 1 ? ["…"] : [])].join("\n");
}
const isRow = (line: string | undefined) => !!line?.trimStart().startsWith("|");

const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)}…` : text);
const some = (lines: readonly string[], most: number) => [...lines.slice(0, most).map((l) => `- ${cut(l, 400)}`), ...(lines.length > most ? [`- and ${lines.length - most} more`] : [])].join("\n");

/** Asked of new lines that say something holds without exception. */
const sayForAll = (lines: readonly string[]) => (lines.length ? `\nThese lines say that something holds without exception. Look for one in the documents about it, such as a row of a table that says none, and when there is one, name those it does hold for:\n${some(lines, 10)}` : "");

/** What the checker found, for the one that writes the pages: what is open, and what is only out of date. */
function foundLines(d: Disagreement, today: string): string {
  const comes = isUpcoming(d, today);
  const stands = { side: "", outdated: comes ? `, holds until ${d.from}` : ", out of date", cause: comes ? `, holds from ${d.from}` : ", holds now" };
  const verdict = d.kind === "conflict" ? "Nothing says which stands." : comes ? "A change that is still to come." : "One replaced the other, so this is no open question.";
  return [`${d.how} ${verdict}`, ...d.sides.map((s) => `- ${s.docId}${stands[s.role]}: ${JSON.stringify(s.anchor.exact)}`)].join("\n");
}

/** A line that says what replaced a passage, in the words of whoever found it. */
function nowLine(reason: string, docId: string, title: string, passage: string): string {
  // A citation has no double quote and no line break inside.
  const quote = passage.split(/["\n]/).map((s) => s.trim()).reduce((a, b) => (b.length > a.length ? b : a));
  return `${reason.replace(/\s+/g, " ").trim()} ${docLink(docId, title)}: "${quote}"`;
}

/** What is known of an open one: whether one document replaced the other, which leaves nothing open but its correction. */
const ruledOn = ({ newer }: OpenFinding) => (newer ? ` One replaced the other, so this is no open question: ${newer === "this" ? "this document holds now, and the other one is" : "the other one holds now, and this document is"} out of date.` : "");

export class VaultAgent {
  private readonly o: AgentOptions;
  private readonly today: string;
  private work: Work = { done: [], failed: [], pages: {}, found: [], settled: [], replaced: [], about: {}, read: [], toDocument: {} };
  /** The dream's pages by id, as the vault has them. */
  private pages = new Map<string, PageEntry>();
  /** What this conversation has read: files as they are, and older texts of them. */
  private files = new Map<string, SourceFile | null>();
  private older = new Map<string, string[]>();
  /** The documents this conversation is about that the model read. */
  private seen = new Set<string>();
  private open = new Set<string>();
  /** Lines a person wrote on the pages it read. */
  private persons = new Set<string>();
  /** What was spent when the few documents at hand were begun, and the most that any few needed to be left. */
  private began = 0;
  /** What may be spent for now: the index and the files to fill in get their part, however many documents there are. */
  private most: number;
  /** Files to fill in that this run is not through with. */
  private templates: TemplateEntry[] = [];
  /** Changed documents this run had no money left to read. */
  private later: FileEntry[] = [];
  private needed = 0;
  /** The documents that changed: what the pages say from them may change too. */
  private changed = new Set<string>();
  /** Something changed that a run may read, or is gone. */
  private news = false;
  /** Agents searched the vault for something and got nothing. */
  private unfound = false;
  /** Citations it was asked about because their passage is in question: it says since whether they state that. */
  private asked = new Set<string>();
  /** The file it fills in now. */
  private filling: Filling | null = null;
  /** It was told which documents nothing leads to. */
  private askedStart = false;

  constructor(options: AgentOptions) {
    this.o = options;
    this.most = options.limit;
    this.today = (options.now?.() ?? new Date()).toISOString().slice(0, 10);
  }

  async run(): Promise<AgentResult> {
    const kept = await this.o.files.read(WORK_FILE);
    if (kept !== null) this.work = { ...this.work, ...(JSON.parse(kept) as Partial<Work>) };
    this.pages = new Map((await this.o.source.pages()).map((p) => [p.id, p]));
    this.templates = ((await this.o.source.templates?.()) ?? []).filter((t) => !this.work.templates?.includes(t.id));
    const toFill = this.o.limit * Math.min(MOST_FILL_SHARE, FILL_SHARE * this.templates.length);
    this.most = this.o.limit * (this.o.pages ? 1 : 1 - INDEX_SHARE) - toFill;
    const past = new Set([...this.work.done, ...this.work.failed.map((f) => f.id)]);
    const through = () => this.work.done.length + this.work.failed.length;
    let total = past.size;
    let failures = 0;
    let endedBy: EndedBy = null;
    for await (const part of this.o.source.changes()) {
      const left = part.filter((f) => !past.has(f.id));
      if (endedBy) {
        this.later.push(...left.flatMap((f) => (f.state === "changed" && f.kind === "document" ? [f] : [])));
        continue;
      }
      total += left.length;
      for (const f of part) this.changed.add(f.id);
      this.news ||= part.some((f) => f.state !== "refused");
      const docs = left.flatMap((f): ChangedDoc[] => (f.state === "deleted" ? [{ id: f.id, state: f.state }] : f.state === "changed" && f.kind === "document" ? [f] : []));
      // A page a person edited is as they want it. What a document said that may not be read any more, whoever keeps the pages takes off them.
      this.work.done.push(...left.filter((f) => f.kind === "page" || f.state === "refused").map((f) => f.id));
      await this.keep();
      for (let i = 0, size = AT_ONCE; i < docs.length && !endedBy; i += size) {
        if (this.o.stopping?.()) throw new StoppedError("The agent was stopped between two documents.");
        // What is cut off partway is paid for again by the next run, so as many are begun as will fit, and the rest is left to it. Half of what a few cost does not depend on how many they are.
        this.began = this.o.spent();
        const room = this.most - this.began;
        size = room >= this.needed ? AT_ONCE : Math.floor(AT_ONCE * ((2 * room) / this.needed - 1));
        if (size < 1) {
          endedBy = "limit";
          break;
        }
        this.o.onProgress?.(through(), total);
        const end = await this.workOn(docs.slice(i, i + size));
        failures = end === "model" ? failures + 1 : 0;
        if (end === "limit" || failures === MAX_FAILED) endedBy = end;
      }
      this.o.onProgress?.(through(), total);
      if (!endedBy) continue;
      if (this.o.pages || endedBy !== "limit") break;
      // The index says where these are, though not what they hold.
      const finished = new Set(this.work.done);
      this.later.push(...docs.filter((d): d is ChangedDoc & { state: "changed" } => d.state === "changed" && !finished.has(d.id)));
    }
    if (!this.o.source.over) {
      this.most = this.o.limit - toFill;
      await this.tidy(endedBy === null || (!this.o.pages && endedBy === "limit"));
      this.most = this.o.limit;
      // Documents it had no money left to read can still be searched for these.
      if (endedBy !== "model") endedBy = (await this.fillAll()) ?? endedBy;
    }
    const { found, settled, replaced, done, failed, start, missing } = this.work;
    // A person reads that a document is out of date as a whole, and not each of its passages as well.
    const whole = new Set(replaced.map((r) => r.docId));
    const passages = oneCorrectionEach(found.filter((d) => !d.sides.some((s) => whole.has(s.docId))));
    return { pages: this.changedPages(), filled: Object.values(this.work.filled ?? {}), templates: this.work.templates ?? [], findings: [...replaced.map(replacedFinding), ...passages.map((d) => findingOf(d, this.today))], settled, done, read: this.work.read.length, failed, endedBy, start: start ?? (await this.lastStart()), ...(missing && { missing }) };
  }

  /** Look at all pages together, once whatever changed was read, and leave fewer. `ask`: the model may be asked. */
  private async tidy(ask: boolean): Promise<void> {
    if (this.work.tidied || this.work.done.length === 0) return;
    this.forget();
    if (ask && this.work.read.length > 0) await this.askToTidy();
    await this.tidyByRule();
    this.work.tidied = true;
    await this.keep();
  }

  private async askToTidy(): Promise<void> {
    const { model } = this.o;
    const part: Part = { model, ...(this.o.pages ? { system: TIDY_SYSTEM, tools: TIDY_TOOLS, step: "tidy" } : { system: INDEX_SYSTEM, tools: INDEX_TOOLS, step: "index" }), through: [] };
    const chat = model.open(part.system, part.tools);
    try {
      let next: string | ToolAnswer[] = await this.toTidy();
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        const calls = await this.say(chat, next);
        if (calls.length === 0) break;
        next = await this.answers(calls, [], part);
      }
    } catch (e) {
      // Every page is whole after each change, so what was not tidied waits for the next run.
      if (!(e instanceof LimitReached) && !(e instanceof ModelAnswerError)) throw e;
    } finally {
      chat.close();
    }
  }

  /**
   * Fill in the files that people laid out, one conversation each: a new one,
   * one whose template changed, and any other when documents did. Says why it
   * ended before it was through, and then the next run is told of the rest.
   */
  private async fillAll(): Promise<EndedBy> {
    const through = (this.work.templates ??= []);
    let failures = 0;
    for (const entry of this.templates) {
      if (this.o.stopping?.()) throw new StoppedError("The agent was stopped between two files.");
      if (entry.filled === null || entry.changed || this.news) {
        const end = await this.fill(entry);
        failures = end === "model" ? failures + 1 : 0;
        if (end === "limit" || failures === MAX_FAILED) return end;
        if (end) continue;
      }
      through.push(entry.id);
      await this.keep();
    }
    return null;
  }

  private async fill(entry: TemplateEntry): Promise<EndedBy> {
    this.forget();
    const template = templateOf(entry.text);
    const { sections: before, others } = filledIn(template, this.work.filled?.[entry.id]?.text ?? entry.filled ?? "");
    const sections = before.map(asBullets);
    this.filling = { entry, template, was: sections, now: [...sections], others };
    for (const line of uncitedLines([...sections, others].join("\n"))) this.persons.add(line);
    const part: Part = { model: this.o.model, system: FILL_SYSTEM, tools: FILL_TOOLS, through: [], step: "fill" };
    const chat = part.model.open(part.system, part.tools);
    let whole = false;
    try {
      let next: string | ToolAnswer[] = await this.toFill(this.filling);
      let reminded = entry.filled !== null && !entry.changed;
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        const calls = await this.say(chat, next);
        if (calls.length > 0) {
          next = await this.answers(calls, [], part);
          continue;
        }
        if (reminded) break;
        reminded = true;
        const empty = template.sections.flatMap((s, i) => (s.open && !this.filling!.now[i] ? [i + 1] : []));
        whole = empty.length === 0;
        next = `${empty.length ? `Nothing is written for section ${empty.join(", ")}. ` : ""}Search once more, under other names and in the other languages of the documents, for what the sections ask for and the file does not say yet. Call fill where a document does say something, with the lines that are there. When there is nothing more, answer with no tool.`;
      }
      await this.keepFilled();
      return null;
    } catch (e) {
      // Every section says something, so what it had no money for was only the second look.
      if (e instanceof LimitReached) return whole ? null : "limit";
      if (!(e instanceof ModelAnswerError)) throw e;
      return "model";
    } finally {
      chat.close();
    }
  }

  /** What filling in begins with: what the file is to say, what it says, and what is new. */
  private async toFill({ entry, template, was }: Filling): Promise<string> {
    const text = template.sections.map((s, i) => `${s.heading}\n${was[i]!}`).join("\n");
    const old = await this.overtakenOn(text);
    const open = await this.disputedOn(text);
    const cited = new Set(citationsOf(text).map((c) => c.docId));
    const sections = template.sections.flatMap(({ heading, asks, open: isOpen }, i) =>
      isOpen ? [`Section ${i + 1}: ${heading.replace(/^#+\s+/, "") || entry.title}\nAsks for: ${asks || "What its heading says."}${was[i] ? `\nSays now:\n${was[i]}` : "\nSays nothing yet."}`] : [`Heading above the next ones: ${heading.replace(/^#+\s+/, "")}`],
    );
    return [
      `Today is ${this.today}.`,
      `The file: "${entry.title}", at ${entry.path}.${template.about ? ` What it is for: ${template.about}` : ""}`,
      template.forTeam
        ? "Its readers are the team, so it may say what only the team can use."
        : "Its readers may be from outside the team, who know neither it nor its documents. Leave out what only the team could follow or use: the number of a pull request, what the team pays for something itself, a spending limit it set for itself, which supplier runs something behind the product, unless a document tells customers so. Name a person only when who they are is the fact.",
      `A section has at most ${template.most} lines.`,
      ...(entry.filled === null ? ["The file is new."] : entry.changed ? ["The template may have changed since the file was filled in, so look at every section."] : []),
      ...sections,
      ...(this.work.read.length ? [`Documents read just now:\n${this.work.read.slice(0, DOCS_NAMED).map((d) => `- ${docLink(d.id, d.title)}${cited.has(d.id) ? ", which this file cites" : ""}`).join("\n")}`] : []),
      ...(this.work.replaced.length ? [`Out of date as a whole, so the file says nothing from these:\n${this.work.replaced.map((r) => `- ${r.docId}: ${r.reason}`).join("\n")}`] : []),
      ...(old.size ? [`These lines rest on passages that are out of date. Say what holds now instead:\n${[...old].slice(0, OLD_NAMED).map(([line, now]) => `- ${line}${now ? `\n  What holds now: ${now}` : ""}`).join("\n")}`] : []),
      ...(open.length ? [`These lines rest on passages that documents disagree on. Take out each that states the fact in question, and leave one that says something else:\n${open.slice(0, OLD_NAMED).map((o) => `- ${o.line}\n  In question: ${o.reason}`).join("\n")}`] : []),
    ].join("\n\n");
  }

  private async fillSection(number: number, given: string): Promise<string> {
    const { entry, template, was, now } = this.filling!;
    const at = number - 1;
    if (!template.sections[at]?.open) throw new Refusal("no such section", "There is no section of this number to write.");
    const body = asBullets(withoutNotes(given));
    const wrong = sectionProblem(body, template.most);
    if (wrong) throw new Refusal("not a section", `Nothing was saved. ${wrong}`);
    const textsOf = await this.textsFor(`${body}\n${was[at]!}`);
    // With its heading: under History a line may say what held once.
    const placed = `${template.sections[at].heading}\n\n${body}`;
    const problems = problemsOf(placed, was[at]!, this.persons, textsOf);
    if (problems.length) throw new Refusal(countOf(problems.map((p) => p.why)), `Nothing was saved.\n${some(problems.map((p) => p.text), 10)}`);
    await this.refuseInQuestion(placed, lineKeys(was[at]!));
    await this.refuseOutOfDate(placed);
    // Nor does a full section keep out what is new.
    const had = lineKeys(was[at]!);
    const fresh = linesOf(body).map(lineKey).filter((l) => l && !had.has(l));
    if (!entry.changed && sectionProblem([was[at]!, ...fresh].join("\n"), template.most) === null) {
      const gone = changedLines(was[at]!, body);
      const free = await this.mayChange(gone, textsOf);
      const held = gone.filter((l) => !free.has(l));
      if (held.length) throw new Refusal("line that still holds changed", `Nothing was saved. Nothing changed about these lines, so they stay word for word:\n${some(held, 10)}`);
    }
    now[at] = body;
    await this.keepFilled();
    const [stale, forAll] = [staleLines(placed, textsOf), linesForAll(placed).filter((l) => !had.has(lineKey(l)))];
    return `Saved.${stale.length ? `\nThe documents do not say this any more. Correct these lines:\n${some(stale, 10)}` : ""}${sayForAll(forAll)}`;
  }

  /** The file as it is now goes into the result, when it says anything new. */
  private async keepFilled(): Promise<void> {
    const { entry, template, now, others } = this.filling!;
    await this.textsFor(now.join("\n"));
    const body = this.withNotes(assembled(template, now, others));
    const head = entry.filled === null ? template.head : headOf(entry.filled);
    const text = [head, body].filter(Boolean).join("\n\n");
    const filled = (this.work.filled ??= {});
    // Nor is there a new file with nothing in it.
    if (entry.filled === null ? !body : lineKey(entry.filled) === lineKey(text)) delete filled[entry.id];
    else filled[entry.id] = { id: entry.page, template: entry.id, text, ...(entry.filled !== null && { base: entry.filled }) };
    await this.keep();
  }

  /** What tidying begins with: each page with how long it is and what it rests on, and the documents of this run. */
  private async toTidy(): Promise<string> {
    const live = this.livePages();
    await inPool(live.filter((p) => p.text === undefined), LANES, async (p) => void (await this.fileOf(p.id)));
    const pages: string[] = [];
    for (const p of live.slice(-PAGES_NAMED)) {
      const text = await this.textOfPage(p.id);
      const sources = sourcesOf(text);
      const most = isMostlyOne(sources) ? `, nearly all of it from ${sources[0]!.docId}` : "";
      pages.push(`- ${p.slug} | ${p.title} | ${p.id} | ${linesOf(text).filter((l) => l.trim()).length} lines${isTooLong(text) ? ", too long" : ""}, from ${sources.length} documents${most}`);
    }
    const old: string[] = [];
    for (const p of live) for (const [line, now] of await this.overtakenOn(await this.textOfPage(p.id))) old.push(`${p.slug}: ${line}${now ? `\n  What holds now: ${now}` : ""}`);
    const open: string[] = [];
    for (const p of live) for (const { line, reason } of await this.disputedOn(await this.textOfPage(p.id))) if (!this.asked.has(citesOf(line))) open.push(`${p.slug}: ${line}\n  In question: ${reason}`);
    const before = await this.lastStart();
    // A page is no place to look any more, and the documents it was made from have no line.
    const led = this.o.pages ? before : before.filter((l) => pageLinksOf(l).length === 0);
    const beside = led.length < before.length ? await this.ledNowhereNow(led) : [];
    // A vault may name files of its own there that are no documents.
    const opens = await this.opens(led.flatMap(docsIn));
    const start = led.filter((l) => docsIn(l).every(opens));
    const gone = new Set(this.work.replaced.map((r) => r.docId));
    const used = ((await this.o.source.used?.()) ?? []).filter((f) => !gone.has(f.id));
    const searched = (await this.o.source.searched?.()) ?? [];
    this.unfound = searched.some((s) => !s.found);
    return [
      `Today is ${this.today}.`,
      ...(this.o.pages ? [`Pages (name | title | id | how long, and from what):\n${pages.join("\n") || "(none)"}`] : []),
      `Documents read just now:\n${this.work.read.slice(0, DOCS_NAMED).map((d) => `- ${docLink(d.id, d.title)}`).join("\n")}`,
      ...(this.later.length ? [`Not read yet:\n${this.later.slice(0, DOCS_NAMED).map((d) => `- ${docLink(d.id, d.title)} begins: ${JSON.stringify(cut(d.opens, 120))}`).join("\n")}`] : []),
      ...(used.length ? [`What agents opened most, on how many days of the last month:\n${used.map((f) => `- ${docLink(f.id, f.title)}: ${f.days} days`).join("\n")}`] : []),
      ...(searched.length ? [`What agents searched for, on how many days of the last month:\n${searched.map((s) => `- ${JSON.stringify(s.words)}: ${s.days} days${s.found ? "" : ", and it gave nothing"}`).join("\n")}`] : []),
      ...(this.work.replaced.length ? [`Out of date as a whole, so lead nobody there:\n${this.work.replaced.map((r) => `- ${r.docId}: ${r.reason}`).join("\n")}`] : []),
      ...(old.length ? [`These lines rest on passages that are out of date. Say what holds now instead, in one plain line where the old one stood, from the document that says it:\n${old.slice(0, OLD_NAMED).map((l) => `- ${l}`).join("\n")}`] : []),
      ...(open.length ? [`These lines rest on passages that documents disagree on. Take out each that states the fact in question, and leave one that says something else:\n${open.slice(0, OLD_NAMED).map((l) => `- ${l}`).join("\n")}`] : []),
      ...(beside.length ? [`The index led to these through pages, which it does not name any more. Give each that someone may look for a line, or a place in one:\n${beside.join("\n")}`] : []),
      ...(start.length ? [`Where to look, as it was:\n${start.join("\n")}`] : []),
    ].join("\n\n");
  }

  /** The lines of a page that rest on what was found to be out of date, in this run or before it, each with the line that says what holds now. Of a whole document that was replaced there is none. */
  private async overtakenOn(text: string): Promise<Map<string, string | null>> {
    const { whole, onIt } = await this.outOfDate(text);
    const said = citationsOf(currentLines(text).join("\n"));
    return new Map(overtakenLines(text, (c) => whole.has(c.docId) || !!onIt(c)).map((line) => {
      const now = citationsOf(line).flatMap((c) => onIt(c)?.now ?? [])[0] ?? null;
      // The page may say it already, in better words.
      const [cite] = now === null ? [] : citationsOf(now);
      return [line, cite && !said.some((c) => c.docId === cite.docId && (anchorOf(cite.quote, c.quote) ?? anchorOf(c.quote, cite.quote))) ? now : null];
    }));
  }

  /**
   * The lines a page says now that rest on a passage of which nothing says whether it stands.
   * `sure`: the line cites all of that passage. One that cites a part, or a row of
   * a table, may say something else that is in it, and only its writer can tell.
   */
  private async disputedOn(text: string): Promise<{ line: string; reason: string; sure: boolean }[]> {
    const open = new Map<string, { passage: string; reason: string }[]>();
    const add = (id: string, passage: string, reason: string) => void open.set(id, [...(open.get(id) ?? []), { passage, reason }]);
    const gone = new Set(this.work.replaced.map((r) => r.docId));
    for (const d of this.work.found) {
      if (d.kind !== "conflict" || d.sides.some((s) => gone.has(s.docId))) continue;
      for (const side of d.sides) for (const p of passagesOf(side)) add(side.docId, p.exact, d.how);
    }
    for (const id of new Set(citationsOf(text).map((c) => c.docId))) {
      for (const f of await this.openOn(id)) if (f.newer === null && f.quote && f.other.quote && !gone.has(f.other.id)) add(id, f.quote, f.reason);
    }
    return [...new Set(currentLines(text).map(lineKey))].flatMap((line) => {
      const on = citationsOf(line).flatMap((c) =>
        (open.get(c.docId) ?? []).flatMap(({ passage, reason }) => {
          const all = anchorOf(c.quote, passage) !== null;
          return all || anchorOf(passage, c.quote) ? [{ line, reason, sure: all && !passage.includes("|") }] : [];
        }),
      );
      return on.find((o) => o.sure) ?? on[0] ?? [];
    });
  }

  /** What is known to be out of date of the documents a text cites: all of some, and passages of others. */
  private async outOfDate(text: string): Promise<{ whole: Set<string>; onIt: (c: Citation) => { passage: string; now: string | null } | undefined }> {
    const old = new Map<string, { passage: string; now: string | null }[]>();
    const whole = new Set<string>();
    const add = (id: string, passage: string, now: string | null) => void old.set(id, [...(old.get(id) ?? []), { passage, now }]);
    for (const id of new Set(citationsOf(text).map((c) => c.docId))) {
      if (await this.isReplaced(id)) whole.add(id);
      for (const f of await this.openOn(id)) {
        if (f.newer !== "other" || !f.quote) continue;
        const other = await this.fileOf(f.other.id);
        add(id, f.quote, other && anchorOf(other.text, f.other.quote) && nowLine(f.reason, other.id, other.title, f.other.quote));
      }
    }
    for (const d of this.work.found) {
      const [stale, cause] = [d.sides.find((s) => s.role === "outdated"), d.sides.find((s) => s.role === "cause")];
      if (stale && cause && !isUpcoming(d, this.today)) for (const p of passagesOf(stale)) add(stale.docId, p.exact, nowLine(d.how, cause.docId, cause.title, cause.anchor.exact));
    }
    return { whole, onIt: ({ docId, quote }) => old.get(docId)?.find((o) => anchorOf(o.passage, quote)) };
  }

  /** What holds whatever the model did: no page says what is out of date or in question, one that says only what one document says goes, and no link leads to a page that is gone. */
  private async tidyByRule(): Promise<void> {
    for (const { id, slug, title } of this.livePages()) {
      const text = await this.textOfPage(id);
      const old = await this.overtakenOn(text);
      for (const { line, sure } of await this.disputedOn(text)) if (sure) old.set(line, null);
      if (old.size === 0) continue;
      const left = rewritten(text, old);
      if (sourcesOf(left).length === 0 && uncitedLines(left).length === 0) this.drop(id, null);
      else await this.savedAs(id, slug, title, left);
    }
    for (const { id, slug } of this.livePages()) {
      const text = await this.textOfPage(id);
      const [only, ...others] = sourcesOf(text);
      // One of this run that grew from one document has given its reader nothing yet that the document does not.
      const isOne = others.length === 0 || (!this.pages.has(id) && isMostlyOne([only!, ...others]));
      const doc = only && isOne && uncitedLines(text).length === 0 ? await this.fileOf(only.docId) : null;
      if (!doc) continue;
      this.work.toDocument[slug] = { docId: doc.id, title: doc.title };
      this.drop(id, null);
    }
    const went = new Map<string, LeadsTo>(this.changedPages().flatMap((p) => (p.status === "live" ? [] : [[p.slug, p.into ? { slug: p.into.slug } : null]])));
    // One a person deleted is gone too.
    for (const p of this.pages.values()) if (p.deleted && !went.has(slugIn(p.path))) went.set(slugIn(p.path), null);
    for (const [slug, doc] of Object.entries(this.work.toDocument)) went.set(slug, doc);
    for (const p of this.livePages()) went.delete(p.slug);
    // Without pages the index leads to documents alone.
    const leads = (slug: string) => (this.o.pages ? went.get(slug) : null);
    for (const { id, slug, title } of this.livePages()) {
      const text = await this.textOfPage(id);
      const next = relinked(text, leads);
      if (next !== text) await this.savedAs(id, slug, title, next);
    }
    const lines = this.work.start ?? (await this.lastStart());
    const docs = [...lines.flatMap(docsIn), ...Object.values(this.work.toDocument).map((d) => d.docId)];
    this.work.start = startNow(lines, this.livePages(), leads, await this.opens(docs));
  }

  private async savedAs(id: string, slug: string, title: string, text: string): Promise<void> {
    this.work.pages[id] = { id, status: "live", slug, title, text, ...(this.pages.has(id) && { base: (await this.fileOf(id))!.text }) };
  }

  /** Which of these documents can be read. */
  private async opens(ids: readonly string[]): Promise<(id: string) => boolean> {
    await inPool([...new Set(ids)], LANES, async (id) => void (await this.fileOf(id)));
    return (id) => this.files.get(id)?.kind === "document";
  }

  /** Where a reader started, as the last run left it. */
  private async lastStart(): Promise<string[]> {
    if (this.o.source.start) return this.o.source.start();
    const page = [...this.pages.values()].find((p) => !p.deleted && slugIn(p.path) === START_SLUG);
    const lines = page ? linesOf((await this.fileOf(page.id))?.text ?? "") : [];
    const at = lines.indexOf(START_HEADING);
    // What stands under other headings is for a person.
    const end = lines.findIndex((l, i) => i > at && l.startsWith("## "));
    return at === -1 ? [] : lines.slice(at + 1, end === -1 ? undefined : end).filter((l) => l.startsWith("- ")).map(unmarked);
  }

  private async startPage(text: string, missing: readonly string[]): Promise<string> {
    const lines = linesOf(text).map((l) => unmarked(l).trim()).filter(Boolean);
    const live = new Set(this.livePages().map((p) => p.slug));
    const none = missing.map((m) => m.trim()).filter(Boolean);
    const problem = startProblem(lines, (slug) => live.has(slug), await this.opens(lines.flatMap(docsIn)), this.o.pages ? START_LINES : INDEX_LINES) ?? missingProblem(none);
    if (problem) throw new Refusal("not where to look", `Nothing was saved. ${problem}`);
    this.work.start = lines;
    // Nobody searched in vain: there is nothing it could rest on.
    this.work.missing = this.unfound ? none : [];
    await this.keep();
    const nowhere = this.askedStart ? [] : await this.ledNowhere(lines);
    this.askedStart = true;
    if (nowhere.length) throw new Refusal("documents nothing leads to", `The lines were saved, but ${this.o.pages ? "neither they nor a page leads" : "none of them leads"} to these documents:\n${some(nowhere, DOCS_NAMED)}\nAdd the topics someone may look for, the documents of one topic in one line, and call start_page again with all lines. Only what nobody would look for stays out.`);
    const named = new Set(lines.flatMap(pageLinksOf));
    const left = [...live].filter((slug) => !named.has(slug));
    return `Saved.${left.length ? ` These pages are not named, and are added at the end: ${left.join(", ")}.` : ""}`;
  }

  /** The documents of this run that a reader would not know of: no line names them, and no page cites them. */
  private async ledNowhere(lines: readonly string[]): Promise<string[]> {
    const led = new Set([...lines.flatMap(docsIn), ...this.work.replaced.map((r) => r.docId)]);
    for (const p of this.livePages()) for (const c of citationsOf(await this.textOfPage(p.id))) led.add(c.docId);
    return this.work.read.filter((d) => !led.has(d.id)).map((d) => docLink(d.id, d.title));
  }

  /** The other documents of the vault that no line leads to, folder by folder, as many as are named. */
  private async ledNowhereNow(lines: readonly string[]): Promise<string[]> {
    const led = new Set([...lines.flatMap(docsIn), ...this.work.read.map((d) => d.id), ...this.work.replaced.map((r) => r.docId)]);
    const found: string[] = [];
    const folders = [""];
    for (let folder = folders.shift(); folder !== undefined && found.length < DOCS_NAMED; folder = folders.shift()) {
      let after: string | null = null;
      do {
        const part: Awaited<ReturnType<AgentSource["folder"]>> = await this.o.source.folder(folder, after);
        if (after === null) // Some vaults give a folder's whole path, and some its name.
        folders.push(...part.folders.map((f) => (folder === "" || f.startsWith(`${folder}/`) ? f : `${folder}/${f}`)));
        found.push(...part.files.filter((f) => f.kind === "document" && !led.has(f.id)).map((f) => `- ${docLink(f.id, f.title)}`));
        after = part.next;
      } while (after !== null && found.length < DOCS_NAMED);
    }
    return found.slice(0, DOCS_NAMED);
  }

  /** Check a few changed documents, and bring the pages up to date with them: in one conversation, or in two when each has a model. */
  private async workOn(docs: readonly ChangedDoc[]): Promise<EndedBy> {
    const { model } = this.o;
    const { done } = this.work;
    // Without pages nothing is left to do for a deleted document: what was found in it goes with it.
    if (!this.o.pages) {
      done.push(...docs.filter((d) => d.state === "deleted").map((d) => d.id));
      docs = docs.filter((d) => d.state === "changed");
      if (!model.checker) return this.converse(docs, { model, system: CHECK_SYSTEM, tools: CHECK_TOOLS, through: done, step: "check" });
    }
    if (!model.checker) return this.converse(docs, { model, system: AGENT_SYSTEM, tools: TOOLS, through: done, step: "both" });
    const compared = (this.work.compared ??= []);
    const notes = (this.work.notes ??= []);
    const checked = (this.work.checked ??= []);
    // Of a deleted document nothing is left to compare.
    const changed = docs.filter((d) => d.state === "changed");
    let end = await this.fewAtATime(changed.filter((d) => !compared.includes(d.id) && !checked.includes(d.id)), { model, system: FIND_SYSTEM, tools: FIND_TOOLS, through: compared, step: "find" });
    if (end === "limit") return end;
    const toJudge: ChangedDoc[] = [];
    this.files = new Map();
    for (const d of changed) {
      if (!compared.includes(d.id) || checked.includes(d.id)) continue;
      if (notes.some((n) => isOpenOn(n, d.id)) || (await this.openOn(d.id)).length) toJudge.push(d);
      // There is nothing to judge, so the judge is not asked.
      else checked.push(d.id);
    }
    end = (await this.converse(toJudge, { model: model.checker, system: JUDGE_SYSTEM, tools: JUDGE_TOOLS, through: checked, step: "judge" })) ?? end;
    for (const n of notes) if (n.sides.some((s) => toJudge.some((d) => d.id === s.docId) && checked.includes(s.docId))) n.ruled = true;
    await this.keep();
    // One that could not be checked is not done, so the next run gets all of it again.
    const rest = docs.filter((d) => d.state === "deleted" || checked.includes(d.id));
    if (!this.o.pages) {
      for (const d of changed) if (checked.includes(d.id)) this.through(d);
      await this.keep();
      return end;
    }
    if (end === "limit") return end;
    return (await this.fewAtATime(rest, { model, system: PAGES_SYSTEM, tools: PAGES_TOOLS, through: done, step: "pages" })) ?? end;
  }

  /** Work through documents in conversations of a few each. */
  private async fewAtATime(docs: readonly ChangedDoc[], part: Part): Promise<EndedBy> {
    let end: EndedBy = null;
    for (let i = 0; i < docs.length && end !== "limit"; i += READ_AT_ONCE) end = (await this.converse(docs.slice(i, i + READ_AT_ONCE), part)) ?? end;
    return end;
  }

  /** Work through a few changed documents. Says why it ended before they were done, when the run may not go on for that. */
  private async converse(docs: readonly ChangedDoc[], part: Part): Promise<EndedBy> {
    if (!docs.length) return null;
    this.forget();
    // The judge is shown what it needs of each.
    this.seen = new Set(docs.filter((d) => d.state === "deleted" || part.step === "judge").map((d) => d.id));
    const left = () => docs.filter((d) => !part.through.includes(d.id));
    let error = "The dream did not finish with it.";
    let end: EndedBy = null;
    const chat = part.model.open(part.system, part.tools);
    try {
      let next: string | ToolAnswer[] = await this.opening(docs, part);
      let reminded = false;
      for (let turn = 0; turn < MAX_TURNS && left().length > 0; turn++) {
        const calls = await this.say(chat, next);
        if (calls.length > 0) {
          const before = part.through.length;
          next = await this.answers(calls, docs, part);
          if (part.through.length > before && left().length > 0) {
            if (this.o.stopping?.()) throw new StoppedError("The agent was stopped between two documents.");
            // A long conversation can cost several times as much a token: the other documents get a new one.
            if (chat.long?.()) return await this.converse(left(), part);
          }
        } else {
          this.o.onReply?.({ step: part.step, calls: [] });
          if (reminded) break;
          reminded = true;
          next = `You did not call done for ${left().map((d) => d.id).join(", ")}. Finish with them, and call done for each.`;
        }
      }
    } catch (e) {
      if (e instanceof LimitReached) return "limit";
      if (!(e instanceof ModelAnswerError)) throw e;
      error = e.message;
      end = "model";
    } finally {
      chat.close();
    }
    this.work.failed.push(...left().map((d) => ({ id: d.id, error })));
    await this.keep();
    return end;
  }

  /** A conversation begins with nothing read. */
  private forget(): void {
    this.files = new Map();
    this.older = new Map();
    this.open = new Set();
    this.persons = new Set();
  }

  /** Ask the model, unless the answer could cost more than is left. */
  private async say(chat: AgentChat, next: string | ToolAnswer[]): Promise<ToolCall[]> {
    const most = chat.atMost(next);
    if (most === null) throw new AgentError("What this model costs is not known here, so its spending cannot be limited.");
    if (this.o.spent() + most > this.most) throw new LimitReached();
    this.needed = Math.max(this.needed, this.o.spent() + most - this.began);
    return chat.send(next);
  }

  /** What a conversation begins with: the pages there are, and the documents to work through with the pages that cite them. */
  private async opening(docs: readonly ChangedDoc[], { step }: Part): Promise<string> {
    const about = (d: ChangedDoc & { state: "changed" }) => `Document "${d.title}", id ${d.id}, at ${d.path}, changed ${d.updatedAt.slice(0, 10)}\nIt begins: ${JSON.stringify(cut(d.opens, 300))}`;
    const today = `Today is ${this.today}.\n\n`;
    if (step === "find" || step === "judge" || step === "check") {
      // Of a deleted one there is nothing to compare.
      const changed = docs as readonly (ChangedDoc & { state: "changed" })[];
      if (step === "judge") return `${today}Documents that changed:\n\n${changed.map(about).join("\n\n")}\n\n${await this.toJudge(changed.map((d) => d.id))}`;
      const parts: string[] = [];
      for (const d of changed) parts.push(`${about(d)}\n${await this.closestTo(d)}`);
      return `${today}Documents that changed:\n\n${parts.join("\n\n")}`;
    }
    const live = this.livePages();
    const outline = live.length > PAGES_NAMED ? `There are ${live.length} pages. Search for the ones you need.` : live.map((p) => `- ${p.slug} | ${p.title} | ${p.id}`).join("\n") || "(none yet)";
    const changed: string[] = [];
    for (const d of docs) {
      const citing = await this.pagesCiting(d.id);
      const cited = citing.length ? `Pages that cite it: ${citing.map((p) => `${p.slug} (${p.id})`).join(", ")}` : "No page cites it.";
      changed.push(d.state === "deleted" ? `Document ${d.id} was deleted. What pages say from it is in no document any more, so it moves to History or goes.\n${cited}` : `${about(d)}\n${await this.closestTo(d)}\n${cited}`);
    }
    const disagree = this.o.model.checker ? this.work.found.filter((f) => f.sides.some((s) => docs.some((d) => d.id === s.docId))) : [];
    const whole = this.work.replaced.filter((r) => docs.some((d) => d.id === r.docId || d.id === r.by.docId));
    const outOfDate: string[] = [];
    for (const r of whole) outOfDate.push(`- ${r.docId}: ${r.reason} Document ${r.by.docId} holds now.${named(await this.pagesCiting(r.docId))}`);
    const replaced = outOfDate.length ? `\n\nOut of date as a whole. Pages say nothing from these any more:\n${outOfDate.join("\n")}` : "";
    const found = disagree.length ? `\n\nWhat was found to disagree:\n\n${disagree.map((d) => foundLines(d, this.today)).join("\n\n")}` : "";
    return `${today}Pages (name | title | id):\n${outline}\n\nDocuments that changed:\n\n${changed.join("\n\n")}${replaced}${found}`;
  }

  /** The documents most like a changed one: the same facts may be in them, and its topic may be spread over them. */
  private async closestTo({ id, title }: FileEntry): Promise<string> {
    const near = (await this.o.source.search(title, "document", CLOSEST + 1)).filter((f) => f.id !== id).slice(0, CLOSEST);
    return `Closest to it: ${near.map((f) => `${JSON.stringify(f.title)} (${f.id})`).join(", ") || "nothing"}`;
  }

  /** What there is to rule on about some documents: what was noted, what is open, and what was reported already. */
  private async toJudge(ids: readonly string[]): Promise<string> {
    const notes = this.work.notes!.filter((n) => ids.some((id) => isOpenOn(n, id)));
    const open = new Map<string, { reason: string; sides: Note["sides"] }>();
    for (const id of ids) {
      for (const f of await this.openOn(id)) {
        this.open.add(f.id);
        open.set(f.id, { reason: f.reason, sides: [{ docId: id, quote: f.quote, also: [] }, { docId: f.other.id, quote: f.other.quote, also: [] }] });
      }
    }
    const named = new Set([...notes, ...open.values()].flatMap((n) => n.sides.map((s) => s.docId)));
    await inPool([...named], LANES, async (id) => void (await this.fileOf(id)));
    const others = [...named].filter((id) => !ids.includes(id)).map((id) => {
      const file = this.files.get(id);
      return file ? `Other document "${file.title}", id ${id}, changed ${file.updatedAt.slice(0, 10)}\nIt begins: ${JSON.stringify(cut(file.text, 300))}` : `Other document ${id}: it is not there any more.`;
    });
    const shown = (sides: Note["sides"]) =>
      sides.map(({ docId, quote, also }) => {
        const text = around(this.files.get(docId)?.text ?? "", quote);
        if (!quote) return `All of ${docId}.`;
        return `In ${docId}: ${JSON.stringify(quote)}${text === null ? "\nThis passage is not in it any more." : `${also.length ? `\nIt says so here too: ${also.map((q) => JSON.stringify(q)).join(", ")}` : ""}\nAround it:\n<<<\n${text}\n>>>`}`;
      }).join("\n");
    const issues = Object.entries(this.work.about).map(([about, reason]) => `- ${about}: ${reason}`);
    const reported = this.work.found.filter((d) => d.sides.every((s) => named.has(s.docId)));
    return [
      ...others,
      ...notes.map((n, i) => `Note ${i + 1}: ${n.why}\n${shown(n.sides)}`),
      ...[...open].map(([id, f]) => `Open disagreement ${id}: ${f.reason}\n${shown(f.sides)}`),
      ...this.work.replaced.filter((r) => named.has(r.docId)).map((r) => `Document ${r.docId} was reported as out of date as a whole: ${r.reason}`),
      ...(issues.length ? [`What was reported in this run, by about:\n${issues.join("\n")}`] : []),
      ...(reported.length ? [`Reported already:\n\n${reported.map((d) => foundLines(d, this.today)).join("\n\n")}`] : []),
    ].join("\n\n");
  }

  /** The disagreements of earlier runs that a document still has. */
  private async openOn(id: string): Promise<OpenFinding[]> {
    return ((await this.fileOf(id))?.findings ?? []).filter((f) => !this.work.settled.includes(f.id));
  }

  /**
   * Answer every call of one reply, in its order. The model wrote them all
   * before it saw any answer, so done is heard last, and holds only when it
   * had seen the document and nothing it wrote beside it was refused.
   */
  private async answers(calls: readonly ToolCall[], docs: readonly ChangedDoc[], part: Part): Promise<ToolAnswer[]> {
    const had = new Set(this.seen);
    const told = new Map<ToolCall, { answer: ToolAnswer; why: string | null }>();
    const [last, first] = [calls.filter((c) => c.name === "done"), calls.filter((c) => c.name !== "done")];
    for (const call of first) told.set(call, await this.answer(call, docs, part, had, false));
    const missed = first.some((c) => !LOOKS.has(c.name) && told.get(c)!.why !== null);
    for (const call of last) told.set(call, await this.answer(call, docs, part, had, missed));
    const all = calls.map((c) => told.get(c)!);
    // A name that is no tool's is the model's own words.
    this.o.onReply?.({ step: part.step, calls: calls.map((c, i) => ({ tool: part.tools.some((t) => t.name === c.name) ? c.name : "unknown", refused: all[i]!.why })) });
    return all.map((a) => a.answer);
  }

  private async answer(call: ToolCall, docs: readonly ChangedDoc[], part: Part, had: ReadonlySet<string>, missed: boolean): Promise<{ answer: ToolAnswer; why: string | null }> {
    try {
      const spec = part.tools.find((t) => t.name === call.name);
      if (!spec) throw new Refusal("no such tool", "There is no such tool.");
      const problem = schemaProblem(call.input, spec.input, "input");
      if (problem) throw new Refusal("wrong input", problem);
      const input = call.input as JsonObject;
      const text = call.name === "done" ? await this.done((input.document as string).trim(), docs, part.through, had, missed) : await this.use(call.name, input);
      return { answer: { id: call.id, text }, why: null };
    } catch (e) {
      if (e instanceof Refusal || e instanceof SourceRefusal) return { answer: { id: call.id, text: e.message, refused: true }, why: e instanceof Refusal ? e.why : "refused by the vault" };
      throw e;
    }
  }

  /** The schema was checked, so every field is there and of its type. */
  private async use(name: string, input: JsonObject): Promise<string> {
    const text = (field: string) => (input[field] as string).trim();
    switch (name) {
      case "list":
        return this.list(text("folder"), text("after") || null);
      case "search":
        return this.search(text("query"), text("kind"));
      case "read":
        return this.read(text("id"), input.from as number, text("version"));
      case "history":
        return this.history(text("id"), input.before as number);
      case "write_page":
        return this.writePage(text("page"), text("slug"), text("title"), text("text"), text("left_out"));
      case "edit_page":
        return this.editPage(text("page"), text("old"), text("new"), text("left_out"));
      case "merge_page":
        return this.putAway(text("page"), text("into"), text("left_out"));
      case "archive_page":
        return this.putAway(text("page"), null, text("left_out"));
      case "note":
        return this.note(input, text("a"), text("b"));
      case "report":
        return this.report(input, text("a"), text("b"));
      case "replaced":
        return this.replaced(text("document"), text("by"), input.by_quote as string, text("reason"));
      case "fill":
        return this.fillSection(input.section as number, text("text"));
      case "start_page":
        return this.startPage(text("text"), (input.missing as string[] | undefined) ?? []);
      default:
        return this.settle(text("finding"));
    }
  }

  // Looking.

  private async list(folder: string, after: string | null): Promise<string> {
    const { folders, files, next } = await this.o.source.folder(folder, after);
    const lines = [...folders.map((f) => `- ${f}/`), ...files.map(lineOf)];
    return `${lines.join("\n") || "Nothing is there."}${next === null ? "" : `\nThere is more: after is ${next}`}`;
  }

  private async search(query: string, kind: string): Promise<string> {
    const only = !this.o.pages ? "document" : kind === "any" ? null : (kind as "document" | "page");
    const found = await this.o.source.search(query, only, MOST_FOUND);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    // The vault does not have what this run wrote yet.
    const mine = only === "document" ? [] : this.livePages().filter((p) => !this.pages.has(p.id) && words.some((w) => `${p.title}\n${p.text ?? ""}`.toLowerCase().includes(w)));
    const lines = [...mine.map((p) => `- page "${p.title}", id ${p.id}, name ${p.slug}`), ...found.filter((f) => f.kind === "document" || this.livePage(f.id)).map(lineOf)];
    return lines.join("\n") || "Nothing was found.";
  }

  private async read(id: string, from: number, version: string): Promise<string> {
    if (NO_VERSION.test(version)) version = "";
    if (version && !/^\d+$/.test(version)) throw new Refusal("wrong version", "version is a number from the file's history.");
    const page = this.livePage(id);
    const file = version ? await this.o.source.read(id, version) : page ? null : await this.fileOf(id);
    // A page that is not live is one a person deleted, or one that was put away.
    if (file === null || typeof file === "string" || (!version && file.kind === "page")) {
      if (!page || version) throw new Refusal("no such file", "There is no such file, or it is not yours to read.");
      const text = withoutNotes(await this.textOfPage(id));
      return `Page "${page.title}", name ${page.slug}, id ${id}.${partOf(text, from)}`;
    }
    if (version) {
      this.older.set(id, [...(this.older.get(id) ?? []), file.text]);
      return `"${file.title}" as it was at version ${version}. Only a line under History may cite this.${partOf(file.text, from)}`;
    }
    this.seen.add(id);
    const open = await this.openOn(id);
    for (const f of open) this.open.add(f.id);
    const notes = [
      `Document "${file.title}", changed ${file.updatedAt.slice(0, 10)}. Cite it as [${file.title.replace(/[[\]]/g, "")}](${linkOf(id)}).`,
      ...(file.acceptedText === undefined ? [] : ["Some of its text is a change nobody has accepted yet. Read it like the rest. A line that rests on such a passage gets a note above it by itself."]),
      ...(file.holds ? ["It was said to be out of date as a whole, and a person says it still holds."] : []),
      ...open.map((f) => !f.quote ? `Out of date as a whole (${f.id}): ${f.reason} Document ${f.other.id} holds now. Pages say nothing from this one, and its passages are not reported.` : !f.other.quote ? `Document ${f.other.id} is out of date as a whole (${f.id}), and this one replaced it: ${f.reason}` : `Open disagreement ${f.id}: ${f.reason}${ruledOn(f)} Here: ${JSON.stringify(f.quote)}. In document ${f.other.id}: ${JSON.stringify(f.other.quote)}`),
    ];
    return `${notes.join("\n")}${partOf(file.text, from)}`;
  }

  private async history(id: string, before: number): Promise<string> {
    const history = await this.o.source.history(id, before > 0 ? before : null);
    if (!history) throw new Refusal("no such file", "There is no such file, or it is not yours to read.");
    const lines = history.events.map(({ kind, at, actor, fields }) => {
      const version = fields.version === undefined ? "" : `, version ${fields.version}`;
      const said = [fields.text ? `new: ${JSON.stringify(cut(fields.text, 500))}` : "", fields.gone ? `removed: ${JSON.stringify(cut(fields.gone, 500))}` : ""].filter(Boolean).join(" ");
      return `- ${at.slice(0, 16)} ${actor.name}: ${kind}${version}${said ? `. ${said}` : ""}`;
    });
    return `${lines.join("\n") || "Nothing before that."}${history.older === undefined ? "" : `\nThere is more: before is ${history.older}`}`;
  }

  // Writing pages. They stay in the run until it ends.

  private async writePage(id: string, name: string, title: string, given: string, why: string): Promise<string> {
    if (id && !this.livePage(id)) throw new Refusal("not a page", NOT_A_PAGE);
    const withoutTitle = linesOf(given)[0]?.replace(/^#\s+/, "").trim() === title ? linesOf(given).slice(1).join("\n") : given;
    // People know a page by its name, and link to it.
    const there = this.pages.has(id) ? this.livePage(id) : undefined;
    if (there) return this.savePage(id, there.slug, there.title, withoutTitle, why);
    const slug = slugOf(name);
    if (slug === slugOf(START_SLUG)) throw new Refusal("name of the first page", "The page of this name is written for you, from start_page. Choose another name.");
    if (!slug || !title) throw new Refusal("no name or title", "A page needs a slug of English words, and a title.");
    const taken = this.livePages().find((p) => p.slug === slug && p.id !== id);
    if (taken) throw new Refusal("name of another page", `Another page has this name: ${taken.id}. Write on it, or choose a name that says how this one differs.`);
    const clash = this.livePage(id)?.slug === slug ? null : (this.o.source.clashOf?.(slug) ?? null);
    if (clash !== null) throw new Refusal("name of a document", `The document ${clash} has this name, and a link to it would open the page. Choose another name.`);
    if (!id && [...this.pages.values()].some((p) => p.deleted && slugIn(p.path) === slug)) throw new Refusal("page a person deleted", "A page of this name was put away or deleted by a person. Do not make it again.");
    return this.savePage(id || randomUUID(), slug, title, withoutTitle, why);
  }

  private async editPage(id: string, old: string, next: string, why: string): Promise<string> {
    const page = this.livePage(id);
    if (!page) throw new Refusal("not a page", NOT_A_PAGE);
    const parts = withoutNotes(await this.textOfPage(id)).split(old);
    if (old && parts.length > 2) throw new Refusal("passage there more than once", "The page has this passage more than once. Give more of what is around it.");
    if (!old || parts.length !== 2) throw new Refusal("passage not on the page", "The page does not have this passage, character for character. Read it again.");
    return this.savePage(id, page.slug, page.title, parts.join(next), why);
  }

  private async savePage(id: string, slug: string, title: string, given: string, why: string): Promise<string> {
    const base = this.pages.has(id) ? (await this.fileOf(id))!.text : undefined;
    const was = this.livePage(id) ? await this.textOfPage(id) : "";
    const body = withoutNotes(given).replace(/\n{3,}/g, "\n\n").trim();
    const textsOf = await this.textsFor(`${body}\n${was}`);
    const problems = problemsOf(body, was, this.persons, textsOf);
    if (problems.length) throw new Refusal(countOf(problems.map((p) => p.why)), `Nothing was saved.\n${some(problems.map((p) => p.text), 10)}`);
    if (citationsOf(body).length === 0) throw new Refusal("nothing cited", "Nothing was saved: the page would say nothing from a document. Archive it, or merge it into another.");
    if (growsTooLong(body, was)) throw new Refusal("page too long", `Nothing was saved: a page is at most ${PAGE_LINES} short lines. Keep what matters most, and leave the rest in its document.`);
    // What was there before is named when the pages are tidied, so that another change of the page is not held up by it.
    const had = lineKeys(was);
    await this.refuseInQuestion(body, had);
    const cut = await this.cutFrom(id, was, body, base, textsOf, why);
    if (!this.livePage(id) && isMostlyOne(sourcesOf(body))) throw new Refusal("one document says it all", "Nothing was made: all or nearly all of this page is what one document says, and its reader can open that one. Make a page when a topic is spread over several documents: search for the others, and cite them.");
    const text = this.withNotes(body);
    const others = !this.livePage(id) && !body.includes("[[") && this.livePages().length > 0;
    this.leaveOut(slug, cut, why);
    const before = this.pages.get(id);
    if (before && base!.trim() === text.trim() && before.title === title && slugIn(before.path) === slug) delete this.work.pages[id];
    else this.work.pages[id] = { id, status: "live", slug, title, text, ...(base === undefined ? {} : { base }) };
    await this.keep();
    const stale = staleLines(body, textsOf);
    const old = [...(await this.overtakenOn(body)).keys()];
    const forAll = linesForAll(body).filter((l) => !had.has(lineKey(l)));
    return `Saved: page ${id}, name ${slug}.${stale.length ? `\nThe documents do not say this any more. Correct these lines, or move them to History:\n${some(stale, 10)}` : ""}${old.length ? `\nThese lines rest on passages that were found to be out of date. Say what holds now, or move them to History:\n${some(old, 10)}` : ""}${sayForAll(forAll)}${others ? "\nIt links to no other page. If one is related, end this page with See also: [[its name]], and add this page to that one's line." : ""}`;
  }

  /** No new line states what documents disagree on. `had`: the lines that were there. */
  private async refuseInQuestion(body: string, had: ReadonlySet<string>): Promise<void> {
    const open = (await this.disputedOn(body)).filter((o) => !had.has(o.line) && (o.sure || !this.asked.has(citesOf(o.line))));
    if (open.length) {
      for (const o of open) if (!o.sure) this.asked.add(citesOf(o.line));
      const lines = (sure: boolean) => some(open.filter((o) => o.sure === sure).map((o) => `${o.line} Only this is in question: ${o.reason}`), 10);
      const [all, part] = [lines(true), lines(false)];
      throw new Refusal("fact in question", `Nothing was saved. Documents disagree on what these lines rest on, and nothing says which one stands.${all ? `\nLeave these out, or cite only the part of the passage that is not in question:\n${all}` : ""}${part ? `\nThese cite a passage that says several things, and only one of them is in question. Leave out a line that states that one. Every other line holds: keep it, and send it again word for word:\n${part}` : ""}`);
    }
  }

  /** No line says now what was found to be out of date, in this run or before it. */
  private async refuseOutOfDate(body: string): Promise<void> {
    const { whole, onIt } = await this.outOfDate(body);
    const old = currentLines(body).flatMap((line) => {
      const cites = citationsOf(line);
      const gone = cites.find((c) => whole.has(c.docId));
      if (gone) return [`${lineKey(line)} All of ${gone.docId} is out of date.`];
      const passages = cites.map(onIt);
      const now = passages.find((p) => p?.now)?.now;
      return cites.length > 0 && passages.every(Boolean) ? [`${lineKey(line)}${now ? ` What holds now: ${now}` : ""}`] : [];
    });
    if (old.length) throw new Refusal("out of date", `Nothing was saved. These lines rest on what is out of date. Say what holds now from a document that says it, or leave them out, and send the other lines again word for word:\n${some(old, 10)}`);
  }

  /** With a note above each line that rests on a change nobody has accepted yet. */
  private withNotes(body: string): string {
    return markPage(body, [], new Set(), this.today, (c) => {
      const doc = this.files.get(c.docId);
      return !!doc && isUnaccepted(doc, c.quote);
    }).body;
  }

  /**
   * The facts a page would lose with this change, which need a reason. A line
   * that was there when the run began stays word for word: whoever reads the
   * page again would have to look for what is new in it. It may change when its
   * document did or it is out of date, and for room: when the page is too long,
   * would be with what is new, or takes in another.
   */
  private async cutFrom(id: string, was: string, body: string, base: string | undefined, textsOf: (id: string) => CitedTexts, why: string): Promise<string[]> {
    const gone = changedLines(withoutNotes(was), body);
    const free = await this.mayChange([...gone, ...linesOf(body)], textsOf);
    const kept = gone.filter((l) => !free.has(l));
    const own = lineKeys(base ?? "");
    const held = kept.filter((l) => own.has(l));
    const tookIn = Object.values(this.work.pages).filter((p) => p.status === "merged" && p.into!.id === id);
    if (held.length && tookIn.length === 0) {
      const had = lineKeys(was);
      const fresh = linesOf(body).map(lineKey).filter((l) => free.has(l) && !had.has(l));
      const full = [...linesOf(was).filter((l) => !free.has(lineKey(l)) || !gone.includes(lineKey(l))), ...fresh].join("\n");
      if (!isTooLong(was) && !isTooLong(full)) throw new Refusal("line that still holds changed", `Nothing was saved. Nothing changed about these lines, so they stay word for word:\n${some(held, 10)}`);
    }
    // What it wrote itself in this run it may take back.
    const before = [base ?? "", ...(await Promise.all(tookIn.filter((p) => this.pages.has(p.id)).map(async (p) => (await this.fileOf(p.id))?.text ?? "")))].join("\n");
    const known = new Set(citationsOf(before).map((c) => JSON.stringify([c.docId, c.quote])));
    const facts = kept.filter((l) => citationsOf(l).some((c) => known.has(JSON.stringify([c.docId, c.quote]))));
    const lost = await this.lostFrom(facts.join("\n"), body, [id], textsOf);
    if (lost.length && !why) throw new Refusal("facts would be lost", `Nothing was saved. No page would say this any more. Keep it, or say in left_out why nobody needs it:\n${some(lost, 10)}`);
    return lost;
  }

  /** Of these lines, the ones whose document changed, or that rest on something that is out of date or in question. */
  private async mayChange(lines: readonly string[], textsOf: (id: string) => CitedTexts): Promise<Set<string>> {
    const text = lines.join("\n");
    const { whole, onIt } = await this.outOfDate(text);
    // Found in this run, open since an earlier one, or settled just now: a line about it may say so.
    const asked = new Map<string, string[]>();
    const ask = (id: string, passage: string) => void asked.set(id, [...(asked.get(id) ?? []), passage]);
    for (const d of this.work.found) for (const side of d.sides) for (const p of passagesOf(side)) ask(side.docId, p.exact);
    for (const id of new Set(citationsOf(text).map((c) => c.docId))) for (const f of (await this.fileOf(id))?.findings ?? []) if (f.quote) ask(id, f.quote);
    const inQuestion = (c: Citation) => (asked.get(c.docId) ?? []).some((p) => anchorOf(p, c.quote) ?? anchorOf(c.quote, p));
    const stale = new Set(staleLines(text, textsOf));
    return new Set(lines.map(lineKey).filter((l) => stale.has(l) || citationsOf(l).some((c) => this.changed.has(c.docId) || whole.has(c.docId) || !!onIt(c) || inQuestion(c))));
  }

  /** The lines that hold and that neither this text nor any other page would say. */
  private async lostFrom(text: string, left: string, but: readonly string[], textsOf: (id: string) => CitedTexts): Promise<string[]> {
    const lost = lostWithout(text, left, textsOf);
    const citing = new Set<string>();
    for (const docId of new Set(citationsOf(lost.join("\n")).map((c) => c.docId))) for (const p of await this.pagesCiting(docId)) if (!but.includes(p.id)) citing.add(p.id);
    const others = await Promise.all([...citing].map((id) => this.textOfPage(id)));
    return lostWithout(lost.join("\n"), [left, ...others.map((o) => currentLines(o).join("\n"))].join("\n"), textsOf);
  }

  private leaveOut(page: string, lines: string[], reason: string): void {
    if (lines.length) (this.work.leftOut ??= []).push({ page, lines, reason });
  }

  private async putAway(id: string, into: string | null, why: string): Promise<string> {
    const page = this.livePage(id);
    const target = into === null ? null : this.livePage(into);
    if (!page || target === undefined) throw new Refusal("not a page", NOT_A_PAGE);
    if (id === into) throw new Refusal("merged into itself", "A page cannot be merged into itself.");
    const [text, there] = [await this.textOfPage(id), into === null ? "" : await this.textOfPage(into)];
    const facts = await this.lostFrom(text, there, [id], await this.textsFor(text));
    const persons = lostWithoutPerson(text, there);
    const sources = sourcesOf(text);
    const [only, ...others] = sources;
    // Its reader is as well served by the one document that says most of it. Of any other page the lines have to go somewhere.
    const mayLose = into !== null || !this.pages.has(id) || isMostlyOne(sources);
    if (persons.length || (facts.length && !(why && mayLose))) {
      const ask = persons.length || !mayLose ? "" : "\nOr say in left_out why nobody needs them on a page.";
      throw new Refusal("lines would be lost", `${into === null ? "This page still has lines that hold" : "The other page does not have these lines yet"}:\n${some([...facts, ...persons], 10)}${ask}`);
    }
    this.leaveOut(page.slug, facts, why);
    const doc = into === null && only && others.length === 0 ? await this.fileOf(only.docId) : null;
    if (doc) this.work.toDocument[page.slug] = { docId: doc.id, title: doc.title };
    this.drop(id, into);
    await this.keep();
    return "Put away.";
  }

  private drop(id: string, into: string | null): void {
    const { slug, title } = this.livePage(id)!;
    // One made in this run was never in the vault.
    if (this.pages.has(id)) this.work.pages[id] = { id, status: into === null ? "archived" : "merged", slug, title, into: into === null ? null : { id: into, slug: "" } };
    else delete this.work.pages[id];
  }

  // Saying what is wrong in documents.

  /** Two different documents, to say something about both. */
  private async bothOf(a: string, b: string): Promise<[CheckDoc, CheckDoc]> {
    const both: [CheckDoc, CheckDoc] = [await this.documentOf(a), await this.documentOf(b)];
    if (a === b) throw new Refusal("one document twice", "a and b are the same document.");
    return both;
  }

  private async note(input: JsonObject, a: string, b: string): Promise<string> {
    const sides = (await this.bothOf(a, b)).map((doc, i) => {
      const side = i === 0 ? "a" : "b";
      const at = looseAnchorOf(doc.text, input[`${side}_quote`] as string);
      if (!at) throw new Refusal("quote not in its document", `Nothing was noted: ${side}_quote is not in ${side}, character for character.`);
      const also = (input[`${side}_also`] as string[]).flatMap((q) => looseAnchorOf(doc.text, q)?.exact ?? []).filter((q) => q !== at.exact);
      return { docId: doc.id, quote: at.exact, also: [...new Set(also)] };
    });
    const id = idOf(...sides.map((s) => JSON.stringify([s.docId, s.quote])).sort());
    if (!this.work.notes!.some((n) => n.id === id)) this.work.notes!.push({ id, sides, why: input.why as string });
    await this.keep();
    return "Noted.";
  }

  private async report(input: JsonObject, a: string, b: string): Promise<string> {
    const [docA, docB] = await this.bothOf(a, b);
    const [raw] = parseCompare({ pairs: [{ pair: 1, findings: [input] }] }, docA, docB);
    if (!raw) throw new Refusal("quote not in its document", `Nothing was saved: ${looseAnchorOf(docA.text, input.a_quote as string) ? "b_quote is not in b" : "a_quote is not in a"}, character for character.`);
    for (const doc of [docA, docB]) {
      if (await this.isReplaced(doc.id)) throw new Refusal("document out of date as a whole", `Nothing was saved: ${doc.id} is out of date as a whole, and its reader is told so. Report nothing about its passages.`);
    }
    const about = (input.about as string).replace(/\s+/g, " ").trim().toLowerCase();
    // One thing that is wrong in many documents is one thing to a person, so it is said in the same words of each.
    if (about) raw.how = this.work.about[about] ??= raw.how;
    const found = withAcceptance(raw, new Map([docA, docB].map((d) => [d.id, d])));
    // A passage that has a report of its own is no longer one more place of another.
    const own = found.sides.find((s) => s.role === "outdated");
    const rest = this.work.found.filter((d) => d.id !== found.id && !isSamePlace(d, found));
    this.work.found = [...rest.map((d) => (own ? withoutPlace(d, own) : d)), found];
    await this.keep();
    const unsafe = raw.sides.filter((s, i) => s.role !== "cause" && s.correction === undefined && (input[i === 0 ? "a_correction" : "b_correction"] as string).trim());
    return `Saved.${unsafe.map((s) => ` The correction of ${JSON.stringify(s.title)} was left out: its quote must be there once, word for word, and it may bring in no number that the other document does not have. A person will word it.`).join("")}${own?.also ? ` These say the same in ${own.docId} and have no correction, so it would contradict itself once this one is accepted. Report each on its own, with the same about and its own correction, unless no new wording puts it right:\n${some(own.also.map((p) => p.exact), 10)}\n` : ""}${this.mostlyOld(found)}`;
  }

  /** Asked once a document has several things out of date: is it all of it? A person reads one mark sooner than a list. */
  private mostlyOld(found: Disagreement): string {
    const old = found.sides.find((s) => s.role === "outdated");
    if (!old) return "";
    const said = new Set(this.work.found.flatMap((d) => (d.sides.some((s) => s.role === "outdated" && s.docId === old.docId) ? [d.how] : [])));
    return said.size < MOSTLY_OLD ? "" : ` ${old.docId} has ${said.size} things out of date by now. If whoever follows it is misled by most of it, call replaced, which takes the place of all of these.`;
  }

  private async isReplaced(id: string): Promise<boolean> {
    return this.work.replaced.some((r) => r.docId === id) || (await this.openOn(id)).some((f) => !f.quote);
  }

  private async replaced(document: string, by: string, quote: string, reason: string): Promise<string> {
    const [old, next] = await this.bothOf(document, by);
    const anchor = looseAnchorOf(next.text, quote);
    if (!anchor) throw new Refusal("quote not in its document", "Nothing was saved: by_quote is not in by, character for character.");
    if ((await this.fileOf(document))!.holds) throw new Refusal("a person says it holds", "Nothing was saved: a person said that this document still holds. Report the passages that are wrong instead.");
    if (await this.isReplaced(by)) throw new Refusal("replaced by one out of date", `Nothing was saved: ${by} is out of date as a whole itself. Name the document that holds now.`);
    const waits = isUnaccepted(next, anchor.exact) ? ` ${notAccepted(next.title)}` : "";
    const id = idOf("whole", document, by);
    // What was open about its passages is said by this.
    for (const f of await this.openOn(document)) if (f.id !== id) this.work.settled.push(f.id);
    this.work.replaced = [...this.work.replaced.filter((r) => r.docId !== document), { id, docId: document, title: old.title, by: { docId: by, title: next.title, anchor }, reason: `${reason}${waits}` }];
    await this.keep();
    return "Saved.";
  }

  private async settle(id: string): Promise<string> {
    if (!this.open.has(id)) throw new Refusal("no such disagreement", "No document you read has an open disagreement with this id.");
    if (!this.work.settled.includes(id)) this.work.settled.push(id);
    await this.keep();
    return "Settled.";
  }

  /** `had`: the documents it had seen when it said so. `missed`: something it wrote in the same reply was refused. */
  private async done(id: string, docs: readonly ChangedDoc[], through: string[], had: ReadonlySet<string>, missed: boolean): Promise<string> {
    if (!docs.some((d) => d.id === id)) throw new Refusal("not a changed document", "This is not one of the documents you were told changed.");
    if (!this.seen.has(id)) throw new Refusal("not read", "You have not read it.");
    if (!had.has(id)) throw new Refusal("read in the same reply", "You asked to read it in this same reply, so you had not seen it yet. Do what it needs, and then call done.");
    if (missed) throw new Refusal("a write in the same reply was refused", "Something else you asked for in this same reply was refused. Read why and put it right. Then call done again.");
    if (through === this.work.done) this.through(docs.find((d) => d.id === id)!);
    else if (!through.includes(id)) through.push(id);
    await this.keep();
    return "Good.";
  }

  private through(doc: ChangedDoc): void {
    if (this.work.done.includes(doc.id)) return;
    this.work.done.push(doc.id);
    if (doc.state === "changed") this.work.read.push({ id: doc.id, title: doc.title });
  }

  // What the vault has, with what this run wrote over it.

  private keep = () => this.o.files.write(WORK_FILE, JSON.stringify(this.work));

  /** Every page there is now, for a run that keeps them. `text` only of the ones this run wrote. */
  private livePages(): { id: string; slug: string; title: string; text?: string }[] {
    if (!this.o.pages) return [];
    const kept = [...this.pages.values()].filter((p) => !p.deleted && !this.work.pages[p.id] && slugIn(p.path) !== START_SLUG).map((p) => ({ id: p.id, slug: slugIn(p.path), title: p.title }));
    return [...kept, ...Object.values(this.work.pages).filter((p) => p.status === "live")];
  }

  private livePage = (id: string) => this.livePages().find((p) => p.id === id);

  private async textOfPage(id: string): Promise<string> {
    const written = this.work.pages[id];
    const text = written?.status === "live" ? written.text : (await this.fileOf(id))?.text;
    if (text === undefined) throw new Refusal("page deleted meanwhile", "This page was deleted a moment ago.");
    for (const line of uncitedLines(text)) this.persons.add(line);
    return text;
  }

  private async pagesCiting(docId: string): Promise<{ id: string; slug: string }[]> {
    const found = new Set((await this.o.source.citing(docId)).map((p) => p.id));
    return this.livePages().filter((p) => (p.text === undefined ? found.has(p.id) : citationsOf(p.text).some((c) => c.docId === docId)));
  }

  /** A file as the vault has it, or null when it is not there for this run. Read once in a conversation. */
  private async fileOf(id: string): Promise<SourceFile | null> {
    if (!this.files.has(id)) {
      const file = await this.o.source.read(id);
      this.files.set(id, typeof file === "string" ? null : file);
    }
    return this.files.get(id)!;
  }

  private async documentOf(id: string): Promise<CheckDoc> {
    const file = await this.fileOf(id);
    if (file?.kind !== "document") throw new Refusal("not a document", `${id} is not a document you can read.`);
    const { title, text, updatedAt, acceptedText } = file;
    return { id, title, text, updatedAt, ...(acceptedText === undefined ? {} : { acceptedText }) };
  }

  /** The texts of every document that a page cites. */
  private async textsFor(body: string): Promise<(id: string) => CitedTexts> {
    await inPool([...new Set(citationsOf(body).map((c) => c.docId))], LANES, async (id) => void (await this.fileOf(id)));
    return (id) => {
      const file = this.files.get(id);
      return { now: file?.kind === "document" ? file.text : null, before: this.older.get(id) ?? [] };
    };
  }

  /** The pages for the result, a merged one with the page that has its lines in the end. */
  private changedPages(): AgentPage[] {
    const { pages } = this.work;
    return Object.values(pages).map((page): AgentPage => {
      if (page.status !== "merged") return page;
      let id = page.into!.id;
      for (let end = pages[id]; end?.status === "merged"; end = pages[id]) id = end.into!.id;
      const slug = this.livePage(id)?.slug;
      // The page that had its lines was put away in turn: nothing on it held.
      return slug === undefined ? { ...page, status: "archived", into: null } : { ...page, into: { id, slug } };
    });
  }
}

/** Whether one document says all or nearly all that rests on these. */
const isMostlyOne = (sources: ReturnType<typeof sourcesOf>) => sources.length > 0 && sources[0]!.lines / sources.reduce((n, s) => n + s.lines, 0) >= MOSTLY;

/** What a line rests on, whatever its words. */
const citesOf = (line: string) => JSON.stringify(citationsOf(line).map((c) => [c.docId, c.quote]));

/** Reasons with how often each is there: "no citation (3), quote not in its document (1)". */
const countOf = (whys: readonly string[]) => [...new Set(whys)].map((w) => `${w} (${whys.filter((x) => x === w).length})`).join(", ");

const named = (pages: readonly { id: string; slug: string }[]) => (pages.length ? ` Pages that cite it: ${pages.map((p) => `${p.slug} (${p.id})`).join(", ")}` : "");

/** Whether a document is in a note that nobody ruled on yet. */
const isOpenOn = (n: Note, id: string) => !n.ruled && n.sides.some((s) => s.docId === id);

const lineOf = (f: FileEntry) => `- ${f.kind} "${f.title}", id ${f.id}, at ${f.path}, changed ${f.updatedAt.slice(0, 10)}. It begins: ${JSON.stringify(cut(f.opens, 160))}`;

/** A part of a text for the model: the lines from `from` on, as many as fit. */
function partOf(text: string, from: number): string {
  const lines = linesOf(text);
  const start = Math.max(from, 1) - 1;
  let end = start;
  for (let size = 0; end < lines.length && (end === start || size + lines[end]!.length < READ_CHARS); end++) size += lines[end]!.length + 1;
  const where = start === 0 && end >= lines.length ? "" : ` Lines ${start + 1} to ${end} of ${lines.length}.`;
  return `${where}\n\n${lines.slice(start, end).join("\n")}`;
}
