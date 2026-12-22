import { apiFetch, type RequestOpts } from "../forge/client";
import { micro, type CompanyBudget } from "./repair-spend";

/** Any answer that does not prove the budget. The repair stops; it never means "no budget". */
export class BudgetUnreadable extends Error {
  constructor() { super("Company budget could not be read"); this.name = "BudgetUnreadable"; }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Budgets are whole cents (0 to 1,000,000 USD), a number or a decimal string. */
function limitMicro(value: unknown): number {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+(\.\d{1,2})?$/.test(value))) throw new BudgetUnreadable();
  const usd = Number(value);
  const cents = Math.round(usd * 100);
  if (!(usd >= 0 && usd <= 1_000_000) || Math.abs(usd * 100 - cents) > 1e-6) throw new BudgetUnreadable();
  return cents * 10_000;
}

function spentMicro(value: unknown): number {
  const match = typeof value === "string" ? /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(value) : null;
  const total = match ? Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0")) : NaN;
  if (!micro(total)) throw new BudgetUnreadable();
  return total;
}

/**
 * The customer's own budget, read from the platform on every call (nothing is
 * cached, so a budget an admin raises or lowers there counts for the next turn).
 * Read-only routes any member of the company may call. The platform's month total
 * holds platform runs only; the repair ledger adds this computer's repair spend.
 * See docs/repair-spend.md.
 */
export function platformBudget(options: Pick<RequestOpts, "cfg" | "fetchImpl" | "save" | "timeoutMs"> & { companyId: string; agentId?: string }) {
  const { companyId, agentId, ...request } = options;
  if (!ID.test(companyId) || (agentId !== undefined && !ID.test(agentId))) throw new Error("Invalid repair budget source");
  return async (signal: AbortSignal): Promise<CompanyBudget> => {
    try {
      const view = await apiFetch(`/companies/${companyId}/budget/projects`, { ...request, signal });
      const limit = view?.budget?.limitUsd;
      if (view?.companyId !== companyId || typeof view.month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(view.month)
        || limit === undefined || !Array.isArray(view.projects)) throw new BudgetUnreadable();
      const result: CompanyBudget = { companyId, month: view.month, limitMicroUsd: limit === null ? null : limitMicro(limit), spentMicroUsd: 0 };
      if (result.limitMicroUsd !== null) {
        // A project whose runs all lack a cost is unknown spend, not zero. A cut list cannot show that none
        // exists. A single run without a cost next to priced ones is not visible in this answer.
        if (view.truncated || view.projects.some((p: { spentUsd?: unknown } | null) => typeof p?.spentUsd !== "string")) throw new BudgetUnreadable();
        if (view.projects.length || view.totalSpentUsd !== null) result.spentMicroUsd = spentMicro(view.totalSpentUsd);
      }
      if (agentId === undefined) return result;
      const agents = await apiFetch(`/companies/${companyId}/agents`, { ...request, signal });
      const agent = Array.isArray(agents) ? agents.find(a => a?.id === agentId) : undefined;
      if (!agent || agent.monthlyBudgetUsd === undefined) throw new BudgetUnreadable();
      if (agent.monthlyBudgetUsd === null) return result;
      // 0 turns paid calls off. A positive agent budget cannot be enforced: no route
      // tells this client what the agent has spent this month.
      if (limitMicro(agent.monthlyBudgetUsd) !== 0) throw new BudgetUnreadable();
      return { ...result, limitMicroUsd: 0 };
    } catch (error) {
      if (signal.aborted) throw error;
      throw new BudgetUnreadable();
    }
  };
}
