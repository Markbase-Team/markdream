import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { ClaudeCodeModel, ModelAnswerError, type ModelRequest, type ModelUsage } from "../src/index.ts";

// Claude Code is a small program here that says what it was asked, or fails
// the way the real one does. What is under test is how it is called and how
// each kind of answer is taken.

/** A program that runs `body`, with `args`, `input` (stdin) and `say` (print JSON) at hand. */
async function program(body: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), "fake-claude-")), "claude");
  await writeFile(path, `#!${process.execPath}
const args = process.argv.slice(2);
const say = (v) => process.stdout.write(JSON.stringify(v));
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => { ${body} });
`);
  await chmod(path, 0o755);
  return path;
}

const request: ModelRequest = { task: "judge", system: "Be exact.", context: "The document.", prompt: "What does it say?", schema: { type: "object" } };
const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 };

test("asks with no tools, in an empty folder, with the documents on stdin", async () => {
  const command = await program(`say({ is_error: false, usage: ${JSON.stringify(usage)}, structured_output: { args, input, files: require("fs").readdirSync(".") } })`);
  const used: ModelUsage[] = [];
  const model = new ClaudeCodeModel({ command, extractModel: "small", judgeModel: "large", onUsage: (u) => used.push(u) });
  const answer = (await model.complete(request)) as { args: string[]; input: string; files: string[] };
  const after = (flag: string) => answer.args[answer.args.indexOf(flag) + 1];
  assert.equal(answer.input, "The document.\n\nWhat does it say?");
  assert.deepEqual(answer.files, []);
  assert.equal(after("--tools"), "");
  assert.equal(after("--system-prompt"), "Be exact.");
  assert.equal(after("--json-schema"), '{"type":"object"}');
  assert.equal(after("--model"), "large");
  assert.equal(after("--effort"), "high");
  for (const flag of ["-p", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(answer.args.includes(flag), flag);
  assert.ok(!answer.args.some((a) => a.includes("The document.")));
  const { ms, ...counts } = used[0]!;
  assert.ok(ms > 0);
  assert.deepEqual(counts, { task: "judge", model: "large", inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 });
});

test("files at low effort, with the default model, and leaves nothing behind", async () => {
  const command = await program(`say({ is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, structured_output: { args, input, cwd: process.cwd() } })`);
  const answer = (await new ClaudeCodeModel({ command }).complete({ ...request, task: "extract", context: undefined })) as { args: string[]; input: string; cwd: string };
  assert.equal(answer.input, "What does it say?");
  assert.equal(answer.args[answer.args.indexOf("--effort") + 1], "low");
  assert.equal(answer.args[answer.args.indexOf("--model") + 1], "claude-sonnet-5-6");
  await assert.rejects(readdir(answer.cwd));
});

test("counts what is missing as nothing", async () => {
  const command = await program(`say({ is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, structured_output: {} })`);
  const used: ModelUsage[] = [];
  await new ClaudeCodeModel({ command, onUsage: (u) => used.push(u) }).complete(request);
  assert.equal(used[0]!.cacheReadTokens + used[0]!.cacheWriteTokens, 0);
});

test("knows the most a request can cost, when the price is known", () => {
  const most = (judgeModel?: string) => new ClaudeCodeModel({ judgeModel }).atMost({ task: "judge", system: "a", context: "b", prompt: "cd", schema: {} });
  // Six bytes are at most three tokens, written to the cache, and an answer can be 64,000.
  assert.equal(most(), (3 * 2.5 + 64_000 * 10) / 1e6);
  assert.equal(most("someone-elses"), null);
});

test("says why a request failed", async () => {
  const ask = async (body: string) => new ClaudeCodeModel({ command: await program(body) }).complete(request);
  await assert.rejects(ask(`say({ is_error: true, result: "Not signed in" }); process.exitCode = 1`), /Claude Code: Not signed in/);
  await assert.rejects(ask(`say({ is_error: true })`), /Claude Code: the request failed/);
  await assert.rejects(ask(`say({ is_error: false, stop_reason: "refusal" })`), (e: Error) => e instanceof ModelAnswerError && /declined the judge/.test(e.message));
  await assert.rejects(ask(`say({ is_error: false, result: "Sure!" })`), (e: Error) => e instanceof ModelAnswerError && /did not follow its schema/.test(e.message));
  await assert.rejects(ask(`console.error("unknown option"); process.exitCode = 2`), /without an answer \(exit 2\)\. unknown option/);
});

test("stops a request that takes too long", async () => {
  const model = new ClaudeCodeModel({ command: await program("setInterval(() => {}, 1000)"), longestMs: 200 });
  await assert.rejects(model.complete(request), /without an answer \(it took too long\)\./);
});

test("says so when Claude Code is not there, or cannot be run", async () => {
  await assert.rejects(new ClaudeCodeModel({ command: "/nowhere/claude" }).complete(request), /Claude Code was not found/);
  const path = join(await mkdtemp(join(tmpdir(), "fake-claude-")), "claude");
  await writeFile(path, "");
  await assert.rejects(new ClaudeCodeModel({ command: path }).complete(request), /EACCES/);
});

test("a program that ends before it reads the documents still says why", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "fake-claude-")), "claude");
  await writeFile(path, `#!/bin/sh\necho '{"is_error":true,"result":"Usage limit reached"}'\n`);
  await chmod(path, 0o755);
  await assert.rejects(new ClaudeCodeModel({ command: path }).complete({ ...request, context: "x".repeat(2_000_000) }), /Usage limit reached/);
});

test("runs the claude on the PATH unless told another", async (t) => {
  const path = process.env.PATH;
  t.after(() => (process.env.PATH = path));
  process.env.PATH = `${dirname(await program("say({ is_error: false, structured_output: 1 })"))}${delimiter}${path}`;
  assert.equal(await new ClaudeCodeModel().complete(request), 1);
});
