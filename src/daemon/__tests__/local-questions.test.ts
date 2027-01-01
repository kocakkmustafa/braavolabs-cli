import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_ADAPTERS, policyDecision, runWorkerTurn, type WorkerTurn } from "../acp";
import { RelayApprovals } from "../relay-approval";
import { RunRegistry } from "../runs";
import { mayShareFolder, startsIn } from "../real-place";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import type { TaskRunResult } from "../tasks";
import { ApprovalCenter, runWorkerTask } from "../workers";
import { removeFolder, WINDOWS } from "../../test-support/platform";

/** Questions of CLI employees on this computer have no time limit: what must not go wrong because of it. */
const FAKE = join(__dirname, "fixtures", "fake-acp-agent.cjs");
const closers: Array<() => unknown> = [];
afterEach(async () => { vi.useRealTimers(); while (closers.length) await closers.pop()!(); });

const folder = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "braavo-local-"))); closers.push(() => removeFolder(dir)); return dir; };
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
      engine: "gemini", command: process.execPath, args: [FAKE], cwd: folder(), prompt: "x", policy: "ask", timeoutMs: 4_000, onEvent: () => {},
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

  it.each([["read", "a.md"], ["read", "new.md"], ["edit", "new.md"], ["edit", "a.md"]])("no yes is for a place that takes too much to find (%s %s), nobody is asked for one", async (tool, name) => {
    const { store, workdir, agent, center, waiting } = setup();
    for (const at of ["one", "two"]) { mkdirSync(join(workdir, at)); writeFileSync(join(workdir, at, "a.md"), "a"); }
    const long = Array.from({ length: 4 }, () => "f".repeat(200)).join("/"), deep = join(workdir, long);
    mkdirSync(join(deep, "x"), { recursive: true });
    for (let i = 0; i < 36; i++) symlinkSync("x/../".repeat(200) + (i < 35 ? `b${i + 1}` : "turn"), join(deep, `b${i}`), "dir");
    symlinkSync(join(workdir, "one"), join(deep, "turn"), "dir");
    symlinkSync(join(deep, "b0"), join(workdir, "docs"), "dir");
    const paths = Array.from({ length: 6 }, () => `docs/${name}`); // once is within the budget of a request, six times is not
    expect(policyDecision("ask", "read", paths.slice(0, 1), workdir)).toBe("allow");
    for (const policy of ["ask", "edits", "readonly"] as const) expect(policyDecision(policy, tool, paths, workdir)).toBe("reject");
    const answer = center.ask(agent, "t1", { ...EDIT, tool, paths });
    const [id] = waiting();
    rmSync(join(deep, "turn"));
    symlinkSync(join(workdir, "two"), join(deep, "turn"), "dir");
    expect(center.decide(id, "allow")).toBe(false);
    expect(await answer).toMatchObject({ decision: "reject" });
    expect(store.getApproval(id)).toMatchObject({ status: "expired" });
    expect(waiting()).toEqual([]); // not asked again without end
  });

  it("a yes is for both places that a name with .. behind a link can mean", async () => {
    const { workdir, agent, center, waiting } = setup();
    for (const at of ["one/in", "two/in"]) mkdirSync(join(workdir, at), { recursive: true });
    symlinkSync("one/in", join(workdir, "link"));
    const request = { ...EDIT, tool: "read", paths: ["link/../notes.md"] };
    const kept = center.ask(agent, null, request);
    expect(center.decide(waiting()[0], "allow")).toBe(true);
    expect(await kept).toMatchObject({ decision: "allow" });
    void center.ask(agent, null, { ...request, id: "c2" });
    const [first] = waiting();
    rmSync(join(workdir, "link"));
    symlinkSync("two/in", join(workdir, "link"));
    expect(center.decide(first, "allow")).toBe(false);
    expect(center.renewedAs(first)).toBe(waiting()[0]);
  });

  it("a question is for the folder the employee really works in, also when the link to it is turned meanwhile", async () => {
    const { store, hire, center, waiting } = setup();
    const home = folder(), link = join(home, "current");
    for (const at of ["one", "two"]) { mkdirSync(join(home, at)); writeFileSync(join(home, at, "notes.md"), at); }
    symlinkSync("one", link);
    const agent = hire("Linked", link), seen: unknown[] = [];
    center.observe({ onRequest: info => { seen.push([info.workdir, center.sourceVerified(info)]); } });
    const answer = center.ask(agent, null, EDIT);
    rmSync(link);
    symlinkSync("two", link);
    writeFileSync(join(home, "one", "notes.md"), "somebody else wrote here");
    const [first] = waiting();
    expect(center.decide(first, "allow")).toBe(false); // the file in the first folder changed: asked again, for the same folder
    expect(center.decide(waiting()[0], "allow")).toBe(true);
    expect(await answer).toMatchObject({ decision: "allow" });
    expect(seen).toEqual([[join(home, "one"), true], [join(home, "one"), false]]); // once the link is turned, a phone cannot say yes
    expect(store.getAgent(agent.id)!.workdir).toBe(link); // what the person typed stays
  });

  it("a yes does not act when the place cannot be found any more", async () => {
    const { workdir, agent, center, waiting } = setup();
    symlinkSync("notes.md", join(workdir, "link.md"));
    const answer = center.ask(agent, null, { ...EDIT, tool: "read", paths: ["link.md"] });
    rmSync(join(workdir, "link.md"));
    symlinkSync("link.md", join(workdir, "link.md")); // a circle
    expect(center.decide(waiting()[0], "allow")).toBe(false);
    expect(await answer).toMatchObject({ decision: "reject" });
    expect(waiting()).toEqual([]);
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

  it("a yes for a place that can no longer be found says that nobody decided, and nothing is asked", async () => {
    const { store, workdir, agent, center, waiting } = setup();
    const { said, relay } = phone(center);
    const answer = center.ask(agent, null, { ...EDIT, title: "Read notes.md", tool: "read" });
    const [id] = waiting();
    rmSync(join(workdir, "notes.md"));
    symlinkSync("notes.md", join(workdir, "notes.md")); // a circle: where it leads is not known
    expect(center.decide(id, "allow")).toBe(false);
    expect(await answer).toMatchObject({ decision: "reject" });
    expect(said.lines.at(-1)).toBe("The computer ended the question; nobody decided: Read notes.md");
    expect(said.lines.join("\n")).not.toContain("asked again");
    expect(said.cards).toEqual([id]);
    expect(waiting()).toEqual([]);
    expect(store.getApproval(id)).toMatchObject({ status: "expired", decided_by: "unknown" });
  });

  it("a phone yes for a place that can no longer be found is answered with that one line", async () => {
    const { workdir, agent, center, waiting } = setup();
    const { said, relay } = phone(center);
    const answer = center.ask(agent, null, { ...EDIT, title: "Read notes.md", tool: "read" });
    const [id] = waiting();
    // The place is lost after the phone's request was checked, while the yes is being taken.
    const decide = center.decide.bind(center);
    center.decide = (...args: Parameters<typeof decide>) => {
      rmSync(join(workdir, "notes.md"));
      symlinkSync("notes.md", join(workdir, "notes.md"));
      return decide(...args);
    };
    expect(await relay.remote(id, "allow")).toBe("not-waiting");
    expect(await answer).toMatchObject({ decision: "reject" });
    expect(said.lines).toEqual(["The computer ended the question; nobody decided: Read notes.md"]);
  });
});

describe("the daemon goes on while a question waits", () => {
  async function daemonWith(s: ReturnType<typeof setup>, more: { runTask?: (runs: RunRegistry) => (taskId: string) => Promise<TaskRunResult>; runGoal?: (goalId: string) => Promise<unknown> } = {}) {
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
    const daemon = new Daemon({ store: s.store, token, version: "test", approvals: s.center, runs, runTask: more.runTask?.(runs) ?? runTask, ...(more.runGoal ? { runGoal: more.runGoal } : {}) } as never);
    const port = await daemon.listen(0);
    const start = (kind: string) => (id: string) => fetch("http://127.0.0.1:" + port + "/v1/" + kind + "/" + id + "/run", { method: "POST", headers: { Authorization: "Bearer " + token } });
    const run = start("tasks"), runGoal = start("goals");
    const task = (title: string, agentId: string) => s.store.createTask({ companyId: s.co.id, title, assigneeAgentId: agentId, createdBy: "user" });
    return { daemon, runs, started, run, runGoal, task };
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

  it("an employee waits for the folder also when its name goes through a link and ..", async () => {
    const top = folder(), away = folder();
    for (const dir of [join(away, "in"), join(away, "proj"), join(top, "proj")]) mkdirSync(dir);
    symlinkSync(join(away, "in"), join(top, "link"));
    symlinkSync("proj", join(top, "turned"));
    // Where the first employee really stands: its program is started in the place that was worked out, so nothing is left open. Windows tidies
    // the name of a folder before it goes there; every other system goes up from where the link leads.
    const [stands, apart] = WINDOWS ? [join(top, "proj"), join(away, "proj")] : [join(away, "proj"), join(top, "proj")];
    expect(startsIn(`${top}/link/../proj`)).toBe(stands);
    expect(mayShareFolder(stands, apart)).toBe(false);
    for (const [one, two] of [[join(top, "turned"), join(top, "proj")], [`${top}/link/../proj`, `${top}/link/../proj`], [`${top}/link/../proj`, stands], [join(top, "proj"), `${top}/link/../proj`]]) {
      const s = setup();
      const asking = s.hire("First", one!), same = s.hire("Second", two!), other = s.hire("Other folder", folder());
      const { daemon, started, run, task } = await daemonWith(s);
      task("ask first", asking.id);
      const first = daemon.runTasks();
      await vi.waitFor(() => expect(s.waiting()).toHaveLength(1));
      rmSync(join(top, "turned")); // the asking employee stays where it started
      symlinkSync("link", join(top, "turned"));
      const blocked = task("same folder", same.id);
      task("other folder", other.id);
      expect(await daemon.runTasks()).toMatchObject({ outcome: "done" });
      expect(await daemon.runTasks(), `${one} ${two}`).toBeNull();
      expect(started).toEqual(["ask first", "other folder"]);
      expect((await run(blocked.id)).status).toBe(409);
      expect(s.center.decide(s.waiting()[0], "allow")).toBe(true);
      expect(await first).toMatchObject({ outcome: "done" });
      expect(await daemon.runTasks()).toMatchObject({ taskId: blocked.id, outcome: "done" });
      await daemon.close();
    }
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

  /** The real worker around an agent that asks and then does what `then` says. */
  const worker = (s: ReturnType<typeof setup>, then: (t: WorkerTurn, answer: Promise<unknown>) => Promise<unknown>) => (runs: RunRegistry) => (taskId: string) => {
    const task = s.store.getTask(taskId)!;
    return runWorkerTask(s.store, task, s.store.getAgent(task.assignee_agent_id!)!, {
      keys: { get: () => undefined }, approvals: s.center, runs, env: { GEMINI_API_KEY: randomUUID(), GOOGLE_GENAI_USE_VERTEXAI: "0" },
      adapters: DEFAULT_ADAPTERS, turn: async (t: WorkerTurn) => { await then(t, t.ask(EDIT)); return { stopReason: t.signal?.aborted ? "stopped" : "end_turn", text: "ok" }; },
    } as never);
  };

  it("asks for the folder the program was started in, also when the link to it was turned before the question", async () => {
    const s = setup(), home = folder(), link = join(home, "current"), seen: Array<string | null> = [];
    for (const at of ["one", "two"]) mkdirSync(join(home, at));
    symlinkSync("one", link);
    s.center.observe({ onRequest: info => { seen.push(info.workdir); s.center.decide(info.id, "allow"); } });
    const task = s.store.createTask({ companyId: s.co.id, title: "x", assigneeAgentId: s.hire("Linked", link).id, createdBy: "user" });
    const turn = async (t: WorkerTurn) => {
      expect(t.cwd).toBe(link);
      rmSync(link);
      symlinkSync("two", link);
      expect(await t.ask(EDIT, undefined, undefined, join(home, "one"))).toMatchObject({ decision: "allow" });
      return { stopReason: "end_turn", text: "ok" };
    };
    expect(await runWorkerTask(s.store, task, s.store.getAgent(task.assignee_agent_id!)!, { keys: { get: () => undefined }, approvals: s.center, env: { GEMINI_API_KEY: randomUUID(), GOOGLE_GENAI_USE_VERTEXAI: "0" }, adapters: DEFAULT_ADAPTERS, turn } as never)).toMatchObject({ outcome: "done" });
    expect(seen).toEqual([join(home, "one")]);
  });

  it("a task that waited when the program closed says so; one a person stopped says that", async () => {
    const s = setup();
    const { daemon, runs, run, task } = await daemonWith(s, { runTask: worker(s, (_t, answer) => answer) });
    const stopped = task("stopped", s.agent.id);
    let call = run(stopped.id).then(r => r.json());
    await vi.waitFor(() => expect(s.waiting()).toHaveLength(1));
    runs.stopTask(stopped.id); s.center.cancelAll(stopped.id);
    expect(await call).toMatchObject({ outcome: "stopped", note: "stopped by user" });
    const closed = task("closed", s.agent.id);
    call = run(closed.id).then(r => r.json());
    await vi.waitFor(() => expect(s.waiting()).toHaveLength(1));
    await daemon.close();
    await call;
    expect(s.store.getTask(closed.id)).toMatchObject({ status: "CANCELLED", note: "Braavo was closed while this waited for an answer. Nobody decided." });
  }, 10_000);

  it("a question ends with its agent, or with its call, and a late yes is refused", async () => {
    const s = setup();
    let end: (t: WorkerTurn) => void = t => t.onPromptClosed!();
    const { daemon, run, task } = await daemonWith(s, { runTask: worker(s, async (t, answer) => { end(t); await answer; }) });
    for (const by of ["the agent ended", "the call ended"]) {
      await run(task(by, s.agent.id).id);
      const [row] = s.store.listApprovals(s.co.id).filter(a => s.store.getTask(a.task_id!)!.title === by);
      expect(row).toMatchObject({ status: "expired", decided_by: "agent" });
      expect(s.center.decide(row.id, "allow")).toBe(false);
      expect(s.store.getApproval(row.id)!.status).toBe("expired");
      end = t => { t.onQuestionVoid!("another call"); expect(s.waiting()).toHaveLength(1); t.onQuestionVoid!(EDIT.id); };
    }
    await daemon.close();
  }, 10_000);

  it("a second goal hears which goal waits for an answer, and where to give it", async () => {
    const s = setup();
    let finish = () => {};
    const { daemon, runGoal } = await daemonWith(s, { runGoal: () => new Promise<void>(resolve => { finish = resolve; }) });
    const goal = (title: string) => s.store.createGoal({ id: "g_" + randomUUID(), companyId: s.co.id, managerAgentId: s.agent.id, title, body: "" } as never) as unknown as { id: string };
    const first = goal("Tidy\nthe notes"), second = goal("Other");
    expect((await runGoal(first.id)).status).toBe(202);
    const refused = async () => { const r = await runGoal(second.id); expect(r.status).toBe(409); return r.text(); };
    expect(await refused()).toContain("another goal is running");
    const step = s.store.createTask({ companyId: s.co.id, title: "step", assigneeAgentId: s.agent.id, createdBy: s.agent.id });
    void s.center.ask(s.agent, step.id, EDIT);
    expect(await refused()).toContain("another goal is running"); // a question of another task
    s.store.setTaskGoal(step.id, first.id);
    expect(await refused()).toContain("A goal waits for your answer: Tidy the notes. Decide first: braavo company approve " + s.waiting()[0].slice(0, 11));
    finish();
    await vi.waitFor(async () => expect((await runGoal(second.id)).status).toBe(202));
    finish();
    await daemon.close();
  }, 10_000);
});
