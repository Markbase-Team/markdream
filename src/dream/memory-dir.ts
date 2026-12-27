import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { MemoryDir } from "../ports.ts";

/** Agent memory as files in a folder on disk. */
export class FolderMemory implements MemoryDir {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async read(path: string) {
    try {
      return await readFile(join(this.root, path), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async write(path: string, text: string) {
    const file = join(this.root, path);
    await mkdir(dirname(file), { recursive: true });
    // Written whole, then renamed into place: a run stopped mid-write leaves the last good copy.
    // The name is unique, because documents filed at the same time all save the state file.
    const draft = `${file}.${randomUUID()}.tmp`;
    await writeFile(draft, text);
    await rename(draft, file);
  }

  async remove(path: string) {
    await rm(join(this.root, path), { force: true });
  }

  async list() {
    const found: string[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) found.push(relative(this.root, path).split(sep).join("/"));
      }
    };
    await walk(this.root);
    return found.sort();
  }
}

/** Agent memory kept in a map: for tests, and for hosts that store it elsewhere. */
export class MapMemory implements MemoryDir {
  readonly files = new Map<string, string>();

  async read(path: string) {
    return this.files.get(path) ?? null;
  }
  async write(path: string, text: string) {
    this.files.set(path, text);
  }
  async remove(path: string) {
    this.files.delete(path);
  }
  async list() {
    return [...this.files.keys()].sort();
  }
}
