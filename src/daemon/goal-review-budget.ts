import { createHash } from "node:crypto";
import { isAIProvider } from "../core/providers";
import { BUDGET_STOP_NOTE, ENDED_STEP_NOTE, USER_STOP_NOTE } from "./goal-spend";
import { budgetLine, monthStart } from "./budget";
import type { DaemonStore, GoalRow, TaskRow } from "./store";
import type { UsageOutbox } from "./usage-outbox";

type Line = (string | number | null)[];
const LOCAL = ["OLLAMA", "LMSTUDIO"];

/** Notes of a goal step that was closed before its call: budget, a user Stop, the end of the background program, or a goal gate (goal-spend.ts GoalBlocked). All are planned again on resume. */
const closedBeforeCall = (note: string | null) => note !== null &&
  (note === USER_STOP_NOTE || note === ENDED_STEP_NOTE || [`${BUDGET_STOP_NOTE}: `, "not started: ", "not run: "].some(start => note.startsWith(start)));

function neverSent(store: DaemonStore, task: TaskRow): boolean {
  if (task.status !== "CANCELLED" || !closedBeforeCall(task.note) || task.result || task.conversation_id || task.locked_by_run_id) return false;
  // A dispatch record means a call may have been sent; its run id then also names any cost rows.
  return !store.db.prepare("SELECT 1 FROM task_dispatch WHERE task_id = ?").get(task.id);
}

/**
 * Cost rows of a step that was cut off after its call had left (Stop or the end of the program), or null. Such a step has no result and was
 * planned again, but its call was paid. It counts only with the whole trail: named by the goal's own ledger, closed by the cut, its dispatch
 * still open, and its cost booked. The caller checks the rows like those of a finished step, and the spend stays in every budget line.
 */
function cutCosts(store: DaemonStore, task: TaskRow, cutSteps: readonly string[]) {
  if (!cutSteps.includes(task.id) || task.status !== "CANCELLED" || (task.note !== USER_STOP_NOTE && task.note !== ENDED_STEP_NOTE) ||
      task.result || task.conversation_id || task.locked_by_run_id) return null;
  return store.cutRunCosts(task.id);
}

// Budget posture bound per target and version (budget-posture-v1). A local veto only. Never a reservation, execution grant or reviewer credential.
// Keep this inside goal so the independent goal-v1 publisher hashes it too.
// `cutSteps`: the steps the ledger names as cut off after their call had left (Ledger.cutSteps). Without them such a step refuses the review.
export function reviewBudget(store: DaemonStore, goal: GoalRow, tasks: TaskRow[], now = new Date().toISOString(), cutSteps: readonly string[] = []) {
  const lines = budgetLines(store, goal, tasks, now, cutSteps);
  return lines && createHash("sha256").update(JSON.stringify(["budget-posture-v1", monthStart(now), lines])).digest("hex");
}

export const postureHash = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * budget-posture-v2 (usage reports on): the same veto as an exact text the
 * platform can read and check against its own ledger. Null while any call of the
 * company is unreported, or its month holds customer-key spend without a report.
 */
export function reviewPosture(store: DaemonStore, goal: GoalRow, tasks: TaskRow[], outbox: UsageOutbox, now = new Date().toISOString(), cutSteps: readonly string[] = []): string | null {
  const lines = budgetLines(store, goal, tasks, now, cutSteps);
  if (!lines) return null;
  const since = monthStart(now);
  const metered = store.costEventsSince(goal.company_id, since).filter(c => !LOCAL.includes(c.provider) && !c.provider.startsWith("ACP:"));
  const evidence = outbox.evidence(goal.company_id, since, metered);
  if (!evidence) return null;
  const amounts = (line: Line) => { const [budgetUsd, spentUsd, unpricedCalls] = line.slice(-3); return { budgetUsd, spentUsd, unpricedCalls }; };
  return JSON.stringify({
    version: "budget-posture-v2", monthStart: since, companyId: evidence.companyId, source: evidence.source, company: amounts(lines[lines.length - 1]),
    participants: lines.slice(0, -1).map(l => ({ agentId: l[0], provider: l[1], model: l[2], route: l[3] === "local" ? "local" : "tenant-key", ...amounts(l) })),
    reported: evidence.reported,
  });
}

/** One line per participant, the company line last; null when the posture cannot be stated. */
function budgetLines(store: DaemonStore, goal: GoalRow, tasks: TaskRow[], now: string, cutSteps: readonly string[]): Line[] | null {
  const company = goal.company_id;
  if (goal.status !== "WAITING" || !tasks.length || !goal.manager_agent_id ||
      store.stoppedAt() !== null || store.getCompany(company)?.status !== "ACTIVE") return null;
  const participants = new Set([goal.manager_agent_id]);
  let finished = 0;
  const ran = new Map<string, [string | null, string | null][]>();
  for (const task of tasks) {
    if (!task.assignee_agent_id || task.company_id !== company || task.origin !== "goal" ||
        task.created_by !== goal.manager_agent_id) return null;
    // A step the budget, the user or the end of the program stopped before anything was sent (CANCELLED with that note, no result, no conversation,
    // no dispatch record, so no cost row) never ran: it does not block review. A step that ran or cost money keeps every check below.
    if (neverSent(store, task)) continue;
    // A completed task can be reopened or reassigned. Charge the original
    // worker's scope or refuse review if its execution record is gone.
    const cut = cutCosts(store, task, cutSteps);
    if (!cut) {
      if (task.status !== "DONE" || !task.result?.trim() || !task.conversation_id) return null;
      const run = store.getConversation(task.conversation_id);
      if (!run || run.company_id !== company || run.agent_id !== task.assignee_agent_id) return null;
      finished++;
    }
    participants.add(task.assignee_agent_id);
    // The conversation row is only a link: a chat can re-stamp its provider and model.
    // The immutable source is the cost_event written under the task's dispatch run.
    const costs = cut ?? store.completedRunCosts(task.id);
    if (!costs?.length) return null;
    const seen: [string | null, string | null][] = [];
    for (const c of costs) {
      if (c.company_id !== company || c.agent_id !== task.assignee_agent_id) return null;
      seen.push([c.provider, c.model]);
    }
    ran.set(task.assignee_agent_id, [...(ran.get(task.assignee_agent_id) ?? []), ...seen]);
  }

  // Posture per target: local models are unlimited and need no budget; a
  // customer-keyed cloud model may carry one (optional). Any budget that is set,
  // local or not, must hold, and the company line is always read. Our (platform)
  // keys are never a daemon route; unknown providers and CUSTOM are refused.
  // The manager's own planning and check calls are metered under the goal id.
  for (const c of store.runCosts(goal.id)) {
    if (c.company_id !== company || c.agent_id !== goal.manager_agent_id) return null;
    ran.set(goal.manager_agent_id, [...(ran.get(goal.manager_agent_id) ?? []), [c.provider, c.model]]);
  }
  if (!finished) return null; // no step finished: nothing to review
  const lines: Line[] = [];
  const line = (id: string | undefined, head: string[]) => {
    const { budgetUsd, spentUsd, unpricedCalls } = budgetLine(store, company, now, id);
    if (!Number.isFinite(spentUsd) || spentUsd < 0) return false;
    if (budgetUsd !== null && (!Number.isFinite(budgetUsd) || spentUsd >= budgetUsd || unpricedCalls !== 0)) return false;
    lines.push([...head, budgetUsd, spentUsd, unpricedCalls]);
    return true;
  };
  for (const id of participants) {
    const agent = store.getAgent(id);
    if (!agent || agent.company_id !== company || !["idle", "running"].includes(agent.status) ||
        agent.engine !== "native" || !isAIProvider(agent.provider) || agent.provider === "CUSTOM" ||
        !agent.model.trim()) return null;
    // Every metered run event (cost_event, immutable) must match the agent's current target:
    // switching an agent to a local model after metered work must not drop that work's spend line.
    for (const [provider, model] of ran.get(id) ?? []) {
      if (provider !== agent.provider || model !== agent.model) return null;
    }
    // Ollama "cloud" models are metered upstream and unpriced here: refuse.
    const local = LOCAL.includes(agent.provider);
    if (local && /cloud/i.test(agent.model)) return null;
    if (!line(id, [id, agent.provider, agent.model, local ? "local" : "customer-key"])) return null;
  }
  if (!line(undefined, ["company"])) return null;
  return lines;
}
