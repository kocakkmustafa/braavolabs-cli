import { t, numberText } from "./locale";
/**
 * braavo mcp — a dependency-free Model Context Protocol stdio client.
 *
 * MCP stdio framing is line-delimited JSON-RPC 2.0: every message is a single
 * JSON object on one line terminated by "\n". This module implements just enough
 * of the client side to register servers, list their tools, and call a tool —
 * built on node:child_process + JSON.parse, with NO runtime dependency.
 *
 * Design notes:
 *   - Server config lives in ~/.braavo/mcp.json as { name: {command, args[]} }.
 *     The command is stored as an ARG ARRAY, never a joined string — so there is
 *     no shell and no injection seam when the server is later spawned.
 *   - A server gets the system variables and the ones its `env` names (`--env NAME`), not the
 *     whole environment of the terminal. Only names are stored, never a value.
 *   - The handshake is: initialize (request) → notifications/initialized (notify)
 *     → tools/list | tools/call. clientInfo identifies us as { name:"braavo" }.
 *   - The CLI discards child stderr. Only stdout carries JSON-RPC.
 *   - Every request has a timeout (default 10s) so a wedged server can't hang us.
 *
 * child spawn is injectable so tests drive a mock stdio server end-to-end.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { startProgram } from "./program";
import { positiveTimeout } from "./request-scope";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { CONFIG_DIR } from "./config";
import { systemEnv } from "../daemon/worker-env";

export const MCP_PATH = join(CONFIG_DIR, "mcp.json");
export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const BRAAVO_VERSION = "0.1.0";
export const DEFAULT_MCP_TIMEOUT_MS = 10_000;
/** Maximum UTF-8 bytes in one JSON-RPC line or incomplete frame. */
export const MAX_MCP_FRAME_BYTES = 1024 * 1024;

const CLIENT_INFO = { name: "braavo", version: BRAAVO_VERSION };

/** A registered MCP server: its launch command and discrete argument array. */
export interface McpServerDef {
  command: string;
  args: string[];
  /** Names of further variables of the terminal that this server gets. */
  env?: string[];
}
export type McpConfig = Record<string, McpServerDef>;

export function loadMcpConfig(path: string = MCP_PATH): McpConfig {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as McpConfig) : {};
  } catch {
    return {};
  }
}

export function saveMcpConfig(cfg: McpConfig, path: string = MCP_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2));
}

export function addMcpServer(cfg: McpConfig, name: string, command: string, args: string[], env: string[] = []): McpConfig {
  // Store args as a discrete array — string-joining here would reintroduce a
  // shell-injection seam at spawn time.
  return { ...cfg, [name]: { command, args: [...args], ...(env.length ? { env: [...env] } : {}) } };
}

export function removeMcpServer(cfg: McpConfig, name: string): McpConfig {
  const next = { ...cfg };
  delete next[name];
  return next;
}

export type ParsedMcpAdd = { name: string; command: string; args: string[]; env?: string[] } | { error: string };

const ADD_USAGE = "usage: braavo mcp add <name> [--env <VARIABLE>]... -- <command> [args...]";
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse `braavo mcp add <name> [--env <VARIABLE>]... -- <command> [args...]` from the tokens that
 * follow "add" (i.e. [name, "--", command, ...args]). The "--" separator is
 * mandatory so the server command is never confused with braavo's own flags.
 */
export function parseMcpAdd(afterAdd: string[]): ParsedMcpAdd {
  const name = afterAdd[0];
  if (!name || name.startsWith("-")) return { error: ADD_USAGE };
  const dashIdx = afterAdd.indexOf("--");
  if (dashIdx < 0) return { error: t('missing "--" separator before the server command') };
  const command = afterAdd[dashIdx + 1];
  if (!command) return { error: t('no command after "--"') };
  const args = afterAdd.slice(dashIdx + 2);
  const env: string[] = [];
  for (let i = 1; i < dashIdx; i++) {
    const word = afterAdd[i];
    // Anything else is a slip (`-e`, a second name): saved without it, the server would miss what was asked for.
    if (word !== "--env" && !word.startsWith("--env=")) return { error: ADD_USAGE };
    const variable = word === "--env" ? afterAdd[++i] : word.slice("--env=".length);
    // A value is never taken and never repeated: it would stand in mcp.json and in the shell history.
    if (!VARIABLE.test(variable)) return { error: ADD_USAGE };
    env.push(variable);
  }
  return { name, command, args, ...(env.length ? { env } : {}) };
}

export class McpError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}

export class McpProtocolError extends McpError {}

/** The server was not started: its configuration names a variable that is not set here. */
export class McpVariableError extends McpError {
  constructor(message: string, readonly variable?: string) { super(message); }
}

/** The names that an entry gives, for showing: a hand-written `NAME=value` is left out with its value. */
export function mcpEnvNames(def: McpServerDef): string[] {
  const named: unknown = def.env;
  return Array.isArray(named) ? named.filter((name) => typeof name === "string" && VARIABLE.test(name)) : [];
}

/** What the server gets: the system names and the ones its configuration names. */
export function mcpEnv(def: McpServerDef, source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const named: unknown = def.env ?? [];
  if (!Array.isArray(named) || !named.every((name) => typeof name === "string" && VARIABLE.test(name)))
    throw new McpVariableError(`mcp.json: "env": ["<VARIABLE>"]\n${ADD_USAGE}`);
  const env = systemEnv(named, source, platform);
  const there = new Set(Object.keys(env).map((name) => (platform === "win32" ? name.toUpperCase() : name)));
  const missing = named.find((name: string) => !there.has(platform === "win32" ? name.toUpperCase() : name));
  if (missing) throw new McpVariableError(t("{0} is not set in this terminal, and this MCP server asks for it. Set it, then try again.", missing), missing);
  return env;
}

export class McpTimeoutError extends Error {
  constructor(method: string, ms: number) {
    super(t('MCP request "{0}" timed out after {1}ms', method, numberText(ms)));
    this.name = "McpTimeoutError";
  }
}

/** Minimal child-process surface used by the client (so tests inject a fake). */
export interface McpChildLike {
  stdin: { write(s: string): void; on?(event: "error", cb: () => void): void };
  stdout: { on(event: "data", cb: (data: unknown) => void): void; once?(event: "end" | "error" | "close", cb: () => void): void };
  stderr: { on(event: "data", cb: (data: unknown) => void): void; once?(event: "error", cb: () => void): void };
  on(event: "error", cb: (err: Error) => void): void;
  kill(): void;
  stopped?: Promise<void>;
}

export type McpSpawn = (command: string, args: string[], env: Record<string, string>) => McpChildLike;

export interface McpClientOpts {
  timeoutMs: number;
  onStderr?: (chunk: string) => void;
}

interface Pending {
  resolve: (result: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A minimal JSON-RPC 2.0 client over one MCP stdio child. Buffers stdout,
 * splits on "\n", and matches responses to requests by numeric id.
 */
export class McpClient {
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private closed = false;

  constructor(private child: McpChildLike, private opts: McpClientOpts) {
    child.stdout.on("data", (d) => this.onData(String(d)));
    // stderr is DEBUG passthrough only — never parsed as JSON-RPC.
    child.stderr.on("data", (d) => this.opts.onStderr?.(String(d)));
    // A process can exit successfully before replying. Wait for stdout to
    // drain, since the child exit event may precede a valid final frame.
    const disconnect = () => this.close();
    child.on("error", disconnect);
    child.stdin.on?.("error", disconnect);
    child.stdout.once?.("error", disconnect);
    child.stdout.once?.("end", disconnect);
    child.stdout.once?.("close", disconnect);
    child.stderr.once?.("error", disconnect);
  }

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const raw = this.buf.slice(0, idx);
      if (Buffer.byteLength(raw, "utf8") > MAX_MCP_FRAME_BYTES) { this.failAll(new McpError(t("MCP output exceeded the 1 MiB frame limit"))); this.close(); return; }
      const line = raw.trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        // Non-JSON noise on stdout — ignore rather than crash. (stderr never reaches here.)
        continue;
      }
      if (typeof msg?.id !== "number") continue; // notifications / unmatched
      const p = this.pending.get(msg.id);
      if (!p) continue;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.jsonrpc !== "2.0" || "error" in msg || !("result" in msg)) {
        p.reject(new McpError("Invalid or failed MCP response"));
      } else {
        p.resolve(msg.result);
      }
    }
    if (Buffer.byteLength(this.buf, "utf8") > MAX_MCP_FRAME_BYTES) {
      this.buf = "";
      this.failAll(new McpError(t("MCP output exceeded the 1 MiB frame limit")));
      this.close();
    }
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  /** Send a request and resolve with its `result` (or reject on error/timeout). */
  request(method: string, params?: unknown): Promise<any> {
    if (this.closed) return Promise.reject(new McpError(t("client closed")));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpTimeoutError(method, this.opts.timeoutMs));
      }, this.opts.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); }
      catch { this.close(); }
    });
  }

  /** Fire a notification (no id, no response expected). */
  notify(method: string, params?: unknown): void {
    if (this.closed) throw new McpError(t("client closed"));
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.buf = "";
    this.failAll(new McpError(t("client closed")));
    try {
      this.child.kill();
    } catch {
      /* already gone */
    }
  }
}

export interface WithMcpOpts {
  timeoutMs?: number;
  onStderr?: (chunk: string) => void;
}

/**
 * Spawn a server, run the MCP handshake (initialize → notifications/initialized),
 * hand the ready client to `fn`, then always tear the child down.
 */
export async function withMcpServer<T>(
  def: McpServerDef,
  spawnImpl: McpSpawn,
  opts: WithMcpOpts,
  fn: (client: McpClient) => Promise<T>,
): Promise<T> {
  const timeoutMs = positiveTimeout(opts.timeoutMs, DEFAULT_MCP_TIMEOUT_MS);
  const child = spawnImpl(def.command, def.args, mcpEnv(def));
  const client = new McpClient(child, {
    timeoutMs,
    onStderr: opts.onStderr,
  });
  try {
    const hello = await client.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    if (hello?.protocolVersion !== MCP_PROTOCOL_VERSION || !hello.capabilities ||
        typeof hello.capabilities !== "object" || Array.isArray(hello.capabilities) ||
        typeof hello.serverInfo?.name !== "string" || !hello.serverInfo.name.trim()) throw new McpProtocolError("Invalid MCP handshake");
    client.notify("notifications/initialized");
    return await fn(client);
  } finally {
    client.close();
    await child.stopped;
  }
}

export interface McpTool {
  name: string;
  description?: string;
  [k: string]: unknown;
}

export interface McpContentBlock {
  type?: string;
  text?: string;
  [k: string]: unknown;
}

export interface McpCallResult {
  content: McpContentBlock[];
  isError: boolean;
}

/** Full flow: handshake, tools/list, return the tool descriptors. */
export async function listServerTools(
  def: McpServerDef,
  spawnImpl: McpSpawn,
  opts: WithMcpOpts = {},
): Promise<McpTool[]> {
  return withMcpServer(def, spawnImpl, opts, async (client) => {
    const res = await client.request("tools/list");
    if (!Array.isArray(res?.tools) || res.tools.some((tool: McpTool) => typeof tool?.name !== "string" ||
        !tool.name.trim() || (tool.description !== undefined && typeof tool.description !== "string"))) throw new McpError("Invalid MCP tool list");
    return res.tools as McpTool[];
  });
}

/** Full flow: handshake, tools/call, return the call result (content + isError). */
export async function callServerTool(
  def: McpServerDef,
  toolName: string,
  args: Record<string, unknown>,
  spawnImpl: McpSpawn,
  opts: WithMcpOpts = {},
): Promise<McpCallResult> {
  return withMcpServer(def, spawnImpl, opts, async (client) => {
    const res = await client.request("tools/call", {
      name: toolName,
      arguments: args ?? {},
    });
    if (!Array.isArray(res?.content) || (res.isError !== undefined && typeof res.isError !== "boolean") ||
        res.content.some((item: McpContentBlock) => !item || typeof item.type !== "string" || !item.type.trim() ||
          (item.type !== "text" && item.text !== undefined) ||
          (item.type === "text" && typeof item.text !== "string"))) throw new McpError("Invalid MCP call result");
    return {
      content: res.content as McpContentBlock[],
      isError: Boolean(res?.isError),
    };
  });
}

/** Default real spawn: node:child_process, pipes wired for line JSON-RPC. */
export function defaultMcpSpawn(command: string, args: string[], env: Record<string, string>): McpChildLike {
  const child = startProgram(command, args, { stdio: ["pipe", "pipe", "pipe"], env }) as ChildProcessWithoutNullStreams;
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  let force: NodeJS.Timeout | undefined;
  let limit: NodeJS.Timeout | undefined;
  const done = () => {
    clearTimeout(force);
    clearTimeout(limit);
    finish();
  };
  child.once("exit", done);
  return {
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, stopped,
    on: (event, cb) => { child.on(event, cb); },
    kill() {
      // Only the process this invocation started is ours. Inherited pipe
      // handles must not keep the CLI alive after the final response.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return done();
      force = setTimeout(() => { child.kill("SIGKILL"); }, 250);
      limit = setTimeout(() => { child.unref(); done(); }, 1000);
      child.kill("SIGTERM");
    },
  };
}
