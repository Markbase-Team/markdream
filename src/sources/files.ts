import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { isJsonObject } from "../json.ts";
import { splitFrontmatter } from "../markdown.ts";
import type { Source } from "../ports.ts";
import type { Doc, Json } from "../types.ts";

/** The folder the dream keeps its state in, at the root of the memory it writes. */
const MEMORY_MARK = ".dream";

/** Folders that tools make. Those whose name starts with a dot (.git, .obsidian, .trash) are left out too. */
const TOOLS = new Set(["node_modules"]);
/** What a build makes. In an Obsidian vault nothing is built, and a person may call a folder this. */
const BUILDS = new Set(["dist", "build"]);

export interface FolderOptions {
  /** Paths from the folder that are not read: a folder, or one file. */
  exclude?: readonly string[];
  /** Leaves out more, by path. */
  ignore?: (path: string) => boolean;
}

const isUnder = (id: string, path: string) => id === path || id.startsWith(`${path}/`);

/** A picture kept inside the text, which is long and says nothing. */
const INLINE_DATA = /(data:[\w.+-]+\/[\w.+-]+;base64,)[A-Za-z0-9+/=]+/g;

/**
 * Every markdown file under a folder, but not agent memory the dream wrote there.
 * A document's id is its path from the folder, with forward slashes.
 *
 * A folder with `.obsidian` in it is an Obsidian vault. Its "Excluded files" are
 * left out, a note is called what its file is called, and drawings are no notes.
 */
export class FolderSource implements Source {
  private readonly root: string;
  private readonly options: FolderOptions;

  constructor(root: string, options: FolderOptions = {}) {
    this.root = root;
    this.options = options;
  }

  async *list(): AsyncIterable<Doc> {
    const obsidian = await this.isObsidian();
    for (const id of (await this.paths()).read) {
      const path = join(this.root, id);
      const [raw, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
      const text = raw.replace(INLINE_DATA, "$1…");
      const { frontmatter } = splitFrontmatter(text);
      if (obsidian && frontmatter["excalidraw-plugin"] !== undefined) continue;
      yield { id, text, updatedAt: info.mtime.toISOString(), ...(obsidian && !frontmatter.title && { title: basename(id).replace(/\.mdx?$/i, "") }) };
    }
  }

  async isObsidian(): Promise<boolean> {
    return (await readdir(this.root)).includes(".obsidian");
  }

  /** The markdown files, and the ones a person asked to leave out. Those are not opened. */
  async paths(): Promise<{ read: string[]; leftOut: string[] }> {
    const leftOut = await this.leftOut();
    const all = (await this.walk(this.root, await this.isObsidian())).map((path) => relative(this.root, path).split(sep).join("/")).filter((id) => !this.options.ignore?.(id)).sort();
    // A name with a mistake in it would have the dream read what a person meant to keep from it.
    const missed = this.excluded().find((path) => !all.some((id) => isUnder(id, path)));
    if (missed !== undefined) throw new Error(`There is no markdown at ${missed} in this folder to leave out. Give the path from the folder, with the same capitals.`);
    return { read: all.filter((id) => !leftOut(id)), leftOut: all.filter(leftOut) };
  }

  /** Whether a person asked for a path to be left out, here or in Obsidian. */
  async leftOut(): Promise<(id: string) => boolean> {
    const settings = await readFile(join(this.root, ".obsidian", "app.json"), "utf8").then((text) => JSON.parse(text) as Json, (error: NodeJS.ErrnoException) => {
      // Not being able to tell what a person left out is no reason to read it.
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const filters = isJsonObject(settings) && Array.isArray(settings.userIgnoreFilters) ? settings.userIgnoreFilters.filter((f) => typeof f === "string") : [];
    const excluded = this.excluded();
    // Obsidian's are the start of a path, or a pattern between slashes.
    const patterns = filters.map((f) => (/^\/.+\/$/.test(f) ? new RegExp(f.slice(1, -1), "i") : f));
    return (id) => excluded.some((path) => isUnder(id, path)) || patterns.some((p) => (typeof p === "string" ? id.toLowerCase().startsWith(p.toLowerCase()) : p.test(id)));
  }

  private excluded(): string[] {
    return (this.options.exclude ?? []).map((path) => path.replace(/^\.\//, "").replace(/\/+$/, ""));
  }

  private async walk(dir: string, obsidian: boolean): Promise<string[]> {
    const found: string[] = [];
    const entries = await readdir(dir, { withFileTypes: true });
    if (dir !== this.root && entries.some((e) => e.name === MEMORY_MARK)) return found;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || TOOLS.has(entry.name) || (!obsidian && BUILDS.has(entry.name))) continue;
        found.push(...(await this.walk(path, obsidian)));
      } else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) found.push(path);
    }
    return found;
  }
}
