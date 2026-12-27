import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { hashOf } from "../src/markdown.ts";
import { SourceError, SourceRefusal, VaultSource } from "../src/sources/vault.ts";
import { Keeper, KEY } from "../src/testing/keeper.ts";

describe("a vault over HTTP", () => {
  let keeper: Keeper;
  let source: VaultSource;
  let url: string;
  beforeEach(async () => {
    keeper = new Keeper();
    url = await keeper.open();
    source = new VaultSource({ url, key: KEY }, 1);
  });
  afterEach(() => keeper.close());

  it("lists every file, and reads each as it is or was", async () => {
    for (const id of ["a", "b", "c"]) keeper.documents.set(id, { title: id, text: `Text of ${id}.` });
    keeper.pages.set("p", { title: "Page", text: "x" });
    assert.deepEqual((await source.list()).map((f) => f.id), ["a", "b", "c", "p"]);
    const file = await source.read("a");
    assert.equal(typeof file === "object" && file.version, hashOf("Text of a."));
    keeper.documents.set("a", { title: "a", text: "New." });
    assert.deepEqual([await source.textAt("a", hashOf("Text of a.")), await source.textAt("a", "unknown")], ["Text of a.", null]);
    keeper.deleted.add("gone");
    assert.deepEqual([await source.read("gone"), await source.read("secret")], ["deleted", "refused"]);
  });

  it("asks again when the vault is busy, and not when it says no", async () => {
    keeper.fail.push(500, 429, 503);
    assert.deepEqual(await source.list(), []);
    keeper.fail.push(500, 500, 500, 500);
    await assert.rejects(source.list(), (e: Error) => e instanceof SourceError && /could not be reached/.test(e.message));
    keeper.fail.push(400);
    await assert.rejects(source.read("a"), /could not be read \(400\)/);
    keeper.fail.push(400);
    await assert.rejects(source.list(), SourceRefusal);
    // The key is for this address only.
    keeper.fail.push(302, 302, 302, 302);
    await assert.rejects(source.list(), /could not be reached/);
    await assert.rejects(new VaultSource({ url, key: "old" }, 1).list(), /key for the vault's files does not work any more/);
  });

  it("tells the vault that a run ended, until its result is saved", async () => {
    keeper.saving = 2;
    await source.done("r1");
    assert.deepEqual(keeper.told, ["r1", "r1", "r1"]);
    // One whose key is over has the result already.
    keeper.doneStatus = 401;
    await source.done("r2");
    keeper.doneStatus = 404;
    await assert.rejects(source.done("r3"), /could not be told \(404\)/);
    Object.assign(keeper, { doneStatus: 200, saving: 1000 });
    await assert.rejects(source.done("r4"), /did not finish saving/);
  });
});
