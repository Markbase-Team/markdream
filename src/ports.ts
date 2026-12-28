import type { Doc, Json } from "./types.ts";

// The places Markdream meets the world. Each has a small default here and
// a production version in whatever hosts the engine.

/** One request to a language model. The answer must match `schema`. */
export interface ModelRequest {
  /** Which kind of step is asking: a host may route writing to one model and judging to another. */
  task: "extract" | "judge";
  system: string;
  /** Text that other calls may begin with too: a whole document, or the outline of every page. */
  context?: string;
  /** Another call with the same beginning comes after this one, or came before it: a host should cache it. Without it a cache is paid for and never read. */
  repeats?: boolean;
  prompt: string;
  /** JSON Schema the answer must follow. */
  schema: { [key: string]: Json };
}

/** A language model: takes a request, answers with JSON. */
export interface Model {
  complete(request: ModelRequest): Promise<Json>;
  /** The most this request can cost, in dollars, or null when the model's price is not known. A run with a spending limit needs it. */
  atMost?(request: ModelRequest): number | null;
}

/** Something a model may ask for while it works. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of what it is asked with. */
  input: { [key: string]: Json };
}

export interface ToolCall {
  id: string;
  name: string;
  input: Json;
}

export interface ToolAnswer {
  id: string;
  text: string;
  /** What was asked was not done: `text` says why. */
  refused?: true;
}

/** One conversation with a model that uses tools. It keeps what was said. */
export interface AgentChat {
  /** The most the next request can cost, in dollars, with this in it. Null when the model's price is not known. */
  atMost(next: string | readonly ToolAnswer[]): number | null;
  /** Say something, or answer every call of the last turn. The model's next calls, or none when it is done. */
  send(next: string | readonly ToolAnswer[]): Promise<ToolCall[]>;
  /** It has grown so long that a new one costs less. Left out: its length does not matter. */
  long?(): boolean;
  /** Nothing more is said: let go of what the conversation holds. */
  close(): void;
}

/** A model that works through a task by itself, with tools. */
export interface AgentModel {
  open(system: string, tools: readonly ToolSpec[]): AgentChat;
  /** The model that judges what documents disagree on, from the passages this one noted, before this one writes the pages. Left out: this one does all of it, in one conversation. */
  checker?: AgentModel | undefined;
}

/** Where documents come from: a folder, a git tree, an app's database. */
export interface Source {
  list(): AsyncIterable<Doc>;
}

/**
 * A folder the engine writes to: agent memory, or what the check keeps
 * between runs. A directory on disk, a vault's agent folder, a memory store.
 * Paths are relative, with forward slashes.
 */
export interface MemoryDir {
  /** The file's text, or null when there is none. */
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Every file, as relative paths. */
  list(): Promise<string[]>;
}
