import { randomUUID } from "node:crypto";
import { apiFetch, type FetchLike } from "../forge/client";
import type { Config } from "../forge/config";
import { t } from "../forge/locale";
import { budgetLine } from "./budget";
import { worstCaseTokens } from "./call-holds";
import { goalSpendBlock } from "./goal-spend";
import { priceFor } from "./pricing";
import { SpendHoldRefused, type CallGate, type CallOutcome, type CallSize, type ProviderDeps, type Reservation } from "./provider";
import type { DaemonStore } from "./store";
import { accountOf, type UsageLink } from "./usage-outbox";

/**
 * Reservation of paid client calls (KOD-10, KOD-11; docs/spend-holds.md).
 *
 * `held` keeps the calls of one daemon apart: every paid call is counted at its worst case while it runs, and a goal
 * call that no longer fits is refused before it leaves. It is always on and changes nothing for other calls.
 *
 * `platformHolds` (BRAAVO_SPEND_HOLDS=1, off by default) also reserves each call on the platform, so that two
 * computers, or a session here and an agent there, share one budget. It sends sizes, never text, a key or an amount.
 * While it is on it fails closed: no clear yes from the platform means the call is not sent.
 */
export const spendHoldsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_SPEND_HOLDS === "1";

const RESERVE_LIMIT_MS = 10_000;
const CLOSE_LIMIT_MS = 4_000;

/** Whose budget a daemon call counts against. */
export interface HoldScope { companyId: string; agentId?: string; goal?: boolean }

/** The same deps with the local reservation in front of `deps.gate` (the platform's, when it is on). */
export function held(store: DaemonStore, scope: HoldScope, deps: ProviderDeps): ProviderDeps {
  const platform = deps.gate;
  const reserve: CallGate["reserve"] = (size, callId, signal) => {
    if (signal.aborted) throw new SpendHoldRefused(t("Stopped before the call was sent."));
    // No await between the check and the hold: two calls never see the same free budget.
    const blocked = localBlock(store, scope, size, platform !== undefined);
    if (blocked) throw new SpendHoldRefused(blocked);
    const end = store.callHolds.add(scope.companyId, scope.agentId, worstCaseUsd(store, size));
    const ended = (outcome: CallOutcome) => end(outcome.kind !== "no-charge");
    if (!platform) return ended; // nothing to wait for: the call leaves as promptly as without a reservation
    return (async () => {
      let release: Reservation;
      try { release = await platform.reserve(size, callId, signal); }
      catch (error) { end(false); throw error; }
      // The platform first: the local hold stands until the caller can write the cost row.
      return async (outcome: CallOutcome) => { try { await release?.(outcome); } finally { ended(outcome); } };
    })();
  };
  return { ...deps, gate: { ...(platform?.single ? { single: true as const } : {}), reserve } };
}

function worstCaseUsd(store: DaemonStore, size: CallSize): number | null {
  const inputTokens = worstCaseTokens(size.inputBytes, size.messageCount);
  const price = priceFor(size.provider, size.model, inputTokens, store.priceOverrides);
  return price ? (inputTokens / 1e6) * price.inputPerM + (size.maxOutputTokens / 1e6) * price.outputPerM : null;
}

/** Goals always hold their budget; routines, tasks and chats only with the switch on (they may overshoot by a call without it). */
function localBlock(store: DaemonStore, scope: HoldScope, size: CallSize, strict: boolean): string | null {
  const now = new Date().toISOString();
  if (scope.goal) {
    const agent = scope.agentId ? store.getAgent(scope.agentId) : undefined;
    return agent ? goalSpendBlock(store, scope.companyId, agent, now, size.inputBytes) : "agent unavailable";
  }
  const usd = strict ? worstCaseUsd(store, size) : null;
  if (usd === null) return null; // unpriced calls are recorded as unpriced (budget.ts); the platform decides on its own prices
  for (const id of scope.agentId ? [undefined, scope.agentId] : [undefined]) {
    const { budgetUsd, spentUsd } = budgetLine(store, scope.companyId, now, id);
    if (budgetUsd !== null && spentUsd + store.callHolds.open(scope.companyId, id).usd + usd > budgetUsd)
      return t("The monthly budget does not cover this call next to the calls already running. It was not sent.");
  }
  return null;
}

/** One request to the platform. `status` is the HTTP status; it throws when there was no answer. */
export type HoldRequest = (path: string, body: unknown, signal: AbortSignal) => Promise<{ status: number; body: unknown }>;
/** `companyId` is the platform's id; `request` null = signed out. */
export interface HoldTarget { request: HoldRequest | null; companyId?: string }

const REASONS: Record<string, () => string> = {
  "company-needed": () => t("The platform must know which company this call belongs to. It was not sent. Choose one with braavo use, or link the local company with braavo company usage link."),
  unpriced: () => t("The platform cannot work out what this call may cost. It was not sent."),
  quota: () => t("Too many calls are reserved on the platform. This call was not sent. Try again later."),
  budget: () => t("The budget on the platform does not cover this call. It was not sent."),
};
const SAME: Record<string, keyof typeof REASONS> = { halted: "budget", "unknown-cost": "unpriced", "budget-unreadable": "unpriced", "open-limit": "quota", "unknown-scope": "company-needed" };
const unclear = () => new SpendHoldRefused(t("The platform did not confirm the budget for this call. It was not sent."));
const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** The platform's reservation for the calls of one session. Signed out, or not asked for by the platform: no reservation, as today. */
export function platformHolds(sessionId: string, target: () => HoldTarget): CallGate {
  return {
    single: true,
    async reserve(size, callId, signal) {
      const { request, companyId } = target();
      if (!request) return undefined;
      const id = callId ?? `hold.${randomUUID()}`;
      const hold = { version: "session-hold.v1", callId: id, sessionId, ...(companyId ? { companyId } : {}), ...size };
      // A close is sent on its own time: Ctrl-C or Stop ends the call, not the bookkeeping.
      const close = async (action: "settle" | "cancel", body: object) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try { if ((await request(`/spend/session-holds/${encodeURIComponent(id)}/${action}`, body, AbortSignal.timeout(CLOSE_LIMIT_MS))).status < 500) return; }
          catch { /* once more; after that the platform's sweep closes it */ }
        }
      };
      const cancel = () => close("cancel", { hold });

      let answer: Awaited<ReturnType<HoldRequest>> | undefined; let asked = false;
      /** The platform may hold it although we got no clear answer. */
      const maybeStored = () => asked && (!answer || answer.status >= 500 || answer.status === 201);
      // The same id twice is one reservation, so a lost answer may be asked for again.
      for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
        if (attempt) await wait(250);
        asked = true;
        try { answer = await request("/spend/session-holds", hold, AbortSignal.any([signal, AbortSignal.timeout(RESERVE_LIMIT_MS)])); }
        catch { answer = undefined; }
        if (answer && answer.status < 500) break;
      }
      const body = (answer?.body ?? null) as { status?: unknown; reason?: unknown } | null;
      const reserved = answer?.status === 201 && body?.status === "reserved";
      if (signal.aborted) {
        if (maybeStored()) await cancel();
        throw new SpendHoldRefused(t("Stopped before the call was sent."));
      }
      if (reserved) {
        return async (outcome: CallOutcome) => {
          if (outcome.kind === "no-charge") return cancel();
          // Unknown usage stays reserved: the usage report or the platform's sweep decides what it cost.
          if (outcome.kind === "usage") return close("settle", { hold, inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens });
        };
      }
      if (answer?.status === 200 && body?.status === "not-required") return undefined;
      const reason = answer?.status === 404 ? body?.status : answer?.status === 200 && body?.status === "refused" ? body.reason : undefined;
      if (typeof reason === "string") {
        const known = Object.hasOwn(SAME, reason) ? SAME[reason] : reason;
        const text = Object.hasOwn(REASONS, known) ? REASONS[known] : undefined;
        if (text) throw new SpendHoldRefused(text());
      } else if (answer?.status === 404) return undefined; // this platform has no reservations (switched off there)
      if (maybeStored()) await cancel();
      throw unclear();
    },
  };
}

/** Requests as the signed-in account, read again for every call; null when signed out. */
export function holdRequest(load: () => Config, fetchImpl?: FetchLike): HoldRequest | null {
  if (!load().token) return null;
  return (path, body, signal) => apiFetch(path, { cfg: load(), raw: true, method: "POST", body, signal, ...(fetchImpl ? { fetchImpl } : {}) }) as Promise<{ status: number; body: unknown }>;
}

/** The gates of the daemon's calls. A local company counts against the platform company its usage reports are linked to. */
export function daemonHolds(load: () => Config, link: (companyId: string) => UsageLink | null | undefined, options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): (companyId?: string | null) => CallGate | undefined {
  if (!spendHoldsEnabled(options.env)) return () => undefined;
  const sessionId = `daemon.${randomUUID()}`;
  return companyId => platformHolds(sessionId, () => {
    const account = accountOf(load()); const to = companyId ? link(companyId) : undefined;
    const same = to && account && to.apiUrl === account.apiUrl && to.owner === account.owner;
    return { request: holdRequest(load, options.fetchImpl), companyId: same ? to.platformCompanyId : undefined };
  });
}

/** The gate of one `braavo code` run, against the company chosen with `braavo use`; undefined while the switch is off. */
export function codeHolds(sessionId: string, load: () => Config, options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): CallGate | undefined {
  if (!spendHoldsEnabled(options.env)) return undefined;
  return platformHolds(`code.${sessionId}`, () => ({ request: holdRequest(load, options.fetchImpl), companyId: load().defaultCompany || undefined }));
}
