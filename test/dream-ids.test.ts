import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Dream, STATE_FILE, type DreamOptions } from "../src/dream/dream.ts";
import type { LintReport } from "../src/dream/lint.ts";
import { MapMemory } from "../src/dream/memory-dir.ts";
import type { Source } from "../src/ports.ts";
import type { Doc } from "../src/types.ts";
import { DreamModel } from "../src/testing/dream-model.ts";

const sourceOf = (...docs: Doc[]): Source => ({
  async *list() {
    yield* docs;
  },
});

const FLEET: Doc = { id: "fleet", title: "Fleet", text: "- gpu-fleet/eval host: H200\n- k3s/api bind: public" };

function setup(options: Partial<DreamOptions> = {}) {
  const model = new DreamModel();
  const memory = new MapMemory();
  const dream = new Dream({ model, memory, concurrency: 1, now: () => new Date("2026-12-24T09:00:00.000Z"), ...options });
  /** Every page there has been: its id by slug. */
  const ids = async () => Object.fromEntries(Object.entries((await dream.state()).pages).map(([id, p]) => [p.slug, id]));
  return { model, memory, dream, ids };
}

describe("permanent page ids", () => {
  it("gives each page an id that is not in its file, and keeps it when the page is edited", async () => {
    const { dream, memory, ids } = setup();
    await dream.run(sourceOf(FLEET));
    const first = await ids();
    assert.deepEqual(Object.keys(first).sort(), ["gpu-fleet", "k3s"]);
    assert.match(first["k3s"]!, /^[0-9a-f-]{36}$/);
    assert.ok(![...memory.files].some(([path, text]) => path !== STATE_FILE && text.includes(first["k3s"]!)));

    await dream.run(sourceOf({ ...FLEET, text: "- gpu-fleet/eval host: B300\n- k3s/api bind: private" }));
    assert.deepEqual(await ids(), first);
  });

  it("keeps the id through a rename, and says where a merged page went", async () => {
    const { dream, model, ids } = setup();
    await dream.run(sourceOf(FLEET));
    const first = await ids();
    model.plans = [{ merges: [{ from: "k3s", into: "gpu-fleet" }], renames: [{ slug: "gpu-fleet", new_slug: "machines", title: "Machines" }], pages: [] }];
    await dream.run(sourceOf(FLEET, { id: "more", text: "- gpu-fleet/count: 4" }));
    assert.deepEqual((await dream.state()).pages, {
      [first["gpu-fleet"]!]: { slug: "machines", title: "Machines", status: "live", mergedInto: null },
      [first["k3s"]!]: { slug: "k3s", title: "k3s", status: "merged", mergedInto: first["gpu-fleet"]! },
    });
  });

  it("gives ids to pages made before pages had them", async () => {
    const { dream, memory, ids } = setup();
    await dream.run(sourceOf(FLEET));
    const { pages, ...old } = await dream.state();
    assert.equal(Object.keys(pages).length, 2);
    await memory.write(STATE_FILE, JSON.stringify(old));
    await dream.run(sourceOf(FLEET));
    assert.deepEqual(Object.keys(await ids()).sort(), ["gpu-fleet", "k3s"]);
  });

  it("never makes a page again once a person deleted it, by routing or by a rename", async () => {
    const { dream, memory, model, ids } = setup();
    await dream.run(sourceOf(FLEET));
    const first = await ids();
    await memory.remove("k3s.md");
    model.plans = [{ merges: [], renames: [{ slug: "gpu-fleet", new_slug: "k3s", title: "" }], pages: [] }];
    await dream.run(sourceOf({ ...FLEET, text: `${FLEET.text}\n- k3s/nodes: 3` }));
    assert.equal(await memory.read("k3s.md"), null);
    assert.ok(await memory.read("gpu-fleet.md"));
    assert.equal((await dream.state()).pages[first["k3s"]!]!.status, "deleted");
    assert.match(model.calls.find((c) => c.context?.includes("a person deleted"))!.context!, /Never propose a page for one of these topics, under any name:\n- k3s: k3s$/);
  });

  it("takes a deleted page back under its old id when its file is back", async () => {
    const { dream, memory, ids } = setup();
    await dream.run(sourceOf(FLEET));
    const first = await ids();
    const text = (await memory.read("k3s.md"))!;
    await memory.remove("k3s.md");
    await dream.run(sourceOf(FLEET));
    await memory.write("k3s.md", text);
    await dream.run(sourceOf(FLEET));
    assert.deepEqual((await dream.state()).pages[first["k3s"]!], { slug: "k3s", title: "k3s", status: "live", mergedInto: null });
  });

  it("finds a page again when a run stopped after moving it and before saving so", async () => {
    const { dream, memory, ids } = setup();
    await dream.run(sourceOf(FLEET));
    const first = await ids();
    // gpu-fleet was renamed to machines, then k3s merged into it.
    await memory.write("machines.md", (await memory.read("gpu-fleet.md"))!);
    await memory.write("gpu-fleet.md", "MOVED TO [[machines]]\n");
    await memory.write("k3s.md", "MOVED TO [[machines]]\n");
    await dream.run(sourceOf(FLEET));
    const { pages, moved } = await dream.state();
    assert.deepEqual(Object.keys(pages).sort(), Object.values(first).sort());
    assert.deepEqual([pages[first["gpu-fleet"]!]!.slug, pages[first["k3s"]!]!.mergedInto], ["machines", first["gpu-fleet"]]);
    assert.deepEqual(moved, { "gpu-fleet": "machines", k3s: "machines" });
  });
});

describe("forgetting a document", () => {
  const PRIVATE: Doc = { id: "private", title: "Private", text: "- gpu-fleet/owner: Sam\n- diary/mood: blue\n- notes/a: 1" };

  it("removes every line that quotes it, and the pages it alone filled, without asking the model", async () => {
    const { dream, memory, model, ids } = setup({ keepText: false });
    await memory.write("asked.md", "---\ntitle: Asked\ndescription: What it must cover.\npinned: true\n---\n- Mood. [Private](private): \"mood: blue\"\n");
    model.plans = [{ merges: [{ from: "notes", into: "diary" }], renames: [], pages: [] }];
    await dream.run(sourceOf(FLEET, PRIVATE));
    const first = await ids();
    await dream.lint(sourceOf(FLEET, PRIVATE));
    const calls = model.count("route") + model.count("write");

    const r = await dream.run(sourceOf(FLEET), { forget: ["private"] });
    assert.deepEqual([r.read, r.removed, model.count("route") + model.count("write")], [0, [], calls]);
    for (const [path, text] of memory.files) assert.ok(!/Sam|blue|private/.test(text), `${path}: ${text}`);
    assert.deepEqual((await memory.list()).filter((p) => /^[a-z]/.test(p)), ["asked.md", "gpu-fleet.md", "k3s.md", "log.md"]);
    assert.match((await memory.read("asked.md"))!, /What it must cover/);
    assert.match((await memory.read("gpu-fleet.md"))!, /description: ""[\s\S]*eval host is H200/);
    const { pages, moved } = await dream.state();
    assert.deepEqual(Object.keys(pages).sort(), ["asked", "gpu-fleet", "k3s"].map((s) => first[s]!).sort());
    assert.deepEqual(moved, {});

    // The topic is not closed to other documents, unlike a page a person deleted.
    await dream.run(sourceOf(FLEET, { id: "public", text: "- diary/format: weekly" }));
    assert.match((await memory.read("diary.md"))!, /format is weekly/);
  });

  it("forgets a document it had failed to file", async () => {
    const { dream, model } = setup();
    model.failing.add("write");
    await dream.run(sourceOf(PRIVATE));
    await dream.run(sourceOf(FLEET), { forget: ["private"] });
    assert.deepEqual((await dream.state()).pending, {});
  });

  it("keeps the links of pages it does not touch", async () => {
    const { dream, model } = setup();
    model.plans = [{ merges: [], renames: [{ slug: "k3s", new_slug: "cluster", title: "" }], pages: [] }];
    await dream.run(sourceOf(FLEET, PRIVATE));
    await dream.run(sourceOf(FLEET), { forget: ["private"] });
    assert.deepEqual((await dream.state()).moved, { k3s: "cluster" });
  });
});

describe("a dream that keeps no document text", () => {
  it("keeps fingerprints only, and is shown what changed by the source", async () => {
    const { dream, memory, model } = setup({ keepText: false });
    await dream.run(sourceOf(FLEET));
    assert.deepEqual(Object.keys((await dream.state()).docs["fleet"]!), ["title", "hash", "readAt"]);
    assert.equal((await dream.run(sourceOf(FLEET))).unchanged, 1);

    await dream.run(sourceOf({ ...FLEET, text: "- gpu-fleet/eval host: B300", previousText: FLEET.text }));
    assert.match(model.calls.find((c) => c.prompt.includes("Lines it no longer has"))!.prompt, /Lines it no longer has:\n {2}- gpu-fleet\/eval host: H200\n {2}- k3s\/api bind: public\nLines it gained:\n {2}- gpu-fleet\/eval host: B300/);
    assert.match((await memory.read("gpu-fleet.md"))!, /eval host is B300/);
  });

  it("keeps no text of a document it failed to file", async () => {
    const { dream, model } = setup({ keepText: false });
    model.failing.add("write");
    await dream.run(sourceOf(FLEET));
    assert.deepEqual((await dream.state()).pending, { fleet: { title: "Fleet" } });
  });

  it("moves a deleted document's lines to History from what the pages quote", async () => {
    const { dream, memory } = setup({ keepText: false });
    await dream.run(sourceOf(FLEET, { id: "other", text: "- gpu-fleet/count: 4" }));
    const r = await dream.run(sourceOf({ id: "other", text: "- gpu-fleet/count: 4" }));
    assert.deepEqual([r.removed, r.failed], [["fleet"], []]);
    assert.match((await memory.read("gpu-fleet.md"))!, /## History[\s\S]*H200/);
  });

  it("lints against the documents it is given, and leaves citations unchecked without them", async () => {
    const { dream } = setup({ keepText: false });
    await dream.run(sourceOf(FLEET));
    const kinds = (r: LintReport) => r.findings.map((f) => f.kind);
    assert.deepEqual(kinds(await dream.lint()), ["unchecked_citation", "unchecked_citation"]);
    const given = await dream.lint(sourceOf({ id: "fleet", text: "- gpu-fleet/eval host: H200" }));
    assert.deepEqual([kinds(given), given.findings[0]!.targets[0]!.title], [["stale_citation"], "k3s"]);
  });
});
