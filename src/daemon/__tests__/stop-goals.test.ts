import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { DaemonStore } from "../store";
import { Daemon } from "../server";
import { DEFAULT_POLICY, type PinnedTransport } from "../browse";
import { TriggerEngine, newTriggerId } from "../triggers";
import { newGoalId, runGoal, type LedgerDeps } from "../ledger";
import { runRoutine } from "../runner";
import { RunRegistry, stopEverything } from "../runs";

// BRA-231 PR-2: Stop also ends goals, routines and trigger polls. Every case is "the work does not go on".

const KEY = "synthetic-test-secret";
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });
async function waitUntil(cond: () => boolean, ms = 6_000) { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return cond(); }

const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });
const plan = (...steps: Array<[string, string]>) => JSON.stringify({ facts: [], assumptions: [], plan: steps.map(([assignee, instruction]) => ({ assignee, instruction })) });
const verdict = (done: boolean, next: string) => "```json\n" + JSON.stringify({ done, progressing: true, next, reason: "ok" }) + "\n```";
/** A model call that never answers and errors only when the request is aborted (like fetch does). */
const hang = (state: { aborted: boolean }) => vi.fn(async (_url: unknown, init?: { signal?: AbortSignal }) => new Response(new ReadableStream({
  start(c) { init?.signal?.addEventListener("abort", () => { state.aborted = true; c.error(new Error("aborted")); }); },
}), { status: 200 }));

function setup() {
  const store = new DaemonStore(":memory:"); closers.push(() => store.close());
  const co = store.createCompany({ name: "Acme", monthlyBudgetUsd: 10 });
  const gm = store.createAgent({ companyId: co.id, name: "GM", role: "ceo", provider: "OLLAMA", budgetUsdMonthly: 5, model: "openai/gpt-oss-20b" });
  const writer = store.createAgent({ companyId: co.id, name: "Writer", role: "content-social", provider: "OLLAMA", budgetUsdMonthly: 5, model: "x", reportsToAgentId: gm.id });
  const goal = store.createGoal({ id: newGoalId(), companyId: co.id, managerAgentId: gm.id, title: "Launch the product page", body: "By Monday." });
  const runs = new RunRegistry(() => store.stoppedAt() !== null);
  return { store, co, gm, writer, goal, runs };
}
const goalDeps = (fetchImpl: unknown, runTask: LedgerDeps["runTask"], runs: RunRegistry): LedgerDeps =>
  ({ keys: { get: () => KEY }, fetchImpl: fetchImpl as never, runTask, runs });

describe("goals", () => {
  it("negative: Stop during a step halts the goal there (WAITING, resumable): no progress check, no next step; after resume the SAME step runs again", async () => {
    const { store, goal, runs } = setup();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Draft the page"], ["Writer", "Publish the draft"])));
    fetchImpl.mockResolvedValue(sse(verdict(true, "finish")));
    const stoppingRunner = vi.fn(async (taskId: string) => {
      stopEverything({ store, runs }, "phone");
      store.updateTask(taskId, { status: "CANCELLED", note: "stopped by user" });
      return { outcome: "stopped", note: "stopped by user" };
    });
    const r = await runGoal(store, goal.id, goalDeps(fetchImpl, stoppingRunner, runs));
    expect(r.status).toBe("WAITING");
    expect(store.getGoal(goal.id)).toMatchObject({ status: "WAITING" });
    expect(store.getGoal(goal.id)!.note).toMatch(/stopped/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);            // only the plan: no verdict call after the stop, no final summary
    expect(stoppingRunner).toHaveBeenCalledTimes(1);       // no second step
    expect(store.listTasks(goal.company_id)).toHaveLength(1);
    expect(runs.size).toBe(0);
    // Resume: the goal continues from the ledger, step 1 again (it never counted as done).
    store.clearStopped();
    const finisher = vi.fn(async (taskId: string) => { store.updateTask(taskId, { status: "DONE", result: "ok" }); return { outcome: "done" }; });
    const again = await runGoal(store, goal.id, goalDeps(fetchImpl, finisher, runs));
    expect(again.status).toBe("WAITING");
    expect(finisher).toHaveBeenCalledTimes(1);
    expect(store.getGoal(goal.id)!.ledger).toContain("Draft the page");
  });

  it("negative (Codex P2): the manager already decided to finish, Stop cuts the final summary — on resume the steps it decided NOT to run stay unrun and only the summary is made", async () => {
    const { store, goal, runs } = setup();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Draft the page"], ["Writer", "Publish the draft"])));
    fetchImpl.mockResolvedValueOnce(sse(verdict(true, "finish")));          // step 1 done, finish: step 2 must never run
    const state = { aborted: false };
    fetchImpl.mockImplementationOnce(hang(state));                           // the FINAL summary call hangs until Stop
    const ranA: string[] = [];
    const runA = vi.fn(async (taskId: string) => { ranA.push(taskId); store.updateTask(taskId, { status: "DONE", result: "page drafted" }); return { outcome: "done" }; });
    const first = runGoal(store, goal.id, goalDeps(fetchImpl, runA, runs));
    expect(await waitUntil(() => fetchImpl.mock.calls.length === 3)).toBe(true);
    stopEverything({ store, runs }, "phone");
    expect((await first).status).toBe("WAITING");
    expect(state.aborted).toBe(true);
    expect(ranA).toHaveLength(1);
    // Resume: the saved decision is honoured. No step runs; only the summary call is made.
    store.clearStopped();
    fetchImpl.mockResolvedValueOnce(sse("The page is drafted."));
    const runB = vi.fn();
    const again = await runGoal(store, goal.id, goalDeps(fetchImpl, runB, runs));
    expect(runB).not.toHaveBeenCalled();                                    // "Publish the draft" was decided against, and stays unrun
    expect(again.status).toBe("WAITING");
    expect(store.getGoal(goal.id)!.result).toContain("drafted");
  }, 20_000);

  it("negative (r2 Ş1): Stop during the progress check of a FINISHED step — the step is recorded, so after resume it is NOT run a second time", async () => {
    const { store, goal, runs } = setup();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Draft the page"], ["Writer", "Publish the draft"])));
    const state = { aborted: false };
    fetchImpl.mockImplementationOnce(hang(state));                           // the progress check of step 1 hangs until Stop
    const titles: string[] = [];
    const runA = vi.fn(async (taskId: string) => { titles.push(store.getTask(taskId)!.title); store.updateTask(taskId, { status: "DONE", result: "page drafted" }); return { outcome: "done" }; });
    const first = runGoal(store, goal.id, goalDeps(fetchImpl, runA, runs));
    expect(await waitUntil(() => fetchImpl.mock.calls.length === 2)).toBe(true);
    stopEverything({ store, runs }, "phone");
    expect((await first).status).toBe("WAITING");
    expect(state.aborted).toBe(true);
    expect(titles).toEqual(["Draft the page"]);
    expect(JSON.parse(store.getGoal(goal.id)!.ledger!).progress).toHaveLength(1);   // the finished step is in the ledger
    store.clearStopped();
    fetchImpl.mockResolvedValueOnce(sse(verdict(false, "continue")));         // the check of step 1, asked again on resume: go on
    fetchImpl.mockImplementation(async () => sse(verdict(true, "finish")));   // fresh body per call
    const runB = vi.fn(async (taskId: string) => { titles.push(store.getTask(taskId)!.title); store.updateTask(taskId, { status: "DONE", result: "published" }); return { outcome: "done" }; });
    const again = await runGoal(store, goal.id, goalDeps(fetchImpl, runB, runs));
    expect(again.status).toBe("WAITING");
    expect(runB).toHaveBeenCalledTimes(1);
    expect(titles).toEqual(["Draft the page", "Publish the draft"]);          // step 1 once, step 2 once
    expect(JSON.parse(store.getGoal(goal.id)!.ledger!).progress.map((p: { step: number }) => p.step)).toEqual([1, 2]);
  }, 20_000);

  it("negative (Codex P2 r5): Stop cuts the progress check — after resume the check is asked AGAIN before any step; a 'finish' verdict then ends the goal without running the next step", async () => {
    const { store, goal, runs } = setup();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Draft the page"], ["Writer", "Publish the draft"])));
    const state = { aborted: false };
    fetchImpl.mockImplementationOnce(hang(state));                           // the progress check of step 1 hangs until Stop
    const titles: string[] = [];
    const runA = vi.fn(async (taskId: string) => { titles.push(store.getTask(taskId)!.title); store.updateTask(taskId, { status: "DONE", result: "page drafted" }); return { outcome: "done" }; });
    const first = runGoal(store, goal.id, goalDeps(fetchImpl, runA, runs));
    expect(await waitUntil(() => fetchImpl.mock.calls.length === 2)).toBe(true);
    stopEverything({ store, runs }, "phone");
    expect((await first).status).toBe("WAITING");
    expect(JSON.parse(store.getGoal(goal.id)!.ledger!).progress).toHaveLength(1);   // the step is kept, the check is pending
    store.clearStopped();
    fetchImpl.mockImplementation(async () => sse(verdict(true, "finish")));   // the check asked again says: finished
    const runB = vi.fn(async (taskId: string) => { titles.push(store.getTask(taskId)!.title); store.updateTask(taskId, { status: "DONE", result: "published" }); return { outcome: "done" }; });
    const again = await runGoal(store, goal.id, goalDeps(fetchImpl, runB, runs));
    expect(again.status).toBe("WAITING");
    expect(runB).not.toHaveBeenCalled();                                      // the manager decided to finish: step 2 never runs
    expect(titles).toEqual(["Draft the page"]);
    const progress = JSON.parse(store.getGoal(goal.id)!.ledger!).progress;
    expect(progress).toHaveLength(1);
    expect(progress[0].done).toBe(true);                                      // the assessment is on the SAME entry, the step is not duplicated
  }, 20_000);

  it("negative (Codex P2 r5): the progress check cut by Stop says 'no progress' when asked again — it is recorded on the same step and counts for the stall counter", async () => {
    const { store, goal, runs } = setup();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Draft the page"], ["Writer", "Publish the draft"])));
    fetchImpl.mockImplementationOnce(hang({ aborted: false }));
    const runA = vi.fn(async (taskId: string) => { store.updateTask(taskId, { status: "DONE", result: "page drafted" }); return { outcome: "done" }; });
    const first = runGoal(store, goal.id, goalDeps(fetchImpl, runA, runs));
    expect(await waitUntil(() => fetchImpl.mock.calls.length === 2)).toBe(true);
    stopEverything({ store, runs }, "phone");
    await first;
    store.clearStopped();
    fetchImpl.mockResolvedValueOnce(sse("```json\n" + JSON.stringify({ done: false, progressing: false, next: "continue", reason: "stuck" }) + "\n```"));
    fetchImpl.mockImplementation(async () => sse(verdict(true, "finish")));
    const runB = vi.fn(async (taskId: string) => { store.updateTask(taskId, { status: "DONE", result: "ok" }); return { outcome: "done" }; });
    await runGoal(store, goal.id, goalDeps(fetchImpl, runB, runs));
    const ledger = JSON.parse(store.getGoal(goal.id)!.ledger!);
    expect(ledger.progress[0].progressing).toBe(false);                        // the retried check is recorded on step 1
    expect(ledger.progress[0].reason).toBe("stuck");
  }, 20_000);

  it("negative (r2 low): Stop during the RE-PLAN call — after resume the manager's 'replan' decision is carried out BEFORE any step (the old plan's next step does not run)", async () => {
    const { store, goal, runs } = setup();
    const fetchImpl = vi.fn();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Draft the page"], ["Writer", "Publish the draft"])));
    fetchImpl.mockResolvedValueOnce(sse(verdict(false, "replan")));          // step 1 done, but the manager wants a new plan
    const state = { aborted: false };
    fetchImpl.mockImplementationOnce(hang(state));                           // the re-plan call hangs until Stop
    const titles: string[] = [];
    const runA = vi.fn(async (taskId: string) => { titles.push(store.getTask(taskId)!.title); store.updateTask(taskId, { status: "DONE", result: "page drafted" }); return { outcome: "done" }; });
    const first = runGoal(store, goal.id, goalDeps(fetchImpl, runA, runs));
    expect(await waitUntil(() => fetchImpl.mock.calls.length === 3)).toBe(true);
    stopEverything({ store, runs }, "phone");
    expect((await first).status).toBe("WAITING");
    expect(state.aborted).toBe(true);
    store.clearStopped();
    fetchImpl.mockResolvedValueOnce(sse(plan(["Writer", "Rewrite the headline"])));   // the re-plan, asked again on resume
    fetchImpl.mockImplementation(async () => sse(verdict(true, "finish")));
    const runB = vi.fn(async (taskId: string) => { titles.push(store.getTask(taskId)!.title); store.updateTask(taskId, { status: "DONE", result: "ok" }); return { outcome: "done" }; });
    const again = await runGoal(store, goal.id, goalDeps(fetchImpl, runB, runs));
    expect(again.status).toBe("WAITING");
    expect(titles).toEqual(["Draft the page", "Rewrite the headline"]);       // "Publish the draft" (old plan) never ran
  }, 20_000);

  it("negative: a goal started while the gate is closed makes no model call and opens no task", async () => {
    const { store, goal, runs } = setup();
    store.setStopped("phone");
    const fetchImpl = vi.fn(); const runTask = vi.fn();
    const r = await runGoal(store, goal.id, goalDeps(fetchImpl, runTask, runs));
    expect(r.status).toBe("WAITING");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(runTask).not.toHaveBeenCalled();
    expect(store.listTasks(goal.company_id)).toHaveLength(0);
  });

  it("negative: Stop while the manager's own model call is in flight cancels that call and parks the goal (it is NOT marked FAILED)", async () => {
    const { store, goal, runs } = setup();
    const state = { aborted: false };
    const fetchImpl = hang(state);
    const running = runGoal(store, goal.id, goalDeps(fetchImpl, vi.fn(), runs));
    expect(await waitUntil(() => runs.size === 1 && fetchImpl.mock.calls.length === 1)).toBe(true);
    expect(stopEverything({ store, runs }, "phone").runs).toBe(1);
    expect((await running).status).toBe("WAITING");
    expect(state.aborted).toBe(true);
    expect(store.getGoal(goal.id)!.status).toBe("WAITING");
    expect(runs.size).toBe(0);
  }, 15_000);
});

describe("routines", () => {
  function routineSetup() {
    const s = setup();
    const rt = s.store.createRoutine({ companyId: s.co.id, agentId: s.gm.id, name: "Morning scan", prompt: "Summarize.", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user", nextFireAt: new Date().toISOString() });
    return { ...s, rt };
  }

  it("negative: a routine run while the gate is closed calls no model", async () => {
    const { store, rt, runs } = routineSetup();
    store.setStopped("phone");
    const fetchImpl = vi.fn();
    const r = await runRoutine(store, rt.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, runs });
    expect(r.outcome).toBe("skipped");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("negative: Stop while a routine's model call is in flight cancels the call and the run reports 'stopped'", async () => {
    const { store, rt, runs } = routineSetup();
    const state = { aborted: false };
    const fetchImpl = hang(state);
    const running = runRoutine(store, rt.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, runs });
    expect(await waitUntil(() => runs.size === 1 && fetchImpl.mock.calls.length === 1)).toBe(true);
    expect(stopEverything({ store, runs }, "phone").runs).toBe(1);
    expect((await running).outcome).toBe("stopped");
    expect(state.aborted).toBe(true);
    expect(runs.size).toBe(0);
  }, 15_000);

  it("negative (Codex P2): Stop pressed while the FIRST of several due routines runs — the rest are not recorded as fired and the stopped one keeps its schedule; after resume all of them fire", async () => {
    const { store, co, gm, runs } = routineSetup();
    const due = new Date(Date.now() - 60_000).toISOString();
    const mk = (name: string) => store.createRoutine({ companyId: co.id, agentId: gm.id, name, prompt: "x", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user", nextFireAt: due });
    const a = mk("A"); const b = mk("B");
    for (const r of store.listRoutines()) store.db.prepare("UPDATE routine SET next_fire_at = ? WHERE id = ?").run(due, r.id); // all due now
    const before = store.listRoutines().map(r => [r.id, r.next_fire_at]);
    const ran: string[] = [];
    const runRoutineSpy = vi.fn(async (id: string) => {
      ran.push(id);
      if (ran.length === 1) { stopEverything({ store, runs }, "phone"); return { outcome: "stopped", note: "stopped by the user" }; }
      return { outcome: "skipped", note: "stopped by the user; resume to run" }; // what runRoutine answers with the gate closed
    });
    const daemon = new Daemon({ store, token: "t".repeat(43), version: "test", runs, runRoutine: runRoutineSpy });
    await daemon.tick();
    expect(ran).toHaveLength(1);                                                  // the others were not even attempted
    expect(store.listRoutines().map(r => [r.id, r.next_fire_at])).toEqual(before); // nobody lost a firing
    store.clearStopped();
    await daemon.tick();
    // routineSetup's own routine plus A and B are all due: one ran before the Stop, and after the resume ALL THREE run (none lost).
    expect(store.listRoutines()).toHaveLength(3);
    expect(ran).toHaveLength(1 + 3);
    expect(new Set(ran.slice(1))).toEqual(new Set([a.id, b.id, ...store.listRoutines().map(r => r.id)]));
  });

  it("negative: a routine that was refused by the gate at the very moment it started is not recorded as fired (its schedule stays)", async () => {
    const { store, rt, runs } = routineSetup();
    store.db.prepare("UPDATE routine SET next_fire_at = ? WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), rt.id);
    const before = store.getRoutine(rt.id)!.next_fire_at;
    const runRoutineSpy = vi.fn(async () => { store.setStopped("phone"); return { outcome: "skipped", note: "stopped by the user; resume to run" }; });
    const daemon = new Daemon({ store, token: "t".repeat(43), version: "test", runs, runRoutine: runRoutineSpy });
    await daemon.tick();
    expect(store.getRoutine(rt.id)!.next_fire_at).toBe(before);
  });

  it("negative: the scheduler does not fire due routines while the gate is closed, and 'run now' answers 409; after resume the routine fires", async () => {
    const { store, rt, runs } = routineSetup();
    const runRoutineSpy = vi.fn(async () => ({ outcome: "ran" }));
    const daemon = new Daemon({ store, token: "t".repeat(43), version: "test", runs, runRoutine: runRoutineSpy, now: () => new Date(Date.now() + 60_000) });
    const port = await daemon.listen(0); closers.push(() => daemon.close());
    store.setStopped("phone");
    expect(await daemon.tick()).toEqual([]);
    expect(runRoutineSpy).not.toHaveBeenCalled();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: `/v1/routines/${rt.id}/run`, headers: { Authorization: `Bearer ${"t".repeat(43)}`, "Content-Type": "application/json" } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
      req.on("error", reject); req.end("{}");
    });
    expect(status).toBe(409);
    expect(runRoutineSpy).not.toHaveBeenCalled();
    store.clearStopped();
    await daemon.tick();
    expect(runRoutineSpy).toHaveBeenCalled();
  });

  it("negative (r3 Ş3): Stop → Resume pressed fast, while the routine is still closing — the run reports 'stopped' with the gate already open again, and its firing is still NOT recorded", async () => {
    const { store, rt, runs } = routineSetup();
    const due = rt.next_fire_at;
    let calls = 0;
    const runRoutineSpy = vi.fn(async () => {
      calls += 1;
      if (calls > 1) return { outcome: "ran" };
      stopEverything({ store, runs }, "phone"); store.clearStopped();   // the user stops and resumes before the run has closed
      return { outcome: "stopped" };
    });
    const daemon = new Daemon({ store, token: "t".repeat(43), version: "test", runs, runRoutine: runRoutineSpy, now: () => new Date(Date.now() + 60_000) });
    await daemon.listen(0); closers.push(() => daemon.close());
    await daemon.tick();
    expect(runRoutineSpy).toHaveBeenCalledTimes(1);
    expect(store.getRoutine(rt.id)!.next_fire_at).toBe(due);              // the schedule did not advance
    await daemon.tick();
    expect(runRoutineSpy).toHaveBeenCalledTimes(2);                        // still due: it fires on the next tick
  });
});

describe("the phone is told about a Stop", () => {
  it("negative: POST /v1/stop calls onStop with the counts (the phone line); a failing hook never breaks Stop; the gate is closed either way", async () => {
    const { store, runs } = setup();
    const onStop = vi.fn(() => { throw new Error("relay down"); });
    const daemon = new Daemon({ store, token: "t".repeat(43), version: "test", runs, onStop });
    const port = await daemon.listen(0); closers.push(() => daemon.close());
    const run = runs.register("task", "t_1");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/v1/stop", headers: { Authorization: `Bearer ${"t".repeat(43)}`, "Content-Type": "application/json" } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
      req.on("error", reject); req.end("{}");
    });
    expect(status).toBe(200);
    expect(onStop).toHaveBeenCalledWith(expect.objectContaining({ stopped: true, runs: 1, approvals: 0 }));
    expect(run.signal.aborted).toBe(true);
    expect(store.stoppedAt()).not.toBeNull();
    run.end();
  });
});

describe("triggers", () => {
  const rss = (items: Array<[string, string]>) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>${items.map(([id, title]) =>
    `<item><title><![CDATA[${title}]]></title><link>https://blog.example/${id}</link><guid>${id}</guid><description>About ${title}</description></item>`).join("")}</channel></rss>`;

  it("negative: while the gate is closed a feed is not even fetched, its state does not move, and the event opens its task after resume (nothing is lost)", async () => {
    const { store, co, gm } = setup();
    let items: Array<[string, string]> = [["a1", "Old post"]];
    let fetched = 0;
    const transport: PinnedTransport = async () => { fetched += 1; return { status: 200, headers: { "content-type": "application/rss+xml" }, body: rss(items) }; };
    const engine = new TriggerEngine(store, { policy: () => DEFAULT_POLICY, browse: { transport, lookup: async () => ["93.184.216.34"] }, isStopped: () => store.stoppedAt() !== null });
    const t = store.createTrigger({ id: newTriggerId(), companyId: co.id, agentId: gm.id, name: "Rival blog", kind: "rss", config: { url: "https://blog.example/feed" }, taskTitle: "Read: {title}" });
    expect(await engine.check(t.id)).toEqual({ fired: 0 }); // baseline
    items = [["a2", "Price cut"], ["a1", "Old post"]];
    const before = fetched;
    store.setStopped("phone");
    const stopped = await engine.check(t.id);
    expect(stopped.fired).toBe(0);
    expect(stopped.note).toMatch(/stopped/i);
    expect(fetched).toBe(before);                         // no network while stopped
    expect(store.listTasks(co.id)).toHaveLength(0);
    store.clearStopped();
    expect(await engine.check(t.id)).toEqual({ fired: 1 }); // the new post was not swallowed
    expect(store.listTasks(co.id).map(x => x.title)).toEqual(["Read: Price cut"]);
  });

  it("negative (r2 low): Stop pressed while a poll is in flight — when the fetch returns, no task opens and the state does not move; after resume the post is picked up", async () => {
    const { store, co, gm } = setup();
    let items: Array<[string, string]> = [["a1", "Old post"]];
    let stopDuringFetch = false;
    const transport: PinnedTransport = async () => { if (stopDuringFetch) store.setStopped("phone"); return { status: 200, headers: { "content-type": "application/rss+xml" }, body: rss(items) }; };
    const engine = new TriggerEngine(store, { policy: () => DEFAULT_POLICY, browse: { transport, lookup: async () => ["93.184.216.34"] }, isStopped: () => store.stoppedAt() !== null });
    const t = store.createTrigger({ id: newTriggerId(), companyId: co.id, agentId: gm.id, name: "Rival blog", kind: "rss", config: { url: "https://blog.example/feed" }, taskTitle: "Read: {title}" });
    expect(await engine.check(t.id)).toEqual({ fired: 0 });  // baseline
    items = [["a2", "Price cut"], ["a1", "Old post"]];
    stopDuringFetch = true;
    const r = await engine.check(t.id);
    expect(r.fired).toBe(0);
    expect(store.listTasks(co.id)).toHaveLength(0);
    stopDuringFetch = false;
    store.clearStopped();
    expect(await engine.check(t.id)).toEqual({ fired: 1 });  // not swallowed
  });
});
