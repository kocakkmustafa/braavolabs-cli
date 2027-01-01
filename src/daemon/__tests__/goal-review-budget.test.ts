import { expect, it } from "vitest";
import { DaemonStore } from "../store";
import { reviewBudget } from "../goal-review-budget";

// What runTask writes for a finished goal task: the dispatch record and the metered cost_event under its run id.
function dispatched(store: DaemonStore, taskId: string, companyId: string, agentId: string, provider: string, model: string) {
  const runId = `tr_${taskId}`;
  expect(store.claimTask(taskId, runId)).toBe(true);
  store.beginTaskDispatch(taskId, runId);
  store.recordCost({ companyId, agentId, runId, provider, model, inputTokens: 0, outputTokens: 0, usd: 0 });
  store.completeTaskDispatch(taskId, runId);
}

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
    dispatched(store, task.id, companyId, worker, "ANTHROPIC", "claude-x");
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
  if (stamped) dispatched(store, task.id, companyId, worker, provider, model);
  store.updateTask(task.id, { conversationId: store.createConversation({ companyId, agentId: worker, provider, model }), status: "DONE", result: "ok" });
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

it("refuses a task without a completed dispatch and metered cost_event", () => {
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
    dispatched(t.store, second.id, t.companyId, t.worker, "OLLAMA", "local");
    t.store.updateTask(second.id, { conversationId: t.store.createConversation({ companyId: t.companyId, agentId: t.worker, provider: "ANTHROPIC", model: "claude-x" }), status: "DONE", result: "ok" });
    expect(t.read()).toBeNull();
  } finally { t.store.close(); }
});

it("compares against cost_event: re-stamping the chat conversation cannot launder the run's provider and model", () => {
  const t = setup("OLLAMA", "local", null, null);
  try {
    expect(t.read()).not.toBeNull();
    // The agent now looks cloud-keyed and the conversation is re-stamped to match, but the metered run was local.
    t.store.updateAgent(t.worker, { provider: "ANTHROPIC", model: "claude-x" });
    const goal = t.store.listGoals(t.companyId)[0];
    const convo = t.store.goalTasks(goal.id)[0].conversation_id!;
    t.store.updateConversation(convo, { title: "t", provider: "ANTHROPIC", model: "claude-x", effort: null });
    expect(t.read()).toBeNull();
  } finally { t.store.close(); }
});

it("refuses a run whose cost_event belongs to another agent or company", () => {
  const t = setup("ANTHROPIC", "claude-x", null, null);
  try {
    const goal = t.store.listGoals(t.companyId)[0];
    const other = t.store.createTask({ companyId: t.companyId, createdBy: goal.manager_agent_id, assigneeAgentId: t.worker, title: "Other", origin: "goal" });
    t.store.setTaskGoal(other.id, goal.id);
    dispatched(t.store, other.id, t.companyId, goal.manager_agent_id, "ANTHROPIC", "claude-x");
    t.store.updateTask(other.id, { conversationId: t.store.createConversation({ companyId: t.companyId, agentId: t.worker, provider: "ANTHROPIC", model: "claude-x" }), status: "DONE", result: "ok" });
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

it("compares the manager's own metered goal calls too", () => {
  const t = setup("ANTHROPIC", "claude-x", null, null);
  try {
    const goal = t.store.listGoals(t.companyId)[0];
    t.store.recordCost({ companyId: t.companyId, agentId: goal.manager_agent_id, runId: goal.id, provider: "ANTHROPIC", model: "claude-x", inputTokens: 1, outputTokens: 1, usd: 0 });
    expect(t.read()).not.toBeNull();
    t.store.updateAgent(goal.manager_agent_id, { provider: "OLLAMA", model: "local" });
    expect(t.read()).toBeNull();
  } finally { t.store.close(); }
});

// A task the budget stopped before anything was sent never ran; one that ran or cost money keeps every check (KOD-11 b return).
function withStopped(variant: "unsent" | "cost" | "result" | "other-note" | "only" | "conversation" | "dispatch-only", note = "stopped by budget: goal budget used") {
  const s = setup("OLLAMA", "local", null, null, true);
  const goal = s.store.getGoal("goal")!;
  const stopped = s.store.createTask({ companyId: s.companyId, createdBy: goal.manager_agent_id, assigneeAgentId: s.worker, title: "Stopped", origin: "goal" });
  s.store.setTaskGoal(stopped.id, goal.id);
  s.store.updateTask(stopped.id, { status: "CANCELLED", note: variant === "other-note" ? "step did not run: worker is paused" : note, endedAt: "2026-01-01T00:00:00Z" });
  if (variant === "conversation") s.store.updateTask(stopped.id, { conversationId: s.store.createConversation({ companyId: s.companyId, agentId: s.worker, provider: "OLLAMA", model: "local" }) });
  if (variant === "cost" || variant === "dispatch-only") {
    const runId = `tr_${stopped.id}`;
    s.store.db.prepare("UPDATE task SET status = 'RUNNING', locked_by_run_id = ? WHERE id = ?").run(runId, stopped.id);
    s.store.beginTaskDispatch(stopped.id, runId);
    if (variant === "cost") s.store.recordCost({ companyId: s.companyId, agentId: s.worker, runId, provider: "OLLAMA", model: "local", inputTokens: 5, outputTokens: 5, usd: 0 });
    s.store.updateTask(stopped.id, { status: "CANCELLED", lockedByRunId: null });
  }
  if (variant === "result") s.store.updateTask(stopped.id, { result: "partial" });
  if (variant === "only") for (const t of s.store.goalTasks("goal")) if (t.id !== stopped.id) s.store.db.prepare("DELETE FROM task WHERE id = ?").run(t.id);
  return s;
}

const CLOSED = ["stopped by budget: goal budget used", "stopped by user", "not started: goal or agent unavailable", "not run: goal or agent unavailable", "cut off: the background program ended"];
it.each(CLOSED)("review skips a task closed before its call: %s", note => {
  const s = withStopped("unsent", note);
  try {
    const hash = s.read();
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    const stopped = s.store.goalTasks("goal").find(t => t.status === "CANCELLED")!;
    s.store.db.prepare("DELETE FROM task WHERE id = ?").run(stopped.id);
    expect(s.read()).toEqual(hash); // the skipped task does not change the posture
  } finally { s.store.close(); }
});

it.each(["cost", "result", "other-note", "only", "conversation", "dispatch-only"] as const)("review still refuses a cancelled task that %s", variant => {
  const s = withStopped(variant);
  try { expect(s.read()).toBeNull(); } finally { s.store.close(); }
});

it.each(["cost", "result", "conversation", "dispatch-only", "only"] as const)("review refuses a task the user stopped that %s", variant => {
  const s = withStopped(variant, "stopped by user");
  try { expect(s.read()).toBeNull(); } finally { s.store.close(); }
});
it("review refuses a note that only looks like a user stop", () => {
  const s = withStopped("unsent", "stopped by user agent error");
  try { expect(s.read()).toBeNull(); } finally { s.store.close(); }
});
