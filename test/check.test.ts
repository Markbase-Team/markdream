import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Check, CHECK_STATE_FILE, type CheckDocEvent, type CheckOptions } from "../src/check/check.ts";
import { applyReview, catalogOf, compareRequest, oneCorrectionEach, parseCompare, parsePick, pickRequest, RELATED_DOCS, reviewRequest, withAcceptance, type CheckDoc } from "../src/check/prompts.ts";
import { formatDisagreements } from "../src/check/report.ts";
import { MapMemory } from "../src/dream/memory-dir.ts";
import { inPool, StoppedError } from "../src/pool.ts";
import type { Model, ModelRequest, Source } from "../src/ports.ts";
import type { Disagreement, Doc, Json } from "../src/types.ts";

const sourceOf = (docs: readonly Doc[]): Source => ({
  async *list() {
    yield* docs;
  },
});

/**
 * A model that reads `fact: value` lines. It picks every other document in
 * the catalog, and rules a conflict where two documents give a fact two values.
 */
class CheckModel implements Model {
  readonly calls: ModelRequest[] = [];
  /** A call whose prompt or context holds one of these words fails. */
  readonly failing = new Set<string>();

  async complete(request: ModelRequest): Promise<Json> {
    this.calls.push(request);
    await new Promise((resolve) => setImmediate(resolve));
    const all = `${request.context}\n${request.prompt}`;
    for (const word of this.failing) if (request.prompt.includes(word)) throw new Error(`failed on ${word}`);
    if (request.context!.startsWith("=== Catalog")) {
      const self = /as (\S+): never pick it/.exec(request.prompt)![1]!;
      // It also picks itself and a document that does not exist, as a model might.
      return { related: [...all.matchAll(/^- id: (\S+)$/gm)].map((m) => m[1]!).filter((id) => id !== self).concat(self, "made-up.md").map((id) => ({ id, why: "" })) };
    }
    const facts = (text: string) => new Map([...text.matchAll(/^(\w+): (\w+)$/gm)].map((m) => [m[1]!, m[0]]));
    const b = facts(request.prompt);
    const findings = [...facts(request.context!)].filter(([k, line]) => b.has(k) && b.get(k) !== line).map(([k, line]) => ({ verdict: "conflicts", a_quote: line, b_quote: b.get(k)!, reason: `Two values for ${k}.` }));
    return { pairs: [{ pair: 1, findings }] };
  }

  compared(): number {
    return this.calls.filter((c) => c.context!.startsWith("=== A ===")).length;
  }
}

function setup(options: Partial<CheckOptions> = {}) {
  const model = new CheckModel();
  const state = new MapMemory();
  const events: CheckDocEvent[] = [];
  const check = new Check({ model, state, concurrency: 1, now: () => new Date("2026-12-24T09:00:00.000Z"), onDoc: (e) => events.push(e), ...options });
  return { model, state, events, check };
}

const A: Doc = { id: "a.md", title: "Policy", text: "# A\n\nprice: ten\nowner: finance\n", updatedAt: "2026-12-01T00:00:00Z" };
const B: Doc = { id: "b.md", text: "# Playbook\n\nprice: twelve\n" };
const C: Doc = { id: "c.md", text: "# Notes\n\nowner: finance\n" };

describe("the model's cache", () => {
  it("is paid for only where a later request reads it", async () => {
    /** By how a request begins: how many there were, and whether one began before the first was answered. */
    const begun = new Map<string, { calls: number; answered: boolean; early: number; marked: Set<boolean> }>();
    const inner = new CheckModel();
    const model: Model = {
      complete: async (request) => {
        const key = `${request.system}\n${request.context}`;
        const seen = begun.get(key) ?? { calls: 0, answered: false, early: 0, marked: new Set() };
        begun.set(key, seen);
        if (seen.calls++ && !seen.answered) seen.early++;
        seen.marked.add(!!request.repeats);
        const answer = await inner.complete(request);
        seen.answered = true;
        return answer;
      },
    };
    const run = (docs: readonly Doc[]) => new Check({ model, state: new MapMemory(), concurrency: 4 }).run(sourceOf(docs));
    await run([A, B, C]);
    // The outline of every document, and the first one, which is compared with both others.
    const repeated = [...begun.values()].filter((b) => b.calls > 1);
    assert.deepEqual(repeated.map((b) => [b.calls, b.early, [...b.marked]]), [[3, 0, [true]], [2, 0, [true]]]);
    for (const b of begun.values()) if (b.calls === 1) assert.deepEqual([...b.marked], [false]);
    // A first request that fails holds up nobody.
    inner.failing.add("New document: Policy");
    assert.equal((await run([A, B, C])).checked, 2);
  });
});

describe("whole-document check", () => {
  it("compares each pair once and reports both passages", async () => {
    const { check, model, events } = setup();
    const r = await check.run(sourceOf([A, B, C]));
    assert.deepEqual([r.checked, r.unchanged, r.pairs, r.waiting, r.failed], [3, 0, 3, [], []]);
    assert.equal(model.compared(), 3);
    assert.deepEqual(r.disagreements.map((d) => [d.kind, d.how, d.sides.map((s) => [s.docId, s.title, s.role, s.anchor.exact, s.anchor.line])]), [
      ["conflict", "Two values for price.", [["a.md", "Policy", "side", "price: ten", 3], ["b.md", "Playbook", "side", "price: twelve", 3]]],
    ]);
    assert.deepEqual(events.map((e) => [e.docId, e.pairs, e.found, e.error, e.done, e.total]), [["a.md", 2, 1, null, 1, 3], ["b.md", 1, 0, null, 2, 3], ["c.md", 0, 0, null, 3, 3]]);
  });

  it("costs nothing when nothing changed, and still reports what it knows", async () => {
    const { check, model } = setup();
    const first = await check.run(sourceOf([A, B, C]));
    const calls = model.calls.length;
    const r = await check.run(sourceOf([A, B, C]));
    assert.equal(model.calls.length, calls);
    assert.deepEqual([r.checked, r.unchanged, r.pairs], [0, 3, 0]);
    assert.deepEqual(r.disagreements, first.disagreements);
  });

  it("drops a disagreement once either side is fixed, without comparing the unchanged pairs again", async () => {
    const { check, model } = setup();
    await check.run(sourceOf([A, B, C]));
    const before = model.compared();
    const r = await check.run(sourceOf([A, { ...B, text: "# Playbook\n\nprice: ten\n" }, C]));
    assert.deepEqual([r.checked, r.pairs, r.disagreements], [1, 2, []]);
    assert.equal(model.compared(), before + 2);
  });

  it("reads a pair that disagreed again even when the model no longer picks it", async () => {
    const { check, model } = setup();
    await check.run(sourceOf([A, B]));
    model.complete = async (request) => (request.context!.startsWith("=== Catalog") ? { related: [] } : CheckModel.prototype.complete.call(model, request));
    const r = await check.run(sourceOf([{ ...A, text: "price: nine\n" }, B]));
    assert.deepEqual(r.disagreements.map((d) => d.sides.map((s) => s.anchor.exact)), [["price: nine", "price: twelve"]]);
  });

  it("forgets a pair that agreed when a document moved on and was not compared again", async () => {
    const { check, model, state } = setup();
    await check.run(sourceOf([A, C]));
    model.complete = async () => ({ related: [] });
    await check.run(sourceOf([{ ...A, text: "owner: finance\n" }, C]));
    assert.deepEqual(JSON.parse((await state.read(CHECK_STATE_FILE))!).pairs, {});
  });

  it("forgets a deleted document and what it disagreed with", async () => {
    const { check, state } = setup();
    await check.run(sourceOf([A, B, C]));
    const r = await check.run(sourceOf([A, C]));
    assert.deepEqual(r.disagreements, []);
    assert.deepEqual(Object.keys(JSON.parse((await state.read(CHECK_STATE_FILE))!).docs), ["a.md", "c.md"]);
  });

  it("drops what it knows of documents it is told to forget", async () => {
    const { check, state } = setup();
    await check.forget(["b.md"]);
    assert.equal(await state.read(CHECK_STATE_FILE), null);
    await check.run(sourceOf([A, B, C]));
    await check.forget(["b.md"]);
    const kept = JSON.parse((await state.read(CHECK_STATE_FILE))!) as { docs: object; pairs: object };
    assert.deepEqual([Object.keys(kept.docs), Object.keys(kept.pairs).length], [["a.md", "c.md"], 1]);
  });

  it("begins no more documents once it is told to stop, and goes on from there", async () => {
    let done = 0;
    const { check, state } = setup({ stopping: () => done === 1, onDoc: () => void done++ });
    await assert.rejects(check.run(sourceOf([A, B, C])), StoppedError);
    const r = await setup({ state }).check.run(sourceOf([A, B, C]));
    assert.deepEqual([r.checked, r.unchanged, r.disagreements.length], [2, 1, 1]);
  });

  it("keeps no whole document in its state", async () => {
    const { check, state } = setup();
    await check.run(sourceOf([{ ...A, text: `${A.text}\nA private sentence nobody disagrees with, far from the passage that does. ${"More words. ".repeat(20)}The end of it.\n` }, B]));
    assert.doesNotMatch((await state.read(CHECK_STATE_FILE))!, /The end of it/);
  });

  it("reports a failed document, does not report its old disagreements, and tries it again", async () => {
    const { check, model, events } = setup();
    await check.run(sourceOf([A, B]));
    model.failing.add("eleven");
    const changed = { ...B, text: "# Playbook\n\nprice: eleven\n" };
    const r = await check.run(sourceOf([A, changed]));
    assert.deepEqual([r.checked, r.failed, r.disagreements], [0, [{ docId: "b.md", error: "failed on eleven" }], []]);
    assert.equal(events.at(-1)!.error, "failed on eleven");
    model.failing.clear();
    const again = await check.run(sourceOf([A, changed]));
    assert.deepEqual([again.checked, again.disagreements.length], [1, 1]);
  });

  it("stops at the pair limit and picks up the rest on the next run", async () => {
    const { check } = setup({ maxPairs: 1 });
    const r = await check.run(sourceOf([A, B, C]));
    // A document it started is finished, so a run can pass the limit by a few pairs.
    assert.deepEqual([r.pairs, r.checked, r.waiting], [2, 1, ["b.md", "c.md"]]);
    const next = await check.run(sourceOf([A, B, C]));
    assert.deepEqual([next.unchanged, next.pairs, next.waiting], [1, 1, ["c.md"]]);
    assert.deepEqual((await check.run(sourceOf([A, B, C]))).waiting, []);
  });

  it("never compares a pair twice when both documents are checked at the same time", async () => {
    const model = new CheckModel();
    const r = await new Check({ model, state: new MapMemory() }).run(sourceOf([A, B, C]));
    assert.deepEqual([r.pairs, model.compared()], [3, 3]);
  });

  it("asks nothing about a document that is alone, or about no documents", async () => {
    const { check, model } = setup();
    assert.equal((await check.run(sourceOf([]))).checked, 0);
    assert.equal((await check.run(sourceOf([A]))).checked, 1);
    assert.equal(model.calls.length, 0);
  });
});

describe("check prompts", () => {
  const doc = (id: string, text: string): CheckDoc => ({ id, title: id.toUpperCase(), text, updatedAt: "2026-12-01T10:00:00Z" });
  const a = doc("a", "The annual plan is **20%** off.\nSeats: 5.");
  const b = doc("b", "Annual plans are 15% off from January.");

  it("shows the catalog and both documents, with their dates", () => {
    assert.equal(catalogOf([a]), "=== Catalog ===\n- id: a\n  title: A\n  date: 2026-12-01\n  opens: The annual plan is **20%** off. Seats: 5.");
    const pick = pickRequest("CATALOG", a, true);
    assert.deepEqual([pick.task, pick.context], ["judge", "CATALOG"]);
    assert.match(pick.prompt, /in the catalog as a: never pick it/);
    const compare = compareRequest(a, b, "2026-12-24T00:00:00Z", false);
    assert.match(compare.context!, /^=== A ===\nDocument: A \(last changed 2026-12-01\)/);
    assert.match(compare.prompt, /^Today is 2026-12-24\.[\s\S]*Document: B/);
  });

  it("reads picks without repeats, up to the most it compares", () => {
    assert.deepEqual(parsePick("nope"), []);
    assert.deepEqual(parsePick({ related: "x" }), []);
    assert.deepEqual(parsePick({ related: [{ id: "b" }, { id: "b" }, "junk", { id: 4 }] }), ["b"]);
    assert.equal(parsePick({ related: Array.from({ length: 9 }, (_, i) => ({ id: `d${i}` })) }).length, RELATED_DOCS);
  });

  it("keeps a finding only when both quotes are in their documents", () => {
    const finding = (verdict: string, a_quote = "The annual plan is 20% off.", b_quote = "Annual plans are 15% off") => ({ verdict, a_quote, b_quote, reason: "New price." });
    const read = (...findings: Json[]) => parseCompare({ pairs: [{ pair: 1, findings }] }, a, b);
    assert.deepEqual(read(finding("a_outdated")).map((d) => [d.kind, ...d.sides.map((s) => s.role), d.sides[0]!.anchor.exact]), [["outdated", "outdated", "cause", "The annual plan is **20%** off."]]);
    assert.deepEqual(read(finding("b_outdated"))[0]!.sides.map((s) => s.role), ["cause", "outdated"]);
    assert.equal(read(finding("conflicts"), finding("conflicts")).length, 1);
    assert.deepEqual(read(finding("agrees"), finding("conflicts", "Made up."), finding("conflicts", undefined, "Made up."), "junk"), []);
    assert.deepEqual(parseCompare("nope", a, b), []);
    assert.deepEqual(parseCompare({ pairs: 1 }, a, b), []);
    assert.deepEqual(parseCompare({ pairs: ["junk", { pair: 1, findings: "x" }] }, a, b), []);
  });

  it("gives a passage its correction, only when it is safe to put in its place", () => {
    const old = doc("old", "Offer the annual plan with a 20% discount.\n\nSeats: 5. Later: Seats: 5.\n\nThe **trial** is short.");
    const now = doc("now", "From January the annual plan discount is 15%.");
    const read = (a_quote: string, correction: Json, verdict = "a_outdated") => parseCompare({ pairs: [{ findings: [{ verdict, a_quote, b_quote: "discount is 15%", reason: "", a_correction: correction, b_correction: "discount is 20%" }] }] }, old, now)[0]!.sides.map((s) => s.correction);
    const quote = "Offer the annual plan with a 20% discount.";
    assert.deepEqual(read(quote, " Offer the annual plan with a 15% discount. "), ["Offer the annual plan with a 15% discount.", undefined]);
    assert.equal(read(quote, "The annual plan has a discount.")[0], "The annual plan has a discount.");
    // Nothing new, nothing at all, and a number nobody wrote.
    for (const c of [quote, "", " ", 15]) assert.equal(read(quote, c)[0], undefined);
    // Either side of a conflict may be the one to change.
    assert.deepEqual(read(quote, "Offer 15%.", "conflicts"), ["Offer 15%.", "discount is 20%"]);
    assert.equal(read(quote, "Offer the annual plan with a 12% discount.")[0], undefined);
    // There twice, or not word for word.
    assert.equal(read("Seats: 5.", "Seats.")[0], undefined);
    assert.equal(read("The trial is short.", "The trial is over.")[0], undefined);
    const other = parseCompare({ pairs: [{ findings: [{ verdict: "b_outdated", a_quote: "discount is 15%", b_quote: quote, reason: "", a_correction: "discount is 20%", b_correction: "Offer the annual plan with a 15% discount." }] }] }, now, old);
    assert.deepEqual(other[0]!.sides.map((s) => s.correction), [undefined, "Offer the annual plan with a 15% discount."]);
  });

  it("names a disagreement the same whichever document is read first", () => {
    const one = parseCompare({ pairs: [{ findings: [{ verdict: "conflicts", a_quote: "Seats: 5.", b_quote: "15% off", reason: "" }] }] }, a, b);
    const two = parseCompare({ pairs: [{ findings: [{ verdict: "conflicts", a_quote: "15% off", b_quote: "Seats: 5.", reason: "" }] }] }, b, a);
    assert.equal(one[0]!.id, two[0]!.id);
  });

  it("lists the other places a document says the same, once each, and only those in it", () => {
    const old: CheckDoc = { id: "a", title: "A", text: "The trial is 30 days.\n\n| Trial | **30 days** |\n\nCancel within 30 days of the trial.\nSeats: 5.", updatedAt: "2026-12-01" };
    const now: CheckDoc = { id: "b", title: "B", text: "The trial is 14 days.\nTrial: 14 days.", updatedAt: "2026-12-20" };
    const read = (verdict: string, a_also?: Json, b_also: Json = ["Trial: 14 days."]) =>
      parseCompare({ pairs: [{ findings: [{ verdict, a_quote: "The trial is 30 days.", b_quote: "The trial is 14 days.", reason: "Changed.", ...(a_also === undefined ? {} : { a_also }), b_also }] }] }, old, now)[0]!;
    const found = read("a_outdated", ["Trial | 30 days", "| Trial | **30 days** |", "The trial is 30 days", "The trial is 60 days.", 7, "Cancel within 30 days of the trial."]);
    assert.deepEqual(found.sides.map((s) => s.also?.map((p) => [p.exact, p.line])), [[["Trial | **30 days", 3], ["Cancel within 30 days of the trial.", 5]], undefined]);
    assert.equal(read("a_outdated").id, found.id, "the same finding, whatever else it lists");
    assert.deepEqual(read("a_outdated", "none").sides[0]!.also, undefined);
    assert.equal(read("conflicts").sides[1]!.also?.length, 1);
    assert.match(formatDisagreements([found]), /also line 5: "Cancel within 30 days of the trial\."/);
    // One of them is up to a person, so no other finding corrects it.
    const seats = parseCompare({ pairs: [{ findings: [{ verdict: "a_outdated", a_quote: "Cancel within 30 days of the trial.", b_quote: "Trial: 14 days.", reason: "", a_correction: "Cancel within 14 days of the trial." }] }] }, old, now);
    assert.ok(seats[0]!.sides[0]!.correction);
    assert.equal(oneCorrectionEach([read("conflicts", ["Cancel within 30 days of the trial."]), ...seats])[1]!.sides[0]!.correction, undefined);
  });

  it("prints each side as document:line with its words", () => {
    assert.equal(formatDisagreements([]), "No disagreements found.");
    const found = parseCompare({ pairs: [{ findings: [{ verdict: "a_outdated", a_quote: "Seats: 5.", b_quote: "15% off", reason: "Changed.", a_correction: "Seats: 15." }, { verdict: "conflicts", a_quote: "20%", b_quote: "15%", reason: "Which?", b_correction: "20%" }] }] }, a, b);
    assert.equal(
      formatDisagreements(found),
      ['Outdated: Changed.', '  outdated a:2 (A)', '           "Seats: 5."', "  should say", '           "Seats: 15."', '  newer    b:1 (B)', '           "15% off"', "", "Conflict: Which?", '  says     a:1 (A)', '           "20%"', '  says     b:1 (B)', '           "15%"', "  or, if the other stands,", '           "20%"', "", "2 found: 1 in conflict, 1 outdated."].join("\n"),
    );
  });
});

describe("a change nobody has accepted", () => {
  const doc = (id: string, title: string, text: string, acceptedText?: string): CheckDoc => ({ id, title, text, updatedAt: "2026-12-01", ...(acceptedText === undefined ? {} : { acceptedText }) });
  const a = doc("a", "A", "The discount is 20%.");
  const read = (b: CheckDoc, older: CheckDoc = a) => {
    const [found] = parseCompare({ pairs: [{ findings: [{ verdict: "a_outdated", a_quote: "The discount is 20%.", b_quote: "The discount is 15%.", reason: "Changed.", a_correction: "The discount is 15%." }] }] }, older, b);
    return withAcceptance(found!, new Map([older, b].map((d) => [d.id, d])), "2026-12-24");
  };

  it("does not make another document outdated: a person has to choose", () => {
    const d = read(doc("b", "B", "The discount is 15%.", "The discount is 20%."));
    assert.deepEqual([d.kind, d.how, d.sides.map((s) => [s.role, s.unaccepted, s.correction])], ["conflict", "Changed. What B says is not accepted yet.", [["side", undefined, "The discount is 15%."], ["side", true, undefined]]]);
  });

  it("waits for its day like any other", () => {
    const b = doc("b", "B", "The discount is 15%.", "");
    const d = { ...read({ ...b, acceptedText: b.text }), from: "2027-01-01" };
    const kinds = ["2026-12-31", "2027-01-01"].map((today) => withAcceptance(d, new Map([a, b].map((x) => [x.id, x])), today).kind);
    assert.deepEqual(kinds, ["outdated", "conflict"]);
  });

  it("can itself be out of date, and an accepted one says nothing", () => {
    const b = doc("b", "B", "The discount is 15%.");
    const d = read(b, { ...a, acceptedText: "" });
    assert.deepEqual([d.kind, d.how, d.sides.map((s) => s.role)], ["outdated", "Changed. What A says is not accepted yet.", ["outdated", "cause"]]);
    assert.equal(read(b).how, "Changed.");
  });

  it("is worked out on every run, without comparing again", async () => {
    const { check, model } = setup();
    const waiting = await check.run(sourceOf([A, { ...B, acceptedText: "# Playbook" }]));
    assert.match(waiting.disagreements[0]!.how, /What Playbook says is not accepted yet/);
    const calls = model.calls.length;
    assert.equal((await check.run(sourceOf([A, B]))).disagreements[0]!.how, "Two values for price.");
    assert.equal(model.calls.length, calls);
  });
});

describe("pool", () => {
  it("does every item, at most so many at a time", async () => {
    let running = 0;
    let most = 0;
    const seen: number[] = [];
    await inPool([1, 2, 3, 4, 5], 2, async (n) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      seen.push(n);
    });
    assert.deepEqual([most, seen.length], [2, 5]);
  });
});

describe("a change with a day", () => {
  const old: Doc = { id: "old.md", title: "Playbook", text: "Offer a 20% discount." };
  const now: Doc = { id: "new.md", title: "Policy", text: "From January 1, 2027 the discount is 15%." };
  const answer = (from: Json, verdict = "a_outdated"): Json => ({ pairs: [{ pair: 1, findings: [{ verdict, a_quote: "Offer a 20% discount.", b_quote: "the discount is 15%", reason: "It changes.", a_correction: "Offer a 15% discount.", b_correction: "", from }] }] });

  it("is upcoming until its day, then reported without comparing again", async () => {
    let compared = 0;
    const model: Model = {
      complete: async (request): Promise<Json> => {
        if (request.context!.startsWith("=== Catalog")) return { related: [{ id: "new.md", why: "" }] };
        if (request.prompt.includes("=== Changes ===")) return { changes: [{ change: 1, reason: "", fits: true }] };
        compared++;
        return answer("2027-01-01");
      },
    };
    const state = new MapMemory();
    const at = (day: string) => new Check({ model, state, now: () => new Date(`${day}T09:00:00Z`) }).run(sourceOf([old, now]));
    const before = await at("2026-12-31");
    assert.deepEqual([before.disagreements.length, before.upcoming.map((d) => d.from)], [0, ["2027-01-01"]]);
    assert.match(formatDisagreements([], before.upcoming), /^No disagreements found\.\n\nNot yet in effect:\n\nFrom 2027-01-01: Outdated: It changes\.[^]*Offer a 15% discount\./);
    const after = await at("2027-01-01");
    assert.deepEqual([after.disagreements.map((d) => d.sides[0]!.correction), after.upcoming], [["Offer a 15% discount."], []]);
    assert.equal(compared, 1);
  });

  it("takes only a real day, and none for a conflict", () => {
    const doc = (d: Doc): CheckDoc => ({ id: d.id, title: d.title!, text: d.text, updatedAt: "2026-12-01" });
    const read = (from: Json, verdict?: string) => parseCompare(answer(from, verdict), doc(old), doc(now))[0]!.from;
    assert.equal(read("2027-01-01"), "2027-01-01");
    for (const from of ["", "January 1, 2027", "2027-02-30", "2027-13-01", 5]) assert.equal(read(from), undefined);
    assert.equal(read("2027-01-01", "conflicts"), undefined);
  });
});

describe("corrections", () => {
  const doc = (id: string, text: string): CheckDoc => ({ id, title: id, text, updatedAt: "2026-12-01" });
  const a = doc("a", "Offer 20% off. Pay in 30 days.");
  const b = doc("b", "The discount is 15%. Pay in 14 days.");
  const c = doc("c", "Discounts are 10% now.");
  const finding = (verdict: string, a_quote: string, b_quote: string, a_correction = "", b_correction = "") => ({ verdict, a_quote, b_quote, reason: "", a_correction, b_correction, from: "" });
  const read = (one: CheckDoc, two: CheckDoc, ...findings: Json[]) => parseCompare({ pairs: [{ findings }] }, one, two);
  const texts = (found: readonly Disagreement[]) => found.map((d) => d.sides.map((s) => s.correction));

  it("are read in their documents, and only those that fit are kept", () => {
    const found = read(a, b, finding("a_outdated", "Offer 20% off.", "The discount is 15%.", "Offer 15% off."), finding("conflicts", "Pay in 30 days.", "Pay in 14 days.", "Pay in 14 days.", "Pay in 30 days."));
    const prompt = reviewRequest(a, b, found)!.prompt;
    assert.match(prompt, /Change 1, in A\nold: Offer 20% off\.\nnew: Offer 15% off\.\n\nChange 2, in A\n[^]*Change 3, in B\nold: Pay in 14 days\.\nnew: Pay in 30 days\.$/);
    const change = (n: Json, fits: Json) => ({ change: n, reason: "", fits });
    assert.deepEqual(texts(applyReview({ changes: [change(1, true), change(2, false), change(3, true)] }, found)), [["Offer 15% off.", undefined], [undefined, "Pay in 30 days."]]);
    assert.deepEqual(texts(applyReview({ changes: [change(1, true), change(1, false), change("2", true), change("3", false), "x"] }, found)), [[undefined, undefined], [undefined, undefined]]);
    for (const raw of [null, {}, { changes: "all" }] as Json[]) assert.deepEqual(texts(applyReview(raw, found)), [[undefined, undefined], [undefined, undefined]]);
    assert.equal(reviewRequest(a, b, []), null);
  });

  it("are one at most for a passage, and none while it is in a conflict", () => {
    const first = read(a, b, finding("a_outdated", "Offer 20% off.", "The discount is 15%.", "Offer 15% off."));
    const second = read(a, c, finding("a_outdated", "20% off", "Discounts are 10% now.", "10% off"));
    const elsewhere = read(a, b, finding("a_outdated", "Pay in 30 days.", "Pay in 14 days.", "Pay in 14 days."));
    assert.deepEqual(texts(oneCorrectionEach([...first, ...second, ...elsewhere])), [["Offer 15% off.", undefined], [undefined, undefined], ["Pay in 14 days.", undefined]]);
    const conflict = read(a, c, finding("conflicts", "20% off", "Discounts are 10% now.", "10% off"));
    assert.deepEqual(texts(oneCorrectionEach([...first, ...conflict])), [[undefined, undefined], ["10% off", undefined]]);
  });
});
