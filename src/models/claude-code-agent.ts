import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isJsonObject, type JsonObject } from "../json.ts";
import type { AgentChat, AgentModel, ToolAnswer, ToolCall, ToolSpec } from "../ports.ts";
import type { Json } from "../types.ts";
import { DEFAULT_MODEL, ModelAnswerError, type ModelUsage } from "./anthropic.ts";
import { costOf, isLong, tokensAtMost } from "./prices.ts";

export interface ClaudeCodeAgentOptions {
  /** The Claude Code program. Defaults to `claude` on the PATH. */
  command?: string;
  /** Defaults to claude-sonnet-5-6. */
  model?: string;
  onUsage?: (usage: ModelUsage) => void;
}

/** What our tools are called inside Claude Code, before their own name. */
const SERVER = "vault";
const MAX_OUTPUT = 16_000;
/** Tokens Claude Code adds to a request of its own. */
const ITS_OWN = 2_000;
/** Milliseconds to wait for the other calls of one answer: Claude Code makes them side by side. */
const TOGETHER_MS = 50;
const LOOKS = new Set(["list", "search", "read", "history"]);

/**
 * An agent through the Claude Code installed on this computer, with whatever
 * it is signed in with. Each conversation is one `claude -p` in an empty
 * folder that has the agent's tools and no others, and none of the person's
 * own settings, hooks or servers. Claude Code asks for a tool over a port of
 * this computer, at an address only it is given, and the documents go in on
 * stdin and through that port, never on the command line.
 */
export class ClaudeCodeAgentModel implements AgentModel {
  private readonly command: string;
  checker?: AgentModel;
  private readonly model: string;
  private readonly onUsage: (usage: ModelUsage) => void;

  constructor(options: ClaudeCodeAgentOptions = {}) {
    this.command = options.command ?? "claude";
    this.model = options.model ?? DEFAULT_MODEL;
    this.onUsage = options.onUsage ?? (() => {});
  }

  open(system: string, tools: readonly ToolSpec[]): AgentChat {
    return new Conversation(this.command, this.model, this.onUsage, system, tools);
  }
}

class Conversation implements AgentChat {
  private readonly command: string;
  private readonly model: string;
  private readonly onUsage: (usage: ModelUsage) => void;
  private readonly system: string;
  private readonly tools: readonly ToolSpec[];
  private readonly path = `/${randomBytes(24).toString("hex")}`;
  private server: Server | null = null;
  private child: ChildProcess | null = null;
  private folder: string | null = null;
  /** Calls the agent has not been told of yet, and how to answer the ones it has. */
  private asked: ToolCall[] = [];
  private readonly answers = new Map<string, (answer: ToolAnswer) => void>();
  private next = 0;
  /** It finished its turn, or it ended and this is why. */
  private rested = false;
  private failed: Error | null = null;
  private wake: () => void = () => {};
  private said: number;
  private began: JsonObject = {};

  constructor(command: string, model: string, onUsage: (usage: ModelUsage) => void, system: string, tools: readonly ToolSpec[]) {
    this.command = command;
    this.model = model;
    this.onUsage = onUsage;
    this.system = system;
    this.tools = tools;
    this.said = ITS_OWN + tokensAtMost(system + JSON.stringify(tools));
  }

  atMost(next: string | readonly ToolAnswer[]): number | null {
    return costOf({ model: this.model, inputTokens: 0, outputTokens: MAX_OUTPUT, cacheReadTokens: 0, cacheWriteTokens: this.said + tokensAtMost(JSON.stringify(next)) });
  }

  long(): boolean {
    return isLong(this.model, this.said);
  }

  async send(next: string | readonly ToolAnswer[]): Promise<ToolCall[]> {
    this.rested = false;
    if (typeof next === "string") {
      await this.start();
      this.child!.stdin!.write(`${JSON.stringify({ type: "user", message: { role: "user", content: next } })}\n`);
    } else {
      for (const answer of next) {
        this.answers.get(answer.id)?.(answer);
        this.answers.delete(answer.id);
      }
    }
    while (this.asked.length === 0 && !this.rested && !this.failed) await new Promise<void>((wake) => (this.wake = wake));
    if (this.asked.length > 0) await new Promise((done) => setTimeout(done, TOGETHER_MS));
    else if (this.failed) throw this.failed;
    return this.asked.splice(0);
  }

  close(): void {
    this.child?.kill();
    this.server?.close();
    this.server?.closeAllConnections();
    if (this.folder) void rm(this.folder, { recursive: true, force: true });
  }

  private async start(): Promise<void> {
    if (this.child) return;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const reply = (status: number, body?: object) => response.writeHead(status, { "content-type": "application/json" }).end(body && JSON.stringify(body));
        if (request.url !== this.path) return reply(404);
        if (request.method !== "POST") return reply(405);
        const message = JSON.parse(Buffer.concat(chunks).toString()) as JsonObject;
        // Only news: it wants no answer.
        if (message.id === undefined) return reply(202);
        this.serve(message, (result) => reply(200, { jsonrpc: "2.0", id: message.id!, result }));
      });
    });
    this.server = server;
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const cwd = (this.folder = await mkdtemp(join(tmpdir(), "markdream-")));
    // In a file, because other programs can read a command line.
    const config = join(cwd, "servers.json");
    await writeFile(config, JSON.stringify({ mcpServers: { [SERVER]: { type: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${this.path}` } } }), { mode: 0o600 });
    const child = spawn(
      this.command,
      [
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--system-prompt", this.system,
        "--model", this.model,
        "--effort", "medium",
        "--tools", "",
        "--allowedTools", `mcp__${SERVER}`,
        "--setting-sources", "",
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--mcp-config", config,
        "--no-session-persistence",
      ],
      {
        cwd,
        env: {
          ...process.env,
          // Every tool in every request, as they are, and nothing cut or summarized on the way.
          ENABLE_TOOL_SEARCH: "false",
          DISABLE_AUTO_COMPACT: "1",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(MAX_OUTPUT),
          MAX_MCP_OUTPUT_TOKENS: "200000",
          MCP_TOOL_TIMEOUT: String(30 * 60_000),
        },
      },
    );
    this.child = child;
    let err = "";
    child.stderr!.setEncoding("utf8").on("data", (text: string) => (err += text));
    child.stdin!.on("error", () => {});
    createInterface({ input: child.stdout! }).on("line", (line) => this.heard(line));
    child.on("error", (error: NodeJS.ErrnoException) => this.end(error.code === "ENOENT" ? new Error(`Claude Code was not found: there is no "${this.command}" to run. Install it and sign in, then try again.`) : error));
    child.on("close", (code) => this.end(new Error(`Claude Code stopped (exit ${code}). ${err.trim().slice(0, 500)}`.trim())));
  }

  private end(error: Error): void {
    this.failed ??= error;
    this.wake();
  }

  /** What Claude Code asks of the server that has the tools. */
  private serve(message: JsonObject, reply: (result: JsonObject) => void): void {
    const params = isJsonObject(message.params) ? message.params : {};
    if (message.method === "initialize") reply({ protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "1" } });
    else if (message.method === "tools/list") reply({ tools: this.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input as Json, annotations: { readOnlyHint: LOOKS.has(t.name) } })) });
    else if (message.method === "tools/call") {
      const id = String(this.next++);
      this.answers.set(id, (answer) => reply({ content: [{ type: "text", text: answer.text }], isError: answer.refused ?? false }));
      this.asked.push({ id, name: String(params.name), input: params.arguments ?? {} });
      this.wake();
    } else reply({});
  }

  /** A line Claude Code printed. */
  private heard(line: string): void {
    const event = JSON.parse(line) as JsonObject;
    const inner = isJsonObject(event.event) ? event.event : {};
    // What went in is told when an answer starts, and what came out when it ends.
    if (isJsonObject(inner.message) && isJsonObject(inner.message.usage)) this.began = inner.message.usage;
    if (inner.type === "message_delta" && isJsonObject(inner.usage)) {
      const usage: JsonObject = { ...this.began, ...inner.usage };
      const count = (name: string) => Number(usage[name] ?? 0);
      const [input, output, read, written] = [count("input_tokens"), count("output_tokens"), count("cache_read_input_tokens"), count("cache_creation_input_tokens")];
      this.said = input + output + read + written;
      this.onUsage({ task: "agent", model: this.model, inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: written, ms: 0 });
    }
    if (event.type !== "result") return;
    if (event.is_error) this.end(new Error(`Claude Code: ${typeof event.result === "string" ? event.result : "the request failed."}`));
    else if (event.stop_reason === "refusal") this.end(new ModelAnswerError("The model stopped (refusal)."));
    this.rested = true;
    this.wake();
  }
}
