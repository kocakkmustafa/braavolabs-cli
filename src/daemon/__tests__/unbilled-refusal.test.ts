// KOD-11 c / EK2-02: a goal call the provider refused before it sent anything costs nothing, so the local
// ledger books no worst-case estimate for it, the same call the usage report files as no-charge. Every other
// failure may have been billed and keeps the estimate. Synthetic providers only, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { runGoal } from "../ledger";
import { prepareCall, refusedUnbilled } from "../provider";
import { UsageOutbox } from "../usage-outbox";
import { reviewPosture } from "../goal-review-budget";
import { ProviderHttpError } from "../../core/stream";

const ACCOUNT = { apiUrl: "https://braavolabs.com/api/v1", owner: "tenant:owner" };
const GOAL = "gl_12345678-1234-4123-8123-123456789abc";
const MODEL = "llama-3.3-70b-versatile";
const keys = { get: () => "sk-test" };
const reply = () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`, { status: 200 });
const refused = (status: number) => async () => new Response(`{"error":"no"}`, { status });
/** The provider accepted the call and sent output, then the connection broke: it may have been billed. */
const cut = async () => new Response(new ReadableStream({ start(c) {
  c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "par" } }] })}\n\n`));
  c.error(new Error("socket hang up"));
} }), { status: 200 });

let store: DaemonStore; let outbox: UsageOutbox; let companyId: string; let manager: string; let worker: string;
beforeEach(() => {
  store = new DaemonStore(":memory:"); outbox = new UsageOutbox(":memory:");
  companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: 10 }).id;
  const agent = (name: string) => store.createAgent({ companyId, name, role: "ceo", provider: "GROQ", model: MODEL }).id;
  manager = agent("manager"); worker = agent("worker");
  store.priceOverrides = { [`GROQ/${MODEL}`]: { inputPerM: 1, outputPerM: 1 } };
  store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Check", body: "" });
});
afterEach(() => { outbox.close(); store.close(); });

/** One goal task through the real runner, with the usage reports switched on (the daemon's BRAAVO_USAGE_REPORTS=1 path). */
async function goalTask(fetchImpl: () => Promise<Response>, metered = true, link = true) {
  const task = store.createTask({ companyId, createdBy: manager, assigneeAgentId: worker, title: "Write", origin: "goal" });
  if (link) store.setTaskGoal(task.id, GOAL);
  return runTask(store, task.id, { keys, checkGoal: () => undefined, fetchImpl: fetchImpl as never, ...(metered ? { usage: outbox.forCompany(companyId) } : {}) });
}
const costs = () => store.costEvents(companyId);

describe("a goal task", () => {
  it.each([400, 401, 403, 404, 429])("books nothing for a call refused with %i before any output, and reports it as no-charge", async status => {
    expect((await goalTask(refused(status))).outcome).toBe("failed");
    expect(costs()).toEqual([]);
    expect(outbox.status(companyId)).toMatchObject({ noCharge: 1, notReported: 0 });
  });

  it.each([[500, refused(500)], [408, refused(408)], ["a stream cut after output", cut]] as const)("keeps the worst-case estimate for %s", async (_name, fetchImpl) => {
    expect((await goalTask(fetchImpl)).outcome).toBe("failed");
    expect(costs()).toEqual([expect.objectContaining({ agent_id: worker, provider: "GROQ", output_tokens: 4096 })]);
    expect(outbox.status(companyId).noCharge).toBe(0);
  });

  it("books nothing for the refusal with the usage reports off too", async () => {
    expect((await goalTask(refused(429), false)).outcome).toBe("failed");
    expect(costs()).toEqual([]);
  });

  it("keeps the review posture whole: a refused call next to a confirmed one binds on the confirmed spend only", async () => {
    // A failed step keeps a goal from review on its own, so the refused call runs as an earlier goal task of the same company.
    await goalTask(refused(429), true, false);
    expect((await goalTask(async () => reply())).outcome).toBe("done");
    expect(costs()).toEqual([expect.objectContaining({ input_tokens: 20, output_tokens: 4 })]);
    outbox.setLink(companyId, { platformCompanyId: "cmp_platform", ...ACCOUNT });
    expect(await outbox.flush(() => ({ ...ACCOUNT, send: async () => ({ status: 201, body: { status: "recorded", costMicros: "24" } }) }))).toBe(1);
    store.updateGoal(GOAL, { status: "WAITING", ledger: JSON.stringify({ awaitingVerification: true }) });
    const posture = JSON.parse(reviewPosture(store, store.getGoal(GOAL)!, store.goalTasks(GOAL), outbox)!);
    expect(posture.reported).toEqual({ calls: 1, costMicros: "24", unknownCostCalls: 0 });
    expect(posture.company.spentUsd).toBeCloseTo(24e-6, 9);
  });
});

describe("the manager's own call", () => {
  const goal = (fetchImpl: unknown) => runGoal(store, GOAL, { keys, fetchImpl: fetchImpl as never, runTask: vi.fn(), usage: outbox.forCompany(companyId) });

  it("books nothing when the plan call is refused before any output", async () => {
    await goal(refused(401));
    expect(costs()).toEqual([]);
    expect(outbox.status(companyId).noCharge).toBe(1);
  });

  it("keeps the estimate when the provider failed after accepting the call", async () => {
    await goal(refused(503));
    expect(costs()).toEqual([expect.objectContaining({ agent_id: manager, output_tokens: 4096 })]);
  });
});

describe("refusedUnbilled", () => {
  const read = async (c: ReturnType<typeof prepareCall>) => {
    if (!c.ok) throw new Error(c.message);
    try { for await (const _ of c.stream({ messages: [{ role: "user", content: "x" }] }, new AbortController().signal)) { /* read */ } } catch (e) { return e; }
    throw new Error("no error");
  };
  it("marks an Anthropic refusal before any event, and not a failure after one", async () => {
    const client = (events: object[], status: number) => ({ messages: { async *stream() { yield* events; throw Object.assign(new Error("sdk"), { status }); } } });
    const quiet = { begin: () => () => undefined };
    const before = await read(prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys, usage: quiet, anthropicClient: async () => client([], 429) as never }));
    expect(refusedUnbilled(before)).toBe(true);
    // Without the reports the SDK client retries on its own: an earlier attempt may have been billed.
    const retried = await read(prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys, anthropicClient: async () => client([], 429) as never }));
    expect(refusedUnbilled(retried)).toBe(false);
    const after = await read(prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys, usage: quiet, anthropicClient: async () => client([{ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }], 429) as never }));
    expect(refusedUnbilled(after)).toBe(false);
    // The usage report draws the same line: message_start already billed the input.
    const outcomes: unknown[] = [];
    const usage = { begin: () => (o: unknown) => { outcomes.push(o); } };
    await read(prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys, usage: usage as never, anthropicClient: async () => client([], 429) as never }));
    await read(prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys, usage: usage as never, anthropicClient: async () => client([{ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }], 429) as never }));
    expect(outcomes).toEqual([{ kind: "no-charge" }, { kind: "unknown" }]);
  });
  it("is false for anything that is not a marked provider error", () => {
    for (const e of [new ProviderHttpError(429, "GROQ", "x"), new Error("x"), null, undefined, "x", { status: 401 }]) expect(refusedUnbilled(e)).toBe(false);
  });
});
