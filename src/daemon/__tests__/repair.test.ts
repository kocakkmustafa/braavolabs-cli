import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repairSession, type PullSnapshot } from "../repair";
import type { StreamEvent } from "../../core/providers";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const edit = (content: string): StreamEvent => ({ type: "tool_call", call: { id: "1", name: "write_file",
  argumentsJson: JSON.stringify({ path: "note", content }) } });
const done: StreamEvent = { type: "done", stopReason: "end_turn" };

function setup(maxRounds = 2, maxTurns = 4) {
  const temp = () => { const path = mkdtempSync(join(tmpdir(), "pr-bound-")); dirs.push(path); return path; };
  const root = temp();
  const file = join(root, "note");
  writeFileSync(file, "start");
  const state: PullSnapshot = { pull: "synthetic/one#1", open: true, head: "a", checkedHead: "a", checks: "failed" };
  const approve = vi.fn(async () => true);
  const stop = new AbortController();
  const run = repairSession({ root, checkpointDir: temp(), pull: state.pull, read: () => state,
    approve, signal: stop.signal, maxRounds, maxTurns, sandbox: { platform: "darwin" } });
  return { run, state, approve, stop, contents: () => readFileSync(file, "utf8") };
}

it("limits real edits across simulated PR heads, rejects duplicate delivery and never certifies a fix", async () => {
  const { run, state, contents, approve } = setup();
  expect(await run([[edit("first")], [done]])).toMatchObject({ reason: "unverified", rounds: 1, turns: 2 });
  expect(contents()).toBe("first");
  expect((await run([[edit("duplicate")]])).reason).toBe("duplicate");
  state.head = "b";
  expect((await run([[edit("stale")]])).reason).toBe("checks_required");
  state.checkedHead = "b";
  await run([[edit("second")], [done]]);
  state.head = state.checkedHead = "c";
  expect((await run([[edit("overflow")]])).reason).toBe("repair_limit");
  expect(contents()).toBe("second");
  expect(approve).toHaveBeenCalledTimes(2);
});

it.each(["stop", "head", "closed", "scope", "passed"])("stops before writing on %s during approval", async mode => {
  const { run, state, stop, approve, contents } = setup();
  approve.mockImplementationOnce(async () => {
    if (mode === "stop") stop.abort();
    if (mode === "head") state.head = state.checkedHead = "b";
    if (mode === "closed") state.open = false;
    if (mode === "scope") state.pull = "other";
    if (mode === "passed") state.checks = "passed";
    return true;
  });
  expect(await run([[edit("unsafe")], [edit("later")]])).toMatchObject({ turns: 1, reason: "stopped" });
  expect(contents()).toBe("start");
});

it("shares a finite turn budget across rounds and refuses concurrent starts", async () => {
  const { run, state, contents } = setup(3, 1);
  const pending = run([[edit("only")], [edit("later")]]);
  expect((await run([[edit("parallel")]])).reason).toBe("busy");
  expect((await pending).reason).toBe("turn_limit");
  state.checkedHead = state.head = "b";
  expect((await run([[edit("extra")]])).reason).toBe("turn_limit");
  expect(contents()).toBe("only");
});

it.each([0, -1, 0.5, Infinity, NaN])("requires explicit finite limits", bad => {
  expect(() => setup(bad)).toThrow();
  expect(() => setup(1, bad)).toThrow();
});

it("interrupts an unanswered approval and ignores a late accept", async () => {
  const { run, approve, stop, contents } = setup();
  let release!: (ok: boolean) => void;
  approve.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
  const pending = run([[edit("unsafe")]]);
  await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
  stop.abort();
  const result = await Promise.race([pending, new Promise<null>(resolve => setTimeout(() => resolve(null), 200))]);
  release(true);
  expect(result?.reason).toBe("stopped");
  expect(contents()).toBe("start");
});

it.each(["error", "deny"])("stops all subsequent tools on approval %s", async mode => {
  const { run, approve, contents } = setup();
  approve.mockImplementationOnce(async () => {
    if (mode === "error") throw new Error("private");
    return false;
  });
  expect((await run([[edit("one"), edit("two")], [done]])).reason).toBe("stopped");
  expect(approve).toHaveBeenCalledTimes(1);
  expect(contents()).toBe("start");
});
