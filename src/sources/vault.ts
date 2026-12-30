import { setTimeout as sleep } from "node:timers/promises";

// The vault a run reads, over HTTP. Whoever starts the run says where its
// files are and gives a key for them, which can only read.

export interface SourceAddress {
  url: string;
  key: string;
}

/** A document a person wrote, or a page the dream did. */
export interface ListedFile {
  id: string;
  kind: "document" | "page";
}

/** A file as a list, a search or the changes tell of it. */
export interface FileEntry extends ListedFile {
  title: string;
  path: string;
  /** How it begins. */
  opens: string;
  updatedAt: string;
}

/** A file that changed since the last run. `deleted`: a person deleted it. `refused`: it is not the run's to read any more. */
export type ChangedFile = (FileEntry & { state: "changed" }) | (ListedFile & { state: "deleted" | "refused" });

/** One of the dream's pages. `deleted`: its file is in the trash. */
export interface PageEntry extends FileEntry {
  deleted?: true;
}

/** A document that agents opened, and on how many days of the last month they did. */
export interface UsedFile extends FileEntry {
  days: number;
}

/** What agents searched the vault for in the last month. */
export interface Searched {
  words: string;
  /** On how many days. */
  days: number;
  /** Whether a search for it ever gave something. */
  found: boolean;
}

/** A file that people laid out for the dream to fill in. */
export interface TemplateEntry {
  /** The template's id. It is no document: the run is told what it says here, and cites nothing from it. */
  id: string;
  title: string;
  text: string;
  /** Where the file goes that is filled from it. */
  path: string;
  /** The template changed since its file was filled last, or a run ended before it came to it. */
  changed?: true;
  /** The page's id of that file, and what it says now. Null when it was not made yet. */
  page: string;
  filled: string | null;
}

/** A disagreement found on an earlier run that nobody has settled, seen from one of its documents. */
export interface OpenFinding {
  id: string;
  reason: string;
  /** The passage it is about. Empty when it is about all of the document, which another one replaced. */
  quote: string;
  other: { id: string; quote: string };
  /** The document that replaced the other one, when one plainly did: then it is no open question, and only the correction waits for a person. */
  newer?: "this" | "other" | null;
}

/** Something that happened to a file. */
export interface SourceEvent {
  kind: string;
  at: string;
  actor: { name: string };
  /** `version`: the number to read the file with as it was then. `text`: the lines that were new. */
  fields: { version?: number; text?: string; gone?: string };
}

export interface SourceFile extends ListedFile {
  title: string;
  text: string;
  /** What `text` would say without the changes nobody has accepted yet, when it has any. */
  acceptedText?: string;
  /** Names this text, to ask for it again when the file has changed. */
  version: string;
  updatedAt: string;
  /** For a document: what is open about it. */
  findings?: OpenFinding[];
  /** For a document that was said to be out of date as a whole: a person says it still holds. */
  holds?: true;
}

/** Why a file cannot be read: a person deleted it, or it may not be read (any more). */
export type Missing = "deleted" | "refused";

/** The source did not answer, or would not. Its message is for the caller. */
export class SourceError extends Error {}

/** The source would not do what it was asked, whoever asks again. */
export class SourceRefusal extends SourceError {}

/** The key was good for one run, and that run is over. */
export class KeyOver extends SourceError {}

const TRIES = 4;
/** Pages that a document is looked for on. */
const MOST_CITING = 50;
/** Times a vault is asked to go on saving one result. */
const DONE_CALLS = 100;
/** Milliseconds one answer may take. */
const TIMEOUT_MS = 60_000;

const pathOf = (path: string, query: { [name: string]: string | number | null }) => {
  const given = Object.entries(query).flatMap(([name, value]) => (value === null ? [] : [[name, String(value)]]));
  return given.length ? `${path}?${new URLSearchParams(given)}` : path;
};

/** What an agent sees of a vault: Markbase answers it over HTTP, and FolderVault from files on this computer. */
export type AgentSource = Pick<VaultSource, "pages" | "changes" | "folder" | "search" | "citing" | "history" | "read"> & {
  /** A document that `[[slug]]` would open instead of a page of that name, or null. */
  clashOf?(slug: string): string | null;
  /** The lines a reader starts at, where they are kept elsewhere than on a page named __index__. */
  start?(): Promise<string[]>;
  /** The documents agents open most, the most used first. Left out where nobody counts it. */
  used?(): Promise<UsedFile[]>;
  /** What agents searched it for, what gave nothing first. Left out where nobody keeps it. */
  searched?(): Promise<Searched[]>;
  /** The files that people laid out for the dream. Left out where there are none. */
  templates?(): Promise<TemplateEntry[]>;
  /** Nothing is asked of a model any more: the run gives what it has. */
  over?: true;
};

/** The vault as it is, with nothing left to work through: a run over it gives what it had done before. */
export function withNothingChanged(vault: AgentSource): AgentSource {
  return {
    pages: () => vault.pages(),
    async *changes() {},
    folder: (...a) => vault.folder(...a),
    search: (...a) => vault.search(...a),
    citing: (id) => vault.citing(id),
    history: (...a) => vault.history(...a),
    read: (...a) => vault.read(...a),
    ...(vault.start && { start: () => vault.start!() }),
    over: true,
  };
}

export class VaultSource {
  private readonly at: SourceAddress;
  /** Before the first of its tries again. Each wait is twice the last. */
  private readonly retryMs: number;

  constructor(at: SourceAddress, retryMs: number) {
    this.at = at;
    this.retryMs = retryMs;
  }

  /** Every file the run may read. */
  async list(): Promise<ListedFile[]> {
    const files: ListedFile[] = [];
    for await (const part of this.parts<FileEntry>("/files")) files.push(...part);
    return files;
  }

  /** Every page of the dream's, the ones in the trash too. */
  async pages(): Promise<PageEntry[]> {
    const pages: PageEntry[] = [];
    for await (const part of this.parts<PageEntry>("/pages")) pages.push(...part);
    return pages;
  }

  /** The files that changed since the last run, some at a time. */
  changes(): AsyncGenerator<ChangedFile[]> {
    return this.parts<ChangedFile>("/changes");
  }

  /** The documents agents open most, the most used first. A vault that does not count it has none. */
  async used(): Promise<UsedFile[]> {
    const response = await this.get("/used");
    return response.status === 404 ? [] : (await this.answer<{ files: UsedFile[] }>(response, "listed")).files;
  }

  /** What agents searched the vault for. One that does not keep it has none. */
  async searched(): Promise<Searched[]> {
    const response = await this.get("/searched");
    return response.status === 404 ? [] : (await this.answer<{ searches: Searched[] }>(response, "listed")).searches;
  }

  /** The files that people laid out for the dream to fill in. A vault that has no such thing has none. */
  async templates(): Promise<TemplateEntry[]> {
    const response = await this.get("/templates");
    return response.status === 404 ? [] : (await this.answer<{ templates: TemplateEntry[] }>(response, "listed")).templates;
  }

  /** What is right inside a folder, one part of it. */
  async folder(folder: string, after: string | null): Promise<{ folders: string[]; files: FileEntry[]; next: string | null }> {
    return this.answer(await this.get(pathOf("/files", { folder, after })), "listed");
  }

  /** The files closest to some words, closest first. */
  async search(query: string, kind: "document" | "page" | null, limit: number): Promise<FileEntry[]> {
    const response = await this.get("/search", { query, limit, ...(kind && { kind }) });
    return (await this.answer<{ files: FileEntry[] }>(response, "searched")).files;
  }

  /** The dream's pages that cite a document. */
  async citing(docId: string): Promise<ListedFile[]> {
    return this.search(docId, "page", MOST_CITING);
  }

  /** What happened to a file, oldest first. `older` is where to go on for what came before. Null when it may not be read. */
  async history(id: string, before: number | null): Promise<{ events: SourceEvent[]; older?: number } | null> {
    const response = await this.get(pathOf(`/files/${encodeURIComponent(id)}/history`, { before }));
    return response.status === 404 || response.status === 410 ? null : this.answer(response, "read");
  }

  /** Tell the vault a run has ended, so its result is saved with nobody asking. A long result takes it several calls. */
  async done(run: string): Promise<void> {
    try {
      await this.tell("/done", { run });
    } catch (error) {
      // Someone who asked about the run got there first: its result is saved, and its key gone.
      if (!(error instanceof KeyOver)) throw error;
    }
  }

  /** Hand the vault what a run found, when the run is its owner's own. False when the vault had ended the run already. */
  async handIn(run: string, ended: { result: object; cost: number } | { error: string }): Promise<boolean> {
    try {
      await this.tell("/result", { run, ...ended });
      return true;
    } catch (error) {
      if (error instanceof KeyOver) return false;
      throw error;
    }
  }

  private async tell(path: string, body: object): Promise<void> {
    for (let call = 0; call < DONE_CALLS; call++) {
      const { saved } = await this.answer<{ saved: boolean }>(await this.get(path, body), "told");
      if (saved) return;
      await sleep(this.retryMs);
    }
    throw new SourceError("The vault did not finish saving the result.");
  }

  private async *parts<T>(path: string): AsyncGenerator<T[]> {
    for (let after: string | null = null; ; ) {
      const part: { files: T[]; next: string | null } = await this.answer(await this.get(pathOf(path, { after })), "listed");
      yield part.files;
      if (part.next === null) return;
      after = part.next;
    }
  }

  private async answer<T>(response: Response, done: string): Promise<T> {
    if (!response.ok) throw new SourceRefusal(`The vault's files could not be ${done} (${response.status}).`);
    return (await response.json()) as T;
  }

  /** A file, as it is or at a version: one that a read gave, or its number in the history. */
  async read(id: string, version: string | null = null): Promise<SourceFile | Missing> {
    const response = await this.get(pathOf(`/files/${encodeURIComponent(id)}`, { version }));
    if (response.ok) return (await response.json()) as SourceFile;
    // Only a plain "deleted" keeps what the file said, as history. Anything else that is not there is private.
    if (response.status === 410) return "deleted";
    if (response.status === 403 || response.status === 404) return "refused";
    throw new SourceError(`A file could not be read (${response.status}).`);
  }

  /** What a file said at a version read before, or null when the source cannot say. */
  async textAt(id: string, version: string): Promise<string | null> {
    const file = await this.read(id, version);
    return typeof file === "string" ? null : file.text;
  }

  private async get(path: string, body?: object): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${this.at.url.replace(/\/$/, "")}${path}`, {
        headers: { authorization: `Bearer ${this.at.key}`, ...(body && { "content-type": "application/json" }) },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
        // The key is for this address, and not for one it might point to.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }).catch(() => null);
      if (response?.status === 401) throw new KeyOver("The key for the vault's files does not work any more.");
      if (response && response.status !== 429 && response.status < 500) return response;
      if (attempt === TRIES) throw new SourceError("The vault's files could not be reached.");
      await sleep(this.retryMs * 2 ** (attempt - 1));
    }
  }
}
