/**
 * braavo spawn — Lane-B SAFE-SPAWN adapter.
 *
 * braavo runs the user's OWN, already-authenticated vendor CLI (claude / codex)
 * as a child process. It is a thin, opaque passthrough — NOT a re-implementation
 * of the vendor and NOT an OAuth client.
 *
 * The safety contract (enforced by construction here; documented in README):
 *   (a) NO vendor OAuth — the user must have logged in with the official binary
 *       beforehand. braavo never initiates or brokers a vendor sign-in.
 *   (b) Only the official binary (found on PATH, or at a generic bin location)
 *       is spawned as a child process, arguments passed as an array (execFile /
 *       spawn semantics) — never through a shell, so there is no injection seam.
 *   (c) stdout/stderr are an OPAQUE STREAM: we use stdio:"inherit" so the child
 *       talks straight to the terminal. braavo never captures, parses, tees, or
 *       forwards a single byte of that output — nothing to disk, telemetry, or
 *       any server. Token/identity are never extracted from the stream.
 *   (d) OAuth token/cookie files (~/.claude*, ~/.codex*, credentials, auth.json)
 *       are NEVER touched — not even read. Binary discovery deliberately looks
 *       ONLY at PATH and generic bin dirs, never inside a vendor config dir.
 *   (e) Each session runs in the user-supplied working directory (--dir, or the
 *       current cwd). braavo does NOT impose directory isolation; --dir is the
 *       documented knob.
 *   (f) Account/provider-terms responsibility is surfaced (VENDOR_SPECS.risk).
 *   (g) If the binary is absent or fails, braavo degrades gracefully by pointing
 *       at the API-key path (see VENDOR_SPECS.fallback) — it never fabricates a
 *       result or silently retries.
 *
 * exec / spawn / fs / paths are injectable so tests never touch a real binary,
 * a real keychain, or the real filesystem.
 */
import { execFileSync } from "node:child_process";
import { existsSync as fsExistsSync } from "node:fs";
import { homedir } from "node:os";
import { SpawnOutput } from "./spawn-output";
import { StringDecoder } from "node:string_decoder";
import { t } from "./locale";
import { findProgram, programFor, startProgram } from "./program";
import type { RelayBridge, BridgeHandlers } from "./relay-bridge";
import type { ReceiptOutcome } from "./relay-protocol";
import { BRAAVO_VERSION } from "./mcp";
import { controlAddress, serveRunControl, pruneRuns, RunTurns, type DeliverResult, type Outcome } from "./spawn-turns";
import { CodexAppServerAdapter, CodexAppServerClient, drivesCodexAppServer } from "./spawn-codex-adapter";
import { isCodexAppServer } from "../core/subscription-policy";
import { CODEX_OWN_HOME, codexHomeEnv, personCodexHomes, prepareCodexHome } from "../core/codex-home";

export const SPAWN_VENDORS = ["claude", "codex"] as const;
export type SpawnVendor = (typeof SPAWN_VENDORS)[number];

export function isSpawnVendor(v: string): v is SpawnVendor {
  return (SPAWN_VENDORS as readonly string[]).includes(v);
}

export interface VendorSpec {
  /** Executable name as it appears on PATH. */
  bin: string;
  /** One-line ToS-risk note (rule f). Plain text — the UI layer paints it steel. */
  risk: string;
  /** Graceful API-key fallback suggestion (rule g). */
  fallback: string;
  /** Args used only to read a version string for `spawn --list`. */
  versionArgs: string[];
}

export const VENDOR_SPECS: Record<SpawnVendor, VendorSpec> = {
  claude: {
    bin: "claude",
    risk: "Official CLI; your account and the provider terms apply.",
    fallback: 'braavo direct anthropic "<question>"',
    versionArgs: ["--version"],
  },
  codex: {
    bin: "codex",
    risk: "Official CLI; your account and the provider terms apply.",
    fallback: 'braavo direct openai "<question>"',
    versionArgs: ["--version"],
  },
};

/**
 * Generic bin locations to probe when a vendor binary is not on PATH.
 *
 * These are deliberately NOT vendor config dirs — we never look inside
 * ~/.claude or ~/.codex (rule d). `.local/bin`, homebrew, `.bun/bin` and
 * `.cargo/bin` are neutral, tool-agnostic install prefixes.
 */
export function knownPaths(vendor: SpawnVendor, home: string): string[] {
  const bin = VENDOR_SPECS[vendor].bin;
  const paths = [
    `/opt/homebrew/bin/${bin}`,
    `/usr/local/bin/${bin}`,
    `${home}/.local/bin/${bin}`,
    `${home}/.bun/bin/${bin}`,
  ];
  if (vendor === "codex") paths.push(`${home}/.cargo/bin/${bin}`);
  return paths;
}

export interface FindDeps {
  /** Resolve a binary via PATH (default: `which <bin>`). Returns undefined if absent. */
  which: (bin: string) => string | undefined;
  existsSync: (p: string) => boolean;
  home: string;
  platform: NodeJS.Platform;
}

function defaultWhich(bin: string): string | undefined {
  if (process.platform === "win32") return findProgram(bin); // Windows has no `which`
  try {
    // execFile (arg array) — no shell, so `bin` is never interpolated into a command line.
    const out = execFileSync("which", [bin], { encoding: "utf8", timeout: 3_000, maxBuffer: 64 * 1024 }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function defaultFindDeps(partial: Partial<FindDeps> = {}): FindDeps {
  return {
    which: partial.which ?? defaultWhich,
    existsSync: partial.existsSync ?? ((p) => fsExistsSync(p)),
    home: partial.home ?? homedir(),
    platform: partial.platform ?? process.platform,
  };
}

/**
 * Locate the official vendor binary: PATH first, then generic bin dirs.
 * Returns the resolved path, or undefined if not installed. Never inspects a
 * vendor config/credential directory.
 */
export function findBinary(vendor: SpawnVendor, partial: Partial<FindDeps> = {}): string | undefined {
  const deps = defaultFindDeps(partial);
  const viaPath = deps.which(VENDOR_SPECS[vendor].bin);
  if (viaPath) return viaPath;
  for (const p of knownPaths(vendor, deps.home)) {
    if (deps.platform === "win32") {
      // Only the person's own folders: on Windows anyone may make a folder such as C:\opt.
      const found = p.startsWith(`${deps.home}/`) ? findProgram(p, { exists: deps.existsSync }) : undefined;
      if (found) return found;
    } else if (deps.existsSync(p)) return p;
  }
  return undefined;
}

/** Minimal child-process surface used by spawnVendor (so tests inject a fake). */
export interface ChildLike {
  on(event: "error", cb: (err: Error) => void): void;
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export type SpawnImpl = (
  cmd: string,
  args: string[],
  opts: { stdio: "inherit"; cwd: string },
) => ChildLike;

/**
 * Spawn the resolved binary in interactive passthrough mode.
 *
 * stdio:"inherit" hands the child braavo's own stdin/stdout/stderr — the stream
 * is never captured or parsed (rule c). Args are an array (rule b: no shell,
 * no injection). Resolves with the child's exit code, which the caller propagates
 * verbatim as braavo's own exit code.
 */
export function spawnVendor(
  binPath: string,
  args: string[],
  o: { cwd?: string; spawnImpl?: SpawnImpl } = {},
): Promise<number> {
  const spawnImpl = o.spawnImpl ?? (startProgram as unknown as SpawnImpl);
  const cwd = o.cwd ?? process.cwd();
  return new Promise((resolve, reject) => {
    const child = spawnImpl(binPath, args, { stdio: "inherit", cwd });
    child.on("error", (err) => reject(err));
    // A signal-terminated child has code === null; surface that as non-zero.
    child.on("exit", (code) => resolve(code === null ? 1 : code));
  });
}

// ── Lane-B, OPT-IN: braavo spawn --bridge (companion relay TEE) ────────────
//
// Everything above (spawnVendor, the default, unchanged) stays the opaque,
// stdio:"inherit" passthrough the README's Lane-B contract mandates: braavo
// never reads a byte of the vendor's output. `--bridge` is a NARROW,
// deliberate, opt-in exception to that rule, made ONLY so a companion
// (mobile panel) can observe a spawned session remotely over the sealed
// relay control plane (relay-bridge.ts/relay-protocol.ts/relay-transport.ts)
// — the output is still never parsed for content and never written to disk;
// it is TEE'd to the terminal (the user still sees everything, unchanged)
// and, client-side redacted, to the relay. A user who never passes --bridge
// gets byte-for-byte the same opaque behavior as before this slice.

/** Minimal readable-stream surface used for the stdout/stderr TEE. */
export interface BridgedStream {
  once?(event: "end", cb: () => void): void;
  on(event: "data", cb: (chunk: Buffer | string) => void): void;
}

/** Minimal writable-stream surface used to inject a companion steer message. */
export interface BridgedWritable {
  readonly writable?: boolean;
  readonly writableNeedDrain?: boolean;
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
  readonly closed?: boolean;
  readonly errored?: Error | null;
  on?(event: "error" | "close" | "finish", listener: () => void): void;
  write(data: string, callback?: (error?: Error | null) => void): void;
}

const MAX_PENDING_STEERS = 8;
// A pipe error is emitted on stdin itself, independently of the child's
// error event. Keep one listener for the stream lifetime, even after exit:
// Node may emit EPIPE after the write callback already reported it.
type InputState = { closed: boolean; pending: Set<() => void>; close: () => void };
const inputs = new WeakMap<BridgedWritable, InputState>();
function watchInput(input: BridgedWritable): InputState {
  const existing = inputs.get(input);
  if (existing) return existing;
  const state: InputState = {
    closed: false,
    pending: new Set(),
    close() {
      if (state.closed) return;
      state.closed = true;
      for (const report of state.pending) report();
      state.pending.clear();
    },
  };
  inputs.set(input, state);
  input.on?.("error", state.close);
  input.on?.("close", state.close);
  input.on?.("finish", state.close);
  return state;
}

/** Extended child-process surface `spawnVendorBridged` needs: stdout/stderr to
 * TEE, stdin to inject steer messages into, kill() for a companion kill. */
export interface BridgedChildLike {
  /** Present on a real child: with `detached` it is also the process group id (BRA-231: a Stop signals `-pid`). */
  pid?: number;
  stdout: BridgedStream;
  stderr: BridgedStream;
  stdin: BridgedWritable;
  on(event: "error", cb: (err: Error) => void): void;
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(signal?: NodeJS.Signals | number): void;
}

export type SpawnImplBridged = (
  cmd: string,
  args: string[],
  opts: { stdio: "pipe"; cwd: string; detached?: boolean; env?: NodeJS.ProcessEnv },
) => BridgedChildLike;

/** How a Stop ends a bridged session (BRA-231): signal the child's whole process group, then SIGKILL it after the grace. */
export interface KillOptions {
  /** Signals one process (negative pid = its group). Injectable for tests; default `process.kill`. */
  killImpl?: (pid: number, signal: NodeJS.Signals) => void;
  /** SIGTERM → SIGKILL grace in ms (default 2500, as for CLI employees). */
  killGraceMs?: number;
  /** Receipts on (MOB-07): a Stop also names what it cannot undo. */
  nameHalfDone?: boolean;
}

const DEFAULT_KILL_GRACE_MS = 2_500;
/** A second Ctrl-C / signal within this window escalates to SIGKILL; later ones start over as a plain signal. */
const DOUBLE_PRESS_WINDOW_MS = 5_000;
const defaultKill = (pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); };

/** Process groups exist on POSIX only; on Windows a negative pid is an error, so the child is signalled alone (same rule as `daemon/acp.ts`). */
const hasProcessGroups = () => process.platform !== "win32";

/**
 * Send `signal` to the child's process group when it has a pid (it leads its own group), else to the child alone.
 * A group signal that fails (Windows, or a refusal) falls back to the child itself; a group that is already gone is not an error.
 */
function signalChild(child: BridgedChildLike, signal: NodeJS.Signals, killImpl: NonNullable<KillOptions["killImpl"]>): void {
  try {
    if (hasProcessGroups() && typeof child.pid === "number" && child.pid > 0) killImpl(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return; // the group is gone: nothing left to signal
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * A mutable box the spawned child is stashed into once it exists, shared
 * between `spawnVendorBridged` (which fills it in the instant the child is
 * created) and the `BridgeHandlers` built by `makeSpawnBridgeHandlers` (which
 * read it on every inbound steer/kill command). This indirection exists
 * because of an ordering constraint: `RelayBridge`'s handlers must be handed
 * to its constructor BEFORE the bridge is passed into `spawnVendorBridged`
 * and the child is spawned — so the handlers can't close directly over
 * `child`, which doesn't exist yet at handler-construction time. The box is
 * the seam: box → handlers → `new RelayBridge(transport, handlers)` →
 * `spawnVendorBridged` fills the box → commands that arrive afterward reach
 * a live child.
 */
export interface ChildRef {
  current: BridgedChildLike | null;
  /** MOB-07: set when braavo drives this child as a `codex app-server` JSON-RPC client. */
  codex?: CodexAppServerClient;
}
export function makeChildRef(): ChildRef {
  return { current: null };
}

/**
 * Build the `BridgeHandlers` for a `spawn --bridge` session.
 *
 *  - `onSteer`: writes one intact line into the vendor child's stdin.
 *    Refuses masked or malformed input and tells the companion why.
 *  - `onKill`: SIGTERMs the child — lets a companion stop a runaway session
 *    remotely.
 *  - `onApprove`/`onReject`: braavo's spawn has NO local approval gate (see
 *    relay-bridge.ts's module header — that's Desktop's concept, not
 *    braavo's). The vendor CLI (claude/codex) makes its OWN approval
 *    decisions internally, out of braavo's sight, so there is nothing local
 *    for these to resolve. A companion approve/reject arriving here is a
 *    LOGGED no-op — `onIgnored` defaults to a one-line stderr note so a
 *    founder watching the terminal knows the command landed and did
 *    nothing, rather than wondering if it silently vanished.
 */
export function makeSpawnBridgeHandlers(
  ref: ChildRef,
  onIgnored: (kind: "approve" | "reject", actionId: string) => void = (kind, actionId) => {
    process.stderr.write(
      `· ${t("Companion command {0} ignored: braavo spawn has no local approval gate (actionId {1}).", kind, actionId)}\n`,
    );
  },
  /** BRA-228: the phone is told too (a redacted audit line), so an ignored approval is never silent there. */
  tellPhone?: (text: string) => void,
  kill: KillOptions = {},
  feedbackSession?: () => string | null,
  /** MOB-07: run/turn identity and operation record. Without it the handlers behave exactly as before. */
  turns?: RunTurns,
): BridgeHandlers {
  const killImpl = kill.killImpl ?? defaultKill;
  const ignored = (kind: "approve" | "reject", actionId: string) => {
    onIgnored(kind, actionId);
    try { tellPhone?.(t("Companion command {0} ignored: braavo spawn has no local approval gate (actionId {1}).", kind, actionId)); } catch { /* best effort */ }
  };
  const deliver = (message: string): Promise<DeliverResult> => {
      // The relay replaces sensitive spans with «redacted». Never execute that
      // substitute, flatten controls into spaces, or let UTF-8 encoding replace
      // a lone surrogate. The audit must not include any part of the message.
      if (message.includes("«redacted»") || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(message)) {
        try { tellPhone?.(t("Steer refused. Send one line without redactions or control characters.")); } catch { /* best effort */ }
        return Promise.resolve(message.includes("«redacted»") ? "redacted" : "refused");
      }
      if (!message.trim()) return Promise.resolve("refused");
      const session = feedbackSession?.();
      let finish: (r: DeliverResult) => void = () => undefined;
      const outcome = new Promise<DeliverResult>((resolve) => { finish = resolve; });
      const report = () => {
        finish("failed");
        if (feedbackSession && (!session || session !== feedbackSession())) return;
        try { tellPhone?.(t("Steer delivery could not be confirmed. Check the session.")); } catch { /* best effort */ }
      };
      const input = ref.current?.stdin;
      if (!input) { report(); return outcome; }
      const state = watchInput(input);
      if (state.closed || input.writable === false || input.destroyed || input.closed || input.writableEnded || input.errored) {
        state.close();
        report();
        return outcome;
      }
      // Keep both the stdin buffer and the callback set bounded. Backpressure
      // refuses this line only. A fresh command may try again after drain.
      if (input.writableNeedDrain || state.pending.size >= MAX_PENDING_STEERS) { report(); return outcome; }
      state.pending.add(report);
      const confirm = (result: DeliverResult) => {
        if (!state.pending.delete(report)) return;
        finish(result);
        if (session && session === feedbackSession?.()) {
          try { tellPhone?.(t("Queued on session input. Execution is not confirmed.")); } catch { /* best effort */ }
        }
      };
      const codex = ref.codex;
      if (codex) {
        // JSON-RPC: a bare text line must never enter this stream
        void codex.deliver(message).then((result) => {
          if (typeof result === "object") {
            // given up on meanwhile (input closed by a Stop): the turn did start, so it is still recorded
            if (!state.pending.has(report)) turns?.report({ kind: "turn", id: result.providerTurnId, source: "codex-app-server-turn-id" });
            confirm(result);
            return;
          }
          if (!state.pending.delete(report)) return;
          finish(result); // first: report() below would settle it as "failed"
          if (result !== "stale" && result !== "busy") report(); // onSteer tells the phone about these two
        });
        return outcome;
      }
      try {
        // A false return means backpressure. Only the callback confirms a
        // write, and a partially written line must never be retried.
        input.write(`${message}\n`, error => {
          if (error) state.close();
          if (!error) confirm("written");
        });
      } catch { state.close(); }
      return outcome;
  };
  const stopChild = (): "signalled" | "no_child" => {
      // BRA-231 hard Stop: SIGTERM to the whole group now, SIGKILL of the group after the grace. A leader that left on
      // SIGTERM may have left a grandchild behind, so the group is swept even then; the phone is told "forced" only
      // when the session itself was still alive.
      const child = ref.current;
      if (!child) return "no_child";
      // codex app-server: ask it to interrupt the active turn first (never waited for)
      ref.codex?.interrupt();
      // Refuse new instructions during the grace period, but keep the
      // child reference so an unresponsive group can still be stopped.
      if (child.stdin) watchInput(child.stdin).close();
      signalChild(child, "SIGTERM", killImpl);
      try {
        tellPhone?.(t("Stopped from the phone: the session is being ended.") +
          (kill.nameHalfDone ? " " + t("Work in progress may be half done. What it already changed on the computer stays: check it there.") : ""));
      } catch { /* best effort */ }
      const timer = setTimeout(() => {
        // A leader that already left had its group swept at exit (spawnVendorBridged): signalling the pid again could hit a reused one.
        if (ref.current !== child) return;
        signalChild(child, "SIGKILL", killImpl);
        try { tellPhone?.(t("The session did not end on its own and was ended by force.")); } catch { /* best effort */ }
      }, kill.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
      timer.unref?.();
      return "signalled";
  };
  turns?.bind({ deliver, stop: stopChild });
  return {
    ...(turns ? { currentTurnId: () => (turns.state === "ended" ? null : turns.currentTurnId) } : {}),
    onSteer(message: string, opts?: { turnId?: string; stillAllowed?: () => Promise<boolean> }) {
      if (!turns) { void deliver(message); return; }
      return turns.steer(message, { expectedTurnId: opts?.turnId, stillAllowed: opts?.stillAllowed }).then((r) => {
        // A line the record refuses (run stopping or ended, queue busy, stale) is told to the phone like an unconfirmed write.
        if (r.outcome === "refused_not_running" || r.outcome === "refused_busy" || r.outcome === "refused_stale_turn" || r.outcome === "refused_expired") {
          try { tellPhone?.(t("Steer delivery could not be confirmed. Check the session.")); } catch { /* best effort */ }
        }
        return receiptOutcome(r.outcome);
      }, () => undefined);
    },
    async onApprove(actionId: string) {
      ignored("approve", actionId);
    },
    async onReject(actionId: string) {
      ignored("reject", actionId);
    },
    async onKill() {
      if (turns) return receiptOutcome(turns.stop().outcome);
      stopChild();
    },
  };
}

/** The run record's outcome in the words of a relay v2 receipt (`accepted` here is a Stop that was signalled). */
function receiptOutcome(outcome: Outcome): ReceiptOutcome | undefined {
  switch (outcome) {
    case "accepted": return "signalled";
    case "refused_expired": return "refused_stale_turn";
    case "written": case "write_failed": case "refused_stale_turn": case "refused_not_running": case "refused_busy": case "refused_invalid":
    case "refused_redacted": case "refused_settings": case "refused_not_steerable": case "refused_program": return outcome;
    default: return undefined;
  }
}

export interface SpawnVendorBridgedOptions {
  cwd?: string;
  /** Registered with the relay as the session label (e.g. the vendor name) —
   * shown to the companion so a founder can tell sessions apart. */
  label?: string;
  /** Constructed by the CALLER — `new RelayBridge(transport, handlers)` where
   * `handlers` came from `makeSpawnBridgeHandlers(childRef)` using the SAME
   * `childRef` passed below (see ChildRef's doc comment for why the split). */
  bridge: RelayBridge;
  childRef: ChildRef;
  /** Injectable for tests; defaults to a real `child_process.spawn` with
   * `stdio:"pipe"` (required for the TEE — unlike spawnVendor's "inherit"). */
  spawnImpl?: SpawnImplBridged;
  /** Injectable for tests: how a terminal signal is forwarded to the child's group (default `process.kill`). */
  killImpl?: KillOptions["killImpl"];
  /** MOB-07: the run's identity and operation record (the same one given to `makeSpawnBridgeHandlers`). */
  turns?: RunTurns;
  /** Where the control socket lives (default: the run record's own directory; none when the record is memory only). */
  runsDir?: string;
  /** MOB-07 relay v2 (BRAAVO_RELAY_RECEIPTS=1): post turn events and drive `codex app-server`. Default off. */
  receipts?: boolean;
}

/**
 * Spawn the resolved binary in OPT-IN piped mode (`braavo spawn --bridge`).
 * stdout/stderr are TEE'd to BOTH the terminal (`process.stdout`/`stderr` —
 * the user still sees everything live, unchanged from the default) AND the
 * relay bridge (`bridge.emitOutput`, pattern-redacted and bounded — see
 * relay-protocol.ts). This piped mode does not forward local stdin or provide
 * a PTY; only a companion `steer` writes into child stdin (see
 * makeSpawnBridgeHandlers). Interactive local vendor prompts remain unverified.
 *
 * A relay outage must never block or kill the user's vendor CLI session —
 * matches every other best-effort-mirror boundary in this feature
 * (relay-bridge.ts, relay-transport.ts): `bridge.start()`/`setStatus()`
 * failures are caught and logged, never thrown, and the child keeps running
 * companion-less rather than not running at all. Registration happens
 * CONCURRENTLY with spawning the child (not awaited beforehand) so a slow or
 * unreachable relay cannot delay launching the vendor CLI itself — the
 * bridge invalidates a pending registration if the child exits first. A late
 * registration mirrors "ended" without opening a command subscription.
 */
export function spawnVendorBridged(
  binPath: string,
  args: string[],
  o: SpawnVendorBridgedOptions,
): Promise<number> {
  const spawnImpl = o.spawnImpl ?? (startProgram as unknown as SpawnImplBridged);
  const cwd = o.cwd ?? process.cwd();
  const { bridge, childRef } = o;

  return new Promise((resolve, reject) => {
    // BRA-231: the child leads its own process group so a Stop can end it AND everything it started (a group signal
    // can then never hit braavo itself). It left braavo's terminal group, so Ctrl-C / hangup are forwarded below.
    // Windows has no process groups (and `detached` there means a separate console), so the child stays attached and is signalled alone.
    const turns = o.turns;
    const runsDir = o.runsDir ?? turns?.stateDir ?? null;
    // The child learns its run id and control address, so an official hook (or the program itself) can report its own ids.
    const env = turns && runsDir ? { ...process.env, BRAAVO_RUN_ID: turns.runId, BRAAVO_RUN_CONTROL: controlAddress(runsDir, turns.runId) } : undefined;
    // Old ended run records are pruned in passing (never this run, never a running one); best effort. BEFORE the child
    // starts: with very many records this takes long, and a start hook that runs before the control socket exists is lost.
    if (turns && runsDir) { try { pruneRuns(runsDir, { keepRunId: turns.runId }); } catch { /* best effort */ } }
    const child = spawnImpl(binPath, args, { stdio: "pipe", cwd, detached: hasProcessGroups(), ...(env ? { env } : {}) });
    let control: { close(): void } | undefined;
    if (turns) {
      turns.setPid(child.pid);
      turns.launch();
      // The record and the control channel are best effort: they never block or end the user's session.
      if (runsDir) void serveRunControl(turns, runsDir).then((c) => { if (turns.state === "ended") c.close(); else control = c; }, () => undefined);
    }
    const input = child.stdin && watchInput(child.stdin);
    childRef.current = child;
    // MOB-07: with relay v2 on, braavo is the JSON-RPC client of `codex app-server` (nothing else initializes it).
    const codex = o.receipts && turns && turns.program === "codex" && child.stdin && drivesCodexAppServer(args)
      ? new CodexAppServerClient({
        write: (line) => {
          if (input?.closed || child.stdin.destroyed || child.stdin.writableEnded) return false;
          child.stdin.write(line, (error) => { if (error) input?.close(); });
          return true;
        },
        cwd, version: BRAAVO_VERSION,
        onThread: (id) => { turns.report({ kind: "session", id, source: "codex-app-server-thread-id" }); },
        onTurnStarted: (id) => { turns.report({ kind: "turn", id, source: "codex-app-server-turn-id" }); },
        onTurnEnded: (id) => { turns.providerTurnEnded(id); },
        onSetupFailed: (unconfirmed) => {
          const why = unconfirmed
            ? t("The codex app-server did not confirm the restricted settings ({0}). Every instruction is refused.", unconfirmed.join(", "))
            : t("The codex app-server session could not be started. Instructions cannot be delivered.");
          process.stderr.write(`· ${why}\n`);
        },
      })
      : undefined;
    childRef.codex = codex;
    const killImpl = o.killImpl ?? defaultKill;
    const forwarded: Array<[NodeJS.Signals, () => void]> = [];
    const signals: NodeJS.Signals[] = hasProcessGroups() ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] : ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const sig of signals) {
      let seen = 0; let last = 0;
      const forward = () => {
        // A second press within a few seconds ends it for good; one an hour later is a plain signal again.
        const at = Date.now();
        seen = at - last > DOUBLE_PRESS_WINDOW_MS ? 1 : seen + 1; last = at;
        signalChild(child, seen > 1 ? "SIGKILL" : sig, killImpl);
      };
      process.on(sig, forward);
      forwarded.push([sig, forward]);
    }
    // braavo leaving by any other road (process.exit, an uncaught error) must not orphan the vendor CLI: the group is swept
    // synchronously. SIGKILL of braavo itself cannot be caught — the vendor CLI may then outlive it (documented limit).
    let childGone = false;
    const sweepOnExit = () => { if (!childGone) signalChild(child, "SIGKILL", killImpl); };
    process.on("exit", sweepOnExit);
    const unforward = () => {
      for (const [sig, fn] of forwarded) process.off(sig, fn);
      forwarded.length = 0;
      childGone = true; process.off("exit", sweepOnExit);
    };

    // Each stream gets its OWN StringDecoder so a multibyte UTF-8 char split
    // across chunk boundaries isn't corrupted (the decoder holds the partial
    // bytes until the rest arrives) — the relay mirror and its redaction always
    // see complete text. The terminal gets the RAW chunk (perfect fidelity,
    // byte-for-byte the same as the default passthrough).
    // MOB-07 b: for `codex app-server` the official thread and Turn ids are read from a COPY of stdout (the terminal and relay
    // mirror are unchanged); only ids are kept. RunTurns accepts them for program `codex` only, with the documented source.
    const idReader = !codex && turns && turns.program === "codex" && isCodexAppServer(args)
      ? new CodexAppServerAdapter((r) => { turns.report({ kind: r.kind, id: r.id, source: r.source }); })
      : undefined;
    const tee = (input: BridgedStream, out: NodeJS.WritableStream, ids?: { feed(text: string): void }) => {
      const idDecoder = new StringDecoder("utf8");
      const decoder = new StringDecoder("utf8");
      const mirror = new SpawnOutput();
      let owner: string | null = null;
      let skipContinuation = false;
      const forward = (chunk?: Buffer | string) => {
        const session = bridge.getSessionId();
        // An incomplete UTF-8 sequence belongs to the old session. Also
        // omit its continuation bytes, which could complete an invisible
        // character in the middle of a token. Do not insert a delimiter.
        if (owner !== session && decoder.end()) skipContinuation = true;
        owner = session;
        if (skipContinuation && Buffer.isBuffer(chunk)) {
          let start = 0;
          while (start < chunk.length && (chunk[start] & 0xc0) === 0x80) start++;
          if (start === chunk.length) return;
          chunk = chunk.subarray(start);
        }
        skipContinuation = false;
        const text = chunk === undefined ? decoder.end() : typeof chunk === "string" ? chunk : decoder.write(chunk);
        const safe = mirror.read(text, session, chunk === undefined);
        if (safe) void bridge.emitOutput(safe);
      };
      input.on("data", (chunk) => {
        out.write(chunk);
        if (ids) { try { ids.feed(typeof chunk === "string" ? chunk : idDecoder.write(chunk)); } catch { /* never affects the output */ } }
        forward(chunk);
      });
      // Exit can precede EOF. Only a real stream end proves a trailing word
      // complete. Never flush ambiguous partial output on a timer or exit.
      input.once?.("end", () => forward());
    };
    tee(child.stdout, process.stdout, codex ?? idReader);
    tee(child.stderr, process.stderr);
    codex?.start();

    void (async () => {
      try {
        await bridge.start({ surface: "cli", label: o.label, cwd });
        await bridge.setStatus("running");
        if (o.receipts) turns?.watchTurn((turnId) => bridge.emitTurn(turnId));
      } catch {
        // Best-effort mirror — see the doc comment above. The vendor CLI
        // keeps running whether or not the companion relay is reachable.
        process.stderr.write(`· ${t("Companion relay unreachable; spawn continues without it.")}\n`);
      }
    })();

    child.on("error", (err) => {
      childRef.current = null; // a late steer/kill must not touch a dead child
      input?.close(); codex?.close(); childRef.codex = undefined;
      turns?.exit(null); control?.close();
      unforward();
      void bridge.stop().catch(() => {});
      reject(err);
    });
    // A signal-terminated child has code === null; surface that as non-zero,
    // matching spawnVendor. bridge.stop() itself unsubscribes immediately and
    // mirrors status:"ended" (see relay-bridge.ts) — no separate setStatus
    // call is needed here.
    child.on("exit", (code) => {
      childRef.current = null; // a late steer/kill must not touch a dead child
      input?.close(); codex?.close(); childRef.codex = undefined;
      turns?.exit(code); control?.close();
      // The leader is gone, but something it started may not be (it ignored SIGTERM): sweep the group NOW. braavo exits as soon as
      // the promise resolves, so a timer would never fire. A group with no members left answers ESRCH, which is swallowed.
      if (hasProcessGroups()) signalChild(child, "SIGKILL", killImpl);
      unforward();
      void (async () => {
        try {
          await bridge.stop();
        } finally {
          resolve(code === null ? 1 : code);
        }
      })();
    });
  });
}

export interface VendorStatus {
  vendor: SpawnVendor;
  installed: boolean;
  path?: string;
  /** Version string if the binary reported one; absence does NOT mean "not installed". */
  version?: string;
  risk: string;
}

export interface ProbeDeps extends Partial<FindDeps> {
  /** Read a version line from the binary (default: `execFile <path> --version`). */
  runVersion?: (path: string, args: string[]) => string;
}

function defaultRunVersion(path: string, args: string[]): string {
  const program = programFor(path, args);
  return execFileSync(program.command, program.args, { encoding: "utf8" }).trim();
}

/** MAL-10: codex writes into its home even for `--version`, so this look uses the own home too (none usable: no version). */
function codexVersion(path: string, args: string[]): string {
  const own = prepareCodexHome(CODEX_OWN_HOME, personCodexHomes());
  if (own.problem !== undefined) return "";
  const program = programFor(path, args);
  return execFileSync(program.command, program.args, { encoding: "utf8", env: { ...process.env, ...codexHomeEnv(own.home) } }).trim();
}

/**
 * Report whether a vendor CLI is installed — and its version if it volunteers
 * one. This intentionally reports ONLY installed-or-not: it never probes login
 * state, because doing so would require reading token/cookie files (rule d).
 */
export function probeVendor(vendor: SpawnVendor, deps: ProbeDeps = {}): VendorStatus {
  const spec = VENDOR_SPECS[vendor];
  const path = findBinary(vendor, deps);
  if (!path) return { vendor, installed: false, risk: spec.risk };
  const runVersion = deps.runVersion ?? (vendor === "codex" ? codexVersion : defaultRunVersion);
  let version: string | undefined;
  try {
    const v = runVersion(path, spec.versionArgs);
    version = v || undefined;
  } catch {
    /* binary present but --version unsupported/failed; still installed */
  }
  return { vendor, installed: true, path, version, risk: spec.risk };
}
