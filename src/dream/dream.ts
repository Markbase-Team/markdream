import { randomUUID } from "node:crypto";
import { anchorOf, isUnaccepted } from "../anchor.ts";
import { hashOf, idOf, linesOf, titleOf } from "../markdown.ts";
import type { MemoryDir, Model, Source } from "../ports.ts";
import { inPool, Saver, StoppedError } from "../pool.ts";
import type { Disagreement, Doc, Finding, FindingTarget } from "../types.ts";
import { INDEX_TITLE, renderIndex } from "./index-file.ts";
import { counts, lint, linksIn, renderLint, type LintReport } from "./lint.ts";
import { applyEdits, checkBody, citationsOf, lineKey, lineKeys, markPage, pageFile, parsePage, repoint, saysSomething, stubTarget, takeSections, type Citation, type Page, type TextsOf } from "./page.ts";
import {
  changeOf,
  mergeRequest,
  organizeRequest,
  outlineOf,
  parseOrganize,
  parseEdits,
  parsePages,
  parseRoute,
  routeRequest,
  writeRequest,
  type NewPage,
  type ShownDoc,
} from "./prompts.ts";

export interface DreamOptions {
  model: Model;
  /** Where memory is written. Never the place the anchored documents are read from. */
  memory: MemoryDir;
  /** Most characters of `_index.md`, the file read into every session. Past it, each domain gets its own index. */
  indexBudget?: number;
  /** Most characters of pages lint reads in one call. Pages in different calls are never compared. */
  lintBatchChars?: number;
  /** Documents filed at the same time. Two documents never write the same page at once. */
  concurrency?: number;
  /** Most pages rewritten in one call. */
  pagesPerCall?: number;
  /**
   * Keep each document's text between runs, to show the model what changed.
   * Off, only a fingerprint is kept, and the source gives `previousText` for a
   * document that changed. Defaults to true.
   */
  keepText?: boolean;
  /** The clock, for tests. */
  now?: () => Date;
  /** Called after each document is filed, or fails to be. */
  onDoc?: (event: DreamDocEvent) => void;
  /** Asked before each document is begun. Once true, the ones in progress are finished and the run ends with a StoppedError; the next one goes on from there. */
  stopping?: () => boolean;
}

export interface DreamDocEvent {
  docId: string;
  title: string;
  /** Pages this document wrote. */
  pages: string[];
  /** Lines thrown away because they cited nothing or a passage not in its document, and edits naming a line not on the page. */
  dropped: number;
  error: string | null;
  done: number;
  total: number;
}

/** What one run did. */
export interface DreamResult {
  /** Documents read and filed this run, deleted ones included. */
  read: number;
  /** Documents unchanged since the last run: no model was called for them. */
  unchanged: number;
  /** Documents that could not be filed. They are tried again on the next run. */
  failed: { docId: string; error: string }[];
  /** Documents gone from the source. */
  removed: string[];
  /** Page writes from documents. */
  written: number;
  /** Pages made this run. */
  created: number;
  /** Lines thrown away because they cited nothing or a passage not in its document, and edits naming a line not on the page. */
  dropped: number;
  merges: number;
  /** Pages made out of sections of another that covered several topics. */
  splits: number;
  /** Pages put away because nobody needs them. */
  archived: number;
  renames: number;
  /** What the dream did to its own pages this run: merges, splits and pages put away. */
  findings: Finding[];
  pages: number;
  /** Characters in `_index.md`. */
  indexChars: number;
}

/**
 * A page's permanent identity. The slug is its file name and changes when the
 * page is renamed; the id never does. Kept in the state, not in the page's
 * front matter, which anyone who edits the page can change.
 */
export interface PageRecord {
  slug: string;
  title: string;
  /** live: a file. merged: its lines went into another page. archived: put away, because nobody needs it. deleted: a person removed its file, and it is never made again. */
  status: "live" | "merged" | "archived" | "deleted";
  /** A person brought it back after it was merged or put away. It is not merged, split or put away again. */
  kept?: true;
  /** For a merged page, the id of the page that has its lines now. That page may since have been merged too. */
  mergedInto: string | null;
}

/** What the dream keeps between runs. Page text is not in it: the files are the pages. */
export interface DreamState {
  version: 2;
  /** Each anchored document as it was last read. */
  docs: { [docId: string]: { title: string; hash: string; version?: string; text?: string; readAt: string } };
  /** Every page there has been, by its permanent id. */
  pages: { [pageId: string]: PageRecord };
  /** Slugs merged or renamed away, and where they went. */
  moved: { [slug: string]: string };
  /**
   * Documents whose filing failed partway, as they were when it failed. Pages
   * they wrote before the failure cite this text; the document is filed again
   * on the next run, shown the change from its entry in `docs`.
   */
  pending?: { [docId: string]: { title: string; text?: string } };
  /** Links lint added, as "from to" page ids: one a person took out is not added again. */
  linked?: string[];
  /** Lines `mark` put on pages, so the next one can take them off again. */
  marks?: string[];
}

export const STATE_FILE = ".dream/state.json";
export const LOG_FILE = "log.md";
/** Where a page merged away or put away is kept as it was. Put its file back in the folder and it is the same page again. */
export const ARCHIVE_DIR = "_archive/";
/** Written by earlier versions. Removed when found. */
const OLD_FLAGS_FILE = "_flags.md";
export const DEFAULT_INDEX_BUDGET = 6000;
export const LINT_FILE = "_lint.md";
export const LINT_REPORT = ".dream/lint.json";
export const DEFAULT_LINT_BATCH_CHARS = 400_000;

/** The slug of a page file, or null for files that are not pages (the index, the log, anything under a folder). */
export function pageSlugOf(path: string): string | null {
  return path !== LOG_FILE && /^[a-z0-9][a-z0-9-]*\.md$/.test(path) ? path.slice(0, -3) : null;
}

/** A change to one anchored document: `before` is null for a new one, `text` is null for a deleted one. */
interface Arrival {
  id: string;
  title: string;
  text: string | null;
  before: string | null;
  version?: string;
}

/** The page with this file name that is live, or that is gone in one way. */
function recordOf(state: DreamState, slug: string, status: PageRecord["status"]): PageRecord | undefined {
  return Object.values(state.pages).find((p) => p.slug === slug && p.status === status);
}

/** What one run works with. */
interface Run {
  state: DreamState;
  pages: Map<string, Page>;
  textsOf: TextsOf;
  /** Documents in the source this run: a page lists only these as its sources. */
  live: ReadonlySet<string>;
  today: string;
  result: DreamResult;
}

/**
 * The dream. Reads anchored documents and keeps agent memory from them: topic
 * pages of notes that the model writes and code checks, and an `_index.md`
 * to read into every session. It never writes a document, only the memory.
 *
 * The files are the pages. A person or another agent may edit one, and the
 * next run builds on their edit. The one rule code holds every page to: a
 * line that is new must cite a passage that is really in an anchored
 * document, or it is thrown away.
 *
 * Work follows the change. An unchanged document costs nothing. A changed one
 * costs a call to pick the pages it touches, then a call per few pages to
 * edit them, shown what changed. That call returns line edits, not pages, so
 * it costs what is new. One organizer call then merges, splits, renames and puts
 * away pages. Where
 * documents disagree is not the dream's to find: that is the whole-document
 * check (check/check.ts).
 */
/** A document that adds nothing to memory while this many of its lines are thrown away has failed. */
const NONE_KEPT = 3;

export class Dream {
  readonly model: Model;
  readonly memory: MemoryDir;
  private readonly indexBudget: number;
  private readonly lintBatchChars: number;
  private readonly concurrency: number;
  private readonly pagesPerCall: number;
  private readonly keepText: boolean;
  private readonly now: () => Date;
  private readonly onDoc: ((event: DreamDocEvent) => void) | null;
  private readonly stopping: (() => boolean) | undefined;
  private readonly saver = new Saver();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(options: DreamOptions) {
    this.model = options.model;
    this.memory = options.memory;
    this.indexBudget = options.indexBudget ?? DEFAULT_INDEX_BUDGET;
    this.lintBatchChars = options.lintBatchChars ?? DEFAULT_LINT_BATCH_CHARS;
    this.concurrency = options.concurrency ?? 4;
    this.pagesPerCall = options.pagesPerCall ?? 4;
    this.keepText = options.keepText ?? true;
    this.now = options.now ?? (() => new Date());
    this.onDoc = options.onDoc ?? null;
    this.stopping = options.stopping;
  }

  /** What the dream keeps between runs. A state from an older version is set aside: every document is read again. */
  async state(): Promise<DreamState> {
    const text = await this.memory.read(STATE_FILE);
    const state = text ? (JSON.parse(text) as DreamState) : null;
    // A state written before pages had ids has no `pages`: they get theirs on the next run.
    return { version: 2, docs: {}, moved: {}, pages: {}, ...(state?.version === 2 ? state : {}) };
  }

  /** Every page in memory, by slug. Stubs left by merges and renames are not pages. */
  async pages(): Promise<Map<string, Page>> {
    const pages = new Map<string, Page>();
    for (const path of await this.memory.list()) {
      const slug = pageSlugOf(path);
      const text = slug ? await this.memory.read(path) : null;
      if (slug && text !== null && stubTarget(text) === null) pages.set(slug, parsePage(slug, text));
    }
    return pages;
  }

  /**
   * Read what changed and update memory from it. A document in `forget` leaves
   * no trace: where a deleted one becomes history, every line that quotes this
   * one goes, and a page left with no lines goes too. No model is asked.
   */
  async run(source: Source, options: { forget?: readonly string[] } = {}): Promise<DreamResult> {
    await this.refuseForeignFiles();
    const state = await this.state();
    const pages = await this.pages();
    await this.identify(state, pages);
    await this.forget(state, pages, new Set(options.forget));
    withoutMarks(state, pages);
    const now = this.now().toISOString();
    const result: DreamResult = { read: 0, unchanged: 0, failed: [], removed: [], written: 0, created: 0, dropped: 0, merges: 0, splits: 0, archived: 0, renames: 0, findings: [], pages: 0, indexChars: 0 };

    const arrivals: Arrival[] = [];
    const texts = new Map<string, string[]>();
    const present = new Set<string>();
    for await (const doc of source.list()) {
      present.add(doc.id);
      const known = state.docs[doc.id];
      const before = known?.text ?? doc.previousText ?? (known && known.hash !== hashOf(doc.text) ? quotedFrom(pages, doc.id) : null);
      const tried = state.pending?.[doc.id]?.text ?? null;
      texts.set(doc.id, [...new Set([doc.text, before, tried].filter((t) => t !== null))]);
      const version = doc.version === undefined ? {} : { version: doc.version };
      if (known?.hash === hashOf(doc.text)) {
        result.unchanged++;
        Object.assign(known, version);
      } else arrivals.push({ id: doc.id, title: doc.title ?? titleOf(doc.text, doc.id), text: doc.text, before, ...version });
    }
    for (const id of Object.keys(state.pending ?? {})) if (!present.has(id)) delete state.pending![id];
    for (const [id, was] of Object.entries(state.docs)) {
      if (present.has(id)) continue;
      const text = was.text ?? quotedFrom(pages, id);
      texts.set(id, [text]);
      arrivals.push({ id, title: was.title, text: null, before: text });
    }

    const run: Run = { state, pages, textsOf: (id) => texts.get(id) ?? null, live: present, today: now.slice(0, 10), result };
    let done = 0;
    const all = await inPool(arrivals, this.concurrency, async (a) => {
      let filed: { pages: string[]; dropped: number } = { pages: [], dropped: 0 };
      let error: string | null = null;
      try {
        filed = await this.file(run, a);
        if (a.text === null) {
          delete state.docs[a.id];
          result.removed.push(a.id);
        } else {
          state.docs[a.id] = { title: a.title, hash: hashOf(a.text), ...(a.version === undefined ? {} : { version: a.version }), ...this.kept(a.text), readAt: now };
        }
        delete state.pending?.[a.id];
        result.read++;
        await this.save(state);
      } catch (e) {
        error = (e as Error).message;
        result.failed.push({ docId: a.id, error });
        // Pages written before the failure cite this text: keep it so they can be checked.
        if (a.text !== null) (state.pending ??= {})[a.id] = { title: a.title, ...this.kept(a.text) };
      }
      this.onDoc?.({ docId: a.id, title: a.title, pages: filed.pages, dropped: filed.dropped, error, done: ++done, total: arrivals.length });
    }, this.stopping);
    if (!all) {
      await this.save(state);
      throw new StoppedError("The dream was stopped between two documents.");
    }

    if (result.read > 0) await this.organize(run);
    await this.save(state);
    await this.render(run, now);
    await this.log(now, result);
    return result;
  }

  /**
   * Check the whole memory, after Karpathy's lint: topics with no page,
   * missing links, links to no page, citations whose passage is gone. It puts
   * the links right on the pages, and reports the rest: to `_lint.md` for
   * people, and to `.dream/lint.json`.
   * Run it after `run`, which reads the documents it checks against. When no
   * text is kept, give it the documents: without them citations go unchecked.
   */
  async lint(source?: Source): Promise<LintReport> {
    const state = await this.state();
    const given = new Map<string, { title: string; text: string }>();
    if (source) for await (const doc of source.list()) given.set(doc.id, { title: doc.title ?? titleOf(doc.text, doc.id), text: doc.text });
    const docOf = (id: string) => {
      const kept = state.pending?.[id] ?? state.docs[id];
      return given.get(id) ?? (kept?.text === undefined ? null : { title: kept.title, text: kept.text });
    };
    const all = await this.pages();
    // A page someone wrote since the last run has no id yet.
    await this.identify(state, all);
    const pages = [...all.values()].filter((p) => p.pinned || p.body.trim());
    const now = this.now().toISOString();
    const { report, changed, linked } = await lint({
      model: this.model,
      pages,
      docOf,
      idOf: (slug) => this.idOf(state, slug),
      moved: state.moved,
      marks: new Set(state.marks),
      linked: new Set(state.linked),
      builtAt: now,
      batchChars: this.lintBatchChars,
    });
    for (const page of changed) await this.memory.write(`${page.slug}.md`, pageFile({ ...page, updated: now.slice(0, 10) }));
    state.linked = linked;
    await this.save(state);
    await this.memory.write(LINT_FILE, renderLint(report, new Map(Object.entries(state.pages).map(([id, p]) => [id, p.slug]))));
    await this.memory.write(LINT_REPORT, JSON.stringify(report, null, 2));
    const before = (await this.memory.read(LOG_FILE)) ?? "# Dream log\n";
    const line = `- ${now.slice(0, 16).replace("T", " ")}: lint checked ${report.pages} pages: ${counts(report)}.`;
    await this.memory.write(LOG_FILE, `${before.trimEnd()}\n${line}\n`);
    return report;
  }

  /**
   * Say on each page where a passage it rests on is out of date or disputed,
   * with the other document's words. Give it everything the check knows: a
   * mark from before whose disagreement is not in `found` is taken off. No
   * model is asked, and a folder with no memory in it is left alone. With the
   * documents, a page also says what rests on a change nobody has accepted yet.
   */
  async mark(found: readonly Disagreement[], source?: Source): Promise<void> {
    if ((await this.memory.read(STATE_FILE)) === null) return;
    const state = await this.state();
    const today = this.now().toISOString().slice(0, 10);
    const old = new Set(state.marks);
    const docs = new Map<string, Doc>();
    if (source) for await (const doc of source.list()) docs.set(doc.id, doc);
    const unaccepted = (c: Citation) => docs.has(c.docId) && isUnaccepted(docs.get(c.docId)!, c.quote);
    const marks = new Set<string>();
    for (const page of (await this.pages()).values()) {
      const next = markPage(page.body, found, old, today, unaccepted);
      for (const line of next.marks) marks.add(line);
      if (next.body === page.body) continue;
      const cited = [...new Set(citationsOf(next.body).map((c) => c.docId))].filter((id) => state.docs[id]);
      await this.memory.write(`${page.slug}.md`, pageFile({ ...page, body: next.body, sources: cited, updated: today }));
    }
    state.marks = [...marks];
    await this.save(state);
  }

  /**
   * Memory writes pages by name, so a folder that already holds someone's
   * documents would lose the ones a page is named after. A folder with no
   * memory in it yet may hold only pinned pages, which people write to ask for a topic.
   */
  private async refuseForeignFiles(): Promise<void> {
    if ((await this.memory.read(STATE_FILE)) !== null || (await this.memory.read("_index.md"))?.startsWith(INDEX_TITLE)) return;
    for (const path of await this.memory.list()) {
      if (!/\.mdx?$/i.test(path)) continue;
      if (!parsePage(path, (await this.memory.read(path))!).pinned) throw new Error(`Memory needs a folder of its own: ${path} is already there, and it is not a pinned page.`);
    }
  }

  private kept(text: string): { text?: string } {
    return this.keepText ? { text } : {};
  }

  /**
   * Match the page files to their ids. A page with no id gets one; a page whose
   * file is gone was deleted by a person; a deleted page whose file is back is
   * the same page again. A run stopped just after it moved a page leaves a
   * stub the state knows nothing about: the page went where the stub says.
   */
  private async identify(state: DreamState, pages: ReadonlyMap<string, Page>): Promise<void> {
    for (const record of Object.values(state.pages)) {
      if (record.status !== "live" || pages.has(record.slug)) continue;
      const target = stubTarget((await this.memory.read(`${record.slug}.md`)) ?? "");
      if (!target) {
        record.status = "deleted";
        continue;
      }
      state.moved[record.slug] = target;
      const into = Object.keys(state.pages).find((id) => state.pages[id] === recordOf(state, target, "live"));
      Object.assign(record, into ? { status: "merged", mergedInto: into } : { slug: target });
    }
    for (const page of pages.values()) {
      const gone = recordOf(state, page.slug, "live") ? undefined : recordOf(state, page.slug, "archived") ?? recordOf(state, page.slug, "merged");
      if (gone) {
        Object.assign(gone, { status: "live", mergedInto: null, kept: true });
        delete state.moved[page.slug];
        await this.memory.remove(`${ARCHIVE_DIR}${page.slug}.md`);
      }
      this.record(state, page);
    }
  }

  private async forget(state: DreamState, pages: Map<string, Page>, ids: ReadonlySet<string>): Promise<void> {
    if (ids.size === 0) return;
    const marks = new Set(state.marks);
    delete state.marks;
    for (const page of [...pages.values()]) {
      const lines = linesOf(page.body);
      // A mark may tell what a document said without citing it. The next check puts back the ones that still hold.
      const kept = lines.filter((line) => !marks.has(lineKey(line)) && !citationsOf(line).some((c) => ids.has(c.docId)));
      if (kept.length === lines.length && !page.sources.some((id) => ids.has(id))) continue;
      if (page.pinned || kept.some((l) => l.trim() && !/^#{1,6}\s/.test(l))) {
        // The description may tell what the document said: the organizer writes a new one. A pinned page's is a person's.
        const next: Page = { ...page, body: kept.join("\n").trim(), sources: page.sources.filter((id) => !ids.has(id)), description: page.pinned ? page.description : "" };
        pages.set(page.slug, next);
        await this.memory.write(`${page.slug}.md`, pageFile(next));
        continue;
      }
      // Not "deleted": another document may still need a page of this name.
      pages.delete(page.slug);
      await this.memory.remove(`${page.slug}.md`);
      const gone = new Set(Object.keys(state.pages).filter((id) => state.pages[id] === recordOf(state, page.slug, "live")));
      for (const id of gone) {
        delete state.pages[id];
        for (const [from, record] of Object.entries(state.pages)) if (record.mergedInto === id) gone.add(from);
      }
      for (const from of Object.keys(state.moved)) {
        if (this.follow(state, from) !== page.slug) continue;
        delete state.moved[from];
        await this.memory.remove(`${from}.md`);
      }
    }
    for (const id of ids) {
      delete state.docs[id];
      delete state.pending?.[id];
    }
    for (const path of await this.memory.list()) {
      if (path.startsWith(ARCHIVE_DIR) && citationsOf((await this.memory.read(path))!).some((c) => ids.has(c.docId))) await this.memory.remove(path);
    }
    // Reports quote documents. The next lint writes them again.
    await this.memory.remove(LINT_FILE);
    await this.memory.remove(LINT_REPORT);
    await this.save(state);
  }

  /** Note a page in the state, under the id it has or a new one. */
  private record(state: DreamState, page: Page): void {
    const known = recordOf(state, page.slug, "live") ?? recordOf(state, page.slug, "deleted");
    if (known) Object.assign(known, { title: page.title, status: "live" });
    else state.pages[randomUUID()] = { slug: page.slug, title: page.title, status: "live", mergedInto: null };
  }

  /** The permanent id of a live page. */
  private idOf(state: DreamState, slug: string): string {
    const record = recordOf(state, slug, "live");
    return Object.keys(state.pages).find((id) => state.pages[id] === record)!;
  }

  /** Hold every page in `slugs` while `work` runs, so no two writes to one page overlap. */
  private async holding<T>(slugs: readonly string[], work: () => Promise<T>): Promise<T> {
    const waits = slugs.map((s) => this.locks.get(s) ?? Promise.resolve());
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    for (const s of slugs) this.locks.set(s, mine);
    await Promise.all(waits);
    try {
      return await work();
    } finally {
      release();
      for (const s of slugs) if (this.locks.get(s) === mine) this.locks.delete(s);
    }
  }

  /** Where a slug lives now, following merges and renames. */
  private follow(state: DreamState, slug: string): string {
    const seen = new Set<string>();
    let at = slug;
    while (state.moved[at] && !seen.has(at)) {
      seen.add(at);
      at = state.moved[at]!;
    }
    return at;
  }

  /** File one document: pick the pages it touches, then edit them a few at a time. */
  private async file(run: Run, a: Arrival): Promise<{ pages: string[]; dropped: number }> {
    const { state, pages } = run;
    const shown: ShownDoc = { id: a.id, title: a.title, text: a.text ?? a.before! };
    const citing = [...pages.values()].filter((p) => p.sources.includes(a.id)).map((p) => p.slug);
    const fresh = new Map<string, NewPage>();
    const routed: string[] = [];
    if (a.text !== null) {
      const route = parseRoute(await this.model.complete(routeRequest(outlineOf([...pages.values()]), shown, Object.values(state.pages).filter((p) => p.status === "deleted"))));
      for (const slug of route.existing) if (pages.has(this.follow(state, slug))) routed.push(this.follow(state, slug));
      for (const page of route.created) {
        const slug = this.follow(state, page.slug);
        if (pages.has(slug)) routed.push(slug);
        else if (!recordOf(state, slug, "deleted")) fresh.set(slug, { ...page, slug });
      }
    }
    const targets = [...new Set([...citing, ...routed, ...fresh.keys()])];

    const wrote: string[] = [];
    let dropped = 0;
    for (let i = 0; i < targets.length; i += this.pagesPerCall) {
      const batch = targets.slice(i, i + this.pagesPerCall);
      await this.holding(batch, async () => {
        const current = batch.map((slug) => pages.get(slug) ?? blank(fresh.get(slug)!, run.today));
        const answer = await this.model.complete(writeRequest(shown, changeOf(a.before, a.text), current, run.today, targets.length > this.pagesPerCall));
        for (const w of parseEdits(answer, batch)) {
          const page = current.find((p) => p.slug === w.slug)!;
          const applied = applyEdits(page.body, w.edits, run.today, w.summary);
          const checked = checkBody(applied.body, new Set([...lineKeys(page.body), ...applied.moved]), run.textsOf);
          dropped += checked.dropped.length + applied.missed;
          const isNew = !pages.has(page.slug);
          if (isNew && !linesOf(checked.body).some((l) => l.trim() && !/^#{1,6}\s/.test(l))) continue;
          const next: Page = { ...page, title: page.pinned ? page.title : w.title || page.title, description: page.pinned ? page.description : w.description || page.description, body: checked.body, sources: checked.sources.filter((id) => run.live.has(id)), updated: run.today };
          if (!isNew && next.body === page.body && next.title === page.title && next.description === page.description && next.sources.join() === page.sources.join()) continue;
          await this.put(run, next);
          if (isNew) run.result.created++;
          run.result.written++;
          wrote.push(page.slug);
        }
      });
    }
    run.result.dropped += dropped;
    // Said out loud: a document nothing could be kept from looks the same as one with nothing to say.
    if (wrote.length === 0 && dropped >= NONE_KEPT) throw new Error(`Nothing was filed: none of the ${dropped} lines written from it quote a passage that is in it.`);
    return { pages: wrote, dropped };
  }

  /** One organizer call, then its merges, splits, pages to put away and renames. A failed call or merge leaves memory as it was. */
  private async organize(run: Run): Promise<void> {
    const { state, pages, result } = run;
    if (pages.size === 0) return;
    /** The page is the dream's to move: nobody asked for it, or brought it back. */
    const free = (page: Page) => !page.pinned && !recordOf(state, page.slug, "live")!.kept;
    const isLinked = (slug: string) => [...pages.values()].some((p) => p.slug !== slug && linksIn(p.body).some((l) => this.follow(state, l) === slug));
    let plan;
    try {
      plan = parseOrganize(await this.model.complete(organizeRequest([...pages.values()], (p) => [free(p) || p.pinned ? "" : "kept", isLinked(p.slug) ? "" : "nothing links to it"])));
    } catch {
      return;
    }

    for (const { slug, domain, description } of plan.pages) {
      const page = pages.get(slug);
      const described = page?.pinned ? page.description : description || page?.description;
      if (!page || ((!domain || domain === page.domain) && described === page.description)) continue;
      await this.put(run, { ...page, domain: domain || page.domain, description: described! });
    }

    for (const { from, into, reason } of plan.merges) {
      const gone = pages.get(from);
      const kept = pages.get(into);
      if (!gone || !kept || !free(gone)) continue;
      let merged;
      try {
        merged = parsePages(await this.model.complete(mergeRequest(kept, gone)), [into])[0];
      } catch {
        continue;
      }
      if (!merged) continue;
      const checked = checkBody(merged.body, lineKeys(kept.body, gone.body), run.textsOf);
      result.dropped += checked.dropped.length;
      await this.put(run, { ...kept, title: kept.pinned ? kept.title : merged.title || kept.title, description: kept.pinned ? kept.description : merged.description || kept.description, body: checked.body, sources: checked.sources.filter((id) => run.live.has(id)), updated: run.today });
      const id = this.idOf(state, from);
      const intoId = this.idOf(state, into);
      await this.memory.write(`${ARCHIVE_DIR}${from}.md`, pageFile(gone));
      Object.assign(state.pages[id]!, { status: "merged", mergedInto: intoId });
      await this.moveAway(run, from, into);
      result.merges++;
      result.findings.push({ id: idOf("merge", id, intoId), kind: "orphan_page", action: "merge", reason: reason || `It covered the same topic as ${kept.title}.`, targets: [{ in: "page", id, title: gone.title, anchor: null, into: intoId }], evidence: [{ in: "page", id: intoId, title: kept.title, anchor: null }] });
    }

    for (const { slug, parts, reason } of plan.splits) {
      const whole = pages.get(slug);
      if (!whole || !free(whole)) continue;
      const id = this.idOf(state, slug);
      const targets: FindingTarget[] = [];
      let page = whole;
      for (const part of parts) {
        const cut = takeSections(page.body, part.sections);
        // Every page keeps something to say, and none takes a name in use, or one a person deleted.
        if (!saysSomething(cut.taken) || !saysSomething(cut.body) || pages.has(part.slug) || state.moved[part.slug] || recordOf(state, part.slug, "deleted")) continue;
        const cited = (body: string) => page.sources.filter((s) => citationsOf(body).some((c) => c.docId === s));
        await this.put(run, { ...page, slug: part.slug, title: part.title, description: part.description, body: cut.taken, sources: cited(cut.taken), updated: run.today });
        const link = applyEdits(cut.body, [{ op: "add", section: "See also", line: `- [[${part.slug}]] ${part.title}`, old: "" }], run.today);
        page = { ...page, body: link.body, sources: cited(link.body), updated: run.today };
        await this.put(run, page);
        targets.push({ in: "page", id, title: whole.title, anchor: anchorOf(whole.body, linesOf(cut.taken)[0]!), into: this.idOf(state, part.slug) });
        result.splits++;
      }
      if (targets.length) result.findings.push({ id: idOf("split", id, ...targets.map((t) => t.into!)), kind: "mixed_page", action: "split", reason: reason || "It covered several topics.", targets, evidence: [] });
    }

    for (const { slug, reason } of plan.archives) {
      const page = pages.get(slug);
      if (!page || !free(page) || isLinked(slug)) continue;
      const id = this.idOf(state, slug);
      await this.memory.write(`${ARCHIVE_DIR}${slug}.md`, pageFile(page));
      state.pages[id]!.status = "archived";
      pages.delete(slug);
      await this.memory.remove(`${slug}.md`);
      result.archived++;
      result.findings.push({ id: idOf("archive", id), kind: "orphan_page", action: "archive", reason: reason || "Nothing links to it, and nobody needs it.", targets: [{ in: "page", id, title: page.title, anchor: null }], evidence: [] });
    }

    for (const { slug, newSlug, title } of plan.renames) {
      const page = pages.get(slug);
      if (!page || page.pinned) continue;
      if (newSlug === slug || pages.has(newSlug) || recordOf(state, newSlug, "deleted")) {
        if (title && title !== page.title) await this.put(run, { ...page, title });
        continue;
      }
      recordOf(state, slug, "live")!.slug = newSlug;
      await this.put(run, { ...page, slug: newSlug, title: title || page.title });
      await this.moveAway(run, slug, newSlug);
      result.renames++;
    }
    for (const old of Object.keys(state.moved)) {
      const to = this.follow(state, old);
      if (to === state.moved[old]) continue;
      state.moved[old] = to;
      await this.memory.write(`${old}.md`, `MOVED TO [[${to}]]\n`);
    }
  }

  /** A page that went somewhere else: its file becomes a stub, and links to it point to where it went. */
  private async moveAway(run: Run, from: string, to: string): Promise<void> {
    run.pages.delete(from);
    run.state.moved[from] = to;
    delete run.state.moved[to];
    await this.memory.write(`${from}.md`, `MOVED TO [[${to}]]\n`);
    for (const page of [...run.pages.values()]) {
      const body = repoint(page.body, from, to);
      if (body !== page.body) await this.put(run, { ...page, body });
    }
  }

  private async put(run: Run, page: Page): Promise<void> {
    run.pages.set(page.slug, page);
    this.record(run.state, page);
    await this.memory.write(`${page.slug}.md`, pageFile(page));
  }

  /** Write the index, and remove index files no longer needed. */
  private async render(run: Run, now: string): Promise<void> {
    const pages = [...run.pages.values()].filter((p) => p.pinned || p.body.trim());
    const files = renderIndex(pages, { builtAt: now, documents: Object.keys(run.state.docs).length }, this.indexBudget);
    for (const path of await this.memory.list()) {
      if ((path.startsWith("_index/") || path === OLD_FLAGS_FILE) && !files.has(path)) await this.memory.remove(path);
    }
    for (const [path, text] of files) if ((await this.memory.read(path)) !== text) await this.memory.write(path, text);
    run.result.pages = pages.length;
    run.result.indexChars = files.get("_index.md")!.length;
  }

  private async save(state: DreamState): Promise<void> {
    await this.saver.save(() => this.memory.write(STATE_FILE, JSON.stringify(state, null, 2)));
  }

  /** One line per run in `log.md`, so a person can see the memory's history at a glance. */
  private async log(now: string, r: DreamResult): Promise<void> {
    const before = (await this.memory.read(LOG_FILE)) ?? "# Dream log\n";
    const failed = r.failed.length ? `, ${r.failed.length} failed` : "";
    const line = `- ${now.slice(0, 16).replace("T", " ")}: read ${r.read} documents (${r.unchanged} unchanged${failed}), wrote ${r.written} pages (${r.created} new), dropped ${r.dropped} lines, ${r.merges} merges, ${r.splits} splits, ${r.archived} put away, ${r.renames} renames, ${r.pages} pages.`;
    await this.memory.write(LOG_FILE, `${before.trimEnd()}\n${line}\n`);
  }
}

/**
 * Take the check's marks off the pages a run works on. The writer would take
 * them for the page's own lines and move one to History, where nothing takes
 * it off again. A page the run does not write keeps its marks in memory, and
 * the next check puts back the ones that still hold.
 */
function withoutMarks(state: DreamState, pages: Map<string, Page>): void {
  const marks = new Set(state.marks);
  for (const page of [...pages.values()]) {
    const lines = linesOf(page.body);
    const own = lines.filter((line) => !marks.has(lineKey(line)));
    if (own.length === lines.length) continue;
    const body = own.join("\n");
    const cited = new Set(citationsOf(body).map((c) => c.docId));
    pages.set(page.slug, { ...page, body, sources: page.sources.filter((id) => cited.has(id)) });
  }
}

/** What pages quote from a document: all there is of what it said before, when no text is kept. */
const quotedFrom = (pages: ReadonlyMap<string, Page>, docId: string) =>
  [...pages.values()].flatMap((p) => citationsOf(p.body)).flatMap((c) => (c.docId === docId ? [c.quote] : [])).join("\n");

/** An empty page, for a topic the router named. */
function blank(page: NewPage, today: string): Page {
  return { slug: page.slug, title: page.title, domain: page.domain, description: page.description, sources: [], updated: today, body: "", pinned: false, kind: "notes" };
}
