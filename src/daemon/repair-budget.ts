import { apiFetch, type RequestOpts } from "../forge/client";
import { BudgetUnknownSpend, micro, type CompanyBudget, type MonthLimit } from "./repair-spend";
import { accountOf } from "./usage-outbox";

/** Any answer that does not prove the budget. The repair stops; it never means "no budget". */
export class BudgetUnreadable extends Error {
  constructor() { super("Company budget could not be read"); this.name = "BudgetUnreadable"; }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const VERSION = "budget-ledger-v1";

/** Budgets are whole cents (0 to 1,000,000 USD). */
function limitMicro(value: unknown): number {
  const cents = typeof value === "number" ? Math.round(value * 100) : NaN;
  if (typeof value !== "number" || !(value >= 0 && value <= 1_000_000) || Math.abs(value * 100 - cents) > 1e-6) throw new BudgetUnreadable();
  return cents * 10_000;
}

function spentMicro(value: unknown): number {
  const match = typeof value === "string" ? /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(value) : null;
  const total = match ? Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0")) : NaN;
  if (!micro(total)) throw new BudgetUnreadable();
  return total;
}

type Line = { limitReadable?: unknown; limitUsd?: unknown; spentUsd?: unknown; unpricedRuns?: unknown } | null | undefined;
function readLine(line: Line) {
  if (line?.limitReadable !== true || line.limitUsd === undefined || !micro(line.unpricedRuns)) throw new BudgetUnreadable();
  return { limitMicroUsd: line.limitUsd === null ? null : limitMicro(line.limitUsd), spentMicroUsd: spentMicro(line.spentUsd), unpricedRuns: line.unpricedRuns };
}

/** Charges of this computer the platform confirmed with a cost (repair-usage.ts). */
export type OwnReports = () => ReadonlySet<string>;

/**
 * The customer's own budgets, read from the platform on every call (nothing is
 * cached, so a budget an admin raises or lowers there counts for the next turn):
 * the company's, the tenant's and, with an agent id, the agent's. Read-only
 * routes any member of the company may call. The repair ledger adds what this
 * computer spent and did not report. See docs/repair-spend.md.
 */
export function platformBudget(options: Pick<RequestOpts, "cfg" | "fetchImpl" | "save" | "timeoutMs"> & { companyId: string; agentId?: string; own?: OwnReports }) {
  const { companyId, agentId, own, ...request } = options;
  if (!ID.test(companyId) || (agentId !== undefined && !ID.test(agentId))) throw new Error("Invalid repair budget source");
  return async (signal: AbortSignal): Promise<CompanyBudget> => {
    try {
      // Before the platform is asked: a report confirmed meanwhile is then counted twice, never left out.
      const reported = own?.();
      const view = await apiFetch(`/companies/${companyId}/budget/projects?ledger=1`, { ...request, signal });
      const ledger = view?.ledger;
      if (view?.companyId !== companyId || ledger?.version !== VERSION || typeof ledger.month !== "string" || !MONTH.test(ledger.month)
        || !micro(ledger.unknownCostCalls)) throw new BudgetUnreadable();
      const lines: Array<ReturnType<typeof readLine>> = [];
      const line = (source: Line): Omit<MonthLimit, "key"> => {
        const read = readLine(source);
        lines.push(read);
        return { limitMicroUsd: read.limitMicroUsd, spentMicroUsd: read.spentMicroUsd };
      };
      const company = line(ledger.company), tenant = line(ledger.tenant);
      const others: MonthLimit[] = [];
      const tenantId = accountOf(request.cfg)?.owner.split(":")[0];
      if (tenantId) others.push({ key: `tenant:${tenantId}`, ...tenant, ...(reported ? { reported } : {}) });
      else if (tenant.limitMicroUsd !== null) throw new BudgetUnreadable();
      let unknown = ledger.unknownCostCalls;
      if (agentId !== undefined) {
        const answer = await apiFetch(`/agents/${agentId}/budget`, { ...request, signal });
        const its = answer?.ledger;
        if (answer?.agentId !== agentId || answer.companyId !== companyId || its?.version !== VERSION
          || its.month !== ledger.month || !micro(its.unknownCostCalls)) throw new BudgetUnreadable();
        // Reports name no agent, so what this computer spent stays in its own counter only.
        others.push({ key: `agent:${agentId}`, ...line(its.agent) });
        unknown = Math.max(unknown, its.unknownCostCalls);
      }
      // Spend of unknown size is in no sum: under a limit it stops the repair instead of passing as zero.
      if (lines.some(l => l.limitMicroUsd !== null && (unknown > 0 || l.unpricedRuns > 0))) throw new BudgetUnknownSpend();
      return { companyId, month: ledger.month, ...company, ...(reported ? { reported } : {}), others };
    } catch (error) {
      if (signal.aborted || error instanceof BudgetUnknownSpend) throw error;
      throw new BudgetUnreadable();
    }
  };
}
