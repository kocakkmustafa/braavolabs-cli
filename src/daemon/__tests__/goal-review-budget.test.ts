import { expect, it } from "vitest";
import { DaemonStore } from "../store";
import { reviewBudget } from "../goal-review-budget";

it.each(["manager", "worker", "company", "unpriced", "reassigned", "reopened", "deleted"])("vetoes %s budget failure", scope => {
  const store = new DaemonStore(":memory:");
  try {
    const companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: 10 }).id;
    const agent = (name: string) => store.createAgent({
      companyId, name, role: "ceo", provider: "ANTHROPIC", model: "claude-x", budgetUsdMonthly: 5,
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
    if (scope === "reassigned") store.updateTask(task.id, { assigneeAgentId: manager });
    else if (scope === "reopened") store.updateTask(task.id, { status: "OPEN" });
    else if (scope === "deleted") store.deleteConversation(conversationId);
    else if (scope === "unpriced") store.recordCost(usage);
    else if (scope === "company") store.recordCost({ ...usage, usd: 10 });
    else store.recordCost({ ...usage, agentId: scope === "worker" ? worker : manager, usd: 5 });
    expect(read()).toBeNull();
  } finally { store.close(); }
});

function setup(provider: string, model: string, budget: number | null, companyBudget: number | null) {
  const store = new DaemonStore(":memory:");
  const companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: companyBudget ?? undefined }).id;
  const agent = (name: string) => store.createAgent({ companyId, name, role: "ceo", provider, model, budgetUsdMonthly: budget ?? undefined }).id;
  const manager = agent("manager"); const worker = agent("worker");
  const goal = store.createGoal({ id: "goal", companyId, managerAgentId: manager, title: "Check", body: "" });
  store.updateGoal(goal.id, { status: "WAITING" });
  const task = store.createTask({ companyId, createdBy: manager, assigneeAgentId: worker, title: "Write", origin: "goal" });
  store.setTaskGoal(task.id, goal.id);
  store.updateTask(task.id, { conversationId: store.createConversation({ companyId, agentId: worker }), status: "DONE", result: "ok" });
  const read = () => reviewBudget(store, store.getGoal(goal.id)!, store.goalTasks(goal.id));
  return { store, companyId, worker, read };
}

it("local models need no budget and stay unlimited", () => {
  const { store, companyId, read } = setup("OLLAMA", "local", null, null);
  try {
    const before = read();
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    store.recordCost({ companyId, provider: "OLLAMA", model: "local", inputTokens: 1, outputTokens: 1, usd: 100 });
    expect(read()).toEqual(before);
  } finally { store.close(); }
});

it("customer-key cloud agents: budget optional, a set budget must hold, posture is bound per target", () => {
  const none = setup("ANTHROPIC", "claude-x", null, null);
  const set = setup("ANTHROPIC", "claude-x", 5, null);
  const other = setup("OPENAI", "gpt-x", null, null);
  try {
    expect(none.read()).toMatch(/^[a-f0-9]{64}$/);
    expect(none.read()).not.toEqual(other.read());
    expect(none.read()).not.toEqual(set.read());
    expect(set.read()).not.toBeNull();
    set.store.recordCost({ companyId: set.companyId, agentId: set.worker, provider: "ANTHROPIC", model: "claude-x", inputTokens: 1, outputTokens: 1, usd: 5 });
    expect(set.read()).toBeNull();
  } finally { none.store.close(); set.store.close(); other.store.close(); }
});

it("refuses platform-keyed and cloud-named local models", () => {
  for (const [provider, model] of [["PLATFORM", "m"], ["TRIAL", "m"]]) {
    const t = setup(provider, model, null, null);
    try { expect(t.read()).toBeNull(); } finally { t.store.close(); }
  }
});
