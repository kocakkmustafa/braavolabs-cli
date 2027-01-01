/** The background program ends while a goal waits for the model: after the next start the goal can be run, and a finished result can be checked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { worstCaseTokens } from "../call-holds";
import { modelTextBytes } from "../../core/model-text";
import { reviewBudget } from "../goal-review-budget";
import { parkCutGoals, runGoal, type Ledger, type LedgerDeps } from "../ledger";
import { DEFAULT_MAX_TOKENS } from "../provider";
import { PROGRAM_ENDED, RunRegistry, stopEverything } from "../runs";
import { Daemon, type DaemonEvent } from "../server";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";

const GOAL = "gl_12345678-1234-4123-8123-123456789abc";
const AGAIN = "cut off: the background program ended; run the goal again to go on";
const CHECK = "cut off: the background program ended; the result still waits for its check";
const STEP = "cut off: the background program ended";

const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });
const plan = (...steps: string[]) => JSON.stringify({ facts: [], assumptions: [], plan: steps.map(instruction => ({ assignee: "Writer", instruction })) });
const verdict = (done: boolean, next = "continue", progressing = true) => JSON.stringify({ done, progressing, next, reason: "ok" });

let store: DaemonStore; let companyId: string; let manager: string; let writer: string; let runs: RunRegistry; let daemon: Daemon | undefined;
let model: ReturnType<typeof vi.fn>; let read: ((url: string) => Promise<string>) | undefined;

/** The model gives these answers, then one that never comes: only an ended request ends it. */
const says = (...texts: string[]) => {
  model = vi.fn(async (_url: unknown, init?: { signal?: AbortSignal }) => new Response(new ReadableStream({
    start(c) { init?.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); },
  }), { status: 200 }));
  for (const text of texts) model.mockResolvedValueOnce(sse(text));
};
const asked = () => model.mock.calls.map(([, init]) => (JSON.parse(init.body).messages as { content: string }[]).map(m => m.content));
const goal = () => store.getGoal(GOAL)!;
const ledger = () => JSON.parse(goal().ledger!) as Ledger;
const steps = () => store.goalTasks(GOAL);
const costs = () => store.db.prepare("SELECT agent_id, run_id, input_tokens, output_tokens FROM cost_event ORDER BY rowid").all() as { agent_id: string; run_id: string; input_tokens: number; output_tokens: number }[];
const worst = (texts: string[]) => ({ input_tokens: worstCaseTokens(modelTextBytes(texts.length > 1 ? texts[0]! : "", texts.at(-1)!)), output_tokens: DEFAULT_MAX_TOKENS });
const keys = { get: () => "sk-made-up" };
const deps = (): LedgerDeps => ({ keys, fetchImpl: model as never, runs,
  runTask: (id, checkGoal) => runTask(store, id, { keys, fetchImpl: model as never, runs, checkGoal, ...(read ? { browser: { read } as never } : {}) }) });

/** Runs the goal until the model is asked for this call, and leaves it there, as a killed program does. */
async function leaveAt(calls: number, missing?: string) {
  void runGoal(store, GOAL, deps(), missing);
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(calls));
  expect(goal().status).toBe("RUNNING");
}
/** The next program: nothing of the one before lives on in it. */
const start = () => { runs = new RunRegistry(() => store.stoppedAt() !== null); return parkCutGoals(store); };
const cut = async (calls: number, missing?: string) => { await leaveAt(calls, missing); expect(start()).toBe(1); };

function prepare(provider = "OLLAMA", monthlyBudgetUsd?: number) {
  store = new DaemonStore(":memory:"); runs = new RunRegistry(() => store.stoppedAt() !== null); read = undefined;
  store.priceOverrides = { "GROQ/made-up": { inputPerM: 1, outputPerM: 1 } };
  companyId = store.createCompany({ name: "Example", ...(monthlyBudgetUsd ? { monthlyBudgetUsd } : {}) }).id;
  manager = store.createAgent({ companyId, name: "GM", role: "ceo", provider, model: "made-up" }).id;
  writer = store.createAgent({ companyId, name: "Writer", role: "content-social", provider, model: "made-up", reportsToAgentId: manager }).id;
  store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Launch the page", body: "By Monday." });
}
beforeEach(() => prepare());
afterEach(async () => { await daemon?.close(); daemon = undefined; store.close(); });

/** The goal ran to its end once and waits for its check. */
async function finished() {
  says(plan("Draft the page"), "A draft", verdict(true, "finish"), "The page is drafted.");
  expect((await runGoal(store, GOAL, deps())).status).toBe("WAITING");
  expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 4 });
}

describe("a start after the program was killed while a goal waited for the model", () => {
  it("first plan: the goal waits and can be run to its end", async () => {
    says();
    await cut(1);
    expect(goal()).toMatchObject({ status: "WAITING", note: AGAIN, result: null });
    expect(ledger().turns).toBe(1);
    expect(ledger().calling).toBeUndefined();
    says(plan("Draft the page"), "A draft", verdict(true, "finish"), "The page is drafted.");
    await runGoal(store, GOAL, deps());
    expect(goal()).toMatchObject({ status: "WAITING", result: expect.stringContaining("The page is drafted.") });
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 5 });
  });

  it("a step: it is closed, its employee is free, and it runs again as a new step", async () => {
    says(plan("Draft the page"));
    await cut(2);
    const [step] = steps();
    expect(step).toMatchObject({ status: "CANCELLED", note: STEP, locked_by_run_id: null, ended_at: expect.any(String) });
    expect(store.getAgent(writer)!.status).toBe("idle");
    expect(goal()).toMatchObject({ status: "WAITING", note: AGAIN });
    says("A draft", verdict(true, "finish"), "The page is drafted.");
    await runGoal(store, GOAL, deps());
    expect(steps().map(s => [s.title, s.status])).toEqual([["Draft the page", "CANCELLED"], ["Draft the page", "DONE"]]);
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 5 });
    expect(reviewBudget(store, goal(), steps())).toBeNull(); // a call may have left for the first one
  });

  it("the check of a finished step: the check is asked again, the step is not", async () => {
    says(plan("Draft the page"), "A draft");
    await cut(3);
    says(verdict(true, "finish"), "The page is drafted.");
    await runGoal(store, GOAL, deps());
    expect(steps()).toHaveLength(1);
    expect(ledger()).toMatchObject({ awaitingVerification: true, progress: [{ step: 1, done: true }] });
  });

  it("the summary: only the summary is asked again", async () => {
    says(plan("Draft the page", "Publish it"), "A draft", verdict(true, "finish"));
    await cut(4);
    says("The page is drafted.");
    await runGoal(store, GOAL, deps());
    expect(model).toHaveBeenCalledTimes(1);
    expect(steps()).toHaveLength(1);
    expect(goal()).toMatchObject({ status: "WAITING", result: expect.stringContaining("The page is drafted.") });
  });

  it("a new plan for a stalled goal: the new plan is asked first, no old step runs", async () => {
    says(plan("Draft the page", "Publish it"), "A draft", verdict(false));
    await cut(4);
    store.updateGoal(GOAL, { status: "STALLED" });
    says();
    await cut(1);
    says(plan("Ask for the prices"), "Prices", verdict(true, "finish"), "Done.");
    await runGoal(store, GOAL, deps());
    expect(asked()[0]![0]).toContain("You are re-planning");
    expect(steps().filter(s => s.status === "DONE").map(s => s.title)).toEqual(["Draft the page", "Ask for the prices"]);
  });

  it("leaves every goal alone that was not running", () => {
    for (const status of ["OPEN", "WAITING", "STALLED", "FAILED", "DONE"]) {
      store.updateGoal(GOAL, { status, note: "kept", ledger: "{\"turns\":3}" });
      const before = goal();
      expect(start()).toBe(0);
      expect(goal()).toEqual(before);
    }
  });

  it("parks a goal with an unreadable ledger, and one without a ledger", () => {
    store.updateGoal(GOAL, { status: "RUNNING" });
    expect(start()).toBe(1);
    expect(goal()).toMatchObject({ status: "WAITING", ledger: null });
    store.updateGoal(GOAL, { status: "RUNNING", ledger: "{" });
    expect(start()).toBe(1);
    expect(goal()).toMatchObject({ status: "WAITING", ledger: "{" });
  });

  it("keeps a step a person opened again, and closes one that was made but never claimed", async () => {
    says(plan("Draft the page"), "A draft");
    await leaveAt(3);
    store.updateTask(steps()[0]!.id, { status: "OPEN" });
    const made = store.createTask({ companyId, title: "Publish it", createdBy: manager, origin: "goal", assigneeAgentId: writer });
    store.setTaskGoal(made.id, GOAL);
    start();
    expect(steps().map(s => s.status)).toEqual(["OPEN", "CANCELLED"]);
  });

  it("writes the state into the goal's note in the company memory", async () => {
    says(plan("Draft the page"));
    await leaveAt(2);
    const write = vi.fn(() => { throw new Error("disk full"); });
    expect(parkCutGoals(store, { write } as never)).toBe(1);
    expect(write).toHaveBeenCalledWith(companyId, "notes/goal-12345678.md", expect.stringContaining("Status: WAITING"), manager, "goal");
  });
});

describe("a finished result", () => {
  it("can still be checked when going on was cut off before the new plan", async () => {
    await finished();
    const before = goal();
    says();
    await cut(1, "The prices are missing");
    expect(goal()).toMatchObject({ status: "WAITING", note: CHECK, result: before.result });
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 5, missing: [] });
    expect(reviewBudget(store, goal(), steps())).toMatch(/^[a-f0-9]{64}$/);
    // A plain run is refused as before, and the text can be sent again.
    expect(await runGoal(store, GOAL, deps())).toMatchObject({ status: "WAITING", note: "independent verification required" });
    says(plan("Add the prices"), "Prices", verdict(true, "finish"), "The page has prices.");
    await runGoal(store, GOAL, deps(), "The prices are missing");
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 9, missing: ["The prices are missing"] });
    // Going on a second time: only the newest text is taken back.
    says();
    await cut(1, "The pictures too");
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 10, missing: ["The prices are missing"] });
    expect(goal().result).toContain("The page has prices.");
  });

  it("is not offered for a check any more once the new plan is there; the goal goes on with it", async () => {
    await finished();
    says(plan("Add the prices"));
    await cut(2, "The prices are missing");
    expect(goal()).toMatchObject({ status: "WAITING", note: AGAIN });
    expect(ledger()).toMatchObject({ awaitingVerification: false, missing: ["The prices are missing"] });
    says("Prices", verdict(true, "finish"), "The page has prices.");
    await runGoal(store, GOAL, deps());
    expect(steps().map(s => s.title)).toEqual(["Draft the page", "Add the prices", "Add the prices"]);
    expect(ledger().awaitingVerification).toBe(true);
  });

  it("can be checked when a step was cut off before anything was sent for it", async () => {
    says(plan("Read https://example.com/page"));
    read = vi.fn(() => new Promise<string>(() => undefined));
    void runGoal(store, GOAL, deps());
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    expect(start()).toBe(1);
    expect(costs()).toHaveLength(1); // the plan; nothing for the step
    read = undefined;
    says("A draft", verdict(true, "finish"), "The page is drafted.");
    await runGoal(store, GOAL, deps());
    expect(steps().map(s => s.status)).toEqual(["CANCELLED", "DONE"]);
    expect(reviewBudget(store, goal(), steps())).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("the budget after a cut", () => {
  beforeEach(() => { store.close(); prepare("GROQ", 10); });

  it("counts a manager call at its worst case, once", async () => {
    says();
    await cut(1);
    expect(costs()).toEqual([{ agent_id: manager, run_id: GOAL, ...worst(asked()[0]!) }]);
    expect(start()).toBe(0);
    expect(costs()).toHaveLength(1);
  });

  it("counts a step's call at its worst case, under the run of the step", async () => {
    says(plan("Draft the page"));
    await leaveAt(2);
    const run = steps()[0]!.locked_by_run_id;
    start();
    expect(costs()).toEqual([{ agent_id: manager, run_id: GOAL, input_tokens: 20, output_tokens: 5 }, { agent_id: writer, run_id: run, ...worst(asked()[1]!) }]);
  });

  it.each([["the manager", 1], ["an employee", 2]] as const)("counts a call of %s at the model it went to, also when another one was chosen meanwhile", async (_, calls) => {
    says(...[plan("Draft the page")].slice(0, calls - 1));
    await leaveAt(calls);
    for (const id of [manager, writer]) store.db.prepare("UPDATE agent SET provider = 'OLLAMA', model = 'local' WHERE id = ?").run(id);
    start();
    const last = store.db.prepare("SELECT agent_id, provider, model, output_tokens, priced FROM cost_event ORDER BY rowid DESC LIMIT 1").get();
    expect(last).toEqual({ agent_id: calls === 1 ? manager : writer, provider: "GROQ", model: "made-up", output_tokens: DEFAULT_MAX_TOKENS, priced: 1 });
  });

  it("counts nothing for a call that had already been counted", async () => {
    says(plan("Draft the page"), "A draft");
    await leaveAt(3);
    expect(costs()).toHaveLength(2);
    store.updateGoal(GOAL, { ledger: JSON.stringify({ ...ledger(), calling: { agentId: writer, provider: "GROQ", model: "made-up", inputBytes: 5, taskId: steps()[0]!.id } }) });
    start();
    expect(costs()).toHaveLength(2);
    expect(steps()[0]!.status).toBe("DONE");
  });

  it("a finished goal keeps no call in its ledger", async () => {
    await finished();
    expect(ledger().calling).toBeUndefined();
    expect(costs()).toHaveLength(4);
  });

  it("a call that broke off is counted once, and not again after the next start", async () => {
    says();
    model.mockRejectedValueOnce(new Error("connection lost"));
    expect((await runGoal(store, GOAL, deps())).status).toBe("FAILED");
    expect(ledger().calling).toBeUndefined();
    expect(costs()).toEqual([{ agent_id: manager, run_id: GOAL, ...worst(asked()[0]!) }]);
  });
});

describe("the program ends by itself while a goal runs", () => {
  async function http() {
    const events: DaemonEvent[] = [];
    daemon = new Daemon({ store, token: "t", version: "0", runs, runGoal: (id, missing) => runGoal(store, id, deps(), missing), goalFinish: () => ({ apiUrl: "http://made-up", token: "t" }) });
    daemon.onEvent(event => events.push(event));
    const port = await daemon.listen(0);
    const call = (path: string, body?: unknown, method = "POST") => fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { Authorization: "Bearer t" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { call, events };
  }

  it("parks the goal, counts the cut call, and tells who listens before it closes", async () => {
    store.close(); prepare("GROQ", 10);
    says(plan("Draft the page"));
    const { call, events } = await http();
    const heard = call("/events", undefined, "GET").then(r => r.text());
    expect((await call(`/goals/${GOAL}/run`)).status).toBe(202);
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(2));
    events.length = 0;
    await daemon!.close();
    expect(goal()).toMatchObject({ status: "WAITING", note: AGAIN });
    expect(ledger().calling).toBeUndefined();
    expect(steps()).toMatchObject([{ status: "CANCELLED", note: STEP }]);
    expect(costs()).toHaveLength(2);
    expect(costs()[1]).toMatchObject(worst(asked()[1]!));
    expect(events.at(-1)).toMatchObject({ type: "goal.changed", goalId: GOAL });
    expect(await heard).toContain("goal.changed");
    expect(runs.size).toBe(0);
    expect(start()).toBe(0);
  });

  it("parks a goal that was going on before its new plan, ready for its check", async () => {
    await finished();
    says();
    const { call } = await http();
    expect((await call(`/goals/${GOAL}/again`, { missing: "The prices are missing" })).status).toBe(202);
    await daemon!.close();
    expect(goal()).toMatchObject({ status: "WAITING", note: CHECK });
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 5 });
  });

  it("starts no goal once it is ending", async () => {
    says();
    const { call } = await http();
    daemon!.endQuestions();
    expect((await call(`/goals/${GOAL}/run`)).status).toBe(409);
    expect(goal().status).toBe("OPEN");
    expect(model).not.toHaveBeenCalled();
  });

  it("does not wait for ever for a goal that does not end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      daemon = new Daemon({ store, token: "t", version: "0", runs, runGoal: id => { runs.register("goal", id); store.updateGoal(id, { status: "RUNNING" }); return new Promise(() => undefined); } });
      const port = await daemon.listen(0);
      await fetch(`http://127.0.0.1:${port}/v1/goals/${GOAL}/run`, { method: "POST", headers: { Authorization: "Bearer t", Connection: "close" } });
      let closed = false;
      const end = daemon.close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      await end;
      daemon = undefined;
    } finally { vi.useRealTimers(); }
  });

  it("a person's Stop keeps its own words", async () => {
    says(plan("Draft the page"));
    const run = runGoal(store, GOAL, deps());
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(2));
    stopEverything({ store, runs }, "phone");
    runs.stopTask(GOAL, PROGRAM_ENDED);
    expect(await run).toMatchObject({ status: "WAITING", note: expect.stringContaining("stopped by the user") });
    expect(steps()[0]!.note).toBe("stopped by user");
  });
});
