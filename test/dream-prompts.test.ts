import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderIndex } from "../src/dream/index-file.ts";
import { linksIn } from "../src/dream/lint.ts";
import { applyEdits, checkBody, citationsOf, headingsOf, lineKeys, linkOf, pageFile, parsePage, repoint, stubTarget, type Page } from "../src/dream/page.ts";
import { changeOf, mergeRequest, organizeRequest, outlineOf, parseEdits, parseOrganize, parsePages, parseRoute, routeRequest, slugOf, writeRequest } from "../src/dream/prompts.ts";

const page = (over: Partial<Page> = {}): Page => ({ slug: "s", title: "T", domain: "D", description: "", sources: [], updated: "2026-12-17", body: "", pinned: false, kind: "notes", ...over });

describe("dream pages", () => {
  it("reads a page back as it was written", () => {
    const p = page({ title: 'A "quoted" title', description: "[looks like a list]", domain: "", sources: ["a.md", "b.md"], body: "## Facts\n\n- one" });
    assert.deepEqual(parsePage("s", pageFile(p)), { ...p, title: "A 'quoted' title", domain: "Other" });
    const pinned = page({ pinned: true, kind: "guide", body: "- step" });
    assert.deepEqual(parsePage("s", pageFile(pinned)), pinned);
    assert.match(pageFile(pinned), /\n# T\n\n> Built from the team's documents\. Each line links its source\. To change a line, fix the document\.\n\n- step\n$/);
  });

  it("reads a page written by hand: title from its heading, or its slug", () => {
    assert.deepEqual(parsePage("notes", "\n# Notes\n\nText.\n"), page({ slug: "notes", title: "Notes", domain: "", updated: "", body: "Text." }));
    assert.equal(parsePage("bare", "Just text.").title, "bare");
  });

  it("tells a stub from a page", () => {
    assert.equal(stubTarget("MOVED TO [[gpu-fleet]]\n"), "gpu-fleet");
    assert.equal(stubTarget("MOVED TO [[a]] and more"), null);
  });

  it("finds citations, with or without a colon", () => {
    assert.deepEqual(citationsOf('- x. [A](a.md): "one" and [B](b.md) "two" and [C](c.md) no quote'), [
      { docId: "a.md", quote: "one" },
      { docId: "b.md", quote: "two" },
    ]);
  });

  it("reads the id a link names, escaped or not", () => {
    const id = (link: string) => citationsOf(`- x. [[Draft] A](${link}): "one"`).map((c) => c.docId);
    assert.deepEqual([id("my%20notes%20%281%29.md"), id("my notes (1).md"), id("<my notes.md>"), id("100% sure.md")], [["my notes (1).md"], ["my notes (1).md"], ["my notes.md"], ["100% sure.md"]]);
    assert.deepEqual(id(linkOf('a (b) "50%".md')), ['a (b) "50%".md']);
  });

  it("leaves out a new heading with nothing under it, and keeps one that was there", () => {
    const body = '## Old\n\n## Empty\n\n## Parent\n### Child\n- a. [A](a.md): "one"\n### Bare\n\n## Last';
    assert.equal(checkBody(body, lineKeys("## Old"), () => ["one"]).body, '## Old\n\n## Parent\n### Child\n- a. [A](a.md): "one"');
  });

  it("keeps old lines as they are, and new lines only when every passage they cite is in its document", () => {
    const texts = (id: string) => (id === "a.md" ? ["now says one", "used to say zero"] : null);
    const body = [
      "## Facts",
      "",
      "",
      "",
      "kept   prose from before",
      '- new. [A](a.md): "one"',
      '- old value. [A](a.md): "zero"',
      '- half. [A](a.md): "one" [A](a.md): "never"',
      '- elsewhere. [B](b.md): "one"',
      "- no citation",
    ].join("\n");
    const checked = checkBody(body, lineKeys("kept prose from before\n- unrelated"), texts);
    assert.equal(checked.body, '## Facts\n\nkept   prose from before\n- new. [A](a.md): "one"\n- old value. [A](a.md): "zero"');
    assert.deepEqual(checked.dropped, ['- half. [A](a.md): "one" [A](a.md): "never"', '- elsewhere. [B](b.md): "one"', "- no citation"]);
    assert.deepEqual(checked.sources, ["a.md"]);
  });

  it("counts a document a kept old line cites as a source, unless it is gone", () => {
    const old = '- x. [A](a.md): "q"\n- y. [Gone](gone.md): "q"';
    assert.deepEqual(checkBody(old, lineKeys(old), (id) => (id === "a.md" ? ["q"] : null)).sources, ["a.md"]);
  });

  it("does not count a link inside a quoted passage as the page's", () => {
    assert.deepEqual(linksIn('- see [[k3s]]. [A](a.md): "see [[Roadmap]]"'), ["k3s"]);
  });

  it("points links at the page they moved to", () => {
    assert.equal(repoint("[[a]] [[a|label]] [[ab]]", "a", "b"), "[[b]] [[b|label]] [[ab]]");
    assert.deepEqual(headingsOf("# Title\n## One\n### Two\n#### Three\ntext"), ["One", "Two"]);
  });
});

describe("dream prompts", () => {
  it("makes slugs an agent can search for", () => {
    assert.equal(slugOf("  GPU Fleet: H100 / H200 "), "gpu-fleet-h100-h200");
    assert.equal(slugOf("_index"), "index");
    assert.equal(slugOf("Café"), "cafe");
    assert.equal(slugOf("训练"), "");
    assert.equal(slugOf(`${"a".repeat(59)} b`), "a".repeat(59));
  });

  it("outlines pages, with their sections for the organizer", () => {
    assert.equal(outlineOf([]), "(no pages yet)");
    const p = page({ domain: "", sources: ["a"], body: "## Facts\n- x" });
    assert.equal(outlineOf([p]), "- s | T | ? | no description yet | 1 sources");
    assert.match(organizeRequest([p, page({ slug: "e" })]).prompt, /1 sources\n  sections: Facts\n- e \| T \| D \| no description yet \| 0 sources$/);
  });

  it("shows the model the document with the id to cite it by", () => {
    const doc = { id: "a.md", title: "A", text: "body" };
    assert.equal(routeRequest("(no pages yet)", doc).prompt, 'Document "A", cite it as [A](a.md)\n\nbody');
    const write = writeRequest(doc, "It is new: read in full for the first time.", [page(), page({ slug: "n", description: "d", body: "x" })], "2026-12-17", false);
    assert.match(write.prompt, /=== Page s ===\ntitle: T\ndescription: \(none yet\)\n\n\(empty: a new page\)\n\n=== Page n ===\ntitle: T\ndescription: d\n\nx$/);
    assert.match(mergeRequest(page({ slug: "a" }), page({ slug: "b" })).prompt, /Return the merged page under the slug a\.$/);
  });

  it("says what changed in a document, cutting a long list", () => {
    assert.equal(changeOf(null, "x"), "It is new: read in full for the first time.");
    assert.match(changeOf("x", null), /^It was deleted\./);
    assert.equal(changeOf("a\nb\n\n", "b\nc", 1), "Lines it no longer has:\n  a\nLines it gained:\n  c");
    assert.equal(changeOf("a\nb", "c\nd", 1), "Lines it no longer has:\n  a\n  (1 more)\nLines it gained:\n  c\n  (1 more)");
  });

  it("reads a route, dropping what is malformed", () => {
    assert.deepEqual(parseRoute("x"), { existing: [], created: [] });
    assert.deepEqual(parseRoute({ existing: ["A b", "a-b", 3, ""], new_pages: [{ slug: "N" }, { slug: "" }, "x"] }), {
      existing: ["a-b"],
      created: [{ slug: "n", title: "n", domain: "", description: "" }],
    });
    assert.deepEqual(parseRoute({ existing: "x", new_pages: "x" }), { existing: [], created: [] });
  });

  it("reads written pages, keeping only slugs that were asked for, once", () => {
    assert.deepEqual(parsePages("x", ["a"]), []);
    assert.deepEqual(parsePages({ pages: "x" }, ["a"]), []);
    assert.deepEqual(parsePages({ pages: ["x", { slug: "a", title: " T ", description: "d", body: 4 }, { slug: "a", body: "again" }, { slug: "b", body: "no" }] }, ["a"]), [
      { slug: "a", title: "T", description: "d", body: "" },
    ]);
  });

  it("reads an organizer plan, dropping what is malformed", () => {
    assert.deepEqual(parseOrganize(null), { merges: [], splits: [], archives: [], renames: [], pages: [] });
    assert.deepEqual(
      parseOrganize({ merges: [{ from: "a", into: "a" }, { from: "", into: "b" }, "x", { from: "c", into: "d" }], renames: [{ slug: "a", new_slug: "" }, { slug: "e", new_slug: "F", title: "F" }], pages: [{ slug: "" }, { slug: "g", domain: "D", description: "x" }] }),
      { merges: [{ from: "c", into: "d", reason: "" }], splits: [], archives: [], renames: [{ slug: "e", newSlug: "f", title: "F" }], pages: [{ slug: "g", domain: "D", description: "x" }] },
    );
    assert.deepEqual(parseOrganize({ merges: "x" }), { merges: [], splits: [], archives: [], renames: [], pages: [] });
  });
});

describe("dream index", () => {
  const stats = { builtAt: "2026-12-17T00:00:00Z", documents: 1 };

  it("names a domain with no letters it can slug by a hash, and shortens long text", () => {
    const files = renderIndex([page({ domain: "训练", title: "x".repeat(70) })], stats, 10);
    assert.match([...files.keys()][0]!, /^_index\/domain-[0-9a-f]{8}\.md$/);
    assert.match([...files.values()][0]!, /x{57}\.\.\.: No description yet\. \(0 sources\)/);
    assert.match(renderIndex([page({ title: `${"word ".repeat(11)}, and more words` })], stats, 6000).get("_index.md")!, /\]\] (word ){10}word\.\.\.: /);
    assert.match(files.get("_index.md")!, /do not pick a side: ask a person/);
  });
});

describe("a split index", () => {
  it("names as many pages of each domain as its budget holds", () => {
    const pages = Array.from({ length: 30 }, (_, i) => page({ slug: `p-${String(i).padStart(2, "0")}`, title: `Topic ${i}`, description: "d".repeat(150) }));
    const index = (budget: number) => renderIndex(pages, { builtAt: "2026-12-17T00:00:00Z", documents: 1 }, budget).get("_index.md")!;
    assert.match(index(3000), /D: 30 pages\. Topic 0, .*, Topic 29\n/);
    const some = index(1000);
    assert.ok(some.length <= 1000);
    assert.match(some, /D: 30 pages\. Topic 0, Topic 1, Topic 2, Topic 3, Topic 4,.*, \.\.\.\n/);
  });
});

describe("dream edits", () => {
  const edit = (op: "add" | "replace" | "history", line = "", old = "", section = "Facts") => ({ op, section, line, old });

  it("adds lines under their section, making it before History when the page lacks it", () => {
    const body = "## Facts\n- a\n\n\n### Detail\n- d\n\n## History\n- Until 2026-01-01: old";
    const r = applyEdits(body, [edit("add", "- b"), edit("add", "- c", "", "## Lessons"), edit("add", "- a"), edit("add", "  \n "), edit("add", "- e\n  more", "", "detail"), edit("add", "- n", "", " ")], "2026-12-18");
    assert.equal(r.body, "## Facts\n- a\n- b\n\n\n### Detail\n- d\n- e more\n\n## Lessons\n- c\n\n## Notes\n- n\n\n## History\n- Until 2026-01-01: old");
    assert.deepEqual([r.moved, r.missed], [[], 0]);
    assert.equal(applyEdits("- x\n## History\n- old", [edit("add", "- y", "", "New")], "2026-12-18").body, "- x\n\n## New\n- y\n\n## History\n- old");
  });

  it("replaces a line and moves the old one to History, made if the page lacks it", () => {
    const r = applyEdits("## Facts\n-  a   is 1\n- b", [edit("replace", "- a is 2", "- a is 1"), edit("history", "", "- b")], "2026-12-18");
    assert.equal(r.body, "## Facts\n- a is 2\n\n## History\n- Until 2026-12-18: a   is 1\n- Until 2026-12-18: b");
    assert.deepEqual(r.moved, ["- Until 2026-12-18: a is 1", "- Until 2026-12-18: b"]);
  });

  it("still adds a replace's new line when its old line is not on the page, and counts what it could not find", () => {
    const r = applyEdits("", [edit("replace", "- new", "- gone"), edit("history", "", "- gone too"), edit("history", "", "")], "2026-12-18");
    assert.equal(r.body, "## Facts\n- new");
    assert.equal(r.missed, 3);
  });

  it("puts a summary above the first heading, replacing the cited one and keeping a person's uncited lines", () => {
    const body = 'Old summary. [A](a): "q"\nA person\'s note.\n\n## Facts\n- f';
    assert.equal(applyEdits(body, [], "2026-12-18", ' New one. [A](a): "q"\n\n Second. [A](a): "r" ').body, 'New one. [A](a): "q"\nSecond. [A](a): "r"\n\nA person\'s note.\n\n## Facts\n- f');
    assert.equal(applyEdits('Old. [A](a): "q"', [], "2026-12-18", 'New. [A](a): "q"').body, 'New. [A](a): "q"');
    assert.equal(applyEdits("## Facts\n- f", [], "2026-12-18", "  \n").body, "## Facts\n- f");
  });

  it("moves a line to History without a replacement when the new line is empty or already there, and leaves a line replaced by itself", () => {
    const r = applyEdits("- x\n- y\n- z", [edit("replace", "- y", "- x"), edit("replace", "- y", "- y"), edit("replace", "", "- z")], "2026-12-18");
    assert.equal(r.body, "- y\n\n## History\n- Until 2026-12-18: x\n- Until 2026-12-18: z");
  });

  it("reads edits, keeping only slugs that were asked for, once, and edits it understands", () => {
    assert.deepEqual(parseEdits("x", ["a"]), []);
    assert.deepEqual(parseEdits({ pages: "x" }, ["a"]), []);
    assert.deepEqual(
      parseEdits({ pages: ["x", { slug: "a", title: "T", description: "d", edits: ["x", { op: "drop" }, { op: "add", section: "S", line: 3, old: 4 }, { op: "history", old: "- o" }] }, { slug: "a" }, { slug: "b" }, { slug: "c", summary: "S.", edits: "x" }] }, ["a", "c"]),
      [
        { slug: "a", title: "T", description: "d", summary: "", edits: [{ op: "add", section: "S", line: "", old: "" }, { op: "history", section: "", line: "", old: "- o" }] },
        { slug: "c", title: "", description: "", summary: "S.", edits: [] },
      ],
    );
  });
});
