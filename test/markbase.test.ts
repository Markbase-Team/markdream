import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Keys, Markbase, markbaseAt, MarkbaseError, signIn } from "../src/markbase/account.ts";
import { connect, dreamOwnVault, vaultNamed } from "../src/markbase/own-dream.ts";
import { ModelAnswerError } from "../src/models/anthropic.ts";
import { Keeper } from "../src/testing/keeper.ts";
import { ScriptedAgent, type Turn } from "../src/testing/scripted-agent.ts";

// The dream of a vault in Markbase, done by its owner. Markbase is played by a
// small server here; Markbase's own tests hold the real one to the same answers.

const VAULT = { id: "v1", name: "Team notes" };

class FakeMarkbase {
  /** Keys that work, and those that wait to be confirmed. */
  readonly live = new Set<string>();
  readonly pending = new Set<string>();
  readonly asked: string[] = [];
  vaults: object[] = [{ ...VAULT, role: "owner" }, { id: "v2", name: "Another person's", role: "member" }];
  /** Answers own-runs with this in place of a run. */
  refuses: { status: number; body: object } | null = null;
  runs = 0;
  base = "";
  readonly keeper: Keeper;
  source = "";
  private readonly server = createServer((request, response) => {
    const answer = (status: number, body: object) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const at = `${request.method} ${request.url}`;
    this.asked.push(at);
    const key = request.headers.authorization?.slice("Bearer ".length) ?? "";
    if (at === "POST /api/v1/keys/confirm") {
      if (!this.pending.delete(key)) return answer(404, { error: "No such key." });
      this.live.add(key);
      return answer(200, { ok: true });
    }
    if (at === "GET /api/v1/broken") return void response.writeHead(502).end("<html>");
    if (!this.live.has(key)) return answer(401, { error: "Unauthorized" });
    if (at === "GET /api/v1/vaults") return answer(200, { vaults: this.vaults });
    if (at === "POST /api/v1/vaults/v1/own-runs") {
      if (this.refuses) return answer(this.refuses.status, this.refuses.body);
      this.keeper.key = `run-key-${++this.runs}`;
      return answer(201, { id: `run${this.runs}`, source: { url: this.source, key: this.keeper.key } });
    }
    return answer(200, { changes: { documents: [], pages: [{ id: "p", title: "P" }], findings: [] } });
  });

  constructor(keeper: Keeper) {
    this.keeper = keeper;
  }

  async open() {
    this.source = await this.keeper.open();
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close() {
    this.server.close();
    this.keeper.close();
  }

  /** What its sign-in page does when a person says yes. */
  approve = (key: string) => (url: string) => {
    const query = new URL(url).searchParams;
    assert.deepEqual([query.get("confirm"), query.get("app")], ["1", "markdream"]);
    this.pending.add(key);
    void fetch(`${query.get("callback")}/?${new URLSearchParams({ key, state: query.get("state")! })}`);
  };
}

let folder: string;
let keeper: Keeper;
let there: FakeMarkbase;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "markdream-markbase-"));
  keeper = new Keeper();
  there = new FakeMarkbase(keeper);
  await there.open();
});
afterEach(async () => {
  there.close();
  await rm(folder, { recursive: true, force: true });
});

describe("a Markbase account", () => {
  it("sends a key only to an address that keeps it private", () => {
    assert.equal(markbaseAt("https://markbase.so/dashboard"), "https://markbase.so");
    assert.equal(markbaseAt("http://localhost:3000"), "http://localhost:3000");
    for (const bad of ["http://markbase.so", "markbase.so", "file:///x"]) assert.throws(() => markbaseAt(bad), /not the address of a Markbase/);
  });

  it("signs in in the browser once, and keeps the key where only this person can read it", async () => {
    const keys = new Keys(join(folder, "home"));
    const first = await connect(keys, { base: there.base, open: there.approve("k1") });
    assert.deepEqual(first.vaults, [VAULT]);
    assert.equal(await keys.get(there.base), "k1");
    assert.equal((await stat(join(folder, "home", "keys.json"))).mode & 0o777, 0o600);
    const nobody = () => assert.fail("asked to sign in again");
    assert.deepEqual((await connect(keys, { base: there.base, open: nobody })).vaults, [VAULT]);
    // Revoked in Markbase: they sign in again.
    there.live.clear();
    await connect(keys, { base: there.base, open: there.approve("k2") });
    assert.equal(await keys.get(there.base), "k2");
    // Not reached is not signed out.
    await keys.set("http://127.0.0.1:1", "k3");
    await assert.rejects(connect(keys, { base: "http://127.0.0.1:1", open: nobody }), /could not be reached/);
    await keys.set(there.base, null);
    assert.deepEqual([await keys.get(there.base), await keys.get("http://127.0.0.1:1")], [null, "k3"]);
    for (const text of ["[]", "not JSON"]) {
      await writeFile(join(folder, "home", "keys.json"), text);
      assert.equal(await keys.get(there.base), null);
    }
  });

  it("takes a key only from the page it opened", async () => {
    let strangers: number[] = [];
    const key = await signIn({
      base: there.base,
      open: async (url) => {
        const callback = new URL(url).searchParams.get("callback")!;
        strangers = [(await fetch(`${callback}/?key=theirs&state=guess`)).status, (await fetch(`${callback}/favicon.ico`)).status];
        there.approve("mine")(url);
      },
    });
    assert.equal(key, "mine");
    assert.deepEqual(strangers, [400, 404]);
    await assert.rejects(signIn({ base: there.base, open: () => {}, timeoutMs: 5 }), /Nobody signed in/);
  });

  it("passes on what Markbase says is wrong", async () => {
    await assert.rejects(new Markbase(there.base, "old").ask("GET", "/vaults"), (e: MarkbaseError) => e.status === 401 && e.message === "Unauthorized" && e.code === null);
    await assert.rejects(new Markbase(there.base, "old").ask("GET", "/broken"), /answered 502/);
  });

  it("finds the vault a person means", () => {
    const vaults = [VAULT, { id: "v3", name: "Plans" }, { id: "v4", name: "plans" }];
    assert.equal(vaultNamed([VAULT], undefined), VAULT);
    assert.equal(vaultNamed(vaults, "team NOTES"), VAULT);
    assert.equal(vaultNamed(vaults, "v4").id, "v4");
    assert.throws(() => vaultNamed([], undefined), /no vault of its own/);
    assert.throws(() => vaultNamed(vaults, undefined), /Which vault\?.*\n {2}Team notes/);
    assert.throws(() => vaultNamed(vaults, "plans"), /More than one.*\n {2}v3\n {2}v4/);
    assert.throws(() => vaultNamed(vaults, "Nope"), /own no vault called "Nope"/);
  });
});

describe("the dream of a vault in Markbase, done by its owner", () => {
  let agent: ScriptedAgent;
  const dream = (scripts: Turn[][] = [], stopping = () => false, onOffline?: () => void) => {
    let spent = 0;
    agent = new ScriptedAgent();
    agent.scripts = scripts;
    agent.onUsage = () => void (spent += 0.01);
    return dreamOwnVault({ markbase: new Markbase(there.base, "k"), vault: VAULT, folder, retryMs: 1, offlineMs: 0, ...(onOffline && { onOffline }), model: agent, limit: 5, spent: () => spent, stopping });
  };
  const add = (...ids: string[]) => {
    for (const id of ids) {
      keeper.documents.set(id, { title: id, text: `Text of ${id}.` });
      keeper.changed.push({ id });
    }
  };
  /** What is kept on this computer of a run. */
  const kept = () => readdir(join(folder, VAULT.id));
  beforeEach(() => void there.live.add("k"));

  it("hands in what it found, until that is saved, and keeps nothing here", async () => {
    add("a", "b");
    keeper.saving = 2;
    const r = await dream();
    assert.deepEqual(r.result.done, ["a", "b"]);
    assert.equal(r.saved.changes.pages.length, 1);
    assert.deepEqual(keeper.told, ["run1", "run1", "run1"]);
    assert.deepEqual(keeper.handed[0], { run: "run1", result: r.result, cost: r.cost });
    assert.ok(r.cost > 0);
    assert.deepEqual(await kept(), []);
  });

  it("hands in what it was through with when it is stopped", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `d${i}`);
    add(...ids);
    // Stopped after its first conversation.
    const r = await dream([], () => agent.told.length === 1);
    assert.ok(r.result.done.length > 0 && r.result.done.length < 9, String(r.result.done.length));
    assert.equal(keeper.handed.length, 1);
  });

  it("goes on with a run that was cut off, and adds up what it cost", async () => {
    add("a", ...Array.from({ length: 8 }, (_, i) => `b${i}`));
    const cut: Turn[] = [() => { throw new TypeError("The power went out"); }];
    let ids: string[] = [];
    const first: Turn[] = [
      ({ text }) => {
        ids = [...text.matchAll(/id (\S+), at/g)].map((m) => m[1]!);
        return ids.map((id) => ["read", { id }]);
      },
      () => ids.map((id) => ["done", { document: id }]),
    ];
    await assert.rejects(dream([first, cut]), /power went out/);
    assert.deepEqual((await kept()).sort(), ["agent.json", "run.json"]);
    const r = await dream();
    assert.equal(there.runs, 1);
    assert.equal(r.result.done.length, 9);
    assert.ok(r.cost > 0.02);
    // Cut off, and then ended in Markbase: the next one is a new run, from the start.
    add("c");
    await assert.rejects(dream([cut]), /power went out/);
    keeper.key = "another";
    const next = await dream();
    assert.equal(there.runs, 3);
    assert.equal(next.result.done.length, 10);
  });

  it("waits when the connection is lost, and goes on by itself with what it had", async () => {
    add("a");
    const lost = (message: string, cause?: Error): Turn[] => [() => { throw new Error(message, { cause }); }];
    const told: string[] = [];
    const r = await dream([lost("API Error: Connection refused (ECONNREFUSED)"), lost("fetch failed", new Error("getaddrinfo ENOTFOUND x"))], undefined, () => void told.push("lost"));
    assert.deepEqual([there.runs, told.length, r.result.done], [1, 2, ["a"]]);
    // Not for ever.
    add("b");
    await assert.rejects(dream(Array.from({ length: 9 }, () => lost("Connection error.")), undefined, () => void told.push("again")), /Connection error/);
    assert.equal(told.filter((t) => t === "again").length, 8);
  });

  it("does not take a vault that cannot be reached for one that ended the run", async () => {
    add("a");
    await assert.rejects(dream([[() => { throw new TypeError("cut"); }]]), /cut/);
    keeper.fail.push(500, 500, 500, 500);
    await assert.rejects(dream(), /could not be reached/);
    assert.equal(there.runs, 1);
    assert.deepEqual((await dream()).result.done, ["a"]);
  });

  it("says that the run was stopped in Markbase, while it works and when it hands in", async () => {
    add("a");
    await assert.rejects(dream([[() => { keeper.key = "over"; return [["read", { id: "a" }]]; }]]), /stopped in Markbase, so nothing was saved/);
    assert.deepEqual(await kept(), []);
    keeper.doneStatus = 401;
    await assert.rejects(dream(), /ended this run already/);
    assert.deepEqual(await kept(), []);
  });

  it("hands in again what could not be handed in", async () => {
    add("a");
    keeper.doneStatus = 400;
    await assert.rejects(dream(), /could not be told \(400\)/);
    keeper.doneStatus = 200;
    const r = await dream();
    assert.deepEqual([there.runs, r.result.done, agent.told], [1, ["a"], []]);
  });

  it("ends the run in Markbase when it cannot go on", async () => {
    add("a");
    // A model that does not answer.
    const silent: Turn[] = [() => new ModelAnswerError("Sign in first.")];
    for (let i = 1; i < 25; i++) add(`m${i}`);
    await assert.rejects(dream([silent, silent, silent]), /The model did not answer: Sign in first\./);
    assert.deepEqual(keeper.handed.at(-1), { run: "run1", error: "The model did not answer: Sign in first." });
    // One whose price is not known.
    const model = new ScriptedAgent();
    model.most = null;
    await assert.rejects(dreamOwnVault({ markbase: new Markbase(there.base, "k"), vault: VAULT, folder, retryMs: 1, model, limit: 5, spent: () => 0 }), /cannot be limited/);
    assert.match(JSON.stringify(keeper.handed.at(-1)), /run2.*cannot be limited/);
    assert.deepEqual(await kept(), []);
  });

  it("says when a run cannot be started", async () => {
    there.refuses = { status: 409, body: { error: "A run of this vault is going.", code: "already_running", run_id: "x" } };
    await assert.rejects(dream(), /A dream of Team notes is running already/);
    there.refuses = { status: 409, body: { error: "There is nothing to read.", code: "nothing_to_read" } };
    await assert.rejects(dream(), /There is nothing to read\./);
  });
});
