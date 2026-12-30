import assert from "node:assert/strict";
import { AGENT_SYSTEM, CHECK_SYSTEM, CHECK_TOOLS, INDEX_SYSTEM, INDEX_TOOLS, FILL_SYSTEM, FILL_TOOLS, FIND_SYSTEM, FIND_TOOLS, JUDGE_SYSTEM, JUDGE_TOOLS, PAGES_SYSTEM, PAGES_TOOLS, TIDY_SYSTEM, TIDY_TOOLS, TOOLS } from "../agent/prompt.ts";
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
  /** The same, for the conversations that look for disagreements for a checker. */
  finds: Turn[][] = [];
  toldToFind: string[][] = [];
  /** And for the one that looks at all pages at the end. With no script it leaves them as they are, for nothing. */
  tidies: Turn[][] = [];
  toldToTidy: string[][] = [];
  /** And for the ones that fill in a file. With no script they write nothing. */
  fills: Turn[][] = [];
  toldToFill: string[][] = [];
  /** Its conversations are too long from the first answer on. */
  isLong = false;
  closed = 0;
  /** Dollars a request may cost at most, and what it does cost: tokens of output at the default model's price. */
  most: number | null = 0.01;
  tokens = 1000;
  model = DEFAULT_MODEL;
  onUsage: (usage: ModelUsage) => void = () => {};
  /** Another, that judges what this one notes, before this one writes pages. */
  checker?: ScriptedAgent;
  /** It is such a checker. */
  checks = false;

  open(system: string, tools: readonly { name: string }[]) {
    const alone = !this.checker && !this.checks;
    const tidying = system === TIDY_SYSTEM || system === INDEX_SYSTEM;
    /** A vault with no pages. */
    const plain = system === INDEX_SYSTEM || system === CHECK_SYSTEM;
    const filling = system === FILL_SYSTEM;
    const finding = !!this.checker && system === FIND_SYSTEM;
    assert.equal(system, filling ? FILL_SYSTEM : tidying ? (plain ? INDEX_SYSTEM : TIDY_SYSTEM) : alone ? (plain ? CHECK_SYSTEM : AGENT_SYSTEM) : this.checks ? JUDGE_SYSTEM : finding ? FIND_SYSTEM : PAGES_SYSTEM);
    assert.deepEqual(tools, filling ? FILL_TOOLS : tidying ? (plain ? INDEX_TOOLS : TIDY_TOOLS) : alone ? (plain ? CHECK_TOOLS : TOOLS) : this.checks ? JUDGE_TOOLS : finding ? FIND_TOOLS : PAGES_TOOLS);
    const script = (filling ? this.fills : tidying ? this.tidies : finding ? this.finds : this.scripts).shift();
    const told: string[] = [];
    (filling ? this.toldToFill : tidying ? this.toldToTidy : finding ? this.toldToFind : this.told).push(told);
    let turn = 0;
    return {
      long: () => this.isLong,
      close: () => void this.closed++,
      atMost: () => this.most,
      send: async (next: string | readonly ToolAnswer[]): Promise<ToolCall[]> => {
        const answers = typeof next === "string" ? [] : next;
        const text = typeof next === "string" ? next : next.map((a) => a.text).join("\n");
        told.push(text);
        if ((tidying || filling) && !script) return [];
        this.onUsage({ task: "agent", model: this.model, inputTokens: 0, outputTokens: this.tokens, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 1 });
        const asked = script ? ((await script[turn]?.({ text, answers })) ?? []) : unscripted(turn, told[0]!);
        turn++;
        if (asked instanceof Error) throw asked;
        return asked.map(([name, input], i) => ({ id: `t${turn}-${i}`, name, input: { ...blank(name), ...input } }));
      },
    };
  }
}

/** Every document is read, and then done. */
const unscripted = (turn: number, opening: string): Ask[] => (turn > 1 ? [] : idsIn(opening).map((id): Ask => (turn === 0 ? ["read", { id }] : ["done", { document: id }])));

/** The documents a conversation begins with. */
export const idsIn = (text: string) => [...text.matchAll(/^Document (?:"[^"]*", id (.+?), at |(.+?) was deleted)/gm)].map((m) => (m[1] ?? m[2])!);

/** Every field of a tool, empty. */
function blank(name: string): JsonObject {
  const fields = [...TOOLS, ...FIND_TOOLS, ...TIDY_TOOLS, ...FILL_TOOLS].find((t) => t.name === name)?.input.properties as { [name: string]: { type: string; enum?: string[] } } | undefined;
  return Object.fromEntries(Object.entries(fields ?? {}).map(([k, f]) => [k, f.enum ? f.enum[0]! : f.type === "integer" ? 0 : f.type === "array" ? [] : ""]));
}
