import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { AiAgentModel } from "./ai-agent.ts";
import type { ModelUsage } from "./anthropic.ts";

export interface CompatibleAgentOptions {
  model: string;
  /** Where the API is, up to and with its version: `http://localhost:11434/v1`. */
  url: string;
  key?: string | undefined;
  /** Dollars for a million tokens in and out, and in again from the cache: `0.6,2.2` or `0.6,2.2,0.11`. */
  price: string;
  onUsage?: ((usage: ModelUsage) => void) | undefined;
}

/** A model behind an API like OpenAI's, as most companies and the programs that run one on a computer have. */
export function compatibleAgent({ model, url, key, price, onUsage }: CompatibleAgentOptions): AiAgentModel {
  const [input = NaN, output = NaN, cacheRead = input] = price.split(",").map((n) => (n.trim() ? Number(n) : NaN));
  if (![input, output, cacheRead].every((n) => n >= 0)) throw new Error(`Say what ${model} costs, so that its spending can be limited: the dollars for a million tokens in and out, such as 0.6,2.2, or 0,0 for one on this computer.`);
  const provider = createOpenAICompatible({ name: "compatible", baseURL: url, includeUsage: true, ...(key && { apiKey: key }) });
  return new AiAgentModel({ model: provider(model), price: { input, output, cacheRead }, onUsage });
}
