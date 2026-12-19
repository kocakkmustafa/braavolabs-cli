import { createHash } from "node:crypto";
import { budgetLine, monthStart } from "./budget";
import type { DaemonStore, GoalRow, TaskRow } from "./store";

// A local veto only. Never a reservation, execution grant or reviewer credential.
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

  const lines = [];
  for (const id of [undefined, ...participants]) {
    if (id) {
      const agent = store.getAgent(id);
      if (!agent || agent.company_id !== company || !["idle", "running"].includes(agent.status) ||
          agent.engine !== "native" || !["OLLAMA", "LMSTUDIO"].includes(agent.provider) ||
          !agent.model.trim() || /cloud/i.test(agent.model)) return null;
    }
    const { budgetUsd, spentUsd, unpricedCalls } = budgetLine(store, company, now, id);
    if (budgetUsd === null || !Number.isFinite(budgetUsd) || !Number.isFinite(spentUsd) ||
        spentUsd < 0 || spentUsd >= budgetUsd || unpricedCalls !== 0) return null;
    lines.push([id, budgetUsd, spentUsd]);
  }
  return createHash("sha256").update(JSON.stringify([monthStart(now), lines])).digest("hex");
}
