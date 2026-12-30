import { passagesOf } from "./anchor.ts";
import type { Disagreement, DisagreementSide, Finding, FindingPlace, FindingTarget, TextAnchor } from "./types.ts";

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

/** Which documents are out of date, by the findings that are open: all of one, or a part. */
export function outOfDateBy(findings: readonly Finding[]): (docId: string) => "all" | "part" | null {
  const stale = new Map<string, "all" | "part">();
  for (const f of findings) {
    // A change whose day has not come is none yet.
    if (f.kind !== "outdated" || f.from) continue;
    for (const t of f.targets) if (stale.get(t.id) !== "all") stale.set(t.id, t.anchor === null ? "all" : "part");
  }
  return (id) => stale.get(id) ?? null;
}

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

/** A whole document that another one replaced. */
export interface Replaced {
  id: string;
  docId: string;
  title: string;
  /** The one that holds now, with the passage that shows it best. */
  by: { docId: string; title: string; anchor: TextAnchor };
  reason: string;
}

/** It, as a finding: the target is all of the document. */
export const replacedFinding = ({ id, docId, title, by, reason }: Replaced): Finding => ({
  id,
  kind: "outdated",
  action: "change",
  reason,
  targets: [{ in: "document", id: docId, title, anchor: null }],
  evidence: [{ in: "document", id: by.docId, title: by.title, anchor: by.anchor }],
});
