import { randomUUID } from "node:crypto";
import { isUpcoming, oneCorrectionEach, parseCompare, withAcceptance, type CheckDoc } from "../check/prompts.ts";
import { anchorOf, isUnaccepted, looseAnchorOf } from "../anchor.ts";
import { citationsOf, linkOf, markPage } from "../dream/page.ts";
import { slugOf } from "../dream/prompts.ts";
import { findingOf } from "../findings.ts";
import type { JsonObject } from "../json.ts";
import { idOf, linesOf } from "../markdown.ts";
import { inPool, StoppedError } from "../pool.ts";
import type { AgentChat, AgentModel, MemoryDir, ToolAnswer, ToolCall, ToolSpec } from "../ports.ts";
import { ModelAnswerError } from "../models/anthropic.ts";
import { schemaProblem } from "../schema.ts";
import { SourceRefusal, type FileEntry, type AgentSource, type OpenFinding, type PageEntry, type SourceFile } from "../sources/vault.ts";
import type { Disagreement, Finding } from "../types.ts";
import { AGENT_SYSTEM, FIND_SYSTEM, FIND_TOOLS, JUDGE_SYSTEM, JUDGE_TOOLS, PAGES_SYSTEM, PAGES_TOOLS, TOOLS } from "./prompt.ts";
import { lostWithout, problemsOf, staleLines, uncitedLines, withoutNotes, type CitedTexts } from "./rules.ts";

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

/** Why the agent ended before it was through. */
export type EndedBy = "limit" | "model" | null;

/** A page the agent changed. */
export type AgentPage =
  | { id: string; status: "live"; slug: string; title: string; text: string; /** What it said when the run read it. Left out for a new page. */ base?: string }
  | { id: string; status: "merged" | "archived"; slug: string; title: string; into: { id: string; slug: string } | null };

export interface AgentResult {
  pages: AgentPage[];
  /** What it found, and only that: one of an earlier run holds until it is in `settled`. */
  findings: Finding[];
  /** Findings of earlier runs that do not hold any more, by id. */
  settled: string[];
  /** The files on the list of changes that it is through with. The next run is told the others again. */
  done: string[];
  /** Documents it tried and did not finish. */
  failed: { id: string; error: string }[];
  endedBy: EndedBy;
}

/** One answer of the model, for a log. */
export interface AgentReply {
  step: "find" | "judge" | "pages" | "both";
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
/** And to the judge, who is shown the passages already and pays more for what it reads: a part of a document, from the line it names. */
const JUDGE_READ_CHARS = 6_000;
/** Pages named at the start of a conversation. The others are found by searching. */
const PAGES_NAMED = 200;
const MOST_FOUND = 20;
/** Documents named beside a changed one, to compare it with. */
const CLOSEST = 8;
/** Characters before and after a passage that the judge is shown. */
const AROUND = 350;
/** What a model writes for the version when it means the text as it is now. */
const NO_VERSION = /^(""|''|current|latest|now|none|null|empty)$/i;
/** Tools that only look. */
const LOOKS = new Set(["list", "search", "read", "history"]);
/** Files read at the same time. */
const LANES = 8;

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
function around(text: string, quote: string): { line: number; text: string } | null {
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
  return { line: at.line, text: [...above, ...(start > 0 ? ["…"] : []), ...lines.slice(start, end + 1), ...(end < lines.length - 1 ? ["…"] : [])].join("\n") };
}
const isRow = (line: string | undefined) => !!line?.trimStart().startsWith("|");

const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)}…` : text);
const some = (lines: readonly string[], most: number) => [...lines.slice(0, most).map((l) => `- ${cut(l, 400)}`), ...(lines.length > most ? [`- and ${lines.length - most} more`] : [])].join("\n");

/** What the checker found, for the one that writes the pages: what is open, and what is only out of date. */
function foundLines(d: Disagreement, today: string): string {
  const comes = isUpcoming(d, today);
  const stands = { side: "", outdated: comes ? `, holds until ${d.from}` : ", out of date", cause: comes ? `, holds from ${d.from}` : ", holds now" };
  const verdict = d.kind === "conflict" ? "Nothing says which stands." : comes ? "A change that is still to come." : "One replaced the other, so this is no open question.";
  return [`${d.how} ${verdict}`, ...d.sides.map((s) => `- ${s.docId}${stands[s.role]}: ${JSON.stringify(s.anchor.exact)}`)].join("\n");
}

/** What is known of an open one: whether one document replaced the other, which leaves nothing open but its correction. */
const ruledOn = ({ newer }: OpenFinding) => (newer ? ` One replaced the other, so this is no open question: ${newer === "this" ? "this document holds now, and the other one is" : "the other one holds now, and this document is"} out of date.` : "");

export class VaultAgent {
  private readonly o: AgentOptions;
  private readonly today: string;
  private work: Work = { done: [], failed: [], pages: {}, found: [], settled: [] };
  /** The dream's pages by id, as the vault has them. */
  private pages = new Map<string, PageEntry>();
  /** What this conversation has read: files as they are, and older texts of them. */
  private files = new Map<string, SourceFile | null>();
  private older = new Map<string, string[]>();
  /** The documents this conversation is about that the model read. */
  private seen = new Set<string>();
  private open = new Set<string>();
  /** This conversation is the judge's. */
  private judging = false;
  /** Lines a person wrote on the pages it read. */
  private persons = new Set<string>();
  /** What was spent when the few documents at hand were begun, and the most that any few needed to be left. */
  private began = 0;
  private needed = 0;

  constructor(options: AgentOptions) {
    this.o = options;
    this.today = (options.now?.() ?? new Date()).toISOString().slice(0, 10);
  }

  async run(): Promise<AgentResult> {
    const kept = await this.o.files.read(WORK_FILE);
    if (kept !== null) this.work = JSON.parse(kept) as Work;
    this.pages = new Map((await this.o.source.pages()).map((p) => [p.id, p]));
    const past = new Set([...this.work.done, ...this.work.failed.map((f) => f.id)]);
    const through = () => this.work.done.length + this.work.failed.length;
    let total = past.size;
    let failures = 0;
    let endedBy: EndedBy = null;
    for await (const part of this.o.source.changes()) {
      const left = part.filter((f) => !past.has(f.id));
      total += left.length;
      const docs = left.flatMap((f): ChangedDoc[] => (f.state === "deleted" ? [{ id: f.id, state: f.state }] : f.state === "changed" && f.kind === "document" ? [f] : []));
      // A page a person edited is as they want it. What a document said that may not be read any more, whoever keeps the pages takes off them.
      this.work.done.push(...left.filter((f) => f.kind === "page" || f.state === "refused").map((f) => f.id));
      await this.keep();
      for (let i = 0; i < docs.length && !endedBy; i += AT_ONCE) {
        if (this.o.stopping?.()) throw new StoppedError("The agent was stopped between two documents.");
        // What is cut off partway is paid for again by the next run, so a few that will not fit are left to it.
        this.began = this.o.spent();
        if (this.began + this.needed > this.o.limit) {
          endedBy = "limit";
          break;
        }
        this.o.onProgress?.(through(), total);
        const end = await this.workOn(docs.slice(i, i + AT_ONCE));
        failures = end === "model" ? failures + 1 : 0;
        if (end === "limit" || failures === MAX_FAILED) endedBy = end;
      }
      this.o.onProgress?.(through(), total);
      if (endedBy) break;
    }
    const { found, settled, done, failed } = this.work;
    return { pages: this.changedPages(), findings: oneCorrectionEach(found).map((d) => findingOf(d, this.today)), settled, done, failed, endedBy };
  }

  /** Check a few changed documents, and bring the pages up to date with them: in one conversation, or in two when each has a model. */
  private async workOn(docs: readonly ChangedDoc[]): Promise<EndedBy> {
    const { model } = this.o;
    const { done } = this.work;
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
    this.files = new Map();
    this.older = new Map();
    // The judge is shown what it needs of each.
    this.seen = new Set(docs.filter((d) => d.state === "deleted" || part.step === "judge").map((d) => d.id));
    this.open = new Set();
    this.judging = part.step === "judge";
    this.persons = new Set();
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

  /** Ask the model, unless the answer could cost more than is left. */
  private async say(chat: AgentChat, next: string | ToolAnswer[]): Promise<ToolCall[]> {
    const most = chat.atMost(next);
    if (most === null) throw new AgentError("What this model costs is not known here, so its spending cannot be limited.");
    if (this.o.spent() + most > this.o.limit) throw new LimitReached();
    this.needed = Math.max(this.needed, this.o.spent() + most - this.began);
    return chat.send(next);
  }

  /** What a conversation begins with: the pages there are, and the documents to work through with the pages that cite them. */
  private async opening(docs: readonly ChangedDoc[], { step }: Part): Promise<string> {
    const about = (d: ChangedDoc & { state: "changed" }) => `Document "${d.title}", id ${d.id}, at ${d.path}, changed ${d.updatedAt.slice(0, 10)}\nIt begins: ${JSON.stringify(cut(d.opens, 300))}`;
    const today = `Today is ${this.today}.\n\n`;
    if (step === "find" || step === "judge") {
      // Of a deleted one there is nothing to compare.
      const changed = docs as readonly (ChangedDoc & { state: "changed" })[];
      if (step === "judge") return `${today}Documents that changed:\n\n${changed.map(about).join("\n\n")}\n\n${await this.toJudge(changed.map((d) => d.id))}`;
      const parts: string[] = [];
      for (const d of changed) {
        const near = (await this.o.source.search(d.title, "document", CLOSEST + 1)).filter((f) => f.id !== d.id).slice(0, CLOSEST);
        parts.push(`${about(d)}\nClosest to it: ${near.map((f) => `${JSON.stringify(f.title)} (${f.id})`).join(", ") || "nothing"}`);
      }
      return `${today}Documents that changed:\n\n${parts.join("\n\n")}`;
    }
    const live = this.livePages();
    const outline = live.length > PAGES_NAMED ? `There are ${live.length} pages. Search for the ones you need.` : live.map((p) => `- ${p.slug} | ${p.title} | ${p.id}`).join("\n") || "(none yet)";
    const changed: string[] = [];
    for (const d of docs) {
      const citing = await this.pagesCiting(d.id);
      const cited = citing.length ? `Pages that cite it: ${citing.map((p) => `${p.slug} (${p.id})`).join(", ")}` : "No page cites it.";
      changed.push(d.state === "deleted" ? `Document ${d.id} was deleted. What pages say from it is in no document any more, so it moves to History or goes.\n${cited}` : `${about(d)}\n${cited}`);
    }
    const disagree = this.o.model.checker ? this.work.found.filter((f) => f.sides.some((s) => docs.some((d) => d.id === s.docId))) : [];
    const found = disagree.length ? `\n\nWhat was found to disagree:\n\n${disagree.map((d) => foundLines(d, this.today)).join("\n\n")}` : "";
    return `${today}Pages (name | title | id):\n${outline}\n\nDocuments that changed:\n\n${changed.join("\n\n")}${found}`;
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
        const at = around(this.files.get(docId)?.text ?? "", quote);
        return `In ${docId}: ${JSON.stringify(quote)}${at === null ? "\nThis passage is not in it any more." : `${also.length ? `\nIt says so here too: ${also.map((q) => JSON.stringify(q)).join(", ")}` : ""}\nAround it, on line ${at.line}:\n<<<\n${at.text}\n>>>`}`;
      }).join("\n");
    const reported = this.work.found.filter((d) => d.sides.every((s) => named.has(s.docId)));
    return [
      ...others,
      ...notes.map((n, i) => `Note ${i + 1}: ${n.why}\n${shown(n.sides)}`),
      ...[...open].map(([id, f]) => `Open disagreement ${id}: ${f.reason}\n${shown(f.sides)}`),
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
        return this.writePage(text("page"), text("slug"), text("title"), text("text"));
      case "edit_page":
        return this.editPage(text("page"), text("old"), text("new"));
      case "merge_page":
        return this.putAway(text("page"), text("into"));
      case "archive_page":
        return this.putAway(text("page"), null);
      case "note":
        return this.note(input, text("a"), text("b"));
      case "report":
        return this.report(input, text("a"), text("b"));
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
    const only = kind === "any" ? null : (kind as "document" | "page");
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
      ...open.map((f) => `Open disagreement ${f.id}: ${f.reason}${ruledOn(f)} Here: ${JSON.stringify(f.quote)}. In document ${f.other.id}: ${JSON.stringify(f.other.quote)}`),
    ];
    return `${notes.join("\n")}${partOf(file.text, from, this.judging ? JUDGE_READ_CHARS : READ_CHARS)}`;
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

  private async writePage(id: string, name: string, title: string, given: string): Promise<string> {
    if (id && !this.livePage(id)) throw new Refusal("not a page", NOT_A_PAGE);
    const slug = slugOf(name);
    if (!slug || !title) throw new Refusal("no name or title", "A page needs a slug of English words, and a title.");
    const taken = this.livePages().find((p) => p.slug === slug && p.id !== id);
    if (taken) throw new Refusal("name of another page", `Another page has this name: ${taken.id}. Write on it, or choose a name that says how this one differs.`);
    const clash = this.livePage(id)?.slug === slug ? null : (this.o.source.clashOf?.(slug) ?? null);
    if (clash !== null) throw new Refusal("name of a document", `The document ${clash} has this name, and a link to it would open the page. Choose another name.`);
    if (!id && [...this.pages.values()].some((p) => p.deleted && slugIn(p.path) === slug)) throw new Refusal("page a person deleted", "A page of this name was put away or deleted by a person. Do not make it again.");
    const body = linesOf(given)[0]?.replace(/^#\s+/, "").trim() === title ? linesOf(given).slice(1).join("\n") : given;
    return this.savePage(id || randomUUID(), slug, title, body);
  }

  private async editPage(id: string, old: string, next: string): Promise<string> {
    const page = this.livePage(id);
    if (!page) throw new Refusal("not a page", NOT_A_PAGE);
    const parts = withoutNotes(await this.textOfPage(id)).split(old);
    if (old && parts.length > 2) throw new Refusal("passage there more than once", "The page has this passage more than once. Give more of what is around it.");
    if (!old || parts.length !== 2) throw new Refusal("passage not on the page", "The page does not have this passage, character for character. Read it again.");
    return this.savePage(id, page.slug, page.title, parts.join(next));
  }

  private async savePage(id: string, slug: string, title: string, given: string): Promise<string> {
    const base = this.pages.has(id) ? (await this.fileOf(id))!.text : undefined;
    const was = this.livePage(id) ? await this.textOfPage(id) : "";
    const body = withoutNotes(given).replace(/\n{3,}/g, "\n\n").trim();
    const textsOf = await this.textsFor(`${body}\n${was}`);
    const problems = problemsOf(body, was, this.persons, textsOf);
    if (problems.length) throw new Refusal(countOf(problems.map((p) => p.why)), `Nothing was saved.\n${some(problems.map((p) => p.text), 10)}`);
    if (citationsOf(body).length === 0) throw new Refusal("nothing cited", "Nothing was saved: the page would say nothing from a document. Archive it, or merge it into another.");
    const text = markPage(body, [], new Set(), this.today, (c) => {
      const doc = this.files.get(c.docId);
      return !!doc && isUnaccepted(doc, c.quote);
    }).body;
    const others = !this.livePage(id) && !body.includes("[[") && this.livePages().length > 0;
    const before = this.pages.get(id);
    if (before && base!.trim() === text.trim() && before.title === title && slugIn(before.path) === slug) delete this.work.pages[id];
    else this.work.pages[id] = { id, status: "live", slug, title, text, ...(base === undefined ? {} : { base }) };
    await this.keep();
    const stale = staleLines(body, textsOf);
    return `Saved: page ${id}, name ${slug}.${stale.length ? `\nThe documents do not say this any more. Correct these lines, or move them to History:\n${some(stale, 10)}` : ""}${others ? "\nIt links to no other page. If one is related, end this page with See also: [[its name]], and add this page to that one's line." : ""}`;
  }

  private async putAway(id: string, into: string | null): Promise<string> {
    const page = this.livePage(id);
    const target = into === null ? null : this.livePage(into);
    if (!page || target === undefined) throw new Refusal("not a page", NOT_A_PAGE);
    if (id === into) throw new Refusal("merged into itself", "A page cannot be merged into itself.");
    const [text, there] = [await this.textOfPage(id), into === null ? "" : await this.textOfPage(into)];
    const lost = lostWithout(text, there, await this.textsFor(text));
    if (lost.length) throw new Refusal("lines would be lost", `${into === null ? "This page still has lines that hold" : "The other page does not have these lines yet"}:\n${some(lost, 10)}`);
    // One made in this run was never in the vault.
    if (this.pages.has(id)) this.work.pages[id] = { id, status: into === null ? "archived" : "merged", slug: page.slug, title: page.title, into: into === null ? null : { id: into, slug: "" } };
    else delete this.work.pages[id];
    await this.keep();
    return "Put away.";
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
    const found = withAcceptance(raw, new Map([docA, docB].map((d) => [d.id, d])), this.today);
    this.work.found = [...this.work.found.filter((d) => d.id !== found.id), found];
    await this.keep();
    const unsafe = raw.sides.filter((s, i) => s.role !== "cause" && s.correction === undefined && (input[i === 0 ? "a_correction" : "b_correction"] as string).trim());
    return `Saved.${unsafe.map((s) => ` The correction of ${JSON.stringify(s.title)} was left out: its quote must be there once, word for word, and it may bring in no number that the other document does not have. A person will word it.`).join("")}`;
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
    if (!through.includes(id)) through.push(id);
    await this.keep();
    return "Good.";
  }

  // What the vault has, with what this run wrote over it.

  private keep = () => this.o.files.write(WORK_FILE, JSON.stringify(this.work));

  /** Every page there is now. `text` only of the ones this run wrote. */
  private livePages(): { id: string; slug: string; title: string; text?: string }[] {
    const kept = [...this.pages.values()].filter((p) => !p.deleted && !this.work.pages[p.id]).map((p) => ({ id: p.id, slug: slugIn(p.path), title: p.title }));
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

/** Reasons with how often each is there: "no citation (3), quote not in its document (1)". */
const countOf = (whys: readonly string[]) => [...new Set(whys)].map((w) => `${w} (${whys.filter((x) => x === w).length})`).join(", ");

/** Whether a document is in a note that nobody ruled on yet. */
const isOpenOn = (n: Note, id: string) => !n.ruled && n.sides.some((s) => s.docId === id);

const lineOf = (f: FileEntry) => `- ${f.kind} "${f.title}", id ${f.id}, at ${f.path}, changed ${f.updatedAt.slice(0, 10)}. It begins: ${JSON.stringify(cut(f.opens, 160))}`;

/** A part of a text for the model: the lines from `from` on, as many as fit. */
function partOf(text: string, from: number, most = READ_CHARS): string {
  const lines = linesOf(text);
  const start = Math.max(from, 1) - 1;
  let end = start;
  for (let size = 0; end < lines.length && (end === start || size + lines[end]!.length < most); end++) size += lines[end]!.length + 1;
  const where = start === 0 && end >= lines.length ? "" : ` Lines ${start + 1} to ${end} of ${lines.length}.`;
  return `${where}\n\n${lines.slice(start, end).join("\n")}`;
}
