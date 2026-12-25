/**
 * braavo spawn — run and turn identity with an operation record (MOB-07 / BRA-231).
 *
 * The rule: use the external program's OFFICIALLY exposed
 * session/turn identifier where one exists; where it does not, braavo wraps the
 * turn and mints the id itself, with an operation record. A provider id is NEVER
 * made up: it is stored only when the program (or its documented hook) reported
 * it through `report`, verbatim, with the source it came from.
 *
 * What a "turn" is here:
 *   - a spawned run has one braavo `runId` for its whole life (one process group);
 *   - turn 1 is the launch; every steer line that was written into the program's
 *     stdin opens a new wrapper turn (the previous one is `superseded`);
 *   - if the program reports an official turn id, that id is attached to the turn
 *     (id source = the provider's) and a different reported id opens a new turn.
 *   - `written` never means "applied": a successful pipe write cannot show which
 *     turn consumed a line (MOB-07 probe, 2026-12-18). The record says exactly that.
 *
 * Stop and steer name the run (and optionally the turn they were meant for). A
 * command for another run, an ended run or a turn that is no longer current is
 * refused and recorded, so a late command can never end or redirect newer work.
 * Commands without a target (the legacy relay, which has no ids) bind to the
 * current run and turn at the moment of receipt and are recorded as `implicit-current`.
 *
 * Message text is never stored: only its length.
 *
 * Trust model: the control channel is a same-user, owner-only socket (0600 in a 0700 directory) and the child program
 * receives its address, so the program and anything it starts can talk to its own run. That lets it report ids and stop
 * or steer ITS OWN run, never another run. A reported provider id is therefore the program's own claim, recorded with the
 * source it names; it is not cryptographic proof. (A named pipe on Windows relies on the default pipe ACL.)
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "./locale";
import "./spawn-locale";

// ── Where each program's ids come from ─────────────────────────────────────

export type IdSource =
  | "braavo-wrapper"
  | "claude-hook-session_id"
  | "codex-exec-json-thread_id"
  | "codex-app-server-thread-id"
  | "codex-app-server-turn-id";

export interface ProgramIdPolicy {
  /** Provider session/thread id sources this program documents (accepted from `report` only). */
  session: readonly IdSource[];
  /** Provider turn id sources this program documents (accepted from `report` only). */
  turn: readonly IdSource[];
  /** One line for the docs and `spawn runs`: what is official and what braavo mints. */
  note: string;
}

export const PROGRAM_ID_POLICY: Record<string, ProgramIdPolicy> = {
  claude: {
    session: ["claude-hook-session_id"],
    turn: [],
    note: "session: Claude Code hook payload session_id (documented; reported by a hook). turn: none exposed, braavo wraps and mints.",
  },
  codex: {
    session: ["codex-exec-json-thread_id", "codex-app-server-thread-id"],
    turn: ["codex-app-server-turn-id"],
    note: "session: thread id (exec --json thread.started, app-server threadId). turn: app-server Turn.id (turn/steer expectedTurnId, turn/interrupt turnId) once the app-server reports it; else braavo wraps and mints.",
  },
};

const NO_POLICY: ProgramIdPolicy = { session: [], turn: [], note: "no documented id: braavo wraps the turn and mints the id." };
export const policyFor = (program: string): ProgramIdPolicy => PROGRAM_ID_POLICY[program] ?? NO_POLICY;

// ── Records ────────────────────────────────────────────────────────────────

export type TurnState = "open" | "superseded" | "ended" | "aborted";
export interface TurnRecord {
  turnId: string;
  seq: number;
  openedBy: "launch" | "steer" | "provider";
  /** Where `providerTurnId` (when set) or the minted `turnId` comes from. */
  idSource: IdSource;
  providerTurnId?: string;
  state: TurnState;
}

export type RunState = "running" | "stopping" | "ended";
export interface RunSnapshot {
  v: 1;
  runId: string;
  program: string;
  pid?: number;
  startedAt: string;
  state: RunState;
  exitCode?: number | null;
  /** MOB-07 b: set when the braavo process that owned this run is gone without ending it (killed); found by `reconcileRuns`. */
  lost?: boolean;
  providerSession?: { id: string; source: IdSource };
  currentTurnId: string | null;
  turns: TurnRecord[];
  idPolicy: string;
  /** Control address (unix socket path or pipe name) while the run is alive. */
  control?: string;
}

export type OpKind = "launch" | "queue" | "steer" | "stop" | "report" | "exit";
export type Outcome =
  | "accepted"
  | "written"
  | "write_failed"
  | "refused_invalid"
  | "refused_stale_run"
  | "refused_stale_turn"
  | "refused_not_running"
  | "refused_conflict"
  | "refused_source"
  | "refused_busy"
  /** The relay blanked a part of the text («redacted»), for example a long code: never executed. */
  | "refused_redacted"
  /** The program did not confirm the restricted settings, so this run takes no instruction. */
  | "refused_settings"
  /** The program's running turn takes no message. */
  | "refused_not_steerable"
  /** The program answered with an error; the instruction did not start. */
  | "refused_program"
  /** The line waited, and then its phone was removed or could not be confirmed as still paired and allowed; not written. */
  | "refused_phone"
  /** SOH-04: a queued instruction was accepted (durable receipt). Says nothing about delivery or effect. */
  | "queued"
  /** SOH-04: a queued instruction reached the head of the queue after its bound turn was no longer current; not written. */
  | "refused_expired";

export interface OperationRecord {
  v: 1;
  opId: string;
  at: string;
  kind: OpKind;
  runId: string;
  /** The turn the operation acted on (for a steer that was written: the NEW turn). */
  turnId: string | null;
  /** explicit: the caller named the run; implicit-current: bound to the current run at receipt. */
  target: "explicit" | "implicit-current";
  outcome: Outcome;
  supersedes?: string;
  /** SOH-04: the opId of the `queue` receipt this record belongs to (the turn it was bound to is in that receipt). */
  instructionId?: string;
  messageLength?: number;
  idSource?: IdSource;
  detail?: string;
}

export interface OpResult {
  ok: boolean;
  outcome: Outcome;
  opId: string;
  runId: string;
  turnId: string | null;
  /** SOH-04: set when the instruction went through the receipt-bound queue. */
  instructionId?: string;
}

/**
 * What happened to one line. An object: written into the program's official turn with this id (codex app-server).
 * `stale`: the program no longer has the turn the line was meant for. `busy`: an earlier start is still unanswered, not sent.
 * `unconfirmed`: sent, but not answered in time. `refused`: not one plain line. `redacted`, `settings`, `not_steerable`,
 * `program`: see the outcomes `refused_*` of the same name.
 */
export type DeliverResult = "written" | "failed" | "refused" | "redacted" | "settings" | "not_steerable" | "program" | "stale" | "busy" | "unconfirmed" | { providerTurnId: string };

/** How a run delivers a line to the program and ends it. Bound by `makeSpawnBridgeHandlers`. */
export interface RunDriver {
  deliver(message: string): Promise<DeliverResult>;
  stop(): "signalled" | "no_child";
}

export interface RunTurnsOptions {
  program: string;
  pid?: number;
  /** State directory (default ~/.braavo/spawn-runs). `null` keeps the record in memory only. */
  dir?: string | null;
  runId?: string;
  now?: () => Date;
  mint?: (prefix: string) => string;
  onOperation?: (op: OperationRecord) => void;
  /** How long one stdin write may stay unconfirmed before the steer is recorded as unconfirmed (default 3000 ms). */
  writeTimeoutMs?: number;
}

/** Steers waiting behind an unconfirmed write; more are refused as busy. */
const MAX_QUEUED_STEERS = 8;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RUN_ID_RE = /^run_[0-9a-f]{16}$/;
export const defaultRunsDir = () => join(homedir(), ".braavo", "spawn-runs");
const defaultMint = (prefix: string) => `${prefix}_${randomBytes(prefix === "run" ? 8 : 6).toString("hex")}`;

export class RunTurns {
  readonly runId: string;
  readonly program: string;
  private readonly policy: ProgramIdPolicy;
  private dir: string | null;
  private readonly now: () => Date;
  private readonly mint: (prefix: string) => string;
  private readonly onOperation?: (op: OperationRecord) => void;
  private readonly writeTimeoutMs: number;
  private queued = 0;
  /** A question about a phone got no answer in time; until the queue is empty again it is not asked once more, so the wait does not add up. */
  private silent = false;
  /** Ends a running question: a Stop or the end of the run must not wait for its answer. */
  private wake: () => void = () => undefined;
  /** SOH-04: queued instructions without a final record yet (instructionId, message length). */
  private readonly pendingIx = new Map<string, number>();
  private driver: RunDriver | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private snap: RunSnapshot;
  readonly operations: OperationRecord[] = [];
  /** Official turn ids the program has reported as completed. */
  private readonly endedProviderTurns = new Set<string>();
  private announced: string | null | undefined;
  private turnListener?: (turnId: string | null) => void;

  constructor(o: RunTurnsOptions) {
    this.program = o.program;
    this.policy = policyFor(o.program);
    this.now = o.now ?? (() => new Date());
    this.mint = o.mint ?? defaultMint;
    if (o.runId !== undefined && !RUN_ID_RE.test(o.runId)) throw new Error("invalid run id");
    this.writeTimeoutMs = o.writeTimeoutMs ?? 3_000;
    this.runId = o.runId ?? this.mint("run");
    this.dir = o.dir === undefined ? defaultRunsDir() : o.dir;
    this.onOperation = o.onOperation;
    this.snap = {
      v: 1, runId: this.runId, program: o.program, pid: o.pid, startedAt: this.now().toISOString(),
      state: "running", currentTurnId: null, turns: [], idPolicy: this.policy.note,
    };
    if (this.dir) {
      // the record is best effort: an unwritable state directory keeps the run in memory and never blocks the session
      try { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700); } catch { if (!existsSync(this.dir)) this.dir = null; }
    }
  }

  /** The state directory (null: memory only). */
  get stateDir() { return this.dir; }
  bind(driver: RunDriver) { this.driver = driver; }
  /** Called with the current turn (`null`: none open, or the run ended) now and on every change. */
  watchTurn(listener: (turnId: string | null) => void) { this.turnListener = listener; this.announced = undefined; this.announce(); }
  /** The program reported that its official turn is over: it is no longer a turn a command can be meant for. */
  providerTurnEnded(providerTurnId: string) {
    this.endedProviderTurns.add(providerTurnId);
    const cur = this.currentTurn();
    if (!cur || cur.providerTurnId !== providerTurnId || this.snap.state === "ended") return;
    cur.state = this.snap.state === "stopping" ? "aborted" : "ended";
    this.snap.currentTurnId = null;
    this.save();
  }
  setPid(pid: number | undefined) { this.snap.pid = pid; this.save(); }
  setControl(address: string | undefined) { if (this.snap.state === "ended") return; this.snap.control = address; this.save(); }
  snapshot(): RunSnapshot { return JSON.parse(JSON.stringify(this.snap)) as RunSnapshot; }
  get currentTurnId() { return this.snap.currentTurnId; }
  get state() { return this.snap.state; }

  /** Turn 1: the launch itself. Call once, as the child starts. */
  launch(): OpResult {
    const turn = this.openTurn("launch", "braavo-wrapper");
    return this.record("launch", "accepted", "implicit-current", turn.turnId, { idSource: "braavo-wrapper" });
  }

  /**
   * Redirect: write one line to the program and open a new wrapper turn for it. Serialised per run. A command that
   * carries no turn is checked when its place in the queue comes, so it binds to the turn that is current THEN.
   *
   * SOH-04: with `bindAtReceipt` the instruction is bound to the turn current when it is RECEIVED (`expectedTurnId`, if
   * given, must be that turn). A durable `queue`/`queued` receipt is recorded first, separate from the later `written`,
   * `refused_expired` (its turn was no longer current when it reached the head of the queue: never retargeted to newer
   * work) or `refused_not_running`, all carrying the same `instructionId`. Message text is not stored.
   *
   * `stillAllowed` (a line from a phone of a sealed session) is asked only when the line had to wait behind another one, right
   * before it is written: the phone may have been removed meanwhile. No answer in time counts as no.
   */
  steer(message: string, t: { runId?: string; expectedTurnId?: string; stillAllowed?: () => Promise<boolean>; bindAtReceipt?: boolean; onQueued?: (receipt: OpResult) => void } = {}): Promise<OpResult> {
    const target = t.runId ? "explicit" : "implicit-current";
    let expected = t.expectedTurnId;
    let instructionId: string | undefined;
    if (t.bindAtReceipt) {
      const refusal = this.guard(t.runId, t.expectedTurnId);
      if (refusal) return Promise.resolve(this.record("steer", refusal, target, this.snap.currentTurnId, { messageLength: message.length }));
      const cur = this.currentTurn();
      if (!cur || !this.driver) return Promise.resolve(this.record("steer", "refused_not_running", target, this.snap.currentTurnId, { messageLength: message.length }));
      if (this.queued >= MAX_QUEUED_STEERS) return Promise.resolve(this.record("steer", "refused_busy", target, cur.turnId, { messageLength: message.length, detail: "earlier instructions are still waiting" }));
      expected = cur.turnId;
      const receipt = this.record("queue", "queued", target, cur.turnId, { messageLength: message.length, detail: "accepted into the queue and bound to this turn; not yet written" });
      instructionId = receipt.opId;
      this.pendingIx.set(instructionId, message.length);
      try { t.onQueued?.({ ...receipt, instructionId }); } catch { /* an observer must not break the queue */ }
    } else if (this.queued >= MAX_QUEUED_STEERS) {
      return Promise.resolve(this.record("steer", "refused_busy", target, this.snap.currentTurnId, { messageLength: message.length, detail: "earlier steers are still unconfirmed" }));
    }
    const ask = this.queued > 0 ? t.stillAllowed : undefined;
    if (!this.queued) this.silent = false;
    this.queued++;
    return this.chain(async () => {
      try { return await this.steerNow(message, { runId: t.runId, expectedTurnId: expected }, instructionId, ask); } finally { this.queued--; }
    });
  }

  private async steerNow(message: string, t: { runId?: string; expectedTurnId?: string }, instructionId?: string, ask?: () => Promise<boolean>): Promise<OpResult> {
    {
      const target = t.runId ? "explicit" : "implicit-current";
      const rec = (outcome: Outcome, turnId: string | null, extra: Partial<OperationRecord> = {}): OpResult => {
        if (instructionId) {
          // exit() already gave this instruction its final record: do not write a second one
          if (!this.pendingIx.delete(instructionId)) return { ok: false, outcome: "refused_not_running", opId: instructionId, runId: this.runId, turnId, instructionId };
        }
        return this.record("steer", outcome, target, turnId, { messageLength: message.length, ...(instructionId ? { instructionId } : {}), ...extra });
      };
      const refused = (): OpResult | null => {
        const refusal = this.guard(t.runId, t.expectedTurnId);
        if (!refusal) return this.driver ? null : rec("refused_not_running", this.snap.currentTurnId);
        const expired = !!instructionId && refusal === "refused_stale_turn";
        return rec(expired ? "refused_expired" : refusal, this.snap.currentTurnId, expired ? { detail: "the turn this instruction was bound to is no longer current; not written, not retargeted" } : {});
      };
      const inTime = async <T>(work: Promise<T>): Promise<T | "timeout"> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), this.writeTimeoutMs); timer.unref?.(); });
        try { return await Promise.race([work, timedOut]); } finally { clearTimeout(timer); }
      };
      let refusal = refused();
      if (refusal) return refusal;
      if (ask) {
        const over = new Promise<false>((resolve) => { this.wake = () => resolve(false); });
        const allowed = this.silent ? false : await inTime(Promise.race([ask(), over])).catch(() => false);
        if (allowed === "timeout") this.silent = true;
        // A Stop, the end of the run or of the turn may have come during the question.
        refusal = refused();
        if (refusal) return refusal;
        if (allowed !== true) return rec("refused_phone", this.snap.currentTurnId, { detail: "the phone of this waiting instruction could not be confirmed as still paired and allowed; not written" });
      }
      const result = await inTime(this.driver!.deliver(message));
      if (result === "timeout" || result === "unconfirmed") {
        // The pipe did not confirm in time. The line may still be written later and is not retried; no turn is opened.
        return rec("write_failed", this.snap.currentTurnId, { detail: "write unconfirmed in time; it may still be written later, not retried" });
      }
      if (result === "refused") return rec("refused_invalid", this.snap.currentTurnId);
      if (result === "redacted" || result === "settings" || result === "not_steerable" || result === "program") return rec(`refused_${result}`, this.snap.currentTurnId);
      if (result === "failed") return rec("write_failed", this.snap.currentTurnId, { detail: "stdin write failed or backpressure; not retried" });
      if (result === "busy") return rec("refused_busy", this.snap.currentTurnId, { detail: "an earlier instruction has no answer yet; not sent" });
      if (result === "stale") return rec("refused_stale_turn", this.snap.currentTurnId, { detail: "the program no longer has that turn; not written elsewhere" });
      if (this.snap.state === "ended") return rec("written", this.snap.currentTurnId, { detail: "written while the program ended; no new turn, execution is not confirmed" });
      const previous = this.snap.currentTurnId;
      const providerTurnId = typeof result === "object" ? result.providerTurnId : undefined;
      const idSource: IdSource = providerTurnId ? "codex-app-server-turn-id" : "braavo-wrapper";
      const turn = this.openTurn("steer", idSource, providerTurnId);
      // the program may have completed it before this line was recorded
      if (providerTurnId && this.endedProviderTurns.has(providerTurnId)) { turn.state = "ended"; this.snap.currentTurnId = null; }
      return rec("written", turn.turnId, {
        supersedes: previous ?? undefined, idSource,
        detail: "written to program stdin; execution is not confirmed",
      });
    }
  }

  /** Stop the run (whole process group). `turnId` optional: if given and no longer current, the stop is refused. */
  stop(t: { runId?: string; turnId?: string } = {}): OpResult {
    const target = t.runId ? "explicit" : "implicit-current";
    const refusal = this.guard(t.runId, t.turnId, true);
    if (refusal) return this.record("stop", refusal, target, this.snap.currentTurnId);
    if (!this.driver || this.driver.stop() === "no_child") return this.record("stop", "refused_not_running", target, this.snap.currentTurnId);
    this.snap.state = "stopping";
    this.wake();
    return this.record("stop", "accepted", target, this.snap.currentTurnId, { detail: "process group signalled" });
  }

  /** Adopt an id the program itself reported. Only sources documented for this program are accepted. */
  report(r: { runId?: string; kind: "session" | "turn"; id: string; source: string }): OpResult {
    const target = r.runId ? "explicit" : "implicit-current";
    const stale = this.guard(r.runId, undefined, true);
    if (stale) return this.record("report", stale, target, this.snap.currentTurnId);
    const allowed = r.kind === "session" ? this.policy.session : this.policy.turn;
    const source = allowed.find((s) => s === r.source);
    if (!source) return this.record("report", "refused_source", target, this.snap.currentTurnId, { detail: `${r.kind} id source "${String(r.source).slice(0, 40)}" is not documented for ${this.program}` });
    if (typeof r.id !== "string" || !ID_RE.test(r.id)) return this.record("report", "refused_invalid", target, this.snap.currentTurnId, { detail: "malformed id" });
    if (r.kind === "session") {
      const have = this.snap.providerSession;
      if (have && have.id !== r.id) return this.record("report", "refused_conflict", target, this.snap.currentTurnId, { detail: "a different provider session id is already recorded", idSource: source });
      this.snap.providerSession = { id: r.id, source };
      this.save();
      return this.record("report", "accepted", target, this.snap.currentTurnId, { idSource: source });
    }
    // recorded, but a turn that is already over never becomes the current one
    if (this.endedProviderTurns.has(r.id)) return this.record("report", "accepted", target, this.snap.currentTurnId, { idSource: source, detail: `turn ${r.id} had started and is already completed; not tracked` });
    const cur = this.currentTurn();
    if (cur && cur.providerTurnId === r.id) return this.record("report", "accepted", target, cur.turnId, { idSource: source, detail: "already recorded" });
    if (cur && !cur.providerTurnId && cur.state === "open") {
      cur.providerTurnId = r.id; cur.idSource = source; this.save();
      return this.record("report", "accepted", target, cur.turnId, { idSource: source });
    }
    const previous = this.snap.currentTurnId;
    const turn = this.openTurn("provider", source, r.id);
    return this.record("report", "accepted", target, turn.turnId, { idSource: source, supersedes: previous ?? undefined, detail: "provider opened a new turn" });
  }

  /** The program ended. Records it; later commands are refused. */
  exit(code: number | null): OpResult {
    const cur = this.currentTurn();
    if (cur && cur.state === "open") cur.state = this.snap.state === "stopping" ? "aborted" : "ended";
    this.snap.state = "ended"; this.snap.exitCode = code; this.snap.control = undefined;
    this.wake();
    // instructions still waiting get their final record now (the process may end before the queue drains)
    for (const [instructionId, messageLength] of [...this.pendingIx]) {
      this.pendingIx.delete(instructionId);
      this.record("steer", "refused_not_running", "implicit-current", this.snap.currentTurnId, { instructionId, messageLength, detail: "the run ended before this instruction was confirmed written" });
    }
    return this.record("exit", "accepted", "implicit-current", this.snap.currentTurnId, { detail: `exit code ${code === null ? "signal" : code}` });
  }

  private chain<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private currentTurn() { return this.snap.turns.find((x) => x.turnId === this.snap.currentTurnId); }

  private guard(runId: string | undefined, turnId: string | undefined, allowStopping = false): Outcome | null {
    if (runId !== undefined && runId !== this.runId) return "refused_stale_run";
    if (this.snap.state === "ended" || (!allowStopping && this.snap.state !== "running")) return "refused_not_running";
    if (turnId !== undefined) {
      const cur = this.currentTurn();
      if (!cur || (cur.turnId !== turnId && cur.providerTurnId !== turnId)) return "refused_stale_turn";
    }
    return null;
  }

  private openTurn(openedBy: TurnRecord["openedBy"], idSource: IdSource, providerTurnId?: string): TurnRecord {
    const prev = this.currentTurn();
    if (prev && prev.state === "open") prev.state = "superseded";
    const turn: TurnRecord = { turnId: this.mint("turn"), seq: this.snap.turns.length + 1, openedBy, idSource, state: "open", ...(providerTurnId ? { providerTurnId } : {}) };
    this.snap.turns.push(turn);
    this.snap.currentTurnId = turn.turnId;
    return turn;
  }

  private record(kind: OpKind, outcome: Outcome, target: OperationRecord["target"], turnId: string | null, extra: Partial<OperationRecord> = {}): OpResult {
    const op: OperationRecord = { v: 1, opId: this.mint("op"), at: this.now().toISOString(), kind, runId: this.runId, turnId, target, outcome, ...extra };
    if (this.operations.length >= 500) this.operations.shift();
    this.operations.push(op);
    this.save(op);
    try { this.onOperation?.(op); } catch { /* an observer must not break the run */ }
    return { ok: !outcome.startsWith("refused") && outcome !== "write_failed", outcome, opId: op.opId, runId: this.runId, turnId, ...(extra.instructionId ? { instructionId: extra.instructionId } : {}) };
  }

  private announce() {
    const turnId = this.snap.state === "ended" ? null : this.snap.currentTurnId;
    if (!this.turnListener || turnId === this.announced) return;
    this.announced = turnId;
    try { this.turnListener(turnId); } catch { /* an observer must not break the run */ }
  }

  private save(op?: OperationRecord) {
    this.announce();
    if (!this.dir) return;
    try {
      if (op) appendFileSync(join(this.dir, `${this.runId}.jsonl`), JSON.stringify(op) + "\n", { mode: 0o600 });
      const tmp = join(this.dir, `${this.runId}.json.tmp`);
      writeFileSync(tmp, JSON.stringify(this.snap), { mode: 0o600 });
      renameSync(tmp, join(this.dir, `${this.runId}.json`));
    } catch { /* the record is best effort: a full disk must not end the user's session */ }
  }
}

// ── Local control channel (same-user unix socket / named pipe) ─────────────

export const controlAddress = (dir: string, runId: string) =>
  process.platform === "win32" ? `\\\\.\\pipe\\braavo-${runId}` : join(dir, `${runId}.sock`);

export type ControlRequest =
  | { op: "stop"; runId: string; turnId?: string }
  | { op: "steer"; runId: string; message: string; expectedTurnId?: string; /** SOH-04: bind to the turn current at receipt and record a queued receipt. */ bindAtReceipt?: boolean }
  | { op: "report"; runId: string; kind: "session" | "turn"; id: string; source: string }
  | { op: "status"; runId: string };
export type ControlResponse = OpResult | { ok: true; outcome: "accepted"; run: RunSnapshot } | { ok: false; outcome: "refused_invalid"; detail: string };

const MAX_LINE = 16 * 1024;

export function serveRunControl(turns: RunTurns, dir: string): Promise<{ address: string; close(): void }> {
  const address = controlAddress(dir, turns.runId);
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32" && existsSync(address)) rmSync(address, { force: true }); // a stale socket of a dead run
    const server: Server = createServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("error", () => undefined);
      sock.setTimeout(5_000, () => sock.destroy()); // an idle or half-open client never holds the channel
      let served = false;
      sock.on("data", (chunk: string) => {
        if (served) return; // one request per connection
        buf += chunk;
        if (buf.length > MAX_LINE) { sock.destroy(); return; }
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        served = true;
        void respond(turns, line).then((res) => sock.end(JSON.stringify(res) + "\n"), () => sock.destroy());
      });
    });
    server.once("error", reject);
    server.maxConnections = 8;
    server.listen(address, () => {
      try { if (process.platform !== "win32") chmodSync(address, 0o600); } catch { /* best effort */ }
      turns.setControl(address);
      resolve({ address, close() { server.close(); if (process.platform !== "win32") rmSync(address, { force: true }); } });
    });
  });
}

async function respond(turns: RunTurns, line: string): Promise<ControlResponse> {
  let req: Partial<ControlRequest> & Record<string, unknown>;
  try { req = JSON.parse(line) as typeof req; } catch { return { ok: false, outcome: "refused_invalid", detail: "not JSON" }; }
  // A control request must name its run: this socket serves one run, and a request meant for another is refused.
  if (typeof req !== "object" || req === null || typeof req.runId !== "string") return { ok: false, outcome: "refused_invalid", detail: "runId required" };
  const runId = req.runId;
  switch (req.op) {
    case "stop": return turns.stop({ runId, turnId: typeof req.turnId === "string" ? req.turnId : undefined });
    case "steer":
      if (typeof req.message !== "string") return { ok: false, outcome: "refused_invalid", detail: "message required" };
    {
      const expectedTurnId = typeof req.expectedTurnId === "string" ? req.expectedTurnId : undefined;
      if (req.bindAtReceipt !== true) return turns.steer(req.message, { runId, expectedTurnId });
      // the durable queued receipt is answered at once; the later outcome is read with `spawn queue`
      return new Promise<OpResult>((resolve) => {
        void turns.steer(req.message as string, { runId, expectedTurnId, bindAtReceipt: true, onQueued: resolve }).then(resolve, () => undefined);
      });
    }
    case "report":
      if ((req.kind !== "session" && req.kind !== "turn") || typeof req.id !== "string" || typeof req.source !== "string") return { ok: false, outcome: "refused_invalid", detail: "kind, id and source required" };
      return turns.report({ runId, kind: req.kind, id: req.id, source: req.source });
    case "status":
      if (runId !== turns.runId) return { ok: false, outcome: "refused_invalid", detail: "stale run" };
      return { ok: true, outcome: "accepted", run: turns.snapshot() };
    default: return { ok: false, outcome: "refused_invalid", detail: "unknown op" };
  }
}

export function controlRequest(address: string, req: ControlRequest, timeoutMs = 5_000): Promise<ControlResponse> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(address);
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("control timeout")); }, timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (c: string) => { buf += c; });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
    sock.on("close", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(buf.trim()) as ControlResponse); } catch { reject(new Error("no control answer")); }
    });
  });
}

// ── `braavo spawn runs | stop | steer | queue` (dispatched from braavo.ts) ────

export interface RunsCommandIo {
  dir?: string; out: (line: string) => void; err: (line: string) => void;
  /** Tests: the Claude Code settings file, the hook's stdin and its environment. */
  settingsPath?: string; stdin?: () => Promise<string>; env?: NodeJS.ProcessEnv;
}

export function listRuns(dir: string): RunSnapshot[] {
  if (!existsSync(dir)) return [];
  const runs: RunSnapshot[] = [];
  for (const f of readdirSync(dir)) {
    if (!/^run_[0-9a-f]{16}\.json$/.test(f)) continue;
    try { const r: unknown = JSON.parse(readFileSync(join(dir, f), "utf8")); if (validRun(r)) runs.push(r); } catch { /* half-written */ }
  }
  return runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export interface InstructionStatus {
  instructionId: string;
  /** The turn the instruction was bound to when it was received. */
  boundTurnId: string | null;
  at: string;
  messageLength?: number;
  /** pending: no final record yet (queued, or the run died before one was written). Otherwise the final outcome. */
  state: "pending" | Outcome;
  finalTurnId?: string | null;
}

/** SOH-04: the durable instruction ledger of one run, read from its operation record. Never contains message text. */
export function listInstructions(dir: string, runId: string): InstructionStatus[] {
  if (!RUN_ID_RE.test(runId)) return [];
  let raw: string;
  try { raw = readFileSync(join(dir, `${runId}.jsonl`), "utf8"); } catch { return []; }
  const byId = new Map<string, InstructionStatus>();
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let op: Partial<OperationRecord>;
    try { op = JSON.parse(line) as Partial<OperationRecord>; } catch { continue; }
    if (op.kind === "queue" && op.outcome === "queued" && typeof op.opId === "string" && typeof op.at === "string") {
      byId.set(op.opId, { instructionId: op.opId, boundTurnId: op.turnId ?? null, at: op.at, messageLength: op.messageLength, state: "pending" });
    } else if (op.kind === "steer" && typeof op.instructionId === "string" && typeof op.outcome === "string") {
      const have = byId.get(op.instructionId);
      if (have) { have.state = op.outcome; have.finalTurnId = op.turnId ?? null; }
    }
  }
  return [...byId.values()];
}

// ── Stale runs and pruning (MOB-07 b) ───────────────────────────────────────

const NEW_RUN_GRACE_MS = 30_000;
const RECORD_FILE = /^(run_[0-9a-f]{16})\.(?:json|jsonl|sock|json\.tmp|json\.\d+\.tmp)$/;
const DAY_MS = 86_400_000;

/** Atomic rewrite of one snapshot (same private mode as `RunTurns.save`). */
function writeSnapshot(dir: string, snap: RunSnapshot) {
  const tmp = join(dir, `${snap.runId}.json.${process.pid}.tmp`); // never the name a live braavo uses
  writeFileSync(tmp, JSON.stringify(snap), { mode: 0o600 });
  renameSync(tmp, join(dir, `${snap.runId}.json`));
}

const isRegular = (path: string, allowSocket = false): boolean => {
  try { const st = lstatSync(path); return st.isFile() || (allowSocket && st.isSocket()); } catch { return false; } // a link is never followed
};

const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };


/**
 * A run whose snapshot says `running` or `stopping` but whose braavo no longer answers on its control socket was killed
 * (SIGKILL cannot be caught): mark it ended and `lost`, with a record line. A live run is never touched: only a refused or
 * missing socket counts as proof, a slow answer does not. A run without a control address gets 30 s to start it and counts as lost only if its program's pid is gone too (a control channel that could not be opened must not make a live run look dead).
 * Returns the run ids marked lost.
 */
export async function reconcileRuns(dir: string, now: () => Date = () => new Date()): Promise<string[]> {
  const lost: string[] = [];
  for (const run of listRuns(dir)) {
    if (run.state === "ended") continue;
    if (!isRegular(join(dir, `${run.runId}.json`))) continue;
    let dead = false;
    // the address is derived, never trusted from the file: an edited record must not make braavo connect somewhere else
    if (run.control !== undefined && run.control !== controlAddress(dir, run.runId)) continue;
    if (!run.control) dead = now().getTime() - Date.parse(run.startedAt) > NEW_RUN_GRACE_MS && !(run.pid !== undefined && pidAlive(run.pid));
    else {
      try {
        await controlRequest(run.control, { op: "status", runId: run.runId }, 1_500); // any answer means it is alive
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        dead = code === "ECONNREFUSED" || code === "ENOENT";
      }
    }
    if (!dead) continue;
    try {
      // read again: the run may have ended on its own while we probed
      const fresh: unknown = JSON.parse(readFileSync(join(dir, `${run.runId}.json`), "utf8"));
      if (!validRun(fresh) || fresh.state === "ended") continue;
      const cur = fresh.turns.find((x) => x.turnId === fresh.currentTurnId);
      if (cur && cur.state === "open") cur.state = "aborted";
      fresh.state = "ended"; fresh.exitCode = null; fresh.lost = true; fresh.control = undefined;
      const op: OperationRecord = {
        v: 1, opId: defaultMint("op"), at: now().toISOString(), kind: "exit", runId: fresh.runId, turnId: fresh.currentTurnId,
        target: "implicit-current", outcome: "accepted", detail: "the braavo process is gone without ending the run (killed); marked lost, the program's own state is not known",
      };
      const log = join(dir, `${fresh.runId}.jsonl`);
      if (!existsSync(log) || isRegular(log)) appendFileSync(log, JSON.stringify(op) + "\n", { mode: 0o600 });
      writeSnapshot(dir, fresh);
      const sock = join(dir, `${fresh.runId}.sock`);
      if (process.platform !== "win32" && isRegular(sock, true)) rmSync(sock, { force: true });
      lost.push(fresh.runId);
    } catch { /* best effort: the next listing tries again */ }
  }
  return lost;
}

export interface PruneOptions {
  /** Ended runs older than this are removed (default 14 days). */
  olderThanDays?: number;
  /** At most this many ended runs stay, newest first, counted over ALL records (default 200). */
  keepMax?: number;
  /** Never remove this run (the one starting now). */
  keepRunId?: string;
  now?: () => Date;
}

/** Remove old ENDED run records (snapshot, operation record, leftover socket and temp file). Running runs are never removed. Returns the number of runs removed. */
export function pruneRuns(dir: string, o: PruneOptions = {}): number {
  if (!existsSync(dir)) return 0;
  const now = (o.now ?? (() => new Date()))().getTime();
  const maxAge = (o.olderThanDays ?? 14) * DAY_MS;
  const keepMax = o.keepMax ?? 200;
  const ended: { runId: string; mtime: number }[] = [];
  const names = readdirSync(dir);
  const ids = new Set<string>();
  for (const f of names) { const m = RECORD_FILE.exec(f); if (m) ids.add(m[1]); }
  const drop = (runId: string) => {
    for (const name of names) {
      if (!name.startsWith(`${runId}.`) || !RECORD_FILE.test(name)) continue;
      const f = join(dir, name);
      if (isRegular(f, name.endsWith(".sock"))) { try { unlinkSync(f); } catch { /* best effort */ } }
    }
  };
  let removed = 0;
  for (const runId of ids) {
    if (runId === o.keepRunId) continue;
    const snap = join(dir, `${runId}.json`);
    if (!isRegular(snap)) {
      // no readable snapshot: only leftovers; remove once they are older than the age limit
      const old = names.some((n) => { try { return n.startsWith(`${runId}.`) && n !== `${runId}.json` && RECORD_FILE.test(n) && now - lstatSync(join(dir, n)).mtimeMs > maxAge; } catch { return false; } });
      if (old && !existsSync(snap)) { drop(runId); removed++; }
      continue;
    }
    let state: string | undefined; let mtime = 0;
    try { const r: unknown = JSON.parse(readFileSync(snap, "utf8")); if (validRun(r)) state = r.state; mtime = lstatSync(snap).mtimeMs; } catch { continue; }
    if (state !== "ended") continue; // running, stopping or unreadable: never removed here
    if (now - mtime > maxAge) { drop(runId); removed++; } else ended.push({ runId, mtime });
  }
  ended.sort((a, b) => b.mtime - a.mtime);
  for (const e of ended.slice(Math.max(0, keepMax))) { drop(e.runId); removed++; }
  return removed;
}

function validRun(r: unknown): r is RunSnapshot {
  const x = r as Partial<RunSnapshot> | null;
  return !!x && typeof x === "object" && typeof x.runId === "string" && RUN_ID_RE.test(x.runId) && typeof x.startedAt === "string" && Array.isArray(x.turns) && x.turns.every((u) => !!u && typeof u === "object") && typeof x.state === "string" && (x.control === undefined || typeof x.control === "string");
}

/** Returns the process exit code. `args` start after `spawn` (`runs`, `stop <runId> [--turn id]`, `steer <runId> [--turn id] <text...>`). */
export async function runSpawnRunsCommand(args: string[], io: RunsCommandIo): Promise<number> {
  const dir = io.dir ?? defaultRunsDir();
  const [sub, ...rest] = args;
  if (sub === "runs") {
    await reconcileRuns(dir); // a SIGKILLed braavo is shown as ended (lost), not running
    const runs = listRuns(dir);
    if (!runs.length) io.out("no spawned runs recorded");
    for (const r of runs) {
      const cur = r.turns.find((x) => x.turnId === r.currentTurnId);
      io.out([r.runId, r.program, r.state, `turn=${r.currentTurnId ?? "-"}`, `turn-id-source=${cur ? (cur.providerTurnId ? cur.idSource : "braavo-wrapper") : "-"}`, `provider-session=${r.providerSession ? `${r.providerSession.id} (${r.providerSession.source})` : "none"}`, ...(r.lost ? ["lost=true"] : [])].join("  "));
    }
    return 0;
  }
  if (sub === "hook" || sub === "hook-report") {
    const hooks = await import("./spawn-hooks");
    return sub === "hook" ? hooks.runSpawnHookCommand(rest, io) : hooks.runHookReport(io);
  }
  if (sub === "prune") {
    let days: number | undefined;
    if (rest[0] === "--days") {
      days = Number(rest[1]);
      if (!Number.isFinite(days) || days < 0 || !Number.isInteger(days) || rest.length !== 2) { io.err(t("Usage: {0}", "braavo spawn prune [--days <n>]")); return 2; }
    } else if (rest.length) { io.err(t("Usage: {0}", "braavo spawn prune [--days <n>]")); return 2; }
    await reconcileRuns(dir);
    io.out(t("pruned {0} old run records", pruneRuns(dir, days === undefined ? {} : { olderThanDays: days })));
    return 0;
  }
  if (sub !== "stop" && sub !== "steer" && sub !== "queue") { io.err(t("Usage: {0}", "braavo spawn runs | prune [--days <n>] | hook claude install|uninstall|status | stop <runId> [--turn <turnId>] | steer <runId> [--turn <turnId>] [--queue] <message> | queue <runId>")); return 2; }
  const runId = rest.shift();
  if (!runId || !RUN_ID_RE.test(runId)) { io.err("a valid run id is required (see `braavo spawn runs`)"); return 2; }
  if (sub === "queue") {
    const items = listInstructions(dir, runId);
    if (!items.length) io.out("no queued instructions recorded");
    for (const i of items) io.out([i.instructionId, `bound-turn=${i.boundTurnId ?? "-"}`, `state=${i.state}`, `length=${i.messageLength ?? "-"}`, i.at].join("  "));
    return 0;
  }
  let turnId: string | undefined;
  let queue = false;
  for (;;) {
    if (rest[0] === "--turn") { rest.shift(); turnId = rest.shift(); if (!turnId) { io.err("--turn needs a turn id"); return 2; } }
    else if (rest[0] === "--queue") { rest.shift(); queue = true; }
    else break;
  }
  await reconcileRuns(dir);
  let run: RunSnapshot;
  try { const r: unknown = JSON.parse(readFileSync(join(dir, `${runId}.json`), "utf8")); if (!validRun(r)) throw new Error("shape"); run = r; } catch { io.err(`unknown run ${runId}`); return 1; }
  if (run.state === "ended" || !run.control || run.control !== controlAddress(dir, runId)) { io.err(`run ${runId} has ended`); return 1; }
  const req: ControlRequest = sub === "stop"
    ? { op: "stop", runId, ...(turnId ? { turnId } : {}) }
    : { op: "steer", runId, message: rest.join(" "), ...(turnId ? { expectedTurnId: turnId } : {}), ...(queue ? { bindAtReceipt: true } : {}) };
  if (req.op === "steer" && !req.message.trim()) { io.err("a message is required"); return 2; }
  try {
    const res = await controlRequest(run.control, req);
    io.out(`${res.outcome}${"turnId" in res && res.turnId ? ` run=${runId} turn=${res.turnId}` : ""}${"opId" in res ? ` op=${res.opId}` : ""}${"instructionId" in res && res.instructionId ? ` instruction=${res.instructionId}` : ""}`);
    return res.ok ? 0 : 1;
  } catch {
    io.err(`run ${runId} did not answer`);
    return 1;
  }
}
