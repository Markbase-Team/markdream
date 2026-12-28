import { hashOf, titleOf } from "../markdown.ts";
import { inPool, Saver, StoppedError } from "../pool.ts";
import type { MemoryDir, Model, Source } from "../ports.ts";
import type { Disagreement, Json } from "../types.ts";
import { applyReview, catalogOf, compareRequest, oneCorrectionEach, parseCompare, parsePick, pickRequest, reviewRequest, isUpcoming, withAcceptance, type CheckDoc } from "./prompts.ts";

export interface CheckOptions {
  model: Model;
  /** Where the check keeps what it knows between runs. It holds fingerprints and the passages that disagree, never a whole document. */
  state: MemoryDir;
  /** Stop starting documents once this many pairs were compared. The rest wait for the next run. */
  maxPairs?: number;
  /** Documents checked at the same time. */
  concurrency?: number;
  /** The clock, for tests. */
  now?: () => Date;
  /** Called after each document is checked, or fails to be. */
  onDoc?: (event: CheckDocEvent) => void;
  /** Asked before each document is begun. Once true, the ones in progress are finished and the run ends with a StoppedError; the next one goes on from there. */
  stopping?: () => boolean;
}

export interface CheckDocEvent {
  docId: string;
  title: string;
  /** Pairs compared for this document. */
  pairs: number;
  /** Disagreements found in them. */
  found: number;
  error: string | null;
  done: number;
  total: number;
}

export interface CheckResult {
  /** Every known place two current documents disagree, those found on earlier runs included. */
  disagreements: Disagreement[];
  /**
   * What will be outdated from a day still to come (`from`). Both documents are
   * right until then. A run on or after that day reports it with the rest,
   * whether or not a document changed.
   */
  upcoming: Disagreement[];
  /** Documents checked this run. */
  checked: number;
  /** Documents unchanged since they were last checked: no model was called for them. */
  unchanged: number;
  /** Pairs of documents compared this run. */
  pairs: number;
  /** Documents left for the next run because `maxPairs` was reached. */
  waiting: string[];
  /** Documents that could not be checked. They are tried again on the next run. */
  failed: { docId: string; error: string }[];
}

/** Two documents as they were when they were compared, and what was found. */
interface ComparedPair {
  docs: [string, string];
  hashes: [string, string];
  disagreements: Disagreement[];
}

export interface CheckState {
  version: 1;
  /** Fingerprint of each document's text when it was last checked against the rest. */
  docs: { [docId: string]: string };
  pairs: { [key: string]: ComparedPair };
}

export const CHECK_STATE_FILE = "check.json";

const keyOf = (a: string, b: string) => JSON.stringify([a, b].sort());

/**
 * The whole-document check: finds where documents disagree. For each document
 * that changed, the model picks the few others most likely to state the same
 * facts, then reads the two whole documents side by side. It reports, and
 * never writes a document.
 *
 * Work follows the change. An unchanged document costs nothing, and two
 * documents are compared again only when one of them changed.
 */
export class Check {
  private readonly model: Model;
  private readonly dir: MemoryDir;
  private readonly maxPairs: number;
  private readonly concurrency: number;
  private readonly now: () => Date;
  private readonly onDoc: ((event: CheckDocEvent) => void) | null;
  private readonly stopping: (() => boolean) | undefined;
  private readonly saver = new Saver();

  constructor(options: CheckOptions) {
    this.model = options.model;
    this.dir = options.state;
    this.maxPairs = options.maxPairs ?? Infinity;
    this.concurrency = options.concurrency ?? 4;
    this.now = options.now ?? (() => new Date());
    this.onDoc = options.onDoc ?? null;
    this.stopping = options.stopping;
  }

  async run(source: Source): Promise<CheckResult> {
    const text = await this.dir.read(CHECK_STATE_FILE);
    const state: CheckState = text ? (JSON.parse(text) as CheckState) : { version: 1, docs: {}, pairs: {} };
    const today = this.now().toISOString();

    const docs = new Map<string, CheckDoc>();
    const hashes = new Map<string, string>();
    for await (const d of source.list()) {
      docs.set(d.id, { id: d.id, title: d.title ?? titleOf(d.text, d.id), text: d.text, updatedAt: d.updatedAt ?? today, ...(d.acceptedText === undefined ? {} : { acceptedText: d.acceptedText }) });
      hashes.set(d.id, hashOf(d.text));
    }
    for (const id of Object.keys(state.docs)) if (!docs.has(id)) delete state.docs[id];
    for (const [key, pair] of Object.entries(state.pairs)) if (!pair.docs.every((id) => docs.has(id))) delete state.pairs[key];

    /** The pair was compared with both documents as they are now. */
    const isCurrent = (pair: ComparedPair) => pair.docs.every((id, i) => hashes.get(id) === pair.hashes[i]);
    const catalog = catalogOf([...docs.values()]);
    const changed = [...docs.values()].filter((d) => state.docs[d.id] !== hashes.get(d.id));
    const result: CheckResult = { disagreements: [], upcoming: [], checked: 0, unchanged: docs.size - changed.length, pairs: 0, waiting: [], failed: [] };
    /** Pairs another document in this run is comparing. */
    const taken = new Set<string>();
    let done = 0;

    // The catalog is read from the model's cache only once a first answer has put it there.
    let first: Promise<Json> | null = null;
    const pick = async (doc: CheckDoc) => {
      const ask = () => this.model.complete(pickRequest(catalog, doc, changed.length > 1));
      if (!first) return (first = ask());
      await first.catch(() => null);
      return ask();
    };
    const all = await inPool(changed, this.concurrency, async (doc) => {
      if (result.pairs >= this.maxPairs) {
        result.waiting.push(doc.id);
        return;
      }
      let pairs = 0;
      let found = 0;
      let error: string | null = null;
      try {
        const mine = Object.values(state.pairs).filter((p) => p.docs.includes(doc.id));
        // A document it disagreed with is always read again: that is how a fixed disagreement goes away.
        const disagreed = mine.filter((p) => p.disagreements.length > 0).map((p) => p.docs.find((id) => id !== doc.id)!);
        const picked = docs.size > 1 ? parsePick(await pick(doc)) : [];
        // Taken all at once: requests that begin with one document then follow each other, and read it from the model's cache.
        const others = [...new Set([...disagreed, ...picked])].filter((id) => {
          const key = keyOf(doc.id, id);
          const known = state.pairs[key];
          return docs.has(id) && id !== doc.id && !taken.has(key) && !(known && isCurrent(known));
        });
        for (const id of others) taken.add(keyOf(doc.id, id));
        for (const id of others) {
          const [key, other] = [keyOf(doc.id, id), docs.get(id)!];
          pairs++;
          result.pairs++;
          let disagreements = parseCompare(await this.model.complete(compareRequest(doc, other, today, others.length > 1)), doc, other);
          // A correction is written from one sentence. Read it in its whole document before anyone is offered it.
          const review = reviewRequest(doc, other, disagreements);
          if (review) disagreements = applyReview(await this.model.complete(review), disagreements);
          found += disagreements.length;
          state.pairs[key] = { docs: [doc.id, id], hashes: [hashes.get(doc.id)!, hashes.get(id)!], disagreements };
        }
        state.docs[doc.id] = hashes.get(doc.id)!;
        result.checked++;
      } catch (e) {
        error = (e as Error).message;
        result.failed.push({ docId: doc.id, error });
      }
      await this.save(state);
      this.onDoc?.({ docId: doc.id, title: doc.title, pairs, found, error, done: ++done, total: changed.length });
    }, this.stopping);
    if (!all) throw new StoppedError("The check was stopped between two documents.");

    // A pair with a failed or waiting document is kept, so its other side is read again; it is not reported until it is.
    for (const [key, pair] of Object.entries(state.pairs)) {
      if (isCurrent(pair)) for (const d of pair.disagreements) (isUpcoming(d, today.slice(0, 10)) ? result.upcoming : result.disagreements).push(withAcceptance(d, docs, today.slice(0, 10)));
      else if (pair.docs.every((id) => state.docs[id] === hashes.get(id))) delete state.pairs[key];
    }
    result.disagreements = oneCorrectionEach(result.disagreements);
    await this.save(state);
    return result;
  }

  /** Drop documents, and the passages of them it found, without comparing anything. */
  async forget(ids: readonly string[]): Promise<void> {
    const text = await this.dir.read(CHECK_STATE_FILE);
    if (!text) return;
    const state = JSON.parse(text) as CheckState;
    for (const id of ids) delete state.docs[id];
    for (const [key, pair] of Object.entries(state.pairs)) if (pair.docs.some((id) => ids.includes(id))) delete state.pairs[key];
    await this.save(state);
  }

  private async save(state: CheckState): Promise<void> {
    await this.saver.save(() => this.dir.write(CHECK_STATE_FILE, JSON.stringify(state, null, 2)));
  }
}
