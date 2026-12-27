import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FolderMemory } from "../src/dream/memory-dir.ts";
import { FolderSource } from "../src/sources/files.ts";

async function inFolder(work: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "markdream-files-"));
  try {
    await work(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const idsOf = async (source: FolderSource) => {
  const ids: string[] = [];
  for await (const d of source.list()) ids.push(d.id);
  return ids;
};

describe("folder source", () => {
  it("reads markdown at any depth, without agent memory, tool folders or what the caller leaves out", () =>
    inFolder(async (root) => {
      const files = new FolderMemory(root);
      for (const path of ["b.md", "sales/a.mdx", "drafts/c.md", "notes.txt", "node_modules/x/readme.md", "team/memory/page.md", "team/memory/.dream/state.json"]) await files.write(path, `text of ${path}`);
      assert.deepEqual(await idsOf(new FolderSource(root, { ignore: (id) => id.startsWith("drafts/") })), ["b.md", "sales/a.mdx"]);
      assert.deepEqual(await idsOf(new FolderSource(root)), ["b.md", "drafts/c.md", "sales/a.mdx"]);
      // Asked for by name, a memory folder is read like any other.
      assert.deepEqual(await idsOf(new FolderSource(join(root, "team", "memory"))), ["page.md"]);
      for await (const d of new FolderSource(join(root, "sales")).list()) {
        assert.equal(d.text, "text of sales/a.mdx");
        assert.match(d.updatedAt!, /^\d{4}-\d\d-\d\dT/);
      }
    }));
});

describe("saving at the same time", () => {
  it("keeps one whole copy and leaves no drafts behind", () =>
    inFolder(async (root) => {
      const memory = new FolderMemory(root);
      const copies = Array.from({ length: 20 }, (_, i) => `${i}`.repeat(5000));
      await Promise.all(copies.map((text) => memory.write("state.json", text)));
      assert.ok(copies.includes((await memory.read("state.json"))!));
      assert.deepEqual(await readdir(root), ["state.json"]);
    }));
});
