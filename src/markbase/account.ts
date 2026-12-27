import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { isJsonObject, type JsonObject } from "../json.ts";
import type { Json } from "../types.ts";

// A person's Markbase account, as this command uses it: signed in to in the
// browser, and asked over its API.

export const MARKBASE = "https://markbase.so";

/** Markbase said no. The message is its own, for the person. */
export class MarkbaseError extends Error {
  readonly status: number;
  /** What it calls this, when it has a name for it. */
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The address of a Markbase, checked: a key is sent to it. */
export function markbaseAt(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : null;
  const here = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && here))) throw new Error(`${address} is not the address of a Markbase. It begins with https://.`);
  return url.origin;
}

/** The keys this computer was given, by the Markbase they are for. Only this person can read the file. */
export class Keys {
  private readonly folder: string;
  constructor(folder: string) {
    this.folder = folder;
  }

  private get file() {
    return join(this.folder, "keys.json");
  }

  private async all(): Promise<JsonObject> {
    const text = await readFile(this.file, "utf8").catch(() => "{}");
    try {
      const keys = JSON.parse(text) as Json;
      return isJsonObject(keys) ? keys : {};
    } catch {
      return {};
    }
  }

  async get(base: string): Promise<string | null> {
    const key = (await this.all())[base];
    return typeof key === "string" ? key : null;
  }

  /** Keep a key, or forget the one there is. */
  async set(base: string, key: string | null): Promise<void> {
    const { [base]: _old, ...others } = await this.all();
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    await writeFile(this.file, JSON.stringify(key === null ? others : { ...others, [base]: key }, null, 2), { mode: 0o600 });
  }
}

export interface SignInOptions {
  base: string;
  /** Show the person this page of Markbase. */
  open: (url: string) => void;
  /** How long to wait for them. */
  timeoutMs?: number;
}

const PAGE = (words: string) => `<!doctype html><meta charset="utf-8"><title>Markdream</title><body style="font:16px system-ui;padding:3rem;max-width:32rem;margin:auto"><p>${words}</p>`;

/**
 * Sign in in the browser. Markbase's page sends a key to a port of this
 * computer, with the `state` made here, so that no other program can hand one
 * in. The key works only once we have said that it arrived.
 */
export async function signIn({ base, open, timeoutMs = 10 * 60_000 }: SignInOptions): Promise<string> {
  const state = randomUUID();
  const key = await new Promise<string>((resolve, reject) => {
    const server = createServer((request, response) => {
      const given = new URL(request.url!, "http://127.0.0.1").searchParams;
      const key = given.get("key");
      if (!key || given.get("state") !== state) {
        response.writeHead(key ? 400 : 404, { "content-type": "text/html" }).end(PAGE("This is not the sign-in markdream is waiting for. Run it again."));
        return;
      }
      response.writeHead(200, { "content-type": "text/html", connection: "close" }).end(PAGE("Markdream is connected. You can close this tab."));
      end();
      resolve(key);
    });
    const end = () => {
      clearTimeout(late);
      server.close();
    };
    const late = setTimeout(() => {
      end();
      reject(new Error("Nobody signed in to Markbase in time. Run it again."));
    }, timeoutMs);
    server.on("error", reject);
    // This computer only: a key arrives here.
    server.listen(0, "127.0.0.1", () => {
      const query = new URLSearchParams({ callback: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state, confirm: "1", app: "markdream" });
      open(`${base}/cli-auth?${query}`);
    });
  });
  await new Markbase(base, key).ask("POST", "/keys/confirm");
  return key;
}

/** Markbase's API, for one account. */
export class Markbase {
  readonly base: string;
  private readonly key: string;
  constructor(base: string, key: string) {
    this.base = base;
    this.key = key;
  }

  async ask<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await fetch(`${this.base}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${this.key}`, ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      // The key is for this address, and not for one it might point to.
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    }).catch(() => null);
    if (!response) throw new MarkbaseError(0, `${this.base} could not be reached.`);
    const answer = (await response.json().catch(() => null)) as Json;
    if (response.ok) return answer as T;
    const { error, code } = isJsonObject(answer) ? answer : {};
    throw new MarkbaseError(response.status, typeof error === "string" ? error : `${this.base} answered ${response.status}.`, typeof code === "string" ? code : null);
  }
}
