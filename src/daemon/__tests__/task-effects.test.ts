import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { ApprovalCenter } from "../workers";
import { DEFAULT_ADAPTERS } from "../acp";

it.each(["success", "timeout", "crash", "native"])("does not dispatch a reopened task after %s", async scenario => {
  const dir = mkdtempSync(join(tmpdir(), "task-effect-"));
  const path = join(dir, "store.db");
  let store = new DaemonStore(path);
  try {
    const companyId = store.createCompany({ name: "test" }).id;
    const agent = store.createAgent({ companyId, name: "Writer", role: "ceo", provider: "OLLAMA", model: "test" });
    const task = store.createTask({ companyId, title: "draft", assigneeAgentId: agent.id, createdBy: "user" });
    const send = vi.fn(async () => { throw new Error("lost reply"); });
    const turn = vi.fn(async () => {
      if (scenario === "timeout") throw new Error("lost reply");
      return { text: "ok", stopReason: "end_turn" };
    });
    const run = () => runTask(store, task.id, {
      keys: { get: () => undefined }, fetchImpl: send,
      worker: { keys: { get: () => undefined }, env: { GEMINI_API_KEY: "x", OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "x" }, adapters: DEFAULT_ADAPTERS, approvals: new ApprovalCenter(store, {}), turn: turn as never },
    });
    if (scenario === "crash") {
      expect(store.claimTask(task.id, "first")).toBe(true);
      expect(() => store.beginTaskDispatch(task.id, "wrong")).toThrow();
      store.beginTaskDispatch(task.id, "first");
      expect(() => store.beginTaskDispatch(task.id, "first")).toThrow();
    } else if (scenario === "native") {
      await run();
      expect(send).toHaveBeenCalledTimes(1);
    } else {
      const worker = store.createAgent({ companyId, name: "worker", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini", reportsToAgentId: agent.id });
      store.updateTask(task.id, { assigneeAgentId: worker.id });
      expect((await run()).outcome).toBe("waiting");
      store.setWorker(worker.id, { workdir: dir });
      await Promise.all([run(), run()]);
      expect(turn).toHaveBeenCalledTimes(1);
    }
    store.close();
    store = new DaemonStore(path);
    store.updateTask(task.id, { status: "OPEN", lockedByRunId: null, assigneeAgentId: agent.id });
    expect(await run()).toMatchObject({ outcome: "skipped", note: expect.stringMatching(scenario === "success" ? /completed/ : /unconfirmed/) });
    expect(send).toHaveBeenCalledTimes(scenario === "native" ? 1 : 0);
    expect(store.getTask(task.id)?.status).toBe(scenario === "success" ? "DONE" : "FAILED");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
