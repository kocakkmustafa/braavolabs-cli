// Spending rules for automatic PR repair rounds (founder spending policy,
// 2026-12-20). Pure decisions only: no provider, no price table, no network.
//
// - platform: paid calls on our own keys are OFF (0 means off, never unlimited).
// - local: local models are unlimited.
// - customer: the customer's own key or permitted subscription. A budget is
//   optional; when the customer set one it is enforced before every turn from
//   an exact worst-case hold. An unknown price is never treated as zero.
// The live watcher and conflict handoff live in repair.ts and never read this.

export type RepairRoute = "local" | "customer" | "platform";

export interface RepairSpendPolicy {
  route: RepairRoute;
  /** Customer budget for this pull request's repair rounds, in micro-USD. Unset or null: none. */
  budgetMicroUsd?: number | null;
  /** Worst-case cost of one turn in micro-USD, from an exact price entry. Null or unset: unpriced. */
  turnHoldMicroUsd?: number | null;
  /** Actual cost of a finished turn from its reported usage; null when unpriced. */
  settleMicroUsd?(inputTokens: number, outputTokens: number): number | null;
}

export type SpendStop = "platform_spend_off" | "budget_used" | "price_unknown";

export const micro = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export function checkSpendPolicy(policy: RepairSpendPolicy) {
  if (!["local", "customer", "platform"].includes(policy.route)) throw new Error("Invalid repair spend");
  const { budgetMicroUsd: b, turnHoldMicroUsd: h } = policy;
  if (b != null && !micro(b)) throw new Error("Invalid repair spend");
  if (h != null && !(micro(h) && h > 0)) throw new Error("Invalid repair spend");
}

/** Budget in force for this route: only a customer route with a budget is limited. */
export function enforcedBudget(policy: RepairSpendPolicy): number | null {
  return policy.route === "customer" && policy.budgetMicroUsd != null ? policy.budgetMicroUsd : null;
}

/** What one more turn would hold (0 when unmetered), or why it must not run. */
export function decideTurn(policy: RepairSpendPolicy, budget: number | null, spent: number):
  { ok: true; hold: number } | { ok: false; reason: SpendStop } {
  if (policy.route === "platform") return { ok: false, reason: "platform_spend_off" };
  if (policy.route === "local" || budget === null) return { ok: true, hold: 0 };
  const hold = policy.turnHoldMicroUsd;
  if (hold == null) return { ok: false, reason: "price_unknown" };
  if (spent + hold > budget) return { ok: false, reason: "budget_used" };
  return { ok: true, hold };
}
