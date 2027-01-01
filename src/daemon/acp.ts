import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { isManagedAuthority } from "./managed-decision";
import { existsSync, readFileSync } from "node:fs";
import { killTree } from "./process-tree";
import { isProtectedIn } from "./protected-paths";
import { insideFolder, placeBudget, leadsTo, startsIn, within, type PlaceBudget } from "./real-place";
import { isThere, searchBudget, searchLeaves } from "./search-links";
import { readBudget, spellsParent } from "./search-parent";
import { TurnLog, type ApprovalSummary } from "./approval-summary";
import { workerEnv } from "./worker-env";
import { startProgram } from "../forge/program";

export { insideFolder } from "./real-place";

/**
 * CLI employees (plan 3.1): the user's own Claude Code, Codex or Gemini CLI as an agent
 * in the org chart, driven over the Agent Client Protocol (ACP, JSON-RPC 2.0 on stdio).
 *
 * The daemon is the ACP *client*: it starts the agent in the employee's working folder,
 * sends the task as one prompt, and turns the agent's `session/update` stream into
 * structured events (message, tool call, diff, plan). Every `session/request_permission`
 * goes through the employee's approval policy; "ask" waits for the user's decision in the
 * panel, for as long as this process lives. The client offers no file-system or terminal
 * capabilities: the agent works with its own tools inside its folder, under its own
 * sign-in — the daemon never sees the vendor's credentials. Of the daemon's environment it gets
 * what it needs to run and to sign in (worker-env.ts); with the key vault a placeholder for the key (key-vault.ts).
 */

export const WORKER_ENGINES = ["claude-code", "codex", "gemini"] as const;
export type WorkerEngine = (typeof WORKER_ENGINES)[number];
export const isWorkerEngine = (v: unknown): v is WorkerEngine => (WORKER_ENGINES as readonly unknown[]).includes(v);

export interface Adapter { command: string; args: string[] }

/** Default ACP launchers: Gemini speaks ACP itself; Claude Code and Codex through Zed's adapters. */
export const DEFAULT_ADAPTERS: Record<WorkerEngine, Adapter> = {
  "claude-code": { command: "claude-code-acp", args: [] },
  codex: { command: "codex-acp", args: [] },
  gemini: { command: "gemini", args: ["--acp"] },
};

/** `~/.braavo/adapters.json` may replace a launcher, e.g. {"codex": {"command": "/opt/bin/codex-acp", "args": []}}. */
export function loadAdapters(file: string): Record<WorkerEngine, Adapter> {
  const out = { ...DEFAULT_ADAPTERS };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, { command?: unknown; args?: unknown }>;
    for (const engine of WORKER_ENGINES) {
      const a = raw[engine] as { command?: unknown; args?: unknown } | undefined;
      if (a && typeof a.command === "string" && a.command.trim() && (a.args === undefined || (Array.isArray(a.args) && a.args.every(x => typeof x === "string")))) {
        out[engine] = { command: a.command.trim(), args: (a.args as string[] | undefined) ?? [] };
      }
    }
  } catch { /* defaults */ }
  return out;
}

// ── approval policy ──────────────────────────────────────────────────────────

export const APPROVAL_POLICIES = ["ask", "edits", "readonly"] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

const READ_KINDS = new Set(["read", "search"]);
const EDIT_KINDS = new Set(["edit", "move"]);

/**
 * What the policy says about one tool call, before anyone is asked:
 * - readonly: reads, searches and thinking run; everything else is refused.
 * - ask (default): reads run; edits, commands, deletes, fetches wait for the user.
 * - edits: reads and edits inside the working folder run; commands, deletes, fetches wait.
 * A path outside the working folder (symlinks followed), or no reported path at all, is never
 * auto-allowed. A path that leads nowhere known (a circle of links, more than one request may look at) is refused.
 * `typed`: the working folder as the person gave it, when `workdir` is the place it leads to.
 */
export function policyDecision(policy: ApprovalPolicy, kind: string | undefined, paths: string[], workdir: string, typed = workdir): "allow" | "reject" | "ask" {
  const k = kind ?? "other";
  if (k === "think") return "allow";
  // A read or edit with no reported path could touch anything: never auto-allowed.
  const budget = placeBudget(), root = startsIn(workdir, budget);
  const known = paths.map(p => leadsTo(workdir, p, budget));
  // A yes could not be held to a place that is not known: nobody is asked for one (`whatItIsFor`).
  if (known.includes(undefined)) return "reject";
  const places = known.flatMap(at => at!);
  const inside = paths.length > 0 && places.every(at => root !== undefined && within(root, at));
  if (READ_KINDS.has(k) && inside) return "allow";
  if (policy === "readonly") return "reject";
  // Git internals, CI files and package manifests are never auto-allowed, even by "edits".
  if (policy === "edits" && EDIT_KINDS.has(k) && inside && !paths.some(p => isProtectedIn(workdir, p) || isProtectedIn(typed, p)) && !places.some(at => isProtectedIn(root!, at))) return "allow";
  return "ask";
}

// ── events ───────────────────────────────────────────────────────────────────

export type WorkerEvent =
  | { kind: "message"; text: string }
  | { kind: "tool_call"; id: string; title: string; tool: string; status: string; paths: string[] }
  | { kind: "tool_update"; id: string; status: string; text?: string }
  | { kind: "diff"; id: string; path: string; oldText: string | null; newText: string }
  | { kind: "plan"; entries: Array<{ content: string; status: string }> }
  | { kind: "permission"; id: string; title: string; tool: string; decision: "allow" | "reject"; by: "policy" | "user" | "timeout" | "stop"; source: DecisionSource; approvalId?: string };

/**
 * ENT-11: who settled one managed permission. "policy" is the employee's own rule; "local" is this
 * computer (panel, `braavo company approve`); "phone:<session>" a paired phone session; "timeout" and
 * "stop" are refusals; "org:<person>" is the organization's signed yes on a managed computer, where it is the
 * only source of a person's allow (managed-decision.ts) and counts nowhere else. Nothing else is an authority: no MCP restriction, platform snapshot, agent
 * reply or relay text can be the source of an allow.
 */
export type DecisionSource = "policy" | "local" | `phone:${string}` | `org:${string}` | "timeout" | "stop" | "unverified";

/** A person's decision source the daemon accepts for an approval: this computer or one paired phone session. */
export function isApprovalAuthority(by: unknown): by is "local" | `phone:${string}` {
  return by === "local" || (typeof by === "string" && /^phone:[A-Za-z0-9_-]{1,8}$/.test(by));
}

/** What `WorkerTurn.ask` resolves to. A person's ("user") answer must name its verified source to allow anything. */
export interface AskAnswer { decision: "allow" | "reject"; by: "user" | "timeout" | "stop"; source?: string; approvalId?: string }

const MAX_EVENT_TEXT = 8_000;
const clip = (s: unknown, n = MAX_EVENT_TEXT) => (typeof s === "string" ? s.slice(0, n) : "");

const pathsOf = (u: any): string[] => (Array.isArray(u.locations) ? u.locations.map((l: any) => clip(l?.path, 500)).filter(Boolean) : []);

/** One `session/update` → zero or more events (message chunks are merged by the caller). */
export function toEvents(update: any): WorkerEvent[] {
  if (!update || typeof update !== "object") return [];
  const out: WorkerEvent[] = [];
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      if (update.content?.type === "text") out.push({ kind: "message", text: clip(update.content.text) });
      break;
    case "tool_call":
      out.push({ kind: "tool_call", id: clip(update.toolCallId, 200), title: clip(update.title, 300), tool: clip(update.kind, 40) || "other", status: clip(update.status, 40) || "pending", paths: pathsOf(update) });
      break;
    case "tool_call_update": {
      const id = clip(update.toolCallId, 200);
      const texts: string[] = [];
      for (const c of Array.isArray(update.content) ? update.content : []) {
        if (c?.type === "diff") out.push({ kind: "diff", id, path: clip(c.path, 500), oldText: typeof c.oldText === "string" ? clip(c.oldText) : null, newText: clip(c.newText) });
        else if (c?.type === "content" && c.content?.type === "text") texts.push(clip(c.content.text, 2_000));
      }
      if (update.status || texts.length) out.push({ kind: "tool_update", id, status: clip(update.status, 40) || "in_progress", ...(texts.length ? { text: texts.join("\n").slice(0, 2_000) } : {}) });
      break;
    }
    case "plan":
      out.push({ kind: "plan", entries: (Array.isArray(update.entries) ? update.entries : []).slice(0, 50).map((e: any) => ({ content: clip(e?.content, 300), status: clip(e?.status, 40) || "pending" })) });
      break;
  }
  return out;
}

// ── client ───────────────────────────────────────────────────────────────────

/** `summary` (BRA-236) is display data the agent reported (counts, paths): it is NOT part of `approvalActionHash`. */
export interface PermissionRequest { id: string; title: string; tool: string; paths: string[]; summary?: ApprovalSummary }

/** Only for explicit inspection while the local decision is pending. Keep
 * argument boundaries and empty arguments. Never infer the action from a title. */
export type PendingCommand = string | readonly string[];
function requestedCommand(input: unknown): PendingCommand | undefined {
  if (typeof input === "string") return input || undefined;
  if (Array.isArray(input) && input.length && input.every(part => typeof part === "string")) return input;
  return undefined;
}

/** An administrator has to be able to read it; a longer request is refused rather than cut. */
const MAX_MANAGED_REQUEST = 200_000;
/** All earlier updates of one turn together; past it nothing more is asked, because something could be missing. */
const MAX_SAID = 20_000_000;
/**
 * What a read or a thought may carry on a managed computer without a question. Everything else in it is asked:
 * an unknown field, a nested value, a place outside the folder.
 */
const PLAIN_CALL = new Set(["sessionUpdate", "toolCallId", "title", "kind", "status", "rawInput", "content", "locations"]);
const PLAIN_INPUT = new Set(["prompt", "description", "thought", "subagent_type", "pattern", "query", "glob", "limit", "offset", "head_limit", "output_mode"]);
const PATH_INPUT = new Set(["path", "file_path", "abs_path", "absolute_path"]);
/** A search field that can name a place by itself. */
const PLACE_INPUT = new Set(["pattern", "query", "glob"]);
const OUTSIDE_PATTERN = /(^|[{,(|\s"'`])([/\\~$%]|[A-Za-z]:[/\\]|file:|[A-Za-z][A-Za-z0-9+.-]+:\/)|(^|[{,(|/\\\s"'`])\.\.([/\\,})|\s"'`]|$)/;
/** With a slash there are many ways to spell `..` (`[.][.]/x`, `.{.,x}/x`, `.\./x`), so only plain names, `*` and `{ts,tsx}` pass. */
const PLAIN_GLOB = /^(?:[\w.*/-]|\{\w[\w-]*(?:,\w[\w-]*)*\})+$/;
const DOT_SEGMENT = /(^|\/)\.[.*{]/;
/** `..` or a drive spelled without a slash: `[.][.]`, `.{.,x}`, `\.\.`, `.?`, `C:*`. No part of it is read twice: the text is the agent's. */
const SPELLED_PARENT = /^(?:\.|\\\.|\[[^\].]*\.[^\]]*\]|\{[^}.]*\.[^}]*\})(?:[.?]|\\\.|\[[^\].]*\.[^\]]*\]|\{[^}.]*\.[^}]*\})$|^[A-Za-z]:(?!\s)/; // `??`, `?.` and `x: number` are ordinary searches
/**
 * Could this search text name a place outside the folder? The same field holds names of files for one tool and a regular
 * expression for the next, and which tool it is only the agent says: so it is judged by where it leads if it is taken for names.
 */
export const namesOutside = (v: string, budget = readBudget()) => SPELLED_PARENT.test(v) || spellsParent(v, budget) || /[\u0000-\u001f\u007f]/.test(v) || OUTSIDE_PATTERN.test(v) || (/[/\\]/.test(v) && (!PLAIN_GLOB.test(v) || DOT_SEGMENT.test(v)));
/** Words of an option that sounds like more than this one time. */
const LASTING = /always|session|again|\ball\b|every|remember|forever|permanent/i;
const onlyKeys = (v: any, keys: string[]) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(k => keys.includes(k));
/** A name an agent may expand, trim or unquote itself (`~`, `$HOME`, `file:`, `" /x"`, `l*k/x`) says nothing about where it points. */
const plainPlace = (workdir: string, p: unknown, budget: PlaceBudget) => typeof p === "string" && p === p.trim() && !/^([~$%]|[A-Za-z][A-Za-z0-9+.-]+:)|["'`\u0000-\u001f\u007f]/.test(p) && insideFolder(workdir, p, budget) &&
  (!/[*?{[]/.test(p) || isThere(workdir, p)); // `app/[id]/page.tsx` is an ordinary name
function moreThanItsLabel(call: any, req: PermissionRequest, workdir: string, budget: ReturnType<typeof readBudget> & PlaceBudget): boolean {
  if (!onlyKeys(call, [...PLAIN_CALL])) return true;
  const { kind, rawInput: input, content, locations, title, status, sessionUpdate } = call;
  if ([title, status, sessionUpdate].some(v => v !== undefined && v !== null && typeof v !== "string")) return true;
  if (kind !== undefined && kind !== null && kind !== req.tool) return true;
  if (content !== undefined && content !== null && (!Array.isArray(content) || content.some((c: any) =>
    !onlyKeys(c, ["type", "content"]) || c.type !== "content" || !onlyKeys(c.content, ["type", "text"]) || c.content.type !== "text" || typeof c.content.text !== "string"))) return true;
  if (locations !== undefined && locations !== null && (!Array.isArray(locations) || (req.tool === "think" && locations.length > 0) ||
      locations.some((l: any) => !onlyKeys(l, ["path", "line"]) || !plainPlace(workdir, l.path, budget) || (l.line !== undefined && l.line !== null && typeof l.line !== "number")))) return true;
  if (input === undefined || input === null) return false;
  if (typeof input !== "object" || Array.isArray(input)) return true;
  return Object.entries(input).some(([key, value]) => {
    if (PATH_INPUT.has(key)) return req.tool === "think" || !plainPlace(workdir, value, budget);
    if (!PLAIN_INPUT.has(key) || (value !== null && !["string", "number", "boolean"].includes(typeof value))) return true;
    return PLACE_INPUT.has(key) && typeof value === "string" && namesOutside(value, budget);
  });
}

/** Where the searches of a call may start: every place it named, and the working folder when one part named none. */
function searchLeavesFolder(calls: any[], workdir: string, placeWork: PlaceBudget): boolean {
  const inputs = calls.map(call => call?.rawInput).filter(input => input && typeof input === "object") as Array<Record<string, unknown>>;
  const places = (input: Record<string, unknown>, keys: Set<string>) => Object.entries(input).filter(([key, value]) => keys.has(key) && typeof value === "string").map(([, value]) => value as string);
  const patterns = new Set(inputs.flatMap(input => places(input, PLACE_INPUT)).filter(v => PLAIN_GLOB.test(v)));
  const bases = new Set([...inputs.flatMap(input => places(input, PATH_INPUT)), ...calls.flatMap(call => (Array.isArray(call?.locations) ? call.locations.map((l: any) => l.path as string) : []))]);
  if (inputs.some(input => places(input, PLACE_INPUT).length > 0 && places(input, PATH_INPUT).length === 0)) bases.add(".");
  const budget = searchBudget(undefined, undefined, placeWork);
  return [...patterns].some(pattern => searchLeaves(workdir, [...bases], pattern, budget));
}

/** An answer the agent offers: three texts (or none), and nothing else in their place. */
const plainOption = (o: any, notes: string[] = []) => onlyKeys(o, ["optionId", "name", "kind", ...notes]) && ["optionId", "name", "kind"].every(key => o[key] === undefined || o[key] === null || typeof o[key] === "string");
/** What stands beside a call in a message: its fields the protocol does not name, and `_meta`, wherever they are. */
interface Beside { params?: object; message?: object; options?: unknown[] }
function besideCall(msg: any, known: string[], request: boolean): Beside | undefined {
  const rest = (v: any, keys: string[]) => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([key, value]) => !keys.includes(key) || (key === "sessionId" && typeof value !== "string"))) : {});
  const params = rest(msg?.params, known), message = rest(msg, ["jsonrpc", "method", "params", ...(request ? ["id"] : [])]);
  const options = known.includes("options") && Array.isArray(msg?.params?.options) ? msg.params.options.filter((o: unknown) => !plainOption(o)) : [];
  const out: Beside = { ...(Object.keys(params).length ? { params } : {}), ...(Object.keys(message).length ? { message } : {}), ...(options.length ? { options } : {}) };
  return Object.keys(out).length ? out : undefined;
}
/** More than an adapter's own notes. */
const besideSaysMore = (b: Beside | undefined) => !!b && ([b.params, b.message].some(v => v && !onlyKeys(v, ["_meta"])) || !!b.options?.some(o => !plainOption(o, ["_meta"])));

/** Nothing new for an open question: which call it is, and `_meta`, the protocol's place for an adapter's own notes. */
const NO_NEWS = new Set(["sessionUpdate", "toolCallId", "_meta"]);
const isEmpty = (v: unknown) => v === null || v === undefined || (typeof v === "object" && Object.keys(v).length === 0);
/** Does an update say something about the call that the open question does not hold? Its progress does not; an empty field only when it takes something back. */
function saysMore(update: any, shown: any[]): boolean {
  return Object.entries(update).some(([key, value]) => {
    if (NO_NEWS.has(key)) return false;
    if (key === "status") return !isEmpty(value) && value !== "pending" && value !== "in_progress";
    if (isEmpty(value)) return shown.some(call => !isEmpty(call?.[key]));
    // A yes is for the newest version: an earlier one again is another call. A title only names it, and the same places without their lines are the same places.
    const versions = shown.filter(call => !isEmpty(call?.[key])), newest = versions.at(-1);
    return !versions.some(call => isDeepStrictEqual(call[key], value) &&
      (call === newest || key === "title" || (key === "locations" && isDeepStrictEqual(placesOf(call), placesOf(newest)))));
  });
}

/** Where a call leads and what it changes, without what may be added while it waits (a line number, other content). */
const placesOf = (call: any) => (Array.isArray(call?.locations) ? call.locations.map((l: any) => l?.path) : []);
const diffsOf = (call: any) => (Array.isArray(call?.content) ? call.content.filter((c: any) => c?.type === "diff").map((c: any) => [c.path, c.oldText ?? null, c.newText]) : []);
/**
 * Outside a managed computer: is the call over, or another one than the person was asked about? Only what the question
 * itself said and the agent now says differently counts; what an honest program adds or repeats while it waits does not.
 */
function endedOrChanged(update: any, asked: any): boolean {
  if (update.status === "completed" || update.status === "failed") return true;
  return ([[update.kind, asked?.kind], [update.title, asked?.title], [update.rawInput, asked?.rawInput], [placesOf(update), placesOf(asked)], [diffsOf(update), diffsOf(asked)]])
    .some(([now, was]) => now !== "" && was !== "" && !isEmpty(now) && !isEmpty(was) && !isDeepStrictEqual(now, was));
}

export type Hide = <T>(value: T) => T;
/** Takes the secrets of a run out of whatever is shown or stored (key-vault.ts). */
export interface Hiding {
  /** The value with each secret replaced, at any depth. Before a text is cut: half a secret is not recognised any more. */
  hide: Hide;
  holds(value: unknown): boolean;
  /** For one text that arrives in pieces. */
  pieces(): { next(piece: string): string; end(): string };
}
const NOTHING_TO_HIDE: Hiding = { hide: value => value, holds: () => false, pieces: () => ({ next: piece => piece, end: () => "" }) };

export interface WorkerTurn {
  /** Which program this is: it decides what the program gets of the daemon's environment (worker-env.ts). */
  engine: WorkerEngine;
  /** The program's environment when the key vault made it (key-vault.ts); else its part of the daemon's own. */
  env?: Record<string, string>;
  /** With the key vault on: applied to all that the program says, before anything of it is cut, shown or answered. */
  hiding?: Hiding;
  command: string;
  args: string[];
  cwd: string;
  prompt: string;
  onEvent(e: WorkerEvent): void;
  /** The policy already said "ask": resolves with the person's decision, whenever it comes. The time limit of the turn stands still meanwhile. `folder`: where the agent really works. */
  ask(req: PermissionRequest, localCommand?: PendingCommand, wholeRequest?: string, folder?: string): Promise<AskAnswer>;
  onPromptClosed?(): void;
  /** The agent ended or changed a call whose question is open: nobody may answer it any more. */
  onQuestionVoid?(callId: string): void;
  policy: ApprovalPolicy;
  /** ENT-11: a managed computer: a person's allow counts only as the organization's signed one. */
  managed?: boolean;
  /** The agent's own working time; the time a person takes to answer is not counted. Default 30 minutes. */
  timeoutMs?: number;
  /** Hard Stop (BRA-231): aborting ends the turn as "stopped" and the whole process tree is killed (see `stopGraceMs`). */
  signal?: AbortSignal;
  /** Escalation after a Stop, in ms from the abort: SIGTERM to the process group at `term`, SIGKILL at `kill`. Default 500 / 2500. */
  stopGraceMs?: { term: number; kill: number };
  spawnImpl?: (command: string, args: string[], cwd: string) => ChildProcessWithoutNullStreams;
}

export interface WorkerResult { stopReason: string; text: string; error?: string }

const ACP_PROTOCOL_VERSION = 1;
/** A looping agent cannot flood the approval queue: later permission requests in the turn are refused. */
export const MAX_PERMISSIONS_PER_TURN = 30;

export class AcpError extends Error {}

/**
 * The time limit of a turn counts the agent's work, not the person's reading: while a question is open the agent
 * waits, so the turn must not end under a question that still stands.
 */
function workingTime(limitMs: number) {
  let left = limitMs, since = 0, questions = 0, ended = false;
  let over: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const run = () => { if (over && !ended && questions === 0) { since = performance.now(); timer = setTimeout(over, left); } };
  const pause = () => { if (timer) { clearTimeout(timer); timer = undefined; left = Math.max(0, left - (performance.now() - since)); } };
  return {
    start(onOver: () => void) { over = onOver; run(); },
    end() { ended = true; pause(); },
    async standStill<T>(question: () => Promise<T>): Promise<T> {
      questions += 1; pause();
      try { return await question(); } finally { questions -= 1; run(); }
    },
  };
}

/** One prompt to a fresh agent process; resolves after the agent's prompt response (or a failure). */
export async function runWorkerTurn(t: WorkerTurn): Promise<WorkerResult> {
  if (!existsSync(t.cwd)) throw new AcpError(`working folder not found: ${t.cwd}`);
  // Found once: the agent is started there, and every name it gives is judged from there, also when a link on the way is turned meanwhile.
  const cwd = startsIn(t.cwd);
  if (cwd === undefined) throw new AcpError(`working folder not found: ${t.cwd}`);
  if (t.signal?.aborted) return { stopReason: "stopped", text: "" }; // Stopped before it began: no process is started
  // Own process group (POSIX), so stopping the agent also stops the processes it started.
  const group = process.platform !== "win32";
  const child = (t.spawnImpl ?? ((cmd, args, cwd) => startProgram(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: t.env ?? workerEnv(t.engine), detached: group }) as ChildProcessWithoutNullStreams))(t.command, t.args, cwd);
  const signalAll = (signal: NodeJS.Signals) => {
    // Without groups what the agent started is found only while the agent itself still runs, and any signal ends it at once: so already the first one ends all.
    if (!group && child.pid) { if ((child.exitCode ?? child.signalCode ?? null) === null) killTree(child); return; }
    try { if (group && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
  };
  const kill = () => signalAll("SIGTERM");
  let stopped = false;
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let text = "";
  let sessionId = "";
  let promptOpen = false;
  const closePrompt = () => {
    if (!promptOpen) return;
    promptOpen = false;
    t.onPromptClosed?.();
  };
  let timedOut = false;
  const calls = new Set<string>();
  const requests = new Set<string | number>();
  const ambiguous = new Set<string | number>();
  const cancelled = { outcome: { outcome: "cancelled" } };
  let asked = 0;
  const clock = workingTime(t.timeoutMs ?? 30 * 60_000);
  const { hide, holds, pieces } = t.hiding ?? NOTHING_TO_HIDE;
  const spoken = pieces(), complained = pieces();
  /** One text of the program. Anything else in its place says nothing, however it is built. */
  const heard = (value: unknown, most: number) => (typeof value === "string" ? clip(hide(value), most) : "");
  let stderr = "";
  /** The whole answer, with an end that still waited for another piece. */
  const spokenText = () => {
    const rest = spoken.end();
    if (rest) { text += rest; t.onEvent({ kind: "message", text: rest }); }
    return text.trim();
  };
  const turnLog = new TurnLog(); // BRA-236: counts and paths of what the agent reported this turn, for the approval card
  const send = (m: object) => { try { child.stdin.write(`${JSON.stringify(m)}\n`); } catch { /* process gone */ } };
  const request = (method: string, params: unknown) => new Promise<any>((res, rej) => {
    const id = nextId++;
    pending.set(id, { resolve: res, reject: rej });
    send({ jsonrpc: "2.0", id, method, params });
  });

  // ENT-11, managed computers only: a permission request may leave out what an earlier update of the same call said.
  const said = new Map<string, unknown[]>();
  let saidLength = 0, saidTooMuch = false;
  /** The questions that are open now: what the administrator sees, and the request that waits. */
  const open = new Map<string, { request: string | number; shown: any[] }>();
  const voidQuestion = (callId: string, question: { request: string | number }) => {
    if (ambiguous.has(question.request)) return;
    ambiguous.add(question.request);
    try { t.onQuestionVoid?.(callId); } catch { /* the yes is refused below all the same */ }
  };
  /** Something the agent said is lost: no later question is asked, and no open one may be answered with yes. */
  const lostTrack = () => {
    if (!t.managed) return;
    saidTooMuch = true;
    said.clear();
    for (const [callId, question] of open) voidQuestion(callId, question);
  };
  const remember = (update: any, beside?: Beside) => {
    if (!t.managed || !["string", "number"].includes(typeof update?.toolCallId)) return;
    const id = String(update.toolCallId);
    try {
      const question = open.get(id);
      if (question) {
        // The agent changed or already ran what is being asked: a yes to the old text must not reach it.
        if (saysMore(update, question.shown) || besideSaysMore(beside)) voidQuestion(id, question);
        return;
      }
      if (calls.has(id)) return; // Already asked once: a second question for it is refused anyway.
      saidLength += id.length;
      // It ran without a question. Nothing it says afterwards about this call can be a question any more.
      if (update.status === "completed" || update.status === "failed") {
        if (saidLength > MAX_SAID) lostTrack(); else { calls.add(id); said.delete(id); }
        return;
      }
      const parts = beside ? [update, { beside }] : [update];
      for (const part of parts) saidLength += JSON.stringify(part).length;
      if (saidLength > MAX_SAID) { lostTrack(); return; }
      const list = said.get(id);
      if (list) list.push(...parts); else said.set(id, parts);
    } catch { lostTrack(); } // It could not be read, so something could be missing.
  };

  /** The same outside a managed computer, where only the open question matters and only this session speaks for it. */
  const followQuestion = (call: any) => {
    const question = typeof call?.toolCallId === "string" ? open.get(call.toolCallId) : undefined;
    if (!question) return;
    let over = true; // what cannot be compared is not what was asked
    try { over = endedOrChanged(call, question.shown[0]); } catch { /* too deep to read */ }
    if (over) voidQuestion(call.toolCallId, question);
  };

  const decide = async (id: string | number, params: any, beside: Beside | undefined) => {
    if (!(Number.isSafeInteger(id) || (typeof id === "string" && id.trim() && id.length <= 200))) return cancelled;
    if (requests.has(id)) {
      // Neither of the two gets a yes any more, so nobody is left reading the first one either.
      for (const [callId, question] of open) if (question.request === id) voidQuestion(callId, question);
      ambiguous.add(id);
      return cancelled;
    }
    if (!promptOpen || ++asked > MAX_PERMISSIONS_PER_TURN) return cancelled;
    requests.add(id);
    if (params?.sessionId !== sessionId) return cancelled;
    const tc = params?.toolCall ?? {};
    if (typeof tc.toolCallId !== "string" || !tc.toolCallId.trim() || tc.toolCallId.length > 200 ||
        calls.has(tc.toolCallId)) return cancelled;
    calls.add(tc.toolCallId);
    // Never evaluate a partial list of targets or an ambiguous option as a one-time grant.
    if (tc.locations !== undefined && (!Array.isArray(tc.locations) || tc.locations.length > 20 ||
        tc.locations.some((l: any) => typeof l?.path !== "string" || !l.path.trim() || l.path.length > 500))) return cancelled;
    if (!Array.isArray(params.options) || params.options.some((o: any) =>
        typeof o?.optionId !== "string" || !o.optionId.trim()) ||
        new Set(params.options.map((o: any) => o.optionId)).size !== params.options.length) return cancelled;
    const seen = hide(tc); // for everything a person reads; what it leads to is judged by the call itself
    const req: PermissionRequest = { id: clip(seen.toolCallId, 200), title: clip(seen.title, 300) || clip(seen.kind, 40) || "tool", tool: clip(seen.kind, 40) || "other", paths: pathsOf(seen) };
    try { req.summary = turnLog.summaryFor(seen); } catch { /* a summary is only information: the question is asked without it */ }
    const options: Array<{ optionId: string; kind: string }> = Array.isArray(params?.options) ? params.options : [];
    const pick = (kinds: string[]) => kinds.map(k => options.find(o => o.kind === k)).find(Boolean);
    if (!promptOpen) return cancelled; // Stop: nothing new is asked or allowed
    let verdict = policyDecision(t.policy, req.tool, pathsOf(tc), cwd, t.cwd);
    // ENT-11: the kind is the agent's own label. On a managed computer a request that carries more than its label says
    // does not run on the label, and an administrator reads and signs the request exactly as it was sent, never a cut one.
    // With it: what the agent said about this call before, and the option that a yes picks.
    const before = said.get(tc.toolCallId) ?? [];
    // Fields beside the call, notes (`_meta`) too, wherever they stand: they are shown as well, and let nothing run on its label.
    const wholeRequest = t.managed ? JSON.stringify({ toolCall: tc, saidBefore: before, option: pick(["allow_once"]) ?? null, ...(beside ? { beside } : {}) }) : undefined;
    if (wholeRequest && (saidTooMuch || wholeRequest.length > MAX_MANAGED_REQUEST)) {
      t.onEvent({ kind: "permission", id: req.id, title: req.title, tool: req.tool, decision: "reject", by: "policy", source: "policy" });
      return cancelled;
    }
    const budget = { ...readBudget(), ...placeBudget() };
    const once = pick(["allow_once"]) as { optionId: string; name?: unknown } | undefined;
    // An option that calls itself lasting is no one-time grant, whatever its kind says: a person reads it.
    if (t.managed && verdict === "allow" && (beside !== undefined || LASTING.test(`${once?.optionId} ${String(once?.name)}`) || [...before, tc].some(call => moreThanItsLabel(call, req, cwd, budget)) || searchLeavesFolder([...before, tc], cwd, budget))) verdict = t.policy === "readonly" ? "reject" : "ask";
    if (t.managed && verdict === "ask" && !once) verdict = "reject"; // A yes could pick nothing: nobody is asked for one.
    // A question that holds a secret is neither shown nor answered with yes: the program has no use for the value.
    if (verdict === "ask" && holds([params, before, beside])) verdict = "reject";
    if (t.managed || verdict === "ask") open.set(tc.toolCallId, { request: id, shown: t.managed ? [...before, tc] : [tc] });
    const answer: AskAnswer | { decision: "allow" | "reject"; by: "policy"; source?: undefined; approvalId?: undefined } =
      verdict === "ask" ? await clock.standStill(() => t.ask(req, tc.kind === "execute" ? requestedCommand(tc.rawInput?.command) : undefined, wholeRequest, cwd)) : { decision: verdict, by: "policy" as const };
    let { decision, by } = answer;
    // ENT-11: the event names who decided. A person's answer counts only with a verified source.
    let source: DecisionSource = by === "policy" || by === "timeout" || by === "stop" ? by
      : (decision === "allow" && t.managed ? isManagedAuthority : isApprovalAuthority)(answer.source) ? answer.source as DecisionSource : "unverified";
    const approvalId = typeof answer.approvalId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(answer.approvalId) ? answer.approvalId : undefined;
    // A timeout or Stop is always a refusal under its own name, whatever the answer claimed.
    if (by === "timeout" || by === "stop") { decision = "reject"; source = by; }
    const event = { kind: "permission" as const, id: req.id, title: req.title, tool: req.tool, ...(approvalId ? { approvalId } : {}) };
    // A Stop (or a task cancel) that landed while the question was open: a late Allow must not reach the agent (review O1).
    // ENT-11: the refusal is still recorded with who closed it.
    if (!promptOpen || ambiguous.has(id)) {
      const closedBy = by === "timeout" || by === "stop" ? by : stopped ? "stop" : "policy";
      t.onEvent({ ...event, decision: "reject", by: closedBy, source: closedBy });
      return cancelled;
    }
    // Only one-time grants: an "always" option would let the agent skip us for every later call of that tool.
    const allowOnce = pick(["allow_once"]);
    if (decision === "allow" && (!allowOnce || (verdict === "ask" && (by !== "user" || source === "unverified")))) { decision = "reject"; by = "policy"; if (source !== "unverified") source = "policy"; }
    t.onEvent({ ...event, decision, by, source });
    const option = decision === "allow" ? allowOnce : pick(["reject_once", "reject_always"]);
    return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
  };

  const onMessage = async (msg: any) => {
    if (!msg || msg.jsonrpc !== "2.0") return;
    if (msg.id !== undefined && msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      closePrompt(); // Close synchronously, including later lines in the same chunk.
      pending.delete(msg.id);
      if (msg.error) p.reject(new AcpError(heard(msg.error.message, 300) || "agent error"));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      remember(msg.params?.update, t.managed ? besideCall(msg, ["sessionId", "update"], false) : undefined); // Also what comes before the prompt or under another session.
      if (!promptOpen || msg.params?.sessionId !== sessionId) return;
      if (!t.managed) followQuestion(msg.params?.update);
      let update = msg.params?.update;
      try {
        // A message comes in pieces, and a piece may end in the middle of a secret.
        if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") update = { ...update, content: { ...update.content, text: spoken.next(update.content.text) } };
        update = hide(update);
      } catch { return; } // too deep to read
      turnLog.observe(update); // never throws; reads the WHOLE update (an event keeps only 8000 characters)
      for (const e of toEvents(update)) {
        if (e.kind === "message") text += e.text;
        t.onEvent(e);
      }
      return;
    }
    if (msg.id !== undefined) {
      if (msg.method === "session/request_permission") {
        try {
          const beside = t.managed ? besideCall(msg, ["sessionId", "toolCall", "options"], true) : undefined;
          const deciding = decide(msg.id, msg.params, beside);
          // A request that opened no question of its own still said something about its call, also to a question that waits.
          if (t.managed && open.get(msg.params?.toolCall?.toolCallId)?.request !== msg.id) remember(msg.params?.toolCall, beside);
          if (!t.managed && msg.params?.sessionId === sessionId && open.get(msg.params?.toolCall?.toolCallId)?.request !== msg.id) followQuestion(msg.params?.toolCall);
          const result = await deciding;
          send({ jsonrpc: "2.0", id: msg.id, result: promptOpen && !ambiguous.has(msg.id) ? result : cancelled });
        }
        catch { send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }); }
        for (const [callId, question] of open) if (question.request === msg.id) open.delete(callId);
      } else {
        // fs/* and terminal/* were not offered in initialize.
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `${String(msg.method).slice(0, 60)} is not offered by this client` } });
      }
    }
  };

  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let cut: number;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (!line) continue;
      try { void onMessage(JSON.parse(line)); } catch { /* not JSON: ignore (agents may log) */ }
    }
    if (buffer.length > 4 * 1024 * 1024) { buffer = ""; lostTrack(); } // matters only on a managed computer
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => { stderr = (stderr + complained.next(c)).slice(-2_000); });
  child.stdin.on("error", closePrompt);
  child.stdout.on("end", closePrompt);
  child.on("exit", closePrompt);
  const exited = new Promise<number | null>(res => child.on("close", code => res(code)));
  child.on("error", err => { closePrompt(); for (const p of pending.values()) p.reject(new AcpError(`could not start ${t.command}: ${err.message}`)); pending.clear(); });
  void exited.then(code => { stderr += complained.end(); for (const p of pending.values()) p.reject(new AcpError(`${t.command} exited (${code ?? "signal"})${stderr ? `: ${stderr.trim().split("\n").pop()?.slice(0, 200)}` : ""}`)); pending.clear(); });

  // The time limit: ask politely, then SIGTERM, then SIGKILL of the whole group (an agent that ignores SIGTERM cannot hang the turn).
  const stop = () => {
    closePrompt();
    timedOut = true;
    if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    setTimeout(kill, 2_000).unref();
    setTimeout(() => signalAll("SIGKILL"), 4_000).unref();
  };
  // The user's Stop: cancel, then SIGTERM, then SIGKILL of the group, and the turn ends as "stopped" even if the process lingers.
  const grace = t.stopGraceMs ?? { term: 500, kill: 2_500 };
  const hardStop = () => {
    promptOpen = false; // The synchronous Stop caller cancels and counts its own approvals.
    stopped = true;
    if (sessionId) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    setTimeout(kill, grace.term).unref();
    setTimeout(() => signalAll("SIGKILL"), grace.kill).unref();
    setTimeout(() => { for (const p of pending.values()) p.reject(new AcpError("stopped")); pending.clear(); }, grace.kill + 1_000).unref();
  };
  clock.start(stop);
  t.signal?.addEventListener("abort", hardStop, { once: true });
  try {
    await request("initialize", { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    if (stopped) return { stopReason: "stopped", text: spokenText() };
    // Authentication belongs to the external program. Never negotiate a plan or retry with cached credentials.
    const session = await request("session/new", { cwd, mcpServers: [] });
    // A Stop that arrived while `initialize` / `session/new` was in flight must not continue into the prompt.
    if (stopped) return { stopReason: "stopped", text: spokenText() };
    sessionId = typeof session?.sessionId === "string" && session.sessionId.trim() ? session.sessionId : "";
    if (!sessionId) throw new AcpError("the agent did not open a session");
    if (timedOut) throw new AcpError("agent timed out");
    promptOpen = true;
    const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: t.prompt }] });
    if (timedOut) throw new AcpError("agent timed out");
    return { stopReason: stopped ? "stopped" : heard(result?.stopReason, 40) || "end_turn", text: spokenText() };
  } catch (error) {
    if (stopped) return { stopReason: "stopped", text: spokenText() };
    return { stopReason: "error", text: spokenText(), error: hide(error instanceof Error ? error.message : String(error)).slice(0, 400) };
  } finally {
    closePrompt();
    clock.end();
    t.signal?.removeEventListener("abort", hardStop);
    // An agent that obeys a Stop has answered and leaves once its input ends. Without groups what it started is found only before that.
    if (!group && (stopped || timedOut)) kill();
    try { child.stdin.end(); } catch { /* gone */ }
    setTimeout(() => { if (child.exitCode === null) kill(); }, 1_000).unref();
  }
}
