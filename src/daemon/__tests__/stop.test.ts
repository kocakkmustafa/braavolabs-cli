import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { Daemon } from "../server";
import { runTask } from "../tasks";
import { DEFAULT_ADAPTERS, runWorkerTurn } from "../acp";
import { ApprovalCenter, runWorkerTask, type WorkerDeps } from "../workers";
import { WINDOWS } from "../../test-support/platform";
import { RunRegistry, stopAuditText, stopEverything } from "../runs";

// BRA-231 (MOB-07, BIL-06): Stop is a HARD stop in every mode. Every case below is "the work does not go on".

const FAKE = join(__dirname, "fixtures", "fake-acp-agent.cjs");
const GRACE = { term: 100, kill: 400 }; // fast escalation for tests
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { delete process.env.GEMINI_CLI_FAKE_ACP_SCENARIO; delete process.env.GEMINI_CLI_FAKE_ACP_PIDFILE; while (closers.length) await closers.pop()!(); });

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** SIGKILL whatever a stubborn fixture recorded (its process group and both pids); harmless when they are already gone. */
function reapPidFile(file: string) {
  if (!existsSync(file)) return;
  const [agent, kid] = readFileSync(file, "utf8").trim().split(" ").map(Number);
  for (const target of [-agent, agent, kid]) { if (!target) continue; try { process.kill(target, "SIGKILL"); } catch { /* gone */ } }
}
async function waitUntil(cond: () => boolean, ms = 6_000) { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return cond(); }
async function pids(file: string): Promise<[number, number]> {
  expect(await waitUntil(() => existsSync(file) && readFileSync(file, "utf8").trim().split(" ").length === 2)).toBe(true);
  const [a, b] = readFileSync(file, "utf8").trim().split(" ").map(Number);
  return [a, b];
}

function setup(over: { policy?: string; path?: string } = {}) {
  const store = new DaemonStore(over.path ?? ":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(tmpdir(), "braavo-stop-"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const agent = store.createAgent({ companyId: co.id, name: "Gemini CLI", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini" });
  store.setWorker(agent.id, { workdir, approvalPolicy: over.policy ?? "ask" });
  const runs = new RunRegistry(() => store.stoppedAt() !== null);
  const approvals = new ApprovalCenter(store);
  const worker: WorkerDeps = { keys: { get: () => undefined }, env: { GEMINI_API_KEY: "x", OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "x" }, adapters: { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [FAKE] } }, verifiedAdapters: { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [FAKE] } }, approvals, timeoutMs: 20_000, stopGraceMs: GRACE, runs };
  const deps = { keys: { get: () => undefined }, worker, runs };
  const newTask = (origin = "manual") => store.createTask({ companyId: co.id, title: "Update the notes", assigneeAgentId: agent.id, createdBy: "user", origin });
  return { store, co, agent, workdir, runs, approvals, deps, newTask };
}

describe("hard stop of the vendor process tree (ACP)", () => {
  it("negative: an agent that ignores session/cancel and SIGTERM, with a grandchild that also ignores SIGTERM, is dead after the escalation and the turn reports 'stopped'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-stop-pid-"));
    const pidFile = join(dir, "pids");
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = "stubborn"; process.env.GEMINI_CLI_FAKE_ACP_PIDFILE = pidFile;
    // BRA-364: the stubborn pair ignores SIGTERM and stdin EOF, so if an assertion below fails first nothing else would end it.
    closers.push(() => reapPidFile(pidFile));
    const ac = new AbortController();
    const turn = runWorkerTurn({ engine: "gemini", command: process.execPath, args: [FAKE], cwd: dir, prompt: "x", onEvent() {}, ask: async () => ({ decision: "reject", by: "user" }), policy: "ask", signal: ac.signal, stopGraceMs: GRACE });
    const [agentPid, kidPid] = await pids(pidFile);
    expect(alive(agentPid) && alive(kidPid)).toBe(true);
    const t0 = Date.now(); ac.abort();
    const result = await turn;
    expect(result.stopReason).toBe("stopped");
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await waitUntil(() => !alive(agentPid) && !alive(kidPid))).toBe(true);
  });

  it.each([["ignores a Stop, at its first step", "stubborn", 50], ["obeys a Stop and leaves, before it is gone", "polite", 3_000]])("on Windows, without process groups, what an agent started ends with it: one that %s", async (_name, scenario, term) => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-stop-tree-")), pidFile = join(dir, "pids"), asked = join(dir, "asked");
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = scenario; process.env.GEMINI_CLI_FAKE_ACP_PIDFILE = pidFile; process.env.GEMINI_CLI_FAKE_ACP_DETACHED = "1";
    closers.push(() => { delete process.env.GEMINI_CLI_FAKE_ACP_DETACHED; reapPidFile(pidFile); });
    if (!WINDOWS) { // elsewhere a stand-in for the system's own program, which ends the tree of one process
      mkdirSync(join(dir, "System32"));
      writeFileSync(join(dir, "System32", "taskkill.exe"), `#!/bin/sh\necho "$@" >> '${asked}'\nkill -9 $(cat '${pidFile}')\n`, { mode: 0o755 });
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "win32" }); process.env.SystemRoot = dir;
      closers.push(() => { Object.defineProperty(process, "platform", platform); delete process.env.SystemRoot; });
    }
    const ac = new AbortController();
    const turn = runWorkerTurn({ engine: "gemini", command: process.execPath, args: [FAKE], cwd: dir, prompt: "x", onEvent() {}, ask: async () => ({ decision: "reject", by: "user" }), policy: "ask", signal: ac.signal,
      stopGraceMs: { term, kill: 20_000 }, spawnImpl: (command, args, cwd) => spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env }) as ChildProcessWithoutNullStreams });
    const [agentPid, kidPid] = await pids(pidFile);
    expect(alive(agentPid) && alive(kidPid)).toBe(true);
    ac.abort();
    expect((await turn).stopReason).toBe("stopped");
    expect(await waitUntil(() => !alive(agentPid) && !alive(kidPid))).toBe(true);
    if (!WINDOWS) expect(readFileSync(asked, "utf8")).toBe(`/PID ${agentPid} /T /F\n`);
  }, 15_000);

  it("negative: a Stop that lands while session/new is in flight never reaches session/prompt (the agent never sees the prompt)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-stop-new-"));
    const promptFile = join(dir, "prompt-seen");
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = "slownew"; process.env.GEMINI_CLI_FAKE_ACP_PROMPTFILE = promptFile;
    closers.push(() => { delete process.env.GEMINI_CLI_FAKE_ACP_PROMPTFILE; });
    const ac = new AbortController();
    // Long grace: the process outlives session/new's 700 ms reply, so only the `stopped` check can keep the prompt away.
    const turn = runWorkerTurn({ engine: "gemini", command: process.execPath, args: [FAKE], cwd: dir, prompt: "x", onEvent() {}, ask: async () => ({ decision: "allow", by: "user" }), policy: "edits", signal: ac.signal, stopGraceMs: { term: 5_000, kill: 6_000 } });
    await new Promise(r => setTimeout(r, 250)); ac.abort();
    expect((await turn).stopReason).toBe("stopped");
    await new Promise(r => setTimeout(r, 900));
    expect(existsSync(promptFile)).toBe(false);
  }, 15_000);

  it("negative (review O1): a late Allow that arrives AFTER the abort, from an agent still alive, is never handed to it (no permission 'allow', no edit event)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-stop-late-"));
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = "work"; process.env.GEMINI_CLI_FAKE_ACP_IGNORE_CANCEL = "1";
    closers.push(() => { delete process.env.GEMINI_CLI_FAKE_ACP_IGNORE_CANCEL; });
    const ac = new AbortController();
    const events: Array<{ kind: string; decision?: string }> = [];
    let release!: (d: { decision: "allow" | "reject"; by: "user" }) => void;
    const question = new Promise<{ decision: "allow" | "reject"; by: "user" }>(res => { release = res; });
    let asked = false;
    // Long grace: the agent outlives the abort, so only the check after the answer can keep the Allow from it.
    const turn = runWorkerTurn({ engine: "gemini", command: process.execPath, args: [FAKE], cwd: dir, prompt: "x", onEvent: e => events.push(e as never), ask: () => { asked = true; return question; }, policy: "ask", signal: ac.signal, stopGraceMs: { term: 5_000, kill: 6_000 } });
    expect(await waitUntil(() => asked)).toBe(true);
    ac.abort();                              // the task is cancelled (PATCH): its approval is still open
    release({ decision: "allow", by: "user" }); // the user answers a moment too late
    expect((await turn).stopReason).toBe("stopped");
    expect(events.filter(e => e.kind === "permission" && e.decision === "allow")).toEqual([]);
    expect(events.some(e => e.kind === "diff" || e.kind === "edit")).toBe(false);
  }, 15_000);

  it("negative: a turn whose signal is already aborted never starts a process", async () => {
    const ac = new AbortController(); ac.abort();
    const spawnImpl = vi.fn();
    const r = await runWorkerTurn({ engine: "gemini", command: "x", args: [], cwd: tmpdir(), prompt: "x", onEvent() {}, ask: async () => ({ decision: "allow", by: "user" }), policy: "edits", signal: ac.signal, spawnImpl: spawnImpl as never });
    expect(r.stopReason).toBe("stopped");
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});

describe("pending approvals are cancelled by Stop", () => {
  it("negative: cancelAll rejects every waiting approval (decided_by stop), the waiter hears 'reject', a late allow changes nothing, a second call is harmless", async () => {
    const { store, co, agent, approvals } = setup();
    const row = store.getAgent(agent.id)!;
    const a = approvals.ask(row, null, { id: "t1", title: "rm -rf build", tool: "execute", paths: [] });
    const b = approvals.ask(row, null, { id: "t2", title: "Edit notes.md", tool: "edit", paths: ["notes.md"] });
    const ids = store.listApprovals(co.id).map(x => x.id);
    expect(approvals.cancelAll()).toBe(2);
    expect(await a).toMatchObject({ decision: "reject", by: "stop" });
    expect(await b).toMatchObject({ decision: "reject", by: "stop" });
    for (const id of ids) {
      expect(store.getApproval(id)).toMatchObject({ status: "rejected", decided_by: "stop" });
      expect(approvals.decide(id, "allow")).toBe(false); // a late Allow finds nothing pending
    }
    expect(approvals.cancelAll()).toBe(0);
  });

  it("the phone relay hears the cancel: observers get onSettled(rejected, by stop) so the phone's pending card is closed", async () => {
    const { store, agent, approvals } = setup();
    const settled: Array<[string, string]> = [];
    approvals.observe({ onSettled: (info, status, by) => settled.push([status, by]) });
    const waiting = approvals.ask(store.getAgent(agent.id)!, null, { id: "t1", title: "rm -rf build", tool: "execute", paths: [] });
    approvals.cancelAll();
    await waiting;
    expect(settled).toEqual([["rejected", "stop"]]);
  });

  it("negative: a request made AFTER the gate closed is refused at once (by stop), leaves no pending row and never reaches the phone", async () => {
    const { store, co, agent, approvals } = setup();
    const onRequest = vi.fn();
    approvals.observe({ onRequest });
    store.setStopped("phone");
    const answer = await approvals.ask(store.getAgent(agent.id)!, null, { id: "t1", title: "send a slack message", tool: "slack.post", paths: [] });
    expect(answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(store.listApprovals(co.id)).toHaveLength(0);
    expect(approvals.cancelAll()).toBe(0);
    expect(onRequest).not.toHaveBeenCalled();
    store.clearStopped(); // after an explicit resume it asks again
    const waiting = approvals.ask(store.getAgent(agent.id)!, null, { id: "t2", title: "again", tool: "execute", paths: [] });
    expect(store.listApprovals(co.id, "pending")).toHaveLength(1);
    approvals.cancelAll(); await waiting;
  });

  it("cancelAll(taskId) touches only that task's approvals", async () => {
    const { store, co, agent, approvals, newTask } = setup();
    const row = store.getAgent(agent.id)!; const t1 = newTask(); const t2 = newTask();
    const a = approvals.ask(row, t1.id, { id: "t1", title: "one", tool: "execute", paths: [] });
    approvals.ask(row, t2.id, { id: "t2", title: "two", tool: "execute", paths: [] });
    expect(approvals.cancelAll(t1.id)).toBe(1);
    expect(await a).toMatchObject({ decision: "reject", by: "stop" });
    expect(store.listApprovals(co.id, "pending")).toHaveLength(1);
  });
});

describe("Stop reaches native (model-call) tasks too", () => {
  it("negative: a task waiting on a model answer that never comes ends CANCELLED the moment Stop is pressed, and the call is aborted", async () => {
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const co = store.createCompany({ name: "Acme" });
    const ag = store.createAgent({ companyId: co.id, name: "Writer", role: "content-social", provider: "GROQ", model: "openai/gpt-oss-20b", systemPrompt: "You write." });
    const task = store.createTask({ companyId: co.id, title: "Draft", assigneeAgentId: ag.id, createdBy: "user" });
    const runs = new RunRegistry(() => store.stoppedAt() !== null);
    let callAborted = false;
    // A stream that never produces data and errors only when the request is aborted (like fetch does).
    const fetchImpl = vi.fn(async (_url: unknown, init?: { signal?: AbortSignal }) => new Response(new ReadableStream({
      start(c) { init?.signal?.addEventListener("abort", () => { callAborted = true; c.error(new Error("aborted")); }); },
    }), { status: 200 }));
    const running = runTask(store, task.id, { keys: { get: () => "synthetic-test-secret" }, fetchImpl: fetchImpl as never, runs });
    expect(await waitUntil(() => runs.size === 1 && fetchImpl.mock.calls.length === 1)).toBe(true);
    expect(stopEverything({ store, runs }, "phone").runs).toBe(1);
    expect(await running).toMatchObject({ outcome: "stopped" });
    expect(store.getTask(task.id)).toMatchObject({ status: "CANCELLED", note: "stopped by user" });
    expect(callAborted).toBe(true);
    expect(runs.size).toBe(0);
  }, 15_000);
});

describe("Stop during a native task's page reads (Codex P2)", () => {
  it("negative: Stop while the first page read is pending ends the task at once and the second read never starts", async () => {
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const co = store.createCompany({ name: "Acme" });
    const ag = store.createAgent({ companyId: co.id, name: "Writer", role: "content-social", provider: "GROQ", model: "openai/gpt-oss-20b", systemPrompt: "You write." });
    const task = store.createTask({ companyId: co.id, title: "Summarise", body: "Read https://a.example/one and https://b.example/two", assigneeAgentId: ag.id, createdBy: "user" });
    const runs = new RunRegistry(() => store.stoppedAt() !== null);
    const read = vi.fn((_url: string) => new Promise<never>(() => { /* never answers: a slow page */ }));
    const fetchImpl = vi.fn();
    const running = runTask(store, task.id, { keys: { get: () => "synthetic-test-secret" }, fetchImpl: fetchImpl as never, runs, browser: { read } as never });
    expect(await waitUntil(() => read.mock.calls.length === 1)).toBe(true);
    expect(stopEverything({ store, runs }, "phone").runs).toBe(1);
    expect(await running).toMatchObject({ outcome: "stopped" }); // does not wait for the slow page
    expect(read).toHaveBeenCalledTimes(1);                       // the second URL was never fetched
    expect(fetchImpl).not.toHaveBeenCalled();                    // and no model call was made
    expect(store.getTask(task.id)).toMatchObject({ status: "CANCELLED", note: "stopped by user" });
    expect(runs.size).toBe(0);
  }, 15_000);
});

describe("Stop in every mode: policy x task origin", () => {
  for (const policy of ["ask", "edits", "readonly"]) {
    for (const origin of ["manual", "chat", "goal", "trigger", "phone"]) {
      it(`negative: a running ${origin} task under '${policy}' is CANCELLED by stopEverything, its process is gone, nothing is written`, async () => {
        process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = "silent";
        const { store, workdir, runs, approvals, deps, newTask } = setup({ policy });
        const task = newTask(origin);
        // Goal admission now refuses ACP. Also exercise the lower layer directly
        // so the original cancellation assertions still cover a running worker.
        if (origin === "goal") expect((await runTask(store, task.id, deps)).outcome).toBe("skipped");
        const running = origin === "goal"
          ? runWorkerTask(store, task, store.getAgent(task.assignee_agent_id!)!, deps.worker)
          : runTask(store, task.id, deps);
        expect(await waitUntil(() => runs.size === 1)).toBe(true);
        const r = stopEverything({ store, runs, approvals }, "test");
        expect(r.runs).toBe(1);
        const result = await running;
        expect(result.outcome).toBe("stopped");
        expect(store.getTask(task.id)).toMatchObject({ status: "CANCELLED", locked_by_run_id: null });
        expect(store.getTask(task.id)!.note).toMatch(/stopped/i);
        expect(readFileSync(join(workdir, "notes.md"), "utf8")).toBe("old\n");
        expect(runs.size).toBe(0);
        expect(store.getAgent(store.listAgents(store.listCompanies()[0].id)[0].id)!.status).not.toBe("running");
      }, 15_000);
    }
  }

  it("negative: Stop while an approval is pending rejects it and the action never runs (no diff, file unchanged), even if the user allows late", async () => {
    const { store, workdir, runs, approvals, deps, newTask, co } = setup({ policy: "ask" });
    const task = newTask();
    const running = runTask(store, task.id, deps);
    expect(await waitUntil(() => store.listApprovals(co.id, "pending").length === 1)).toBe(true);
    const [pending] = store.listApprovals(co.id, "pending");
    const r = stopEverything({ store, runs, approvals }, "phone");
    expect(r.approvals).toBe(1);
    expect(approvals.decide(pending.id, "allow")).toBe(false);
    expect((await running).outcome).toBe("stopped");
    expect(store.getApproval(pending.id)).toMatchObject({ status: "rejected", decided_by: "stop" });
    expect(store.taskEvents(task.id).some(e => e.kind === "diff")).toBe(false);
    expect(readFileSync(join(workdir, "notes.md"), "utf8")).toBe("old\n");
    expect(store.listApprovals(co.id, "pending")).toHaveLength(0);
  }, 15_000);
});

describe("the stop gate (persistent, only an explicit resume opens it)", () => {
  it("negative: with the gate closed runTask starts nothing (task stays OPEN, no process), and the tick does not even try", async () => {
    const { store, runs, deps, newTask } = setup();
    const task = newTask();
    store.setStopped("phone");
    const turn = vi.fn();
    const r = await runTask(store, task.id, { ...deps, worker: { ...deps.worker, turn: turn as never } });
    expect(r.outcome).toBe("skipped");
    expect(turn).not.toHaveBeenCalled();
    expect(store.getTask(task.id)!.status).toBe("OPEN");
    const runTaskSpy = vi.fn(async () => ({ outcome: "done" }));
    const daemon = new Daemon({ store, token: "t", version: "test", runTask: runTaskSpy, runs });
    expect(await daemon.runTasks()).toBeNull();
    expect(runTaskSpy).not.toHaveBeenCalled();
    store.clearStopped();
    expect(await daemon.runTasks()).not.toBeUndefined();
    expect(runTaskSpy).toHaveBeenCalled();
  });

  it("negative: a restart (new store on the same file) keeps the gate closed; only clearStopped opens it", () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-gate-"));
    const path = join(dir, "daemon.db");
    const s1 = new DaemonStore(path);
    expect(s1.stoppedAt()).toBeNull();
    const at = s1.setStopped("phone");
    expect(at).toMatch(/^\d{4}-/);
    s1.close();
    const s2 = new DaemonStore(path);
    closers.push(() => s2.close());
    expect(s2.stoppedAt()).toBe(at); // not reopened by a restart
    expect(s2.clearStopped()).toBe(true);
    expect(s2.stoppedAt()).toBeNull();
    expect(s2.clearStopped()).toBe(false); // already open
  });

  it("negative: a run that registers AFTER the gate closed gets an already-aborted signal (no start/stop race)", () => {
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const runs = new RunRegistry(() => store.stoppedAt() !== null);
    store.setStopped("phone");
    const run = runs.register("task", "t_1");
    expect(run.signal.aborted).toBe(true);
    run.end();
    expect(runs.size).toBe(0);
  });

  it("negative: stopping a task twice counts the run that is already winding down (the second PATCH is not a 409)", () => {
    const runs = new RunRegistry();
    const run = runs.register("task", "t_1");
    expect(runs.stopTask("t_1")).toBe(1);
    expect(run.signal.aborted).toBe(true);
    expect(runs.stopTask("t_1")).toBe(1); // still registered, already aborting
    expect(runs.stopTask("t_other")).toBe(0);
    run.end();
    expect(runs.stopTask("t_1")).toBe(0); // gone: nothing to stop
  });

  it("negative (review D1): if the gate cannot be written (disk full, locked file) Stop still ends every run and every waiting approval, and the failure is reported", async () => {
    const { store, agent, runs, approvals } = setup();
    vi.spyOn(store, "setStopped").mockImplementation(() => { throw new Error("database is locked"); });
    const run = runs.register("task", "t_1");
    const waiting = approvals.ask(store.getAgent(agent.id)!, null, { id: "t1", title: "rm -rf build", tool: "execute", paths: [] });
    const result = stopEverything({ store, runs, approvals }, "phone");
    expect(run.signal.aborted).toBe(true);
    expect(await waiting).toMatchObject({ decision: "reject", by: "stop" });
    expect(result).toMatchObject({ stopped: true, runs: 1, approvals: 1, stoppedAt: null });
    expect(result.gateError).toMatch(/database is locked/);
    expect(store.stoppedAt()).toBeNull(); // the gate is NOT closed: the caller must be told so
    run.end();
  });

  it("Stop twice is harmless and the second reports nothing left", async () => {
    const { store, runs, approvals } = setup();
    const first = stopEverything({ store, runs, approvals }, "phone");
    const second = stopEverything({ store, runs, approvals }, "phone");
    expect(first.runs + first.approvals).toBe(0);
    expect(second).toMatchObject({ runs: 0, approvals: 0 });
    expect(store.stoppedAt()).not.toBeNull();
  });
});

describe("HTTP: stop, resume, and cancelling a RUNNING task", () => {
  async function api(scenario = "silent") {
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = scenario;
    const s = setup(); const token = "tok-test";
    const daemon = new Daemon({ store: s.store, token, version: "test", approvals: s.approvals, runs: s.runs, runTask: id => runTask(s.store, id, s.deps) });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const call = (method: string, path: string, body?: unknown, auth = true) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" } }, res => {
        let data = ""; res.on("data", c => (data += c)); res.on("end", () => resolve({ status: res.statusCode!, body: data ? JSON.parse(data) : undefined }));
      });
      req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    return { ...s, daemon, call };
  }

  it("POST /v1/stop closes the gate, stops the running task and reports the counts; GET shows it; POST /v1/resume opens it; no token, no stop", async () => {
    const { store, runs, newTask, call } = await api();
    expect((await call("POST", "/v1/stop", {}, false)).status).toBe(401);
    const task = newTask();
    const running = call("POST", `/v1/tasks/${task.id}/run`);
    expect(await waitUntil(() => runs.size === 1)).toBe(true);
    const stop = await call("POST", "/v1/stop", {});
    expect(stop.status).toBe(200);
    expect(stop.body).toMatchObject({ stopped: true, runs: 1, approvals: 0 });
    await running;
    expect(store.getTask(task.id)!.status).toBe("CANCELLED");
    expect((await call("GET", "/v1/stop")).body).toMatchObject({ stopped: true });
    const blocked = newTask();
    await call("POST", `/v1/tasks/${blocked.id}/run`);
    expect(store.getTask(blocked.id)!.status).toBe("OPEN"); // the gate holds on the manual run path too
    expect((await call("POST", "/v1/resume", {})).body).toMatchObject({ stopped: false });
    expect((await call("GET", "/v1/stop")).body).toMatchObject({ stopped: false });
  }, 20_000);

  it("negative (review O1): PATCH CANCELLED rejects that task's waiting approval AT ONCE (not when the process finally exits); a late Allow changes nothing and the file is untouched", async () => {
    const s = await api("work"); const { store, runs, approvals, workdir, newTask, call } = s;
    const task = newTask();
    const running = call("POST", `/v1/tasks/${task.id}/run`);
    expect(await waitUntil(() => store.listApprovals(task.company_id, "pending").length === 1)).toBe(true);
    const [pending] = store.listApprovals(task.company_id, "pending");
    expect((await call("PATCH", `/v1/tasks/${task.id}`, { status: "CANCELLED" })).status).toBe(200);
    // No waiting here: at the moment the PATCH answered, the approval is already closed.
    expect(store.getApproval(pending.id)).toMatchObject({ status: "rejected", decided_by: "stop" });
    expect(approvals.decide(pending.id, "allow")).toBe(false);
    await running;
    expect(readFileSync(join(workdir, "notes.md"), "utf8")).toBe("old\n");
    expect(runs.size).toBe(0);
  }, 20_000);

  it("negative (review r2 D1): if the gate cannot be written POST /v1/stop answers an ERROR (503) that says new work is NOT blocked, while the running task is still stopped", async () => {
    const { store, runs, newTask, call } = await api();
    const task = newTask();
    const running = call("POST", `/v1/tasks/${task.id}/run`);
    expect(await waitUntil(() => runs.size === 1)).toBe(true);
    vi.spyOn(store, "setStopped").mockImplementation(() => { throw new Error("database is locked"); });
    const stop = await call("POST", "/v1/stop", {});
    expect(stop.status).toBe(503);
    expect(JSON.stringify(stop.body)).toMatch(/NOT blocked/);
    expect(JSON.stringify(stop.body)).toMatch(/1 running/);
    await running;
    expect(store.getTask(task.id)!.status).toBe("CANCELLED"); // the work was stopped anyway
    expect(store.stoppedAt()).toBeNull();
  }, 20_000);

  it("negative (review D3): with the gate closed 'run this task' answers 409 'stopped', not a success-looking 200", async () => {
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = "silent";
    const { store, newTask, call } = await api();
    const task = newTask();
    store.setStopped("phone");
    const r = await call("POST", `/v1/tasks/${task.id}/run`);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toMatch(/stopped/i);
    expect(store.getTask(task.id)!.status).toBe("OPEN");
  });

  it("PATCH CANCELLED on a RUNNING task stops that run (it was a 409 before) and leaves the gate open", async () => {
    const { store, runs, newTask, call } = await api();
    const task = newTask();
    const running = call("POST", `/v1/tasks/${task.id}/run`);
    expect(await waitUntil(() => runs.size === 1)).toBe(true);
    expect((await call("PATCH", `/v1/tasks/${task.id}`, { status: "CANCELLED" })).status).toBe(200);
    await running;
    expect(store.getTask(task.id)).toMatchObject({ status: "CANCELLED" });
    expect(store.stoppedAt()).toBeNull();
  }, 20_000);
});

describe("the line the phone gets after a Stop (BRA-262 low note)", () => {
  it("a Stop whose gate was saved says it stopped", () => {
    const line = stopAuditText({ stopped: true, stoppedAt: "2026-12-05T08:00:00.000Z", runs: 2, approvals: 1 });
    expect(line).toBe("Stopped on this computer: 2 running, 1 approvals cancelled.");
  });

  it("negative: a Stop whose gate could NOT be saved is a WARNING that new work is not blocked, never a plain 'stopped'", () => {
    const line = stopAuditText({ stopped: true, stoppedAt: null, runs: 2, approvals: 1, gateError: "EROFS: read-only file system, /home/u/.braavo/daemon.db" });
    expect(line.startsWith("WARNING")).toBe(true);
    expect(line).toMatch(/NOT blocked/);
    expect(line).toMatch(/2 running, 1 approvals/);
    expect(line).not.toContain("daemon.db"); // the error text (a path) stays on the computer
  });

  it("the daemon hands the phone that line when the gate cannot be saved, and still answers the caller 503", async () => {
    const store = new DaemonStore(":memory:");
    closers.push(() => store.close());
    vi.spyOn(store, "setStopped").mockImplementation(() => { throw new Error("disk full"); });
    const lines: string[] = [];
    const daemon = new Daemon({ store, token: "tok_test", version: "test", runs: new RunRegistry(), onStop: r => lines.push(stopAuditText(r)) });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/v1/stop", headers: { Authorization: "Bearer tok_test" } }, r => { r.resume(); resolve(r.statusCode!); });
      req.on("error", reject); req.end();
    });
    expect(status).toBe(503);
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith("WARNING")).toBe(true);
  });
});
