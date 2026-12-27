import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model, ModelRequest } from "../ports.ts";
import type { Json } from "../types.ts";
import { DEFAULT_MODEL, EFFORT, ModelAnswerError, type ModelUsage } from "./anthropic.ts";
import { mostOf } from "./prices.ts";

/** Tokens in one answer, at the most. Claude Code sets no limit that we know: the longest seen was 62,704. */
const MOST_OUTPUT = 64_000;

export interface ClaudeCodeModelOptions {
  /** The Claude Code program. Defaults to `claude` on the PATH. */
  command?: string;
  /** Model for each step. Both default to claude-sonnet-5-6. */
  extractModel?: string;
  judgeModel?: string;
  /** Called after every request with what it used. */
  onUsage?: (usage: ModelUsage) => void;
  /** Milliseconds one request may take before it is stopped, and fails. Defaults to 20 minutes. */
  longestMs?: number;
}

/** What `claude -p --output-format json` prints. */
interface Answer {
  is_error: boolean;
  result?: string;
  stop_reason?: string | null;
  structured_output?: Json;
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

/**
 * Claude through the Claude Code installed on this computer, with whatever it
 * is signed in with, so no API key is needed. Each request is one `claude -p`
 * that has no tools, no MCP servers and none of the person's own instructions
 * or hooks, in an empty folder: it can read the request and answer, and
 * nothing else. The documents go in on stdin, never on the command line, where
 * other programs could read them.
 */
export class ClaudeCodeModel implements Model {
  private readonly command: string;
  private readonly models: { [task in ModelRequest["task"]]: string };
  private readonly onUsage: ((usage: ModelUsage) => void) | null;
  private readonly longestMs: number;

  constructor(options: ClaudeCodeModelOptions = {}) {
    this.command = options.command ?? "claude";
    this.models = { extract: options.extractModel ?? DEFAULT_MODEL, judge: options.judgeModel ?? DEFAULT_MODEL };
    this.onUsage = options.onUsage ?? null;
    this.longestMs = options.longestMs ?? 20 * 60_000;
  }

  atMost(request: ModelRequest): number | null {
    return mostOf(this.models[request.task], request, MOST_OUTPUT);
  }

  async complete(request: ModelRequest): Promise<Json> {
    const model = this.models[request.task];
    const started = performance.now();
    const answer = await this.ask(model, request);
    const usage = answer.usage;
    if (usage) {
      this.onUsage?.({
        task: request.task,
        model,
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        ms: performance.now() - started,
      });
    }
    if (answer.is_error) throw new Error(`Claude Code: ${answer.result ?? "the request failed."}`);
    if (answer.stop_reason === "refusal") throw new ModelAnswerError(`The model declined the ${request.task} request.`);
    if (answer.structured_output === undefined) throw new ModelAnswerError(`The ${request.task} answer did not follow its schema.`);
    return answer.structured_output;
  }

  private async ask(model: string, request: ModelRequest): Promise<Answer> {
    const cwd = await mkdtemp(join(tmpdir(), "markdream-"));
    try {
      const { out, err, code } = await run(this.command, [
        "-p",
        "--output-format", "json",
        "--json-schema", JSON.stringify(request.schema),
        "--system-prompt", request.system,
        "--model", model,
        "--effort", EFFORT[request.task],
        "--tools", "",
        "--safe-mode",
        "--strict-mcp-config",
        "--no-session-persistence",
      ], cwd, [request.context, request.prompt].filter(Boolean).join("\n\n"), this.longestMs);
      try {
        return JSON.parse(out) as Answer;
      } catch {
        throw new Error(`Claude Code stopped without an answer (${code === null ? "it took too long" : `exit ${code}`}). ${err.trim().slice(0, 500)}`.trim());
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

function run(command: string, args: string[], cwd: string, input: string, longestMs: number): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd });
    // Not spawn's own timeout: that one keeps waiting when the program could not be started.
    const stop = setTimeout(() => child.kill(), longestMs);
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (err += text));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(stop);
      reject(error.code === "ENOENT" ? new Error(`Claude Code was not found: there is no "${command}" to run. Install it and sign in, then try again.`) : error);
    });
    child.on("close", (code) => {
      clearTimeout(stop);
      resolve({ out, err, code });
    });
    // A program that ends before it reads everything closes the pipe; what it printed says why.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
