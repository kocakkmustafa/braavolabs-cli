import { randomUUID } from "node:crypto";
import type { StreamEvent } from "../core/providers";
import { runCoder, type CoderOptions, type FileChange } from "./coder";
import { pinDirectory } from "./turn-rewind";
import { realpathSync } from "node:fs";

export interface PullSnapshot {
  pull: string;
  open: boolean;
  head: string;
  checkedHead: string;
  checks: "failed" | "pending" | "passed";
}

interface Options extends Pick<CoderOptions, "root" | "checkpointDir" | "sandbox"> {
  pull: string;
  read(): PullSnapshot;
  approve(change: FileChange, signal: AbortSignal): Promise<boolean>;
  signal: AbortSignal;
  maxRounds: number;
  maxTurns: number;
}

// Internal simulation only. The actual coder, approvals and undo journal run
// in one designated checkout. No provider, shell, web, GitHub or spend grant.
export function repairSession({ root, checkpointDir, sandbox, pull, read, approve, signal, maxRounds, maxTurns }: Options) {
  for (const n of [maxRounds, maxTurns]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) throw new Error("Invalid repair limit");
  }
  if (!pull.trim() || !signal || typeof approve !== "function") throw new Error("Invalid repair scope");
  root = realpathSync(root);
  const checkRoot = pinDirectory(root);
  const attempted = new Set<string>();
  let turns = 0;
  let busy = false;
  const report = (reason: string) => ({ reason, rounds: attempted.size, turns, verification: "unverified" as const });

  return async (script: readonly (readonly StreamEvent[])[]) => {
    if (busy) return report("busy");
    busy = true;
    const controller = new AbortController();
    const abort = AbortSignal.any([signal, controller.signal]);
    try {
      if (abort.aborted) return report("stopped");
      if (attempted.size >= maxRounds) return report("repair_limit");
      if (turns >= maxTurns) return report("turn_limit");
      const snapshot = read();
      const { head } = snapshot;
      const matches = (s: PullSnapshot) => s.pull === pull && s.open === true && s.head === head &&
        s.checkedHead === head && s.checks === "failed";
      if (typeof head !== "string" || !head.trim() || !matches(snapshot)) return report("checks_required");
      if (attempted.has(head)) return report("duplicate");
      const check = () => {
        abort.throwIfAborted();
        try {
          checkRoot();
          if (!matches(read())) controller.abort();
        } catch { controller.abort(); }
        abort.throwIfAborted();
      };
      check();
      attempted.add(head);
      let index = 0;
      const result = await runCoder({
        root, checkpointDir, sandbox, sessionId: randomUUID(), signal: abort,
        task: "Propose a local repair for the failed checks.", maxTurns: maxTurns - turns,
        call: { ok: true, async *stream() {
          check();
          turns++;
          const events = script[index++];
          if (!events) { controller.abort(); return; }
          yield* events;
        } },
        approve: async change => {
          check();
          let cancel!: () => void;
          const cancelled = new Promise<false>(resolve => { cancel = () => resolve(false); });
          abort.addEventListener("abort", cancel, { once: true });
          try {
            const accepted = await Promise.race([cancelled, approve({ ...change }, abort)]);
            check();
            if (accepted !== true) controller.abort();
            return accepted === true;
          } catch {
            // The coder normally treats tool errors as recoverable. A lost
            // approval must instead terminate the entire repair attempt.
            controller.abort();
            return false;
          } finally {
            abort.removeEventListener("abort", cancel);
          }
        },
        checkRepair: check,
      });
      check();
      if (result.stopReason === "sandbox_unavailable") return report("sandbox_unavailable");
      return report(turns >= maxTurns ? "turn_limit" : "unverified");
    } catch (error) {
      if (abort.aborted) return report("stopped");
      throw error;
    } finally {
      busy = false;
    }
  };
}
