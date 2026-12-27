import type { Disagreement } from "../types.ts";

const KIND = { conflict: "Conflict", outdated: "Outdated" } as const;
const LABEL = { side: "says    ", outdated: "outdated", cause: "newer   " } as const;

/** Disagreements as text for a terminal: each side as `document:line` and its exact words. */
export function formatDisagreements(found: readonly Disagreement[], upcoming: readonly Disagreement[] = []): string {
  const later = upcoming.map((d) => `From ${d.from}: ${blockOf(d)}`);
  const ahead = later.length ? `\n\nNot yet in effect:\n\n${later.join("\n\n")}` : "";
  if (!found.length) return `No disagreements found.${ahead}`;
  const outdated = found.filter((d) => d.kind === "outdated").length;
  return `${found.map(blockOf).join("\n\n")}\n\n${found.length} found: ${found.length - outdated} in conflict, ${outdated} outdated.${ahead}`;
}

function blockOf(d: Disagreement): string {
  return [`${KIND[d.kind]}: ${d.how}`, ...d.sides.flatMap((s) => [`  ${LABEL[s.role]} ${s.docId}:${s.anchor.line} (${s.title})`, `           "${s.anchor.exact.replace(/\s+/g, " ")}"`, ...(s.also ?? []).map((a) => `           also line ${a.line}: "${a.exact.replace(/\s+/g, " ")}"`), ...(s.correction ? [`  ${s.role === "outdated" ? "should say" : "or, if the other stands,"}`, `           "${s.correction}"`] : [])])].join("\n");
}
