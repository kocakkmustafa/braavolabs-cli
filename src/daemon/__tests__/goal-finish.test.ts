/** A checked goal is finished once, or goes on with what is missing, inside the same limits. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../forge/client";
import { goalRevision } from "../goal-verification";
import { MAX_GOAL_TURNS, MAX_STEPS, runGoal, type Ledger, type LedgerDeps } from "../ledger";
import { worstCaseTokens } from "../call-holds";
import { DEFAULT_MAX_TOKENS, SpendHoldRefused, type CallGate } from "../provider";
import { RunRegistry } from "../runs";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";

vi.mock("../../forge/client", () => ({ apiFetch: vi.fn() }));
const GOAL = "gl_12345678-1234-4123-8123-123456789abc";
const UNVERIFIED = "independent verification required";
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };

const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });
const plan = (...steps: string[]) => JSON.stringify({ facts: [], assumptions: [], plan: steps.map(instruction => ({ assignee: "Writer", instruction })) });
const verdict = (done: boolean, next = "continue") => JSON.stringify({ done, progressing: true, next, reason: "ok" });

let store: DaemonStore; let companyId: string; let manager: string; let runs: RunRegistry; let daemon: Daemon | undefined;
let model: ReturnType<typeof vi.fn>;
const asked = () => model.mock.calls.map(([, init]) => (JSON.parse(init.body).messages as { content: string }[]).map(m => m.content).join("\n"));
const says = (...texts: string[]) => { model.mockReset(); for (const text of texts) model.mockResolvedValueOnce(sse(text)); model.mockImplementation(async () => { throw new Error("no more answers"); }); };
const goal = () => store.getGoal(GOAL)!;
const ledger = () => JSON.parse(goal().ledger!) as Ledger;
const keys = { get: () => "sk-made-up" };
let gate: CallGate | undefined;
const deps = (): LedgerDeps => ({ keys, gate, fetchImpl: model as never, runs, runTask: (id, checkGoal) => runTask(store, id, { keys, fetchImpl: model as never, runs, checkGoal }) });

/** The daemon as `braavo daemon run` builds it, with the switch on unless said otherwise. */
async function http(on = true) {
  daemon = new Daemon({ store, token: "t", version: "0", runs, runGoal: (id, missing) => runGoal(store, id, deps(), missing), ...(on ? { goalFinish: () => cfg } : {}) });
  const port = await daemon.listen(0);
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  };
}
const finish = async (call: Awaited<ReturnType<typeof http>>, body: unknown = { tenantId: "tenant" }) => call("POST", `/goals/${GOAL}/finish`, body);
const again = async (call: Awaited<ReturnType<typeof http>>, missing: unknown = "The prices are missing") => call("POST", `/goals/${GOAL}/again`, { missing });
const settled = () => vi.waitFor(() => expect(goal().status).not.toBe("RUNNING"));

/** What a separate reviewer published for the goal, as the server answers it. */
const pass = (patch: Record<string, unknown> = {}, before: () => void = () => undefined) => vi.mocked(apiFetch).mockImplementation(async (_, opts) => {
  before();
  return { result: { ...opts.body as object, tenantId: "tenant", userId: "owner", verifierId: "reviewer", verdict: "pass",
    evidenceSha256: "c".repeat(64), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000, ...patch } };
});

/** A goal that really ran one step and now waits for a check. */
async function prepare(provider = "OLLAMA", name = "local") {
  gate = undefined;
  vi.mocked(apiFetch).mockReset(); model = vi.fn();
  store = new DaemonStore(":memory:"); runs = new RunRegistry(() => store.stoppedAt() !== null);
  companyId = store.createCompany({ name: "Example", monthlyBudgetUsd: 10 }).id;
  manager = store.createAgent({ companyId, name: "GM", role: "ceo", provider, model: name }).id;
  store.priceOverrides = { [`GROQ/${name}`]: { inputPerM: 1, outputPerM: 1 } };
  store.createAgent({ companyId, name: "Writer", role: "content-social", provider, model: name, reportsToAgentId: manager });
  store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Launch the page", body: "By Monday." });
  says(plan("Draft the page"), "A draft", verdict(true, "finish"), "The page is drafted.");
  expect(await runGoal(store, GOAL, deps())).toEqual({ status: "WAITING", note: UNVERIFIED });
  expect(ledger().turns).toBe(4);
}
beforeEach(() => prepare());
afterEach(async () => { await daemon?.close(); daemon = undefined; store.close(); });

describe("finish a goal an independent verifier has passed", () => {
  it("asks the server itself, finishes the goal once and keeps who checked what and when", async () => {
    const call = await http();
    const revision = goalRevision({ tenantId: "tenant", companyId, goalId: GOAL }, (await call("GET", `/goals/${GOAL}`)).body);
    pass();
    const done = await finish(call);
    expect(done.status).toBe(200);
    const kept = { verifierId: "reviewer", at: expect.stringMatching(/^\d{4}-.*Z$/), evidenceSha256: "c".repeat(64), revision };
    expect(done.body).toEqual({ id: GOAL, status: "DONE", verification: kept });
    expect(goal()).toMatchObject({ status: "DONE", note: null, result: "The page is drafted." });
    expect(ledger()).toMatchObject({ awaitingVerification: false, verification: kept, turns: 4 });
    expect(store.recentActivity(companyId, 1)[0]).toMatchObject({ actor: "reviewer", verb: "goal-verified", summary: "Launch the page" });

    const before = goal();
    expect((await finish(call)).status).toBe(409);
    expect((await again(call)).status).toBe(409);
    expect((await call("POST", `/goals/${GOAL}/run`)).status).toBe(409);
    expect(goal()).toEqual(before);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("uses a new nonce every time and does not take the answer to an earlier question", async () => {
    const call = await http();
    const answers: any[] = [];
    pass({ verdict: "none" });
    await finish(call);
    vi.mocked(apiFetch).mockImplementation(async (_, opts) => { answers.push(opts.body); return { result: null }; });
    await finish(call); await finish(call);
    expect(answers[0].nonce).toMatch(/^[a-f0-9]{64}$/);
    expect(answers[1].nonce).not.toBe(answers[0].nonce);
    pass({ nonce: answers[0].nonce });
    expect((await finish(call)).status).toBe(409);
    expect(goal().status).toBe("WAITING");
  });

  it("does not believe a pass the caller hands in", async () => {
    const call = await http();
    const revision = goalRevision({ tenantId: "tenant", companyId, goalId: GOAL }, (await call("GET", `/goals/${GOAL}`)).body);
    vi.mocked(apiFetch).mockResolvedValue({ result: null });
    const row = { verdict: "pass", revision, verifierId: "reviewer", userId: "owner", evidenceSha256: "c".repeat(64), issuedAt: Date.now(), expiresAt: Date.now() + 60_000 };
    expect((await finish(call, { tenantId: "tenant", ...row, result: row, verification: row })).status).toBe(409);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(goal()).toMatchObject({ status: "WAITING", note: UNVERIFIED });
  });

  it.each([
    ["an expired pass", { issuedAt: Date.now() - 90_000, expiresAt: Date.now() - 1 }],
    ["a pass for another revision", { revision: "d".repeat(64) }],
    ["a pass for another goal", { goalId: "gl_87654321-1234-4123-8123-123456789abc" }],
    ["the person as their own verifier", { verifierId: "owner" }],
    ["another workspace", { tenantId: "other" }],
    ["a pass without evidence", { evidenceSha256: "" }],
  ])("leaves the goal waiting, unchanged: %s", async (_, patch) => {
    const call = await http(), before = goal();
    pass(patch);
    const refused = await finish(call);
    expect(refused).toEqual({ status: 409, body: { error: expect.stringContaining("still waits") } });
    expect(goal()).toEqual(before);
  });

  it("does not take the manager of the goal as its verifier", async () => {
    const call = await http();
    pass({ verifierId: manager });
    expect((await finish(call)).status).toBe(409);
    expect(goal().status).toBe("WAITING");
  });

  it("leaves the goal waiting when the server cannot be reached", async () => {
    const call = await http(), before = goal();
    vi.mocked(apiFetch).mockRejectedValue(new Error("connect ECONNREFUSED secret-host"));
    const refused = await finish(call);
    expect(refused).toEqual({ status: 502, body: { error: expect.stringContaining("gave no answer") } });
    expect(refused.body.error).not.toContain("secret-host");
    expect(goal()).toEqual(before);
  });

  it("leaves the goal waiting when a task changes between asking and writing", async () => {
    const call = await http();
    const task = store.goalTasks(GOAL)[0];
    pass({}, () => store.updateTask(task.id, { result: "Something else" }));
    expect((await finish(call)).status).toBe(409);
    expect(goal().status).toBe("WAITING");
  });

  it("compares the revision and the end of the pass again at the moment of writing", async () => {
    const { finishGoal } = await import("../goal-verification");
    const binding = { tenantId: "tenant", companyId, goalId: GOAL };
    const read = (change?: () => void) => {
      let n = 0;
      return () => { if (++n === 3) change?.(); return { goal: { ...goal(), ledger: ledger(), reviewBudgetHash: "a".repeat(64) }, tasks: store.goalTasks(GOAL) } as never; };
    };
    pass();
    const task = store.goalTasks(GOAL)[0];
    expect(await finishGoal(store, cfg, binding, read(() => store.updateTask(task.id, { result: "Changed last" })))).toBeNull();
    expect(goal().status).toBe("WAITING");
    const real = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      expect(await finishGoal(store, cfg, binding, read(() => clock.mockReturnValue(real + 120_000)))).toBeNull();
    } finally { clock.mockRestore(); }
    expect(goal().status).toBe("WAITING");
    expect(await finishGoal(store, cfg, binding, read())).toMatchObject({ verifierId: "reviewer" });
    expect(goal().status).toBe("DONE");
  });

  it("two finishes at the same time set the goal once", async () => {
    const call = await http();
    pass();
    const both = await Promise.all([finish(call), finish(call)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(store.recentActivity(companyId, 20).filter((a: any) => a.verb === "goal-verified")).toHaveLength(1);
  });

  it("does not finish while everything is stopped, and asks nobody", async () => {
    const call = await http();
    store.setStopped("local"); pass();
    expect(await finish(call)).toEqual({ status: 409, body: { error: expect.stringContaining("stopped by the user") } });
    expect(apiFetch).not.toHaveBeenCalled();
    expect(goal().status).toBe("WAITING");
  });

  it("the store writes DONE only over a goal that waits for its check, and not when the state differs", () => {
    const done = { verification: { verifierId: "reviewer", at: "2026-12-31T00:00:00.000Z", evidenceSha256: "c".repeat(64), revision: "d".repeat(64) }, result: null };
    const waiting = goal().ledger!;
    const change = (status: string, l: string, still = true) => { store.updateGoal(GOAL, { status, ledger: l }); const before = goal(); expect(store.finishGoal(GOAL, () => still, done)).toBe(false); expect(goal()).toEqual(before); };
    change("RUNNING", waiting);
    change("WAITING", JSON.stringify({ ...JSON.parse(waiting), awaitingVerification: false }));
    change("WAITING", waiting, false);
    expect(() => store.finishGoal(GOAL, () => { throw new Error("cannot read"); }, done)).toThrow("cannot read");
    expect(store.finishGoal("gl_none", () => true, done)).toBe(false);
    expect(store.finishGoal(GOAL, () => true, done)).toBe(true); // the transaction before it was closed
  });
});

describe("go on with what is missing", () => {
  it("gives the text to the manager, keeps the work and the used turns, and waits for a check again", async () => {
    const call = await http();
    says(plan("Add the prices"), "Prices added", verdict(true, "finish"), "Page with prices.");
    expect((await again(call)).status).toBe(202);
    await settled();
    expect(goal()).toMatchObject({ status: "WAITING", note: UNVERIFIED, result: "Unverified manager summary: Page with prices." });
    expect(ledger()).toMatchObject({ turns: 8, awaitingVerification: true, missing: ["The prices are missing"] });
    expect(ledger().plan.map(s => s.instruction)).toEqual(["Draft the page", "Add the prices"]);
    expect(store.goalTasks(GOAL).map(t => t.title)).toEqual(["Draft the page", "Add the prices"]);
    // The manager hears it when planning, when judging the step and when summing up.
    for (const i of [0, 2, 3]) expect(asked()[i]).toContain("The prices are missing");
    expect(apiFetch).not.toHaveBeenCalled(); // nobody is asked in the background
  });

  it("does not call the goal ready for a check because of a step from before", async () => {
    const call = await http();
    says(plan("Add the prices"), verdict(false, "finish"), "It did not work.");
    const failing = vi.fn(async (id: string) => { store.updateTask(id, { status: "FAILED", note: "provider error" }); return { outcome: "failed" }; });
    await daemon!.close();
    daemon = new Daemon({ store, token: "t", version: "0", runs, goalFinish: () => cfg, runGoal: (id, missing) => runGoal(store, id, { ...deps(), runTask: failing }, missing) });
    void call;
    const port = await daemon.listen(0);
    const res = await fetch(`http://127.0.0.1:${port}/v1/goals/${GOAL}/again`, { method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify({ missing: "Prices" }) });
    expect(res.status).toBe(202);
    await settled();
    expect(goal().status).toBe("FAILED");
    expect(ledger().awaitingVerification).toBe(false);
  });

  it("stops at the same turn limit, counted from the first run", async () => {
    const call = await http();
    store.updateGoal(GOAL, { ledger: JSON.stringify({ ...ledger(), turns: MAX_GOAL_TURNS - 4 }) });
    says(plan("One", "Two"), "One done", verdict(false), "Two done");
    expect((await again(call)).status).toBe(202);
    await settled();
    expect(goal()).toMatchObject({ status: "WAITING", note: "goal turn limit reached" });
    expect(ledger().turns).toBe(MAX_GOAL_TURNS);
    expect(model).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["turns", (l: Ledger) => ({ ...l, turns: MAX_GOAL_TURNS - 3 })],
    ["steps", (l: Ledger) => ({ ...l, progress: Array(MAX_STEPS).fill(l.progress[0]) })],
  ])("changes nothing when no round fits any more: %s", async (_, used) => {
    const call = await http();
    store.updateGoal(GOAL, { ledger: JSON.stringify(used(ledger())) });
    const before = goal();
    says();
    expect((await again(call)).status).toBe(409);
    expect(goal()).toEqual(before);
    expect(model).not.toHaveBeenCalled();
  });

  it("changes nothing when the budget is used up, so a check stays possible", async () => {
    const call = await http(), before = goal();
    store.setCompanyBudget(companyId, 0);
    says();
    const refused = await again(call);
    expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining("budget") } });
    expect(goal()).toEqual(before);
    expect(model).not.toHaveBeenCalled();
  });

  it("refuses at once when the budget has room for a call, but not for this text", async () => {
    store.close(); await prepare("GROQ", "made-up");
    const call = await http();
    const { usd: spent } = store.db.prepare("SELECT SUM(usd) AS usd FROM cost_event").get() as { usd: number };
    store.setCompanyBudget(companyId, spent + (worstCaseTokens(0) + DEFAULT_MAX_TOKENS + 300) / 1e6);
    const before = goal();
    says();
    expect(await again(call)).toMatchObject({ status: 409, body: { error: expect.stringContaining("cannot cover the next call") } });
    expect(goal()).toEqual(before);
    expect(model).not.toHaveBeenCalled();
    // The result can be accepted after all, without another paid call.
    store.setCompanyBudget(companyId, 10); pass();
    expect((await finish(call)).status).toBe(200);
    expect(model).not.toHaveBeenCalled();
  });

  it.each([
    ["the platform holds the call back", 4, "no room on the platform", () => { says(); gate = { reserve: async () => { throw new SpendHoldRefused("no room on the platform"); } }; }],
    ["the model cannot be reached", 5, "Provider request failed", () => says()],
    ["the manager gives no usable plan", 5, "usable plan", () => says("I would rather not.")],
  ])("stays ready for a check when no new plan came: %s", async (_, turns, note, broken) => {
    store.close(); await prepare("GROQ", "made-up");
    const call = await http(), before = goal();
    broken();
    expect((await again(call)).status).toBe(202);
    await settled();
    expect(goal()).toMatchObject({ status: "WAITING", note: expect.stringContaining(note), result: before.result });
    expect(ledger()).toEqual({ ...JSON.parse(before.ledger!), turns });
    expect(store.goalTasks(GOAL)).toHaveLength(1);
    pass();
    expect((await finish(call)).status).toBe(200);
  });

  it("Stop still ends it; before a new plan the goal stays ready for a check", async () => {
    const call = await http();
    says();
    model.mockImplementationOnce(async () => { await call("POST", "/stop"); return sse(plan("Never run")); });
    expect((await again(call)).status).toBe(202);
    await settled();
    expect(goal()).toMatchObject({ status: "WAITING", note: expect.stringContaining("stopped by the user") });
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 5 });
    expect(ledger().missing).toBeUndefined();
    expect(store.goalTasks(GOAL)).toHaveLength(1);
    expect((await again(call)).status).toBe(409);
    await call("POST", "/resume");
    says(plan("Add the prices"), "Prices added", verdict(true, "finish"), "Page with prices.");
    expect((await again(call)).status).toBe(202);
    await settled();
    expect(ledger()).toMatchObject({ awaitingVerification: true, turns: 9 });
    expect(store.goalTasks(GOAL)).toHaveLength(2);
  });

  it("a Stop after the new plan parks it, and a plain run goes on with the text", async () => {
    const call = await http();
    says(plan("Add the prices"));
    model.mockImplementationOnce(async () => { await call("POST", "/stop"); return sse("late"); });
    expect((await again(call)).status).toBe(202);
    await settled();
    expect(goal()).toMatchObject({ status: "WAITING", note: expect.stringContaining("stopped by the user") });
    expect(ledger()).toMatchObject({ awaitingVerification: false, missing: ["The prices are missing"] });
    pass();
    await call("POST", "/resume");
    expect((await finish(call)).status).toBe(409);
    says("Prices added", verdict(true, "finish"), "Page with prices.");
    expect((await call("POST", `/goals/${GOAL}/run`)).status).toBe(202);
    await settled();
    expect(asked()[1]).toContain("The prices are missing");
    expect(ledger()).toMatchObject({ awaitingVerification: true });
  });

  it("an earlier pass does not finish the goal after it went on", async () => {
    const call = await http();
    says(plan("Add the prices"), "Prices added", verdict(true, "finish"), "Page with prices.");
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let body: any;
    vi.mocked(apiFetch).mockImplementation(async (_, opts) => { body = opts.body; await held; return { result: { ...body, tenantId: "tenant", userId: "owner", verifierId: "reviewer", verdict: "pass", evidenceSha256: "c".repeat(64), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 } }; });
    const early = finish(call);
    await vi.waitFor(() => expect(body).toBeDefined());
    expect((await again(call)).status).toBe(202);
    await settled();
    release();
    expect((await early).status).toBe(409);
    expect(goal()).toMatchObject({ status: "WAITING", note: UNVERIFIED });
  });

  it("a goal that stalled runs its new plan from the first new step", async () => {
    store.updateGoal(GOAL, { status: "STALLED", ledger: JSON.stringify({ ...ledger(), awaitingVerification: false, finalizing: false }) });
    says(plan("Second", "Third"), "Second done", verdict(false), "Third done", verdict(true, "finish"), "All done.");
    expect((await runGoal(store, GOAL, deps())).status).toBe("WAITING");
    expect(store.goalTasks(GOAL).map(t => t.title)).toEqual(["Draft the page", "Second", "Third"]);
  });

  it("without its manager a goal cannot go on and is left as it was; a plain run still ends it", async () => {
    const before = goal();
    vi.spyOn(store, "getAgent").mockReturnValue(undefined);
    expect(await runGoal(store, GOAL, deps(), "The prices")).toEqual({ status: "WAITING", note: "the manager is gone" });
    expect(goal()).toEqual(before);
    expect(await runGoal(store, GOAL, deps())).toEqual({ status: "FAILED", note: "the manager is gone" });
  });

  it("is only for a goal that waits for a check, and needs a text", async () => {
    const call = await http(), before = goal();
    for (const missing of [undefined, "", "  ", 7, "x".repeat(2001)]) expect((await call("POST", `/goals/${GOAL}/again`, { missing })).status).toBe(400);
    expect(goal()).toEqual(before);
    for (const patch of [{ status: "OPEN" }, { status: "STALLED" }, { status: "WAITING" }]) {
      store.updateGoal(GOAL, { ...patch, ledger: JSON.stringify({ ...ledger(), awaitingVerification: false }) });
      says();
      expect((await again(call)).status).toBe(409);
      expect(goal().status).toBe(patch.status);
      expect(model).not.toHaveBeenCalled();
    }
    expect((await call("POST", "/goals/gl_none/again", { missing: "x" })).status).toBe(404);
    expect((await call("POST", "/goals/gl_none/finish", { tenantId: "tenant" })).status).toBe(404);
  });
});

it("asks a signed-out person to sign in first", async () => {
  const call = await http(), before = goal();
  const token = cfg.token;
  try { cfg.token = ""; expect(await finish(call)).toEqual({ status: 409, body: { error: "not signed in; run: braavo login" } }); }
  finally { cfg.token = token; }
  expect(goal()).toEqual(before);
});

it("with the switch off both answer that it is off, ask nobody and change nothing", async () => {
  const call = await http(false), before = goal();
  pass(); says();
  for (const refused of [await finish(call), await again(call)])
    expect(refused).toEqual({ status: 404, body: { error: expect.stringContaining("BRAAVO_GOAL_FINISH=1") } });
  expect(goal()).toEqual(before);
  expect(apiFetch).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
});
