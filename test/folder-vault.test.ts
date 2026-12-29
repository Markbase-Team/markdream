import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FolderMemory } from "../src/dream/memory-dir.ts";
import { ModelAnswerError } from "../src/models/anthropic.ts";
import type { ToolAnswer } from "../src/ports.ts";
import { closest, wordsOf } from "../src/search.ts";
import { FolderVault, type FolderVaultOptions } from "../src/sources/folder-vault.ts";
import { idsIn, ScriptedAgent, type Ask, type Turn } from "../src/testing/scripted-agent.ts";

// The agent on a folder of files, as a person has them on their computer.

interface Desk {
  root: string;
  docs: FolderMemory;
  memory: FolderMemory;
  agent: ScriptedAgent;
  dream: (scripts?: Turn[][], more?: { limit?: number; stopping?: () => boolean } & FolderVaultOptions) => ReturnType<FolderVault["dream"]>;
}

const desk = (work: (d: Desk) => Promise<void>) => async () => {
  const root = await mkdtemp(join(tmpdir(), "markdream-vault-"));
  const agent = new ScriptedAgent();
  const dream: Desk["dream"] = (scripts = [], { limit = 5, stopping = () => false, ...options } = {}) => {
    agent.scripts = scripts;
    agent.told = [];
    let spent = 0;
    agent.onUsage = () => void (spent += 0.01);
    return new FolderVault(root, { now: () => new Date("2026-12-27T12:00:00Z"), ...options }).dream({ model: agent, limit, spent: () => spent, stopping });
  };
  try {
    await work({ root, docs: new FolderMemory(root), memory: new FolderMemory(join(root, "_agents")), agent, dream });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const page = (slug: string, text: string, id = ""): Ask => ["write_page", { page: id, slug, title: slug.toUpperCase(), text }];
const cite = (says: string, id: string, quote: string) => `${says} [Source](${id}): "${quote}"`;
/** What another document says of it: no page is made of one alone. */
const BESIDE = cite("Too.", "b.md", "Beside.");
const beside = (slug: string, text: string, id = "") => page(slug, `${text}\n${BESIDE}`, id);
/** Read what changed, write these pages, and be done. */
const filing = (...asks: Ask[]): Turn[] => {
  let ids: string[] = [];
  return [
    ({ text }) => {
      ids = idsIn(text);
      return ids.map((id): Ask => ["read", { id }]);
    },
    () => asks,
    ({ answers }) => {
      for (const a of answers) assert.equal(a.refused, undefined, a.text);
      return ids.map((id): Ask => ["done", { document: id }]);
    },
  ];
};
const refused = (answers: readonly ToolAnswer[], at: number, why: RegExp) => {
  assert.equal(answers[at]!.refused, true, answers[at]!.text);
  assert.match(answers[at]!.text, why);
};
const idOf = (told: string, slug: string) => new RegExp(`- ${slug} \\| .* \\| (\\S+)`).exec(told)![1]!;

const PRICES = "# Pricing\n\nThe trial is 14 days.\n";
const FAQ = "# FAQ\n\nThe trial is 30 days.\n";
const DISAGREE: Ask = ["report", { a: "faq.md", b: "team/our pricing.md", verdict: "a_outdated", a_quote: "The trial is 30 days.", b_quote: "The trial is 14 days.", reason: "Pricing has a new trial.", a_correction: "The trial is 14 days." }];

describe("the agent on a folder", () => {
  it("writes pages, an index and what disagrees, and changes no document", desk(async ({ docs, memory, agent, dream }) => {
    await docs.write("team/our pricing.md", PRICES);
    await docs.write("faq.md", FAQ);
    await docs.write("empty.md", "\n");
    const r = await dream([filing(page("trial", `${cite("The trial is 14 days.", "team/our%20pricing.md", "14 days")}\n${cite("There is a FAQ.", "faq.md", "FAQ")}`), DISAGREE)]);
    assert.deepEqual([[...r.done].sort(), r.failed, r.endedBy, r.live, r.open, r.left], [["faq.md", "team/our pricing.md"], [], null, 1, 1, []]);
    assert.match(agent.told[0]![0]!, /Document "Pricing", id team\/our pricing\.md, at team\/our pricing\.md/);
    const written = (await memory.read("trial.md"))!;
    assert.match(written, /title: "?TRIAL"?/);
    assert.match(written, /The trial is 14 days\. \[Source\]\(team\/our%20pricing\.md\): "14 days"/);
    assert.match((await memory.read("_index.md"))!, /\[\[trial\]\] TRIAL: The trial is 14 days\. \(2 sources\)/);
    const found = (await memory.read("_findings.md"))!;
    assert.match(found, /## Out of date: Pricing has a new trial\./);
    assert.match(found, /- Old: \[FAQ\]\(faq\.md\), line 3: "The trial is 30 days\."\n  - It should say: "The trial is 14 days\."\n- New: \[Pricing\]\(team\/our%20pricing\.md\), line 3: "The trial is 14 days\."/);
    assert.deepEqual([await docs.read("team/our pricing.md"), await docs.read("faq.md")], [PRICES, FAQ]);
    assert.deepEqual((await memory.list()).filter((p) => p.startsWith(".dream/run/")), []);

    // Nothing changed, so no model is asked. The memory folder is not read as documents.
    assert.deepEqual([(await dream()).done, agent.told], [[], []]);
  }));

  it("tells the agent of an open disagreement, and drops one whose words are gone", desk(async ({ docs, memory, agent, dream }) => {
    await docs.write("team/our pricing.md", PRICES);
    await docs.write("faq.md", FAQ);
    await dream([filing(DISAGREE)]);
    await docs.write("team/our pricing.md", `${PRICES}\nCards are fine.\n`);
    await dream([filing()]);
    assert.match(agent.told[0]![1]!, /Open disagreement \S+: Pricing has a new trial\. One replaced the other, so this is no open question: this document holds now, and the other one is out of date\. Here: "The trial is 14 days\."\. In document faq\.md: "The trial is 30 days\."/);
    assert.ok(await memory.read("_findings.md"));
    await docs.write("team/our pricing.md", `${PRICES}\nNo cards.\n`);
    let open = "";
    const settled = await dream([[
      () => [["read", { id: "team/our pricing.md" }]],
      ({ text }) => {
        open = /Open disagreement (\S+):/.exec(text)![1]!;
        return [["settle", { finding: open }], ["done", { document: "team/our pricing.md" }]];
      },
    ]]);
    assert.deepEqual([settled.settled, settled.open, await memory.read("_findings.md")], [[open], 0, null]);

    await docs.write("faq.md", `${FAQ}\nMore.\n`);
    assert.equal((await dream([filing(DISAGREE)])).open, 1);
    await docs.write("faq.md", "# FAQ\n\nSee pricing.\n");
    assert.equal((await dream()).open, 0);
  }));

  it("says how each side of a conflict would read, and from when", desk(async ({ docs, memory, dream }) => {
    await docs.write("team/our pricing.md", PRICES);
    await docs.write("faq.md", FAQ);
    await dream([filing(["report", { ...DISAGREE[1], verdict: "conflicts", b_correction: "The trial is 30 days.", from: "2027-01-01" }])]);
    const found = (await memory.read("_findings.md"))!;
    assert.match(found, /## Conflict: Pricing has a new trial\./);
    assert.match(found, /- One side: .*\n  - If the other is right, it should say: "The trial is 14 days\."/);
    assert.match(found, /If the other is right, it should say: "The trial is 30 days\."/);
    await docs.write("faq.md", `${FAQ}\nMore.\n`);
    await dream([filing(["report", { ...DISAGREE[1], from: "2027-01-01" }])]);
    assert.match((await memory.read("_findings.md"))!, /Pricing has a new trial\. From 2027-01-01/);
  }));

  it("shows what is new in a document, and what it said before", desk(async ({ docs, agent, dream }) => {
    await docs.write("faq.md", FAQ);
    await dream();
    await docs.write("faq.md", "# FAQ\n\nThe trial is 14 days.\n");
    await docs.write("new.md", "Something new.");
    await dream([[
      () => [["history", { id: "faq.md" }], ["read", { id: "faq.md", version: "1" }], ["read", { id: "faq.md", version: "2" }], ["read", { id: "faq.md", version: "3" }], ["history", { id: "new.md" }], ["read", { id: "new.md", version: "1" }], ["history", { id: "nowhere.md" }], ["read", { id: "nowhere.md" }], ["history", { id: "faq.md", before: 1 }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /The last dream: doc\.read, version 1\n.*Someone: doc\.edited, version 2\. new: "The trial is 14 days\." removed: "The trial is 30 days\."/);
        assert.match(answers[1]!.text, /at version 1\. .*30 days/s);
        assert.match(answers[2]!.text, /14 days/);
        refused(answers, 3, /no such file/);
        assert.match(answers[4]!.text, /Someone: doc\.edited, version 1\. new: "Something new\."$/);
        assert.match(answers[5]!.text, /Something new/);
        refused(answers, 6, /no such file/);
        refused(answers, 7, /no such file/);
        assert.equal(answers[8]!.text, "Nothing before that.");
        return [];
      },
    ]]);
    assert.equal(agent.told.length, 1);
    // It said nothing of either, so both wait for the next run.
    const next = await dream();
    assert.deepEqual([...next.done].sort(), ["faq.md", "new.md"]);
  }));

  it("lists folders and searches", desk(async ({ docs, dream }) => {
    for (let i = 0; i < 205; i++) await docs.write(`many/n${String(i).padStart(3, "0")}.md`, `Note ${i}.`);
    await docs.write("many/deep/a.md", "Zebra crossing.");
    await docs.write("b.md", "Horse.");
    await dream([[
      () => [["list", { folder: "" }], ["list", { folder: "/many/" }], ["search", { query: "zebra", kind: "any" }], page("horse", `${cite("A horse.", "b.md", "Horse.")}\n${cite("Stripes.", "many/deep/a.md", "Zebra crossing.")}`)],
      ({ answers }) => {
        assert.match(answers[0]!.text, /^- many\/\n- document "b/);
        assert.match(answers[1]!.text, /^- many\/deep\/\n.*n000/);
        const next = /after is (\S+)$/.exec(answers[1]!.text)![1]!;
        assert.equal(next, "many/n199.md");
        assert.match(answers[2]!.text, /^- document "[^"]*", id many\/deep\/a\.md[^\n]*$/);
        return [["list", { folder: "many", after: next }]];
      },
      ({ answers }) => {
        assert.equal(answers[0]!.text.split("\n").length, 5);
        assert.doesNotMatch(answers[0]!.text, /deep|after is/);
        return [];
      },
    ]], { limit: 0.04 });
    await dream([[
      () => [["search", { query: "horse", kind: "page" }], ["search", { query: "horse", kind: "document" }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /^- page "HORSE"[^\n]*$/);
        assert.match(answers[1]!.text, /^- document [^\n]*b\.md[^\n]*$/);
        return [];
      },
    ]], { limit: 0.03 });
  }));

  it("keeps a person's edits, deletions and own pages", desk(async ({ root, docs, memory, agent, dream }) => {
    await docs.write("a.md", "Alpha is one.");
    await docs.write("b.md", "Beside.");
    await dream([filing(beside("alpha", cite("One.", "a.md", "Alpha is one.")), beside("other", cite("One.", "a.md", "Alpha is one.")))]);
    await rename(join(root, "_agents/alpha.md"), join(root, "alpha.keep"));
    await memory.write("mine.md", "---\ntitle: Mine\n---\n\nAsk Sam.\n");
    await docs.write("a.md", "Alpha is one. Really.");
    let told = "";
    await dream([[
      ({ text }) => {
        told = text;
        return [["read", { id: "a.md" }], beside("alpha", cite("One.", "a.md", "Alpha is one.")), ["read", { id: idOf(text, "mine") }]];
      },
      ({ answers }) => {
        refused(answers, 1, /put away or deleted by a person/);
        assert.match(answers[2]!.text, /Ask Sam\./);
        return [["done", { document: "a.md" }]];
      },
    ]]);
    assert.doesNotMatch(told, /- alpha/);
    assert.match(told, /Pages that cite it: other \(/);
    assert.equal(await memory.read("alpha.md"), null);
    // Put back, it is the same page.
    await rename(join(root, "alpha.keep"), join(root, "_agents/alpha.md"));
    await docs.write("a.md", "Alpha is one. Really so.");
    await dream();
    assert.match(agent.told[0]![0]!, /- alpha \| ALPHA/);

    // Edited while the agent works: left as it is, and its document is read again.
    await docs.write("a.md", "Alpha is two.");
    const r = await dream([[
      ({ text }) => [["read", { id: "a.md" }], ["read", { id: idOf(text, "alpha") }], beside("alpha", cite("Two.", "a.md", "Alpha is two."), idOf(text, "alpha"))],
      async ({ answers }) => {
        assert.equal(answers[2]!.refused, undefined, answers[2]!.text);
        await memory.write("alpha.md", "---\ntitle: Alpha\n---\n\nA person was here.\n");
        return [["done", { document: "a.md" }]];
      },
    ]]);
    assert.deepEqual(r.left, ["alpha"]);
    assert.match((await memory.read("alpha.md"))!, /A person was here/);
    assert.deepEqual((await dream()).done, ["a.md"]);
  }));

  it("merges and puts pages away, keeps what they said, and lets a page keep its name", desk(async ({ docs, memory, agent, dream }) => {
    await docs.write("a.md", "Alpha is one.\n\nBeta is two.");
    await docs.write("b.md", "Beside.");
    const [one, two] = [cite("One.", "a.md", "Alpha is one."), cite("Two.", "a.md", "Beta is two.")];
    await dream([filing(beside("alpha", one), beside("beta", two), beside("gone", one))]);
    await docs.write("a.md", "Alpha is one.\n\nBeta is two.\n\nMore.");
    await dream([[
      ({ text }) => {
        const [alpha, beta, gone] = ["alpha", "beta", "gone"].map((s) => idOf(text, s)) as [string, string, string];
        return [["read", { id: "a.md" }], ["merge_page", { page: gone, into: alpha }], beside("both", `${one}\n${two}`, alpha), ["merge_page", { page: beta, into: alpha }], ["done", { document: "a.md" }]];
      },
    ]]);
    assert.deepEqual([await memory.read("beta.md"), await memory.read("gone.md"), await memory.read("both.md")], ["MOVED TO [[alpha]]\n", "MOVED TO [[alpha]]\n", null]);
    assert.match((await memory.read("_archive/beta.md"))!, /Beta is two/);
    assert.match((await memory.read("alpha.md"))!, /^title: "ALPHA"$[^]*Beta is two/m);
    assert.doesNotMatch((await memory.read("_index.md"))!, /\[\[(both|beta|gone)\]\]/);

    await docs.write("a.md", "Nothing left.");
    await docs.write("b.md", "Gone too.");
    await dream([[
      ({ text }) => [["read", { id: "a.md" }], ["archive_page", { page: idOf(text, "alpha") }], ["done", { document: "a.md" }]],
    ]]);
    assert.deepEqual([await memory.read("alpha.md"), agent.told[0]![0]!.includes("- beta")], [null, false]);
    assert.match((await memory.read("_archive/alpha.md"))!, /Beta is two/);
    // Put away is put away.
    await docs.write("a.md", "Alpha is one.");
    await docs.write("b.md", "Beside.");
    await dream([[() => [["read", { id: "a.md" }], beside("alpha", one)], ({ answers }) => (refused(answers, 1, /put away or deleted/), [])]]);
  }));

  it("follows a document that was moved, and lets go of a deleted one", desk(async ({ root, docs, memory, agent, dream }) => {
    await docs.write("team/our pricing.md", PRICES);
    await docs.write("faq.md", FAQ);
    await docs.write("old.md", "Old news.");
    await dream([filing(page("trial", `${cite("14 days.", "team/our%20pricing.md", "14 days")}\n${cite("There is a FAQ.", "faq.md", "FAQ")}`), DISAGREE)]);
    await docs.write("x/keep.md", "");
    await rename(join(root, "team/our pricing.md"), join(root, "x/prices (new).md"));
    await docs.remove("old.md");
    const r = await dream([filing()]);
    assert.deepEqual(r.done, ["old.md"]);
    assert.match(agent.told[0]![0]!, /Document old\.md was deleted/);
    assert.match((await memory.read("trial.md"))!, /\]\(x\/prices%20%28new%29\.md\): "14 days"/);
    assert.match((await memory.read("_findings.md"))!, /x\/prices%20%28new%29\.md/);
    assert.deepEqual((await memory.list()).filter((p) => p.startsWith(".dream/read/")), [".dream/read/faq.md", ".dream/read/x/prices (new).md"]);
    assert.deepEqual((await dream()).done, []);
  }));

  it("leaves no trace of a document it may not read any more", desk(async ({ docs, memory, agent, dream }) => {
    await docs.write("secret.md", "The code word is owl.");
    await docs.write("faq.md", "The code word is cat.");
    await docs.write("b.md", "Bees.");
    await docs.write("c.md", "Seas.");
    const secret = cite("Owl.", "secret.md", "The code word is owl.");
    await dream([filing(page("words", `## Words\n\n${secret}\n${cite("Bees.", "b.md", "Bees.")}\n${cite("Seas.", "c.md", "Seas.")}`), page("put", `${secret}\n${cite("Bees.", "b.md", "Bees.")}`), ["report", { ...DISAGREE[1], a: "faq.md", b: "secret.md", a_quote: "The code word is cat.", b_quote: "The code word is owl.", a_correction: "" }])]);
    await memory.write("_archive/put.md", (await memory.read("put.md"))!);
    await memory.write("_archive/bees.md", "Bees.");
    await memory.write("owl.md", `---\ntitle: OWL\n---\n\n## Owls\n\n${secret}\n`);
    const r = await dream([], { exclude: ["./secret.md/"] });
    assert.deepEqual([agent.told, r.live, r.open], [[], 2, 0]);
    const all = await Promise.all((await memory.list()).map(async (p) => `${p}\n${await memory.read(p)}`));
    assert.doesNotMatch(all.join("\n"), /owl|secret/i);
    assert.ok(await memory.read("_archive/bees.md"));
    await assert.rejects(dream([], { exclude: ["Secret.md"] }), /no markdown at Secret\.md/);
    // It is not found either.
    await docs.write("b.md", "Bees!");
    await dream([[() => [["read", { id: "secret.md" }], ["search", { query: "owl" }]], ({ answers }) => (refused(answers, 0, /not yours to read/), assert.equal(answers[1]!.text, "Nothing was found."), [])]], { exclude: ["secret.md"] });
  }));

  it("saves what was done when it is stopped, cut off or out of money", desk(async ({ docs, memory, agent, dream }) => {
    await docs.write("a.md", "Alpha is one.");
    await docs.write("b.md", "Beta is two. Beside.");
    let stop = false;
    const first: Turn[] = [
      () => [["read", { id: "a.md" }], beside("alpha", cite("One.", "a.md", "Alpha is one."))],
      () => {
        stop = true;
        return [["done", { document: "a.md" }]];
      },
    ];
    const r = await dream([first], { stopping: () => stop });
    assert.deepEqual([r.done, r.live], [["a.md"], 1]);

    // Cut off without a word. A document that changed after it was read is read again.
    await docs.write("a.md", "Alpha is one!");
    await assert.rejects(dream([[() => [["read", { id: "a.md" }], ["read", { id: "b.md" }], page("beta", `${cite("Two.", "b.md", "Beta is two.")}\n${cite("One.", "a.md", "Alpha")}`), ["done", { document: "a.md" }], ["done", { document: "b.md" }]].slice(0, 4) as Ask[], () => new Error("The power went out.")]]), /power/);
    assert.equal(await memory.read("beta.md"), null);
    // Half of it was saved: the file is there, and nothing knows of it.
    await memory.write("beta.md", "---\ntitle: BETA\n---\n\nhalf\n");
    await docs.write("a.md", "Alpha is one, still.");
    const again = await dream();
    assert.deepEqual([...again.done].sort(), ["a.md", "b.md"]);
    assert.match((await memory.read("beta.md"))!, /Beta is two/);
    assert.equal(agent.told[0]![0]!.match(/- beta /g)!.length, 1);

    await docs.write("a.md", "Alpha is three.");
    assert.equal((await dream([], { limit: 0.005 })).endedBy, "limit");
    const failed = await dream([[() => new ModelAnswerError("Busy.")]]);
    assert.deepEqual(failed.failed, [{ id: "a.md", error: "Busy." }]);
    assert.deepEqual((await dream()).done, ["a.md"]);
  }));

  it("goes on from a cut-off run whose document is gone, or whose list is", desk(async ({ docs, memory, dream }) => {
    await docs.write("a.md", "Alpha is one.");
    await docs.write("b.md", "Beta is two.");
    await assert.rejects(dream([[() => [["read", { id: "a.md" }]], () => [["done", { document: "a.md" }]], () => new Error("Off.")]]), /Off/);
    await docs.remove("a.md");
    await memory.remove(".dream/run/seen.json");
    assert.deepEqual((await dream()).done, ["b.md"]);
  }));

  it("keeps where to look, and says that a whole document is out of date", desk(async ({ root, docs, memory, agent, dream }) => {
    await docs.write("old plan.md", "We host on Alpha.");
    await docs.write("plan.md", "We host on Beta since May.");
    await docs.write("b.md", "Beside.");
    agent.tidies = [[() => [["start_page", { text: "- Hosting: [Plan](plan.md)\n- Beside: [B](b.md)" }]]]];
    const whole: Ask = ["replaced", { document: "old plan.md", by: "plan.md", by_quote: "We host on Beta since May.", reason: "Plan moved the hosting." }];
    const r = await dream([filing(whole)]);
    assert.equal(r.open, 1);
    assert.match((await memory.read("_findings.md"))!, /## Out of date: Plan moved the hosting\.\n\n- Old: \[old plan\]\(old%20plan\.md\), all of it\n- New: \[plan\]\(plan\.md\), line 1/);
    assert.match((await memory.read("_index.md"))!, /## In one document\n\n- Hosting: \[Plan\]\(plan\.md\)\n- Beside/);
    // It is told so the next time, from either side. What was moved is followed, and what may not be read is not named.
    await rename(join(root, "plan.md"), join(root, "hosting.md"));
    await docs.write("old plan.md", "We host on Alpha. Still.");
    await dream([filing()], { exclude: ["b.md"] });
    assert.match(agent.told[0]![1]!, /Out of date as a whole \(\S+\): Plan moved the hosting\. Document hosting\.md holds now/);
    const index = (await memory.read("_index.md"))!;
    assert.match(index, /- Hosting: \[Plan\]\(hosting\.md\)/);
    assert.doesNotMatch(index, /Beside/);
    await docs.remove("old plan.md");
    assert.equal((await dream()).open, 0);
  }));

  it("needs a folder of its own", desk(async ({ docs, memory, dream }) => {
    await docs.write("a.md", "Alpha.");
    await memory.write("notes.md", "Mine.");
    await assert.rejects(dream(), /notes\.md is already there/);
    await dream([], { out: join(memory.root, "../elsewhere") });
    await memory.write(".dream/state.json", "{}");
    await assert.rejects(dream(), /dream` made this memory/);
  }));

  it("splits a long index, and joins it again", desk(async ({ docs, memory, dream }) => {
    const names = Array.from({ length: 60 }, (_, i) => `a-page-with-quite-a-long-name-${i}`);
    const says = "Alpha is one, and this goes on for long enough to fill the index with a description of every page there is.";
    await docs.write("a.md", says);
    await docs.write("b.md", "Beside.");
    await dream([filing(...names.map((n) => beside(n, cite(says, "a.md", "Alpha is one"))))]);
    assert.ok((await memory.list()).some((p) => p.startsWith("_index/")));
    for (const n of names.slice(1)) await memory.remove(`${n}.md`);
    await dream();
    assert.ok(!(await memory.list()).some((p) => p.startsWith("_index/")));
  }));
});

describe("an Obsidian vault", () => {
  it("is read as Obsidian shows it", desk(async ({ docs, agent, dream }) => {
    await docs.write(".obsidian/app.json", JSON.stringify({ userIgnoreFilters: ["Templates/", "/^Daily\\/2025/", 3] }));
    for (const path of ["Templates/Meeting.md", "Daily/2025-01-01.md", ".trash/Gone.md", ".obsidian/plugins/x/README.md"]) await docs.write(path, "Not for it.");
    await docs.write("Daily/2026-01-01.md", "- [ ] Call Ann");
    await docs.write("dist/Shipping.md", "# Another heading\n\nBy sea. ![](data:image/png;base64,iVBORw0KGgoAAAA==)");
    await docs.write("Titled.md", "---\ntitle: The real title\n---\nText.");
    await docs.write("Board.md", "---\nexcalidraw-plugin: parsed\n---\nDrawing data");
    await docs.write("Picture.excalidraw.md", "---\nexcalidraw-plugin: parsed\n---\nDrawing data");
    await dream([filing()]);
    const [told, read] = agent.told[0]! as [string, string];
    assert.deepEqual(idsIn(told), ["Daily/2026-01-01.md", "Titled.md", "dist/Shipping.md"]);
    assert.match(told, /Document "Shipping", id dist\/Shipping\.md/);
    assert.match(told, /Document "The real title"/);
    assert.match(read, /base64,…\)/);
  }));

  it("never has a page take the name of a note", desk(async ({ docs, memory, dream }) => {
    await docs.write(".obsidian/app.json", "{}");
    await docs.write("People/Ann.md", "Ann likes tea.");
    await docs.write("Private/Bob.md", "Bob.");
    await docs.write("b.md", "Beside.");
    const tea = (slug: string, id = "") => beside(slug, cite("Tea.", "People/Ann.md", "Ann likes tea."), id);
    await dream([[
      () => [["read", { id: "People/Ann.md" }], tea("ann"), tea("bob"), tea("ann-notes")],
      ({ answers }) => {
        refused(answers, 1, /People\/Ann\.md has this name/);
        refused(answers, 2, /Private\/Bob\.md has this name/);
        return [["done", { document: "People/Ann.md" }]];
      },
    ]], { exclude: ["Private"] });
    // A note that takes the name of a page later: the page keeps it, and can still be written.
    await docs.write("ann-notes.md", "Ann likes tea.");
    await docs.write("People/Ann.md", "Ann likes tea. Green tea.");
    await dream([[({ text }) => [["read", { id: "People/Ann.md" }], ["read", { id: "ann-notes.md" }], beside("ann-notes", cite("She likes tea.", "People/Ann.md", "Ann likes tea."), idOf(text, "ann-notes"))], ({ answers }) => (assert.equal(answers[2]!.refused, undefined, answers[2]!.text), [["done", { document: "ann-notes.md" }]])]], { exclude: ["Private"] });
    assert.match((await memory.read("ann-notes.md"))!, /She likes tea/);
  }));

  it("lets a note that was moved into an excluded folder go", desk(async ({ root, docs, memory, dream }) => {
    await docs.write(".obsidian/app.json", '{"userIgnoreFilters":["Private/"]}');
    await docs.write("Ann.md", "Ann likes tea.");
    await docs.write("Private/x.md", "x");
    await dream([filing()]);
    await memory.write("tea.md", `---\ntitle: TEA\n---\n\n${cite("Tea.", "Ann.md", "Ann likes tea.")}\n`);
    await rename(join(root, "Ann.md"), join(root, "Private/Ann.md"));
    const r = await dream();
    assert.deepEqual([r.live, existsSync(join(memory.root, "tea.md"))], [0, false]);
  }));

  it("is not read when its settings can't be", desk(async ({ root, docs, dream }) => {
    await docs.write(".obsidian/app.json", "{");
    await docs.write("a.md", "Alpha.");
    await assert.rejects(dream(), SyntaxError);
    assert.equal(await readFile(join(root, "a.md"), "utf8"), "Alpha.");
  }));
});

describe("search by words", () => {
  it("puts rare words first, and finds text without spaces", () => {
    const texts = ["the price list", "a fair price", "the zebra", "the price of a zebra", "取消订阅的方法", "订阅价格"];
    const find = (query: string) => closest(texts, (t) => t, query, 2);
    assert.deepEqual(find("zebra price"), ["the price of a zebra", "the zebra"]);
    assert.deepEqual(find("取消订阅"), ["取消订阅的方法", "订阅价格"]);
    assert.deepEqual([find("owl"), find("  ")], [[], []]);
    assert.deepEqual(wordsOf("RACK-7 的 价格表"), ["rack", "7", "的", "价格", "格表"]);
  });
});
