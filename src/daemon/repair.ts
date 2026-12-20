import { repairStore } from "./repair-state";
import { checkSpendPolicy, decideTurn, enforcedBudget, micro, type RepairSpendPolicy, type SpendStop } from "./repair-spend";
import { randomUUID } from "node:crypto";
import type { StreamEvent } from "../core/providers";
import { runCoder, type CoderOptions, type FileChange } from "./coder";
import { pinDirectory } from "./turn-rewind";
import { realpathSync } from "node:fs";

export interface PullSnapshot {
  pull: string;
  eventId?: string;
  review: "clear" | "comment" | "unknown";
  merge: "clean" | "conflict" | "unknown";
  open: boolean;
  head: string;
  checkedHead: string;
  checks: "failed" | "pending" | "passed";
}

interface Options extends Pick<CoderOptions, "root" | "checkpointDir" | "sandbox"> {
  pull: string;
  read(): PullSnapshot;
  /** Local change notifications only, including while waiting for approval. */
  subscribe(listener: () => void): () => void;
  approve(change: FileChange, signal: AbortSignal): Promise<boolean>;
  signal: AbortSignal;
  maxRounds: number;
  maxTurns: number;
  /** Absent means local models: no provider is reached and nothing is metered. */
  spend?: RepairSpendPolicy;
}

// Internal simulation only. The actual coder, approvals and undo journal run
// in one designated checkout. No provider, shell, web, GitHub or spend grant.
export function repairSession({ root, checkpointDir, sandbox, pull, read, subscribe, approve, signal, maxRounds, maxTurns, spend = { route: "local" } }: Options) {
  checkSpendPolicy(spend);
  spend = Object.freeze({ ...spend });
  const budget = enforcedBudget(spend);
  for (const n of [maxRounds, maxTurns]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) throw new Error("Invalid repair limit");
  }
  if (!pull.trim() || !signal || typeof approve !== "function") throw new Error("Invalid repair scope");
  // Platform-key spend is OFF: nothing below (directories, state) may be touched.
  if (spend.route === "platform") return async (_script: readonly (readonly StreamEvent[])[]) =>
    ({ reason: "platform_spend_off", rounds: 0, turns: 0, verification: "unverified" as const });
  root = realpathSync(root);
  const checkRoot = pinDirectory(root);
  const acquire = repairStore(checkpointDir, root, pull);
  checkpointDir = realpathSync(checkpointDir);
  let rounds = 0;
  let turns = 0;
  let busy = false;
  const report = (reason: string) => ({ reason, rounds, turns, verification: "unverified" as const });

  return async (script: readonly (readonly StreamEvent[])[]) => {
    // Platform-key spend is OFF: refuse before touching state, a claim or a turn.
    if (spend.route === "platform") return report("platform_spend_off");
    if (busy) return report("busy");
    const controller = new AbortController();
    const abort = AbortSignal.any([signal, controller.signal]);
    const store = acquire();
    if (!store) return report("busy");
    busy = true;
    let unsubscribe: (() => void) | undefined;
    let retainedEdits = 0;
    let handoff: "resolve_conflict" | "review_comment" | "refresh_status" | undefined;
    let spendStop: SpendStop | undefined;
    const stop = () => spendStop ? report(spendStop) : handoff ? { ...report("handoff"), handoff, retainedEdits } : report("stopped");
    const inspect = (s: PullSnapshot) => {
      // Never copy comment text or conflict paths into prompts or reports.
      if (s.merge === "conflict") handoff = "resolve_conflict";
      else if (s.review === "comment") handoff = "review_comment";
      else if (s.review !== "clear" || s.merge !== "clean") handoff = "refresh_status";
      if (handoff) controller.abort();
    };
    try {
      if (abort.aborted) return report("stopped");

      const counts = store.counts();
      rounds = counts?.attempts ?? 0;
      turns = counts?.used ?? 0;
      let snapshot: PullSnapshot;
      try { snapshot = read(); }
      catch { handoff = "refresh_status"; return stop(); }
      const { head, eventId } = snapshot;
      if (eventId !== undefined && (typeof eventId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(eventId))) return report("checks_required");
      const matches = (s: PullSnapshot) => s.pull === pull && s.open === true && s.head === head;
      if (typeof head !== "string" || !/^[a-f0-9]{1,64}$/.test(head) || !matches(snapshot)) return report("checks_required");

      inspect(snapshot);
      if (abort.aborted) return stop();
      if (snapshot.checkedHead !== head || snapshot.checks !== "failed") return report("checks_required");
      const refresh = () => {
        if (abort.aborted) return;
        try {
          checkRoot();
          store.pin();
          let latest: PullSnapshot;
          try { latest = read(); }
          catch { handoff = "refresh_status"; controller.abort(); return; }
          if (!matches(latest)) controller.abort();
          else {
            inspect(latest);
            if (latest.eventId !== eventId || latest.checkedHead !== head || latest.checks !== "failed") controller.abort();
          }
          store.pin();
          checkRoot();
        } catch { controller.abort(); }
      };
      try { unsubscribe = subscribe(refresh); }
      catch { handoff = "refresh_status"; return stop(); }
      const check = () => {
        refresh();
        abort.throwIfAborted();
      };
      check();
      const limits = store.load(maxRounds, maxTurns);
      rounds = limits.attempts;
      turns = limits.used;
      if (rounds >= limits.rounds) return report("repair_limit");
      if (turns >= limits.turns) return report("turn_limit");
      // Budget before the attempt is claimed: a round that cannot afford one turn does not start.
      const ledger = store.spend(budget);
      const first = decideTurn(spend, ledger.budget, ledger.spent);
      if (!first.ok) return report(first.reason);
      if (!store.claim(head, eventId)) return report("duplicate");
      rounds++;
      let index = 0;
      const result = await runCoder({
        root, checkpointDir, sandbox, sessionId: randomUUID(), signal: abort,
        task: "Propose a local repair for the failed checks.", maxTurns: limits.turns - turns,
        call: { ok: true, async *stream() {
          check();
          const now = store.spend(budget);
          const next = decideTurn(spend, now.budget, now.spent);
          if (!next.ok || (next.hold > 0 && !store.hold(next.hold, now.budget))) {
            spendStop = next.ok ? "budget_used" : next.reason;
            controller.abort();
            return;
          }
          store.debit();
          turns++;
          const events = script[index++];
          if (!events) { controller.abort(); return; }
          // One turn is settled once, from its last usage report (never per event).
          let last: Extract<StreamEvent, { type: "usage" }> | undefined;
          try {
            for (const event of events) {
              if (event.type === "usage") last = event;
              yield event;
            }
          } finally {
            if (last && spend.route === "customer" && spend.settleMicroUsd && now.budget !== null) {
              const actual = spend.settleMicroUsd(last.inputTokens, last.outputTokens);
              if (actual !== null && micro(actual)) store.overrun(actual - next.hold);
            }
          }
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
        onEvent: event => { if (event.type === "change" && event.applied) retainedEdits++; },
      });
      check();
      if (result.stopReason === "sandbox_unavailable") return report("sandbox_unavailable");
      if (spendStop) return report(spendStop);
      return report(turns >= limits.turns ? "turn_limit" : "unverified");
    } catch (error) {
      if (abort.aborted) return stop();
      throw error;
    } finally {
      try { unsubscribe?.(); }
      finally { busy = false; store.close(); }
    }
  };
}
