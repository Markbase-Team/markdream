import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AiAgentModel } from "../src/models/ai-agent.ts";
import { AnthropicAgentModel } from "../src/models/anthropic-agent.ts";
import { AnthropicModel } from "../src/models/anthropic.ts";
import { agentMaker, dollars, modelMaker } from "../src/models/choose.ts";
import { ClaudeCodeAgentModel } from "../src/models/claude-code-agent.ts";
import { ClaudeCodeModel } from "../src/models/claude-code.ts";

const ignore = () => {};
const OTHER = { MARKDREAM_AGENT_URL: "http://localhost:11434/v1", MARKDREAM_AGENT_MODEL: "qwen3", MARKDREAM_AGENT_PRICE: "0,0" };

describe("which model is used", () => {
  it("is Claude through the API, or through Claude Code when asked", () => {
    assert.ok(modelMaker(false, {})() instanceof AnthropicModel);
    assert.ok(modelMaker(true, {})() instanceof ClaudeCodeModel);
    assert.ok(agentMaker(false, {})(ignore) instanceof AnthropicAgentModel);
    assert.ok(agentMaker(true, { MARKDREAM_AGENT_MODEL: "claude-opus-5-6" })(ignore) instanceof ClaudeCodeAgentModel);
  });

  it("is another company's for an agent, when its address is given, and Claude Code still wins", () => {
    const other = agentMaker(false, OTHER)(ignore);
    assert.ok(other instanceof AiAgentModel && !(other instanceof AnthropicAgentModel));
    assert.ok(agentMaker(true, OTHER)(ignore) instanceof ClaudeCodeAgentModel);
    assert.throws(() => agentMaker(false, { MARKDREAM_AGENT_URL: "http://localhost:1/v1" }), /Set MARKDREAM_AGENT_MODEL/);
    assert.throws(() => agentMaker(false, { ...OTHER, MARKDREAM_AGENT_PRICE: undefined })(ignore));
  });
});

describe("a limit in dollars", () => {
  it("is above 0, and never anything else", () => {
    assert.equal(dollars("--limit", "2.5"), 2.5);
    for (const wrong of ["0", "-1", "five", ""]) assert.throws(() => dollars("--limit", wrong), /--limit must be a number of dollars above 0/);
  });
});
