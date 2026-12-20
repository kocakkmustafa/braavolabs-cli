import { createHash } from "node:crypto";
import { budgetLine, monthStart } from "./budget";
import type { DaemonStore, GoalRow, TaskRow } from "./store";

// Budget posture bound per target and version (budget-posture-v1). A local veto only. Never a reservation, execution grant or reviewer credential.
// Keep this inside goal so the independent goal-v1 publisher hashes it too.
export function reviewBudget(store: DaemonStore, goal: GoalRow, tasks: TaskRow[], now = new Date().toISOString()) {
  const company = goal.company_id;
  if (goal.status !== "WAITING" || !tasks.length || !goal.manager_agent_id ||
      store.stoppedAt() !== null || store.getCompany(company)?.status !== "ACTIVE") return null;
  const participants = new Set([goal.manager_agent_id]);
  for (const task of tasks) {
    if (!task.assignee_agent_id || task.company_id !== company || task.origin !== "goal" ||
        task.created_by !== goal.manager_agent_id) return null;
    // A completed task can be reopened or reassigned. Charge the original
    // worker's scope or refuse review if its execution record is gone.
    if (task.status !== "DONE" || !task.result?.trim() || !task.conversation_id) return null;
    const run = store.getConversation(task.conversation_id);
    if (!run || run.company_id !== company || run.agent_id !== task.assignee_agent_id) return null;
    participants.add(task.assignee_agent_id);
  }

  // Posture per target: local models are unlimited and never need a budget;
  // a customer-keyed cloud model may carry a budget (optional). A budget that
  // exists must hold. Our (platform) keys are never a daemon route: refused.
  const posture = (id: string) => {
    const agent = store.getAgent(id);
    if (!agent || agent.company_id !== company || !["idle", "running"].includes(agent.status) ||
        agent.engine !== "native" || !agent.provider.trim() || !agent.model.trim() ||
        /^(PLATFORM|SYSTEM|TRIAL)$/i.test(agent.provider)) return null;
    const local = ["OLLAMA", "LMSTUDIO"].includes(agent.provider) && !/cloud/i.test(agent.model);
    return { agent, local };
  };
  const lines: unknown[] = [];
  let metered = false;
  for (const id of participants) {
    const p = posture(id);
    if (!p) return null;
    if (p.local) { lines.push([id, p.agent.provider, p.agent.model, "local"]); continue; }
    metered = true;
    const { budgetUsd, spentUsd, unpricedCalls } = budgetLine(store, company, now, id);
    if (!Number.isFinite(spentUsd) || spentUsd < 0) return null;
    if (budgetUsd === null) { lines.push([id, p.agent.provider, p.agent.model, "customer-key", null]); continue; }
    if (!Number.isFinite(budgetUsd) || spentUsd >= budgetUsd || unpricedCalls !== 0) return null;
    lines.push([id, p.agent.provider, p.agent.model, "customer-key", budgetUsd, spentUsd]);
  }
  if (metered) {
    const { budgetUsd, spentUsd, unpricedCalls } = budgetLine(store, company, now);
    if (!Number.isFinite(spentUsd) || spentUsd < 0) return null;
    if (budgetUsd !== null) {
      if (!Number.isFinite(budgetUsd) || spentUsd >= budgetUsd || unpricedCalls !== 0) return null;
      lines.push(["company", budgetUsd, spentUsd]);
    } else lines.push(["company", null]);
  }
  return createHash("sha256").update(JSON.stringify(["budget-posture-v1", monthStart(now), lines])).digest("hex");
}
