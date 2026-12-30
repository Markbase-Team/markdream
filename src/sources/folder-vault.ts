import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { VaultAgent, WORK_FILE, type AgentOptions, type AgentResult } from "../agent/agent.ts";
import { anchorOf } from "../anchor.ts";
import { ARCHIVE_DIR, DEFAULT_INDEX_BUDGET, STATE_FILE } from "../dream/dream.ts";
import { renderIndex } from "../dream/index-file.ts";
import { FolderMemory } from "../dream/memory-dir.ts";
import { docsIn, marked, pageLinksOf } from "../agent/rules.ts";
import { outOfDateBy } from "../findings.ts";
import { citationsOf, currentLines, linkOf, pageFile, parsePage, saysSomething, stubTarget, withoutCitations, type Page } from "../dream/page.ts";
import { hashOf, linesOf, titleOf } from "../markdown.ts";
import { StoppedError } from "../pool.ts";
import { closest } from "../search.ts";
import { withNothingChanged, type AgentSource, type ChangedFile, type FileEntry, type ListedFile, type Missing, type OpenFinding, type PageEntry, type SourceEvent, type SourceFile } from "./vault.ts";
import type { Finding, FindingPlace } from "../types.ts";
import { FolderSource, type FolderOptions } from "./files.ts";

// A folder of markdown on this computer as the vault an agent works in: it
// answers what Markbase answers over HTTP, and saves what a run found. The
// documents are only read. Everything is written to a memory folder of its own:
//
//   <page>.md            the pages
//   _index.md            what an agent reads first
//   _findings.md         where documents disagree, for a person
//   _archive/            pages put away or merged, as they were
//   .dream/agent.json    what the vault remembers from one run to the next
//   .dream/read/         each document as the dream last read it
//   .dream/run/          a run in progress

/** There once an agent made this memory. */
export const AGENT_STATE_FILE = ".dream/agent.json";
const READ = ".dream/read/";
const RUN = ".dream/run/";
const SEEN = `${RUN}seen.json`;
export const FINDINGS_FILE = "_findings.md";
/** Files in one answer of `folder`. */
const PART = 200;
const OPENS = 300;

interface State {
  version: 1;
  /** The documents the dream has read, as they were then. */
  docs: { [id: string]: { hash: string; readAt: string } };
  pages: { [id: string]: { slug: string; title: string; status: "live" | "merged" | "archived" | "deleted" } };
  findings: Finding[];
  /** Where a reader starts: a line for each topic. */
  start?: string[];
}

interface Note {
  id: string;
  title: string;
  text: string;
  updatedAt: string;
}

interface PageFile extends Page {
  id: string;
  updatedAt: string;
}

export interface FolderVaultOptions extends Pick<FolderOptions, "exclude"> {
  /** Where memory is written. Defaults to `_agents` in the folder. */
  out?: string;
  now?: () => Date;
}

/** What a run did to the folder. */
export interface FolderRun extends AgentResult {
  /** Pages there are now, and disagreements that are open. */
  live: number;
  open: number;
  /** Pages a person changed during the run. They were left as they are, and what they cite is read again next time. */
  left: string[];
}

const slugIn = (path: string) => path.replace(/\.md$/, "");
const isPage = (path: string) => /^[a-z0-9][a-z0-9-]*\.md$/.test(path);
const stubTo = (slug: string) => `MOVED TO [[${slug}]]\n`;
const nameOf = (id: string) => basename(id).replace(/\.mdx?$/i, "").toLowerCase();
const cites = (text: string, docId: string) => citationsOf(text).some((c) => c.docId === docId);
/** The two documents of a disagreement, each with the passage a person looks at first. */
const sidesOf = (f: Finding): FindingPlace[] => [...f.targets, ...f.evidence].filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i);

export class FolderVault implements AgentSource {
  private readonly files: FolderMemory;
  private readonly source: FolderSource;
  private readonly now: () => Date;
  private notes = new Map<string, Note>();
  private pageFiles = new Map<string, PageFile>();
  private state: State = { version: 1, docs: {}, pages: {}, findings: [] };
  private obsidian = false;
  private leftOut: (id: string) => boolean = () => false;
  private leftOutPaths: string[] = [];

  constructor(folder: string, options: FolderVaultOptions = {}) {
    const out = resolve(options.out ?? join(folder, "_agents"));
    const inside = relative(folder, out).split(sep).join("/");
    this.files = new FolderMemory(out);
    this.source = new FolderSource(folder, { ...(options.exclude && { exclude: options.exclude }), ignore: (id) => id.startsWith(`${inside}/`) });
    this.now = options.now ?? (() => new Date());
  }

  /** Let an agent read what changed, and save what it found. One that is stopped or cut off saves what it was through with, now or at the start of the next. */
  async dream(options: Omit<AgentOptions, "source" | "files" | "now">): Promise<FolderRun> {
    const files = new FolderMemory(join(this.files.root, RUN));
    const run = (source: AgentSource) => new VaultAgent({ pages: true, ...options, source, files, now: this.now }).run();
    // With nothing changed no model is asked: it gives what it did before.
    const kept = () => run(withNothingChanged(this));
    await this.open();
    if ((await files.read(WORK_FILE)) !== null) {
      await this.save(await kept());
      await this.open();
    }
    await this.tidy();
    await this.files.write(SEEN, JSON.stringify(Object.fromEntries([...this.notes.values()].map((n) => [n.id, hashOf(n.text)]))));
    let result: AgentResult;
    try {
      result = await run(this);
    } catch (error) {
      if (!(error instanceof StoppedError)) throw error;
      result = await kept();
    }
    const left = await this.save(result);
    return { ...result, live: this.pageFiles.size, open: this.state.findings.length, left };
  }

  // What the agent sees.

  async pages(): Promise<PageEntry[]> {
    const gone = Object.entries(this.state.pages).flatMap(([id, p]): PageEntry[] => (p.status === "deleted" || p.status === "archived" ? [{ id, kind: "page", title: p.title, path: `${p.slug}.md`, opens: "", updatedAt: "", deleted: true }] : []));
    return [...[...this.pageFiles.values()].map(pageEntry), ...gone];
  }

  async *changes(): AsyncGenerator<ChangedFile[]> {
    const changed = [...this.notes.values()].filter((n) => this.state.docs[n.id]?.hash !== hashOf(n.text) && (n.text.trim() || this.state.docs[n.id]));
    const deleted = Object.keys(this.state.docs).filter((id) => !this.notes.has(id));
    yield [...changed.map((n) => ({ ...noteEntry(n), state: "changed" as const })), ...deleted.map((id) => ({ id, kind: "document" as const, state: "deleted" as const }))];
  }

  async folder(folder: string, after: string | null): Promise<{ folders: string[]; files: FileEntry[]; next: string | null }> {
    const prefix = folder.replace(/^\/+|\/+$/g, "");
    const under = [...this.notes.values()].filter((n) => !prefix || n.id.startsWith(`${prefix}/`)).map((n) => ({ n, rest: n.id.slice(prefix ? prefix.length + 1 : 0) }));
    const folders = [...new Set(under.flatMap(({ rest }) => (rest.includes("/") ? [rest.slice(0, rest.indexOf("/"))] : [])))];
    const here = under.filter(({ rest }) => !rest.includes("/")).map(({ n }) => n);
    const from = here.findIndex((n) => n.id === after) + 1;
    const files = here.slice(from, from + PART);
    return { folders: after === null ? folders.map((f) => (prefix ? `${prefix}/${f}` : f)) : [], files: files.map(noteEntry), next: from + PART < here.length ? files.at(-1)!.id : null };
  }

  async search(query: string, kind: "document" | "page" | null, limit: number): Promise<FileEntry[]> {
    const files = [...(kind === "page" ? [] : [...this.notes.values()].map((n) => ({ entry: noteEntry(n), text: `${n.id}\n${n.title}\n${n.text}` }))), ...(kind === "document" ? [] : [...this.pageFiles.values()].map((p) => ({ entry: pageEntry(p), text: `${p.slug}\n${p.title}\n${p.body}` })))];
    return closest(files, (f) => f.text, query, limit).map((f) => f.entry);
  }

  async citing(docId: string): Promise<ListedFile[]> {
    return [...this.pageFiles.values()].filter((p) => cites(p.body, docId)).map(pageEntry);
  }

  /** A folder has no history, so there are two versions at most: 1 as the last dream read it, and 2 as it is. */
  async history(id: string, before: number | null): Promise<{ events: SourceEvent[] } | null> {
    if (this.pageFiles.has(id) || before !== null) return { events: [] };
    const [note, known, old] = [this.notes.get(id), this.state.docs[id], await this.lastRead(id)];
    if (!note && old === null) return null;
    const events: SourceEvent[] = old === null ? [] : [{ kind: "doc.read", at: known!.readAt, actor: { name: "The last dream" }, fields: { version: 1 } }];
    if (note && note.text !== old) {
      const [was, is] = [linesOf(old ?? ""), linesOf(note.text)];
      const only = (a: readonly string[], b: readonly string[]) => a.filter((l) => l.trim() && !b.includes(l)).join("\n");
      events.push({ kind: "doc.edited", at: note.updatedAt, actor: { name: "Someone" }, fields: { version: events.length + 1, text: only(is, was), gone: only(was, is) } });
    }
    return { events };
  }

  async read(id: string, version: string | null = null): Promise<SourceFile | Missing> {
    const page = this.pageFiles.get(id);
    if (page && version === null) return { id, kind: "page", title: page.title, text: page.body, version: hashOf(page.body), updatedAt: page.updatedAt };
    const [note, old] = [this.notes.get(id), await this.lastRead(id)];
    if (version === null && !note) return this.state.docs[id] ? "deleted" : "refused";
    const text = version === null || version === (old === null ? "1" : "2") ? note?.text : version === "1" ? old : null;
    if (text === undefined || text === null) return "refused";
    const findings = version === null ? this.state.findings.flatMap((f) => openFor(f, id)) : [];
    return { id, kind: "document", title: note?.title ?? titleOf(text, id), text, version: hashOf(text), updatedAt: note?.updatedAt ?? this.state.docs[id]!.readAt, ...(findings.length > 0 && { findings }) };
  }

  async start(): Promise<string[]> {
    return this.state.start ?? [];
  }

  /** In Obsidian a link finds a file by its name wherever it is, so a page must not take the name of a note. */
  clashOf(slug: string): string | null {
    return this.obsidian ? ([...this.notes.keys(), ...this.leftOutPaths].find((id) => nameOf(id) === slug) ?? null) : null;
  }

  private async lastRead(id: string): Promise<string | null> {
    return this.state.docs[id] ? this.files.read(`${READ}${id}`) : null;
  }

  // Reading the folder.

  private async open(): Promise<void> {
    const paths = await this.files.list();
    const kept = await this.files.read(AGENT_STATE_FILE);
    if (kept === null) {
      if (paths.includes(STATE_FILE)) throw new Error("`markdream dream` made this memory. Give the agent a folder of its own with --out.");
      const foreign = paths.find((p) => /\.mdx?$/i.test(p) && !p.startsWith("."));
      if (foreign) throw new Error(`Memory needs a folder of its own: ${foreign} is already there.`);
    } else this.state = JSON.parse(kept) as State;
    this.obsidian = await this.source.isObsidian();
    this.leftOut = await this.source.leftOut();
    this.leftOutPaths = (await this.source.paths()).leftOut;
    this.notes = new Map();
    for await (const { id, title, text, updatedAt } of this.source.list()) this.notes.set(id, { id, title: title ?? titleOf(text, id), text, updatedAt: updatedAt! });
    await this.openPages(paths);
  }

  /** The page files, each with its id. A page whose file is gone was deleted by a person, and one whose file is back is the same page again. */
  private async openPages(paths: readonly string[]): Promise<void> {
    this.pageFiles = new Map();
    const { pages } = this.state;
    for (const path of paths.filter(isPage)) {
      const text = (await this.files.read(path))!;
      if (stubTarget(text) !== null) continue;
      const slug = slugIn(path);
      const known = Object.keys(pages).filter((id) => pages[id]!.slug === slug);
      const id = known.find((i) => pages[i]!.status === "live") ?? known[0] ?? randomUUID();
      const page = parsePage(slug, text);
      pages[id] = { slug, title: page.title, status: "live" };
      this.pageFiles.set(id, { ...page, id, updatedAt: (await stat(join(this.files.root, path))).mtime.toISOString() });
    }
    for (const [id, page] of Object.entries(pages)) if (page.status === "live" && !this.pageFiles.has(id)) page.status = "deleted";
  }

  /** What a run needs no model for: documents that were moved, documents that may not be read any more, and disagreements that are over. */
  private async tidy(): Promise<void> {
    const { docs } = this.state;
    const away = new Set(this.leftOutPaths.map(nameOf));
    const gone = Object.keys(docs).filter((id) => !this.notes.has(id));
    const fresh = [...this.notes.values()].filter((n) => !docs[n.id]);
    // Each is taken off the list as it is dealt with, so what they said is noted first.
    const said = new Map(gone.map((id) => [id, docs[id]!.hash]));
    for (const id of gone) {
      const same = fresh.filter((n) => hashOf(n.text) === said.get(id));
      const twin = gone.some((other) => other !== id && said.get(other) === said.get(id));
      if (this.leftOut(id) || (same.length === 0 && away.has(nameOf(id)))) await this.forget(id);
      else if (same.length === 1 && !twin) await this.move(id, same[0]!.id);
    }
    const holds = (p: FindingPlace) => this.notes.has(p.id) && (p.anchor === null || anchorOf(this.notes.get(p.id)!.text, p.anchor.exact) !== null);
    this.state.findings = this.state.findings.filter((f) => sidesOf(f).every(holds));
    await this.saveState();
  }

  private async move(from: string, to: string): Promise<void> {
    const text = (await this.lastRead(from)) ?? this.notes.get(to)!.text;
    for (const page of this.pageFiles.values()) {
      if (cites(page.body, from)) await this.writePage({ ...page, body: page.body.replaceAll(`](${linkOf(from)})`, `](${linkOf(to)})`) });
    }
    await this.files.write(`${READ}${to}`, text);
    await this.files.remove(`${READ}${from}`);
    this.state.docs[to] = this.state.docs[from]!;
    delete this.state.docs[from];
    this.state.start = (await this.start()).map((l) => l.replaceAll(`](${linkOf(from)})`, `](${linkOf(to)})`));
    for (const place of this.state.findings.flatMap((f) => [...f.targets, ...f.evidence])) if (place.id === from) place.id = to;
  }

  /** Leave no trace of a document in memory. */
  private async forget(id: string): Promise<void> {
    const without = (body: string) => linesOf(body).filter((l) => !cites(l, id)).join("\n");
    const told = new Set<string>();
    for (const page of [...this.pageFiles.values()]) {
      if (!cites(page.body, id)) continue;
      told.add(page.slug);
      const body = without(page.body);
      // Its description may tell what the document said.
      if (linesOf(body).some((l) => l.trim() && !/^#{1,6}\s/.test(l))) await this.writePage({ ...page, body, description: summaryOf(body) });
      else {
        this.pageFiles.delete(page.id);
        delete this.state.pages[page.id];
        await this.files.remove(`${page.slug}.md`);
      }
    }
    for (const path of (await this.files.list()).filter((p) => p.startsWith(ARCHIVE_DIR))) if (cites((await this.files.read(path))!, id)) await this.files.remove(path);
    await this.files.remove(`${READ}${id}`);
    delete this.state.docs[id];
    this.state.findings = this.state.findings.filter((f) => !sidesOf(f).some((p) => p.id === id));
    this.state.start = (await this.start()).filter((l) => !docsIn(l).includes(id) && !pageLinksOf(l).some((slug) => told.has(slug)));
  }

  // Saving.

  private async save(result: AgentResult): Promise<string[]> {
    const { pages, docs } = this.state;
    const left: string[] = [];
    /** Documents to read again. */
    const again = new Set<string>();
    for (const page of result.pages) {
      const before = pages[page.id];
      if (page.status !== "live") {
        const file = `${page.slug}.md`;
        const text = await this.files.read(file);
        // A save that was cut off may have come this far already.
        if (text !== null && stubTarget(text) === null) await this.files.write(`${ARCHIVE_DIR}${file}`, text);
        if (page.into) await this.files.write(file, stubTo(page.into.slug));
        else await this.files.remove(file);
        pages[page.id] = { slug: page.slug, title: page.title, status: page.status };
        this.pageFiles.delete(page.id);
        continue;
      }
      const now = before && (await this.files.read(`${before.slug}.md`));
      const written = now ? parsePage(before.slug, now) : null;
      if (page.base !== undefined && written?.body.trim() !== page.base.trim() && written?.body.trim() !== page.text.trim()) {
        left.push(before!.slug);
        for (const c of citationsOf(page.text)) again.add(c.docId);
        continue;
      }
      // A save that was cut off left the file, which looked like a page of its own.
      for (const [id, other] of Object.entries(pages)) {
        if (id === page.id || other.slug !== page.slug) continue;
        delete pages[id];
        this.pageFiles.delete(id);
      }
      if (before && before.slug !== page.slug) await this.files.write(`${before.slug}.md`, stubTo(page.slug));
      pages[page.id] = { slug: page.slug, title: page.title, status: "live" };
      await this.writePage({ domain: "", pinned: false, kind: "notes", sources: [], ...written, id: page.id, slug: page.slug, title: page.title, body: page.text, description: summaryOf(page.text), updated: "", updatedAt: "" });
    }
    const seen = JSON.parse((await this.files.read(SEEN)) ?? "{}") as { [id: string]: string };
    for (const id of result.done) {
      if (again.has(id)) continue;
      const note = this.notes.get(id);
      if (!note) {
        await this.files.remove(`${READ}${id}`);
        delete docs[id];
        // One that changed since it was read is read again.
      } else if (seen[id] === hashOf(note.text)) {
        await this.files.write(`${READ}${id}`, note.text);
        docs[id] = { hash: hashOf(note.text), readAt: this.now().toISOString() };
      }
    }
    const over = new Set([...result.settled, ...result.findings.map((f) => f.id)]);
    this.state.findings = [...this.state.findings.filter((f) => !over.has(f.id)), ...result.findings];
    this.state.start = result.start;
    await this.saveState();
    for (const path of (await this.files.list()).filter((p) => p.startsWith(RUN))) await this.files.remove(path);
    return left;
  }

  private async writePage(page: PageFile): Promise<void> {
    const now = this.now().toISOString();
    const next = { ...page, sources: [...new Set(citationsOf(page.body).map((c) => c.docId))], updated: now.slice(0, 10), updatedAt: now };
    await this.files.write(`${page.slug}.md`, pageFile(next));
    this.pageFiles.set(page.id, next);
  }

  /** What is remembered, and the two files made from it. */
  private async saveState(): Promise<void> {
    const now = this.now().toISOString();
    const stale = outOfDateBy(this.state.findings);
    const inDocuments = (await this.start()).filter((l) => docsIn(l).length > 0).map((l) => marked(l, stale));
    const index = renderIndex([...this.pageFiles.values()], { builtAt: now, documents: Object.keys(this.state.docs).length, inDocuments }, DEFAULT_INDEX_BUDGET);
    for (const path of (await this.files.list()).filter((p) => p.startsWith("_index/") && !index.has(p))) await this.files.remove(path);
    for (const [path, text] of index) await this.files.write(path, text);
    if (this.state.findings.length) await this.files.write(FINDINGS_FILE, findingsFile(this.state.findings, now.slice(0, 10)));
    else await this.files.remove(FINDINGS_FILE);
    await this.files.write(AGENT_STATE_FILE, JSON.stringify(this.state));
  }
}

const noteEntry = (n: Note): FileEntry & { kind: "document" } => ({ id: n.id, kind: "document", title: n.title, path: n.id, opens: n.text.slice(0, OPENS), updatedAt: n.updatedAt });
const pageEntry = (p: PageFile): FileEntry => ({ id: p.id, kind: "page", title: p.title, path: `${p.slug}.md`, opens: p.body.slice(0, OPENS), updatedAt: p.updatedAt });

/** The first thing a page says, for the index. */
function summaryOf(body: string): string {
  const first = currentLines(body).find((l) => l.trim() && (!saysSomething(body) || citationsOf(l).length > 0)) ?? "";
  return withoutCitations(first).replace(/^\s*[-*]\s+/, "").replace(/\s+/g, " ").trim();
}

function openFor(f: Finding, id: string): OpenFinding[] {
  const sides = sidesOf(f);
  const [mine, other] = [sides.find((p) => p.id === id), sides.find((p) => p.id !== id)];
  return mine && other ? [{ id: f.id, reason: f.reason, quote: mine.anchor?.exact ?? "", other: { id: other.id, quote: other.anchor?.exact ?? "" }, newer: f.kind === "outdated" ? (f.evidence.includes(mine) ? "this" : "other") : null }] : [];
}

/** Where documents disagree, for a person to read and put right. */
function findingsFile(findings: readonly Finding[], today: string): string {
  const flat = (text: string) => text.replace(/\s+/g, " ").trim();
  const place = (p: FindingPlace, says: string) => `- ${says} [${p.title.replace(/[[\]]/g, "")}](${linkOf(p.id)})${p.anchor ? `, line ${p.anchor.line}: "${flat(p.anchor.exact)}"` : ", all of it"}`;
  const blocks = findings.map((f) => {
    const later = f.from && f.from > today ? ` From ${f.from}` : "";
    return [
      `## ${f.kind === "outdated" ? "Out of date" : "Conflict"}: ${flat(f.reason)}${later}`,
      "",
      ...f.targets.flatMap((t) => [place(t, f.kind === "outdated" ? "Old:" : "One side:"), ...(t.newText === undefined ? [] : [`  - ${f.kind === "outdated" ? "It should say" : "If the other is right, it should say"}: "${flat(t.newText)}"`])]),
      ...f.evidence.map((e) => place(e, "New:")),
    ].join("\n");
  });
  return `# Where your documents disagree\n\nNothing was changed in them. Correct a document, and its entry here goes away at the next dream.\n\n${blocks.join("\n\n")}\n`;
}
