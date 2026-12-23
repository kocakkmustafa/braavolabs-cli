/** ONY-07: `braavo approve <id> --advice`: what the server knows about a waiting approval. Information only: nothing is decided here.
 * Reasons this version does not know are shown by their code. */
import { numberText, t } from "./locale";

type Row = Record<string, unknown>;
const row = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);
const micros = (x: unknown): x is string => typeof x === "string" && /^-?\d{1,15}$/.test(x);
const codes = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 40 && x.every(c => typeof c === "string" && /^[a-z_]{1,40}$/.test(c));

export interface ApprovalAdvice {
  approvalId: string;
  restriction: "deny" | "require-approval";
  refusedBy: string[];
  unchecked: string[];
  budget: { state: string; limitMicros: string | null; remainingMicros: string | null; estimateMicros: string | null };
  agentMonth: { state: string; limitMicros: string | null; usedMicros: string | null } | null;
}

/** GET /approvals/:id/advice (pending-advisory.v1). Anything that is not exactly this card's advice is null: a half-read answer must not look like a clean one. */
export function parseApprovalAdvice(id: string, x: unknown): ApprovalAdvice | null {
  if (!row(x) || x.version !== "pending-advisory.v1" || x.authority !== "none" || x.approvalId !== id) return null;
  if (x.restriction !== "deny" && x.restriction !== "require-approval") return null;
  if (!codes(x.refusedBy) || !codes(x.unchecked) || (x.restriction === "deny") !== (x.refusedBy.length > 0)) return null;
  const b = x.budget, m = x.agentMonth;
  const amount = (v: unknown) => v === null || micros(v);
  if (!row(b) || typeof b.state !== "string" || !amount(b.limitMicros) || !amount(b.remainingMicros) || !amount(b.estimateMicros)) return null;
  if (m !== null && (!row(m) || typeof m.state !== "string" || !amount(m.limitMicros) || !amount(m.usedMicros))) return null;
  return {
    approvalId: id, restriction: x.restriction, refusedBy: x.refusedBy, unchecked: x.unchecked,
    budget: { state: b.state, limitMicros: b.limitMicros as string | null, remainingMicros: b.remainingMicros as string | null, estimateMicros: b.estimateMicros as string | null },
    agentMonth: m && { state: m.state as string, limitMicros: m.limitMicros as string | null, usedMicros: m.usedMicros as string | null },
  };
}

const REASONS: Record<string, string> = {
  policy: "a policy rule",
  paid_calls_off: "paid calls are off",
  agent_paid_off: "paid calls are off for this agent",
  run_budget: "the run's budget",
  call_cap: "the number of paid calls allowed in one run",
  step_allowance: "this step's share of the budget",
  agent_month: "the agent's monthly limit",
  monthly_limit: "a monthly limit of the workspace, company, project or agent",
  task_effect: "the same action was already requested in this run",
  plan: "the plan or subscription does not allow this tool now",
  provider_key: "the provider's access is missing or could not be read",
  rate_limit: "too many calls in a short time",
  agent_tool_list: "whether the agent may use this tool",
  run_stops: "stops, switches and price changes until the call runs",
  connector_limits: "the connector's own limits",
};

export function approvalAdviceText(a: ApprovalAdvice): string {
  const usd = (v: string) => numberText(Number(v) / 1e6, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const list = (items: string[]) => items.map(c => Object.hasOwn(REASONS, c) ? t(REASONS[c]) : c).join(" · ");
  const lines = [a.refusedBy.length ? t("The server would refuse this call now: {0}", list(a.refusedBy)) : t("None of the checks made now would refuse this call.")];
  const { state, limitMicros, remainingMicros, estimateMicros } = a.budget;
  if (state !== "not_paid") {
    lines.push(limitMicros !== null && remainingMicros !== null && estimateMicros !== null
      ? t("Run budget: {0} left of {1} \u00b7 this call: about {2}", usd(remainingMicros), usd(limitMicros), usd(estimateMicros)) : t("This run has no budget that could be read."));
  }
  const m = a.agentMonth;
  if (m) {
    lines.push(m.usedMicros === null || m.state === "unknown" ? t("The agent's monthly spending or limit could not be read.")
      : m.limitMicros === null ? t("Agent this month: {0}, no monthly limit", usd(m.usedMicros))
      : t("Agent this month: {0} of {1}", usd(m.usedMicros), usd(m.limitMicros)));
  }
  if (a.unchecked.length) lines.push(t("Not checked: {0}", list(a.unchecked)));
  lines.push(t("For information only: you decide, and the server checks again before the call runs."));
  return lines.join("\n");
}
