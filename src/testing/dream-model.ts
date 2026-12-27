import type { Model, ModelRequest } from "../ports.ts";
import type { JsonObject } from "../json.ts";
import type { Json } from "../types.ts";

// A model for the dream that writes by rules, so the engine runs without a
// network. A document line "- page/key: value" belongs on that page, as the
// bullet "- key is value. [title](id): "key: value"". Routing picks every
// page a document names, proposing the ones the outline lacks. Writing
// returns edits: add the document's new bullets under Facts, replace a bullet
// whose value changed, and move to History one the document no longer
// supports. Merging puts both pages' lines together.

type Kind = "route" | "write" | "merge" | "organize" | "lint" | "pick";

export function kindOf(request: ModelRequest): Kind {
  if (request.system.startsWith("You keep")) return "route";
  if (request.system.startsWith("You update")) return "write";
  if (request.system.startsWith("You merge")) return "merge";
  if (request.system.startsWith("You check")) return "lint";
  // The check picks what to compare a document with: here, nothing.
  if ("related" in (request.schema.properties as JsonObject)) return "pick";
  return "organize";
}

const LINE = /^- ([a-z0-9-]+)\/([^:]+):\s*(.+?)\s*$/;

export class DreamModel implements Model {
  calls: ModelRequest[] = [];
  /** The organizer's next answers, in order; then an empty plan. */
  plans: Json[] = [];
  /** Answers to use instead, by kind, in order. */
  overrides: { [kind in Kind]?: Json[] } = {};
  /** Kinds whose next call fails. */
  failing = new Set<Kind>();
  /** Kinds whose call fails once, after this many succeed. */
  failAfter: { [kind in Kind]?: number } = {};
  /** Extra lines the writer adds to every page, such as a line with no citation. */
  extra: string[] = [];
  /** The summary the writer gives every page. */
  summary = "";

  count(kind: Kind) {
    return this.calls.filter((c) => kindOf(c) === kind).length;
  }

  async complete(request: ModelRequest): Promise<Json> {
    this.calls.push(request);
    const kind = kindOf(request);
    if (this.failing.delete(kind)) throw new Error(`${kind} unavailable`);
    const after = this.failAfter[kind];
    if (after !== undefined) {
      if (after === 0) {
        delete this.failAfter[kind];
        throw new Error(`${kind} unavailable`);
      }
      this.failAfter[kind] = after - 1;
    }
    const override = this.overrides[kind]?.shift();
    if (override !== undefined) return override;
    if (kind === "organize") return this.plans.shift() ?? { merges: [], splits: [], archives: [], renames: [], pages: [] };
    if (kind === "pick") return { related: [] };
    if (kind === "lint") return { missing_pages: [], missing_links: [] };
    if (kind === "route") return this.route(request);
    if (kind === "write") return this.write(request);
    return this.merge(request.prompt);
  }

  private route(request: ModelRequest): Json {
    const known = new Set([...(request.context ?? "").matchAll(/^- ([a-z0-9-]+) \|/gm)].map((m) => m[1]!));
    const named = [...new Set(docOf(request.prompt).lines.map((l) => l.page))];
    return {
      existing: named.filter((p) => known.has(p)),
      new_pages: named.filter((p) => !known.has(p)).map((p) => ({ slug: p, title: p.replace(/-/g, " "), domain: "Infra", description: `All about ${p}.` })),
    };
  }

  private write(request: ModelRequest): Json {
    const doc = docOf(request.context ?? "");
    const deleted = request.prompt.includes("It was deleted.");
    const pages = pagesOf(request.prompt).map((p) => {
      const edits: Json[] = [];
      const current = p.body === "(empty: a new page)" ? [] : p.body.split("## History")[0]!.split("\n");
      const mine = doc.lines.filter((x) => x.page === p.slug);
      const bullet = (l: { key: string; value: string }) => `- ${l.key} is ${l.value}. [${doc.title}](${doc.id}): "${l.key}: ${l.value}"`;
      for (const line of current) {
        const cited = line.match(/^- (.+?) is .*\]\(([^)]+)\): "([^"]+)"/);
        if (!cited || cited[2] !== doc.id || (!deleted && doc.text.includes(cited[3]!))) continue;
        const now = deleted ? undefined : mine.find((l) => l.key === cited[1]);
        edits.push(now ? { op: "replace", section: "Facts", line: bullet(now), old: line } : { op: "history", section: "", line: "", old: line });
      }
      if (!deleted) for (const l of mine) if (!current.includes(bullet(l))) edits.push({ op: "add", section: "Facts", line: bullet(l), old: "" });
      for (const line of this.extra) edits.push({ op: "add", section: "Notes", line, old: "" });
      return { slug: p.slug, title: p.title, description: p.description === "(none yet)" ? "" : p.description, summary: this.summary, edits };
    });
    return { pages };
  }

  private merge(prompt: string): Json {
    const [into, from] = pagesOf(prompt);
    const lines = [...new Set([...into!.body.split("\n"), ...from!.body.split("\n")].filter((l) => l.trim()))];
    return { pages: [{ slug: into!.slug, title: `${into!.title} and ${from!.title}`, description: "Merged.", body: lines.join("\n") }] };
  }
}

/** The document in a request: its id, title, text and the lines that name a page. */
function docOf(text: string) {
  const head = text.match(/^Document "([^"]*)", cite it as \[[^\]]*\]\(([^)]+)\)\n\n/);
  const body = head ? text.slice(head[0].length) : "";
  const lines = body.split("\n").flatMap((line) => {
    const m = line.match(LINE);
    return m ? [{ page: m[1]!, key: m[2]!.trim(), value: m[3]! }] : [];
  });
  return { id: head?.[2] ?? "", title: head?.[1] ?? "", text: body, lines };
}

/** The pages shown in a write or merge prompt. */
function pagesOf(prompt: string) {
  return prompt.split(/\n?=== Page /).slice(1).map((block) => {
    const slug = block.match(/^(\S+) ===/)![1]!;
    const title = block.match(/\ntitle: (.*)/)![1]!;
    const description = block.match(/\ndescription: (.*)/)![1]!;
    const body = block.split("\n\n").slice(1).join("\n\n").replace(/\n\nReturn the merged page[\s\S]*$/, "").trim();
    return { slug, title, description, body };
  });
}
