/**
 * CLI relay bridge — Companion channel Dilim 2b: the `braavo`-side client
 * CORE that bridges a local `braavo spawn --bridge` session to the cloud
 * relay control plane (Dilim 1, sealed — braavolabs monorepo
 * `packages/api/src/modules/relay/*`, mirrored in relay-protocol.ts). A
 * bridged local session registers itself with the relay, mirrors its
 * activity UP to a companion (mobile panel) that observes it, and receives
 * commands DOWN from that companion.
 *
 * This is a near-verbatim port of the Desktop app's own core (Companion
 * channel Dilim 2a, sealed — `packages/desktop/src/relay-bridge.ts`): same
 * shape as R6's browser.ts/pty.ts on that side — a PURE, unit-tested core
 * with the real I/O INJECTED —
 *   1. RelayTransport — the wire (real: fetch+SSE, relay-transport.ts; fake:
 *      an in-memory stand-in the tests drive headlessly),
 *   2. BridgeHandlers — how an inbound ControlCommand becomes a LOCAL action.
 *      RelayBridge only CALLS these; the actual wiring lives in spawn.ts's
 *      `spawnVendorBridged` (steer → child.stdin.write, kill → child.kill).
 *
 * DELIBERATE DIVERGENCE FROM THE DESKTOP CORE: Desktop wraps a local
 * `Governance` gate (`bridgeGovernance`, `resolveApproval`/`resolveRejection`)
 * because a Tauri session has its own governed-action approval dialog that
 * can race a companion `approve`/`reject`. `braavo` has NO local governance
 * gate — `spawn` runs the user's own already-authenticated vendor CLI
 * (claude/codex) as an opaque child process (see spawn.ts's SAFE-SPAWN
 * contract) and never intercepts or gates the vendor's OWN actions. So this
 * port carries ONLY the transport-agnostic RelayBridge core (register,
 * subscribe, the emit-family, dispatch) and drops bridgeGovernance/
 * resolveApproval/resolveRejection entirely — there is no governance object
 * on this side to decorate. An inbound `approve`/`reject` ControlCommand still round-trips
 * through `dispatch()` like any other command (contract parity — a future
 * companion UI may not know a given CLI session has no gate), but spawn.ts's
 * BridgeHandlers.onApprove/onReject are a logged NO-OP: there is nothing
 * local for them to resolve.
 */
import {
  parseControlCommand,
  ApprovalRequestEventSchema,
  redactSessionEventInput,
  type ReceiptOutcome,
  type RelayCommand,
  type SessionEventInput,
  type PanelSnapshotEvent,
  type SessionEventState,
  type SessionRegistration,
} from "./relay-protocol";
import { classifyRelayError, decideRelaySession, postedAfter, type OnPosted } from "./relay-session";

// ── injected transport ──────────────────────────────────────────────────

/**
 * The wire between this local session and the cloud relay. Real
 * implementation: relay-transport.ts (fetch + fetch-streamed SSE, runtime-
 * only, verified headed). Fake implementation: tests.
 */
export interface RelayTransport {
  /** Register this local session with the relay. Returns the server-minted id. */
  register(reg: SessionRegistration): Promise<{ sessionId: string }>;
  /** Post an already-gated, already-(client-side)-redacted event. */
  postEvent(sessionId: string, ev: SessionEventInput): Promise<void>;
  /**
   * Subscribe to inbound ControlCommands for this session. `onCmd` receives
   * an UNVALIDATED, already-JSON-parsed payload — RelayBridge re-validates
   * with ControlCommandSchema before dispatch (defense-in-depth independent
   * of whatever the transport already checked; a fake test transport can
   * push anything). Returns an unsubscribe function.
   */
  subscribeCommands(sessionId: string, onCmd: OnCommand, options?: SubscribeOptions): () => void;
}

/** Whether the phone that sent a message still counts, asked right before a message that had to wait is used. No answer is a no. */
export type StillAllowed = () => Promise<boolean>;
/** `stillAllowed` is given by a transport that knows the sender (the sealed one). It is never read from the payload. */
export type OnCommand = (raw: unknown, stillAllowed?: StillAllowed) => void;

/**
 * Why the SERVER stopped serving a command stream for good: `404` (session unknown/expired — relay
 * restart or eviction), `done` (the session ended server-side, e.g. after a phone `kill`) or `auth`
 * (401/403 that the transparent refresh could not fix), or `transient` (any other refusal that is not worth
 * a new session). The last two keep the session. Never raised for the caller's own unsubscribe.
 */
export type SessionGone = "404" | "done" | "auth" | "transient";

export interface SubscribeOptions {
  /** The stream is over for good (see SessionGone). */
  onGone?: (why: SessionGone) => void;
  /**
   * Resume cursor: only commands with a higher `seq` are delivered. Without it the relay replays its
   * whole buffer (≤ 250 commands, 1 h) — a resumed session must not re-run commands it already handled.
   */
  afterSeq?: number;
  /** The highest delivered command `seq`, recorded BEFORE the command handler runs (at-most-once). */
  onSeq?: (seq: number) => void;
  /** Relay commands v2: whether a message with this id was taken before in this session; sent again it only gets its receipt. */
  taken?: (commandId: string) => boolean;
}

export interface RelayBridgeOptions {
  onOutputDropped?: () => void;
  /**
   * Long-running daemon mode (BRA-095): keep one relay session alive. When the server forgets or ends
   * the session the bridge registers a new one (at most one registration per 30 s; failed attempts back
   * off 30 s → ×2 → 300 s); auth failures keep the session and re-subscribe with the same backoff. Off
   * for `spawn --bridge`, where a server-ended session means the bridged child is over.
   */
  recover?: boolean;
  /** The current session id after every (re-)registration, `null` after stop(). The daemon persists it. */
  onSessionId?: (id: string | null) => void;
  /** The highest command `seq` delivered for the current session, so a resume can skip handled commands. */
  onCommandSeq?: (sessionId: string, seq: number) => void;
  /**
   * MOB-07 relay v2 (BRAAVO_RELAY_RECEIPTS=1): keep `commandId` / `turnId` on commands, never execute a `commandId` twice,
   * and post a receipt for each handling. Off: commands are handled exactly as before and no new event is posted.
   */
  receipts?: boolean;
  /** Receipts ON: what became of a command id, kept over a restart of this computer. Its owner clears it with the session. */
  memory?: CommandMemory;
  /** After every (re-)registration or resume, e.g. to push a fresh panel snapshot to the phone. */
  onRegistered?: () => void;
}

export interface CommandReceipt { outcome: ReceiptOutcome; turnId?: string }
/** `null`: the command was taken, and nothing is known about its end yet. The key is `<type> <commandId>`. */
export interface CommandMemory {
  load(): Array<[string, CommandReceipt | null]>;
  /** False: it could not be kept, so after a restart nobody would know that the command was taken. */
  put(key: string, receipt: CommandReceipt | null): boolean;
}

/** Minimum time between two registrations in `recover` mode: a relay that keeps ending fresh sessions cannot cause a storm. */
const MIN_REGISTER_GAP_MS = 30_000;
const RECOVER_BACKOFF_FIRST_S = 30;
const RECOVER_BACKOFF_MAX_S = 300;
/** Seen command ids kept for de-duplication (oldest forgotten first). */
const MAX_SEEN_COMMANDS = 500;
/** How long `stop()` waits for receipt / turn posts that are still on their way. */
const STOP_FLUSH_MS = 2_000;

// ── injected local handlers ─────────────────────────────────────────────

/**
 * Translates an inbound (already-validated) ControlCommand into a LOCAL
 * action. Provided by the app's wiring layer (spawn.ts's
 * `spawnVendorBridged`/braavo.ts's `spawn --bridge` handling), NOT
 * implemented in this module — RelayBridge only calls these. `onSteer` is
 * synchronous (writes into the spawned vendor child's stdin); the others are
 * async side effects.
 */
export interface BridgeHandlers {
  /** May resolve with what happened (used for the command receipt); `turnId` is set only with receipts ON, `stillAllowed` only by a sealed session. */
  onSteer(message: string, opts?: { turnId?: string; stillAllowed?: StillAllowed }): void | Promise<ReceiptOutcome | void>;
  onApprove(actionId: string): Promise<void>;
  onReject(actionId: string): Promise<void>;
  onKill(): Promise<ReceiptOutcome | void>;
  /** The computer's current turn after a command was handled (goes into its receipt). */
  currentTurnId?(): string | null;
}

// ── the bridge ───────────────────────────────────────────────────────────

/**
 * One relay-bridged local session. `start()` registers + subscribes;
 * `emit*()` mirror activity UP (client-side redacted, then handed to the
 * transport); inbound commands are validated + dispatched to `handlers`;
 * `stop()` marks the session ended and unsubscribes.
 */
export class RelayBridge {
  private readonly transport: RelayTransport;
  private readonly handlers: BridgeHandlers;
  private sessionId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private generation = 0;
  private outputInFlight = 0;
  private outputLossNotified = false;
  private droppedOutput = 0;
  private lastReg: SessionRegistration | null = null;
  /** True only while a recovery of the CURRENT generation is running or scheduled; start()/stop() reset it. */
  private recovering = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastRegisteredAt = 0;
  private commandSeq = 0;
  private authDelayS = 0;
  private attachedAt = 0;
  /** Backoff for sessions the server keeps ending right after they were registered (a `done` storm). */
  private rapidGoneS = 0;
  private readonly seen = new Map<string, Promise<CommandReceipt | null>>();
  private readonly pending = new Set<Promise<unknown>>();
  private turnNext: { turnId: string | null } | null = null;
  private turnLast: string | null | undefined;
  private turnSending = false;

  constructor(transport: RelayTransport, handlers: BridgeHandlers, private options: RelayBridgeOptions = {}) {
    this.transport = transport;
    this.handlers = handlers;
  }

  /** The relay-assigned session id, once started (null before `start()`). */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Register with the relay and start listening for inbound commands. With `resumeSessionId` (the id the
   * daemon persisted) no new session is registered: the stored one is subscribed again after
   * `resumeAfterSeq`, and if the server no longer knows it the `recover` path registers a fresh one (BRA-095).
   */
  async start(reg: SessionRegistration, startOptions: { resumeSessionId?: string | null; resumeAfterSeq?: number } = {}): Promise<{ sessionId: string; resumed: boolean }> {
    const generation = ++this.generation;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sessionId = null;
    this.lastReg = reg;
    this.turnLast = undefined;
    this.recovering = false;
    this.clearTimer();
    const stored = startOptions.resumeSessionId ?? null;
    const resumed = decideRelaySession(stored, null) === "reuse";
    let sessionId: string;
    if (resumed) {
      sessionId = stored as string;
      this.commandSeq = Math.max(0, Math.floor(startOptions.resumeAfterSeq ?? 0));
    } else {
      ({ sessionId } = await this.transport.register(reg));
      if (generation === this.generation) {
        this.lastRegisteredAt = Date.now();
        this.commandSeq = 0;
        this.options.onSessionId?.(sessionId);
      }
    }
    if (generation !== this.generation) {
      // The child may exit while registration is in flight. Mirror its end
      // without reopening command delivery or replacing a newer session.
      if (!resumed) { try { await this.transport.postEvent(sessionId, { type: "status", state: "ended" }); } catch { /* best effort */ } }
      return { sessionId, resumed };
    }
    this.sessionId = sessionId;
    const unanswered = resumed && this.options.receipts ? this.remember() : [];
    this.attach(sessionId, generation);
    // Taken by the run before this one, which ended before it could say what came of it.
    for (const commandId of unanswered) this.track(() => this.post({ type: "command-receipt", commandId, outcome: "write_failed" }));
    this.notifyRegistered();
    return { sessionId, resumed };
  }

  /**
   * A command id handled before the restart is not carried out again. A message whose end is not known counts as "could not be
   * confirmed" (returned, to be told); a Stop of that kind is simply taken again when it is repeated.
   */
  private remember(): string[] {
    const unanswered: string[] = [];
    try {
      for (const [key, receipt] of this.options.memory?.load() ?? []) {
        if (this.seen.has(key)) continue;
        if (receipt) { this.seen.set(key, Promise.resolve(receipt)); continue; }
        if (!key.startsWith("steer ")) continue;
        this.seen.set(key, Promise.resolve({ outcome: "write_failed" }));
        this.note(key, { outcome: "write_failed" });
        unanswered.push(key.slice("steer ".length));
      }
    } catch { /* without the memory the phone reads "no answer" */ }
    return unanswered;
  }

  private note(key: string, receipt: CommandReceipt | null): boolean {
    try { return this.options.memory?.put(key, receipt) ?? true; } catch { return false; }
  }

  /** Stop command delivery immediately, then mirror the captured session's end. */
  async stop(): Promise<void> {
    ++this.generation; // Also cancels a registration that has not returned yet.
    this.recovering = false;
    this.clearTimer();
    // The new generation already keeps every further command out. The subscription goes after the last
    // receipts: a sealed session can only seal them while it is open.
    if (this.pending.size) {
      const generation = this.generation;
      await this.flush(); // receipts and turn posts still on their way, bounded
      if (generation !== this.generation) return;
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    const sessionId = this.sessionId;
    this.sessionId = null;
    this.options.onSessionId?.(null); // a cleanly ended session must never be resumed
    if (!sessionId) return;
    try { await this.transport.postEvent(sessionId, { type: "status", state: "ended" }); } catch { /* best effort mirror */ }
  }

  /** Counted before the work starts: a Stop's handler may end the bridge right away, and its receipt still has to go out. */
  private track(work: () => Promise<unknown>): void {
    let done!: () => void;
    const open = new Promise<void>((resolve) => { done = resolve; });
    this.pending.add(open);
    void work().catch(() => undefined).finally(() => { this.pending.delete(open); done(); });
  }

  private async flush(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_FLUSH_MS); timer.unref?.(); });
    await Promise.race([(async () => { while (this.pending.size) await Promise.all([...this.pending]); })(), limit]);
    clearTimeout(timer);
  }

  private attach(sessionId: string, generation: number): void {
    const current = () => generation === this.generation && this.sessionId === sessionId;
    this.attachedAt = Date.now();
    this.unsubscribe = this.transport.subscribeCommands(
      sessionId,
      (raw, stillAllowed) => { if (current()) this.dispatch(raw, stillAllowed); },
      {
        afterSeq: this.commandSeq,
        onSeq: (seq) => {
          if (!current()) return;
          this.commandSeq = seq;
          this.authDelayS = 0; // the stream works again
          try { this.options.onCommandSeq?.(sessionId, seq); } catch { /* persistence must never break delivery */ }
        },
        onGone: (why) => this.handleGone(sessionId, generation, why),
        taken: (commandId) => this.seen.has(`steer ${commandId}`),
      },
    );
  }

  private notifyRegistered(): void {
    try { this.options.onRegistered?.(); } catch { /* a hook must never break the bridge */ }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number, run: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; run(); }, delayMs);
    this.timer.unref?.();
  }

  /** The server stopped serving `sessionId` (BRA-095): in daemon mode follow the shared decision table. */
  private handleGone(sessionId: string, generation: number, why: SessionGone): void {
    if (!this.options.recover) return;
    if (generation !== this.generation || this.sessionId !== sessionId) return;
    const action = decideRelaySession(sessionId, why === "404" || why === "done" ? "404" : why);
    if (action === "register") {
      // A session that was ended within 2 minutes of its registration counts as a storm: back off 30 → 60 → … → 300 s.
      const lived = Date.now() - this.lastRegisteredAt;
      this.rapidGoneS = lived < 120_000 ? Math.min(Math.max(RECOVER_BACKOFF_FIRST_S, this.rapidGoneS * 2), RECOVER_BACKOFF_MAX_S) : 0;
      void this.recover(generation, 0);
    } else if (action === "retry" && !this.timer) {
      // Keep the session, ask again later (never register for an auth problem or a transient refusal).
      if (Date.now() - this.attachedAt > 300_000) this.authDelayS = 0; // the stream was healthy for a while
      this.authDelayS = Math.min(this.authDelayS > 0 ? this.authDelayS * 2 : RECOVER_BACKOFF_FIRST_S, RECOVER_BACKOFF_MAX_S);
      this.schedule(this.authDelayS * 1000, () => {
        if (generation === this.generation && this.sessionId === sessionId) this.attach(sessionId, generation);
      });
    }
  }

  private async recover(generation: number, previousDelayS: number): Promise<void> {
    if (generation !== this.generation || this.recovering || !this.lastReg) return;
    this.recovering = true;
    this.clearTimer(); // a pending re-subscribe for the old session is obsolete (and must not block the next retry)
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sessionId = null; // events posted meanwhile are dropped (best-effort mirror), not sent to a dead session
    this.lastRegisteredAt = Math.min(this.lastRegisteredAt, Date.now()); // a clock set back must not add to the wait
    const gapMs = Math.max(MIN_REGISTER_GAP_MS, this.rapidGoneS * 1000) - (Date.now() - this.lastRegisteredAt);
    if (gapMs > 0) { this.scheduleRecover(generation, gapMs, previousDelayS); return; }
    try {
      const { sessionId } = await this.transport.register(this.lastReg);
      if (generation !== this.generation) {
        // Stale recovery (the bridge was stopped or restarted meanwhile): end what it created, touch nothing else.
        try { await this.transport.postEvent(sessionId, { type: "status", state: "ended" }); } catch { /* best effort */ }
        return;
      }
      this.lastRegisteredAt = Date.now();
      this.sessionId = sessionId;
      this.commandSeq = 0;
      this.turnLast = undefined; // the new session was told no turn yet
      this.authDelayS = 0;
      this.recovering = false;
      this.options.onSessionId?.(sessionId);
      this.attach(sessionId, generation);
      this.notifyRegistered();
    } catch {
      if (generation !== this.generation) return;
      const delayS = Math.min(previousDelayS > 0 ? previousDelayS * 2 : RECOVER_BACKOFF_FIRST_S, RECOVER_BACKOFF_MAX_S);
      this.scheduleRecover(generation, delayS * 1000, delayS);
    }
  }

  private scheduleRecover(generation: number, delayMs: number, delayS: number): void {
    this.schedule(delayMs, () => { this.recovering = false; void this.recover(generation, delayS); });
  }

  // ── inbound: companion → local ─────────────────────────────────────────

  /**
   * Validate + dispatch ONE inbound payload. A malformed/unknown-`type`
   * payload is IGNORED, never thrown — a future command type this build
   * doesn't know about (or a corrupted frame) must not take the bridge
   * down. Fire-and-forget: dispatch itself is synchronous from the
   * transport's point of view (it does not block the next inbound message
   * on this one's handler finishing).
   */
  private dispatch(raw: unknown, stillAllowed?: StillAllowed): void {
    const cmd = parseControlCommand(raw, this.options.receipts === true);
    if (!cmd) return;
    const { commandId } = cmd;
    if (commandId === undefined) { void this.runHandler(cmd, stillAllowed); return; }
    this.track(() => this.receive(cmd, commandId, stillAllowed));
  }

  /**
   * v2: one execution per `commandId`; each delivery of it gets the (stored) receipt. A Stop must never be lost, so only
   * an earlier Stop with the same id counts as its repeat, never another command that happens to carry that id.
   */
  private async receive(cmd: RelayCommand, commandId: string, stillAllowed?: StillAllowed): Promise<void> {
    const key = `${cmd.type} ${commandId}`;
    let handled = this.seen.get(key) ?? (cmd.type === "kill" ? undefined : this.seen.get(`kill ${commandId}`));
    if (!handled) {
      // A message that cannot be noted (disk full) could be carried out a second time after a restart: it is not taken. A Stop always is.
      const kept = this.note(key, null);
      const refused: CommandReceipt | null = !kept && cmd.type === "steer" ? { outcome: "refused_not_taken" } : null;
      // The memory holds the id although its file does not: a later write must not keep it as "taken, no answer yet".
      if (refused) this.note(key, refused);
      handled = refused ? Promise.resolve(refused) : this.runHandler(cmd, stillAllowed).then((outcome) => {
        if (!outcome) return null;
        const turnId = this.handlers.currentTurnId?.();
        const receipt = { outcome, ...(turnId ? { turnId } : {}) };
        this.note(key, receipt);
        return receipt;
      });
      this.seen.set(key, handled);
      if (this.seen.size > MAX_SEEN_COMMANDS) this.seen.delete(this.seen.keys().next().value as string);
    }
    const receipt = await handled;
    if (receipt) await this.post({ type: "command-receipt", commandId, ...receipt });
  }

  /**
   * Run the ONE handler for this command, isolated in its own try/catch —
   * a handler throwing (or its promise rejecting) must never kill the
   * bridge / the command subscription. The command stream keeps delivering
   * regardless of any single handler's outcome.
   */
  private async runHandler(cmd: RelayCommand, stillAllowed?: StillAllowed): Promise<ReceiptOutcome | void> {
    try {
      switch (cmd.type) {
        case "steer": {
          // a readable session without a turnId (always so with receipts off) calls the handler exactly as before
          const opts = { ...(cmd.turnId ? { turnId: cmd.turnId } : {}), ...(stillAllowed ? { stillAllowed } : {}) };
          const delivered = Object.keys(opts).length ? this.handlers.onSteer(cmd.message, opts) : this.handlers.onSteer(cmd.message);
          // not awaited without a commandId: the next command never waits for this delivery
          if (cmd.commandId === undefined) break;
          return await delivered;
        }
        case "approve":
          await this.handlers.onApprove(cmd.actionId);
          break;
        case "reject":
          await this.handlers.onReject(cmd.actionId);
          break;
        case "kill":
          return await this.handlers.onKill();
      }
    } catch {
      // Swallowed by design — see the doc comment above. A failed handler
      // should surface through the app's own error/audit path, not by
      // crashing this dispatch loop.
    }
  }

  // ── outbound: local → companion ────────────────────────────────────────

  /**
   * Post an event, applying CLIENT-SIDE redaction first (defense-in-depth —
   * the relay server redacts again independently; a raw secret must not
   * even leave this process). A transport/network failure is swallowed:
   * the companion mirror is best-effort observability, and losing it must
   * never break the local session it's mirroring. No-ops before `start()`.
   * Whoever needs the event to arrive is told by `onPosted` whether it did.
   */
  private async post(ev: SessionEventInput, onPosted?: OnPosted): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) { onPosted?.("lost"); return; }
    const generation = this.generation;
    const redacted = redactSessionEventInput(ev);
    try {
      await this.transport.postEvent(sessionId, redacted);
    } catch (error) {
      // best-effort mirror — see doc comment above. A 404 means the relay forgot the session.
      if (classifyRelayError(error) === "404") this.handleGone(sessionId, generation, "404");
      onPosted?.(postedAfter(error));
      return;
    }
    onPosted?.("sent");
  }

  async emitCommandReview(ref: string, risks: import("./command-risk").Risk[], onPosted?: OnPosted): Promise<void> {
    const event = ApprovalRequestEventSchema.parse({
      type: "approval-request", actionId: "review_" + ref, kind: "command-review.v1",
      dialogText: "Review on computer only: " + ref, commandRisks: risks,
    });
    await this.post(event, onPosted);
  }

  emitApprovalRequest(actionId: string, kind: string, dialogText: string, onPosted?: OnPosted): Promise<void> {
    return this.post({ type: "approval-request", actionId, kind, dialogText }, onPosted);
  }

  /** The messages about a waiting question, for a sender that needs to know whether each one arrived. */
  reporting(onPosted: OnPosted) {
    return {
      emitCommandReview: (ref: string, risks: import("./command-risk").Risk[]) => this.emitCommandReview(ref, risks, onPosted),
      emitApprovalRequest: (actionId: string, kind: string, dialogText: string) => this.emitApprovalRequest(actionId, kind, dialogText, onPosted),
      emitAudit: (summary: string) => this.emitAudit(summary, onPosted),
    };
  }

  /** Mirror a chunk of terminal/agent output (base64, bounded). This is what
   * `spawn --bridge` calls after screening each stream for split tokens. */
  emitOutput(text: string): Promise<void> {
    if (!this.sessionId) return Promise.resolve();
    // Best-effort mirror never backpressures the local terminal or accumulates
    // an unbounded queue. Eight bounded chunks at most; omitted output is explicit.
    if (this.outputInFlight >= 8 || Buffer.byteLength(text, "utf8") > 128 * 1024) {
      this.droppedOutput++;
      if (!this.outputLossNotified) {
        this.outputLossNotified = true;
        try { this.options.onOutputDropped?.(); } catch { /* notification must not interrupt local output */ }
      }
      return Promise.resolve();
    }
    this.outputInFlight++;
    return this.post({ type: "output", textB64: toBase64(text) }).finally(() => { this.outputInFlight--; });
  }

  /** A mirror is not a durable transcript; local stdout/stderr remain complete. */
  getDroppedOutputCount(): number { return this.droppedOutput; }

  /** Company panel snapshot for the phone (opt-in on the relay; an older relay refuses it, which is harmless). */
  emitPanelSnapshot(snapshot: Omit<PanelSnapshotEvent, "type">): Promise<void> {
    return this.post({ type: "panel-snapshot", ...snapshot });
  }

  /** Mirror a redacted audit-ledger line. */
  emitAudit(summary: string, onPosted?: OnPosted): Promise<void> {
    return this.post({ type: "audit", summary }, onPosted);
  }

  /** Mirror a redacted agent-turn summary — never the raw transcript. */
  emitAgentTurn(summary: string): Promise<void> {
    return this.post({ type: "agent-turn", summary });
  }

  /**
   * v2: tell the phone the computer's current turn (`null`: none open). Only with receipts ON. Posted one at a time and
   * only the latest value is kept while one is on its way, so an older turn can never arrive after a newer one.
   */
  emitTurn(turnId: string | null): void {
    if (!this.options.receipts || !this.sessionId) return;
    this.turnNext = { turnId };
    if (this.turnSending) return;
    this.turnSending = true;
    this.track(async () => {
      try {
        while (this.turnNext) {
          const next = this.turnNext; this.turnNext = null;
          if (next.turnId === this.turnLast) continue;
          this.turnLast = next.turnId;
          await this.post({ type: "turn", turnId: next.turnId });
        }
      } finally { this.turnSending = false; }
    });
  }

  /** Mirror the session's lifecycle state. */
  setStatus(state: SessionEventState): Promise<void> {
    return this.post({ type: "status", state });
  }
}

function toBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  if (typeof btoa === "function") {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}
