import { createHash } from "node:crypto";

// Reading markdown: lines, front matter, titles. No parser dependency.

/** The lines of a text, without a phantom empty line after a final newline. */
export function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Front matter values: a string, or a list of strings. */
export type Frontmatter = { [key: string]: string | string[] };

/** Front matter split from the body. */
export function splitFrontmatter(text: string): { frontmatter: Frontmatter; body: string } {
  const lines = linesOf(text);
  if (lines[0]!.trim() !== "---") return { frontmatter: {}, body: text };
  const end = lines.findIndex((l, i) => i > 0 && (l.trim() === "---" || l.trim() === "..."));
  if (end < 0) return { frontmatter: {}, body: text };
  const frontmatter: Frontmatter = {};
  /** The list being read, one `- item` a line. */
  let list: string[] | null = null;
  for (const raw of lines.slice(1, end)) {
    const item = raw.match(/^\s*-\s+(.*)$/);
    if (item && list) {
      list.push(unquote(item[1]!));
      continue;
    }
    const pair = raw.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    const key = pair[1]!;
    const value = pair[2]!.trim();
    if (value === "") {
      frontmatter[key] = list = [];
    } else if (value.startsWith("[") && value.endsWith("]")) {
      list = null;
      frontmatter[key] = value.slice(1, -1).split(",").map((v) => unquote(v.trim())).filter(Boolean);
    } else {
      list = null;
      frontmatter[key] = unquote(value);
    }
  }
  return { frontmatter, body: lines.slice(end + 1).join("\n") };
}

const unquote = (v: string) => v.replace(/^(["'])(.*)\1$/, "$2");

/** A fingerprint of a text. Whitespace does not make two texts differ. */
export function hashOf(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}

/** What a document is called: its `title` property, its first heading, or its id. */
export function titleOf(text: string, fallback: string): string {
  const { frontmatter, body } = splitFrontmatter(text);
  const declared = frontmatter.title;
  if (typeof declared === "string" && declared) return declared;
  for (const line of linesOf(body)) {
    const h = line.match(/^#\s+(.*?)\s*#*\s*$/);
    if (h?.[1]) return h[1];
  }
  return fallback.replace(/^.*\//, "").replace(/\.mdx?$/i, "");
}

/** A short, stable id from parts. */
export function idOf(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}
