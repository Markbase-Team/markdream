import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelUsage } from "../src/models/anthropic.ts";
import type { Source } from "../src/ports.ts";
import type { Doc, Json } from "../src/types.ts";

// What the runs on a real vault share: its documents, and a ledger of what
// every model request cost. The vault and everything found in it is private,
// so it all stays under eval/.data, which git ignores.

export const DATA = new URL("./.data/", import.meta.url).pathname;

/** One verified problem in eval/.data/vaults/<name>/flags.json: the answers eval/dream-score.ts scores against. */
export interface EvalFlag {
  testDoc: string;
  otherDoc: string;
  kind: "conflict" | "outdated";
  testQuote: string;
  otherQuote: string;
  reason: string;
}

// Claude Opus 5.5, dollars per million tokens. A cache write is the five-minute kind.
const PRICE = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };

/** Every model request of a vault's runs, kept in a file, and what this run has spent. */
export class Ledger {
  private readonly file: string;
  private readonly rows: ModelUsage[];
  private readonly before: number;

  constructor(file: string) {
    this.file = file;
    this.rows = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ModelUsage[]) : [];
    this.before = this.total();
  }

  record = (usage: ModelUsage) => {
    this.rows.push(usage);
  };

  /** Dollars spent since this run started. */
  spent(): number {
    return this.total() - this.before;
  }

  /** Written whole, then renamed into place: a run stopped mid-write leaves the last good copy. */
  save() {
    writeFileSync(`${this.file}.tmp`, asJson(this.rows));
    renameSync(`${this.file}.tmp`, this.file);
  }

  private total(): number {
    let dollars = 0;
    for (const r of this.rows) dollars += (r.inputTokens * PRICE.input + r.outputTokens * PRICE.output + r.cacheReadTokens * PRICE.cacheRead + r.cacheWriteTokens * PRICE.cacheWrite) / 1e6;
    return dollars;
  }
}

/** A vault's documents, from its document list ({ docs: [{ id, title, path, updated_at }] }) and the folder they are in. */
export async function loadVault(list: string, root: string): Promise<{ source: Source; found: number; missing: string[] }> {
  const { docs: listed } = JSON.parse(await readFile(list, "utf8")) as { docs: { id: string; title: string; path: string | null; updated_at: string }[] };
  const docs: Doc[] = [];
  const missing: string[] = [];
  for (const d of listed) {
    const file = d.path ? join(root, d.path) : null;
    if (file && existsSync(file)) docs.push({ id: d.id, title: d.title, updatedAt: d.updated_at, text: await readFile(file, "utf8") });
    else missing.push(d.title);
  }
  const source: Source = {
    async *list() {
      yield* docs;
    },
  };
  return { source, found: docs.length, missing };
}

export const asJson = (value: Json | object): string => JSON.stringify(value, null, 2);
