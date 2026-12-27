import assert from "node:assert/strict";
import { AGENT_SYSTEM, TOOLS } from "../agent/prompt.ts";
import type { JsonObject } from "../json.ts";
import { DEFAULT_MODEL, type ModelUsage } from "../models/anthropic.ts";
import type { AgentModel, ToolAnswer, ToolCall } from "../ports.ts";

/** What a turn asks for: tools with some of their fields. The others are empty. */
export type Ask = [name: string, input?: JsonObject];
/** One turn, from what the last one was answered. Nothing: it is done talking. */
export type Turn = (last: { text: string; answers: readonly ToolAnswer[] }) => Ask[] | Error | Promise<Ask[]>;

/** A model that follows a script, so what is tested is what code lets it do. */
export class ScriptedAgent implements AgentModel {
  /** The turns of each conversation, in order. One with no script marks every document as read and done. */
  scripts: Turn[][] = [];
  /** Everything it was told, a conversation at a time. */
  told: string[][] = [];
  closed = 0;
  /** Dollars a request may cost at most, and what it does cost: tokens of output at the default model's price. */
  most: number | null = 0.01;
  tokens = 1000;
  model = DEFAULT_MODEL;
  onUsage: (usage: ModelUsage) => void = () => {};

  open(system: string, tools: readonly { name: string }[]) {
    assert.equal(system, AGENT_SYSTEM);
    assert.equal(tools.length, TOOLS.length);
    const script = this.scripts.shift();
    const told: string[] = [];
    this.told.push(told);
    let turn = 0;
    return {
      close: () => void this.closed++,
      atMost: () => this.most,
      send: async (next: string | readonly ToolAnswer[]): Promise<ToolCall[]> => {
        const answers = typeof next === "string" ? [] : next;
        const text = typeof next === "string" ? next : next.map((a) => a.text).join("\n");
        told.push(text);
        this.onUsage({ task: "agent", model: this.model, inputTokens: 0, outputTokens: this.tokens, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 1 });
        const asked = script ? ((await script[turn]?.({ text, answers })) ?? []) : turn === 0 ? idsIn(text).flatMap((id): Ask[] => [["read", { id }], ["done", { document: id }]]) : [];
        turn++;
        if (asked instanceof Error) throw asked;
        return asked.map(([name, input], i) => ({ id: `t${turn}-${i}`, name, input: { ...blank(name), ...input } }));
      },
    };
  }
}

/** The documents a conversation begins with. */
export const idsIn = (text: string) => [...text.matchAll(/^Document (?:"[^"]*", id (.+?), at |(.+?) was deleted)/gm)].map((m) => (m[1] ?? m[2])!);

/** Every field of a tool, empty. */
function blank(name: string): JsonObject {
  const fields = TOOLS.find((t) => t.name === name)?.input.properties as { [name: string]: { type: string; enum?: string[] } } | undefined;
  return Object.fromEntries(Object.entries(fields ?? {}).map(([k, f]) => [k, f.enum ? f.enum[0]! : f.type === "integer" ? 0 : f.type === "array" ? [] : ""]));
}
