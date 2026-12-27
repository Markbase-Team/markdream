import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findingOf } from "../src/findings.ts";
import type { Disagreement, TextAnchor } from "../src/types.ts";

const at = (exact: string, line = 1): TextAnchor => ({ exact, prefix: "before ", suffix: " after", line });

describe("a disagreement as a finding", () => {
  it("points at every passage with the old value, and gives the newer one as evidence", () => {
    const d: Disagreement = {
      id: "x",
      kind: "outdated",
      how: "The policy changed.",
      from: "2027-01-01",
      sides: [
        { docId: "new", title: "New", role: "cause", anchor: at("14 days") },
        { docId: "old", title: "Old", role: "outdated", anchor: at("30 days"), also: [at("30 days", 9)], correction: "14 days" },
      ],
    };
    assert.deepEqual(findingOf(d, "2026-12-24"), {
      id: "x",
      kind: "outdated",
      action: "change",
      reason: "The policy changed.",
      from: "2027-01-01",
      targets: [{ in: "document", id: "old", title: "Old", anchor: at("30 days"), newText: "14 days" }, { in: "document", id: "old", title: "Old", anchor: at("30 days", 9) }],
      evidence: [{ in: "document", id: "new", title: "New", anchor: at("14 days") }],
    });
    assert.equal(findingOf(d, "2027-01-01").from, undefined);
  });

  it("has both sides of a conflict as targets, and says which nobody has accepted", () => {
    const d: Disagreement = { id: "y", kind: "conflict", how: "Two prices.", sides: [{ docId: "a", title: "A", role: "side", anchor: at("$5"), correction: "$6", unaccepted: true }, { docId: "b", title: "B", role: "side", anchor: at("$6") }] };
    const found = findingOf(d, "2026-12-24");
    assert.deepEqual(found.targets, [{ in: "document", id: "a", title: "A", anchor: at("$5"), newText: "$6", unaccepted: true }, { in: "document", id: "b", title: "B", anchor: at("$6") }]);
    assert.deepEqual(found.evidence, []);
  });
});
