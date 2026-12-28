import type { ModelRequest } from "../ports.ts";
import type { ModelUsage } from "./anthropic.ts";

/** Dollars for a million tokens. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

/** Anthropic's list prices, from https://platform.claude.com/docs/en/about-claude/pricing on 2026-12-25. */
const PRICES: { [model: string]: Price } = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
};
/** Haiku 5.5 charges a request five times as much when its prompt is longer than this. */
const HAIKU_LONG = 100_000;

/** Whether what is said so far leaves less than half of the room there is before a request costs more a token. */
export const isLong = (model: string, tokens: number): boolean => model.startsWith("claude-haiku-5-5") && tokens > HAIKU_LONG / 2;

/** What one request costs in dollars, at the price it comes with or the list price, or null for a model whose price is not known here. */
export function costOf({ model, price: own, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }: Omit<ModelUsage, "task" | "ms">): number | null {
  const price = own ?? PRICES[model.replace(/-\d{8}$/, "")];
  if (!price) return null;
  const long = model.startsWith("claude-haiku-5-5") && inputTokens + cacheReadTokens + cacheWriteTokens > HAIKU_LONG;
  // Requests here write the five-minute cache, at 1.25 times the price of input.
  const cost = (inputTokens * price.input + cacheWriteTokens * price.input * 1.25 + cacheReadTokens * price.cacheRead + outputTokens * price.output) / 1e6;
  return long ? cost * 5 : cost;
}

/** Haiku answers at more length than the larger models, and is cheap enough to let it: its answers were cut off at 32,000 tokens. */
export const maxOutputOf = (model: string, others: number): number => (model.startsWith("claude-haiku-5-5") ? 64_000 : others);

/** Bytes of text in a token, at the fewest: most text has more. */
const BYTES_A_TOKEN = 2;

/** The most tokens a text can be. */
export const tokensAtMost = (text: string): number => Math.ceil(Buffer.byteLength(text) / BYTES_A_TOKEN);

/** The most a request can cost with an answer of up to `outputTokens`, or null for a model whose price is not known here. */
export function mostOf(model: string, { system, context = "", prompt, schema }: ModelRequest, outputTokens: number): number | null {
  return costOf({ model, inputTokens: 0, outputTokens, cacheReadTokens: 0, cacheWriteTokens: tokensAtMost(system + context + prompt + JSON.stringify(schema)) });
}
