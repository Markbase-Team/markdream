import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { anchorOf, isUnaccepted, looseAnchorOf } from "../src/anchor.ts";

describe("anchors", () => {
  const text = "Plans\nThe discount is 20%.\nOther\nThe discount is 20%.\n";

  it("makes no anchor for words the text does not contain", () => {
    assert.equal(anchorOf(text, "The discount is 25%."), null);
    assert.equal(anchorOf(text, "   "), null);
    assert.equal(looseAnchorOf(text, "The discount is 25%."), null);
    assert.equal(looseAnchorOf(text, "**"), null);
  });

  it("anchors the first occurrence, across line breaks and spacing", () => {
    assert.deepEqual(anchorOf(text, "The discount is 20%."), { exact: "The discount is 20%.", prefix: "Plans\n", suffix: "\nOther\nThe discount is 20%.\n", line: 2 });
    const wrapped = anchorOf("A long\nsentence  here (x).", "long sentence here (x).");
    assert.equal(wrapped?.exact, "long\nsentence  here (x).");
    assert.equal(wrapped?.prefix, "A ");
  });

  it("knows a quote that is only in a change nobody has accepted", () => {
    const doc = { text: "Plans\nThe discount is 15%.", acceptedText: "Plans\nThe discount is 20%." };
    assert.deepEqual(["The discount is 15%.", "Plans", "The discount is 20%."].map((q) => isUnaccepted(doc, q)), [true, false, false]);
    assert.equal(isUnaccepted({ text: doc.text }, "The discount is 15%."), false);
  });

  it("finds a quote copied without its markdown, and keeps the document's own words", () => {
    const table = "# Limits\n\n| Plan | **Free** requests |\n|---|---|\n| Pro | `5,000` a month |\n";
    assert.deepEqual([looseAnchorOf(table, "pro 5,000 a month")?.exact, looseAnchorOf(table, "pro 5,000 a month")?.line], ["Pro | `5,000` a month", 5]);
    assert.equal(anchorOf(table, "Pro 5,000 a month"), null);
    assert.equal(looseAnchorOf(table, "| Pro | `5,000` a month |")?.exact, "| Pro | `5,000` a month |");
  });
});
