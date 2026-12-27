import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Check, CHECK_STATE_FILE, type CheckState } from "../src/check/check.ts";
import { Dream, STATE_FILE, type DreamState } from "../src/dream/dream.ts";
import { MapMemory } from "../src/dream/memory-dir.ts";
import { Saver } from "../src/pool.ts";
import type { Doc } from "../src/types.ts";
import { DreamModel } from "../src/testing/dream-model.ts";

/** Memory whose writes take a time of their own, so a later one can end first. */
class SlowMemory extends MapMemory {
  private writes = 0;
  override async write(path: string, text: string) {
    await new Promise((go) => setTimeout(go, ++this.writes % 2 ? 12 : 1));
    await super.write(path, text);
  }
}

const DOCS: Doc[] = Array.from({ length: 6 }, (_, i) => ({ id: `d${i}`, title: `Doc ${i}`, text: `- topic-${i}/size: 1\n` }));
const source = {
  async *list() {
    yield* DOCS;
  },
};

describe("one file that several lanes save", () => {
  it("never goes back to an older state", async () => {
    let state = 0;
    let saved = 0;
    let writes = 0;
    const saver = new Saver();
    const add = () => {
      state++;
      return saver.save(async () => {
        const now = state;
        await new Promise((go) => setTimeout(go, writes++ ? 1 : 10));
        saved = now;
      });
    };
    const first = add();
    await Promise.resolve();
    await Promise.all([first, add(), add(), add()]);
    // The three that came meanwhile share one write.
    assert.deepEqual([saved, writes], [4, 2]);
  });

  it("goes on after a write that failed, and says so to who asked for it", async () => {
    const saver = new Saver();
    const failed = saver.save(() => Promise.reject(new Error("disk full")));
    await assert.rejects(failed, /disk full/);
    let saved = false;
    await saver.save(async () => void (saved = true));
    assert.ok(saved);
  });

  it("has every document that was done when a run is stopped between them", async () => {
    for (const what of ["check", "dream"] as const) {
      const memory = new SlowMemory();
      let done = 0;
      // What a run that is cut off has saved by the time each document is said to be done.
      const missing: string[] = [];
      const file = what === "check" ? CHECK_STATE_FILE : STATE_FILE;
      const seen = (e: { docId: string }) => {
        done++;
        const state = JSON.parse(memory.files.get(file)!) as CheckState | DreamState;
        if (!(e.docId in state.docs)) missing.push(e.docId);
      };
      const options = { model: new DreamModel(), concurrency: 4, onDoc: seen, stopping: () => done > 0 };
      const run = what === "check" ? new Check({ ...options, state: memory }).run(source) : new Dream({ ...options, memory }).run(source);
      await assert.rejects(run, /stopped/);
      const state = JSON.parse(memory.files.get(file)!) as CheckState | DreamState;
      assert.deepEqual([Object.keys(state.docs).length, missing], [done, []], what);
    }
  });
});
