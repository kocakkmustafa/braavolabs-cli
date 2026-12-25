import type { DaemonStore } from "./store";
import type { ApprovalCenter } from "./workers";
import { t } from "../forge/locale";

/**
 * Hard Stop (BRA-231, MOB-07/BIL-06). Every run that can touch the computer or spend a model call (a task, a CLI
 * employee's turn; later goals and routines) registers here and gets an AbortSignal; Stop aborts them all.
 *
 * `isStopped` is the persistent stop gate (`DaemonStore.stoppedAt`): a run that registers after the gate closed
 * is aborted from the start, so there is no window between "check the gate" and "register" in which work can slip in.
 */
export interface RegisteredRun { signal: AbortSignal; end(): void }

/** Why a run was aborted, when it was no Stop of a person: this program ended. */
export const PROGRAM_ENDED = Symbol("program ended");

export class RunRegistry {
  private runs = new Map<symbol, { kind: string; taskId?: string; ac: AbortController }>();

  constructor(private readonly isStopped: () => boolean = () => false) {}

  register(kind: string, taskId?: string): RegisteredRun {
    const ac = new AbortController();
    const key = Symbol(kind);
    if (this.isStopped()) { ac.abort(); return { signal: ac.signal, end() {} }; }
    this.runs.set(key, { kind, taskId, ac });
    return { signal: ac.signal, end: () => { this.runs.delete(key); } };
  }

  /** Aborts every registered run; returns how many were aborted. They remove themselves when they finish. */
  stopAll(): number {
    let n = 0;
    for (const run of this.runs.values()) if (!run.ac.signal.aborted) { run.ac.abort(); n += 1; }
    return n;
  }

  /**
   * Aborts the run(s) of one task (cancelling a RUNNING task). Returns how many runs of that task are stopping,
   * including ones already aborting: pressing Stop twice is not an error (a run still winds down for a few seconds).
   * `why` is the abort reason of a run that is not stopping yet: without one it is a person's Stop.
   */
  stopTask(taskId: string, why?: typeof PROGRAM_ENDED): number {
    let n = 0;
    for (const run of this.runs.values()) if (run.taskId === taskId) { if (!run.ac.signal.aborted) run.ac.abort(why); n += 1; }
    return n;
  }

  get size(): number { return this.runs.size; }
}

/** `gateError` is set when the gate could not be written: runs and approvals were still stopped, but new work is NOT blocked. */
export interface StopResult { stopped: true; stoppedAt: string | null; runs: number; approvals: number; gateError?: string }

/**
 * Stop everything: close the persistent gate FIRST (nothing new can start, not even in the middle of this call),
 * then abort every run and reject every waiting approval. Idempotent: a second call finds nothing left.
 * Starting again needs the explicit `DaemonStore.clearStopped` (resume); a restart does not reopen the gate.
 */
export function stopEverything(d: { store: DaemonStore; runs: RunRegistry; approvals?: ApprovalCenter }, by: string): StopResult {
  // A gate that cannot be written (disk full, locked file) must not turn Stop into "nothing stopped": end the work anyway
  // and say so, so the caller can warn that new work is not blocked.
  let stoppedAt: string | null = null; let gateError: string | undefined;
  try { stoppedAt = d.store.stoppedAt() ?? d.store.setStopped(by); }
  catch (error) { gateError = (error instanceof Error ? error.message : String(error)).slice(0, 200); }
  const runs = d.runs.stopAll();
  const approvals = d.approvals?.cancelAll(undefined, "stop") ?? 0;
  return { stopped: true, stoppedAt, runs, approvals, ...(gateError ? { gateError } : {}) };
}

/**
 * The one line the phone is told after a Stop. A gate that could not be saved is a WARNING (the work was stopped, new
 * work is NOT blocked), as the HTTP answer already says (503); never a plain "stopped". The error text (it can hold a
 * file path) stays on the computer.
 */
export function stopAuditText(r: StopResult): string {
  return r.gateError
    ? t("WARNING Stopped on this computer: {0} running, {1} approvals cancelled, but new work is NOT blocked (the stop could not be saved). Press Stop again.", r.runs, r.approvals)
    : t("Stopped on this computer: {0} running, {1} approvals cancelled.", r.runs, r.approvals);
}
