import { passagesOf } from "./anchor.ts";
import type { Disagreement, DisagreementSide, Finding, FindingPlace, FindingTarget } from "./types.ts";

// One list of findings, from whatever found them: the whole-document check,
// lint, and the dream's own tidying.

/** Every passage of a side. Only the first has a new text: it was written for that sentence. */
const targetsOf = (side: DisagreementSide): FindingTarget[] =>
  passagesOf(side).map((anchor, i) => ({
    in: "document",
    id: side.docId,
    title: side.title,
    anchor,
    ...(i === 0 && side.correction !== undefined ? { newText: side.correction } : {}),
    ...(side.unaccepted ? { unaccepted: true } : {}),
  }));

/** Two documents that disagree, as a finding. `today`: a day that has come is not told any more. */
export function findingOf(d: Disagreement, today: string): Finding {
  const evidence = d.sides.filter((s) => s.role === "cause").map((s): FindingPlace => ({ in: "document", id: s.docId, title: s.title, anchor: s.anchor }));
  return {
    id: d.id,
    kind: d.kind,
    action: "change",
    reason: d.how,
    ...(d.from && d.from > today ? { from: d.from } : {}),
    targets: d.sides.filter((s) => s.role !== "cause").flatMap(targetsOf),
    evidence,
  };
}
