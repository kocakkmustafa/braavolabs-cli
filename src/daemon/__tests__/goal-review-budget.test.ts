import { expect, it } from "vitest";
import { DaemonStore } from "../store";
import { reviewBudget } from "../goal-review-budget";

it.each(["manager", "worker", "company", "unpriced", "missing", "reassigned", "reopened", "deleted"])("vetoes %s budget failure", scope => {
  const store = new DaemonStore(":memory:");
  try {
    const companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: 10 }).id;
    const agent = (name: string) => store.createAgent({
      companyId, name, role: "ceo", provider: "OLLAMA", model: "local", budgetUsdMonthly: 5,
    }).id;
    const manager = agent("manager");
    const worker = agent("worker");
    const goal = store.createGoal({ id: "goal", companyId, managerAgentId: manager, title: "Check", body: "" });
    store.updateGoal(goal.id, { status: "WAITING" });
    const task = store.createTask({ companyId, createdBy: manager, assigneeAgentId: worker, title: "Write", origin: "goal" });
    store.setTaskGoal(task.id, goal.id);
    const conversationId = store.createConversation({ companyId, agentId: worker });
    store.updateTask(task.id, { conversationId, status: "DONE", result: "ok" });
    const read = (now?: string) => reviewBudget(store, store.getGoal(goal.id)!, store.goalTasks(goal.id), now);
    const initial = read();
    expect(initial).toMatch(/^[a-f0-9]{64}$/);
    expect(read("2100-01-01T00:00:00Z")).not.toEqual(initial);
    const usage = { companyId, provider: "unknown", model: "unknown", inputTokens: 1, outputTokens: 1 };
    store.recordCost({ ...usage, usd: 1 });
    expect(read()).not.toEqual(initial);
    expect(read()).not.toBeNull();
    if (scope === "missing") store.setCompanyBudget(companyId, null);
    else if (scope === "reassigned") store.updateTask(task.id, { assigneeAgentId: manager });
    else if (scope === "reopened") store.updateTask(task.id, { status: "OPEN" });
    else if (scope === "deleted") store.deleteConversation(conversationId);
    else if (scope === "unpriced") store.recordCost(usage);
    else if (scope === "company") store.recordCost({ ...usage, usd: 10 });
    else store.recordCost({ ...usage, agentId: scope === "worker" ? worker : manager, usd: 5 });
    expect(read()).toBeNull();
  } finally { store.close(); }
});
