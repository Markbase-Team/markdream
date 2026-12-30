import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { linesForAll, marked, unmarked } from "../src/agent/rules.ts";
import { outOfDateBy } from "../src/findings.ts";
import type { Finding } from "../src/types.ts";

const part = { exact: "Seats: 5.", prefix: "", suffix: "", line: 1 };
const finding = (id: string, more: Partial<Finding> & { all?: boolean } = {}): Finding => {
  const { all, ...rest } = more;
  return { id: `f-${id}`, kind: "outdated", action: "change", reason: "It changed.", targets: [{ in: "document", id, title: id, anchor: all ? null : part }], evidence: [], ...rest };
};

describe("the marks of an index", () => {
  const stale = outOfDateBy([finding("a.md"), finding("b.md", { all: true }), finding("b.md"), finding("c.md", { kind: "conflict" }), finding("d.md", { from: "2027-01-01" })]);

  it("says which documents are out of date, all of them or a part", () => {
    assert.deepEqual(["a.md", "b.md", "c.md", "d.md", "e.md"].map(stale), ["part", "all", null, null, null]);
  });

  it("puts a mark after each document that needs one, once, and takes it off again", () => {
    const line = "- Seats (all plans): [A](a.md), [B](b.md) and [C](c.md), [[seats]]";
    const with_ = "- Seats (all plans): [A](a.md) (partly out of date), [B](b.md) (out of date) and [C](c.md), [[seats]]";
    assert.equal(marked(line, stale), with_);
    assert.equal(marked(with_, stale), with_);
    assert.equal(unmarked(with_), line);
    assert.equal(marked(with_, () => null), line);
  });
});

describe("lines that hold for all", () => {
  it("finds them in what the line says, not in what it quotes, and not under History", () => {
    const line = (says: string, quote = "Seats: 5.") => `- ${says} [D](d.md): "${quote}"`;
    const body = [line("Every plan has dreams."), line("每个账号都有额度。"), line("Pro has dreams.", "all of it"), "- All of a person's own words.", line("The wall is tall."), "## History", line("Everyone had one.")].join("\n");
    assert.deepEqual(linesForAll(body), [line("Every plan has dreams."), line("每个账号都有额度。")]);
  });
});
