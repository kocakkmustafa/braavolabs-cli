import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { runWorkerTurn } from "../acp";
import { RelayApprovals } from "../relay-approval";
import { RunRegistry } from "../runs";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import type { TaskRunResult } from "../tasks";
import { ApprovalCenter } from "../workers";

/** Questions of CLI employees on this computer have no time limit: what must not go wrong because of it. */
const FAKE = join(__dirname, "fixtures", "fake-acp-agent.cjs");
const closers: Array<() => void> = [];
afterEach(() => { vi.useRealTimers(); while (closers.length) closers.pop()!(); });

const folder = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "braavo-local-"))); closers.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
function setup() {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const co = store.createCompany({ name: "Acme" });
  const hire = (name: string, workdir: string) => {
    const a = store.createAgent({ companyId: co.id, name, role: "engineer", provider: "ACP", model: "gemini", engine: "gemini" });
    store.setWorker(a.id, { workdir, approvalPolicy: "ask" });
    return store.getAgent(a.id)!;
  };
  const workdir = folder();
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const agent = hire("Gemini CLI", workdir);
  const center = new ApprovalCenter(store);
  const waiting = () => store.listApprovals(co.id).filter(a => a.status === "pending").map(a => a.id);
  return { store, co, hire, workdir, agent, center, waiting };
}
const EDIT = { id: "c1", title: "Edit notes.md", tool: "edit", paths: ["notes.md"] };

describe("a question waits", () => {
  it("is still open after a week, and the yes then reaches the agent", async () => {
    vi.useFakeTimers();
    const { agent, center, waiting } = setup();
    const answer = center.ask(agent, null, EDIT);
    await vi.advanceTimersByTimeAsync(7 * 24 * 3_600_000);
    const [id] = waiting();
    expect(center.decide(id, "allow")).toBe(true);
    expect(await answer).toMatchObject({ decision: "allow", by: "user" });
  });

  it("the turn's time limit does not end the agent while a person reads", async () => {
    let asked = 0;
    const result = await runWorkerTurn({
      command: process.execPath, args: [FAKE], cwd: folder(), prompt: "x", policy: "ask", timeoutMs: 4_000, onEvent: () => {},
      ask: async () => { asked += 1; if (asked === 1) await new Promise(r => setTimeout(r, 6_000)); return { decision: "reject", by: "user", source: "local" }; },
    });
    expect(asked).toBeGreaterThan(1); // it went on after the long first answer
    expect(result.error).toBeUndefined();
  }, 20_000);

  it("the end of the process closes it with neither a yes nor a no, and asks nothing more", async () => {
    const { store, agent, center, waiting } = setup();
    const answer = center.ask(agent, "t1", EDIT);
    const [id] = waiting();
    expect(center.end()).toEqual(["t1"]);
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(store.getApproval(id)).toMatchObject({ status: "expired", decided_by: "end" });
    expect(center.decide(id, "allow")).toBe(false);
    expect(await center.ask(agent, "t1", { ...EDIT, id: "c2" })).toMatchObject({ decision: "reject", by: "stop" });
    expect(waiting()).toEqual([]);
  });
});

describe("before a yes acts, what it was for is looked at again", () => {
  it.each(["file", "link", "folder", "rule", "paused"])("asks again when the %s changed, and a yes to the new question acts", async what => {
    const { store, workdir, agent, center, waiting } = setup();
    if (what === "link") { writeFileSync(join(workdir, "a.md"), "a"); writeFileSync(join(workdir, "b.md"), "b"); symlinkSync("a.md", join(workdir, "link.md")); }
    const heard = vi.fn();
    const answer = center.ask(agent, "t1", what === "link" ? { ...EDIT, tool: "read", paths: ["link.md"] } : EDIT);
    void answer.then(heard);
    const [first] = waiting();
    if (what === "file") writeFileSync(join(workdir, "notes.md"), "somebody else wrote here\n");
    if (what === "link") { rmSync(join(workdir, "link.md")); symlinkSync("b.md", join(workdir, "link.md")); }
    if (what === "folder") store.setWorker(agent.id, { workdir: folder() });
    if (what === "rule") store.setWorker(agent.id, { approvalPolicy: "readonly" });
    if (what === "paused") store.setAgentStatus(agent.id, "paused");
    expect(center.decide(first, "allow")).toBe(false);
    const [second, ...more] = waiting();
    expect(more).toEqual([]);
    expect(second).not.toBe(first);
    expect(center.renewedAs(first)).toBe(second);
    expect(store.getApproval(first)).toMatchObject({ status: "expired", decided_by: "changed" });
    await Promise.resolve();
    expect(heard).not.toHaveBeenCalled();
    expect(center.decide(first, "allow")).toBe(false); // the old yes, sent once more
    expect(center.decide(second, "allow")).toBe(true);
    expect(await answer).toMatchObject({ decision: "allow", approvalId: second });
  });

  it("a no needs no second look, and a read is not asked again because the text of the file moved on", async () => {
    const { workdir, agent, center, waiting } = setup();
    const no = center.ask(agent, null, EDIT);
    writeFileSync(join(workdir, "notes.md"), "new text\n");
    expect(center.decide(waiting()[0], "reject")).toBe(true);
    expect(await no).toMatchObject({ decision: "reject", by: "user" });
    const read = center.ask(agent, null, { ...EDIT, id: "c2", tool: "read" });
    writeFileSync(join(workdir, "notes.md"), "newer text\n");
    expect(center.decide(waiting()[0], "allow")).toBe(true);
    expect(await read).toMatchObject({ decision: "allow" });
  });
});

describe("on the phone", () => {
  const phone = (center: ApprovalCenter) => {
    const said = { cards: [] as string[], lines: [] as string[], session: "s1" as string | null };
    const relay = new RelayApprovals(center, { getSessionId: () => said.session, emitApprovalRequest: async id => { said.cards.push(id); }, emitAudit: async line => { said.lines.push(line); } });
    return { said, relay };
  };
  const FETCH = { id: "f1", title: "Fetch https://example.invalid/page", tool: "fetch", paths: [] as string[] };

  it("a new relay session is shown what still waits, once, and can answer it", async () => {
    const { agent, center, waiting } = setup();
    const { said, relay } = phone(center);
    const answer = center.ask(agent, null, FETCH);
    const [id] = waiting();
    relay.registered(); // the same session
    expect(said.cards).toEqual([id]);
    said.session = "s2";
    relay.registered(); relay.registered();
    expect(said.cards).toEqual([id, id]);
    expect(await relay.remote(id, "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow" });
  });

  it("a yes to something that changed approves nothing, says so, and shows the new question", async () => {
    const { store, agent, center, waiting } = setup();
    const { said, relay } = phone(center);
    void center.ask(agent, null, FETCH);
    const [first] = waiting();
    store.setWorker(agent.id, { approvalPolicy: "readonly" });
    expect(await relay.remote(first, "allow")).toBe("changed");
    expect(said.lines).toEqual(["This has changed, so it is asked again: Fetch https://example.invalid/page"]);
    expect(said.cards).toEqual([first, waiting()[0]]);
  });
});

describe("the daemon goes on while a question waits", () => {
  async function daemonWith(s: ReturnType<typeof setup>) {
    const runs = new RunRegistry(() => s.store.stoppedAt() !== null);
    const started: string[] = [];
    const runTask = async (taskId: string): Promise<TaskRunResult> => {
      const task = s.store.getTask(taskId)!;
      s.store.claimTask(taskId, "run-" + taskId);
      started.push(task.title);
      const run = runs.register("worker", taskId);
      if (task.title.startsWith("ask")) {
        await s.center.ask(s.store.getAgent(task.assignee_agent_id!)!, taskId, EDIT);
        await new Promise(r => setTimeout(r, 20)); // an agent goes on working after its answer, unless it is stopped
      }
      run.end();
      if (run.signal.aborted) return { outcome: "stopped" };
      s.store.updateTask(taskId, { status: "DONE", lockedByRunId: null });
      return { outcome: "done" };
    };
    const token = randomUUID();
    const daemon = new Daemon({ store: s.store, token, version: "test", approvals: s.center, runs, runTask } as never);
    const port = await daemon.listen(0);
    const run = (id: string) => fetch("http://127.0.0.1:" + port + "/v1/tasks/" + id + "/run", { method: "POST", headers: { Authorization: "Bearer " + token } });
    const task = (title: string, agentId: string) => s.store.createTask({ companyId: s.co.id, title, assigneeAgentId: agentId, createdBy: "user" });
    return { daemon, started, run, task };
  }

  it("another employee's task runs; one in the same folder waits until the asking task has ended", async () => {
    const s = setup();
    const same = s.hire("Same folder", s.workdir), other = s.hire("Other folder", folder());
    const { daemon, started, run, task } = await daemonWith(s);
    task("ask first", s.agent.id);
    const first = daemon.runTasks();
    await vi.waitFor(() => expect(s.waiting()).toHaveLength(1));
    s.store.setWorker(s.agent.id, { workdir: folder() }); // the running agent stays where it started
    const blocked = task("same folder", same.id);
    task("other folder", other.id);
    expect(await daemon.runTasks()).toMatchObject({ outcome: "done" });
    expect(started).toEqual(["ask first", "other folder"]);
    expect(await daemon.runTasks()).toBeNull();
    const refused = await run(blocked.id);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("waits for your answer");
    expect(s.center.decide(s.waiting()[0], "allow")).toBe(false); // its folder is another one now: asked again
    expect(s.center.decide(s.waiting()[0], "allow")).toBe(true);
    expect(await first).toMatchObject({ outcome: "done" });
    expect(await daemon.runTasks()).toMatchObject({ taskId: blocked.id, outcome: "done" });
    await daemon.close();
  });

  it("the daemon can end while a question waits, also with a caller on the line", async () => {
    const s = setup();
    const { daemon, run, task } = await daemonWith(s);
    const call = run(task("ask and wait", s.agent.id).id).then(async r => (await r.json() as { outcome: string }).outcome);
    await vi.waitFor(() => expect(s.waiting()).toHaveLength(1));
    const id = s.waiting()[0];
    await daemon.close();
    expect(s.store.getApproval(id)).toMatchObject({ status: "expired", decided_by: "end" });
    expect(await call).toBe("stopped");
    expect(await daemon.runTasks()).toBeNull();
  }, 10_000);
});
