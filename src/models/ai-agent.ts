import { jsonSchema, streamText, tool, type JSONValue, type LanguageModel, type ModelMessage, type SystemModelMessage, type ToolSet } from "ai";
import type { AgentChat, AgentModel, ToolAnswer, ToolCall, ToolSpec } from "../ports.ts";
import type { Json } from "../types.ts";
import { ModelAnswerError, type ModelUsage } from "./anthropic.ts";
import { costOf, isLong, maxOutputOf, tokensAtMost, type Price } from "./prices.ts";

type ProviderOptions = NonNullable<SystemModelMessage["providerOptions"]>;

export interface AiAgentOptions {
  /** Any model of the Vercel AI SDK. */
  model: Exclude<LanguageModel, string>;
  /** What it costs. Left out for a Claude model whose price is known here. */
  price?: Price | undefined;
  onUsage?: ((usage: ModelUsage) => void) | undefined;
  /** What is particular to its provider: for every request, and for the system prompt. */
  providerOptions?: ProviderOptions;
  systemOptions?: ProviderOptions;
  /** Times a request that failed is made again. Defaults to the AI SDK's own. */
  maxRetries?: number;
}

/** Tokens in one answer. */
const MAX_OUTPUT = 16_000;

/**
 * An agent through the Vercel AI SDK, so with a model of any company, or one
 * on this computer. The AI SDK makes one step at a time here, and the tools
 * have no `execute`: VaultAgent answers the calls, in order, and asks what the
 * next step can cost before it is made. What was said is sent back as it was,
 * so a provider's cache holds and its thinking stays valid.
 */
export class AiAgentModel implements AgentModel {
  checker?: AgentModel;
  private readonly o: AiAgentOptions;

  constructor(options: AiAgentOptions) {
    this.o = options;
  }

  open(system: string, specs: readonly ToolSpec[]): AgentChat {
    const { model, price, onUsage, providerOptions, systemOptions, maxRetries } = this.o;
    const maxOutputTokens = maxOutputOf(model.modelId, MAX_OUTPUT);
    const tools: ToolSet = Object.fromEntries(specs.map((t) => [t.name, tool({ description: t.description, inputSchema: jsonSchema(t.input), strict: true })]));
    const instructions: SystemModelMessage = { role: "system", content: system, ...(systemOptions && { providerOptions: systemOptions }) };
    const messages: ModelMessage[] = [];
    /** The tool each open call is of. */
    let asked = new Map<string, string>();
    /** Tokens of everything said so far, as the last answer counted them, and the most what comes next can add. */
    let said = tokensAtMost(system + JSON.stringify(specs));
    const messageOf = (next: string | readonly ToolAnswer[]): ModelMessage =>
      typeof next === "string"
        ? { role: "user", content: next }
        : { role: "tool", content: next.map((a) => ({ type: "tool-result", toolCallId: a.id, toolName: asked.get(a.id)!, output: { type: a.refused ? "error-text" : "text", value: a.text } })) };
    return {
      atMost: (next) => costOf({ model: model.modelId, price, inputTokens: 0, outputTokens: maxOutputTokens, cacheReadTokens: 0, cacheWriteTokens: said + tokensAtMost(JSON.stringify(messageOf(next))) }),
      send: async (next) => {
        messages.push(messageOf(next));
        const started = performance.now();
        let failure: Error | null = null;
        const step = streamText({
          model,
          instructions,
          messages,
          tools,
          maxOutputTokens,
          ...(providerOptions && { providerOptions }),
          ...(maxRetries !== undefined && { maxRetries }),
          onError: ({ error }) => void (failure ??= error instanceof Error ? error : new Error(JSON.stringify(error))),
        });
        await step.consumeStream();
        if (failure) throw failure;
        const [usage, reason, raw, calls, response, said_] = await Promise.all([step.usage, step.finishReason, step.rawFinishReason, step.toolCalls, step.response, step.responseMessages]);
        const { cacheReadTokens: read = 0, cacheWriteTokens: written = 0 } = usage.inputTokenDetails;
        const [all, output] = [usage.inputTokens, usage.outputTokens];
        // What a request cost can't be held to the limit when it isn't told.
        if (all === undefined || output === undefined) throw new Error(`${model.modelId} does not say how many tokens a request took, so its spending cannot be limited.`);
        onUsage?.({ task: "agent", model: response.modelId, price, inputTokens: all - read - written, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: written, ms: performance.now() - started });
        said = all + output;
        // The AI SDK answers a call it can't read by itself. Every call is answered by the agent, which says what is wrong with it.
        messages.push(...said_.filter((m) => m.role === "assistant"));
        // Anything else cut the answer short, and what it asks for may be only half of it.
        if (reason !== "stop" && reason !== "tool-calls") throw new ModelAnswerError(`The model stopped (${raw ?? reason}).`);
        asked = new Map(calls.map((c) => [c.toolCallId, c.toolName]));
        return calls.map((c): ToolCall => ({ id: c.toolCallId, name: c.toolName, input: c.input as JSONValue as Json }));
      },
      long: () => isLong(model.modelId, said),
      close: () => {},
    };
  }
}
