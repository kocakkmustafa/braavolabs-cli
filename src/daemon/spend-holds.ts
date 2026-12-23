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
    // A goal books its own cut calls at the worst case (goal-spend.ts); with the switch on, so does everything else.
    const cut = platform && !scope.goal ? () => { store.recordCost({ companyId: scope.companyId, agentId: scope.agentId, provider: size.provider, model: size.model,
      inputTokens: worstCaseTokens(size.inputBytes, size.messageCount), outputTokens: size.maxOutputTokens, standIn: true }); } : undefined;
    const ended = (outcome: CallOutcome) => end(outcome.kind !== "no-charge", outcome.kind === "unknown" ? cut : undefined);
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
  "unknown-cost": () => t("The platform holds back paid calls until an administrator states the cost of an earlier one. This call was not sent."),
  quota: () => t("Too many calls are reserved on the platform. This call was not sent. Try again later."),
  budget: () => t("The budget on the platform does not cover this call. It was not sent."),
};
const SAME: Record<string, keyof typeof REASONS> = { halted: "budget","budget-unreadable": "unpriced", "open-limit": "quota", "unknown-scope": "company-needed" };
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
          if (attempt) await wait(500);
          try {
            const { status } = await request(`/spend/session-holds/${encodeURIComponent(id)}/${action}`, body, AbortSignal.timeout(CLOSE_LIMIT_MS));
            // 401: another call may just have renewed the sign-in. 404 to a cancel: the reservation may still be on its way.
            if (status < 500 && status !== 401 && status !== 429 && !(status === 404 && lost)) return;
          } catch { /* once more; after that the platform's sweep closes it */ }
        }
      };
      const cancel = () => close("cancel", { hold });

      let answer: Awaited<ReturnType<HoldRequest>> | undefined;
      /** A request went out and its answer never came: the platform may hold the call whatever a later answer says. */
      let lost = false;
      const maybeStored = () => lost || answer?.status === 201;
      // The same id twice is one reservation, so a lost answer may be asked for again.
      for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
        if (attempt) await wait(250);
        try { answer = await request("/spend/session-holds", hold, AbortSignal.any([signal, AbortSignal.timeout(RESERVE_LIMIT_MS)])); }
        catch { answer = undefined; }
        if (answer && answer.status < 500) break;
        lost = true;
      }
      const body = (answer?.body ?? null) as { status?: unknown; reason?: unknown } | null;
      const reserved = answer?.status === 201 && body?.status === "reserved";
      if (signal.aborted) {
        if (maybeStored()) await cancel();
        throw new SpendHoldRefused(t("Stopped before the call was sent."));
      }
      if (reserved) {
        lost = false;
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
        if (text) { if (lost) await cancel(); throw new SpendHoldRefused(text()); }
      } else if (answer?.status === 404) return undefined; // this platform has no reservations (switched off there)
      if (maybeStored()) await cancel();
      throw unclear();
    },
  };
}

let latest: Config | undefined;
/** One object while the stored sign-in is the same: calls side by side then share one renewal of it (client.ts), which works only once. */
function signIn(load: () => Config): Config {
  const cfg = load();
  return latest && JSON.stringify(latest) === JSON.stringify(cfg) ? latest : (latest = cfg);
}

/** Requests of one call as the account signed in now; null when signed out. After a change of account nothing more is sent for it. */
export function holdRequest(load: () => Config, fetchImpl?: FetchLike): HoldRequest | null {
  const first = load();
  if (!first.token) return null;
  const owner = JSON.stringify(accountOf(first)); const { apiUrl } = first;
  return async (path, body, signal) => {
    const send = async () => {
      const cfg = signIn(load);
      if (cfg.apiUrl !== apiUrl || JSON.stringify(accountOf(cfg)) !== owner) throw new Error("account changed");
      const { token } = cfg;
      return { token, answer: await apiFetch(path, { cfg, raw: true, method: "POST", body, signal, ...(fetchImpl ? { fetchImpl } : {}) }) as { status: number; body: unknown } };
    };
    const { token, answer } = await send();
    // Another process may have renewed the sign-in at the same moment.
    return answer.status === 401 && load().token && load().token !== token ? (await send()).answer : answer;
  };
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

/** The gate of one `braavo code` run, against the company chosen with `braavo use` when it starts; undefined while the switch is off. */
export function codeHolds(sessionId: string, load: () => Config, options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): CallGate | undefined {
  if (!spendHoldsEnabled(options.env)) return undefined;
  // Once per run, like the run's usage reports, and only for the account it was chosen under.
  const start = load(); const account = JSON.stringify([start.apiUrl, accountOf(start)]);
  return platformHolds(`code.${sessionId}`, () => {
    const now = load();
    return { request: holdRequest(load, options.fetchImpl), companyId: JSON.stringify([now.apiUrl, accountOf(now)]) === account ? start.defaultCompany || undefined : undefined };
  });
}
