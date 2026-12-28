import Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { TOOLS } from "../src/agent/prompt.ts";
import { AnthropicAgentModel, AnthropicModel, costOf, ModelAnswerError, type ModelUsage } from "../src/index.ts";
import { isLong } from "../src/models/prices.ts";
import type { JsonObject } from "../src/json.ts";
import { compatibleAgent } from "../src/models/compatible-agent.ts";
import type { ToolAnswer } from "../src/ports.ts";
import type { Json } from "../src/types.ts";

// The agent's model through the AI SDK, against stand-ins for Anthropic's API
// and for the kind most others have. What is sent is what a provider bills.

type Answer = (response: ServerResponse) => void;
interface Asked {
  path: string;
  headers: { [name: string]: string | string[] | undefined };
  body: JsonObject & { messages: (JsonObject & { content: Json })[]; tools: JsonObject[] };
}

const asked: Asked[] = [];
let answers: Answer[] = [];
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  asked.push({ path: request.url!, headers: request.headers, body: JSON.parse(body) as Asked["body"] });
  answers.shift()!(response);
});
let url = "";
before(async () => {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => void server.close());
const used: ModelUsage[] = [];
const onUsage = (u: ModelUsage) => void used.push(u);
beforeEach(() => {
  asked.length = 0;
  used.length = 0;
  answers = [];
});

const stream = (response: ServerResponse, events: readonly Json[], named: boolean) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) response.write(`${named ? `event: ${(e as JsonObject).type as string}\n` : ""}data: ${JSON.stringify(e)}\n\n`);
  response.end(named ? "" : "data: [DONE]\n\n");
};

describe("the length of a conversation", () => {
  it("matters only for a model that asks more for a long one, and is told while there is room left", () => {
    assert.deepEqual([isLong("claude-haiku-5-5", 50_000), isLong("claude-haiku-5-5-20261101", 50_001), isLong("claude-sonnet-5-6", 500_000)], [false, true, false]);
    assert.equal(new AnthropicAgentModel({ client: new Anthropic({ apiKey: "k" }) }).open("s", []).long!(), false);
  });
});

describe("Claude with no key", () => {
  it("says how to sign in, and sends nothing", async () => {
    const client = new Anthropic({ apiKey: null, authToken: null, credentials: null, baseURL: url });
    const request = { task: "judge" as const, system: "s", prompt: "p", schema: { type: "object" } };
    await assert.rejects(new AnthropicAgentModel({ client }).open("s", TOOLS).send("Look."), /^Error: There is no key for Claude\. Set ANTHROPIC_API_KEY/);
    await assert.rejects(new AnthropicModel({ client }).complete(request), /^Error: There is no key for Claude\. Set ANTHROPIC_API_KEY/);
    assert.equal(asked.length, 0);
  });
});

describe("the agent on Claude", () => {
  const claude = (stop: string, blocks: readonly [start: JsonObject, delta: JsonObject][] = [], usage: JsonObject = {}): Answer => (response) =>
    stream(response, [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, ...usage } } },
      ...blocks.flatMap(([content_block, delta], index): Json[] => [
        { type: "content_block_start", index, content_block },
        { type: "content_block_delta", index, delta },
        ...(content_block.type === "thinking" ? [{ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "signed" } }] : []),
        { type: "content_block_stop", index },
      ]),
      { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 50 } },
      { type: "message_stop" },
    ], true);
  const call = (id: string, name: string, json: string): [JsonObject, JsonObject] => [{ type: "tool_use", id, name, input: {} }, { type: "input_json_delta", partial_json: json }];
  const thought: [JsonObject, JsonObject] = [{ type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "Hm." }];
  const open = () => new AnthropicAgentModel({ client: new Anthropic({ apiKey: "the key", baseURL: url, maxRetries: 1 }), onUsage }).open("Be good.", TOOLS);

  it("sends what was said as it was, for the cache and its thinking", async () => {
    const chat = open();
    answers = [claude("tool_use", [thought, call("t1", "read", '{"id":"d1","from":0,"version":""}'), call("t2", "done", '{"document":"d1"}')]), claude("end_turn", [[{ type: "text", text: "" }, { type: "text_delta", text: "Done." }]])];
    assert.deepEqual(await chat.send("Look."), [
      { id: "t1", name: "read", input: { id: "d1", from: 0, version: "" } },
      { id: "t2", name: "done", input: { document: "d1" } },
    ]);
    const next: ToolAnswer[] = [{ id: "t1", text: "Text of d1." }, { id: "t2", text: "You have not read it.", refused: true }];
    // The most it can cost: all that was said, as it was counted, written to the cache again.
    const words = JSON.stringify(next).length;
    const most = chat.atMost(next)!;
    assert.ok(most > ((290 + words / 2) * 2 * 1.25 + 16_000 * 10) / 1e6 && most < 0.17, `${most}`);
    assert.deepEqual(await chat.send(next), []);
    chat.close();

    const [first, second] = asked.map((a) => a.body) as [Asked["body"], Asked["body"]];
    assert.deepEqual([asked[0]!.path, asked[0]!.headers.authorization, asked[0]!.headers["x-api-key"]], ["/v1/messages", "Bearer the key", undefined]);
    assert.match(String(asked[0]!.headers["anthropic-beta"]), /server-side-fallback/);
    assert.deepEqual([first.model, first.stream, first.fallbacks, first.output_config, first.max_tokens], ["claude-sonnet-5-6", true, "default", { effort: "medium" }, 16_000]);
    assert.deepEqual({ ...(first.thinking as JsonObject), block_binding: null }, { type: "adaptive", display: "summarized", block_binding: null });
    const cached = { type: "ephemeral" };
    assert.deepEqual([first.cache_control, first.system], [cached, [{ type: "text", text: "Be good.", cache_control: cached }]]);
    assert.deepEqual(first.tools.map((t) => [t.name, t.description, t.input_schema, t.strict]), TOOLS.map((t) => [t.name, t.description, t.input, true]));
    // Nothing before the new message is any different.
    for (const same of ["tools", "system", "thinking"] as const) assert.deepEqual(second[same], first[same]);
    assert.deepEqual(second.messages.slice(0, 1), first.messages);
    const [, said, told] = second.messages;
    assert.deepEqual((said!.content as JsonObject[])[0], { type: "thinking", thinking: "Hm.", signature: "signed" });
    assert.deepEqual((said!.content as JsonObject[]).slice(1).map((b) => [b.type, b.id, b.input]), [["tool_use", "t1", { id: "d1", from: 0, version: "" }], ["tool_use", "t2", { document: "d1" }]]);
    assert.deepEqual((told!.content as JsonObject[]).map((b) => [b.type, b.tool_use_id, b.content, b.is_error ?? false]), [["tool_result", "t1", "Text of d1.", false], ["tool_result", "t2", "You have not read it.", true]]);
    assert.deepEqual({ ...used[0]!, ms: 0 }, { task: "agent", model: "claude-sonnet-5-6", price: undefined, inputTokens: 10, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 30, ms: 0 });
    assert.equal(used.length, 2);
  });

  it("uses nothing of an answer that was cut short", async () => {
    for (const stop of ["max_tokens", "refusal", "schema_enforcement_failed"]) {
      answers = [claude(stop, [call("t1", "done", '{"document":"d1"}')])];
      await assert.rejects(open().send("Look."), (e: Error) => e instanceof ModelAnswerError && e.message === `The model stopped (${stop}).`);
    }
    // It was paid for all the same.
    assert.equal(used.length, 3);
  });

  it("asks again when the API is busy, and says why when it will not answer", async () => {
    const fail = (status: number): Answer => (response) => void response.writeHead(status, { "content-type": "application/json", "retry-after-ms": "1" }).end(JSON.stringify({ type: "error", error: { type: "e", message: `no ${status}` } }));
    answers = [fail(529), claude("end_turn")];
    assert.deepEqual(await open().send("Look."), []);
    assert.equal(asked.length, 2);
    answers = [fail(400)];
    await assert.rejects(open().send("Look."), /no 400/);
    assert.equal(asked.length, 3);
    // Halfway through an answer.
    answers = [(response) => stream(response, [{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }], true)];
    await assert.rejects(open().send("Look."), /Overloaded/);
  });
});

describe("Haiku, and the fixed steps", () => {
  const said = (text: string): Answer => (response) =>
    stream(response, [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ], true);
  const client = () => new Anthropic({ apiKey: "the key", baseURL: url, maxRetries: 0 });

  it("gives Haiku room for its long answers, and no fallback, which it does not have", async () => {
    answers = [said("Done."), said("{}"), said("{}")];
    const chat = new AnthropicAgentModel({ client: client(), model: "claude-haiku-5-5" }).open("Be good.", TOOLS);
    assert.ok(chat.atMost("Look.")! > 0.032 && chat.atMost("Look.")! < 0.04);
    await chat.send("Look.");
    const fixed = new AnthropicModel({ client: client(), extractModel: "claude-haiku-5-5" });
    const request = { task: "extract", system: "S", context: "C", prompt: "P", schema: {} } as const;
    assert.ok(fixed.atMost(request)! < fixed.atMost({ ...request, task: "judge" })! / 5);
    await fixed.complete(request);
    await fixed.complete({ ...request, task: "judge", repeats: true });
    assert.deepEqual(asked.map(({ body, headers }) => [body.max_tokens, body.fallbacks, /fallback/.test(String(headers["anthropic-beta"]))]), [[64_000, undefined, false], [64_000, undefined, false], [32_000, "default", true]]);
    // A context is cached only where another request begins with it too.
    assert.deepEqual(asked.slice(1).map(({ body }) => (body.messages[0]!.content as JsonObject[])[0]), [{ type: "text", text: "C" }, { type: "text", text: "C", cache_control: { type: "ephemeral" } }]);
  });
});

describe("the agent on another company's model", () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 400 } };
  const answer = (calls: readonly [id: string, name: string, args: string][], reason = "tool_calls", more: JsonObject = { usage }): Answer => (response) =>
    stream(response, [
      { id: "c", object: "chat.completion.chunk", created: 1, model: "glm", choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls.map(([id, name, args], index) => ({ index, id, type: "function", function: { name, arguments: args } })) }, finish_reason: null }] },
      { id: "c", object: "chat.completion.chunk", created: 1, model: "glm", choices: [{ index: 0, delta: {}, finish_reason: reason }] },
      { id: "c", object: "chat.completion.chunk", created: 1, model: "glm", choices: [], ...more },
    ], false);
  const open = (price = "1,4,0.5") => compatibleAgent({ model: "glm", url: `${url}/v4`, key: "secret", price, onUsage }).open("Be good.", TOOLS);

  it("has the same tools, and what it costs is counted at the price given", async () => {
    const chat = open();
    answers = [answer([["a", "done", '{"document":"d1"}']]), answer([], "stop")];
    assert.deepEqual(await chat.send("Look."), [{ id: "a", name: "done", input: { document: "d1" } }]);
    assert.deepEqual(await chat.send([{ id: "a", text: "Good." }]), []);
    assert.deepEqual([asked[0]!.path, asked[0]!.headers.authorization, asked[0]!.body.model], ["/v4/chat/completions", "Bearer secret", "glm"]);
    assert.deepEqual(asked[0]!.body.tools.map((t) => (t.function as JsonObject).parameters), TOOLS.map((t) => t.input));
    assert.deepEqual(asked[1]!.body.messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
    assert.equal(costOf(used[0]!), (600 * 1 + 400 * 0.5 + 100 * 4) / 1e6);
    assert.ok(chat.atMost("More.")! > (1100 * 1.25 + 16_000 * 4) / 1e6);
  });

  it("answers each call once, one it can't read too", async () => {
    const chat = open();
    answers = [answer([["a", "read", '{"id":'], ["b", "delete_document", "{}"], ["c", "done", '{"document":"d1"}']], "stop"), answer([], "stop")];
    const calls = await chat.send("Look.");
    assert.deepEqual(calls.map((c) => [c.id, c.name, c.input]), [["a", "read", '{"id":'], ["b", "delete_document", {}], ["c", "done", { document: "d1" }]]);
    await chat.send(calls.map((c) => ({ id: c.id, text: `answer ${c.id}`, refused: true })));
    const told = asked[1]!.body.messages.filter((m) => m.role === "tool");
    assert.deepEqual(told.map((m) => [m.tool_call_id, m.content]), [["a", "answer a"], ["b", "answer b"], ["c", "answer c"]]);
  });

  it("needs to know what it costs", async () => {
    for (const price of ["", "1", "1,x", "-1,2", "1,"]) assert.throws(() => open(price), /Say what glm costs/);
    assert.equal(open("0,0").atMost("Look."), 0);
    answers = [answer([], "stop", {})];
    await assert.rejects(open().send("Look."), /does not say how many tokens/);
  });
});
