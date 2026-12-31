import { citationsOf, lineKey } from "../dream/page.ts";
import { linesOf, splitFrontmatter } from "../markdown.ts";
import { uncitedLines, withoutNotes } from "./rules.ts";

// A file that people laid out and the dream fills in. The template is a
// markdown file of theirs: its headings are the structure, and what stands
// under a heading says what belongs there. The dream writes another file from
// it, a section at a time, and code puts the sections together, so the
// headings are the template's whatever a model does.

export interface Section {
  /** The heading as the template has it, or "" for one with no headings. */
  heading: string;
  /** What belongs under it, in the words of whoever wrote the template. */
  asks: string;
  /** Whether something is to be written here. A heading that only holds others together has no text of its own. */
  open: boolean;
}

export interface Template {
  /** Front matter for the file, or "". */
  head: string;
  /** What stands above the first section: what the file is for. */
  about: string;
  /** Its readers know the team, so it may say what only the team can use. */
  forTeam: boolean;
  /** Lines a section may have at most, not counting a person's own. */
  most: number;
  sections: Section[];
}

/** Lines of one section, unless its template says another number (`lines: 60`), as one that lists things does. */
export const SECTION_LINES = 12;
const MOST_LINES = 100;

const HEADING = /^(#{1,6})\s+\S/;
const levelOf = (heading: string) => HEADING.exec(heading)?.[1]!.length ?? 0;

/** A text in parts, each a heading with the lines up to the next one. The first has no heading. */
function partsOf(body: string): { heading: string; text: string }[] {
  const parts = [{ heading: "", lines: [] as string[] }];
  let fence = "";
  for (const line of linesOf(body)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark?.startsWith(fence)) fence = "";
    if (!fence && !mark && HEADING.test(line)) parts.push({ heading: line.trim(), lines: [] });
    else parts.at(-1)!.lines.push(line);
  }
  return parts.map(({ heading, lines }) => ({ heading, text: lines.join("\n").trim() }));
}

/** What a template asks for, without the marks of a quote: many write the instruction as one. */
const plain = (text: string) => linesOf(text).map((l) => l.replace(/^\s*>\s?/, "")).join("\n").trim();

/** The front matter of a file as it was written, or "". */
export function headOf(text: string): string {
  const lines = linesOf(text);
  const end = lines[0]!.trim() === "---" ? lines.findIndex((l, i) => i > 0 && /^(?:---|\.\.\.)$/.test(l.trim())) : -1;
  return end === -1 ? "" : lines.slice(0, end + 1).join("\n");
}

/** A template's front matter for its file: without the lines that say who the readers are and how long it may be, and none when that was all. */
function headFor(text: string): string {
  const lines = linesOf(headOf(text)).filter((l) => !/^(?:readers|lines)\s*:/.test(l));
  return lines.slice(1, -1).some((l) => l.trim()) ? lines.join("\n") : "";
}

export function templateOf(text: string): Template {
  const { frontmatter, body } = splitFrontmatter(text);
  const [top, ...rest] = partsOf(body);
  const lines = Number(frontmatter.lines);
  const base = { head: headFor(text), forTeam: frontmatter.readers === "team", most: Number.isInteger(lines) && lines > 0 ? Math.min(lines, MOST_LINES) : SECTION_LINES };
  // One title above everything is the file's, and what stands under it is what the file is for.
  const titled = rest.length > 0 && levelOf(rest[0]!.heading) === 1 && rest.every((p, i) => i === 0 || levelOf(p.heading) > 1);
  const above = [top!, ...(titled ? [rest[0]!] : [])];
  const about = above.map((p) => plain(p.text)).filter(Boolean).join("\n");
  const under = titled ? rest.slice(1) : rest;
  if (under.length === 0) return { ...base, about: "", sections: [{ heading: titled ? rest[0]!.heading : "", asks: about, open: true }] };
  const sections = under.map((p, i): Section => {
    const asks = plain(p.text);
    return { heading: p.heading, asks, open: asks !== "" || levelOf(under[i + 1]?.heading ?? "") <= levelOf(p.heading) };
  });
  return { ...base, about, sections: [...(titled ? [{ heading: rest[0]!.heading, asks: "", open: false }] : []), ...sections] };
}

/** What a file says now under each section of its template. `others`: what a person wrote under headings the template does not have. */
export function filledIn(template: Template, text: string): { sections: string[]; others: string } {
  const parts = partsOf(withoutNotes(splitFrontmatter(text).body));
  const sections = template.sections.map(({ heading }) => {
    const at = parts.findIndex((p) => lineKey(p.heading) === lineKey(heading));
    return at === -1 ? "" : parts.splice(at, 1)[0]!.text;
  });
  // A section the template had before goes with it, but not what a person wrote there.
  const others = parts.flatMap(({ heading, text: said }) => {
    const own = heading ? said : uncitedLines(said).join("\n");
    return uncitedLines(said).length ? [[heading, own].filter(Boolean).join("\n\n")] : [];
  });
  return { sections, others: others.join("\n\n") };
}

/** The file, without its front matter. A section with nothing to say is not in it, nor is a heading with nothing under it: "" when that is all. */
export function fileOf(template: Template, sections: readonly string[], others: string): string {
  const headings = template.sections.map((s) => s.heading);
  const parts = headings.flatMap((heading, i) => {
    const next = headings.findIndex((h, j) => j > i && levelOf(h) <= levelOf(heading));
    const says = sections.slice(i, next === -1 ? undefined : next).some(Boolean);
    return says ? [[heading, sections[i]].filter(Boolean).join("\n\n")] : [];
  });
  return [...parts, others].filter(Boolean).join("\n\n");
}

/** What a model says of its own about a line under it. Code writes that note, so that it goes when it is no longer so. */
const OWN_NOTE = /^\s*(?:[-*]\s+)?>\s*(?:\*\*)?note\b/i;
const BULLETS = /^(\s*)(?:[-*+]\s+)+/;
const NUMBERED = /^\s*\d+[.)]\s/;

/** Every line with a source as one bullet, whatever a model put before it: without them, lines run together where the file is read. A person's lines stay as they are. */
export function asBullets(text: string): string {
  return linesOf(text).flatMap((line) => {
    if (OWN_NOTE.test(line)) return [];
    if (citationsOf(line).length === 0 || HEADING.test(line) || NUMBERED.test(line)) return [line];
    return [BULLETS.test(line) ? line.replace(BULLETS, "$1- ") : `- ${line.trim()}`];
  }).join("\n").trim();
}

/** Why a section may not say this whatever it cites, or null. */
export function sectionProblem(text: string, most: number): string | null {
  const lines = linesOf(text).filter((l) => l.trim());
  const heading = lines.find((l) => HEADING.test(l));
  if (heading) return `The template has the headings, so write none: ${heading}`;
  if (lines.filter((l) => citationsOf(l).length > 0).length > most) return `A section has at most ${most} lines. Keep what matters most.`;
  return null;
}
