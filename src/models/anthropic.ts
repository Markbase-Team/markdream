import Anthropic from "@anthropic-ai/sdk";
import type { Model, ModelRequest } from "../ports.ts";
import type { Json } from "../types.ts";
import { maxOutputOf, mostOf, type Price } from "./prices.ts";

export interface AnthropicModelOptions {
  /** Defaults to the SDK's own credential lookup: ANTHROPIC_API_KEY, or an `ant auth login` profile. */
  client?: Anthropic;
  /** Model for each step. Both default to claude-sonnet-5-6. */
  extractModel?: string;
  judgeModel?: string;
  /** Called after every request with what it used: for billing, cost reports and latency. */
  onUsage?: (usage: ModelUsage) => void;
}

/** What one request to the model used. */
export interface ModelUsage {
  task: ModelRequest["task"] | "agent";
  model: string;
  /** What the model costs, when it is not one of those in prices.ts. */
  price?: Price | undefined;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Wall-clock time of the request. */
  ms: number;
}

/** The model refused, ran out of room, or answered with something that is not JSON. */
export class ModelAnswerError extends Error {}

/** Without a key, Anthropic's client answers in words about its own settings. These say what to do. */
export function sayHowToSignIn(error: unknown): never {
  if (error instanceof Anthropic.CredentialsError) throw new Error("There is no key for Claude. Set ANTHROPIC_API_KEY, or sign in with `ant auth login`. Or add --claude-code to use the Claude Code on this computer.", { cause: error });
  throw error;
}

/** The model for each step, unless a caller picks another. */
export const DEFAULT_MODEL = "claude-sonnet-5-6";

/** Tokens in one answer. */
const MAX_OUTPUT = 32_000;
/** How hard the model thinks: filing is routine, judging is not. */
export const EFFORT = { extract: "low", judge: "high" } as const;

/**
 * Claude through the Messages API. The answer is held to the request's JSON
 * schema with structured outputs, a context that several calls begin with is
 * cached so they pay for it once, and a request a safety
 * classifier declines falls back to another model on the server.
 */
export class AnthropicModel implements Model {
  private readonly client: Anthropic;
  private readonly models: { [task in ModelRequest["task"]]: string };
  private readonly onUsage: ((usage: ModelUsage) => void) | null;

  constructor(options: AnthropicModelOptions = {}) {
    this.client = options.client ?? new Anthropic();
    this.models = {
      extract: options.extractModel ?? DEFAULT_MODEL,
      judge: options.judgeModel ?? DEFAULT_MODEL,
    };
    this.onUsage = options.onUsage ?? null;
  }

  atMost(request: ModelRequest): number | null {
    const model = this.models[request.task];
    return mostOf(model, request, maxOutputOf(model, MAX_OUTPUT));
  }

  async complete(request: ModelRequest): Promise<Json> {
    const content: Anthropic.Beta.BetaTextBlockParam[] = [];
    if (request.context) content.push({ type: "text", text: request.context, ...(request.repeats && { cache_control: { type: "ephemeral" } }) });
    content.push({ type: "text", text: request.prompt });

    const model = this.models[request.task];
    const started = performance.now();
    // Streamed: the SDK refuses a call this long without it.
    const response = await this.client.beta.messages.stream({
      model,
      max_tokens: maxOutputOf(model, MAX_OUTPUT),
      // There is none for Haiku.
      ...(!model.startsWith("claude-haiku") && { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }),
      // Summaries stream while the model thinks. With thinking hidden, a long call
      // can send nothing for over five minutes and Node's fetch drops the body.
      thinking: { type: "adaptive", display: "summarized" },
      system: request.system,
      messages: [{ role: "user", content }],
      output_config: { effort: EFFORT[request.task], format: { type: "json_schema", schema: request.schema } },
    }).finalMessage().catch(sayHowToSignIn);

    this.onUsage?.({
      task: request.task,
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
      ms: performance.now() - started,
    });
    if (response.stop_reason === "refusal") throw new ModelAnswerError(`The model declined the ${request.task} request.`);
    if (response.stop_reason === "max_tokens") throw new ModelAnswerError(`The ${request.task} answer ran past its length limit.`);
    // Such as a schema it could not follow: what there is of the answer may be only part of one.
    if (response.stop_reason !== "end_turn") throw new ModelAnswerError(`The ${request.task} answer was cut short (${response.stop_reason}).`);
    const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    try {
      return JSON.parse(text) as Json;
    } catch {
      throw new ModelAnswerError(`The ${request.task} answer was not JSON.`);
    }
  }
}
