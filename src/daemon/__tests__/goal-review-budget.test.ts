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
    const conversationId = store.createConversation({ companyId, agentId: worker, provider: "ANTHROPIC", model: "claude-x" });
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

function setup(provider: string, model: string, budget: number | null, companyBudget: number | null, stamped = true) {
  const store = new DaemonStore(":memory:");
  const companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: companyBudget ?? undefined }).id;
  const agent = (name: string) => store.createAgent({ companyId, name, role: "ceo", provider, model, budgetUsdMonthly: budget ?? undefined }).id;
  const manager = agent("manager"); const worker = agent("worker");
  const goal = store.createGoal({ id: "goal", companyId, managerAgentId: manager, title: "Check", body: "" });
  store.updateGoal(goal.id, { status: "WAITING" });
  const task = store.createTask({ companyId, createdBy: manager, assigneeAgentId: worker, title: "Write", origin: "goal" });
  store.setTaskGoal(task.id, goal.id);
  store.updateTask(task.id, { conversationId: store.createConversation({ companyId, agentId: worker, ...(stamped ? { provider, model } : {}) }), status: "DONE", result: "ok" });
  const read = () => reviewBudget(store, store.getGoal(goal.id)!, store.goalTasks(goal.id));
  return { store, companyId, worker, read };
}

it("local models need no budget, but a budget that is set still holds", () => {
  const { store, companyId, read } = setup("OLLAMA", "local", null, null);
  const capped = setup("OLLAMA", "local", 5, 10);
  try {
    expect(read()).toMatch(/^[a-f0-9]{64}$/);
    store.recordCost({ companyId, provider: "OLLAMA", model: "local", inputTokens: 1, outputTokens: 1, usd: 100 });
    expect(read()).not.toBeNull();
    expect(capped.read()).not.toBeNull();
    capped.store.recordCost({ companyId: capped.companyId, agentId: capped.worker, provider: "OLLAMA", model: "local", inputTokens: 1, outputTokens: 1, usd: 5 });
    expect(capped.read()).toBeNull();
  } finally { store.close(); capped.store.close(); }
});

it("an exhausted company budget vetoes even an all-local goal", () => {
  const t = setup("OLLAMA", "local", null, 10);
  try {
    expect(t.read()).not.toBeNull();
    t.store.recordCost({ companyId: t.companyId, provider: "OLLAMA", model: "local", inputTokens: 1, outputTokens: 1, usd: 10 });
    expect(t.read()).toBeNull();
  } finally { t.store.close(); }
});

it("posture changes the hash on the same store; a provider switch after the run is refused", () => {
  const t = setup("ANTHROPIC", "claude-x", null, null);
  try {
    const before = t.read();
    expect(before).not.toBeNull();
    t.store.updateAgent(t.worker, { budgetUsdMonthly: 5 });
    expect(t.read()).not.toEqual(before);
    t.store.updateAgent(t.worker, { provider: "OLLAMA", model: "local" });
    expect(t.read()).toBeNull();
  } finally { t.store.close(); }
});

it("refuses an unstamped run record", () => {
  const t = setup("OLLAMA", "local", null, null, false);
  try { expect(t.read()).toBeNull(); } finally { t.store.close(); }
});

it("refuses when any one of several task runs ran on another target", () => {
  const t = setup("ANTHROPIC", "claude-x", null, null);
  try {
    const goal = t.store.listGoals(t.companyId)[0];
    const manager = goal.manager_agent_id;
    const second = t.store.createTask({ companyId: t.companyId, createdBy: manager, assigneeAgentId: t.worker, title: "More", origin: "goal" });
    t.store.setTaskGoal(second.id, goal.id);
    t.store.updateTask(second.id, { conversationId: t.store.createConversation({ companyId: t.companyId, agentId: t.worker, provider: "OLLAMA", model: "local" }), status: "DONE", result: "ok" });
    expect(t.read()).toBeNull();
  } finally { t.store.close(); }
});

it("refuses ollama cloud-named models", () => {
  const t = setup("OLLAMA", "gpt-oss:120b-cloud", null, null);
  try { expect(t.read()).toBeNull(); } finally { t.store.close(); }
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

it("refuses platform-keyed, custom and unknown providers", () => {
  for (const [provider, model] of [["PLATFORM", "m"], ["TRIAL", "m"], ["SYSTEM", "m"], ["CUSTOM", "m"], [" PLATFORM", "m"], ["FOO", "m"]]) {
    const t = setup(provider, model, null, null);
    try { expect(t.read()).toBeNull(); } finally { t.store.close(); }
  }
});
