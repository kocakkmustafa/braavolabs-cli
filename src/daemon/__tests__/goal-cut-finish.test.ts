/** A goal with a step that was cut off after its model call had left: with the switch on its result can be checked and finished, and the cut call stays counted. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../forge/client";
import { MAX_GOAL_TURNS, parkCutGoals, runGoal, type Ledger, type LedgerDeps } from "../ledger";
import { DEFAULT_MAX_TOKENS } from "../provider";
import { PROGRAM_ENDED, RunRegistry, stopEverything } from "../runs";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { UsageOutbox } from "../usage-outbox";

vi.mock("../../forge/client", () => ({ apiFetch: vi.fn() }));
const GOAL = "gl_12345678-1234-4123-8123-123456789abc";
const HASH = /^[a-f0-9]{64}$/;
const ACCOUNT = { apiUrl: "https://braavolabs.com/api/v1", owner: "tenant:owner" };
let dir = "";
const OUTBOX = () => join(dir, "usage.db");
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });
const plan = JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "Writer", instruction: "Draft the page" }] });
const verdict = (next: string) => JSON.stringify({ done: false, progressing: true, next, reason: "ok" });
const met = JSON.stringify({ done: true, progressing: true, next: "finish", reason: "ok" });

let store: DaemonStore; let companyId: string; let writer: string; let runs: RunRegistry; let daemon: Daemon | undefined; let outbox: UsageOutbox | undefined;
let model: ReturnType<typeof vi.fn>;
/** The model gives these answers, then one that never comes: only an ended request ends it. */
const says = (...texts: string[]) => {
  model = vi.fn(async (_url: unknown, init?: { signal?: AbortSignal }) => new Response(new ReadableStream({
    start(c) { init?.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); },
  }), { status: 200 }));
  for (const text of texts) model.mockResolvedValueOnce(sse(text));
};
const goal = () => store.getGoal(GOAL)!;
const ledger = () => JSON.parse(goal().ledger!) as Ledger;
const ledgerPatch = (patch: Partial<Ledger>) => store.updateGoal(GOAL, { ledger: JSON.stringify({ ...ledger(), ...patch }) });
const cutStep = () => store.goalTasks(GOAL).find(t => t.status === "CANCELLED")!;
const costs = () => store.db.prepare("SELECT agent_id, output_tokens, usd FROM cost_event ORDER BY rowid").all() as { agent_id: string; output_tokens: number; usd: number }[];
const keys = { get: () => "sk-made-up" };
const deps = (): LedgerDeps => {
  const own = { keys, fetchImpl: model as never, runs, usage: outbox?.forCompany(companyId) };
  return { ...own, runTask: (id, checkGoal) => runTask(store, id, { ...own, checkGoal }) };
};

function prepare(provider = "GROQ", budget = 10) {
  store = new DaemonStore(":memory:"); runs = new RunRegistry(() => store.stoppedAt() !== null);
  store.priceOverrides = { "GROQ/made-up": { inputPerM: 1, outputPerM: 1 } };
  companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: budget }).id;
  const manager = store.createAgent({ companyId, name: "GM", role: "ceo", provider, model: "made-up" }).id;
  writer = store.createAgent({ companyId, name: "Writer", role: "content-social", provider, model: "made-up", reportsToAgentId: manager }).id;
  store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Launch the page", body: "By Monday." });
}
beforeEach(() => { vi.mocked(apiFetch).mockReset(); prepare(); });
afterEach(async () => { await daemon?.close(); daemon = undefined; outbox?.close(); outbox = undefined; store.close(); });

/** The step's call is out, and never comes back by itself. */
async function out() {
  says(plan);
  const run = runGoal(store, GOAL, deps());
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(2));
  return { run };
}
const CUTS = {
  "a Stop": async () => { const { run } = await out(); stopEverything({ store, runs }, "phone"); await run; store.clearStopped(); },
  "a Stop of the step alone": async () => { const { run } = await out(); model.mockResolvedValueOnce(sse(verdict("replan"))).mockResolvedValueOnce(sse("no plan")); runs.stopTask(store.goalTasks(GOAL)[0]!.id); await run; },
  "the end of the program": async () => { const { run } = await out(); for (const id of [GOAL, store.goalTasks(GOAL)[0]!.id]) runs.stopTask(id, PROGRAM_ENDED); await run; },
  "a kill": async () => { await out(); restart(); },
};
/** The next program after a kill: nothing of the one before lives on in it. */
function restart() {
  runs = new RunRegistry(() => store.stoppedAt() !== null);
  if (outbox) { const file = outbox; outbox = undefined; file.close(); outbox = new UsageOutbox(OUTBOX()); }
  expect(parkCutGoals(store)).toBe(1);
}
/** Cut once, then run to a result that waits for its check. */
async function cutAndFinished(cut: keyof typeof CUTS = "a Stop") {
  await CUTS[cut]();
  says(...(cut === "a Stop of the step alone" ? [plan] : []), "A draft", met, "The page is drafted.");
  await runGoal(store, GOAL, deps());
  expect(ledger()).toMatchObject({ awaitingVerification: true });
  expect(cutStep()).toMatchObject({ result: null, conversation_id: null });
}
async function http(on = true) {
  daemon = new Daemon({ store, token: "t", version: "0", runs, ...(on ? { goalFinish: () => cfg } : {}), ...(outbox ? { usage: { outbox, account: () => ACCOUNT } } : {}) });
  const port = await daemon.listen(0);
  return async (method: string, path = "", body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/goals/${GOAL}${path}`, { method, headers: { Authorization: "Bearer t" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
}
const shown = async (on = true) => { const call = await http(on); const { goal } = (await call("GET")).body; await daemon!.close(); daemon = undefined; return goal; };
const pass = () => vi.mocked(apiFetch).mockImplementation(async (_, opts) => ({ result: { ...opts.body as object, tenantId: "tenant", userId: "owner", verifierId: "reviewer",
  verdict: "pass", evidenceSha256: "c".repeat(64), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 } }));

describe("a step cut off after its call had left", () => {
  it.each(Object.keys(CUTS) as (keyof typeof CUTS)[])("%s: the finished result can be checked and finished", async cut => {
    await cutAndFinished(cut);
    const call = await http();
    expect((await call("GET")).body.goal.reviewBudgetHash).toMatch(HASH);
    pass();
    expect((await call("POST", "/finish", { tenantId: "tenant" })).status).toBe(200);
    expect(goal()).toMatchObject({ status: "DONE", result: "The page is drafted." });
  });

  it("with the switch off it gets no check, as before", async () => {
    await cutAndFinished();
    expect((await shown(false)).reviewBudgetHash).toBeNull();
  });

  it("its call stays counted once at its worst case, and its attempt stays used", async () => {
    await cutAndFinished();
    expect(ledger().turns).toBe(5);
    expect(costs().map(c => c.output_tokens)).toEqual([5, DEFAULT_MAX_TOKENS, 5, 5, 5]);
    expect(costs()[1]!.agent_id).toBe(writer);
    ledgerPatch({ turns: MAX_GOAL_TURNS });
    expect(await runGoal(store, GOAL, deps(), "The prices are missing")).toMatchObject({ status: "WAITING", note: expect.stringContaining("used up its steps or attempts") });
  });

  it.each(["company", "employee"])("no check when the cut call used up the budget of the %s", async whose => {
    await cutAndFinished();
    const spent = store.db.prepare("SELECT SUM(usd) AS usd FROM cost_event").get() as { usd: number };
    const cut = costs()[1]!.usd;
    expect(cut).toBeGreaterThan(spent.usd / 2);
    // Without the cut call this budget would hold.
    if (whose === "company") store.setCompanyBudget(companyId, cut); else store.updateAgent(writer, { budgetUsdMonthly: cut });
    expect((await shown()).reviewBudgetHash).toBeNull();
  });

  it("no check while the cut call has no known price and a budget is set", async () => {
    await cutAndFinished();
    store.db.prepare("UPDATE cost_event SET priced = 0, usd = 0 WHERE output_tokens = ?").run(DEFAULT_MAX_TOKENS);
    expect((await shown()).reviewBudgetHash).toBeNull();
  });

  const without: Record<string, () => void> = {
    "the goal's own record of the cut": () => ledgerPatch({ cutSteps: undefined }),
    "a cost row for its call": () => { store.db.prepare("DELETE FROM cost_event WHERE output_tokens = ?").run(DEFAULT_MAX_TOKENS); },
    "a dispatch record": () => { store.db.prepare("DELETE FROM task_dispatch WHERE task_id = ?").run(cutStep().id); store.updateTask(cutStep().id, { note: "other" }); },
    "a dispatch that stayed open": () => { store.db.prepare("UPDATE task_dispatch SET completed = 1 WHERE task_id = ?").run(cutStep().id); },
    "a cost row of its own employee": () => { store.db.prepare("UPDATE cost_event SET agent_id = ? WHERE output_tokens = ?").run(goal().manager_agent_id, DEFAULT_MAX_TOKENS); },
    "a cost row of its own company": () => { store.db.prepare("UPDATE cost_event SET company_id = NULL WHERE output_tokens = ?").run(DEFAULT_MAX_TOKENS); },
    "the model its employee has now": () => { store.db.prepare("UPDATE cost_event SET model = 'other' WHERE output_tokens = ?").run(DEFAULT_MAX_TOKENS); },
    "the note of a cut": () => { store.updateTask(cutStep().id, { note: "stopped by budget: used up" }); },
    "the state cancelled": () => { store.updateTask(cutStep().id, { status: "OPEN" }); },
    "an empty result": () => { store.updateTask(cutStep().id, { result: "partial" }); },
    "a step without a conversation": () => { store.updateTask(cutStep().id, { conversationId: store.createConversation({ companyId, agentId: writer, provider: "GROQ", model: "made-up" }) }); },
    "an unlocked step": () => { store.updateTask(cutStep().id, { lockedByRunId: "tr_other" }); },
    "a finished step beside it": () => { store.db.prepare("DELETE FROM task WHERE status = 'DONE'").run(); },
  };
  it.each(Object.keys(without))("no check without %s", async what => {
    await cutAndFinished();
    expect((await shown()).reviewBudgetHash).toMatch(HASH);
    without[what]!();
    expect((await shown()).reviewBudgetHash).toBeNull();
  });

  it("a step cut off after the program had already booked and closed it is recorded at the next start, and booked once", async () => {
    await out();
    const step = store.goalTasks(GOAL)[0]!;
    store.recordCost({ companyId, agentId: writer, runId: step.locked_by_run_id!, provider: "GROQ", model: "made-up", inputTokens: 9, outputTokens: DEFAULT_MAX_TOKENS });
    store.updateTask(step.id, { status: "CANCELLED", note: "stopped by user", lockedByRunId: null });
    restart();
    expect(costs()).toHaveLength(2);
    expect(ledger().cutSteps).toEqual([step.id]);
  });

  it("two kills: both steps are recorded, and the result can be checked", async () => {
    await out(); restart();
    says();
    void runGoal(store, GOAL, deps());
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1));
    restart();
    expect(ledger().cutSteps).toEqual(store.goalTasks(GOAL).map(t => t.id));
    expect(ledger().cutSteps).toHaveLength(2);
    says("A draft", met, "The page is drafted.");
    await runGoal(store, GOAL, deps());
    expect((await shown()).reviewBudgetHash).toMatch(HASH);
  });

  it("a step that was finished when the program was killed is not recorded as cut", async () => {
    await out();
    store.updateTask(store.goalTasks(GOAL)[0]!.id, { status: "DONE", result: "A draft", lockedByRunId: null });
    restart();
    expect(ledger().cutSteps).toBeUndefined();
  });

  it("stays recorded when the goal goes on with something missing and is cut again", async () => {
    await cutAndFinished();
    says(plan);
    const run = runGoal(store, GOAL, deps(), "The prices are missing");
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(2));
    stopEverything({ store, runs }, "phone"); await run; store.clearStopped();
    says("Prices", met, "The page has prices.");
    await runGoal(store, GOAL, deps());
    expect(ledger().cutSteps).toHaveLength(2);
    expect((await shown()).reviewBudgetHash).toMatch(HASH);
  });
});

describe("with usage reports", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "goal-cut-")); outbox = new UsageOutbox(OUTBOX());
    expect(outbox.setLink(companyId, { platformCompanyId: "cmp_1", ...ACCOUNT })).toBe(true);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it.each(["a Stop", "a kill"] as const)("%s: the check waits until the cut call is reported, and states its worst case", async cut => {
    await cutAndFinished(cut);
    expect((await shown()).reviewBudget).toBeNull();
    const sent: { inputTokens: number | null }[] = [];
    await outbox!.flush(() => ({ ...ACCOUNT, send: async body => { sent.push(body as never); return { status: 201, body: { status: "recorded", costMicros: "1" } }; } }));
    expect(sent.filter(r => r.inputTokens === null)).toHaveLength(1);
    const posture = JSON.parse((await shown()).reviewBudget);
    expect(posture.reported.calls).toBe(5);
    expect(posture.company.spentUsd).toBeCloseTo(costs().reduce((sum, c) => sum + c.usd, 0), 9);
    expect(posture.participants.find((p: { agentId: string }) => p.agentId === writer).spentUsd).toBeGreaterThan(DEFAULT_MAX_TOKENS / 1e6);
  });
});
