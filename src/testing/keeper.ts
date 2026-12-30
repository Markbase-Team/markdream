import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hashOf } from "../markdown.ts";
import type { OpenFinding, Searched, SourceEvent, SourceFile, TemplateEntry } from "../sources/vault.ts";

/** The key a run is given for the vault. */
export const KEY = "key-for-this-run";
/** Files in one answer of a keeper's list. */
const PART = 2;
/** A vault kept by someone else, who serves it to a run. */
export class Keeper {
  readonly documents = new Map<string, { title: string; text: string; acceptedText?: string; holds?: true }>();
  readonly deleted = new Set<string>();
  readonly pages = new Map<string, { title: string; text: string }>();
  readonly old = new Map<string, string>();
  readonly asked: string[] = [];
  /** The one key that opens it. */
  key = KEY;
  /** Statuses to answer the next requests with, before any file. */
  readonly fail: number[] = [];
  /** What an agent is told changed, and what each document has open. */
  changed: { id: string; state?: "deleted" | "refused" }[] = [];
  readonly findings = new Map<string, OpenFinding[]>();
  readonly events: SourceEvent[] = [];
  /** The runs it was told had ended, a call each, how it answers, and the calls it needs to save the next one. */
  readonly told: string[] = [];
  /** What was handed in with those calls, by a run its owner does. */
  readonly handed: object[] = [];
  doneStatus = 200;
  saving = 0;
  /** Documents that agents opened, and on how many days. Null: it does not count that. */
  used: Map<string, number> | null = null;
  /** What agents searched for. Null: it does not keep that. */
  searches: Searched[] | null = null;
  /** Files laid out to be filled in. Null: it has no such thing. */
  templates: TemplateEntry[] | null = null;
  /** Documents in the listing of its folder. */
  listed: string[] = [];
  /** Pages whose file is in the trash. */
  readonly trashed = new Set<string>();
  private readonly server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, "http://vault");
    this.asked.push(request.url!);
    const answer = (status: number, body: object = {}) => response.writeHead(status, status === 302 ? { location: "/files" } : {}).end(JSON.stringify(body));
    if (this.fail.length) return answer(this.fail.shift()!);
    if (request.headers.authorization !== `Bearer ${this.key}`) return answer(401);
    if (pathname === "/api/files" && searchParams.has("folder")) {
      const folder = searchParams.get("folder");
      if (folder === "nowhere") return answer(400);
      if (folder === "Knowledge" && this.listed.length) return answer(200, { folders: ["deep"], files: this.listed.map((id) => ({ id, kind: "document", title: this.documents.get(id)!.title })), next: null });
      return answer(200, folder ? { folders: [], files: [], next: null } : { folders: ["Knowledge"], files: [], next: searchParams.has("after") ? null : "f1" });
    }
    if (pathname === "/api/files") {
      const all = [...[...this.documents.keys()].map((id) => ({ id, kind: "document" })), ...[...this.pages.keys()].map((id) => ({ id, kind: "page" }))];
      const from = all.findIndex((f) => f.id === searchParams.get("after")) + 1;
      const files = all.slice(from, from + PART);
      return answer(200, { files, next: from + PART < all.length ? files.at(-1)!.id : null });
    }
    const entry = (id: string) => {
      const file = this.documents.get(id) ?? this.pages.get(id)!;
      return { id, kind: this.pages.has(id) ? "page" : "document", title: file.title, path: this.pages.has(id) ? `dream/${file.title.toLowerCase()}.md` : `Knowledge/${file.title}.md`, opens: file.text.slice(0, 300), updatedAt: "2026-12-20T00:00:00.000Z" };
    };
    if (pathname === "/api/done" || pathname === "/api/result") {
      const chunks: Buffer[] = [];
      request.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { run: string };
        this.told.push(body.run);
        if (pathname === "/api/result") this.handed.push(body);
        answer(this.doneStatus, { saved: this.saving-- <= 0 });
      });
      return;
    }
    if (pathname === "/api/pages") return answer(200, { files: [...this.pages.keys()].map((id) => ({ ...entry(id), ...(this.trashed.has(id) && { deleted: true }) })), next: null });
    if (pathname === "/api/used") return this.used ? answer(200, { files: [...this.used].map(([id, days]) => ({ ...entry(id), days })) }) : answer(404);
    if (pathname === "/api/templates") return this.templates ? answer(200, { templates: this.templates }) : answer(404);
    if (pathname === "/api/searched") return this.searches ? answer(200, { searches: this.searches }) : answer(404);
    if (pathname === "/api/changes") {
      const from = this.changed.findIndex((f) => f.id === searchParams.get("after")) + 1;
      const files = this.changed.slice(from, from + 24).map(({ id, state }) => (state ? { id, kind: "document", state } : { ...entry(id), state: "changed" }));
      return answer(200, { files, next: from + 24 < this.changed.length ? files.at(-1)!.id : null });
    }
    if (pathname === "/api/search") {
      const chunks: Buffer[] = [];
      request.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
        const { query, kind, limit } = JSON.parse(Buffer.concat(chunks).toString()) as { query: string; kind?: string; limit: number };
        const has = (id: string) => query.toLowerCase().split(" ").some((w) => `${entry(id).title}\n${(this.documents.get(id) ?? this.pages.get(id)!).text}`.toLowerCase().includes(w));
        const ids = [...(kind === "page" ? [] : this.documents.keys()), ...(kind === "document" ? [] : this.pages.keys())];
        answer(200, { files: ids.filter((id) => !this.trashed.has(id) && has(id)).slice(0, limit).map(entry) });
      });
      return;
    }
    if (pathname.endsWith("/history")) return this.documents.has(pathname.split("/").at(-2)!) ? answer(200, { events: this.events, ...(searchParams.has("before") ? {} : { older: 3 }) }) : answer(404);
    const id = decodeURIComponent(pathname.slice("/api/files/".length));
    const doc = this.documents.get(id) ?? this.pages.get(id);
    if (!doc) return answer(this.deleted.has(id) ? 410 : 404);
    const version = searchParams.get("version");
    if (version !== null && !this.old.has(version)) return answer(404);
    this.old.set(hashOf(doc.text), doc.text);
    const text = version === null ? doc.text : this.old.get(version)!;
    const file: SourceFile = { id, kind: this.pages.has(id) ? "page" : "document", updatedAt: "2026-12-20T00:00:00.000Z", version: hashOf(text), ...doc, text, ...(this.findings.has(id) && version === null && { findings: this.findings.get(id)! }) };
    answer(200, file);
  });

  async open(): Promise<string> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/`;
  }

  close() {
    this.server.close();
  }

  idOf(title: string): string {
    return [...this.pages].find(([, p]) => p.title === title)![0];
  }
}
