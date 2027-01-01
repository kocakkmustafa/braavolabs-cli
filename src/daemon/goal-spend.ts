import { isAIProvider } from "../core/providers";
import { budgetBlock, budgetLine } from "./budget";
import { priceFor } from "./pricing";
import { DEFAULT_MAX_TOKENS } from "./provider";
import { worstCaseTokens } from "./call-holds";
import type { AgentRow, DaemonStore } from "./store";

/**
 * Spend gate for multi-turn goals (KOD-11), the same policy as the PR repair
 * rounds and the second-model review (spending policy):
 * - our (platform) keys are never a daemon route; unknown providers, CUSTOM and
 *   Ollama/LM Studio "cloud" models (metered upstream, unpriced here) are refused;
 * - local models are unlimited and need no budget;
 * - a customer-key model may run without a budget; when the company or the agent
 *   has one it is held before every turn: used up, unknown usage, or a price we
 *   do not know (never guessed as zero) stops the goal before the call.
 * Runs before every plan, step and check, so a resumed goal keeps all of it. The
 * persisted turn cap, Stop and the independent-verification rule live in ledger.ts.
 */
/** Step outcome of a task the spending policy stopped (distinct from "failed"). */
export const STOPPED_BUDGET = "stopped_budget";
/** Start of the note of a task the budget stopped; goal review skips such a task only when nothing was sent for it. */
export const BUDGET_STOP_NOTE = "stopped by budget";
/** Note of a task a user Stop ended, before or after its call. */
export const USER_STOP_NOTE = "stopped by user";
/** Note of a goal step that the end of the background program cut off, before or after its call. */
export const ENDED_STEP_NOTE = "cut off: the background program ended";

/** A goal step or check may not start now (Stop, agent unavailable, turn cap, or a spend block). */
export class GoalBlocked extends Error {}
/** The spending policy (this file) stopped the call: a distinct STOPPED_BUDGET state, never a failed step. */
export class GoalBudgetStop extends GoalBlocked {}

export const isLocalGoalAgent = (agent: Pick<AgentRow, "provider" | "model">) =>
  (agent.provider === "OLLAMA" || agent.provider === "LMSTUDIO") && !/cloud/i.test(agent.model);

/** Why this agent may not spend on a goal now, or null. `inputBytes` is the UTF-8 size of the call about to be sent (0 when unknown). */
export function goalSpendBlock(store: DaemonStore, companyId: string, agent: AgentRow, nowIso: string, inputBytes = 0): string | null {
  if (!isAIProvider(agent.provider) || agent.provider === "CUSTOM" || !agent.model.trim())
    return "this provider cannot run goals (platform keys are not a client route)";
  const local = isLocalGoalAgent(agent);
  if (!local && ["OLLAMA", "LMSTUDIO"].includes(agent.provider)) return "cloud-named local models are metered upstream and unpriced";
  const used = budgetBlock(store, companyId, agent.id, nowIso);
  if (used) return used;
  let remaining = Infinity;
  for (const id of [undefined, agent.id]) {
    const line = budgetLine(store, companyId, nowIso, id);
    if (line.budgetUsd === null) continue;
    if (!Number.isFinite(line.budgetUsd) || line.budgetUsd <= 0 || !Number.isFinite(line.spentUsd) || line.spentUsd < 0 || line.unpricedCalls)
      return "budget set but spend is not known; fix the budget or clear it";
    // Calls of routines, chats and tasks that run now have no cost row yet: their worst case is already spent money here.
    const running = store.callHolds.open(companyId, id);
    if (running.unpriced && !local) return "budget set but a running call has no known price; try again when it has ended";
    remaining = Math.min(remaining, line.budgetUsd - line.spentUsd - running.usd);
  }
  if (local || remaining === Infinity) return null;
  // Customer route under a set budget: worst case of the next call (a token is at least one byte, output at the call's maximum).
  const inputTokens = worstCaseTokens(inputBytes);
  const price = priceFor(agent.provider, agent.model, inputTokens, store.priceOverrides);
  if (!price) return `budget set but ${agent.provider}/${agent.model} has no price`;
  const hold = (inputTokens / 1e6) * price.inputPerM + (DEFAULT_MAX_TOKENS / 1e6) * price.outputPerM;
  return hold > remaining ? `goal budget cannot cover the next call (needs up to $${hold.toFixed(4)}, $${Math.max(remaining, 0).toFixed(4)} left)` : null;
}

/**
 * Fail closed on a customer-key call whose usage is unknown (no usage report, or the stream broke after the
 * provider may have billed it): charge the worst case instead of zero. Local models stay free.
 */
export function unknownUsage(agent: Pick<AgentRow, "provider" | "model">, inputBytes: number) {
  return isLocalGoalAgent(agent) ? { inputTokens: 0, outputTokens: 0 } : { inputTokens: worstCaseTokens(inputBytes), outputTokens: DEFAULT_MAX_TOKENS };
}
