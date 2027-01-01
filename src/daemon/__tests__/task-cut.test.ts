/** The background program ends while an employee's task waits for the model: after the next start the person can run it again. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENDED_STEP_NOTE } from "../goal-spend";
import { RunRegistry } from "../runs";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import { parkCutTasks, runTask } from "../tasks";

const keys = { get: () => undefined };
const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });

let store: DaemonStore; let companyId: string; let agentId: string; let daemon: Daemon | undefined;
let runs: RunRegistry; let model: ReturnType<typeof vi.fn>;

beforeEach(() => {
  store = new DaemonStore(":memory:"); runs = new RunRegistry(() => store.stoppedAt() !== null);
  companyId = store.createCompany({ name: "Example" }).id;
  agentId = store.createAgent({ companyId, name: "Writer", role: "ceo", provider: "OLLAMA", model: "made-up" }).id;
  // The model begins and never ends.
  model = vi.fn(async () => new Response(new ReadableStream({ start() { /* never */ } }), { status: 200 }));
});
afterEach(async () => { await daemon?.close(); daemon = undefined; store.close(); });

const newTask = () => store.createTask({ companyId, title: "draft", assigneeAgentId: agentId, createdBy: "user" }).id;
const run = (id: string) => runTask(store, id, { keys, fetchImpl: model as never, runs });
/** Runs the task until the model is asked, and leaves it there, as a killed program does. */
async function leaveMidCall(id: string) {
  void run(id);
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1));
  expect(store.getTask(id)!.status).toBe("RUNNING");
  runs = new RunRegistry(() => store.stoppedAt() !== null);
}
async function http() {
  daemon = new Daemon({ store, token: "t", version: "0", runs, runTask: run });
  const port = await daemon.listen(0);
  return (path: string, body?: unknown, method = "POST") => fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { Authorization: "Bearer t" }, ...(body ? { body: JSON.stringify(body) } : {}) });
}

describe("a start after the program ended while a task waited for the model", () => {
  it("closes the task, frees its employee and asks nothing by itself", async () => {
    const id = newTask(); await leaveMidCall(id);
    expect(parkCutTasks(store)).toBe(1);
    expect(store.getTask(id)).toMatchObject({ status: "CANCELLED", note: ENDED_STEP_NOTE, locked_by_run_id: null, ended_at: expect.any(String) });
    expect(store.getAgent(agentId)!.status).toBe("idle");
    expect(store.runnableTasks()).toEqual([]);
    expect(model).toHaveBeenCalledTimes(1);
    expect(parkCutTasks(store)).toBe(0);
  });

  it("the person cancels, reopens and runs it, and the model is asked once more", async () => {
    const id = newTask(); await leaveMidCall(id);
    parkCutTasks(store);
    const call = await http();
    expect((await call(`/tasks/${id}`, { status: "OPEN" }, "PATCH")).status).toBe(200);
    expect((await call(`/tasks/${id}`, { status: "CANCELLED" }, "PATCH")).status).toBe(200);
    expect((await call(`/tasks/${id}`, { status: "OPEN" }, "PATCH")).status).toBe(200);
    model.mockResolvedValueOnce(sse("A draft"));
    expect((await call(`/tasks/${id}/run`)).status).toBe(200);
    expect(store.getTask(id)).toMatchObject({ status: "DONE", result: "A draft" });
    expect(model).toHaveBeenCalledTimes(2);
  });

  it("keeps the record of an answer that did come, so it is not asked again", async () => {
    const id = newTask();
    store.claimTask(id, "tr_1"); store.beginTaskDispatch(id, "tr_1"); store.completeTaskDispatch(id, "tr_1");
    expect(parkCutTasks(store)).toBe(1);
    store.updateTask(id, { status: "OPEN" });
    expect(await run(id)).toMatchObject({ outcome: "skipped", note: expect.stringMatching(/completed/) });
    expect(model).not.toHaveBeenCalled();
  });

  it("leaves alone what is not a running task of a native employee", () => {
    const cli = store.createAgent({ companyId, name: "Helper", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini", reportsToAgentId: agentId }).id;
    const other = newTask(); store.updateTask(other, { assigneeAgentId: cli }); store.claimTask(other, "tr_2"); store.beginTaskDispatch(other, "tr_2");
    const idle = ["OPEN", "DONE", "FAILED", "CANCELLED"].map(status => { const id = newTask(); store.updateTask(id, { status: status as never, note: "kept" }); return id; });
    const step = store.createTask({ companyId, title: "step", assigneeAgentId: agentId, createdBy: "user", origin: "goal" }).id; store.claimTask(step, "tr_4");
    idle.push(step); // a goal's step is its goal's to close
    const before = [other, ...idle].map(id => store.getTask(id));
    expect(parkCutTasks(store)).toBe(0);
    expect([other, ...idle].map(id => store.getTask(id))).toEqual(before);
    expect(store.db.prepare("SELECT 1 FROM task_dispatch WHERE task_id = ?").get(other)).toBeDefined();
  });

  it("does not free an employee that a person paused", () => {
    const id = newTask(); store.claimTask(id, "tr_3"); store.setAgentStatus(agentId, "paused");
    parkCutTasks(store);
    expect(store.getAgent(agentId)!.status).toBe("paused");
  });
});
