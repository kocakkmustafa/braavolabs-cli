import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatService } from "../chat";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { UsageOutbox } from "../usage-outbox";
import { reviewPosture } from "../goal-review-budget";
import { goalRevision } from "../goal-verification";

const ACCOUNT = { apiUrl: "https://braavolabs.com/api/v1", owner: "tenant:owner" };
const GOAL = "gl_12345678-1234-4123-8123-123456789abc";
const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`, { status: 200 });
const keys = { get: () => "sk-test" };
let store: DaemonStore; let outbox: UsageOutbox; let companyId: string; let manager: string; let worker: string; let daemon: Daemon | undefined;

/** A waiting goal whose one task really ran through runTask with the meter attached. */
beforeEach(async () => {
  store = new DaemonStore(":memory:"); outbox = new UsageOutbox(":memory:");
  companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: 10 }).id;
  const agent = (name: string) => store.createAgent({ companyId, name, role: "ceo", provider: "GROQ", model: "llama-3.3-70b-versatile" }).id;
  manager = agent("manager"); worker = agent("worker");
  store.priceOverrides = { "GROQ/llama-3.3-70b-versatile": { inputPerM: 1, outputPerM: 1 } };
  store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Check", body: "" });
  const task = store.createTask({ companyId, createdBy: manager, assigneeAgentId: worker, title: "Write", origin: "goal" });
  store.setTaskGoal(task.id, GOAL);
  const result = await runTask(store, task.id, { keys, checkGoal: () => undefined, usage: outbox.forCompany(companyId), fetchImpl: (async () => reply()) as never });
  expect(result.outcome).toBe("done");
  store.updateGoal(GOAL, { status: "WAITING", ledger: JSON.stringify({ awaitingVerification: true }) });
});
afterEach(async () => { await daemon?.close(); daemon = undefined; outbox.close(); store.close(); });

const link = () => outbox.setLink(companyId, { platformCompanyId: "cmp_platform", ...ACCOUNT });
const confirm = () => outbox.flush(() => ({ ...ACCOUNT, send: async () => ({ status: 201, body: { status: "recorded", costMicros: "24" } }) }));
const posture = () => reviewPosture(store, store.getGoal(GOAL)!, store.goalTasks(GOAL), outbox);

it("binds a review only when every customer-key call is confirmed", async () => {
  expect(posture()).toBeNull();
  link();
  expect(posture()).toBeNull();
  expect(await confirm()).toBe(1);
  const p = JSON.parse(posture()!);
  expect(p).toEqual({
    version: "budget-posture-v2", monthStart: expect.stringMatching(/^\d{4}-\d\d-01T00:00:00\.000Z$/), companyId: "cmp_platform", source: expect.stringMatching(/^[a-f0-9]{32}$/),
    company: { budgetUsd: 10, spentUsd: expect.any(Number), unpricedCalls: 0 },
    participants: [
      { agentId: manager, provider: "GROQ", model: "llama-3.3-70b-versatile", route: "tenant-key", budgetUsd: null, spentUsd: 0, unpricedCalls: 0 },
      { agentId: worker, provider: "GROQ", model: "llama-3.3-70b-versatile", route: "tenant-key", budgetUsd: null, spentUsd: expect.any(Number), unpricedCalls: 0 }],
    reported: { calls: 1, costMicros: "24", unknownCostCalls: 0 },
  });
  // A metered call nobody reported takes the evidence away; local and CLI-employee rows do not.
  store.recordCost({ companyId, provider: "OLLAMA", model: "local", inputTokens: 9, outputTokens: 9 });
  store.recordCost({ companyId, provider: "ACP:claude-code", model: "claude-code", inputTokens: 0, outputTokens: 0, usd: 0 });
  expect(posture()).not.toBeNull();
  store.recordCost({ companyId, provider: "GROQ", model: "llama-3.3-70b-versatile", inputTokens: 9, outputTokens: 9 });
  expect(posture()).toBeNull();
});

it("reports a company chat turn, and never a personal one", async () => {
  const chat = new ChatService(store, { keys, keyProviders: () => ["groq"], usageFor: id => outbox.forCompany(id), fetchImpl: (async () => reply()) as never });
  const before = outbox.status(companyId).notReported;
  const own = store.createConversation({ provider: "GROQ", model: "llama-3.3-70b-versatile" });
  await chat.send(own, "hello", () => undefined);
  expect(outbox.status(companyId).notReported).toBe(before);
  const c = store.createConversation({ companyId, agentId: worker, provider: "GROQ", model: "llama-3.3-70b-versatile" });
  await chat.send(c, "hello", () => undefined);
  expect(outbox.status(companyId).notReported).toBe(before + 1);
});

async function http(usage?: ConstructorParameters<typeof Daemon>[0]["usage"]) {
  daemon = new Daemon({ store, token: "t", version: "0", usage });
  const port = await daemon.listen(0);
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
}

it("serves link, status and retry, and the posture with its own hash", async () => {
  const account = vi.fn<() => typeof ACCOUNT | null>(() => null);
  const call = await http({ outbox, account });
  const path = `/companies/${companyId}/usage-reports`;
  expect((await call("GET", path)).body).toMatchObject({ platformCompanyId: null, reported: 0, notReported: 1 });
  expect((await call("POST", path, { platformCompanyId: "cmp_platform" })).status).toBe(409);
  account.mockReturnValue(ACCOUNT);
  expect((await call("POST", path, { platformCompanyId: "../x" })).status).toBe(400);
  expect((await call("POST", path, { platformCompanyId: "cmp_platform" })).body).toMatchObject({ platformCompanyId: "cmp_platform" });
  expect((await call("GET", `/goals/${GOAL}`)).body.goal).toMatchObject({ reviewBudget: null, reviewBudgetHash: null });
  await outbox.flush(() => ({ ...ACCOUNT, send: async () => ({ status: 404, body: { status: "unknown-scope" } }) }));
  expect((await call("GET", path)).body).toMatchObject({ reported: 0, notReported: 1, refused: 1 });
  expect((await call("POST", `/companies/${companyId}/usage-retry`)).body).toMatchObject({ refused: 0, notReported: 1 });
  await confirm();
  expect((await call("GET", path)).body).toMatchObject({ reported: 1, notReported: 0 });
  expect((await call("POST", path, { platformCompanyId: "other" })).status).toBe(409);
  expect((await call("GET", "/companies/none/usage-reports")).status).toBe(404);

  const snapshot = (await call("GET", `/goals/${GOAL}`)).body;
  expect(snapshot.goal.reviewBudgetHash).toBe(createHash("sha256").update(snapshot.goal.reviewBudget).digest("hex"));
  const binding = { tenantId: "tenant", companyId, goalId: GOAL };
  expect(goalRevision(binding, snapshot)).toMatch(/^[a-f0-9]{64}$/);
  expect(goalRevision(binding, { ...snapshot, goal: { ...snapshot.goal, reviewBudget: snapshot.goal.reviewBudget.replace('"budgetUsd":10', '"budgetUsd":99') } })).toBeNull();
});

it("changes nothing while the flag is off", async () => {
  const call = await http();
  expect((await call("GET", `/companies/${companyId}/usage-reports`)).status).toBe(404);
  const { goal } = (await call("GET", `/goals/${GOAL}`)).body;
  expect(goal).not.toHaveProperty("reviewBudget");
  expect(goal.reviewBudgetHash).toMatch(/^[a-f0-9]{64}$/);
});
