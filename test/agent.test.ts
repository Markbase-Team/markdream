import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { VaultAgent, type AgentPage, type AgentReply, type AgentResult } from "../src/agent/agent.ts";
import { MapMemory } from "../src/dream/memory-dir.ts";
import { ModelAnswerError } from "../src/models/anthropic.ts";
import { costOf } from "../src/models/prices.ts";
import type { ToolAnswer } from "../src/ports.ts";
import { VaultSource } from "../src/sources/vault.ts";
import { Keeper, KEY } from "../src/testing/keeper.ts";
import { ScriptedAgent, type Ask, type Turn } from "../src/testing/scripted-agent.ts";

// An agent on a vault that someone else keeps: the model here follows a script,
// so what is tested is what code lets it do.

interface AgentRun {
  result: AgentResult;
  cost: number;
}

describe("the agent", () => {
  let t: { keeper: Keeper; url: string };
  let agent: ScriptedAgent;
  /** What a run keeps until it ends. */
  let files: MapMemory;
  /** Does the vault have pages of the dream's? */
  let pages: boolean;
  beforeEach(async () => {
    agent = new ScriptedAgent();
    files = new MapMemory();
    pages = true;
    const keeper = new Keeper();
    keeper.documents.set("d8", { title: "D8", text: "As said." });
    t = { keeper, url: await keeper.open() };
  });
  afterEach(() => t.keeper.close());

  const go = async (limit = 5, onProgress?: (done: number, total: number) => void, onReply?: (reply: AgentReply) => void): Promise<AgentRun> => {
    let cost = 0;
    agent.onUsage = (usage) => void (cost += costOf(usage) ?? Infinity);
    const source = new VaultSource({ url: t.url, key: KEY }, 1);
    const result = await new VaultAgent({ source, model: agent, files, limit, pages, spent: () => cost, now: () => new Date("2026-12-24T09:00:00.000Z"), ...(onProgress && { onProgress }), onReply }).run();
    return { result, cost: Number(cost.toFixed(6)) };
  };
  /** A new run. */
  const run = (limit?: number, onProgress?: (done: number, total: number) => void, onReply?: (reply: AgentReply) => void) => {
    files = new MapMemory();
    return go(limit, onProgress, onReply);
  };
  /** A changed document. */
  const doc = (id: string, text: string, acceptedText?: string) => {
    t.keeper.documents.set(id, { title: id.toUpperCase(), text, ...(acceptedText === undefined ? {} : { acceptedText }) });
    t.keeper.changed.push({ id });
  };
  /** What another document says of it: no page is made of one alone. */
  const TOO = '\nToo. [D8](d8): "As said."';
  const live = (r: AgentRun) => r.result.pages.filter((p): p is Extract<AgentPage, { status: "live" }> => p.status === "live");
  const refusal = (answers: readonly ToolAnswer[], at = 0) => {
    assert.equal(answers[at]!.refused, true, answers[at]!.text);
    return answers[at]!.text;
  };

  it("asks for an exception to a new line that says something holds for all", async () => {
    doc("d1", "Every account gets a credit.\n\nSeats: 5.");
    const all = '- Every account gets a credit. [D1](d1): "Every account gets a credit."';
    const seats = '- Seats: 5. [D1](d1): "Seats: 5."';
    agent.scripts = [[
      () => [["read", { id: "d1" }]],
      () => [["write_page", { page: "", slug: "credit", title: "Credit", text: `${all}\n${seats}${TOO}` }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /holds without exception\..*those it does hold for:\n- - Every account[^\n]*$/m);
        assert.doesNotMatch(answers[0]!.text, /- Seats/);
        return [["edit_page", { page: /page (\S+), name/.exec(answers[0]!.text)![1]!, old: "- Seats: 5.", new: "- Seats of a team: 5." }]];
      },
      ({ answers }) => {
        // It is said once: the line was there already.
        assert.match(answers[0]!.text, /^Saved/);
        assert.doesNotMatch(answers[0]!.text, /without exception/);
        return [["done", { document: "d1" }]];
      },
    ]];
    assert.equal(live(await run()).length, 1);
  });

  it("makes a page from what changed, and gives what it is through with", async () => {
    doc("d1", "The trial is 14 days.\n\nOther words.");
    t.keeper.changed.push({ id: "secret", state: "refused" }, { id: "p0" });
    t.keeper.pages.set("p0", { title: "Edited", text: "By a person." });
    agent.scripts = [[
      () => [["read", { id: "d1" }], ["search", { query: "trial" }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /Cite it as \[D1\]\(d1\)\.\n\nThe trial is 14 days\./);
        assert.match(answers[1]!.text, /document "D1", id d1, at Knowledge\/D1\.md/);
        return [["write_page", { slug: "Free Trial", title: "Trial", text: `# Trial\n\nIt is 14 days. [D1](d1): "The trial is 14 days."${TOO}` }]];
      },
      () => [["done", { document: "d1" }]],
    ]];
    const progress: number[][] = [];
    const r = await run(5, (done, total) => void progress.push([done, total]));
    const [page] = live(r);
    assert.deepEqual({ ...page, id: "" }, { id: "", status: "live", slug: "free-trial", title: "Trial", text: `It is 14 days. [D1](d1): "The trial is 14 days."${TOO}` });
    assert.deepEqual([...r.result.done].sort(), ["d1", "p0", "secret"]);
    assert.deepEqual([r.result.failed, r.result.settled, r.result.findings, r.result.endedBy], [[], [], [], null]);
    assert.equal(r.cost, 0.03);
    assert.deepEqual(progress.at(-1), [3, 3]);
    assert.equal(agent.closed, 2);
    // It is told what is there, and never what it may not read.
    assert.match(agent.told[0]![0]!, /- edited \| Edited \| p0/);
    assert.match(agent.told[0]![0]!, /Closest to it: nothing\nNo page cites it\./);
    assert.doesNotMatch(agent.told.flat().join(), /secret/);
  });

  it("does nothing when nothing changed", async () => {
    const r = await run();
    assert.deepEqual([r.result.done, agent.told], [[], []]);
  });

  it("takes a line of links without a citation, and says when a new page has none", async () => {
    doc("d1", "The trial is 14 days.");
    const line = `The trial is 14 days. [D1](d1): "14 days"${TOO}`;
    const write = (slug: string, text: string): Ask => ["write_page", { slug, title: slug, text }];
    agent.scripts = [[
      () => [["read", { id: "d1" }], write("trial", line), write("prices", line), write("plans", `${line}\n\nSee also: [[trial]], [[prices]]`), write("seats", `${line}\n\n- See [[trial]] for the 30 days`)],
      ({ answers }) => {
        assert.deepEqual(answers.slice(1, 4).map((a) => /links to no other page/.test(a.text)), [false, true, false]);
        assert.match(refusal(answers, 4), /no citation/);
        return [["done", { document: "d1" }]];
      },
      () => [["done", { document: "d1" }]],
    ]];
    const r = await run();
    assert.deepEqual(live(r).map((p) => p.slug), ["trial", "prices", "plans"]);
  });

  it("puts nothing on a page that no document says", async () => {
    doc("d1", "The trial is 14 days.");
    t.keeper.pages.set("p1", { title: "Notes", text: 'Ask Sam.\n\n- Seats: 5. [D1](d1): "gone"' });
    const attempts: [string, RegExp][] = [
      ["The trial is 14 days.", /no citation/],
      ['It is 30 days. [D1](d1): "30 days"', /"30 days" is not in document d1/],
      ['The trial is 14 days. [D1](d1): "Trials:"', /only leads to what comes after it/],
      ['It is 14 days. [X](d9): "14 days"', /There is no document d9/],
      // One of the dream's own pages is no source.
      ['Ask Sam. [Notes](p1): "Ask Sam."', /There is no document p1/],
      ["## Empty", /say nothing from a document/],
    ];
    agent.scripts = [[
      () => attempts.map(([text]): Ask => ["write_page", { slug: "x", title: "X", text }]),
      ({ answers }) => {
        attempts.forEach(([, why], i) => assert.match(refusal(answers, i), why));
        return [["write_page", { slug: "...", title: "X", text: "x" }], ["write_page", { page: "d1", slug: "x", title: "X", text: "x" }], ["edit_page", { page: "d1", old: "14", new: "30" }], ["merge_page", { page: "d1", into: "p1" }]];
      },
      ({ answers }) => {
        assert.match(refusal(answers, 0), /slug/);
        for (const i of [1, 2, 3]) assert.match(refusal(answers, i), /You cannot write a document/);
        return [];
      },
    ]];
    const r = await run();
    assert.deepEqual(r.result.pages, []);
  });

  it("edits a page, keeps a person's lines, and says which lines no longer hold", async () => {
    doc("d1", "The trial is 14 days.");
    t.keeper.old.set("0", "The trial is 30 days.");
    const text = 'Ask Sam first.\n\n- It is 30 days. [D1](d1): "The trial is 30 days."\n- It is 14 days. [D1](d1): "14 days"';
    t.keeper.pages.set("p1", { title: "Trial", text });
    const until = '\n\n## History\n- Until 2026-12-24 it was 30 days. [D1](d1): "The trial is 30 days."';
    const edit = (old: string, next: string): Ask => ["edit_page", { page: "p1", old, new: next }];
    agent.scripts = [[
      ({ text }) => {
        assert.match(text, /Pages that cite it: trial \(p1\)/);
        return [["read", { id: "p1" }], edit("Ask Sam first.", ""), edit("nowhere", "x"), edit("days", "weeks"), edit("", "x"), edit("- It is 14 days.", "- It is 14 days now.")];
      },
      ({ answers }) => {
        assert.match(answers[0]!.text, /^Page "Trial", name trial, id p1\.\n\nAsk Sam/);
        assert.match(refusal(answers, 1), /A person wrote this line/);
        assert.match(refusal(answers, 2), /does not have this passage/);
        assert.match(refusal(answers, 3), /more than once/);
        assert.match(refusal(answers, 4), /does not have this passage/);
        assert.match(answers[5]!.text, /Saved: page p1, name trial\.\nThe documents do not say this any more.*\n- - It is 30 days\./);
        // Not an old version it has not read, and not above History.
        return [edit('- It is 30 days. [D1](d1): "The trial is 30 days."\n', ""), edit("now.", `now.`), ["read", { id: "d1", version: "0" }], ["read", { id: "d1", version: "new" }], ["read", { id: "d1", version: "7" }]];
      },
      ({ answers }) => {
        assert.equal(answers[0]!.refused, undefined);
        assert.match(answers[2]!.text, /as it was at version 0/);
        assert.match(refusal(answers, 3), /number from the file's history/);
        assert.match(refusal(answers, 4), /no such file/);
        return [edit("Ask Sam first.", 'Ask Sam first.\n- It was 30. [D1](d1): "The trial is 30 days."'), edit('"14 days"', `"14 days"${until}`)];
      },
      ({ answers }) => {
        assert.match(refusal(answers, 0), /only a line under History may cite it/);
        assert.equal(answers[1]!.text, "Saved: page p1, name trial.");
        return [["read", { id: "d1" }], ["done", { document: "d1" }]];
      },
    ]];
    const [page] = live(await run());
    assert.deepEqual(page, { id: "p1", status: "live", slug: "trial", title: "Trial", base: text, text: `Ask Sam first.\n\n- It is 14 days now. [D1](d1): "14 days"${until}` });
  });

  it("gives no page that ends as it was", async () => {
    doc("d1", "The trial is 14 days.");
    t.keeper.pages.set("p1", { title: "Trial", text: 'It is 14 days. [D1](d1): "14 days"' });
    agent.scripts = [[() => [["edit_page", { page: "p1", old: "It is", new: "Now" }], ["edit_page", { page: "p1", old: "Now", new: "It is" }]]]];
    assert.deepEqual((await run()).result.pages, []);
  });

  it("says by itself what nobody has accepted yet", async () => {
    doc("d1", "The trial is 14 days.\n\nSeats: 5.", "The trial is 30 days.\n\nSeats: 5.");
    agent.scripts = [[
      () => [["read", { id: "d1" }], ["write_page", { slug: "trial", title: "Trial", text: '- It is 14 days. [D1](d1): "14 days"\n- 5 seats. [D1](d1): "Seats: 5."\n- Too. [D8](d8): "As said."' }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /nobody has accepted yet/);
        const id = /page (\S+),/.exec(answers[1]!.text)![1]!;
        return [["edit_page", { page: id, old: "5 seats", new: "Five seats" }], ["done", { document: "d1" }]];
      },
    ]];
    const [page] = live(await run());
    assert.equal(page!.text, '- Not accepted yet: the line below.\n- It is 14 days. [D1](d1): "14 days"\n- Five seats. [D1](d1): "Seats: 5."\n- Too. [D8](d8): "As said."');
  });

  it("makes no page a person deleted, and none twice", async () => {
    doc("d1", "The trial is 14 days.");
    t.keeper.pages.set("p1", { title: "Trial", text: 'x [D1](d1): "14 days"' }).set("p2", { title: "Gone", text: "x" });
    t.keeper.trashed.add("p2");
    const make = (slug: string): Ask => ["write_page", { slug, title: "T", text: '14 days. [D1](d1): "14 days"' }];
    agent.scripts = [[
      () => [make("trial"), make("gone"), ["read", { id: "p2" }]],
      ({ answers }) => {
        assert.match(refusal(answers, 0), /Another page has this name: p1/);
        assert.match(refusal(answers, 1), /deleted by a person/);
        assert.match(refusal(answers, 2), /no such file/);
        return [];
      },
    ]];
    assert.deepEqual((await run()).result.pages, []);
  });

  it("puts a page away only when nothing on it is lost", async () => {
    doc("d1", "The trial is 14 days.\n\nSeats: 5.");
    const pages: [string, string, string][] = [
      ["p1", "One", 'Ask Sam.\n- 14 days. [D1](d1): "14 days"'],
      ["p2", "Two", '- 5 seats. [D1](d1): "Seats: 5."'],
      ["p3", "Three", '- 9 seats. [D1](d1): "Seats: 9."'],
      ["p4", "Four", '- 8 seats. [D1](d1): "Seats: 8."'],
    ];
    for (const [id, title, text] of pages) t.keeper.pages.set(id, { title, text });
    let made = "";
    agent.scripts = [[
      () => [["archive_page", { page: "p1" }], ["merge_page", { page: "p1", into: "p2" }], ["merge_page", { page: "p1", into: "p1" }], ["merge_page", { page: "p1", into: "p9" }], ["archive_page", { page: "p3" }], ["merge_page", { page: "p4", into: "p3" }]],
      ({ answers }) => {
        assert.match(refusal(answers, 0), /still has lines that hold:\n- - 14 days.*\n- Ask Sam\./);
        assert.match(refusal(answers, 1), /does not have these lines yet/);
        assert.match(refusal(answers, 2), /into itself/);
        refusal(answers, 3);
        assert.equal(answers[4]!.text, "Put away.");
        refusal(answers, 5);
        return [["write_page", { slug: "all", title: "All", text: 'Ask Sam.\n- 14 days. [D1](d1): "14 days"\n- 5 seats. [D1](d1): "Seats: 5."\n- Too. [D8](d8): "As said."' }]];
      },
      ({ answers }) => {
        made = /page (\S+),/.exec(answers[0]!.text)![1]!;
        return [["merge_page", { page: "p1", into: made }], ["merge_page", { page: "p2", into: made }], ["search", { query: "sam seats", kind: "page" }]];
      },
      ({ answers }) => {
        // The one it made is found, the ones it put away are not.
        assert.match(answers[2]!.text, /^- page "All", id \S+, name all\n- page "Four"[^\n]*$/);
        return [["write_page", { slug: "every", title: "Every", text: 'Ask Sam.\n- 14 days. [D1](d1): "14 days"\n- 5 seats. [D1](d1): "Seats: 5."\n- Too. [D8](d8): "As said."' }]];
      },
      ({ answers }) => {
        const every = /page (\S+),/.exec(answers[0]!.text)![1]!;
        return [["merge_page", { page: "p4", into: every }], ["merge_page", { page: every, into: made }], ["read", { id: "d1" }], ["done", { document: "d1" }]];
      },
    ]];
    const r = await run();
    const byId = Object.fromEntries(r.result.pages.map((p) => [p.id, p]));
    assert.deepEqual(Object.keys(byId).sort(), [made, "p1", "p2", "p3", "p4"].sort());
    assert.deepEqual(byId.p1, { id: "p1", status: "merged", slug: "one", title: "One", into: { id: made, slug: "all" } });
    assert.equal(byId.p3!.status, "archived");
    // The page it went into was one of this run's, and is gone.
    assert.deepEqual(byId.p4, { id: "p4", status: "archived", slug: "four", title: "Four", into: null });
  });

  it("follows a page through the merges after it", async () => {
    doc("d1", "Seats: 5.");
    for (const n of ["One", "Two", "Three"]) t.keeper.pages.set(n, { title: n, text: '- 5 seats. [D1](d1): "Seats: 5."' });
    agent.scripts = [[() => [["merge_page", { page: "One", into: "Two" }], ["merge_page", { page: "Two", into: "Three" }]]]];
    assert.deepEqual((await run()).result.pages.map((p) => p.status === "merged" && p.into), [{ id: "Three", slug: "three" }, { id: "Three", slug: "three" }]);
  });

  describe("on pages that were there", () => {
    const said = (n: number) => `Fact ${n}. [Old](old): "Fact number ${n}."`;
    const facts = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => said(from + i)).join("\n");
    const NEW = 'The trial is 14 days. [D1](d1): "14 days"';
    beforeEach(() => {
      doc("d1", "The trial is 14 days.");
      t.keeper.documents.set("old", { title: "Old", text: Array.from({ length: 60 }, (_, i) => `Fact number ${i + 1}.`).join("\n\n") });
    });
    const there = (id: string, text: string) => void t.keeper.pages.set(id, { title: id.toUpperCase(), text });
    const text = (r: AgentRun, id: string) => live(r).find((p) => p.id === id)?.text;
    const leftOut = async () => (JSON.parse((await files.read("agent.json"))!) as { leftOut?: { page: string; lines: string[]; reason: string }[] }).leftOut;

    it("leaves a line as it is when nothing about it changed, and a page its name", async () => {
      there("p1", `${NEW.replace("14 days.", "Two weeks.")}\n${facts(1, 2)}\n\n## History\n${said(3)}`);
      agent.scripts = [[
        () => [
          ["read", { id: "d1" }],
          ["edit_page", { page: "p1", old: "Fact 1.", new: "The first fact.", left_out: "It reads better." }],
          ["edit_page", { page: "p1", old: said(2), new: "" }],
          ["edit_page", { page: "p1", old: said(3), new: "" }],
          ["write_page", { page: "p1", slug: "x", title: "X", text: `${NEW}\n${said(1)}\n\n## History\n${facts(2, 3)}` }],
          ["write_page", { page: "p1", slug: "x", title: "X", text: `# X\n${facts(1, 2)}\n${NEW}\n\n## History\n${said(3)}` }],
        ],
        ({ answers }) => {
          for (const [at, n] of [[1, 1], [2, 2], [3, 3], [4, 2]] as const) assert.match(refusal(answers, at), new RegExp(`stay word for word:\\n- Fact ${n}\\.[^\\n]*$`));
          assert.match(answers[5]!.text, /^Saved: page p1, name p1\./);
          return [["done", { document: "d1" }]];
        },
      ]];
      const r = await run();
      assert.deepEqual(live(r).map((p) => [p.slug, p.title]), [["p1", "P1"]]);
      assert.match(text(r, "p1")!, /^Fact 1\.[^]*The trial is 14 days\./);
      assert.equal(await leftOut(), undefined);
    });

    it("lets a line change once its document says otherwise, is out of date, or is in question", async () => {
      t.keeper.documents.set("d2", { title: "D2", text: "Seats: 5." });
      there("p1", `${said(1)}\nSeats are 5. [D2](d2): "Seats: 5."\nGone. [Old](old): "Not there."\n${facts(4, 5)}`);
      t.keeper.findings.set("old", [{ id: "f1", reason: "Newer.", quote: "Fact number 1.", newer: "other", other: { id: "d2", quote: "Seats: 5." } }]);
      agent.scripts = [[
        () => [["read", { id: "d1" }], ["report", { a: "d1", b: "d2", verdict: "conflicts", a_quote: "14 days", b_quote: "Seats: 5.", reason: "They differ." }]],
        () => [["write_page", { page: "p1", text: `Seats, or not. [D2](d2): "Seats: 5."\n${facts(4, 5)}${TOO}` }]],
        ({ answers }) => {
          // No other words make it a fact that stands.
          assert.match(refusal(answers), /not in question:\n- Seats, or not\. .* Only this is in question: They differ\.$/);
          return [["write_page", { page: "p1", text: `${facts(4, 5)}${TOO}` }], ["done", { document: "d1" }]];
        },
      ]];
      const r = await run();
      assert.equal(text(r, "p1"), `${facts(4, 5)}${TOO}`);
    });

    it("lets a line about a disagreement change, open since an earlier run or settled in this one", async () => {
      const [open, settled] = ['Each account gets 25. [D3](d3): "gets 25."', 'Nobody says who pays. [D4](d4): "Ann pays."'];
      t.keeper.documents.set("d3", { title: "D3", text: "An account gets 25." }).set("d4", { title: "D4", text: "Ann pays." });
      t.keeper.findings.set("d3", [{ id: "f3", reason: "Some get none.", quote: "gets 25.", newer: null, other: { id: "d9", quote: "None." } }]);
      t.keeper.findings.set("d1", [{ id: "f4", reason: "Who pays?", quote: "", newer: null, other: { id: "d4", quote: "Ann pays." } }]);
      t.keeper.findings.set("d4", [{ id: "f4", reason: "Who pays?", quote: "Ann pays.", newer: null, other: { id: "d1", quote: "" } }]);
      there("p1", `${open}\n${settled}\n${facts(1, 2)}`);
      const next = `Ann pays. [D4](d4): "Ann pays."\n${facts(1, 2)}`;
      agent.scripts = [[() => [["read", { id: "d1" }], ["read", { id: "d4" }]], () => [["settle", { finding: "f4" }]], () => [["write_page", { page: "p1", text: next }], ["done", { document: "d1" }]]]];
      assert.equal(text(await run(), "p1"), next);
    });

    it("asks about a line that cites a part of what is in question, once", async () => {
      const row = "| Dreams | $25 | None | 200 a month |";
      t.keeper.documents.set("d3", { title: "D3", text: `${row}\n\nOther.` });
      const [platform, pro, whole] = ['The small plan has none. [D3](d3): "None | 200 a month"', 'Pro has 200 a month. [D3](d3): "200 a month"', `Three plans. [D3](d3): "${row}"`];
      agent.scripts = [[
        () => [["read", { id: "d1" }], ["report", { a: "d1", b: "d3", verdict: "conflicts", a_quote: "14 days", b_quote: row, reason: "D1 gives it to all." }]],
        () => [["write_page", { slug: "plans", title: "Plans", text: `${platform}\n${pro}\n${whole}${TOO}\n\n## History\n\nOnce. [D3](d3): "None"` }]],
        ({ answers }) => {
          assert.match(refusal(answers), /send it again word for word:\n- The small plan .* Only this is in question: D1 gives it to all\.\n- Pro has .*\n- Three plans\. [^\n]*$/);
          assert.doesNotMatch(refusal(answers), /cite only the part/);
          return [["write_page", { slug: "plans", title: "Plans", text: `${pro.replace("has", "gets")}\n${whole}${TOO}` }], ["done", { document: "d1" }]];
        },
      ]];
      agent.tidies = [[({ text }) => {
        assert.doesNotMatch(text, /In question/);
        return [];
      }]];
      // In other words it is the same question, which was answered.
      assert.equal(live(await run())[0]!.text, `${pro.replace("has", "gets")}\n${whole}${TOO}`);
    });

    it("takes off a page what turned out to be in question, whatever the model does", async () => {
      t.keeper.documents.set("d3", { title: "D3", text: "It costs 4." }).set("d4", { title: "D4", text: "It is old." });
      const lines = ['It costs 4. [D3](d3): "It costs 4."', 'It costs. [D3](d3): "costs 4"', 'An age. [D4](d4): "It is old."'];
      there("p1", `${lines.join("\n")}\n${facts(1, 2)}`);
      agent.scripts = [[
        () => [["read", { id: "d1" }], ["report", { a: "d1", b: "d3", verdict: "conflicts", a_quote: "The trial is", b_quote: "It costs 4.", reason: "Who pays?" }], ["report", { a: "d1", b: "d4", verdict: "conflicts", a_quote: "The trial is", b_quote: "It is old.", reason: "How old?" }]],
        // Nothing is asked about a document that is out of date as a whole.
        () => [["replaced", { document: "d4", by: "d1", by_quote: "14 days", reason: "D1 replaced it." }], ["edit_page", { page: "p1", old: said(1), new: `${said(1)}\n${NEW}` }], ["done", { document: "d1" }]],
      ]];
      agent.tidies = [[({ text }) => {
        assert.match(text, /disagree on\. Take out each [^\n]*:\n- p1: It costs 4\. [^\n]*\n {2}In question: Who pays\?\n- p1: It costs\. /);
        assert.doesNotMatch(text, /How old/);
        return [];
      }]];
      assert.equal(text(await run(), "p1"), `${lines[1]}\n${said(1)}\n${NEW}\n${said(2)}`);
    });

    it("makes room on a full page, and asks why a fact goes that no other page says", async () => {
      there("p1", facts(1, 40));
      there("p2", `${facts(1, 1)}\nToo. [D8](d8): "As said."`);
      agent.scripts = [[
        () => [
          ["read", { id: "d1" }],
          ["edit_page", { page: "p1", old: said(2), new: "" }],
          ["edit_page", { page: "p1", old: said(1), new: NEW }],
          ["edit_page", { page: "p1", old: said(2), new: "" }],
        ],
        ({ answers }) => {
          assert.match(refusal(answers, 1), /word for word/);
          // The other page still says the first one.
          assert.match(answers[2]!.text, /^Saved/);
          assert.match(refusal(answers, 3), /word for word/);
          return [["edit_page", { page: "p1", old: said(2), new: 'It ends. [D1](d1): "The trial"' }]];
        },
        ({ answers }) => {
          assert.match(refusal(answers), /say in left_out why nobody needs it:\n- Fact 2\.[^\n]*$/);
          return [["edit_page", { page: "p1", old: said(2), new: 'It ends. [D1](d1): "The trial"', left_out: "Done long ago." }], ["done", { document: "d1" }]];
        },
      ]];
      const r = await run();
      assert.doesNotMatch(text(r, "p1")!, /Fact 2\./);
      assert.deepEqual(await leftOut(), [{ page: "p1", lines: [said(2)], reason: "Done long ago." }]);
    });

    it("merges two pages, and loses a fact of neither without a reason", async () => {
      const other = 'Too. [D8](d8): "As said."';
      there("p1", `${facts(1, 2)}\n${other}`);
      there("p2", `${facts(3, 4)}\n${other}`);
      there("p3", `${facts(5, 6)}\n${other}\nBy a person.`);
      there("p4", `${facts(7, 8)}\n${facts(9, 10)}\n${other}`);
      agent.scripts = [[() => [["read", { id: "d1" }]], () => [["done", { document: "d1" }]]]];
      agent.tidies = [[
        () => [
          ["edit_page", { page: "p1", old: said(2), new: `${facts(2, 3)}` }],
          ["merge_page", { page: "p2", into: "p1" }],
          ["merge_page", { page: "p2", into: "p1", left_out: "Four is old." }],
          ["edit_page", { page: "p1", old: said(3), new: "" }],
          ["edit_page", { page: "p1", old: said(1), new: 'First. [Old](old): "Fact number 1."' }],
          ["archive_page", { page: "p3", left_out: "Nobody reads it." }],
          ["archive_page", { page: "p4" }],
          ["archive_page", { page: "p4", left_out: "The document says it." }],
        ],
        ({ answers }) => {
          assert.match(refusal(answers, 1), /does not have these lines yet:\n- Fact 4\.[^\n]*\nOr say in left_out/);
          assert.equal(answers[2]!.text, "Put away.");
          assert.match(refusal(answers, 3), /No page would say this any more[^\n]*\n- Fact 3\./);
          assert.match(answers[4]!.text, /^Saved/);
          assert.doesNotMatch(refusal(answers, 5), /left_out/);
          assert.match(refusal(answers, 6), /Or say in left_out/);
          assert.equal(answers[7]!.text, "Put away.");
          return [];
        },
      ]];
      const r = await run();
      assert.match(text(r, "p1")!, /^First\.[^\n]*\nFact 2\.[^\n]*\nFact 3\./);
      assert.deepEqual((await leftOut())!.map((l) => [l.page, l.lines.length, l.reason]), [["p2", 1, "Four is old."], ["p4", 4, "The document says it."]]);
    });
  });

  it("only reports what is wrong in a document, in words that are there", async () => {
    doc("d1", "The trial is 30 days.");
    doc("d2", "The trial is 14 days now.", "Nothing yet.");
    doc("d3", "A trial takes 14 days.");
    const base = { a: "d1", b: "d3", verdict: "a_outdated", a_quote: "The trial is 30 days.", b_quote: "A trial takes 14 days.", reason: "D3 is newer.", a_correction: "The trial is 14 days." };
    agent.scripts = [[
      () => [["report", { ...base, a_quote: "31 days" }], ["report", { ...base, b_quote: "15 days" }], ["report", { ...base, b: "d1", b_quote: base.a_quote }], ["report", { ...base, b: "p1" }], ["report", base], ["report", { ...base, reason: "Said again." }], ["report", { ...base, b: "d2", b_quote: "14 days now" }]],
      ({ answers }) => {
        assert.match(refusal(answers, 0), /a_quote is not in a/);
        assert.match(refusal(answers, 1), /b_quote is not in b/);
        assert.match(refusal(answers, 2), /same document/);
        assert.match(refusal(answers, 3), /not a document you can read/);
        assert.equal(answers[4]!.text, "Saved.");
        return [["report", { ...base, b: "d2", b_quote: "14 days now", verdict: "conflicts", a_correction: "The trial is 99 days." }]];
      },
      ({ answers }) => {
        assert.match(answers[0]!.text, /The correction of "D1" was left out/);
        return [];
      },
    ]];
    const r = await run();
    const [first, second] = r.result.findings;
    assert.equal(r.result.findings.length, 2);
    assert.deepEqual([first!.kind, first!.reason, first!.targets[0]!.newText === undefined, first!.evidence[0]!.id], ["outdated", "Said again.", true, "d3"]);
    // What it rests on is not accepted, so a person chooses.
    assert.equal(second!.kind, "conflict");
    assert.match(second!.reason, /What D2 says is not accepted yet/);
    assert.deepEqual(r.result.pages, []);
  });

  it("settles only a disagreement it was shown", async () => {
    doc("d1", "The trial is 14 days.");
    t.keeper.findings.set("d1", [{ id: "f1", reason: "They differ.", quote: "14 days", other: { id: "d2", quote: "30 days" } }]);
    agent.scripts = [[
      () => [["settle", { finding: "f1" }], ["read", { id: "d1" }], ["settle", { finding: "f1", reason: "Same now." }], ["settle", { finding: "f1", reason: "Again." }]],
      ({ answers }) => {
        assert.match(refusal(answers, 0), /No document you read/);
        assert.match(answers[1]!.text, /Open disagreement f1: They differ\. Here: "14 days"\. In document d2: "30 days"/);
        return [["done", { document: "d1" }]];
      },
    ]];
    assert.deepEqual((await run()).result.settled, ["f1"]);
  });

  it("looks around: folders, long files a part at a time, and history", async () => {
    doc("d1", Array.from({ length: 3000 }, (_, i) => `Line ${i + 1} ${"x".repeat(30)}`).join("\n"));
    t.keeper.events.push(
      { kind: "doc.created", at: "2026-12-01T10:00:00.000Z", actor: { name: "Sam" }, fields: { version: 0, text: "y".repeat(600) } },
      { kind: "doc.edited", at: "2026-12-02T10:00:00.000Z", actor: { name: "Kim" }, fields: { version: 1, gone: "old" } },
      { kind: "pr.merged", at: "2026-12-03T10:00:00.000Z", actor: { name: "GitHub" }, fields: {} },
    );
    agent.scripts = [[
      () => [["list"], ["list", { after: "f1" }], ["list", { folder: "Knowledge" }], ["list", { folder: "nowhere" }], ["search", { query: "zzz" }], ["read", { id: "d1" }], ["read", { id: "d1", from: 2999 }], ["history", { id: "d1" }], ["history", { id: "d1", before: 3 }], ["history", { id: "d9" }], ["fly"], ["read", { from: "1" }]],
      ({ answers }) => {
        const said = answers.map((a) => a.text);
        assert.equal(said[0], "- Knowledge/\nThere is more: after is f1");
        assert.equal(said[1], "- Knowledge/");
        assert.equal(said[2], "Nothing is there.");
        assert.match(refusal(answers, 3), /could not be listed \(400\)/);
        assert.equal(said[4], "Nothing was found.");
        assert.match(said[5]!, / Lines 1 to \d+ of 3000\.\n\nLine 1 /);
        assert.match(said[6]!, / Lines 2999 to 3000 of 3000\.\n\nLine 2999 x+\nLine 3000 x+$/);
        assert.match(said[7]!, /^- 2026-12-01T10:00 Sam: doc\.created, version 0\. new: "y{500}…"\n- 2026-12-02T10:00 Kim: doc\.edited, version 1\. removed: "old"\n- 2026-12-03T10:00 GitHub: pr\.merged\nThere is more: before is 3$/);
        assert.doesNotMatch(said[8]!, /There is more/);
        refusal(answers, 9);
        assert.match(refusal(answers, 10), /no such tool/);
        assert.match(refusal(answers, 11), /input\.from must be integer/);
        return [];
      },
    ]];
    await run();
  });

  it("is told of a deleted document, and of what cites it, its own pages too", async () => {
    doc("d1", "Seats: 5.");
    t.keeper.pages.set("p1", { title: "Seats", text: 'x [D1](d1): "Seats: 5."' });
    agent.scripts = [[() => [["read", { id: "d1" }], ["write_page", { slug: "more", title: "More", text: `5 seats. [D1](d1): "Seats: 5."${TOO}` }]], () => [["done", { document: "d1" }]]]];
    for (let i = 0; i < 7; i++) t.keeper.changed.push({ id: `gone${i}`, state: "deleted" });
    t.keeper.changed.push({ id: "gone7", state: "deleted" });
    agent.scripts[0]!.push(() => [0, 1, 2, 3, 4, 5, 6].map((i): Ask => ["done", { document: `gone${i}` }]));
    agent.scripts.push([({ text }) => {
      assert.match(text, /- more \| More \| /);
      assert.match(text, /Document gone7 was deleted.*\nNo page cites it\./);
      return [["done", { document: "gone7" }]];
    }]);
    const r = await run();
    assert.equal(r.result.done.length, 9);
    assert.deepEqual(r.result.failed, []);
  });

  it("names the pages only while there are not too many", async () => {
    doc("d1", "x");
    for (let i = 0; i < 201; i++) t.keeper.pages.set(`p${i}`, { title: `P${i}`, text: "x" });
    await run();
    assert.match(agent.told[0]![0]!, /There are 201 pages\. Search for the ones you need\./);
  });

  it("reminds it once of what it did not finish, and then leaves that for the next run", async () => {
    doc("d1", "x");
    doc("d2", "y");
    agent.scripts = [[() => [["done", { document: "d1" }], ["done", { document: "d9" }]], () => [["read", { id: "d1" }]], () => [["done", { document: "d1" }], ["done", { document: "d1" }]], () => []]];
    const r = await run();
    assert.match(agent.told[0]![1]!, /You have not read it\.\nThis is not one of/);
    assert.match(agent.told[0]![4]!, /You did not call done for d2/);
    assert.deepEqual([r.result.done, r.result.failed], [["d1"], [{ id: "d2", error: "The dream did not finish with it." }]]);
  });

  it("is through with a document only once it saw it, and saw that what it wrote was saved", async () => {
    doc("d1", "The trial is 14 days.");
    t.keeper.pages.set("p1", { title: "Notes", text: "Ask Sam." });
    const write = (text: string): Ask => ["write_page", { slug: "trial", title: "Trial", text }];
    const done: Ask = ["done", { document: "d1" }];
    agent.scripts = [[
      () => [["read", { id: "d1" }], done],
      ({ answers }) => {
        assert.match(refusal(answers, 1), /you had not seen it yet/);
        // Said before the page it is about, and heard after it.
        return [done, write('It is 14 days.\n\nSam: 14. [D1](d1): "fourteen"\nToo. [D1](d1): "xiv"')];
      },
      ({ answers }) => {
        assert.match(refusal(answers, 0), /in this same reply was refused/);
        assert.match(refusal(answers, 1), /no citation/);
        return [];
      },
      ({ text }) => {
        assert.match(text, /You did not call done for d1/);
        return [["fly me to Sam"], ["archive_page", { page: "p1" }], done];
      },
      ({ answers }) => {
        refusal(answers, 2);
        // Looking for what is not there keeps nothing from being saved.
        return [["read", { id: "d9" }], write(`It is 14 days. [D1](d1): "14 days"${TOO}`), done];
      },
    ]];
    const replies: AgentReply[] = [];
    const r = await run(5, undefined, (reply) => void replies.push(reply));
    assert.deepEqual([live(r).map((p) => p.slug), r.result.done], [["trial"], ["d1"]]);
    // The log has the reasons, and not a word of a document or of the model's.
    const late = "a write in the same reply was refused";
    assert.deepEqual(replies.map((x) => x.calls.map((c) => [c.tool, c.refused])), [
      [["read", null], ["done", "read in the same reply"]],
      [["done", late], ["write_page", "no citation (1), quote not in its document (2)"]],
      [],
      [["unknown", "no such tool"], ["archive_page", "lines would be lost"], ["done", late]],
      [["read", "no such file"], ["write_page", null], ["done", null]],
    ]);
    assert.deepEqual([...new Set(replies.map((x) => x.step))], ["both"]);
  });

  it("stops before it could spend more than its limit, and the next run goes on from there", async () => {
    for (let i = 0; i < 17; i++) doc(`d${i}`, `x${i}`);
    agent.tokens = 100_000;
    const r = await run(4.005);
    // A dollar a request here, two for each conversation, and one more could go over.
    assert.equal(r.cost, 4);
    assert.deepEqual([r.result.endedBy, r.result.done.length, r.result.failed], ["limit", 16, []]);
    const nothing = await run(0.005);
    assert.deepEqual([nothing.result.endedBy, nothing.result.done, nothing.cost], ["limit", [], 0]);
  });

  it("says of what is open when one document replaced the other, and writes a reason without escaped quotes", async () => {
    doc("d1", "Seats: 5.");
    doc("d2", "Seats: 9.");
    const about = (newer: "this" | "other" | null) => [{ id: "f1", reason: "Seats.", quote: "Seats: 5.", other: { id: "d2", quote: "Seats: 9." }, newer }];
    t.keeper.findings.set("d1", about("other"));
    t.keeper.findings.set("d2", about("this"));
    agent.scripts = [[
      () => [["read", { id: "d1" }], ["read", { id: "d2" }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /Open disagreement f1: Seats\. One replaced the other, so this is no open question: the other one holds now, and this document is out of date\. Here:/);
        assert.match(answers[1]!.text, /no open question: this document holds now, and the other one is out of date\. Here:/);
        return [["report", { a: "d1", b: "d2", verdict: "conflicts", a_quote: "Seats: 5.", b_quote: "Seats: 9.", reason: 'In \\"D1\\" it is 5.' }], ["done", { document: "d1" }], ["done", { document: "d2" }]];
      },
    ]];
    assert.equal((await run()).result.findings[0]!.reason, 'In "D1" it is 5.');
    t.keeper.findings.set("d1", about(null));
    agent.scripts = [[
      () => [["read", { id: "d1" }], ["read", { id: "d2" }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /Open disagreement f1: Seats\. Here:/);
        return [["done", { document: "d1" }], ["done", { document: "d2" }]];
      },
    ]];
    await run();
  });

  it("does not begin a few documents that will not fit in what is left", async () => {
    for (let i = 0; i < 17; i++) doc(`d${i}`, `x${i}`);
    agent.tokens = 100_000;
    agent.most = 1;
    // The first few took two dollars. The next would be cut off after one.
    const r = await run(3);
    assert.deepEqual([r.result.endedBy, r.result.done.length, r.cost], ["limit", 8, 2]);
  });

  it("begins fewer when only fewer will fit", async () => {
    for (let i = 0; i < 17; i++) doc(`d${i}`, `x${i}`);
    agent.tokens = 100_000;
    agent.most = 1;
    const all = (tool: string, field: string, from: number, to: number) => Array.from({ length: to - from }, (_, i): Ask => [tool, { [field]: `d${from + i}` }]);
    // The first eight took two dollars, and four of the others take half.
    const cheaper: Turn = () => ([agent.tokens, agent.most] = [50_000, 0.5], all("done", "document", 0, 8));
    agent.scripts = [[() => all("read", "id", 0, 8), cheaper]];
    const r = await run(3.5);
    assert.deepEqual([r.result.endedBy, r.result.done.length, r.cost], ["limit", 12, 3]);
  });

  it("reads the text as it is now when the version says so in a word", async () => {
    doc("d1", "x");
    agent.scripts = [[
      () => [["read", { id: "d1", version: "latest" }]],
      ({ answers }) => {
        assert.match(answers[0]!.text, /Cite it as \[D1\]/);
        return [["done", { document: "d1" }]];
      },
    ]];
    assert.deepEqual((await run()).result.done, ["d1"]);
  });

  it("does not start on a model whose price is not known", async () => {
    doc("d1", "x");
    agent.most = null;
    await assert.rejects(run(), /What this model costs is not known here/);
    // Another model answered than the one that was asked: nothing more is spent on it.
    for (let i = 0; i < 8; i++) doc(`d${i}`, "x");
    agent.most = 0.01;
    agent.model = "mystery";
    assert.equal((await run()).result.endedBy, "limit");
  });

  it("ends when the model is not there", async () => {
    for (let i = 0; i < 40; i++) doc(`d${i}`, "x");
    const down: Turn = () => new ModelAnswerError("The model could not be reached.");
    agent.scripts = [[down], [() => new ModelAnswerError("The model stopped (refusal).")], [() => [["read", { id: "d16" }]], () => [["done", { document: "d16" }]]], [down], [down]];
    const r = await run();
    // The second conversation worked, so it went on. The last three did not.
    assert.equal(r.result.endedBy, null);
    assert.deepEqual([...new Set(r.result.failed.map((f) => f.error))], ["The model could not be reached.", "The model stopped (refusal).", "The dream did not finish with it."]);
    agent.scripts = [[down], [down], [down]];
    const none = await run();
    assert.deepEqual([none.result.endedBy, none.result.failed.length, agent.scripts.length], ["model", 24, 0]);
  });

  it("ends when the vault does", async () => {
    doc("d1", "x");
    agent.scripts = [[() => {
      t.keeper.fail.push(500, 500, 500, 500);
      return [["read", { id: "d1" }]];
    }]];
    await assert.rejects(run(), /could not be reached/);
    assert.equal(agent.closed, 1);
  });

  it("goes on where one that was cut off stopped", async () => {
    for (let i = 0; i < 9; i++) doc(`d${i}`, "Seats: 5.");
    agent.scripts = [
      [() => [["write_page", { slug: "seats", title: "Seats", text: '5. [D0](d0): "Seats: 5."\n5. [D1](d1): "Seats: 5."' }], ...Array.from({ length: 8 }, (_, i): Ask => ["read", { id: `d${i}` }])], () => Array.from({ length: 8 }, (_, i): Ask => ["done", { document: `d${i}` }])],
      [() => new Error("The power went out.")],
    ];
    await assert.rejects(run(), /power/);
    agent.told = [];
    const r = await go();
    assert.equal(live(r)[0]!.slug, "seats");
    assert.deepEqual([r.result.done.length, r.result.failed], [9, []]);
    // Only the last of them was left.
    assert.equal(agent.told.length, 1);
  });

  describe("with no pages", () => {
    beforeEach(() => void (pages = false));

    it("writes the index though its money ran out, and says where the documents are that it did not read", async () => {
      for (let i = 0; i < 30; i++) doc(`d${i}`, `x${i}`);
      t.keeper.changed.push({ id: "gone", state: "deleted" });
      agent.tokens = 100_000;
      agent.tidies = [[() => [["start_page", { text: "- Read: [D0](d0)\n- Not yet: [D29](d29)" }]]]];
      // A dollar a request, two for eight documents: a second eight would leave nothing for the index.
      const r = await run(3.5);
      assert.deepEqual([r.result.endedBy, r.result.done.length, r.result.read, r.cost], ["limit", 8, 8, 4]);
      assert.deepEqual(r.result.start, ["- Read: [D0](d0)", "- Not yet: [D29](d29)"]);
      const [told] = agent.toldToTidy[0]!;
      assert.match(told!, /Not read yet:\n- \[D8\]\(d8\) begins: "x8"\n[^]*- \[D29\]\(d29\) begins: "x29"/);
      assert.doesNotMatch(told!, /gone/);
    });

    it("asks for a correction of each place that says the same", async () => {
      doc("d1", "Files are shared at once.\n\nA teammate sees a file at once.\n\nSaved is shared.");
      doc("d2", "New files are private.");
      const old = (a_quote: string, a_correction: string, a_also: string[] = []): Ask => ["report", { a: "d1", b: "d2", verdict: "a_outdated", a_quote, b_quote: "New files are private.", about: "new files", reason: "They are private now.", a_correction, a_also }];
      agent.scripts = [[
        () => [["read", { id: "d1" }], ["read", { id: "d2" }]],
        () => [old("Files are shared at once.", "Files are private at first.", ["A teammate sees a file at once.", "Saved is shared."])],
        ({ text }) => {
          assert.match(text, /These say the same in d1 and have no correction[^]*- A teammate sees a file at once\.\n- Saved is shared\./);
          return [old("A teammate sees a file at once.", "A teammate sees a file once you share it.")];
        },
        ({ text }) => (assert.doesNotMatch(text, /say the same/), [["done", { document: "d1" }], ["done", { document: "d2" }]]),
      ]];
      const { result } = await run();
      assert.deepEqual(result.findings.map((f) => f.targets.map((x) => [x.anchor!.exact, x.newText])), [
        [["Files are shared at once.", "Files are private at first."], ["Saved is shared.", undefined]],
        [["A teammate sees a file at once.", "A teammate sees a file once you share it."]],
      ]);
    });

    it("reports what disagrees, writes the index, and leaves the pages that are there alone", async () => {
      doc("d1", "Seats: 5.");
      doc("d2", "Seats: 9.");
      t.keeper.changed.push({ id: "d3", state: "deleted" });
      t.keeper.documents.set("d4", { title: "D4", text: "Beside." });
      t.keeper.listed = ["d1", "d4", "d8"];
      t.keeper.pages.set("p1", { title: "Seats", text: `- Seats: 5. [D4](d4): "Beside."${TOO}` }).set("s1", { title: "__index__", text: "## Where to look\n\n- Seats: [[seats]]\n- Said: [D8](d8)\n\n## Only you can say\n\n- Who pays? See [D8](d8)." });
      agent.scripts = [[
        ({ text }) => {
          assert.doesNotMatch(text, /page|d3/i);
          return [["read", { id: "d1" }], ["read", { id: "d2" }], ["search", { query: "Seats" }], ["read", { id: "p1" }], ["write_page", { slug: "x", title: "X", text: "x" }]];
        },
        ({ answers }) => {
          assert.doesNotMatch(answers[2]!.text, /p1/);
          assert.match(refusal(answers, 3), /no such file/);
          assert.match(refusal(answers, 4), /no such tool/);
          return [["report", { a: "d1", b: "d2", verdict: "conflicts", a_quote: "Seats: 5.", b_quote: "Seats: 9.", about: "seats", reason: "Nobody decided." }]];
        },
        () => [["done", { document: "d1" }], ["done", { document: "d2" }]],
      ]];
      agent.tidies = [[
        ({ text }) => {
          assert.doesNotMatch(text, /seats\]\]|Pages \(/);
          assert.match(text, /led to these through pages[^\n]*\n- \[D4\]\(d4\)\n\nWhere to look, as it was:\n- Said: \[D8\]\(d8\)$/);
          return [["start_page", { text: "- Seats: [D1](d1)" }]];
        },
        ({ answers }) => {
          assert.match(refusal(answers), /none of them leads to these documents:\n- \[D2\]\(d2\)\n/);
          return [["start_page", { text: "- Seats: [[seats]]" }], ["start_page", { text: Array(31).fill("- Seats: [D1](d1)").join("\n") }], ["start_page", { text: "- Seats: [D1](d1), [D2](d2)\n- Beside: [D4](d4)" }]];
        },
        ({ answers }) => {
          assert.match(refusal(answers, 0), /no page or document seats/);
          assert.match(refusal(answers, 1), /At most 30 lines/);
          assert.equal(answers[2]!.text, "Saved.");
          return [];
        },
      ]];
      const steps: string[] = [];
      const r = await run(5, undefined, (reply) => void steps.push(reply.step));
      assert.deepEqual([...new Set(steps)], ["check", "index"]);
      assert.deepEqual(r.result.pages, []);
      assert.equal(r.result.findings.length, 1);
      assert.deepEqual([...r.result.done].sort(), ["d1", "d2", "d3"]);
      assert.deepEqual(r.result.start, ["- Seats: [D1](d1), [D2](d2)", "- Beside: [D4](d4)"]);
    });

    it("drops a line that led to a page or to a document that is gone, without asking the model", async () => {
      t.keeper.changed.push({ id: "d3", state: "deleted" });
      t.keeper.pages.set("s1", { title: "__index__", text: "## Where to look\n\n- Seats: [[seats]]\n- Gone: [D3](d3)\n- Said: [D8](d8)" });
      const r = await run();
      assert.equal(r.cost, 0);
      assert.deepEqual([r.result.done, r.result.start], [["d3"], ["- Said: [D8](d8)"]]);
    });

    it("is through with a document once the judge is, and asks nobody to write", async () => {
      agent.checker = new ScriptedAgent();
      agent.checker.checks = true;
      doc("d1", "Seats: 5.");
      doc("d2", "Seats: 9.");
      agent.finds = [[
        () => [["read", { id: "d1" }], ["read", { id: "d2" }]],
        () => [["note", { a: "d1", b: "d2", a_quote: "Seats: 5.", b_quote: "Seats: 9.", why: "Seats." }]],
        () => [["done", { document: "d1" }], ["done", { document: "d2" }]],
      ]];
      agent.checker.scripts = [[() => [["report", { a: "d1", b: "d2", verdict: "conflicts", a_quote: "Seats: 5.", b_quote: "Seats: 9.", about: "seats", reason: "Nobody decided." }], ["done", { document: "d1" }], ["done", { document: "d2" }]]]];
      agent.tidies = [[({ text }) => (assert.match(text, /\[D1\]\(d1\)\n- \[D2\]\(d2\)/), [["start_page", { text: "- Seats: [D1](d1), [D2](d2)" }]])]];
      const r = await run();
      assert.deepEqual([r.result.done, r.result.findings.length, r.result.pages, agent.told], [["d1", "d2"], 1, [], []]);
      assert.deepEqual(r.result.start, ["- Seats: [D1](d1), [D2](d2)"]);
    });
  });

  describe("at the end", () => {
    const cited = (n: number, id = "d1") => `- Fact ${n}. [${id.toUpperCase()}](${id}): "Seats: 5."`;
    const many = (n: number) => `${Array.from({ length: n }, (_, i) => cited(i)).join("\n")}${TOO}`;
    const start = (text: string): Ask => ["start_page", { text }];
    const startOf = (text: string) => t.keeper.pages.set("s1", { title: "__index__", text });

    it("looks at all pages together: puts away, merges, shortens, and says where to look", async () => {
      doc("d1", "Seats: 5.");
      t.keeper.pages.set("p1", { title: "Long", text: many(50) }).set("p2", { title: "Twin", text: `${cited(1)}\nAsk Sam.${TOO}` }).set("p3", { title: "Links", text: `${cited(2)}${TOO}\n\nSee [[twin]]. [D1](d1): "Seats: 5."\n\nSee also: [[twin]], [[gone]]` });
      startOf("Open: 1\n\n## Where to look\n\n- Seats: [[twin]]\n\nWords");
      agent.tidies = [[
        ({ text }) => {
          assert.match(text, /- long \| Long \| p1 \| 51 lines, too long, from 2 documents, nearly all of it from d1/);
          assert.match(text, /- twin \| Twin \| p2 \| 3 lines, from 2 documents\n/);
          assert.match(text, /Documents read just now:\n- \[D1\]\(d1\)/);
          assert.match(text, /Where to look, as it was:\n- Seats: \[\[twin\]\]$/);
          assert.doesNotMatch(text, /__index__/i);
          return [["merge_page", { page: "p2", into: "p1" }], ["edit_page", { page: "p1", old: cited(3), new: `${cited(3)}\n${cited(90)}` }], ["write_page", { page: "p1", slug: "long", title: "Long", text: `Ask Sam.\n${cited(1)}${TOO}` }], ["merge_page", { page: "p2", into: "p1" }], ["write_page", { slug: "__index__", title: "Start", text: many(1) }]];
        },
        ({ answers }) => {
          // What the dream wrote may go. What a person wrote may not.
          assert.match(refusal(answers, 0), /these lines yet:\n- Ask Sam\.$/);
          assert.match(refusal(answers, 1), /at most 40 short lines/);
          assert.deepEqual(answers.slice(2, 4).map((a) => a.refused), [undefined, undefined]);
          assert.match(refusal(answers, 4), /written for you/);
          return [start("- Seats"), start("Seats: [[long]]"), start("- Seats: [[twin]]"), start("- Seats: [D9](d9)"), start(`- ${"Seats ".repeat(30)}: [[long]]`), start(Array(26).fill("- Seats: [[long]]").join("\n")), start("- Seats: [[long]], [D1](d1)")];
        },
        ({ answers }) => {
          for (const [i, why] of [/is a bullet/, /is a bullet/, /no page or document twin/, /no page or document d9/, /few words/, /At most 15/].entries()) assert.match(refusal(answers, i), why);
          assert.equal(answers[6]!.text, "Saved. These pages are not named, and are added at the end: links.");
          return [];
        },
      ]];
      const steps: string[] = [];
      const r = await run(5, undefined, (reply) => void steps.push(reply.step));
      assert.deepEqual(steps, ["both", "both", "tidy", "tidy"]);
      assert.deepEqual(r.result.start, ["- Seats: [[long]], [D1](d1)", "- Links: [[links]]"]);
      assert.equal(live(r).find((p) => p.id === "p3")!.text, `${cited(2)}${TOO}\n\nSee [[long]]. [D1](d1): "Seats: 5."\n\nSee also: [[long]], [[gone]]`);
      assert.deepEqual(r.result.pages.find((p) => p.id === "p2"), { id: "p2", status: "merged", slug: "twin", title: "Twin", into: { id: "p1", slug: "long" } });
    });

    it("keeps no page that says what one document says, and leads to the document instead", async () => {
      doc("d1", "Seats: 5.");
      t.keeper.documents.set("d2", { title: "D2", text: "Seats: 5." });
      t.keeper.pages
        .set("p1", { title: "One", text: cited(1) })
        .set("p2", { title: "Sams", text: `Ask Sam.\n${cited(1)}` })
        .set("p3", { title: "Two", text: `${cited(1)}${TOO}\nSee [[one]] and [[one|the seats]]. [D1](d1): "Seats: 5."\n\nSee also: [[one]]` })
        .set("p4", { title: "Lost", text: cited(1, "d9") })
        .set("p5", { title: "Put", text: cited(1, "d2") })
        .set("p6", { title: "Away", text: cited(1, "d9") })
        .set("p7", { title: "Binned", text: "x" });
      t.keeper.trashed.add("p7");
      startOf("## Where to look\n- Binned: [[binned]]\n- Seats: [[one]]\n- Put: [[put]]\n- Away: [[away]]\n- Old: [D7](d7)\n- Too: [D1](d1) (partly out of date)");
      agent.tidies = [[() => [["archive_page", { page: "p5" }], ["archive_page", { page: "p6" }]], () => new ModelAnswerError("Busy.")]];
      const r = await run();
      assert.deepEqual(r.result.pages.filter((p) => p.status !== "live").map((p) => p.id).sort(), ["p1", "p5", "p6"]);
      assert.deepEqual(r.result.start, ["- Seats: [D1](d1)", "- Put: [D2](d2)", "- Too: [D1](d1)", "- Sams: [[sams]]", "- Lost: [[lost]]", "- Two: [[two]]"]);
      assert.deepEqual(live(r).map((p) => [p.id, p.text]), [["p3", `${cited(1)}${TOO}\nSee D1 and the seats. [D1](d1): "Seats: 5."\n`]]);
      assert.equal(r.result.endedBy, null);
    });

    it("makes no page of what is nearly all in one document, and keeps none that grew so", async () => {
      doc("d1", "Seats: 5.");
      const six = Array.from({ length: 6 }, (_, i) => cited(i)).join("\n");
      agent.scripts = [[
        () => [["read", { id: "d1" }], ["write_page", { slug: "six", title: "Six", text: `${six}${TOO}` }], ["write_page", { slug: "seats", title: "Seats", text: `${cited(0)}${TOO}` }]],
        ({ answers }) => {
          assert.match(refusal(answers, 1), /nearly all of this page is what one document says/);
          return [["edit_page", { page: /page (\S+),/.exec(answers[2]!.text)![1]!, old: cited(0), new: six }], ["done", { document: "d1" }]];
        },
      ]];
      agent.tidies = [[({ text }) => {
        assert.match(text, /seats \| Seats \| \S+ \| 7 lines, from 2 documents, nearly all of it from d1/);
        return [start("- Seats: [[seats]]")];
      }]];
      const r = await run();
      assert.deepEqual([r.result.pages, r.result.start], [[], ["- Seats: [D1](d1)"]]);
    });

    it("asks once about documents that nothing leads to", async () => {
      for (const id of ["d1", "d2", "d3", "d4", "d5"]) doc(id, `Of ${id}.`);
      const made = 'One. [D1](d1): "Of d1."\nTwo. [D2](d2): "Of d2."';
      agent.scripts = [[
        () => ["d1", "d2", "d3", "d4", "d5"].map((id): Ask => ["read", { id }]),
        () => [["write_page", { slug: "both", title: "Both", text: made }], ["replaced", { document: "d5", by: "d4", by_quote: "Of d4.", reason: "D4 replaced it." }], ...["d1", "d2", "d3", "d4", "d5"].map((document): Ask => ["done", { document }])],
      ]];
      agent.tidies = [[
        () => [start("- Both: [[both]]")],
        ({ answers }) => {
          assert.match(refusal(answers), /to these documents:\n- \[D3\]\(d3\)\n- \[D4\]\(d4\)\nAdd the topics/);
          return [start("- Both: [[both]]\n- Three: [D3](d3)")];
        },
        ({ answers }) => {
          assert.equal(answers[0]!.text, "Saved.");
          return [];
        },
      ]];
      assert.deepEqual((await run()).result.start, ["- Both: [[both]]", "- Three: [D3](d3)"]);
    });

    it("tells what agents opened most, without what is out of date as a whole", async () => {
      doc("d1", "Seats: 5.");
      doc("d2", "Old.");
      doc("d3", "New.");
      t.keeper.used = new Map([["d2", 9], ["d1", 4]]);
      agent.scripts = [[() => [["read", { id: "d2" }], ["read", { id: "d3" }]], () => [["replaced", { document: "d2", by: "d3", by_quote: "New.", reason: "D3 replaced D2." }], ...["d1", "d2", "d3"].map((document): Ask => ["done", { document }])]]];
      agent.tidies = [[({ text }) => {
        assert.match(text, /What agents opened most, on how many days of the last month:\n- \[D1\]\(d1\): 4 days\n/);
        return [];
      }]];
      await run();
      assert.equal(agent.toldToTidy.length, 1);
      assert.equal(t.keeper.asked.filter((a) => a === "/api/used").length, 1);
    });

    it("tells what agents searched for, and says what no document answers", async () => {
      doc("d1", "Seats: 5.");
      t.keeper.searches = [{ words: "backup \"policy\"", days: 3, found: false }, { words: "seats", days: 1, found: true }];
      const page = (missing: string[]): Ask => ["start_page", { text: "- Seats: [D1](d1)", missing }];
      agent.tidies = [[
        ({ text }) => {
          assert.match(text, /What agents searched for, on how many days of the last month:\n- "backup \\"policy\\"": 3 days, and it gave nothing\n- "seats": 1 days$/);
          return [page(["a", "b", "c", "d"]), page(["See [D1](d1)"]), page(["How long backups are kept", " "])];
        },
        ({ answers }) => {
          assert.match(refusal(answers, 0), /At most 3 topics/);
          assert.match(refusal(answers, 1), /few plain words, with no link: See/);
          assert.equal(answers[2]!.refused, undefined);
          return [];
        },
      ]];
      assert.deepEqual((await run()).result.missing, ["How long backups are kept"]);
    });

    it("says nothing is missing when no search gave nothing", async () => {
      doc("d1", "Seats: 5.");
      t.keeper.searches = [{ words: "seats", days: 1, found: true }];
      agent.tidies = [[() => [["start_page", { text: "- Seats: [D1](d1)", missing: ["Backups"] }]]]];
      assert.deepEqual((await run()).result.missing, []);
    });

    it("does by rule what needs no model when the money is spent, and asks nothing when nothing changed", async () => {
      startOf("Nothing to see.");
      t.keeper.pages.set("p1", { title: "One", text: cited(1) });
      t.keeper.documents.set("d1", { title: "D1", text: "Seats: 5." });
      assert.deepEqual([(await run()).result.start, agent.toldToTidy], [[], []]);
      t.keeper.changed = [{ id: "d1" }];
      agent.tokens = 100_000;
      agent.most = 1;
      agent.tidies = [[() => []]];
      const r = await run(2);
      assert.deepEqual([r.result.pages.map((p) => p.status), r.result.endedBy, r.cost, agent.toldToTidy], [["archived"], null, 2, [[]]]);
    });

    it("does not hide that the vault is gone, and goes on with it when it was cut off", async () => {
      doc("d1", "Seats: 5.");
      agent.tidies = [[() => new Error("The power went out.")]];
      await assert.rejects(run(), /power/);
      agent.told = [];
      agent.tidies = [[() => [start("- Seats: [D1](d1)")]]];
      const r = await go();
      assert.deepEqual([agent.told, r.result.start, r.result.done], [[], ["- Seats: [D1](d1)"], ["d1"]]);
    });
  });

  it("makes no page of one document, and none that is too long", async () => {
    doc("d1", "Seats: 5.");
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `- Fact ${i}. [D1](d1): "Seats: 5."`).join("\n");
    agent.scripts = [[
      () => [["write_page", { slug: "one", title: "One", text: lines(1) }], ["write_page", { slug: "long", title: "Long", text: lines(40) + TOO }], ["write_page", { slug: "wordy", title: "Wordy", text: `${"x".repeat(4001)} [D1](d1): "Seats: 5."${TOO}` }]],
      ({ answers }) => {
        assert.match(refusal(answers, 0), /its reader can open that one/);
        assert.match(refusal(answers, 1), /at most 40/);
        assert.match(refusal(answers, 2), /at most 40/);
        return [];
      },
    ]];
    assert.deepEqual((await run()).result.pages, []);
  });

  it("asks whether all of a document is out of date once several things in it are, and keeps one report of a line", async () => {
    doc("d1", "1. Seats: 5.\nTrial: 30 days.\nHost: X.");
    doc("d2", "Seats: 9.\nTrial: 14 days.\nHost: Y.");
    const old = (a_quote: string, b_quote: string, about: string): Ask => ["report", { a: "d1", b: "d2", verdict: "a_outdated", a_quote, b_quote, about, reason: `${about} changed.` }];
    agent.scripts = [[
      () => [["read", { id: "d1" }], ["read", { id: "d2" }], old("Seats: 5.", "Seats: 9.", "Seats"), old("1. Seats: 5.", "Seats: 9.", "Seats"), old("Trial: 30 days.", "Trial: 14 days.", "Trial"), old("Host: X.", "Host: Y.", "Host")],
      ({ answers }) => {
        assert.deepEqual(answers.slice(2, 5).map((a) => a.text), ["Saved.", "Saved.", "Saved."]);
        assert.match(answers[5]!.text, /^Saved\. d1 has 3 things out of date by now\..* call replaced/);
        return [];
      },
    ]];
    assert.deepEqual((await run()).result.findings.map((f) => f.targets[0]!.anchor!.exact), ["1. Seats: 5.", "Trial: 30 days.", "Host: X."]);
  });

  it("says nothing on a page that it found to be out of date", async () => {
    doc("d1", "Dreams are on hold.\n\nThe key is free. Seats: 5.");
    doc("d2", "Dreams are on.\n\nMail us.");
    doc("d3", "All of this is old.");
    doc("d4", "The plan is over.");
    // The words that took their place are gone again, so nothing takes it now.
    t.keeper.documents.set("d5", { title: "D5", text: "Was." });
    t.keeper.findings.set("d5", [{ id: "f5", reason: "Gone.", quote: "Was.", other: { id: "d2", quote: "No more." }, newer: "other" }]);
    t.keeper.findings.set("d4", [{ id: "f4", reason: "It ended.", quote: "The plan is over.", other: { id: "d2", quote: "Dreams are on." }, newer: "other" }]);
    const hold = 'Dreams wait. [D1](d1): "on hold"';
    const now = 'Mail us. [D2](d2): "Mail us."';
    t.keeper.pages.set("p1", { title: "Old", text: `- Old. [D3](d3): "All of this is old."` });
    t.keeper.pages.set("p2", { title: "Persons", text: `Ask Sam.\n\n## Plans\n\n- Over. [D4](d4): "The plan is over."\n- Over. [D4](d4): "plan is over."` });
    t.keeper.pages.set("p3", { title: "Holds", text: `${hold}\n- Gone. [D5](d5): "Was."` });
    const both = 'Dreams changed. [D1](d1): "on hold" [D2](d2): "Dreams are on."';
    const body = [hold, "", "## Facts", "", "- Free. [D1](d1): \"The key is free.\"", `- ${now}`, `- ${both}`, "", "## News", "", "### Dreams", "", `- ${hold}`, "", "See also: [[persons]]", "", "## History", "", `- Until today: ${hold}`];
    const later: Ask = ["report", { a: "d1", b: "d2", verdict: "a_outdated", a_quote: "The key is free.", b_quote: "Mail us.", reason: "Not yet.", from: "2027-01-01" }];
    agent.scripts = [[
      () => ["d1", "d2", "d3", "d4"].map((id): Ask => ["read", { id }]),
      () => [
        ["report", { a: "d1", b: "d2", verdict: "a_outdated", a_quote: "Dreams are on hold.", b_quote: "Dreams are on.", reason: "They are on." }],
        later,
        ["replaced", { document: "d3", by: "d2", by_quote: "Mail us.", reason: "D2 replaced it." }],
        ["write_page", { slug: "dreams", title: "Dreams", text: body.join("\n") }],
      ],
      ({ answers }) => {
        assert.match(answers[3]!.text, /^Saved[^]*found to be out of date\. Say what holds now, or move them to History:\n- Dreams wait\./);
        return ["d1", "d2", "d3", "d4"].map((document): Ask => ["done", { document }]);
      },
    ]];
    const r = await run();
    assert.match(agent.toldToTidy[0]![0]!, /These lines rest on passages that are out of date\.[^]*- dreams: Dreams wait\./);
    const text = (slug: string) => live(r).find((p) => p.slug === slug)!.text;
    assert.equal(text("dreams"), [...body.slice(2, 7), "", "See also: [[persons]]", "", ...body.slice(-3)].join("\n"));
    // What holds now takes the place of what does not, once.
    assert.equal(text("persons"), 'Ask Sam.\n\n## Plans\n\n- It ended. [D2](d2): "Dreams are on."');
    assert.match(agent.toldToTidy[0]![0]!, /- persons: - Over\.[^\n]*\n  What holds now: It ended\. \[D2\]\(d2\): "Dreams are on\."/);
    // Nothing is left of the first, and what is left of the last is in one document.
    assert.deepEqual(r.result.pages.filter((p) => p.status === "archived").map((p) => p.id).sort(), ["p1", "p3"]);
  });

  it("says once that a whole document is out of date, and nothing of its passages", async () => {
    doc("d1", "Seats: 5.\n\nTrial: 30 days.");
    doc("d2", "Seats: 9.\n\nThe new plan.", "Seats: 5.");
    doc("d3", "Seats: 5.");
    doc("d4", "We stay with this.");
    Object.assign(t.keeper.documents.get("d4")!, { holds: true });
    t.keeper.findings.set("d1", [{ id: "f1", reason: "Trial.", quote: "Trial: 30 days.", other: { id: "d2", quote: "Seats: 9." } }]);
    const whole = (more: object): Ask => ["replaced", { document: "d1", by: "d2", by_quote: "The new plan.", reason: "D2 replaced D1.", ...more }];
    const seats = (a: string): Ask => ["report", { a, b: "d2", verdict: "a_outdated", a_quote: "Seats: 5.", b_quote: "Seats: 9.", about: a === "d1" ? "Seats" : " seats", reason: `${a}: 9 seats now.` }];
    agent.scripts = [[
      () => ["d1", "d2", "d3", "d4"].map((id): Ask => ["read", { id }]),
      ({ answers }) => {
        assert.match(answers[3]!.text, /a person says it still holds/);
        return [seats("d1"), seats("d3"), whole({ by_quote: "nowhere" }), whole({ document: "d4" }), whole({}), whole({}), whole({ document: "d3", by: "d1", by_quote: "Seats: 5." }), seats("d1")];
      },
      ({ answers }) => {
        assert.match(refusal(answers, 2), /by_quote is not in by/);
        assert.match(refusal(answers, 3), /still holds/);
        assert.match(refusal(answers, 6), /out of date as a whole itself/);
        assert.match(refusal(answers, 7), /Report nothing about its passages/);
        return ["d1", "d2", "d3", "d4"].map((document): Ask => ["done", { document }]);
      },
    ]];
    const { findings, settled } = (await run()).result;
    assert.deepEqual(settled, ["f1"]);
    const [first, second] = findings;
    assert.equal(findings.length, 2);
    assert.deepEqual({ ...first, id: "", evidence: first!.evidence.map((e) => [e.id, e.anchor!.exact]) }, { id: "", kind: "outdated", action: "change", reason: "D2 replaced D1. What D2 says is not accepted yet.", targets: [{ in: "document", id: "d1", title: "D1", anchor: null }], evidence: [["d2", "The new plan."]] });
    // One fact has one reason, whichever document it is wrong in.
    assert.deepEqual([second!.kind, second!.targets[0]!.id, second!.reason], ["outdated", "d3", "d1: 9 seats now. What D2 says is not accepted yet."]);
    assert.match(agent.toldToTidy[0]![0]!, /lead nobody there:\n- d1: D2 replaced D1\./);

    // The next run is told, and reports nothing of it either.
    t.keeper.findings.set("d1", [{ id: first!.id, reason: "D2 replaced D1.", quote: "", other: { id: "d2", quote: "The new plan." }, newer: "other" }]);
    t.keeper.findings.set("d2", [{ id: first!.id, reason: "D2 replaced D1.", quote: "The new plan.", other: { id: "d1", quote: "" }, newer: "this" }]);
    agent.scripts = [[
      () => [["read", { id: "d1" }], ["read", { id: "d2" }], seats("d1")],
      ({ answers }) => {
        assert.match(answers[0]!.text, /Out of date as a whole \(\S+\): D2 replaced D1\. Document d2 holds now\./);
        assert.match(answers[1]!.text, /Document d1 is out of date as a whole \(\S+\), and this one replaced it/);
        refusal(answers, 2);
        return [];
      },
    ]];
    assert.deepEqual((await run()).result.findings, []);
  });

  describe("with a model of its own to judge what documents disagree on", () => {
    let judge: ScriptedAgent;
    beforeEach(() => {
      judge = new ScriptedAgent();
      judge.checks = true;
      judge.onUsage = (u) => agent.onUsage(u);
      agent.checker = judge;
    });
    const seats = () => {
      doc("d1", "Seats: 5.");
      doc("d2", "Seats: 9.");
    };
    const reads: Ask[] = [["read", { id: "d1" }], ["read", { id: "d2" }]];
    const dones = (...ids: string[]) => ids.map((document): Ask => ["done", { document }]);
    const pair = { a: "d1", b: "d2", a_quote: "Seats: 5.", b_quote: "Seats: 9." };
    const note: Ask = ["note", { ...pair, why: "Two numbers of seats." }];
    const noted: Turn[] = [() => [...reads, note], () => dones("d1", "d2")];
    const clash: Ask = ["report", { ...pair, verdict: "conflicts", reason: "Nobody chose." }];

    it("has the first model read and note, the judge rule on the passages, and the first write what was found", async () => {
      seats();
      t.keeper.changed.push({ id: "gone", state: "deleted" });
      agent.finds = [[() => [...reads, note, note, clash], ({ answers }) => {
        assert.deepEqual([answers[2]!.text, answers[3]!.text], ["Noted.", "Noted."]);
        assert.match(refusal(answers, 4), /no such tool/);
        return dones("d1", "d2");
      }]];
      judge.scripts = [[() => [clash, ["note", {}], ...dones("d1")], ({ answers }) => {
        assert.match(refusal(answers, 1), /no such tool/);
        return dones("d1", "d2");
      }]];
      agent.scripts = [[() => [...reads, clash], () => dones("d1", "d2", "gone")]];
      const steps: string[] = [];
      const r = await run(5, undefined, (reply) => void steps.push(reply.step));
      assert.deepEqual(steps, ["find", "find", "judge", "judge", "pages", "pages"]);
      assert.doesNotMatch(agent.toldToFind[0]![0]!, /gone|Pages/);
      assert.match(agent.toldToFind[0]![0]!, /Closest to it: nothing/);
      const [asked] = judge.told[0]!;
      assert.match(asked!, /Note 1: Two numbers of seats\.\nIn d1: "Seats: 5\."\nAround it:\n<<<\nSeats: 5\.\n>>>\nIn d2: "Seats: 9\."/);
      assert.doesNotMatch(asked!, /Note 2|Other document|Open disagreement|Reported already/);
      assert.match(agent.told[0]![0]!, /What was found to disagree:\n\nNobody chose\. Nothing says which stands\.\n- d1: "Seats: 5\."\n- d2: "Seats: 9\."/);
      assert.match(agent.told[0]![0]!, /Document gone was deleted[^]*No page cites it|No page cites it[^]*Document gone was deleted/);
      assert.deepEqual([[...r.result.done].sort(), r.result.failed, r.result.findings.length, r.result.endedBy], [["d1", "d2", "gone"], [], 1, null]);
    });

    it("names the documents closest to a changed one, and does not ask the judge when nothing was noted", async () => {
      doc("d1", "Seats: 5.");
      t.keeper.documents.set("d9", { title: "D9", text: "After D1 came more." });
      const r = await run();
      assert.match(agent.toldToFind[0]![0]!, /Closest to it: "D9" \(d9\)/);
      assert.deepEqual([r.result.done, judge.told], [["d1"], []]);
    });

    it("shows the judge what a passage stands in, where else it is said, and what became of the other document", async () => {
      const long = "Filler words. ".repeat(60).trim();
      doc("d1", `# Plans\n\n## Old\n\nx\n\n## Team\n\n### Seats\n\n| Plan | Seats |\n|---|---|\n| Free | ${long} |\n| Pro | 5 |\n\n${long}\n\nFive seats, that is.`);
      t.keeper.documents.set("d2", { title: "D2", text: `${long}\n\nSeats: 9.\n\n${long}` });
      agent.finds = [[
        () => [...reads, ["note", { ...pair, a_quote: "| Pro | 5 |", a_also: ["Five seats, that is.", "| Pro | 5 |", "Not there."], why: "Seats." }]],
        () => [["note", { ...pair, a_quote: "Seats: 7." }], ["note", { ...pair, a_quote: "x", b_quote: "Seats: 7." }], ["note", { ...pair, b: "d1" }]],
        ({ answers }) => {
          assert.match(refusal(answers, 0), /a_quote is not in a/);
          assert.match(refusal(answers, 1), /b_quote is not in b/);
          assert.match(refusal(answers, 2), /the same document/);
          return dones("d1");
        },
      ]];
      judge.scripts = [[() => dones("d1")]];
      await run();
      const [asked] = judge.told[0]!;
      assert.match(asked!, /In d1: "\| Pro \| 5 \|"\nIt says so here too: "Five seats, that is\."\nAround it:\n<<<\n# Plans\n## Team\n### Seats\n\| Plan \| Seats \|\n…\n\| Pro \| 5 \|\n\n…\n>>>/);
      assert.match(asked!, /In d2: "Seats: 9\."\nAround it:\n<<<\n…\n\nSeats: 9\.\n\n…\n>>>/);
      assert.match(asked!, /Other document "D2", id d2, changed /);
    });

    it("has the judge settle what is open, and not report again what it reported", async () => {
      doc("d1", "Seats: 5.");
      const other = (id: string, quote: string) => ({ id, quote });
      Object.assign(t.keeper.documents.get("d1")!, { findings: [{ id: "f1", reason: "Seats.", quote: "Seats: 7.", other: other("away", "Seats: 9.") }] });
      judge.scripts = [[({ text }) => {
        assert.match(text, /Other document away: it is not there any more\.\n\nOpen disagreement f1: Seats\.\nIn d1: "Seats: 7\."\nThis passage is not in it any more\.\nIn away: /);
        return [["settle", { finding: "f1", reason: "Gone." }], ...dones("d1")];
      }]];
      assert.deepEqual((await run()).result.settled, ["f1"]);
      // Cut off after a report: whoever goes on is told of it.
      t.keeper.changed = [];
      seats();
      agent.finds = [[...noted]];
      judge.scripts = [[() => [clash], () => new Error("cut off")]];
      await assert.rejects(run(), /cut off/);
      judge.told = [];
      agent.toldToFind = [];
      const r = await go();
      assert.match(judge.told[0]![0]!, /Reported already:\n\nNobody chose\./);
      assert.deepEqual([agent.toldToFind, r.result.findings.length], [[], 1]);
    });

    const told = async (from: string) => {
      seats();
      agent.finds = [[...noted]];
      judge.scripts = [[() => [["report", { ...pair, verdict: "a_outdated", reason: "Raised.", from }], ...dones("d1", "d2")]]];
      await run();
      return agent.told[0]![0]!;
    };

    it("tells the judge what was reported, and the one that writes pages what is out of date as a whole", async () => {
      seats();
      doc("d3", "Seats: 5.");
      t.keeper.pages.set("p1", { title: "Seats", text: '5. [D1](d1): "Seats: 5."\n9. [D2](d2): "Seats: 9."' });
      t.keeper.findings.set("d3", [{ id: "f3", reason: "D2 replaced D3.", quote: "", other: { id: "d2", quote: "Seats: 9." }, newer: "other" }]);
      agent.finds = [[() => [...reads, ["read", { id: "d3" }], note], () => dones("d1", "d2", "d3")]];
      judge.scripts = [[
        ({ text }) => {
          assert.match(text, /Open disagreement f3: D2 replaced D3\.\nAll of d3\./);
          return [["report", { ...pair, verdict: "a_outdated", about: "seats", reason: "Nine seats now." }], ["replaced", { document: "d1", by: "d2", by_quote: "Seats: 9.", reason: "D2 replaced D1." }]];
        },
        () => new Error("cut off"),
      ]];
      await assert.rejects(run(), /cut off/);
      judge.told = [];
      const r = await go();
      assert.match(judge.told[0]![0]!, /Document d1 was reported as out of date as a whole: D2 replaced D1\.\n\nWhat was reported in this run, by about:\n- seats: Nine seats now\./);
      assert.match(agent.told[0]![0]!, /Out of date as a whole\. Pages say nothing from these any more:\n- d1: D2 replaced D1\. Document d2 holds now\. Pages that cite it: seats \(p1\)/);
      assert.equal(r.result.findings.length, 1);
    });

    it("does not call it open when one document replaced the other", async () => {
      assert.match(await told(""), /Raised\. One replaced the other, so this is no open question\.\n- d1, out of date: "Seats: 5\."\n- d2, holds now: "Seats: 9\."/);
    });

    it("says from which day a change that is still to come holds", async () => {
      assert.match(await told("2999-01-01"), /Raised\. A change that is still to come\.\n- d1, holds until 2999-01-01: "Seats: 5\."\n- d2, holds from 2999-01-01: "Seats: 9\."/);
    });

    it("writes nothing from a document that could not be compared or judged, and does neither twice", async () => {
      seats();
      const declined = () => new ModelAnswerError("The model stopped (refusal).");
      agent.finds = [[() => [["read", { id: "d1" }]], () => dones("d1"), declined]];
      const r = await run();
      assert.deepEqual([r.result.done, r.result.failed], [["d1"], [{ id: "d2", error: "The model stopped (refusal)." }]]);
      assert.doesNotMatch(agent.told[0]![0]!, /id d2/);
      // None could be judged: there is nothing to write from.
      agent.finds = [[...noted]];
      judge.scripts = [[declined]];
      agent.told = [];
      assert.deepEqual([(await run()).result.failed.length, agent.told.length], [2, 0]);
      // Cut off after the judge: the next worker goes on with the pages.
      agent.finds = [[...noted]];
      agent.scripts = [[() => new Error("cut off")]];
      await assert.rejects(run(), /cut off/);
      [judge.told, agent.toldToFind] = [[], []];
      assert.deepEqual([(await go()).result.done.length, judge.told.length, agent.toldToFind.length], [2, 0, 0]);
    });

    it("gives the documents that are left a new conversation when one is long", async () => {
      seats();
      agent.isLong = true;
      const r = await run();
      assert.deepEqual([r.result.done, agent.toldToFind.length, agent.told.length], [["d1", "d2"], 1, 1]);
      agent.finds = [[() => [["read", { id: "d1" }]], () => dones("d1")]];
      agent.toldToFind = [];
      assert.deepEqual((await run()).result.done, ["d1", "d2"]);
      assert.deepEqual(agent.toldToFind.map((c) => /id d1/.test(c[0]!)), [true, false]);
    });

    it("reads and writes for four documents at a time, and judges eight together", async () => {
      for (let i = 1; i <= 8; i++) doc(`d${i}`, `Seats: ${i}.`);
      const all = Array.from({ length: 8 }, (_, i) => `d${i + 1}`);
      const note: Ask = ["note", { ...pair, a_quote: "Seats: 1.", b_quote: "Seats: 2." }];
      const other: Ask = ["note", { ...pair, a: "d5", b: "d6", a_quote: "Seats: 5.", b_quote: "Seats: 6." }];
      const few = (ids: string[], n: Ask): Turn[] => [() => [...ids.map((id): Ask => ["read", { id }]), n], () => dones(...ids)];
      agent.finds = [few(all.slice(0, 4), note), few(all.slice(4), other)];
      judge.scripts = [[({ text }) => (assert.match(text, /Note 1[^]*Note 2/), dones("d1", "d2", "d5", "d6"))]];
      const r = await run();
      assert.deepEqual([r.result.done, agent.toldToFind.length, judge.told.length, agent.told.length], [all, 2, 1, 2]);
    });

    it("spends from the same limit", async () => {
      seats();
      agent.tokens = 100_000;
      const r = await run(0.5);
      assert.deepEqual([r.result.endedBy, r.result.done, agent.told.flat()], ["limit", [], []]);
      agent.tokens = 1000;
      judge.tokens = 100_000;
      agent.finds = [[...noted]];
      const later = await run(0.5);
      assert.deepEqual([later.result.endedBy, later.result.done, agent.told.flat()], ["limit", [], []]);
    });
  });
});
