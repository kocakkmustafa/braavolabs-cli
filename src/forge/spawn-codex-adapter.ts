/**
 * Codex app-server adapter (MOB-07 b / BRA-231): official thread and Turn ids for a spawned run.
 *
 * `codex app-server` speaks JSON-RPC (one JSON object per line) on stdout. Its server notifications
 * `thread/started` {thread:{id}} and `turn/started` {threadId, turn:{id}} (checked against the schema of
 * codex-cli 0.169.0, `codex app-server generate-json-schema`) and the responses to `thread/start` / `turn/start`
 * carry the OFFICIAL ids. This adapter reads those lines and reports each id once, verbatim, to the run record
 * (`RunTurns.report`), which accepts it only for program `codex` with the documented source.
 *
 * It is attached only when the child was started as `codex app-server` (plain `codex exec` prints model text on
 * stdout, which must never count), keeps to the FIRST thread it sees (another thread's turns are ignored) and reports
 * each turn id once.
 *
 * It never invents an id: a line that is not JSON, has another shape, or carries an id outside the accepted
 * character set is ignored (the output still reaches the terminal untouched; the adapter only reads a copy). Only
 * the ids are kept, no text of the conversation. The program's own claim is not proof (see spawn-turns.ts, trust model).
 */
import { isCodexAppServer } from "../core/subscription-policy";
import type { DeliverResult, IdSource } from "./spawn-turns";

export interface CodexIdReport { kind: "session" | "turn"; id: string; source: IdSource; /** For a turn: the thread it belongs to, when the message names it. */ threadId?: string }

const MAX_LINE = 1024 * 1024; // a longer line is dropped whole, never buffered without bound
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const idOf = (v: unknown): string | null => { const o = obj(v); return o && typeof o.id === "string" && ID.test(o.id) ? o.id : null; };

/** The official ids one JSON-RPC line carries (none for any other line). */
export function codexIdsFromLine(line: string): CodexIdReport[] {
  const t = line.trim();
  if (!t.startsWith("{")) return [];
  let msg: Record<string, unknown> | null;
  try { msg = obj(JSON.parse(t)); } catch { return []; }
  if (!msg) return [];
  const out: CodexIdReport[] = [];
  const thread = (id: string | null) => { if (id) out.push({ kind: "session", id, source: "codex-app-server-thread-id" }); };
  const turn = (id: string | null, threadId?: string) => { if (id) out.push({ kind: "turn", id, source: "codex-app-server-turn-id", ...(threadId ? { threadId } : {}) }); };
  if (typeof msg.method === "string") {
    const p = obj(msg.params);
    if (msg.method === "thread/started" && p) thread(idOf(p.thread));
    else if (msg.method === "turn/started" && p) { const th = typeof p.threadId === "string" && ID.test(p.threadId) ? p.threadId : undefined; if (th) thread(th); turn(idOf(p.turn), th); }
  } else if ("result" in msg) {
    const r = obj(msg.result); // responses to thread/start and turn/start; other results have neither field
    if (r) { const th = idOf(r.thread); thread(th); turn(idOf(r.turn), th ?? undefined); }
  }
  return out;
}

/** Line-buffered reader of the app-server's stdout. `report` receives each id; an error in it never reaches the stream. */
export class CodexAppServerAdapter {
  private buf = "";
  private dropping = false;
  private thread: string | undefined;
  private readonly seenTurns = new Set<string>();
  constructor(private readonly report: (r: CodexIdReport) => void) {}

  feed(text: string): void {
    this.buf += text;
    for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
      if (this.dropping) { this.dropping = false; continue; } // tail of an oversized line
      this.line(line);
    }
    if (this.buf.length > MAX_LINE) { this.buf = ""; this.dropping = true; }
  }
  private line(line: string) {
    for (const r of codexIdsFromLine(line)) {
      // a turn id is adopted only when its thread is KNOWN to be the run's own: a response that names no thread cannot show that
      if (r.kind === "turn" && (r.threadId === undefined || this.thread === undefined || r.threadId !== this.thread)) continue;
      if (r.kind === "session") { if (this.thread !== undefined) continue; this.thread = r.id; } // the run belongs to ONE thread
      else if (this.seenTurns.has(r.id) || this.seenTurns.size >= 10_000) continue; // each turn id once, also when a response arrives late
      else this.seenTurns.add(r.id);
      try { this.report(r); } catch { /* the program's output is never affected */ }
    }
  }
}

// ── braavo as the app-server's JSON-RPC client (MOB-07, BRAAVO_RELAY_RECEIPTS=1 only) ──

/**
 * True when braavo is to drive this start itself: `codex ... app-server` on stdio. A subcommand (`app-server
 * generate-json-schema`, `proxy`, ...) or another transport (`--listen ws://`) is left alone.
 */
export function drivesCodexAppServer(args: readonly string[]): boolean {
  if (!isCodexAppServer(args)) return false;
  const rest = args.slice(args.indexOf("app-server") + 1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--listen") { if (rest[++i] !== "stdio://") return false; }
    else if (a.startsWith("--listen=")) { if (a !== "--listen=stdio://") return false; }
    else if (a === "-c" || a === "--config" || a === "--enable" || a === "--disable") i++;
    else if (!a.startsWith("-")) return false;
  }
  return true;
}

/**
 * The strictest settings of the schema (codex-cli 0.169.0) that still let a turn run: a read-only sandbox; `untrusted`,
 * so everything but codex's own known-safe read commands has to ask (`never` would run any command inside the sandbox
 * without asking); and `user` as reviewer, so no automatic reviewer can approve instead. Every such question reaches
 * braavo, which has no approval gate and always refuses.
 */
export const CODEX_THREAD_SETTINGS = { approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "read-only" } as const;

/** The settings the server did NOT confirm in its answer to `thread/start` (a user or managed config may override a request). */
function unconfirmedSettings(result: Record<string, unknown> | null): string[] {
  const sandbox = obj(result?.sandbox); // SandboxPolicy: `networkAccess` may be left out, its default is false
  return [
    ...(result?.approvalPolicy === CODEX_THREAD_SETTINGS.approvalPolicy ? [] : ["approvalPolicy"]),
    ...(result?.approvalsReviewer === CODEX_THREAD_SETTINGS.approvalsReviewer ? [] : ["approvalsReviewer"]),
    ...(sandbox?.type === "readOnly" && (sandbox.networkAccess === undefined || sandbox.networkAccess === false) ? [] : ["sandbox"]),
  ];
}

/** codex-cli's words for a `turn/steer` whose turn is over (the schema has no code for it). */
const TURN_OVER = /no active turn|expected active turn id/i;
/** The schema's own error for a turn that is running but takes no steer. */
const notSteerable = (error: unknown): boolean => !!obj(obj(obj(error)?.data)?.codexErrorInfo)?.activeTurnNotSteerable;
/** After another `turn/steer` error: how long `turn/completed` may take to show that the turn had ended. */
const TURN_OVER_GRACE_MS = 500;

/** The refusal for a request the server sends to its client; `null`: answered with a JSON-RPC error. Never an approval. */
function refusalFor(method: string): Record<string, unknown> | null {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval": return { decision: "decline" };
    case "execCommandApproval":
    case "applyPatchApproval": return { decision: { denied: { rejection: "refused: braavo has no approval gate" } } };
    case "item/permissions/requestApproval": return { permissions: {}, scope: "turn" }; // nothing granted
    case "mcpServer/elicitation/request": return { action: "decline" };
    default: return null;
  }
}

export interface CodexClientOptions {
  /** Write one line to the server's stdin; false when it cannot be written. */
  write(line: string): boolean;
  cwd: string;
  version: string;
  onThread(id: string): void;
  /** A turn that did start but was not the result of a `deliver` (also one that is already over: `onTurnEnded` came first). */
  onTurnStarted(id: string): void;
  onTurnEnded(id: string): void;
  /** The session could not be set up: a request failed, or (`unconfirmed`) the server did not confirm these thread settings. */
  onSetupFailed(unconfirmed?: string[]): void;
  /** The one deadline of a whole `deliver` (default 2500 ms, below the run record's own write limit). */
  timeoutMs?: number;
}

type Reply = { result?: unknown; error?: unknown } | null;
/** The `turn/start` that has no answer yet. `seen`: the turn announced meanwhile; `givenUp`: its `deliver` has returned. */
interface PendingStart { seen?: string; givenUp: boolean }

const MAX_CLIENT_LINE = 8 * 1024 * 1024; // larger than the reader above: an oversized request would stay unanswered

/** Only ids are kept: no text of the conversation is held or stored. */
export class CodexAppServerClient {
  private buf = "";
  private dropping = false;
  private nextId = 0;
  private readonly waiting = new Map<string, (reply: Reply) => void>();
  private threadId: string | undefined;
  private activeTurn: string | undefined;
  private announced: string | undefined; // the last turn that turn/started named
  private starting: PendingStart | undefined;
  private settingsRefused = false;
  private readonly endWaits = new Set<{ turn: string; done: () => void }>();
  private closed = false;
  private readonly completed = new Set<string>();
  private ready: Promise<boolean> = Promise.resolve(false);

  constructor(private readonly o: CodexClientOptions) {}

  /** Without a time limit: a slow cold start is ready whenever the answers arrive. */
  start(): void {
    this.ready = (async () => {
      const hello = await this.request("initialize", { clientInfo: { name: "braavo", version: this.o.version } });
      if (!hello || hello.error !== undefined) return false;
      this.send({ method: "initialized" });
      const started = await this.request("thread/start", { cwd: this.o.cwd, ...CODEX_THREAD_SETTINGS });
      const result = obj(started?.result);
      const id = idOf(result?.thread);
      if (!id) return false;
      const unconfirmed = unconfirmedSettings(result);
      if (unconfirmed.length) { this.settingsRefused = true; this.o.onSetupFailed(unconfirmed); return false; }
      this.threadId = id;
      this.o.onThread(id);
      return true;
    })().then((ok) => { if (!ok && !this.closed && !this.settingsRefused) this.o.onSetupFailed(); return ok; }, () => false);
  }

  /**
   * A steer: `turn/steer` into the active turn, else a new turn. A refused `turn/steer` is never retried as a new turn.
   * One deadline covers it all. `failed`: not sent; `unconfirmed`: sent, but the server did not answer in time.
   */
  async deliver(message: string): Promise<DeliverResult> {
    const deadline = Date.now() + (this.o.timeoutMs ?? 2_500);
    const left = () => Math.max(0, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), left()); timer.unref?.(); });
    const ready = await Promise.race([this.ready, late]);
    clearTimeout(timer);
    if (this.settingsRefused) return "settings";
    if (!ready || this.closed || !this.threadId) return "failed";
    const input = [{ type: "text", text: message }];
    const expected = this.activeTurn;
    if (expected) {
      const reply = await this.request("turn/steer", { threadId: this.threadId, expectedTurnId: expected, input }, { timeoutMs: left() });
      if (!reply) return "unconfirmed";
      if (reply.error === undefined) return { providerTurnId: expected };
      if (await this.turnIsOver(expected, reply.error, left())) return "stale";
      return notSteerable(reply.error) ? "not_steerable" : "program";
    }
    if (this.starting) return "busy"; // that start may still become a turn: a second one must not run beside it
    const start: PendingStart = { givenUp: false };
    const before = this.announced;
    this.starting = start;
    const reply = await this.request("turn/start", { threadId: this.threadId, input }, {
      timeoutMs: left(),
      onReply: (answer) => {
        // handled as the line is read, so the notifications that follow it in the same chunk already see the turn
        this.starting = undefined;
        const turn = obj(obj(answer?.result)?.turn);
        const id = idOf(turn);
        if (start.seen && start.seen !== id && !start.givenUp) this.o.onTurnStarted(start.seen); // announced, but not the answer
        if (!id) return;
        if (turn?.status !== undefined && turn.status !== "inProgress") this.ended(id);
        else if (!this.completed.has(id)) this.activeTurn = id;
        if (start.givenUp && start.seen !== id) this.o.onTurnStarted(id); // answered late: record the turn that did start
      },
    });
    if (!reply) {
      start.givenUp = true;
      return start.seen ? { providerTurnId: start.seen } : "unconfirmed"; // turn/started is proof enough
    }
    const id = idOf(obj(reply.result)?.turn);
    if (id) return { providerTurnId: id };
    return reply.error !== undefined && this.announced === before ? "program" : "unconfirmed"; // a turn was announced, or no error: it may have started
  }

  /** Whether a `turn/steer` error means that its turn had ended; the error may be read before `turn/completed`. */
  private async turnIsOver(turn: string, error: unknown, leftMs: number): Promise<boolean> {
    const text = obj(error)?.message;
    if (this.activeTurn !== turn || (typeof text === "string" && TURN_OVER.test(text))) return true;
    if (notSteerable(error)) return false;
    return new Promise<boolean>((resolve) => {
      const wait = { turn, done: () => { clearTimeout(timer); this.endWaits.delete(wait); resolve(true); } };
      const timer = setTimeout(() => { this.endWaits.delete(wait); resolve(false); }, Math.min(TURN_OVER_GRACE_MS, leftMs));
      timer.unref?.();
      this.endWaits.add(wait);
    });
  }

  /** Best effort and never waited for: the hard stop of the process group follows at once. */
  interrupt(): void {
    if (this.threadId && this.activeTurn) void this.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurn });
    this.closed = true;
  }

  close(): void {
    this.closed = true;
    for (const settle of [...this.waiting.values()]) settle(null);
  }

  feed(text: string): void {
    this.buf += text;
    for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
      if (this.dropping) { this.dropping = false; continue; }
      this.line(line.trim());
    }
    if (this.buf.length > MAX_CLIENT_LINE) { this.buf = ""; this.dropping = true; }
  }

  private send(msg: Record<string, unknown>): boolean {
    try { return this.o.write(`${JSON.stringify(msg)}\n`); } catch { return false; }
  }

  /** Without `timeoutMs` the wait has no limit. `onReply` runs for the answer whenever it comes, also after the wait has run out. */
  private request(method: string, params: Record<string, unknown>, o: { timeoutMs?: number; onReply?: (reply: Reply) => void } = {}): Promise<Reply> {
    const id = `braavo-${++this.nextId}`;
    return new Promise<Reply>((resolve) => {
      const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => resolve(null), o.timeoutMs);
      timer?.unref?.();
      this.waiting.set(id, (reply) => { this.waiting.delete(id); clearTimeout(timer); o.onReply?.(reply); resolve(reply); });
      if (!this.send({ id, method, params })) this.waiting.get(id)?.(null);
    });
  }

  private ended(id: string) {
    this.completed.add(id);
    if (this.activeTurn === id) this.activeTurn = undefined;
    for (const wait of [...this.endWaits]) if (wait.turn === id) wait.done();
    this.o.onTurnEnded(id);
  }

  private line(line: string) {
    if (!line.startsWith("{")) return;
    let msg: Record<string, unknown> | null;
    try { msg = obj(JSON.parse(line)); } catch { return; }
    if (!msg) return;
    const id = msg.id;
    if (typeof msg.method !== "string") { // an answer to one of braavo's requests
      if (typeof id === "string") this.waiting.get(id)?.("error" in msg ? { error: msg.error } : { result: msg.result });
      return;
    }
    if (typeof id === "string" || typeof id === "number") { // a request from the server: always refused
      const result = refusalFor(msg.method);
      this.send(result ? { id, result } : { id, error: { code: -32601, message: "refused: braavo has no approval gate and serves no client requests" } });
      return;
    }
    const p = obj(msg.params);
    if (!p || !this.threadId || p.threadId !== this.threadId) return; // another thread's turns are not this run's
    const turn = idOf(p.turn);
    if (!turn) return;
    if (msg.method === "turn/started" && !this.completed.has(turn) && this.activeTurn !== turn) {
      this.activeTurn = this.announced = turn;
      const start = this.starting;
      if (start && !start.givenUp && !start.seen) { start.seen = turn; return; } // most likely braavo's own: `deliver` tells it
      if (start) start.seen ??= turn;
      this.o.onTurnStarted(turn);
    } else if (msg.method === "turn/completed") this.ended(turn);
  }
}
