import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Dream, LINT_FILE, LINT_REPORT, LOG_FILE, pageSlugOf, STATE_FILE, type DreamDocEvent } from "../src/dream/dream.ts";
import { FolderMemory, MapMemory } from "../src/dream/memory-dir.ts";
import { markPage, parsePage } from "../src/dream/page.ts";
import { StoppedError } from "../src/pool.ts";
import type { Source } from "../src/ports.ts";
import type { Disagreement, Doc, Json, SideRole } from "../src/types.ts";
import { DreamModel } from "../src/testing/dream-model.ts";

const sourceOf = (docs: Doc[]): Source => ({
  async *list() {
    yield* docs;
  },
});

const GPUS: Doc = {
  id: "infra/gpus.md",
  title: "GPU machines",
  text: `# GPU machines

- gpu-fleet/gpu-1 address: 192.0.2.6
- gpu-fleet/eval host: H200
- k3s/api bind: public by default
`,
};

const RUNBOOK: Doc = {
  id: "ops/runbook.md",
  title: "Ops runbook",
  text: `# Runbook

- gpu-fleet/gpu-1 address: 198.51.100.7
- release/cadence: weekly
`,
};

const clock = (iso: string) => () => new Date(iso);

function setup(options: { budget?: number; concurrency?: number; memory?: MapMemory } = {}) {
  const model = new DreamModel();
  const memory = options.memory ?? new MapMemory();
  const events: DreamDocEvent[] = [];
  const make = (at = "2026-12-17T09:00:00.000Z") =>
    new Dream({ model, memory, now: clock(at), indexBudget: options.budget, concurrency: options.concurrency ?? 1, onDoc: (e) => events.push(e) });
  return { model, memory, dream: make(), make, events };
}

describe("dream", () => {
  it("begins no more documents once it is told to stop, and goes on from there", async () => {
    const memory = new MapMemory();
    let done = 0;
    const options = { memory, concurrency: 1, onDoc: () => void done++ };
    await assert.rejects(new Dream({ ...options, model: new DreamModel(), stopping: () => done === 1 }).run(sourceOf([GPUS, RUNBOOK])), StoppedError);
    const r = await new Dream({ ...options, model: new DreamModel() }).run(sourceOf([GPUS, RUNBOOK]));
    assert.deepEqual([r.read, r.unchanged], [1, 1]);
  });

  it("writes topic pages whose every line cites its passage", async () => {
    const { model, memory, dream, events } = setup();
    const r = await dream.run(sourceOf([GPUS, RUNBOOK]));

    assert.deepEqual([r.read, r.written, r.created, r.pages, r.dropped], [2, 4, 3, 3, 0]);
    assert.deepEqual([model.count("route"), model.count("write"), model.count("organize")], [2, 2, 1]);
    assert.deepEqual(events.map((e) => [e.title, e.pages, e.done, e.total]), [["GPU machines", ["gpu-fleet", "k3s"], 1, 2], ["Ops runbook", ["gpu-fleet", "release"], 2, 2]]);

    assert.equal(
      await memory.read("gpu-fleet.md"),
      `---
name: gpu-fleet
title: "gpu fleet"
description: "All about gpu-fleet."
domain: "Infra"
updated: 2026-12-17
sources:
  - infra/gpus.md
  - ops/runbook.md
---
# gpu fleet

> Built from the team's documents. Each line links its source. To change a line, fix the document.

## Facts
- gpu-1 address is 192.0.2.6. [GPU machines](infra/gpus.md): "gpu-1 address: 192.0.2.6"
- eval host is H200. [GPU machines](infra/gpus.md): "eval host: H200"
- gpu-1 address is 198.51.100.7. [Ops runbook](ops/runbook.md): "gpu-1 address: 198.51.100.7"
`,
    );
    assert.deepEqual(Object.keys((await dream.state()).docs), ["infra/gpus.md", "ops/runbook.md"]);
    assert.match((await memory.read(LOG_FILE))!, /^# Dream log\n- 2026-12-17 09:00: read 2 documents \(0 unchanged\), wrote 4 pages \(3 new\), dropped 0 lines, 0 merges, 0 splits, 0 put away, 0 renames, 3 pages\.\n$/);
  });

  it("writes an index that tells an agent how to use memory, grouped by domain", async () => {
    const { memory, dream, model } = setup();
    model.plans = [{ merges: [], renames: [], pages: [{ slug: "release", domain: "Product", description: "How and when we ship." }] }];
    const r = await dream.run(sourceOf([GPUS, RUNBOOK]));
    const index = (await memory.read("_index.md"))!;
    assert.equal(r.indexChars, index.length);
    assert.match(index, /^# Agent memory\n\nRead this at the start of every session\./);
    assert.match(index, /Never edit one directly\. When you find one wrong or out of date, mark it for a person\./);
    assert.match(index, /- When two documents say different things, do not pick a side: ask a person\./);
    assert.match(index, /Built 2026-12-17 from 2 documents: 3 pages\.\n\n## Infra\n\n- \[\[gpu-fleet\]\] gpu fleet: All about gpu-fleet\. \(2 sources\)\n- \[\[k3s\]\] k3s: All about k3s\. \(1 source\)\n\n## Product\n\n- \[\[release\]\] release: How and when we ship\. \(1 source\)\n$/);
  });

  it("removes the flags file an earlier version left", async () => {
    const memory = new MapMemory();
    const { dream } = setup({ memory });
    await dream.run(sourceOf([GPUS]));
    await memory.write("_flags.md", "# Open flags\n");
    await dream.run(sourceOf([GPUS]));
    assert.equal(await memory.read("_flags.md"), null);
  });

  it("refuses a folder that already holds someone's documents, and changes nothing in it", async () => {
    const memory = new MapMemory();
    await memory.write("notes.txt", "not markdown");
    await memory.write("onboarding.md", "---\npinned: true\n---\n# Onboarding\n");
    await memory.write("guides/gpu-fleet.md", "# My own notes\n");
    const { dream, model } = setup({ memory });
    await assert.rejects(dream.run(sourceOf([GPUS])), /Memory needs a folder of its own: guides\/gpu-fleet\.md is already there/);
    assert.equal(model.calls.length, 0);
    assert.equal(memory.files.size, 3);
    await memory.remove("guides/gpu-fleet.md");
    assert.equal((await dream.run(sourceOf([GPUS]))).failed.length, 0);
    // Its state lost, memory is still its own: everything is read again.
    await memory.remove(STATE_FILE);
    assert.equal((await dream.run(sourceOf([GPUS]))).read, 1);
  });

  it("throws away new lines that cite nothing, or a passage not in their document", async () => {
    const { memory, dream, model, events } = setup();
    model.extra = ["Some prose with no source.", '- Made up. [GPU machines](infra/gpus.md): "words not there"', '- Unknown doc. [X](nowhere.md): "eval host: H200"', "### An empty heading"];
    const r = await dream.run(sourceOf([GPUS]));
    assert.equal(r.dropped, 6);
    assert.equal(events[0]?.dropped, 6);
    const page = (await memory.read("gpu-fleet.md"))!;
    assert.doesNotMatch(page, /Made up|Unknown doc|no source/);
    assert.doesNotMatch(page, /An empty heading/);
  });

  it("cites a file whose name has spaces, brackets and percent signs", async () => {
    const { memory, dream } = setup();
    const doc: Doc = { id: "Notes (100%)/[Draft] GPU machines.md", title: "[Draft] GPU machines", text: GPUS.text };
    const r = await dream.run(sourceOf([doc]));
    assert.deepEqual([r.dropped, r.failed], [0, []]);
    const page = parsePage("gpu-fleet", (await memory.read("gpu-fleet.md"))!);
    assert.match(page.body, / GPU machines\]\(Notes%20%28100%25%29\/\[Draft\]%20GPU%20machines\.md\): "/);
    assert.deepEqual(page.sources, [doc.id]);
  });

  it("reports a document as failed when nothing written from it could be kept", async () => {
    const { dream, model } = setup();
    const line = (n: number) => ({ op: "add", section: "Facts", line: `- uncited ${n}`, old: "" });
    model.overrides.write = [{ pages: [{ slug: "gpu-fleet", title: "", description: "", summary: "", edits: [line(1), line(2), line(3)] }] }];
    const r = await dream.run(sourceOf([GPUS]));
    assert.deepEqual([r.dropped, r.read, r.failed], [3, 0, [{ docId: GPUS.id, error: "Nothing was filed: none of the 3 lines written from it quote a passage that is in it." }]]);
    assert.equal((await dream.run(sourceOf([GPUS]))).read, 1);
  });

  it("writes a cited summary above the first heading, and throws away a summary sentence that cites nothing", async () => {
    const { memory, dream, model } = setup();
    model.summary = 'The fleet has an H200 eval host. [GPU machines](infra/gpus.md): "eval host: H200"\nIt is fast.';
    const r = await dream.run(sourceOf([GPUS]));
    assert.equal(r.dropped, 2);
    assert.match((await memory.read("gpu-fleet.md"))!, /fix the document\.\n\nThe fleet has an H200 eval host\. \[GPU machines\]\(infra\/gpus\.md\): "eval host: H200"\n\n## Facts\n/);
  });

  it("does not make a page when nothing on it could be kept", async () => {
    const { memory, dream, model } = setup();
    model.overrides.write = [{ pages: [{ slug: "gpu-fleet", title: "", description: "", edits: [{ op: "add", section: "Facts", line: "uncited", old: "" }] }, { slug: "k3s", title: "K3s", description: "", edits: [] }] }];
    const r = await dream.run(sourceOf([GPUS]));
    assert.equal(r.created, 0);
    assert.equal(await memory.read("gpu-fleet.md"), null);
  });

  it("calls no model for documents that did not change", async () => {
    const { dream, model } = setup();
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    const calls = model.calls.length;
    const r = await dream.run(sourceOf([GPUS, RUNBOOK]));
    assert.deepEqual([r.read, r.unchanged], [0, 2]);
    assert.equal(model.calls.length, calls);
  });

  it("shows the writer what changed, and keeps what the document stopped saying as history", async () => {
    const { memory, model, make } = setup();
    await make().run(sourceOf([GPUS]));
    const edited: Doc = { ...GPUS, text: GPUS.text.replace("192.0.2.6", "192.0.2.9") };
    await make("2026-12-18T00:00:00.000Z").run(sourceOf([edited]));
    const asked = model.calls.filter((c) => c.system.startsWith("You update")).at(-1)!.prompt;
    assert.match(asked, /^Today is 2026-12-18\.\n\nWhat changed in the document: Lines it no longer has:\n  - gpu-fleet\/gpu-1 address: 192\.0\.2\.6\nLines it gained:\n  - gpu-fleet\/gpu-1 address: 192\.0\.2\.9\n/);
    const page = (await memory.read("gpu-fleet.md"))!;
    assert.match(page, /- gpu-1 address is 192\.0\.2\.9\. \[GPU machines\]/);
    assert.match(page, /## History\n- Until 2026-12-18: gpu-1 address is 192\.0\.2\.6\. \[GPU machines\]\(infra\/gpus\.md\): "gpu-1 address: 192\.0\.2\.6"\n$/);
  });

  it("rewrites the pages that cite a deleted document, and forgets it", async () => {
    const { memory, dream, model } = setup();
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    const r = await dream.run(sourceOf([RUNBOOK]));
    assert.deepEqual(r.removed, ["infra/gpus.md"]);
    assert.equal(model.count("route"), 2);
    assert.match(model.calls.filter((c) => c.system.startsWith("You update")).at(-1)!.prompt, /It was deleted\./);
    const page = (await memory.read("gpu-fleet.md"))!;
    assert.match(page, /sources:\n  - ops\/runbook\.md\n---/);
    assert.match(page, /## History\n- Until 2026-12-17: gpu-1 address is 192\.0\.2\.6\.[^\n]+\n- Until 2026-12-17: eval host is H200/);
    assert.equal((await dream.state()).docs["infra/gpus.md"], undefined);
    assert.doesNotMatch((await memory.read("_index.md"))!, /\[\[k3s\]\] k3s: All about k3s\. \(1 source\)/);
  });

  it("keeps a page someone edited by hand, and builds on it", async () => {
    const { memory, dream } = setup();
    await dream.run(sourceOf([GPUS]));
    const page = (await memory.read("gpu-fleet.md"))!;
    await memory.write("gpu-fleet.md", page.replace("# gpu fleet\n", "# gpu fleet\n\nA person's note, no citation needed.\n"));
    await memory.write("notes-by-hand.md", "# Notes by hand\n\nWritten without front matter.\n");
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    assert.match((await memory.read("gpu-fleet.md"))!, /A person's note, no citation needed\.\n[\s\S]*198\.51\.100\.7/);
    assert.match((await memory.read("_index.md"))!, /## Other\n\n- \[\[notes-by-hand\]\] Notes by hand: No description yet\. \(0 sources\)/);
  });

  it("tries a document again on the next run when filing it fails", async () => {
    const { dream, model, events, memory } = setup();
    model.failing.add("route");
    const first = await dream.run(sourceOf([GPUS]));
    assert.deepEqual(first.failed, [{ docId: "infra/gpus.md", error: "route unavailable" }]);
    assert.equal(events[0]?.error, "route unavailable");
    assert.equal(model.count("organize"), 0);
    assert.match((await memory.read(LOG_FILE))!, /\(0 unchanged, 1 failed\)/);
    const second = await dream.run(sourceOf([GPUS]));
    assert.equal(second.read, 1);
  });

  it("keeps the text of a document whose filing failed partway, so its pages check against it, and files it again", async () => {
    const model = new DreamModel();
    const memory = new MapMemory();
    const dream = new Dream({ model, memory, pagesPerCall: 1 });
    model.failAfter.write = 1;
    const first = await dream.run(sourceOf([GPUS]));
    assert.deepEqual(first.failed, [{ docId: "infra/gpus.md", error: "write unavailable" }]);
    assert.ok(await memory.read("gpu-fleet.md"));
    const state = await dream.state();
    assert.equal(state.docs["infra/gpus.md"], undefined);
    assert.deepEqual(state.pending, { "infra/gpus.md": { title: "GPU machines", text: GPUS.text } });
    const linted = await dream.lint();
    assert.deepEqual(linted.findings, []);
    const second = await dream.run(sourceOf([GPUS]));
    assert.deepEqual([second.read, second.failed], [1, []]);
    assert.deepEqual((await dream.state()).pending, {});
    assert.ok((await dream.state()).docs["infra/gpus.md"]);
  });

  it("forgets the text of a partly filed document once it leaves the source", async () => {
    const model = new DreamModel();
    const memory = new MapMemory();
    const dream = new Dream({ model, memory, pagesPerCall: 1 });
    model.failAfter.write = 1;
    await dream.run(sourceOf([GPUS]));
    assert.ok((await dream.state()).pending?.["infra/gpus.md"]);
    await dream.run(sourceOf([RUNBOOK]));
    assert.deepEqual((await dream.state()).pending, {});
  });

  it("keeps no text for a deleted document whose removal failed", async () => {
    const { dream, model } = setup();
    await dream.run(sourceOf([GPUS]));
    model.failing.add("write");
    const r = await dream.run(sourceOf([]));
    assert.equal(r.failed.length, 1);
    assert.equal((await dream.state()).pending, undefined);
  });

  it("files a document that names no page without writing anything", async () => {
    const { dream, model } = setup();
    const r = await dream.run(sourceOf([{ id: "plain.md", text: "# Plain\n\nNothing durable.\n" }]));
    assert.deepEqual([r.read, r.written, model.count("write")], [1, 0, 0]);
    assert.equal((await dream.state()).docs["plain.md"]?.title, "Plain");
  });

  it("ignores pages a router or writer names that were not asked for, and reads nothing from an answer that is not an object", async () => {
    const { dream, model } = setup();
    model.overrides.route = [{ existing: ["no-such-page"], new_pages: [{ slug: "k3s", title: "", domain: "", description: "" }] }, "nope"];
    model.overrides.write = [{ pages: [{ slug: "other", title: "", description: "", edits: [] }] }];
    const r = await dream.run(sourceOf([GPUS, RUNBOOK]));
    assert.equal(r.written, 0);
    assert.equal(model.count("write"), 1);
  });

  it("writes a document's pages a few at a time, however many it has facts for", async () => {
    const model = new DreamModel();
    const many: Doc = { id: "many.md", text: Array.from({ length: 9 }, (_, i) => `- p${i}/k: v`).join("\n") };
    const r = await new Dream({ model, memory: new MapMemory(), pagesPerCall: 2 }).run(sourceOf([many]));
    assert.equal(r.created, 9);
    assert.equal(model.count("write"), 5);
  });

  it("never lets two documents write one page at the same time", async () => {
    const { dream, memory } = setup({ concurrency: 4 });
    const docs: Doc[] = Array.from({ length: 4 }, (_, i) => ({ id: `d${i}.md`, title: `D${i}`, text: `- shared/k${i}: v${i}\n` }));
    await dream.run(sourceOf(docs));
    const page = (await memory.read("shared.md"))!;
    for (let i = 0; i < 4; i++) assert.match(page, new RegExp(`k${i} is v${i}`));
  });

  it("merges and renames pages, leaves a stub where a page was, and points links where it went", async () => {
    const { memory, dream, model } = setup();
    model.plans = [
      {
        merges: [{ from: "k3s", into: "gpu-fleet" }, { from: "missing", into: "gpu-fleet" }],
        renames: [{ slug: "gpu-fleet", new_slug: "GPU Machines", title: "GPU machines" }, { slug: "missing", new_slug: "x", title: "" }, { slug: "release", new_slug: "release", title: "Releases" }],
        pages: [{ slug: "missing", domain: "X", description: "" }, { slug: "release", domain: "", description: "" }],
      },
    ];
    await memory.write("links.md", '---\npinned: true\n---\n# Links\n\n- See [[k3s]] and [[gpu-fleet|the fleet]].\n');
    const r = await dream.run(sourceOf([GPUS, RUNBOOK]));
    assert.deepEqual([r.merges, r.renames], [1, 1]);
    assert.equal(await memory.read("k3s.md"), "MOVED TO [[gpu-machines]]\n");
    assert.equal(await memory.read("gpu-fleet.md"), "MOVED TO [[gpu-machines]]\n");
    const merged = (await memory.read("gpu-machines.md"))!;
    assert.match(merged, /^---\nname: gpu-machines\ntitle: "GPU machines"\ndescription: "Merged\."/);
    assert.match(merged, /api bind is public by default/);
    assert.match((await memory.read("links.md"))!, /See \[\[gpu-machines\]\] and \[\[gpu-machines\|the fleet\]\]/);
    assert.match((await memory.read("release.md"))!, /title: "Releases"/);
    assert.deepEqual((await dream.state()).moved, { k3s: "gpu-machines", "gpu-fleet": "gpu-machines" });

    const later: Doc = { id: "notes.md", text: "- k3s/node count: 2\n" };
    await dream.run(sourceOf([GPUS, RUNBOOK, later]));
    assert.match(model.calls.at(-2)!.prompt, /=== Page gpu-machines ===/);
    assert.equal(await memory.read("k3s.md"), "MOVED TO [[gpu-machines]]\n");
  });

  it("skips a rename onto a page that exists, and a merge whose call fails or returns nothing", async () => {
    const { memory, dream, model } = setup();
    model.plans = [{ merges: [{ from: "k3s", into: "gpu-fleet" }, { from: "release", into: "gpu-fleet" }], renames: [{ slug: "k3s", new_slug: "release", title: "" }], pages: [] }];
    model.failing.add("merge");
    model.overrides.merge = ["nope"];
    const r = await dream.run(sourceOf([GPUS, RUNBOOK]));
    assert.deepEqual([r.merges, r.renames], [0, 0]);
    assert.match((await memory.read("k3s.md"))!, /^---\nname: k3s/);
  });

  it("keeps a page's title and description when an answer leaves them empty", async () => {
    const { memory, dream, model } = setup();
    const add = (line: string) => [{ op: "add", section: "Facts", line, old: "" }];
    model.overrides.write = [{ pages: [{ slug: "gpu-fleet", title: "", description: "", edits: add('- x. [GPU machines](infra/gpus.md): "eval host: H200"') }, { slug: "k3s", title: "", description: "", edits: add('- y. [GPU machines](infra/gpus.md): "api bind: public by default"') }] }];
    model.overrides.merge = [{ pages: [{ slug: "gpu-fleet", title: "", description: "", body: '- x. [GPU machines](infra/gpus.md): "eval host: H200"' }] }];
    model.plans = [
      {
        merges: [{ from: "k3s", into: "gpu-fleet" }],
        renames: [{ slug: "gpu-fleet", new_slug: "fleet", title: "" }],
        pages: [{ slug: "gpu-fleet", domain: "Ops", description: "" }, { slug: "k3s", domain: "", description: "Cluster notes." }],
      },
    ];
    await dream.run(sourceOf([GPUS]));
    const page = (await memory.read("fleet.md"))!;
    assert.match(page, /^---\nname: fleet\ntitle: "gpu fleet"\ndescription: "All about gpu-fleet\."\ndomain: "Ops"/);
  });

  it("keeps memory as it was when the organizer call fails", async () => {
    const { dream, model } = setup();
    model.failing.add("organize");
    const r = await dream.run(sourceOf([GPUS]));
    assert.equal(r.pages, 2);
  });

  it("sets aside a state from an older version and reads every document again", async () => {
    const { memory, dream, model } = setup();
    await memory.write(STATE_FILE, JSON.stringify({ version: 1, pages: {} }));
    await dream.run(sourceOf([GPUS]));
    assert.equal(model.count("route"), 1);
  });

  it("splits the index by domain when it would not fit its budget, never cutting how to use memory", async () => {
    const { memory, dream, model } = setup({ budget: 1000 });
    const extra: Doc = { id: "extra.md", text: Array.from({ length: 6 }, (_, i) => `- x${i}/k: v`).join("\n") };
    model.plans = [{ merges: [], renames: [], pages: [{ slug: "release", domain: "Product Work", description: "" }] }];
    await dream.run(sourceOf([GPUS, RUNBOOK, extra]));
    const index = (await memory.read("_index.md"))!;
    assert.ok(index.length <= 1000, `index is ${index.length} characters`);
    assert.match(index, /Before you rely on a line that matters, read the passage it cites\.\n\nBuilt/);
    assert.match(index, /- \[\[_index\/infra\]\] Infra: 8 pages\. gpu fleet, k3s, x0, x1, x2, x3, x4, x5\n- \[\[_index\/product-work\]\] Product Work: 1 page\. release\n$/);
    assert.match((await memory.read("_index/infra.md"))!, /^# Infra\n\nPart of the agent memory: start at \[\[_index\]\]\.\n\n- \[\[gpu-fleet\]\]/);

    await setup({ memory }).dream.run(sourceOf([GPUS, RUNBOOK, extra]));
    assert.equal(await memory.read("_index/infra.md"), null);
  });

  it("leaves domains out of the top index past its budget", async () => {
    const { memory, dream, model } = setup({ budget: 1080 });
    const many: Doc[] = Array.from({ length: 6 }, (_, i) => ({ id: `d${i}.md`, text: `- page-${i}/k: v\n` }));
    model.plans = [{ merges: [], renames: [], pages: many.map((_, i) => ({ slug: `page-${i}`, domain: `Area ${i} with a long name`, description: "" })) }];
    await dream.run(sourceOf(many));
    const index = (await memory.read("_index.md"))!;
    assert.ok(index.length <= 1080, `index is ${index.length} characters`);
    assert.match(index, /\[\[_index\/area-0-with-a-long-name\]\][\s\S]*- More domains are listed under _index\/\.\n$/);
    assert.ok(await memory.read("_index/area-5-with-a-long-name.md"));
  });

  it("uses the defaults: an index budget, four at a time, the real clock", async () => {
    const memory = new MapMemory();
    const r = await new Dream({ model: new DreamModel(), memory }).run(sourceOf([GPUS]));
    assert.equal(r.read, 1);
    assert.match((await memory.read("_index.md"))!, new RegExp(`Built ${new Date().toISOString().slice(0, 10)}`));
  });

  it("tells page files from the rest", () => {
    assert.equal(pageSlugOf("gpu-fleet.md"), "gpu-fleet");
    for (const path of ["log.md", "_index.md", "_flags.md", "_index/infra.md", "Notes.md", ".dream/state.json", "a.txt"]) assert.equal(pageSlugOf(path), null);
  });
});

describe("folder memory", () => {
  it("reads, writes, lists and removes files under its folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "markdream-memory-"));
    try {
      const memory = new FolderMemory(join(root, "agents"));
      assert.deepEqual(await memory.list(), []);
      assert.equal(await memory.read("missing.md"), null);
      await memory.write("a.md", "A");
      await memory.write("_index/infra.md", "I");
      assert.deepEqual(await memory.list(), ["_index/infra.md", "a.md"]);
      assert.equal(await readFile(join(root, "agents", "_index", "infra.md"), "utf8"), "I");
      await memory.remove("a.md");
      await memory.remove("a.md");
      assert.deepEqual(await memory.list(), ["_index/infra.md"]);
      await assert.rejects(memory.read("_index"), /EISDIR/);
      await assert.rejects(new FolderMemory(join(root, "agents", "_index", "infra.md")).list(), /ENOTDIR/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds memory in a real folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "markdream-dream-"));
    try {
      const memory = new FolderMemory(root);
      await new Dream({ model: new DreamModel(), memory, now: clock("2026-12-17T00:00:00Z") }).run(sourceOf([GPUS]));
      assert.deepEqual(await memory.list(), [".dream/state.json", "_index.md", "gpu-fleet.md", "k3s.md", "log.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("pinned and guide pages", () => {
  const PINNED = '---\ntitle: "Onboarding"\ndescription: "What a new engineer sets up on day one."\npinned: true\nkind: guide\n---\n# Onboarding\n';

  it("lists a pinned page no document fills as not filled yet, and lint reports it as a gap in the documents", async () => {
    const { memory, dream } = setup();
    await memory.write("onboarding.md", PINNED);
    await memory.write("runbook.md", '---\ntitle: "Runbook"\npinned: true\n---\n# Runbook\n\n- Host. [GPU machines](infra/gpus.md): "eval host: H200"\n');
    await dream.run(sourceOf([GPUS]));
    assert.match((await memory.read("_index.md"))!, /- \[\[onboarding\]\] Onboarding: What a new engineer sets up on day one\. \(not filled yet: no document covers it\)/);
    const r = await dream.lint();
    assert.deepEqual(r.findings.map((f) => [f.kind, f.action, f.title, f.targets, f.evidence.map((e) => [e.in, e.title, e.anchor])]), [["unfilled_page", "add", "Onboarding", [], [["page", "Onboarding", null]]], ["unfilled_page", "add", "Runbook", [], [["page", "Runbook", null]]]]);
    assert.match((await memory.read(LINT_FILE))!, /## Pages people asked for that no document fills \(2\)\n\n- Onboarding: People asked for this page, and documents fill 0 lines of it\. It needs a document that says more\.\n {2}- \[\[onboarding\]\]\n- Runbook: .* fill 1 line of it/);
  });

  it("shows the router and writer which pages are pinned guides, and keeps a pinned page's title and description", async () => {
    const { memory, dream, model } = setup();
    await memory.write("onboarding.md", PINNED);
    const doc: Doc = { id: "setup.md", title: "Setup", text: "- onboarding/install: brew\n- onboarding/login: sso\n" };
    model.overrides.write = [
      { pages: [{ slug: "onboarding", title: "Renamed", description: "Changed.", edits: [{ op: "add", section: "Steps", line: '- Install brew. [Setup](setup.md): "install: brew"', old: "" }, { op: "add", section: "Steps", line: '- Log in. [Setup](setup.md): "login: sso"', old: "" }, { op: "add", section: "", line: '- First open a terminal. [Setup](setup.md): "onboarding/install"', old: "- nothing" }, { op: "add", section: "", line: '- Then the editor. [Setup](setup.md): "install: brew"', old: '- Install brew. [Setup](setup.md): "install: brew"' }] }] },
    ];
    await dream.run(sourceOf([doc]));
    const route = model.calls.find((c) => c.system.startsWith("You keep"))!;
    assert.match(route.context!, /- onboarding \| Onboarding \| \? \| What a new engineer sets up on day one\. \| 0 sources \| pinned, guide/);
    assert.match(route.system, /A page marked pinned/);
    const write = model.calls.find((c) => c.system.startsWith("You update"))!;
    assert.match(write.prompt, /=== Page onboarding ===\ntitle: Onboarding\ndescription: What a new engineer sets up on day one\.\npinned: yes\nkind: guide\n/);
    const page = (await memory.read("onboarding.md"))!;
    assert.match(page, /^---\nname: onboarding\ntitle: "Onboarding"\ndescription: "What a new engineer sets up on day one\."\ndomain: "Other"\npinned: true\nkind: guide\n/);
    assert.match(page, /## Steps\n- Install brew\.[^\n]+\n- Then the editor\.[^\n]+\n- Log in\.[^\n]+\n\n## Notes\n- First open a terminal\./);
    assert.equal(parsePage("onboarding", page).body.startsWith("## Steps"), true);
  });

  it("never merges away, renames or redescribes a pinned page, and keeps its name when another page merges into it", async () => {
    const { memory, dream, model } = setup();
    await memory.write("onboarding.md", PINNED.replace("# Onboarding\n", '# Onboarding\n\n- Use the VPN. [GPU machines](infra/gpus.md): "eval host: H200"\n'));
    model.plans = [
      {
        merges: [{ from: "onboarding", into: "gpu-fleet" }, { from: "k3s", into: "onboarding" }],
        renames: [{ slug: "onboarding", new_slug: "day-one", title: "Day one" }],
        pages: [{ slug: "onboarding", domain: "Team", description: "Something else." }],
      },
    ];
    await dream.run(sourceOf([GPUS]));
    const page = (await memory.read("onboarding.md"))!;
    assert.match(page, /^---\nname: onboarding\ntitle: "Onboarding"\ndescription: "What a new engineer sets up on day one\."\ndomain: "Team"\npinned: true/);
    assert.match(page, /api bind is public by default/);
    assert.equal(await memory.read("k3s.md"), "MOVED TO [[onboarding]]\n");
    assert.equal(await memory.read("day-one.md"), null);
  });
});

describe("tidying pages", () => {
  const cite = (key: string) => `- ${key} is 1. [D](d.md): "${key}: 1"`;
  const D: Doc = { id: "d.md", title: "D", text: "- big/a: 1\n- big/b: 1\n- big/c: 1\n- old/z: 1\n- hub/h: 1" };
  const BODY = `${cite("a")}\n\n## Beta\n${cite("b")}\n\n### More\n${cite("c")}\n\n## Empty\n- nothing cited\n\n## History\n- Until 2026-12-01: ${cite("a").slice(2)}`;
  const split = (parts: Json[], reason = "Two topics.") => ({ merges: [], renames: [], pages: [], archives: [], splits: [{ slug: "big", parts, reason }] });
  const part = (slug: string, ...sections: Json[]) => ({ slug, title: "", description: "About it.", sections });
  const idsOf = async (dream: Dream) => Object.fromEntries(Object.entries((await dream.state()).pages).map(([id, p]) => [p.slug, id]));
  /** Memory with a page of several sections, whose next run tidies by `plan`. */
  async function tidied(plan: Json) {
    const it = setup();
    await it.dream.run(sourceOf([D]));
    const page = (await it.memory.read("big.md"))!;
    await it.memory.write("big.md", `${page.slice(0, page.indexOf("## Facts"))}${BODY}\n`);
    it.model.plans = [plan];
    const r = await it.dream.run(sourceOf([D, { id: "new.md", text: "Nothing." }]));
    return { ...it, r, ids: await idsOf(it.dream) };
  }

  it("moves the sections of a page about several topics to pages of their own, word for word", async () => {
    const { r, memory, ids } = await tidied(split([part("beta", "## beta", 3), part("none", "No such section"), part("empty", "Empty"), part("old", "More"), part("", "x"), { slug: "z", sections: "x" }, "junk"]));
    assert.equal(r.splits, 1);
    const [page, beta] = [parsePage("big", (await memory.read("big.md"))!), parsePage("beta", (await memory.read("beta.md"))!)];
    assert.equal(beta.body, `## Beta\n${cite("b")}\n\n### More\n${cite("c")}`);
    assert.deepEqual([beta.title, beta.description, beta.sources], ["beta", "About it.", ["d.md"]]);
    assert.equal(page.body, `${cite("a")}\n\n## Empty\n- nothing cited\n\n## See also\n- [[beta]] beta\n\n## History\n- Until 2026-12-01: ${cite("a").slice(2)}`);
    const finding = r.findings[0]!;
    assert.deepEqual([r.findings.length, finding.kind, finding.action, finding.reason, finding.evidence], [1, "mixed_page", "split", "Two topics.", []]);
    assert.deepEqual(finding.targets.map((t) => [t.in, t.id, t.anchor!.exact, t.anchor!.line, t.into]), [["page", ids["big"], "## Beta", 3, ids["beta"]]]);
  });

  it("leaves a page alone when a split would empty it, take nothing, or it was asked for", async () => {
    const { r, model, dream, memory } = await tidied(split([part("more", "Beta"), part("rest", "More")], ""));
    assert.deepEqual([r.splits, r.findings[0]!.reason], [1, "It covered several topics."]);
    await memory.write("big.md", (await memory.read("big.md"))!.replace("updated:", "pinned: true\nupdated:"));
    model.plans = [split([part("again", "Empty")])];
    assert.equal((await dream.run(sourceOf([D, { id: "new.md", text: "Nothing at all." }]))).splits, 0);
    const whole = await tidied(split([part("history", "History")]));
    assert.deepEqual([whole.r.splits, whole.r.findings], [0, []]);
  });

  it("puts away a page nothing links to, and takes it back for good when its file is back", async () => {
    const plan = (reason: string) => ({ merges: [], renames: [], pages: [], splits: [], archives: [{ slug: "old", reason }, { slug: "gone", reason }, { slug: "", reason }] });
    const { r, memory, dream, model, ids } = await tidied(plan(""));
    assert.deepEqual([r.archived, await memory.read("old.md")], [1, null]);
    assert.deepEqual(r.findings.map((f) => [f.kind, f.action, f.reason, f.targets]), [["orphan_page", "archive", "Nothing links to it, and nobody needs it.", [{ in: "page", id: ids["old"], title: "old", anchor: null }]]]);
    assert.equal((await dream.state()).pages[ids["old"]!]!.status, "archived");
    assert.match(model.calls.find((c) => c.system.startsWith("You tidy") && c.prompt.includes("- old "))!.prompt, /- old \| .* \| nothing links to it\n/);

    await memory.write("old.md", (await memory.read("_archive/old.md"))!);
    model.plans = [plan("Again.")];
    const next = await dream.run(sourceOf([D, { id: "new.md", text: "Nothing more." }]));
    assert.equal(next.archived, 0);
    assert.deepEqual((await dream.state()).pages[ids["old"]!], { slug: "old", title: "old", status: "live", mergedInto: null, kept: true });
    assert.equal(await memory.read("_archive/old.md"), null);
    assert.match(model.calls.at(-1)!.prompt, /- old \| .* \| kept, nothing links to it\n/);
  });

  it("keeps a page another links to", async () => {
    const it_ = setup();
    await it_.dream.run(sourceOf([D]));
    await it_.memory.write("hub.md", (await it_.memory.read("hub.md"))!.replace("## Facts", "See [[old]].\n\n## Facts"));
    it_.model.plans = [{ archives: [{ slug: "old", reason: "x" }] }];
    assert.equal((await it_.dream.run(sourceOf([D, { id: "new.md", text: "x" }]))).archived, 0);
  });

  it("says which page was merged and where, and never merges one a person brought back", async () => {
    const merge = (reason: string) => ({ merges: [{ from: "old", into: "big", reason }], renames: [], pages: [] });
    const { r, memory, dream, model, ids } = await tidied(merge(""));
    assert.deepEqual(r.findings.map((f) => [f.kind, f.action, f.reason, f.targets, f.evidence]), [
      ["orphan_page", "merge", "It covered the same topic as big.", [{ in: "page", id: ids["old"], title: "old", anchor: null, into: ids["big"] }], [{ in: "page", id: ids["big"], title: "big", anchor: null }]],
    ]);
    await memory.write("old.md", (await memory.read("_archive/old.md"))!);
    model.plans = [merge("Same.")];
    const next = await dream.run(sourceOf([D, { id: "new.md", text: "- old/y: 2" }]));
    assert.equal(next.merges, 0);
    const state = await dream.state();
    assert.deepEqual([state.pages[ids["old"]!]!.status, state.moved], ["live", {}]);
    assert.match((await memory.read("old.md"))!, /y is 2/);
  });

  it("forgets what a page put away quoted", async () => {
    const { memory, dream } = await tidied({ archives: [{ slug: "old", reason: "Over." }] });
    assert.ok(await memory.read("_archive/old.md"));
    await dream.run(sourceOf([{ id: "new.md", text: "Nothing." }]), { forget: ["d.md"] });
    assert.equal(await memory.read("_archive/old.md"), null);
  });
});

describe("dream lint", () => {
  it("names topics with no page, and adds the links the model asks for to the lines that need them", async () => {
    const { memory, dream, model } = setup();
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    const before = (await memory.read("gpu-fleet.md"))!;
    const eval_ = '- eval host is H200. [GPU machines](infra/gpus.md): "eval host: H200"';
    const link = { from: "gpu-fleet", line: eval_, to: "k3s", reason: "The fleet runs k3s." };
    const answer = {
      missing_pages: [{ topic: "API bind", mentioned_in: ["k3s", "k3s", "nowhere", 4], reason: "Two pages mention it." }, { topic: "k3s", mentioned_in: [], reason: "Exists." }, { topic: "Power", mentioned_in: ["release"], reason: "Nobody says." }, { topic: "power", mentioned_in: ["gpu-fleet"], reason: "Again." }, { topic: "", mentioned_in: "x", reason: "" }, "junk"],
      missing_links: [link, link, { ...link, line: "- not there", to: "release" }, { ...link, to: "gpu-fleet" }, { ...link, from: "nowhere" }],
    };
    model.overrides.lint = [answer, answer];
    const r = await dream.lint();
    const ids = Object.fromEntries(Object.entries((await dream.state()).pages).map(([id, p]) => [p.slug, id]));
    const [added, bind, power] = r.findings;
    assert.equal(r.findings.length, 3);
    assert.equal(r.dropped, 1);
    const target = added!.targets[0]!;
    assert.deepEqual([added!.kind, added!.action, added!.reason, target.in, target.id, target.anchor!.exact, target.newText], ["missing_link", "change", "The fleet runs k3s.", "page", ids["gpu-fleet"], eval_, `${eval_} See [[k3s]].`]);
    assert.equal(await memory.read("gpu-fleet.md"), before.replace(eval_, `${eval_} See [[k3s]].`));
    assert.deepEqual([bind!.kind, bind!.action, bind!.title, bind!.targets, bind!.evidence.map((e) => [e.id, e.anchor!.exact])], ["missing_page", "add", "API bind", [], [[ids["k3s"], "api bind"]]]);
    assert.deepEqual(power!.evidence.map((e) => [e.id, e.anchor]), [[ids["release"], null], [ids["gpu-fleet"], null]]);
    assert.deepEqual(r.orphans, ["gpu-fleet", "release"]);
    const text = (await memory.read(LINT_FILE))!;
    assert.match(text, /## Topics with no page \(2\)\n\n- API bind: Two pages mention it\.\n {2}- \[\[k3s\]\]: "api bind"\n- Power: Nobody says\.\n {2}- \[\[release\]\]\n {2}- \[\[gpu-fleet\]\]\n/);
    assert.match(text, /## Links added \(1\)\n\n- The fleet runs k3s\.\n {2}- \[\[gpu-fleet\]\]: "- eval host/);
    assert.equal(JSON.parse((await memory.read(LINT_REPORT))!).findings.length, 3);
    assert.match((await memory.read(LOG_FILE))!, /lint checked 3 pages: 0 unfilled_page, 2 missing_page, 1 missing_link, 0 broken_link, 0 stale_citation, 0 unchecked_citation, 2 with no link to them\.\n$/);

    // A person takes the link out: it is not added again.
    await memory.write("gpu-fleet.md", before);
    assert.deepEqual((await dream.lint()).findings.map((f) => f.kind), ["missing_page", "missing_page"]);
    assert.equal(await memory.read("gpu-fleet.md"), before);
  });

  it("takes out links to no page, and finds citations whose passage is gone, without the model", async () => {
    const { memory, dream, model } = setup();
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    const hub = '# Hub\n\n- See [[gpu-fleet]], [[gpu-fleet|again]], [[_flags]], [[hub]], [[old-name]] and [[no-where]].\n- Or [[no-where|there]]. [GPU machines](infra/gpus.md): "words [[no-where]] long gone"\n- Again. [GPU machines](infra/gpus.md): "words [[no-where]] long gone"\n- Gone doc. [X](gone.md): "q"\n- Disputed: [[no-where]] and [[only-here]].\n\n## History\n- Was gone. [GPU machines](infra/gpus.md): "also gone"\n';
    await memory.write("hub.md", hub);
    await memory.write(STATE_FILE, JSON.stringify({ ...(await dream.state()), moved: { "old-name": "k3s" }, marks: ["- Disputed: [[no-where]] and [[only-here]]."] }));
    await memory.write("empty.md", "# Empty\n");
    model.overrides.lint = ["nope"];
    const r = await dream.lint();
    assert.deepEqual(r.findings.map((f) => [f.kind, f.reason, f.targets.map((t) => [t.anchor!.line, t.newText])]), [
      ["broken_link", "Hub links to no-where, and there is no such page.", [[1, "- See [[gpu-fleet]], [[gpu-fleet|again]], [[_flags]], [[hub]], [[old-name]] and no where."], [2, '- Or there. [GPU machines](infra/gpus.md): "words [[no-where]] long gone"']]],
      ["stale_citation", "GPU machines does not say this any more.", [[2, undefined]]],
      ["unchecked_citation", "There is no text of gone.md to check this against.", [[4, undefined]]],
    ]);
    assert.deepEqual(r.findings[1]!.evidence, [{ in: "document", id: "infra/gpus.md", title: "GPU machines", anchor: null }]);
    assert.deepEqual(r.orphans, ["hub", "release"]);
    assert.equal(r.pages, 4);
    assert.match((await memory.read("hub.md"))!, /and no where\.\n- Or there\. .*\n.*\n.*\n- Disputed: \[\[no-where\]\] and \[\[only-here\]\]\./);
    assert.match((await memory.read(LINT_FILE))!, /## Citations not checked: .* \(1\)\n\n- There is no text of gone\.md to check this against\.\n {2}- \[\[hub\]\]: "q"\n {2}- \[gone\.md\]\(gone\.md\)\n\n## Pages nothing links to \(2\)\n\n- \[\[hub\]\]\n- \[\[release\]\]\n$/);
  });

  it("reads pages a domain at a time when they do not fit one call", async () => {
    const model = new DreamModel();
    const memory = new MapMemory();
    const dream = new Dream({ model, memory, lintBatchChars: 10 });
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    model.overrides.lint = [{ missing_pages: "x", missing_links: "x" }];
    await dream.lint();
    assert.equal(model.count("lint"), 3);
    const first = model.calls.find((c) => c.system.startsWith("You check"))!;
    assert.match(first.context!, /^Every page in memory:\n- gpu-fleet/);
    assert.match(first.prompt, /^Pages to check:\n\n=== Page gpu-fleet \(Infra\) ===\n# gpu fleet\n/);
  });

  it("lints an empty memory, and a page with no domain", async () => {
    const memory = new MapMemory();
    const dream = new Dream({ model: new DreamModel(), memory });
    assert.equal((await dream.lint()).pages, 0);
    await memory.write("loose.md", "# Loose\n\n- note\n");
    assert.deepEqual((await dream.lint()).orphans, ["loose"]);
  });
});

/** Two passages that disagree: the first is `role`, the second what the other document says. */
function disagreement(a: [string, string], b: [string, string], role: SideRole, more: Partial<Disagreement> = {}): Disagreement {
  const side = ([docId, exact]: [string, string], as: SideRole) => ({ docId, title: `The [${docId}]`, role: as, anchor: { exact, prefix: "", suffix: "", line: 1 } });
  return { id: `${a}${b}`, kind: role === "side" ? "conflict" : "outdated", how: 'It "changed".', sides: [side(a, role), side(b, role === "side" ? "side" : "cause")], ...more };
}

describe("marks", () => {
  const LINE = '- Refunds take 30 days. [Macros](macros.md): "within 30 days"';
  const outdated = disagreement(["macros.md", "Refunds within 30 days of purchase."], ["policy.md", "Refunds within\n14 days."], "outdated");
  const mark = (body: string, found: Disagreement[], old: string[] = []) => markPage(body, found, new Set(old), "2026-12-24");

  it("puts what the newer document says above every line that rests on the old one", () => {
    const newer = `- Out of date: the line below. It 'changed'. [The policy.md](policy.md): "Refunds within 14 days."`;
    const page = `${LINE.slice(2)}\n\n## Facts\n${LINE}\n- Other. [X](x.md): "x"\n- Now 14. [Policy](policy.md): "within 14 days"`;
    const marked = mark(page, [outdated]);
    assert.deepEqual(marked, { body: `${newer.slice(2).replace("the line below", "the next sentence")}\n${LINE.slice(2)}\n\n## Facts\n${newer}\n${LINE}\n- Other. [X](x.md): "x"\n- Now 14. [Policy](policy.md): "within 14 days"`, marks: marked.marks });
    assert.deepEqual(mark(marked.body, [outdated], marked.marks), marked);
    assert.deepEqual(mark(marked.body, [], marked.marks), { body: page, marks: [] });
  });

  it("marks a line that cites another place saying the same, and does not call that place disputed", () => {
    const also = { exact: "30 days, no questions", prefix: "", suffix: "", line: 9 };
    const found = { ...outdated, sides: outdated.sides.map((s) => (s.role === "outdated" ? { ...s, also: [also] } : s)) };
    const line = `- Ask nothing for 30 days. [Macros](${outdated.sides.find((s) => s.role === "outdated")!.docId}): "30 days, no questions"`;
    assert.deepEqual(mark(line, [outdated]).marks, []);
    assert.match(mark(line, [found]).body, /^- Out of date: the line below\. .*\n- Ask nothing/);
    const conflict = disagreement([found.sides.find((s) => s.role === "outdated")!.docId, "30 days, no questions"], ["wiki.md", "within 60 days"], "side");
    assert.equal(mark(line, [found, conflict]).marks.length, 1);
  });

  it("says a change is coming, and that people settle a conflict", () => {
    const sentence = LINE.slice(2);
    assert.match(mark(sentence, [{ ...outdated, from: "2027-01-01" }]).body, /^Changes on 2027-01-01: It /);
    assert.match(mark(sentence, [{ ...outdated, from: "2026-12-24" }]).body, /^Out of date: the next sentence. It /);
    const conflict = disagreement(["policy.md", 'say "14 days or fewer" here'], ["macros.md", "within 30 days"], "side");
    assert.equal(mark(sentence, [conflict]).body, `Disputed, ask a person: It 'changed'. [The policy.md](policy.md): "14 days or fewer"\n${sentence}`);
  });

  it("does not call a passage disputed when it is out of date, until then it may", () => {
    const conflict = disagreement(["macros.md", "within 30 days"], ["wiki.md", "within 60 days"], "side");
    assert.equal(mark(LINE, [conflict, outdated]).marks.length, 1);
    assert.match(mark(LINE, [conflict, outdated]).body, /^- Out of date: /);
    assert.equal(mark(LINE, [conflict, { ...outdated, from: "2027-01-01" }]).marks.length, 2);
    const longer = disagreement(["macros.md", "Refunds within 30 days of purchase. Always."], ["wiki.md", "within 60 days"], "side");
    assert.equal(mark(LINE, [longer, outdated]).marks.length, 1);
  });

  it("marks both sides of a dispute, unless the page tells it there itself", () => {
    const conflict = disagreement(["macros.md", "within 30 days"], ["policy.md", "within 14 days"], "side");
    const other = '- Refunds take 14 days. [Policy](policy.md): "within 14 days"';
    assert.equal(mark(`${LINE}\n${other}`, [conflict]).marks.length, 2);
    const told = '- The documents disagree. [Macros](macros.md): "within 30 days" [Policy](policy.md): "within 14 days"';
    assert.deepEqual(mark(`${LINE}\n${told}`, [conflict]), { body: `${LINE}\n${told}`, marks: [] });
    assert.deepEqual(mark(`${LINE}\n## Facts\n${told}\n${LINE}`, [conflict]).body.split("\n").map((l) => /Disputed/.test(l)), [true, false, false, false, false]);
    assert.equal(mark(`${told}\n${LINE}`, [outdated]).marks.length, 1, "an old value on a line of its own is marked all the same");
  });

  it("says which lines rest on a change nobody has accepted, once for the ones in a row", () => {
    const line = (n: number, bullet = "- ") => `${bullet}Fact ${n}. [Doc](d.md): "fact ${n}"`;
    const waits = (body: string, waiting: number[], found: Disagreement[] = []) =>
      markPage(body, found, new Set(), "2026-12-24", (c) => waiting.some((n) => c.quote === `fact ${n}`) || c.docId === "macros.md").body;
    assert.equal(waits([1, 2, 3, 4].map((n) => line(n)).join("\n"), [1, 2, 4]), ["- Not accepted yet: the 2 lines below.", line(1), line(2), line(3), "- Not accepted yet: the line below.", line(4)].join("\n"));
    assert.equal(waits([line(1, ""), line(2, "")].join("\n"), [1, 2]), ["Not accepted yet: the next 2 sentences.", line(1, ""), line(2, "")].join("\n"));
    assert.equal(waits(`${line(1, "")}\n\n## Facts\n${line(2)}\n## History\n${line(2)}`, [1, 2]), `Not accepted yet: the next sentence.\n${line(1, "")}\n\n## Facts\n- Not accepted yet: the line below.\n${line(2)}\n## History\n${line(2)}`);
    assert.deepEqual(waits(`${line(1)}\n${LINE}`, [1], [outdated]).split("\n").map((l) => l.slice(0, 18)), ["- Not accepted yet", "- Fact 1. [Doc](d.", "- Out of date: the", "- Not accepted yet", LINE.slice(0, 18)]);
  });

  it("leaves the newer side and History alone", () => {
    for (const body of ['- Now 14. [Policy](policy.md): "within 14 days"', `## History\n${LINE}`]) assert.deepEqual(mark(body, [outdated]), { body, marks: [] });
    assert.equal(mark(`## History\n${LINE}\n## Facts\n${LINE}`, [outdated]).body.split("\n").findIndex((l) => /Out of date/.test(l)), 3);
  });

  it("never shows a mark to the model that writes pages, so none ends up in History", async () => {
    const { model, memory, dream } = setup();
    await dream.run(sourceOf([GPUS, RUNBOOK]));
    const plain = parsePage("k3s", (await memory.read("k3s.md"))!);
    const release = await memory.read("release.md");
    await dream.mark([disagreement(["infra/gpus.md", "k3s/api bind: public by default"], ["ops/runbook.md", "release/cadence: weekly"], "side", { how: "One says 77%." })]);
    const marked = await memory.read("release.md");
    assert.match(marked!, /77%/);
    assert.notEqual(marked, release);

    model.calls = [];
    await dream.run(sourceOf([{ ...GPUS, text: GPUS.text.replace("public by default", "private") }, RUNBOOK]));
    assert.ok(model.count("write") > 0);
    assert.doesNotMatch(JSON.stringify(model.calls), /77%/);
    const after = parsePage("k3s", (await memory.read("k3s.md"))!);
    assert.doesNotMatch(after.body, /77%/);
    assert.deepEqual(after.sources, plain.sources);
    assert.equal(await memory.read("release.md"), marked, "a page the run did not write keeps its mark");
    await dream.mark([]);
    assert.equal(await memory.read("release.md"), release);
  });

  it("marks the pages in memory, takes a mark off once it is settled, and forgets it with its document", async () => {
    const { memory, dream } = setup();
    const found = disagreement(["infra/gpus.md", "k3s/api bind: public by default"], ["ops/runbook.md", "release/cadence: weekly"], "outdated");
    await dream.mark([found]);
    assert.deepEqual(await memory.list(), []);

    await dream.run(sourceOf([GPUS, RUNBOOK]));
    const before = await memory.read("k3s.md");
    const others = await memory.read("gpu-fleet.md");
    await dream.mark([found]);
    const page = parsePage("k3s", (await memory.read("k3s.md"))!);
    assert.match(page.body, /Out of date: .*\(ops\/runbook\.md\): "release\/cadence: weekly"/);
    assert.deepEqual(page.sources, ["ops/runbook.md", "infra/gpus.md"]);
    assert.equal(await memory.read("gpu-fleet.md"), others);
    await dream.mark([]);
    assert.equal(await memory.read("k3s.md"), before);

    await dream.mark([found]);
    await dream.run(sourceOf([GPUS, RUNBOOK]), { forget: ["gone.md"] });
    assert.doesNotMatch((await memory.read("k3s.md"))!, /Out of date/);
  });
});
