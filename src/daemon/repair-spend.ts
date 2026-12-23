// Spending rules for automatic PR repair rounds (founder spending policy,
// 2026-12-20). Pure decisions only: no provider, no price table, no network.
//
// - platform: paid calls on our own keys are OFF (0 means off, never unlimited).
// - local: local models are unlimited.
// - customer: the customer's own key or permitted subscription. A budget is
//   optional; a budget that is set (for this pull request, or the company's
//   monthly one read from the platform) is enforced before every turn from a
//   worst-case hold. Spend is counted even while no budget is set. An unknown
//   price is never treated as zero.
import type { StreamEvent } from "../core/providers";
import type { StreamRequest } from "../core/stream";

export type RepairRoute = "local" | "customer" | "platform";
export type RepairRequest = Omit<StreamRequest, "maxTokens" | "extraBody">;

export interface RepairSpendPolicy {
  route: RepairRoute;
  /** Customer budget for this pull request's repair rounds, in micro-USD. Unset or null: none. */
  budgetMicroUsd?: number | null;
  /** Worst-case cost of one turn in micro-USD, from an exact price entry. Null or unset: unpriced. */
  turnHoldMicroUsd?: number | null;
  /** Worst case of this exact request; replaces turnHoldMicroUsd when present. Null: unpriced. */
  quoteMicroUsd?(request: RepairRequest): number | null;
  /** Actual cost of a finished turn from its reported usage; null when unpriced. */
  settleMicroUsd?(inputTokens: number, outputTokens: number): number | null;
  /** Real model call (repair-provider.ts). Absent: the scripted simulation. */
  stream?(request: RepairRequest, signal: AbortSignal): AsyncIterable<StreamEvent>;
  mask?(value: string): string;
}

export type SpendStop = "platform_spend_off" | "budget_used" | "price_unknown" | "budget_unreadable" | "spend_unknown" | "spend_unrecorded";

/** The budgets were read, and spend of unknown size counts against one that has a limit. */
export class BudgetUnknownSpend extends Error {
  constructor() { super("Spend of unknown size under a limit"); this.name = "BudgetUnknownSpend"; }
}

/** One limit and what already counts against it. A null limit is not enforced. */
export interface SpendLimit {
  limit: number | null;
  spent: number;
  /** Earlier turns whose cost is unknown. */
  unpriced: number;
}

/** The customer's monthly budget as the platform reports it now. */
export interface CompanyBudget {
  companyId: string;
  /** UTC month, YYYY-MM. */
  month: string;
  limitMicroUsd: number | null;
  spentMicroUsd: number;
  /** Charges of this computer that are in `spentMicroUsd` already, by their id in the counter here. */
  reported?: ReadonlySet<string>;
  /** Other monthly limits of the same call (the tenant's, an agent's), each with its own counter. */
  others?: readonly MonthLimit[];
}

export interface MonthLimit {
  key: string;
  limitMicroUsd: number | null;
  spentMicroUsd: number;
  reported?: ReadonlySet<string>;
}

/** Every monthly limit, the company's first. */
export const monthLimits = (company: CompanyBudget): MonthLimit[] =>
  [{ key: company.companyId, limitMicroUsd: company.limitMicroUsd, spentMicroUsd: company.spentMicroUsd, reported: company.reported },
    ...(company.others ?? [])];

export const micro = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** A malformed answer from any reader is refused, never compared. */
export function checkCompanyBudget(company: CompanyBudget): CompanyBudget {
  const lines = monthLimits(company);
  if (!company.month || new Set(lines.map(l => l.key)).size !== lines.length || lines.some(l => !l.key ||
    !(l.limitMicroUsd === null || micro(l.limitMicroUsd)) || !micro(l.spentMicroUsd) ||
    !(l.reported === undefined || l.reported instanceof Set))) throw new Error("Invalid company budget");
  return company;
}

export function checkSpendPolicy(policy: RepairSpendPolicy) {
  if (!["local", "customer", "platform"].includes(policy.route)) throw new Error("Invalid repair spend");
  const { budgetMicroUsd: b, turnHoldMicroUsd: h } = policy;
  if (b != null && !micro(b)) throw new Error("Invalid repair spend");
  if (h != null && !(micro(h) && h > 0)) throw new Error("Invalid repair spend");
}

/** Worst case of the next turn, or null when unpriced. A malformed quote is unpriced, never free. */
export function turnHold(policy: RepairSpendPolicy, request: RepairRequest): number | null {
  if (policy.route !== "customer") return 0;
  try {
    const hold = policy.quoteMicroUsd ? policy.quoteMicroUsd(request) : policy.turnHoldMicroUsd;
    return micro(hold) && hold > 0 ? hold : null;
  } catch { return null; }
}

/** Cost of a finished turn from its usage report; null when it cannot be known. */
export function settledCost(policy: RepairSpendPolicy, inputTokens: number, outputTokens: number): number | null {
  try {
    const actual = policy.settleMicroUsd?.(inputTokens, outputTokens);
    return micro(actual) ? actual : null;
  } catch { return null; }
}

/** What one more turn is charged (null: unpriced, recorded as such), or why it must not run. */
export function decideTurn(policy: RepairSpendPolicy, hold: number | null, limits: readonly SpendLimit[]):
  { ok: true; hold: number | null } | { ok: false; reason: SpendStop } {
  if (policy.route === "platform") return { ok: false, reason: "platform_spend_off" };
  if (policy.route === "local") return { ok: true, hold: 0 };
  for (const { limit, spent, unpriced } of limits) {
    if (limit === null) continue;
    if (spent >= limit) return { ok: false, reason: "budget_used" };
    if (hold === null || unpriced > 0) return { ok: false, reason: "price_unknown" };
    if (spent + hold > limit) return { ok: false, reason: "budget_used" };
  }
  return { ok: true, hold };
}
