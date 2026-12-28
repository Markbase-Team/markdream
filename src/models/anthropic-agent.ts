import { createAnthropic, type AnthropicLanguageModelOptions } from "@ai-sdk/anthropic";
import Anthropic from "@anthropic-ai/sdk";
import type { JsonObject } from "../json.ts";
import { AiAgentModel } from "./ai-agent.ts";
import { DEFAULT_MODEL, sayHowToSignIn, type ModelUsage } from "./anthropic.ts";

export interface AnthropicAgentOptions {
  /** Defaults to the SDK's own credential lookup: ANTHROPIC_API_KEY, or an `ant auth login` profile. */
  client?: Anthropic;
  /** Defaults to claude-sonnet-5-6. */
  model?: string;
  onUsage?: (usage: ModelUsage) => void;
}

const CACHED = { anthropic: { cacheControl: { type: "ephemeral" as const } } };

/** Claude at work with tools, through the Messages API. */
export class AnthropicAgentModel extends AiAgentModel {
  constructor({ client = new Anthropic(), model = DEFAULT_MODEL, onUsage }: AnthropicAgentOptions = {}) {
    // The AI SDK knows only an API key. Anthropic's client also has the sign-in of `ant auth login`, so it carries the requests, and makes one again that failed.
    const provider = createAnthropic({
      apiKey: "sent by the client",
      fetch: (_, init) => {
        const { "x-api-key": _key, ...headers } = Object.fromEntries(new Headers(init!.headers));
        return client.post("/v1/messages", { body: JSON.parse(init!.body as string) as JsonObject, headers, stream: true, signal: init!.signal ?? undefined }).asResponse().catch(sayHowToSignIn);
      },
    });
    super({
      model: provider(model),
      onUsage,
      maxRetries: 0,
      providerOptions: {
        anthropic: {
          ...CACHED.anthropic,
          // There is none for Haiku.
          ...(!model.startsWith("claude-haiku") && { fallbacks: "default" }),
          // Shown, so that a long thought still sends something: see AnthropicModel.
          thinking: { type: "adaptive", display: "summarized" },
          effort: "medium",
        } satisfies AnthropicLanguageModelOptions,
      },
      systemOptions: CACHED,
    });
  }
}
