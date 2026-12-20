import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { DEFAULT_ADAPTERS, isApprovalAuthority, runWorkerTurn, type AskAnswer, type WorkerEvent } from "../acp";
import { ApprovalCenter, type WorkerDeps } from "../workers";

// ENT-11: in a managed external agent session every permission names who decided it, and only this
// computer or one paired phone session can allow anything a person must approve.

const FAKE = join(__dirname, "fixtures", "fake-acp-agent.cjs");
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); delete process.env.FAKE_ACP_SCENARIO; });

function setup(policy = "ask") {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(tmpdir(), "braavo-ent11-"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Gemini CLI", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini" });
  store.setWorker(created.id, { workdir, approvalPolicy: policy });
  return { store, co, agent: store.getAgent(created.id)!, workdir };
}
const deps = (store: DaemonStore, approvals: ApprovalCenter): WorkerDeps =>
  ({ keys: { get: () => undefined }, adapters: { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [FAKE] } }, approvals, timeoutMs: 10_000 });
const READ = { id: "tc1", title: "Fetch https://example.invalid/page", tool: "fetch", paths: [] as string[] };
type Permission = Extract<WorkerEvent, { kind: "permission" }>;

describe("managed decision authority (ENT-11)", () => {
  it("accepts only this computer or one paired phone session as a person's decision source", () => {
    for (const ok of ["local", "phone:sess-123", "phone:a", "phone:ABCDEFGH"]) expect(isApprovalAuthority(ok)).toBe(true);
    for (const bad of ["", "user", "policy", "timeout", "stop", "mcp", "relay", "platform", "mcp-authority.v1", "phone:",
      "phone:abcdefghi", "phone:a b", "phone:a\nb", "phone:\u0085x", "Local", "local ", "phone", null, undefined, 1, {}]) {
      expect(isApprovalAuthority(bad)).toBe(false);
    }
  });

  it("refuses a decision from an unrecognised source without storing it, then settles once from this computer", async () => {
    const { store, co, agent } = setup();
    const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
    const answer = center.ask(agent, null, READ);
    const id = store.listApprovals(co.id)[0].id;
    for (const by of ["mcp", "relay", "platform", "phone:", "phone:toolong99", "phone:a b", "user", "timeout", ""]) {
      expect(center.decide(id, "allow", by)).toBe(false);
      expect(center.decide(id, "reject", by)).toBe(false);
    }
    expect(center.decide(id, "maybe" as never)).toBe(false);
    expect(center.status(id)).toBe("pending");
    expect(center.isPending(id)).toBe(true);
    expect(center.decide(id, "allow")).toBe(true);
    expect(await answer).toEqual({ decision: "allow", by: "user", source: "local", approvalId: id });
    expect(store.getApproval(id)).toMatchObject({ status: "allowed", decided_by: "local" });
    expect(center.decide(id, "reject", "phone:sess-1")).toBe(false);
  });

  it("carries a phone session, a timeout and a Stop as the source of the answer", async () => {
    const { store, co, agent } = setup();
    const center = new ApprovalCenter(store, { timeoutMs: 80 });
    const phone = center.ask(agent, "t1", READ);
    const phoneId = store.listApprovals(co.id)[0].id;
    expect(center.decide(phoneId, "reject", "phone:sess-123")).toBe(true);
    expect(await phone).toEqual({ decision: "reject", by: "user", source: "phone:sess-123", approvalId: phoneId });
    const expired = await center.ask(agent, "t1", { ...READ, id: "tc2" });
    expect(expired).toMatchObject({ decision: "reject", by: "timeout", source: "timeout" });
    const stopped = center.ask(agent, "t2", { ...READ, id: "tc3" });
    expect(center.cancelAll("t2")).toBe(1);
    expect(await stopped).toMatchObject({ decision: "reject", by: "stop", source: "stop" });
  });

  it.each<[string, AskAnswer, "allow" | "reject", string]>([
    ["no source", { decision: "allow", by: "user" }, "reject", "policy"],
    ["an MCP source", { decision: "allow", by: "user", source: "mcp" }, "reject", "policy"],
    ["a platform snapshot", { decision: "allow", by: "user", source: "mcp-authority.v1" }, "reject", "policy"],
    ["a malformed phone", { decision: "allow", by: "user", source: "phone:a b" }, "reject", "policy"],
    ["an allow labelled timeout", { decision: "allow", by: "timeout", source: "local" }, "reject", "policy"],
    ["a reject from an unknown source", { decision: "reject", by: "user", source: "relay" }, "reject", "unverified"],
    ["this computer", { decision: "allow", by: "user", source: "local", approvalId: "ap_1" }, "allow", "local"],
    ["a paired phone", { decision: "allow", by: "user", source: "phone:sess-123", approvalId: "ap_2" }, "allow", "phone:sess-123"],
  ])("a person's answer from %s reaches the agent only with a verified source", async (_label, answer, decision, source) => {
    const { workdir } = setup();
    const events: WorkerEvent[] = [];
    await runWorkerTurn({ command: process.execPath, args: [FAKE], cwd: workdir, prompt: "p", policy: "ask",
      onEvent: e => events.push(e), ask: async () => answer, timeoutMs: 10_000 });
    const edit = events.find((e): e is Permission => e.kind === "permission" && e.tool === "edit")!;
    expect(edit).toMatchObject({ decision, source });
    if (answer.approvalId && decision === "allow") expect(edit.approvalId).toBe(answer.approvalId);
    expect(events.some(e => e.kind === "diff")).toBe(decision === "allow");
  });

  it("drops an approval id that is not a plain reference", async () => {
    const { workdir } = setup();
    const events: WorkerEvent[] = [];
    await runWorkerTurn({ command: process.execPath, args: [FAKE], cwd: workdir, prompt: "p", policy: "ask",
      onEvent: e => events.push(e), ask: async () => ({ decision: "reject", by: "user", source: "local", approvalId: "../x\n" }), timeoutMs: 10_000 });
    const perms = events.filter((e): e is Permission => e.kind === "permission");
    expect(perms.length).toBeGreaterThan(0);
    for (const p of perms) expect(p.approvalId).toBeUndefined();
  });

  it("records the deciding source and approval id on the managed task's permission events", async () => {
    const { store, co, agent } = setup("ask");
    const task = store.createTask({ companyId: co.id, title: "Edit", assigneeAgentId: agent.id, createdBy: "user" });
    const center: ApprovalCenter = new ApprovalCenter(store, { timeoutMs: 300, onRequest: id => {
      const tool = store.getApproval(id)!.tool;
      if (tool === "edit") center.decide(id, "allow");
      else if (tool === "execute") center.decide(id, "reject", "phone:sess-9");
      else center.decide(id, "allow", "mcp"); // refused: the outside read times out
    } });
    expect((await runTask(store, task.id, { keys: { get: () => undefined }, worker: deps(store, center) })).outcome).toBe("done");
    const perms = store.taskEvents(task.id).filter(e => e.kind === "permission").map(e => e.data as Permission);
    const rows = store.listApprovals(co.id);
    const byTool = (tool: string) => rows.find(r => r.tool === tool)!;
    expect(perms).toEqual([
      expect.objectContaining({ tool: "edit", decision: "allow", by: "user", source: "local", approvalId: byTool("edit").id }),
      expect.objectContaining({ tool: "execute", decision: "reject", by: "user", source: "phone:sess-9", approvalId: byTool("execute").id }),
      expect.objectContaining({ tool: "read", decision: "reject", by: "timeout", source: "timeout", approvalId: byTool("read").id }),
    ]);
    expect(byTool("read")).toMatchObject({ status: "expired", decided_by: "timeout" });
    expect(byTool("execute")).toMatchObject({ status: "rejected", decided_by: "phone:sess-9" });
  });
});
