import { repairStore } from "./repair-state";
import { BudgetUnknownSpend, checkCompanyBudget, checkSpendPolicy, settledCost, turnHold, type CompanyBudget, type RepairRequest, type RepairSpendPolicy, type SpendStop } from "./repair-spend";
import { repairLedger } from "./repair-ledger";
import { randomUUID } from "node:crypto";
import type { StreamEvent } from "../core/providers";
import { runCoder, type CoderOptions, type FileChange } from "./coder";
import { pinDirectory } from "./turn-rewind";
import { waitWithAbort } from "../forge/request-scope";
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
  /** Shared folder of the spend counter, the same for every checkpoint folder. Required for a customer route. */
  spendDir?: string;
  /** Told right before the model call which charge of the counter it is (repair-usage.ts). */
  onCharge?(id: string): void;
  /**
   * The customer's budget on the platform (repair-budget.ts), read again before every turn. A failure
   * stops the repair. A customer route must pass it, or null to say that no company is involved.
   */
  companyBudget?: ((signal: AbortSignal) => Promise<CompanyBudget>) | null;
  /**
   * Asked only when a larger pull request budget was passed and the stored one
   * stops the next turn. Only `true` raises it, to exactly this amount. The
   * company budget is raised by an admin on the platform, never here.
   */
  approveRaise?(raise: { pull: string; fromMicroUsd: number; toMicroUsd: number; spentMicroUsd: number }, signal: AbortSignal): Promise<boolean>;
  /** One named piece of work (repair-command.ts). Absent: failed checks only; a remark or a conflict hands off. */
  work?: RepairWork;
  /** Names the undo journal of the round. */
  sessionId?: string;
  onEvent?: CoderOptions["onEvent"];
}

export interface RepairWork {
  /** What this round answers; one key gets one round, also after a restart. */
  key: string;
  /** The task for the agent. Text from outside must already be fenced as data in it. */
  task: string;
  /** The pull request still needs exactly this work. Asked with every change and before every effect. */
  current(snapshot: PullSnapshot): boolean;
}

// The actual coder, approvals and undo journal run in one designated checkout.
// Scripted simulation unless the policy carries a model call (braavo repair).
// No shell, web or GitHub grant.
export function repairSession({ root, checkpointDir, sandbox, pull, read, subscribe, approve, signal, maxRounds, maxTurns, spend = { route: "local" }, spendDir, onCharge, companyBudget, approveRaise, work, sessionId, onEvent }: Options) {
  checkSpendPolicy(spend);
  spend = Object.freeze({ ...spend });
  for (const n of [maxRounds, maxTurns]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) throw new Error("Invalid repair limit");
  }
  if (work && (!work.key || !work.task.trim())) throw new Error("Invalid repair scope");
  if (!pull.trim() || !signal || typeof approve !== "function") throw new Error("Invalid repair scope");
  // Platform-key spend is OFF: nothing below (directories, state) may be touched.
  if (spend.route === "platform") return async (_script?: readonly (readonly StreamEvent[])[]) =>
    ({ reason: "platform_spend_off", rounds: 0, turns: 0, verification: "unverified" as const });
  if (spend.route === "customer" && (!spendDir || companyBudget === undefined)) throw new Error("Invalid repair scope");
  root = realpathSync(root);
  const checkRoot = pinDirectory(root);
  const acquire = repairStore(checkpointDir, root, pull);
  checkpointDir = realpathSync(checkpointDir);
  const ledger = spend.route === "customer" ? repairLedger(spendDir!, root, pull) : undefined;
  let rounds = 0;
  let turns = 0;
  let busy = false;
  let retainedEdits = 0;
  const report = (reason: string) => ({ reason, rounds, turns, verification: "unverified" as const, ...(work ? { retainedEdits } : {}) });

  return async (script: readonly (readonly StreamEvent[])[] = []) => {
    // Platform-key spend is OFF: refuse before touching state, a claim or a turn.
    if (spend.route === "platform") return report("platform_spend_off");
    if (busy) return report("busy");
    const controller = new AbortController();
    const abort = AbortSignal.any([signal, controller.signal]);
    const store = acquire();
    if (!store) return report("busy");
    busy = true;
    let unsubscribe: (() => void) | undefined;
    retainedEdits = 0;
    let handoff: "resolve_conflict" | "review_comment" | "refresh_status" | undefined;
    let spendStop: SpendStop | undefined;
    let callFailed = false;
    const stop = () => handoff ? { ...report("handoff"), handoff, retainedEdits } : report(spendStop ?? "stopped");
    const inspect = (s: PullSnapshot) => {
      if (work) { if (!work.current(s)) controller.abort(); return; }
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
      if (!work && (snapshot.checkedHead !== head || snapshot.checks !== "failed")) return report("checks_required");
      const claimKey = work?.key ?? head;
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
            if (!work && (latest.eventId !== eventId || latest.checkedHead !== head || latest.checks !== "failed")) controller.abort();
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
      if (store.claimed(claimKey, eventId)) return report("duplicate");
      // Decide and hold the next turn. Local models have no ledger and no limit.
      const afford = async (request: RepairRequest) => {
        if (!ledger) return { ok: true as const, hold: 0, id: null };
        for (;;) {
          let company: CompanyBudget | null = null;
          if (companyBudget) {
            try { company = checkCompanyBudget(await waitWithAbort(companyBudget(abort), abort)); }
            catch (error) { check(); return { ok: false as const, reason: error instanceof BudgetUnknownSpend ? "spend_unknown" as const : "budget_unreadable" as const }; }
            check();
          }
          const hold = turnHold(spend, request);
          const wanted = spend.budgetMicroUsd;
          let turn: ReturnType<typeof ledger.turn>;
          let helps = false;
          try {
            turn = ledger.turn(spend, hold, company, true);
            // A raise that would not let this turn run (company budget used, still too small) is not asked for.
            if (!turn.ok && turn.reason === "budget_used" && approveRaise && wanted != null && turn.budget !== null && wanted > turn.budget)
              helps = ledger.turn(spend, hold, company, false, wanted).ok;
          } catch { return { ok: false as const, reason: "spend_unrecorded" as const }; }
          if (!helps) return turn;
          let accepted: unknown;
          try { accepted = await waitWithAbort(approveRaise!({ pull, fromMicroUsd: turn.budget!, toMicroUsd: wanted!, spentMicroUsd: turn.spent }, abort), abort); }
          catch { accepted = false; }
          check();
          try { if (accepted !== true || !ledger.raise(turn.budget!, wanted!)) return turn; }
          catch { return { ok: false as const, reason: "spend_unrecorded" as const }; }
          // Decide again from a fresh read: the company budget may have moved while the user was asked.
        }
      };
      let claimed = false;
      let index = 0;
      const result = await runCoder({
        root, checkpointDir, sandbox, sessionId: sessionId ?? randomUUID(), signal: abort,
        task: work?.task ?? "Propose a local repair for the failed checks.", maxTurns: limits.turns - turns,
        call: { ok: true, mask: spend.mask, async *stream(request, coderSignal) {
          check();
          const next = await afford(request);
          if (!next.ok) {
            spendStop = next.reason;
            controller.abort();
            return;
          }
          // The head (or the named work) is claimed with the first turn that may run, so a budget stop or a failed read before it can be retried.
          if (!claimed) {
            if (!store.claim(claimKey, eventId)) throw new Error("Repair attempt unavailable");
            claimed = true;
            rounds++;
          }
          store.debit();
          turns++;
          // One turn is settled once, from its last usage report (never per event).
          let last: Extract<StreamEvent, { type: "usage" }> | undefined;
          try {
            if (next.id) onCharge?.(next.id);
            const events = spend.stream ? spend.stream(request, coderSignal) : script[index++];
            if (!events) { controller.abort(); return; }
            for await (const event of events) {
              if (event.type === "usage") last = event;
              yield event;
            }
          } catch (error) {
            callFailed = true;
            throw error;
          } finally {
            // No usage report: the hold stays as the charge. An unpriced turn is already counted as unknown.
            if (last && ledger && next.id && spend.settleMicroUsd && next.hold !== null) {
              const actual = settledCost(spend, last.inputTokens, last.outputTokens);
              try { ledger.settle(next.id, actual === null ? null : actual - next.hold); }
              catch { spendStop = "spend_unrecorded"; refresh(); controller.abort(); }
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
        onEvent: event => { if (event.type === "change" && event.applied) retainedEdits++; onEvent?.(event); },
      });
      check();
      if (result.stopReason === "sandbox_unavailable") return report("sandbox_unavailable");
      if (spendStop) return report(spendStop);
      return report(turns >= limits.turns ? "turn_limit" : "unverified");
    } catch (error) {
      if (abort.aborted) return stop();
      if (callFailed) return report("provider_error");
      throw error;
    } finally {
      try { unsubscribe?.(); }
      finally { busy = false; store.close(); }
    }
  };
}
