import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, renameSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repairSession, type PullSnapshot } from "../repair";
import type { RepairSpendPolicy } from "../repair-spend";
import type { StreamEvent } from "../../core/providers";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const edit = (content: string): StreamEvent => ({ type: "tool_call", call: { id: "1", name: "write_file",
  argumentsJson: JSON.stringify({ path: "note", content }) } });
const done: StreamEvent = { type: "done", stopReason: "end_turn" };

function setup(maxRounds = 2, maxTurns = 4, spend?: RepairSpendPolicy) {
  const temp = () => { const path = mkdtempSync(join(tmpdir(), "pr-bound-")); dirs.push(path); return path; };
  const root = temp();
  const file = join(root, "note");
  writeFileSync(file, "start");
  const state: PullSnapshot = { pull: "synthetic/one#1", review: "clear", merge: "clean", open: true, head: "a", checkedHead: "a", checks: "failed" };
  const approve = vi.fn(async () => true);
  const stop = new AbortController();
  const checkpointDir = temp();
  const listeners = new Set<() => void>();
  const restart = (pull = state.pull, rounds = maxRounds, turns = maxTurns, over = spend) => repairSession({ root, checkpointDir, pull, read: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    approve, signal: stop.signal, maxRounds: rounds, maxTurns: turns, spend: over, sandbox: { platform: "darwin" } });
  return { run: restart(), listeners, restart, checkpointDir, state, approve, stop, contents: () => readFileSync(file, "utf8") };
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

it("reopens durable counters, folds repository case and never widens the original limits", async () => {
  const { run, restart, state, contents } = setup(2, 3);
  await run([[edit("one")], [done]]);
  state.pull = "Synthetic/ONE#1";
  expect(await restart()([[edit("replay")]])).toMatchObject({ reason: "duplicate", rounds: 1, turns: 2 });
  state.head = state.checkedHead = "b";
  expect(await restart(state.pull, 99, 99)([[edit("two")], [edit("extra")]])).toMatchObject({ turns: 3, reason: "turn_limit" });
  state.head = state.checkedHead = "c";
  expect((await restart()([[edit("three")]])).reason).toBe("repair_limit");
  expect(contents()).toBe("two");
});

it("isolates repo and pull number, refuses ambiguous identities", async () => {
  const { restart, state } = setup(1, 2);
  for (const pull of ["org/one#1", "org/one#2", "org/two#1", "other/one#1"]) {
    state.pull = pull;
    expect(await restart()([[done]])).toMatchObject({ rounds: 1, turns: 1 });
  }
  for (const bad of ["org/one#01", "org/one#0", "../one#1", "org/one#1 ", "org/one#1/2"]) expect(() => restart(bad)).toThrow();
});

it("rejects delivery replay even if the event claims a different head", async () => {
  const { restart, state } = setup();
  state.eventId = "e1";
  await restart()([[done]]);
  state.head = state.checkedHead = "b";
  expect((await restart()([[done]])).reason).toBe("duplicate");
  state.eventId = "e2";
  expect(await restart()([[done]])).toMatchObject({ turns: 2, rounds: 2 });
});

it("excludes a second session while approval is pending and preserves the debit on cancellation", async () => {
  const { run, restart, approve, state, contents } = setup();
  let release!: (ok: boolean) => void;
  approve.mockImplementationOnce(() => new Promise<boolean>(r => { release = r; }));
  const first = run([[edit("stale")]]);
  await vi.waitFor(() => expect(approve).toHaveBeenCalled());
  state.head = state.checkedHead = "b";
  const second = restart();
  const blocked = await second([[edit("competing")]]);
  release(true);
  expect((await first).reason).toBe("stopped");
  expect(blocked.reason).toBe("busy");
  expect(contents()).toBe("start");
  expect(await second([[done]])).toMatchObject({ turns: 2, rounds: 2 });
});

it("persists a reduced limit below usage without refunding earlier calls", async () => {
  const { run, restart, state } = setup();
  await run([[edit("first")], [done]]);
  state.head = state.checkedHead = "b";
  expect((await restart(state.pull, 2, 1)([[done]])).reason).toBe("turn_limit");
  expect((await restart()([[done]])).reason).toBe("turn_limit");
});

it.each(["repair-lock.sqlite", "repair-v1.sqlite"])("refuses replaced %s during approval and after restart", async name => {
  const { run, checkpointDir, approve, restart, contents } = setup();
  approve.mockImplementationOnce(async () => {
    const path = join(checkpointDir, name);
    renameSync(path, path + ".old");
    writeFileSync(path, "");
    return true;
  });
  expect((await run([[edit("unsafe")]])).reason).toBe("stopped");
  await expect(restart()([[edit("retry")]])).rejects.toThrow();
  expect(contents()).toBe("start");
});

it("rejects a coercible non-string delivery identifier", async () => {
  const { state, run } = setup();
  state.eventId = ["abc"] as unknown as string;
  expect((await run([[done]])).reason).toBe("checks_required");
});

it.each([
  ["comment", "clean", "review_comment"],
  ["clear", "conflict", "resolve_conflict"],
  ["comment", "conflict", "resolve_conflict"],
  ["unknown", "clean", "refresh_status"],
  ["clear", "unknown", "refresh_status"],
] as const)("hands off %s / %s before calling the coder", async (review, merge, handoff) => {
  const { state, run, approve, contents, listeners } = setup();
  Object.assign(state, { review, merge, body: "private instructions", path: "private file" });
  const result = await run([[edit("unsafe")]]);
  expect(result).toMatchObject({ reason: "handoff", handoff, rounds: 0, turns: 0, verification: "unverified" });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(approve).not.toHaveBeenCalled();
  expect(contents()).toBe("start");
  expect(listeners.size).toBe(0);
});

it("interrupts pending approval on a new comment and preserves earlier edits and debits", async () => {
  const { run, restart, state, approve, listeners, contents } = setup();
  let release!: (ok: boolean) => void;
  approve.mockResolvedValueOnce(true).mockImplementationOnce(() => new Promise<boolean>(r => { release = r; }));
  const pending = run([[edit("kept")], [edit("unsafe")]]);
  await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(2));
  state.review = "comment";
  state.eventId = "new-comment-event";
  for (const notify of listeners) notify();
  const result = await Promise.race([pending, new Promise<null>(resolve => setTimeout(() => resolve(null), 300))]);
  release(true);
  expect(result).toMatchObject({ reason: "handoff", handoff: "review_comment", retainedEdits: 1, turns: 2, rounds: 1 });
  expect(contents()).toBe("kept");
  expect(listeners.size).toBe(0);
  state.review = "clear";
  expect((await restart()([[done]])).reason).toBe("duplicate");
});

it("rechecks merge state after approval even without a notification", async () => {
  const { state, run, approve, contents } = setup();
  approve.mockImplementationOnce(async () => { state.merge = "conflict"; return true; });
  expect(await run([[edit("unsafe")]])).toMatchObject({ reason: "handoff", handoff: "resolve_conflict", retainedEdits: 0 });
  expect(contents()).toBe("start");
});

it("does not reuse a fresh delivery on the same head even with clear review state", async () => {
  const { run, state, approve, contents } = setup();
  approve.mockImplementationOnce(async () => { state.eventId = "new"; return true; });
  expect((await run([[edit("unsafe")]])).reason).toBe("stopped");
  expect(contents()).toBe("start");
});

const usage = (inputTokens = 10, outputTokens = 10): StreamEvent => ({ type: "usage", inputTokens, outputTokens });
const customer = (budgetMicroUsd: number | null, extra: Partial<RepairSpendPolicy> = {}): RepairSpendPolicy =>
  ({ route: "customer", budgetMicroUsd, turnHoldMicroUsd: 100, ...extra });

it("refuses platform-key spend before any state, claim, approval or turn", async () => {
  const { run, approve, contents, checkpointDir } = setup(2, 4, { route: "platform", budgetMicroUsd: 1_000_000, turnHoldMicroUsd: 1 });
  expect(await run([[edit("paid")], [done]])).toMatchObject({ reason: "platform_spend_off", rounds: 0, turns: 0 });
  expect(approve).not.toHaveBeenCalled();
  expect(contents()).toBe("start");
  expect(readdirSync(checkpointDir)).toEqual([]);
  expect(() => setup(2, 4, { route: "platform" })).not.toThrow();
});

it("keeps local models unlimited by money", async () => {
  const { run, state } = setup(2, 4, { route: "local", budgetMicroUsd: 1 });
  expect(await run([[edit("one"), usage(), done], [done]])).toMatchObject({ reason: "unverified", turns: 2 });
  state.head = state.checkedHead = "b";
});

it("does not meter a customer route without a budget", async () => {
  const { run } = setup(2, 4, customer(null, { turnHoldMicroUsd: null }));
  expect(await run([[edit("one"), done], [done]])).toMatchObject({ reason: "unverified", turns: 2 });
});

it("enforces a customer budget before each turn and never starts a round that cannot afford one", async () => {
  const { run, state, contents } = setup(3, 10, customer(250));
  expect(await run([[edit("one")], [edit("two")], [edit("three")]])).toMatchObject({ reason: "budget_used", turns: 2 });
  expect(contents()).toBe("two");
  state.head = state.checkedHead = "b";
  expect(await run([[edit("late")]])).toMatchObject({ reason: "budget_used", rounds: 1, turns: 2 });
  expect(contents()).toBe("two");
});

it("stops a customer budget of zero and an unknown price instead of treating them as free", async () => {
  expect((await setup(2, 4, customer(0)).run([[edit("x")]])).reason).toBe("budget_used");
  const unpriced = setup(2, 4, customer(1000, { turnHoldMicroUsd: null }));
  expect(await unpriced.run([[edit("x")]])).toMatchObject({ reason: "price_unknown", turns: 0, rounds: 0 });
  expect(unpriced.contents()).toBe("start");
});

it("counts actual cost above the hold, never refunds a cheaper turn, and survives restart without widening", async () => {
  const policy = customer(950, { settleMicroUsd: (input: number) => input * 100 });
  const { run, restart, state } = setup(5, 20, policy);
  expect(await run([[usage(9), done]])).toMatchObject({ reason: "unverified" });
  // spent: hold 100, actual 900 -> 900 total.
  state.head = state.checkedHead = "b";
  expect((await run([[usage(1), done]])).reason).toBe("budget_used");
  state.head = state.checkedHead = "c";
  expect((await restart()([[done]])).reason).toBe("budget_used"); // spent total is durable across restart
  // A larger budget on restart never widens the stored one.
  expect((await restart(state.pull, 5, 20, { ...policy, budgetMicroUsd: 1_000_000 })([[done]])).reason).toBe("budget_used");
});

it("does not apply a stored customer budget to a later local session", async () => {
  const { run, restart, state } = setup(5, 20, customer(250));
  await run([[done]]);
  state.head = state.checkedHead = "b";
  expect((await restart(state.pull, 5, 20, { route: "local" })([[done]])).reason).toBe("unverified");
});

it("cheaper turns are not refunded", async () => {
  const policy = customer(250, { settleMicroUsd: () => 1 });
  const { run, state } = setup(5, 20, policy);
  await run([[usage(1), done]]);
  state.head = state.checkedHead = "b";
  await run([[usage(1), done]]);
  state.head = state.checkedHead = "c";
  expect((await run([[done]])).reason).toBe("budget_used");
});

it("keeps the live watcher and conflict handoff independent of spend", async () => {
  const { run, state, approve } = setup(2, 4, customer(1000));
  state.merge = "conflict";
  expect(await run([[edit("no")]])).toMatchObject({ reason: "handoff", handoff: "resolve_conflict" });
  expect(approve).not.toHaveBeenCalled();
});

it.each([-1, 0.5, Infinity, NaN])("rejects a malformed budget %s", bad => {
  expect(() => setup(1, 1, customer(bad))).toThrow();
  expect(() => setup(1, 1, customer(10, { turnHoldMicroUsd: bad }))).toThrow();
});
