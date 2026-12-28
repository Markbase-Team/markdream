import type { AgentModel, Model } from "../ports.ts";
import { AnthropicAgentModel } from "./anthropic-agent.ts";
import { AnthropicModel, type ModelUsage } from "./anthropic.ts";
import { ClaudeCodeAgentModel } from "./claude-code-agent.ts";
import { ClaudeCodeModel } from "./claude-code.ts";
import { compatibleAgent } from "./compatible-agent.ts";

/** Where the choice of a model is read from: the environment. */
export type ModelSettings = Readonly<Record<string, string | undefined>>;

export type MakeModel = (onUsage?: (usage: ModelUsage) => void) => Model;
export type MakeAgent = (onUsage: (usage: ModelUsage) => void) => AgentModel;

/** The model of the fixed steps: Claude through the API, or through the Claude Code on this computer. */
export function modelMaker(claudeCode: boolean, settings: ModelSettings): MakeModel {
  const models = { extractModel: settings.MARKDREAM_EXTRACT_MODEL, judgeModel: settings.MARKDREAM_JUDGE_MODEL };
  return (onUsage) => (claudeCode ? new ClaudeCodeModel({ ...models, onUsage }) : new AnthropicModel({ ...models, onUsage }));
}

/**
 * The agent's model: Claude at work with tools, through the same two, or
 * another model behind an address of its own. MARKDREAM_AGENT_CHECK_MODEL is a
 * Claude model that judges what documents disagree on: the first reads them,
 * notes what may disagree, and writes the pages.
 */
export function agentMaker(claudeCode: boolean, settings: ModelSettings): MakeAgent {
  const { MARKDREAM_AGENT_CHECK_MODEL: checkModel, MARKDREAM_AGENT_MODEL: model, MARKDREAM_AGENT_URL: url, MARKDREAM_AGENT_KEY: key, MARKDREAM_AGENT_PRICE: price } = settings;
  const Claude = claudeCode ? ClaudeCodeAgentModel : AnthropicAgentModel;
  /** Both, as one. */
  const withChecker = (agent: AgentModel, onUsage: (usage: ModelUsage) => void): AgentModel => {
    if (checkModel) agent.checker = new Claude({ onUsage, model: checkModel });
    return agent;
  };
  if (url && !claudeCode) {
    if (!model) throw new Error("Set MARKDREAM_AGENT_MODEL to the model to use at MARKDREAM_AGENT_URL.");
    return (onUsage) => withChecker(compatibleAgent({ model, url, key, price: price ?? "", onUsage }), onUsage);
  }
  return (onUsage) => withChecker(new Claude({ onUsage, ...(model && { model }) }), onUsage);
}

/** A limit in dollars. One that is not a number must not mean no limit. */
export function dollars(name: string, value: string): number {
  const n = Number(value);
  if (!(n > 0)) throw new Error(`${name} must be a number of dollars above 0.`);
  return n;
}
