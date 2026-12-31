import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { VaultAgent, type AgentResult } from "../src/agent/agent.ts";
import { asBullets, fileOf, filledIn, headOf, sectionProblem, SECTION_LINES, templateOf } from "../src/agent/template.ts";
import { MapMemory } from "../src/dream/memory-dir.ts";
import { ModelAnswerError } from "../src/models/anthropic.ts";
import { costOf } from "../src/models/prices.ts";
import { StoppedError } from "../src/pool.ts";
import { VaultSource, type TemplateEntry } from "../src/sources/vault.ts";
import { Keeper, KEY } from "../src/testing/keeper.ts";
import { ScriptedAgent, type Turn } from "../src/testing/scripted-agent.ts";

const LAID_OUT = `---
type: page
readers: team
---

# Pricing
> What each plan costs.

## Plans
> The price of each.

## Questions

### From customers
Only real ones.

### From the team
`;

describe("a template", () => {
  it("is its headings, and what each asks for", () => {
    const t = templateOf(LAID_OUT);
    assert.deepEqual([t.head, t.about, t.forTeam], ["---\ntype: page\n---", "What each plan costs.", true]);
    assert.deepEqual(t.sections, [
      { heading: "# Pricing", asks: "", open: false },
      { heading: "## Plans", asks: "The price of each.", open: true },
      { heading: "## Questions", asks: "", open: false },
      { heading: "### From customers", asks: "Only real ones.", open: true },
      { heading: "### From the team", asks: "", open: true },
    ]);
  });

  it("may have no headings, or only a title, or several titles", () => {
    assert.deepEqual(templateOf("What we sell."), { head: "", about: "", forTeam: false, most: 12, sections: [{ heading: "", asks: "What we sell.", open: true }] });
    assert.deepEqual(templateOf("---\nreaders: outside\n---\nFor all.\n\n# About\nWhat we sell.").sections, [{ heading: "# About", asks: "For all.\nWhat we sell.", open: true }]);
    assert.equal(templateOf("---\nreaders: outside\n---\n# About").head, "");
    assert.deepEqual(templateOf("Above.\n\n# A\n# B").sections.map((s) => s.heading), ["# A", "# B"]);
  });

  it("reads no heading inside code", () => {
    assert.deepEqual(templateOf("## Steps\n````sh\n```\n# not one\n````\n## Next").sections.map((s) => s.heading), ["## Steps", "## Next"]);
  });

  it("has front matter only when it ends", () => {
    assert.deepEqual([headOf("---\na: b"), headOf("---\na: b\n...\nText"), headOf("Text")], ["", "---\na: b\n...", ""]);
  });

  it("leaves out a section with nothing to say, and a heading with nothing under it", () => {
    const t = templateOf("# All\n\n## Plans\nPrices.\n\n## Questions\n\n### Ours\n\n### Theirs\n\n## Trial");
    const [none, theirs] = [["", "", "", "", "", ""], ["", "", "", "", "- One.", ""]];
    assert.equal(fileOf(t, none, ""), "");
    assert.equal(fileOf(t, none, "Mine."), "Mine.");
    assert.equal(fileOf(t, theirs, ""), "# All\n\n## Questions\n\n### Theirs\n\n- One.");
    assert.deepEqual(filledIn(t, fileOf(t, theirs, "")), { sections: theirs, others: "" });
  });

  it("keeps what a person wrote where the template has no section", () => {
    const t = templateOf("## Plans\nPrices.");
    const cited = '- Old. [D](d1): "Old."';
    const at = filledIn(t, `By me, on top.\n${cited}\n\n## Gone\n\n${cited}\n\n## Mine\n\nMy words.\n${cited}\n\n## Plans\n\n${cited}`);
    assert.deepEqual(at, { sections: [cited], others: `By me, on top.\n\n## Mine\n\nMy words.\n${cited}` });
    assert.equal(fileOf(t, at.sections, at.others), `## Plans\n\n${cited}\n\nBy me, on top.\n\n## Mine\n\nMy words.\n${cited}`);
  });

  it("has sections of a few lines, with no headings of their own", () => {
    assert.equal(sectionProblem("- One.", SECTION_LINES), null);
    assert.match(sectionProblem("### More\n- One.", SECTION_LINES)!, /write none: ### More/);
    assert.match(sectionProblem('- X. [D](d1): "X."\n'.repeat(SECTION_LINES + 1), SECTION_LINES)!, /at most 12 lines/);
  });

  it("says how long its sections may be", () => {
    const most = (lines: string) => templateOf(`---\nlines: ${lines}\n---\n## A`).most;
    assert.deepEqual([most("60"), most("5000"), most("0"), most("many"), templateOf("## A").most], [60, 100, 12, 12, 12]);
    assert.equal(templateOf("---\nlines: 60\n---\n## A").head, "");
  });
});

describe("the lines of a section", () => {
  it("are one bullet each, without a note of the model's own, and a person's stay as they are", () => {
    const cite = '[D1](d1): "x"';
    assert.equal(asBullets(`> Note: not accepted yet, ${cite}\nA. ${cite}\n- - B. ${cite}\n* C. ${cite}\n  - D. ${cite}\n1. E. ${cite}\n\nMine.\n> My note`), `- A. ${cite}\n- B. ${cite}\n- C. ${cite}\n  - D. ${cite}\n1. E. ${cite}\n\nMine.\n> My note`);
  });
});

describe("filling in a file", () => {
  let keeper: Keeper;
  let url: string;
  let agent: ScriptedAgent;
  let files: MapMemory;
  beforeEach(async () => {
    [keeper, agent, files] = [new Keeper(), new ScriptedAgent(), new MapMemory()];
    url = await keeper.open();
    doc("d1", "Team costs 20 dollars.\n\nPro costs 40 dollars.");
  });
  afterEach(() => keeper.close());

  const doc = (id: string, text: string, acceptedText?: string) => {
    keeper.documents.set(id, { title: id.toUpperCase(), text, ...(acceptedText !== undefined && { acceptedText }) });
    if (!keeper.changed.some((c) => c.id === id)) keeper.changed.push({ id });
  };
  const template = (id: string, over: Partial<TemplateEntry> = {}): TemplateEntry => ({ id, title: "Pricing", text: "## Plans\nThe price of each.\n\n## Trial\nHow long.", path: "Wiki/Pricing.md", page: `page-${id}`, filled: null, ...over });
  const run = async (limit = 5, stopping?: () => boolean): Promise<AgentResult> => {
    let cost = 0;
    agent.onUsage = (u) => void (cost += costOf(u) ?? Infinity);
    return new VaultAgent({ source: new VaultSource({ url, key: KEY }, 1), model: agent, files, limit, spent: () => cost, now: () => new Date("2026-12-30T09:00:00.000Z"), ...(stopping && { stopping }) }).run();
  };
  const TEAM = '- Team is 20 dollars. [D1](d1): "Team costs 20 dollars."';
  const PRO = '- Pro is 40 dollars. [D1](d1): "Pro costs 40 dollars."';
  const fills = (section: number, text: string): Turn => () => [["fill", { section, text }]];
  /** What the last answer said, then the end. */
  const heard = (into: string[]): Turn => ({ text }) => (into.push(text), []);

  it("writes a new file from what the documents say, and has no heading where there is nothing", async () => {
    keeper.templates = [template("t1", { text: LAID_OUT })];
    agent.fills = [[fills(2, `${TEAM}\n${PRO}`), () => [], () => []]];
    const r = await run();
    assert.deepEqual(r.templates, ["t1"]);
    assert.deepEqual(r.filled, [{ id: "page-t1", template: "t1", text: `---\ntype: page\n---\n\n# Pricing\n\n## Plans\n\n${TEAM}\n${PRO}` }]);
    const [told, , asked] = agent.toldToFill[0]!;
    assert.match(told!, /The file: "Pricing", at Wiki\/Pricing\.md\. What it is for: What each plan costs\.\n\nIts readers are the team/);
    assert.match(told!, /The file is new\.\n\nHeading above the next ones: Pricing\n\nSection 2: Plans\nAsks for: The price of each\.\nSays nothing yet\./);
    assert.match(told!, /Section 5: From the team\nAsks for: What its heading says\./);
    assert.match(told!, /Documents read just now:\n- \[D1\]\(d1\)$/m);
    assert.match(asked!, /Nothing is written for section 4, 5\. Search once more/);
  });

  it("keeps a list of decisions, with those that were replaced under History", async () => {
    doc("d1", "On 3 May we chose Vercel, because deploys take a minute.");
    const chose = '- 2026-05-03: Host on Vercel. Why: deploys take a minute. [D1](d1): "On 3 May we chose Vercel" [D1](d1): "because deploys take a minute"';
    const before = chose.replace("Host on Vercel", "Host on Railway").replaceAll("Vercel", "Railway");
    const text = `## Decisions\n\n${before}`;
    keeper.templates = [template("t1", { text: "---\nlines: 60\n---\n## Decisions\nNewest first.\n\n## History\nWhat was replaced.", filled: text })];
    const said: string[] = [];
    // The document does not say the old one any more, so only History may keep it.
    const old = `${before.replace("Why:", "Replaced by Vercel on 2026-05-03. Why:")}`;
    keeper.old.set("0", "On 3 May we chose Railway, because deploys take a minute.");
    agent.fills = [[() => [["read", { id: "d1", version: "0" }]], fills(1, `${chose}\n${old}`), (last) => (said.push(last.text), [["fill", { section: 1, text: chose }], ["fill", { section: 2, text: old }]]), heard(said)]];
    const r = await run();
    assert.match(agent.toldToFill[0]![0]!, /A section has at most 60 lines\./);
    assert.match(said[0]!, /only a line under History may cite it/);
    assert.equal(r.filled[0]!.text, `## Decisions\n\n${chose}\n\n## History\n\n${old}`);
    assert.doesNotMatch(said[1]!, /do not say this any more/);
  });

  it("makes no file with nothing in it, and empties one that says nothing any more", async () => {
    keeper.templates = [template("t1"), template("t2", { filled: `## Plans\n\n${TEAM}`, changed: true })];
    agent.fills = [[() => [], () => []], [fills(1, ""), () => [], () => []]];
    const r = await run();
    assert.deepEqual([r.templates, r.filled], [["t1", "t2"], [{ id: "page-t2", template: "t2", base: `## Plans\n\n${TEAM}`, text: "" }]]);
  });

  it("refuses what is no section, has no source, or is in question", async () => {
    keeper.templates = [template("t1", { text: "What we sell." })];
    keeper.findings.set("d1", [{ id: "f1", reason: "Who pays?", quote: "Pro costs 40 dollars.", other: { id: "d2", quote: "Pro costs 50 dollars." }, newer: null }]);
    const said: string[] = [];
    const hear = (next: Turn): Turn => (last) => (said.push(last.text), next(last));
    agent.fills = [[fills(2, TEAM), hear(fills(0, TEAM)), hear(fills(1, "## Mine")), hear(fills(1, "- No source.")), hear(fills(1, PRO)), hear(fills(1, `${TEAM.replace("Team is", "Every team pays")}`)), heard(said)]];
    const r = await run();
    for (const [i, why] of [/no section of this number/, /no section of this number/, /write none: ## Mine/, /no citation/, /Documents disagree/, /^Saved\.\nThese lines say that something holds without exception/].entries()) assert.match(said[i]!, why);
    assert.equal(r.filled[0]!.text, TEAM.replace("Team is", "Every team pays"));
    assert.match(agent.toldToFill[0]![0]!, /may be from outside the team[^]*Section 1: Pricing\nAsks for: What we sell\./);
  });

  it("brings a file up to date, and leaves what still holds and what a person wrote", async () => {
    const filled = `---\nowner: me\n---\n\n## Plans\n\n${TEAM}\nAsk me first.`;
    keeper.templates = [template("t1", { filled })];
    keeper.changed = [{ id: "d2" }];
    doc("d2", "The trial is 14 days.");
    keeper.documents.set("d2", { title: "D2", text: "The trial is 14 days.", acceptedText: "" });
    const said: string[] = [];
    const trial = '- 14 days. [D2](d2): "The trial is 14 days."';
    agent.fills = [[fills(1, "- Reworded. [D1](d1): \"Team costs 20 dollars.\"\nAsk me first."), ({ text }) => (said.push(text), [["fill", { section: 1, text: TEAM }]]), ({ text }) => (said.push(text), [["fill", { section: 2, text: trial }]]), () => []]];
    const r = await run();
    assert.match(said[0]!, /so they stay word for word/);
    assert.match(said[1]!, /A person wrote this line/);
    assert.deepEqual(r.filled, [{ id: "page-t1", template: "t1", base: filled, text: `---\nowner: me\n---\n\n## Plans\n\n${TEAM}\nAsk me first.\n\n## Trial\n\n- Not accepted yet: the line below.\n${trial}` }]);
  });

  it("gives nothing for a file that says what it said, and looks at none when nothing changed", async () => {
    const filled = `## Plans\n\n${TEAM}`;
    keeper.templates = [template("t1", { filled })];
    const r = await run();
    assert.deepEqual([r.filled, r.templates, agent.toldToFill.length], [[], ["t1"], 1]);
    assert.match(agent.toldToFill[0]![0]!, /Says now:\n- Team is[^]*- \[D1\]\(d1\), which this file cites/);
    files = new MapMemory();
    keeper.changed = [{ id: "t1", state: "refused" }];
    const again = await run();
    assert.deepEqual([again.filled, again.templates, agent.toldToFill.length], [[], ["t1"], 1]);
  });

  it("may word a line anew once the template changed, or to make room", async () => {
    const shorter = TEAM.replace("Team is 20 dollars.", "20 dollars.");
    keeper.changed = [{ id: "d2" }];
    keeper.documents.set("d2", { title: "D2", text: "New." });
    keeper.templates = [template("t1", { filled: `## Plans\n\n${TEAM}`, changed: true })];
    agent.fills = [[fills(1, shorter), () => [], () => []]];
    const r = await run();
    assert.match(r.filled[0]!.text, /- 20 dollars\./);
    assert.match(agent.toldToFill[0]![0]!, /The template may have changed/);
    files = new MapMemory();
    const full = Array.from({ length: SECTION_LINES }, (_, i) => TEAM.replace("Team", `Team ${i}`)).join("\n");
    keeper.templates = [template("t1", { filled: `## Plans\n\n${full}` })];
    agent.fills = [[fills(1, `${PRO}\n${full.split("\n").slice(1).join("\n")}`), () => []]];
    assert.match((await run()).filled[0]!.text, /Pro is 40/);
  });

  it("is told which lines are out of date or in question, and hears when a passage is gone", async () => {
    doc("d1", "Team costs 20 dollars.\n\nPro costs 40 dollars.\n\nFree has 3 seats.");
    doc("d2", "Team costs 25 dollars.");
    doc("d3", "All of it.");
    keeper.findings.set("d1", [
      { id: "f1", reason: "It was raised.", quote: "Team costs 20 dollars.", other: { id: "d2", quote: "Team costs 25 dollars." }, newer: "other" },
      { id: "f2", reason: "Who pays?", quote: "Pro costs 40 dollars.", other: { id: "d2", quote: "x" }, newer: null },
    ]);
    agent.scripts = [[() => [["read", { id: "d1" }], ["read", { id: "d2" }], ["read", { id: "d3" }]], () => [["replaced", { document: "d3", by: "d1", by_quote: "Free has 3 seats.", reason: "It is old." }]], () => [["done", { document: "d1" }], ["done", { document: "d2" }], ["done", { document: "d3" }]]]];
    const gone = '- Seats: 2. [D1](d1): "Free has 2 seats."';
    keeper.templates = [template("t1", { filled: `## Plans\n\n${TEAM}\n${PRO}\n${gone}` })];
    const said: string[] = [];
    agent.fills = [[fills(1, `${gone}`), heard(said)]];
    const r = await run();
    const [told] = agent.toldToFill[0]!;
    assert.match(told!, /Out of date as a whole, so the file says nothing from these:\n- d3: It is old\./);
    assert.match(told!, /passages that are out of date\. Say what holds now instead:\n- - Team is 20[^\n]*\n {2}What holds now: It was raised\. \[D2\]\(d2\)/);
    assert.match(told!, /documents disagree on\.[^\n]*\n- - Pro is 40[^\n]*\n {2}In question: Who pays\?/);
    assert.match(said[0]!, /do not say this any more\. Correct these lines/);
    assert.equal(r.filled.length, 1);
  });

  it("saves no line that rests on what is out of date, and looks a second time when every section says something", async () => {
    doc("d1", "Team costs 20 dollars.\n\nPro costs 40 dollars.");
    doc("d2", "Team costs 25 dollars.");
    doc("d3", "All of it.");
    keeper.findings.set("d1", [
      { id: "f1", reason: "It was raised.", quote: "Team costs 20 dollars.", other: { id: "d2", quote: "Team costs 25 dollars." }, newer: "other" },
      { id: "f2", reason: "It was dropped.", quote: "Pro costs 40 dollars.", other: { id: "gone", quote: "No Pro." }, newer: "other" },
    ]);
    keeper.findings.set("d3", [{ id: "f3", reason: "It is old.", quote: "", other: { id: "d2", quote: "Team costs 25 dollars." }, newer: "other" }]);
    keeper.templates = [template("t1", { text: "## Plans\nThe price of each." })];
    const now = 'Team is 25 dollars. [D2](d2): "Team costs 25 dollars."';
    const said: string[] = [];
    agent.fills = [[fills(1, `${TEAM}\n${PRO}\n- Whole. [D3](d3): "All of it."`), ({ text }) => (said.push(text), [["fill", { section: 1, text: now }]]), () => [], heard(said)]];
    const r = await run();
    assert.match(said[0]!, /Nothing was saved[^]*Team is 20[^\n]*What holds now: It was raised\.[^]*Pro is 40[^\n]*"\n[^]*All of d3 is out of date\./);
    assert.match(said[1]!, /^Search once more, under other names/);
    assert.equal(r.filled[0]!.text, `## Plans\n\n- ${now}`);
  });

  it("leaves a file for the next run at its limit, and one the model would not write", async () => {
    keeper.templates = [template("t1"), template("t2")];
    const declined = () => new ModelAnswerError("The model stopped (refusal).");
    agent.fills = [[declined], [fills(1, TEAM), () => []]];
    const r = await run();
    assert.deepEqual([r.templates, r.filled.map((f) => f.template), r.endedBy], [["t2"], ["t2"], null]);
    files = new MapMemory();
    keeper.templates.push(template("t3"));
    agent.fills = [[declined], [declined], [declined]];
    assert.deepEqual([(await run()).endedBy], ["model"]);
    files = new MapMemory();
    agent.fills = [[fills(1, TEAM), () => ((agent.most = 100), [["search", { query: "x" }]])]];
    const cut = await run();
    assert.deepEqual([cut.templates, cut.filled.length, cut.endedBy], [[], 1, "limit"]);
  });

  it("fills in the files though there was no money to read every document", async () => {
    for (let i = 2; i <= 9; i++) doc(`d${i}`, `x${i}`);
    keeper.templates = [template("t1", { text: "## Plans\nThe price of each." })];
    // A dollar a request: two for the first eight documents, and two for the file.
    agent.tokens = 100_000;
    agent.most = 1;
    agent.fills = [[fills(1, TEAM), () => []]];
    const r = await run(4.2);
    assert.deepEqual([r.endedBy, r.done.length, r.templates, r.filled.map((f) => f.template)], ["limit", 8, ["t1"], ["t1"]]);
  });

  it("goes on where it was cut off, and stops between two files", async () => {
    keeper.templates = [template("t1"), template("t2")];
    agent.fills = [[fills(1, TEAM), () => []], [() => new Error("cut off")]];
    await assert.rejects(run(), /cut off/);
    await assert.rejects(run(5, () => true), StoppedError);
    const r = await run();
    assert.deepEqual([r.templates, r.filled.map((f) => f.template)], [["t1", "t2"], ["t1"]]);
  });

  it("does not take a line of the index for one of its own when it leads to no document", async () => {
    keeper.pages.set("idx", { title: "__index__", text: "## Where to look\n- Wiki: [Pricing](filled-one)\n- Prices: [D1](d1)" });
    agent.tidies = [[() => []]];
    const r = await run();
    assert.deepEqual(r.start, ["- Prices: [D1](d1)"]);
    assert.doesNotMatch(agent.toldToTidy[0]![0]!, /filled-one/);
    assert.deepEqual([r.templates, r.filled], [[], []]);
  });
});
