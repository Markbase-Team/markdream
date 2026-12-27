import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashOf, idOf, linesOf, splitFrontmatter, titleOf } from "../src/markdown.ts";

describe("markdown", () => {
  it("splits lines without a phantom last line", () => {
    assert.deepEqual(linesOf("a\nb\n"), ["a", "b"]);
    assert.deepEqual(linesOf("a\r\nb"), ["a", "b"]);
    assert.deepEqual(linesOf(""), [""]);
  });

  it("reads front matter: scalars, quoted values, block and inline lists", () => {
    const { frontmatter, body } = splitFrontmatter(`---\ntitle: "Pricing"\ntags:\n  - billing\n  - finance\ncovers: [plans, 'refunds']\nnot a pair\n  - stray\n---\nBody`);
    assert.deepEqual(frontmatter, { title: "Pricing", tags: ["billing", "finance"], covers: ["plans", "refunds"] });
    assert.equal(body, "Body");
  });

  it("leaves text without closed front matter alone", () => {
    assert.deepEqual(splitFrontmatter("# Hi").frontmatter, {});
    assert.equal(splitFrontmatter("---\ntitle: x\nno end").body, "---\ntitle: x\nno end");
    const afterScalar = splitFrontmatter("---\na: 1\n  - x\n...\n").frontmatter;
    assert.deepEqual(afterScalar, { a: "1" });
  });

  it("fingerprints a text whatever its spacing, and makes short stable ids", () => {
    assert.equal(hashOf("a  b\n"), hashOf("a b"));
    assert.notEqual(hashOf("a b"), hashOf("a c"));
    assert.equal(idOf("a", "b"), idOf("a", "b"));
    assert.notEqual(idOf("a", "b"), idOf("ab"));
  });

  it("names a document from its title property, first heading, or file name", () => {
    assert.equal(titleOf("---\ntitle: Declared\n---\n# Heading", "x.md"), "Declared");
    assert.equal(titleOf("Intro\n## Sub\n# Heading #", "x.md"), "Heading");
    assert.equal(titleOf("no heading", "docs/sales/playbook.md"), "playbook");
    assert.equal(titleOf("---\ntitle: []\n---\n", "a.MDX"), "a");
  });
});
