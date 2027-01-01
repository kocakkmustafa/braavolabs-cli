import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, renameSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repairSession, type PullSnapshot } from "../repair";
import type { CompanyBudget, RepairSpendPolicy } from "../repair-spend";
import type { StreamEvent } from "../../core/providers";
import { WINDOWS } from "../../test-support/platform";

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
  const spendDir = temp();
  const listeners = new Set<() => void>();
  const restart = (pull = state.pull, rounds = maxRounds, turns = maxTurns, over = spend, extra: Partial<Parameters<typeof repairSession>[0]> = {}) => repairSession({ root, checkpointDir, spendDir, companyBudget: null, pull, read: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    approve, signal: stop.signal, maxRounds: rounds, maxTurns: turns, spend: over, sandbox: { platform: "darwin" }, ...extra });
  return { run: restart(), listeners, restart, temp, spendDir, checkpointDir, state, approve, stop, contents: () => readFileSync(file, "utf8") };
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
  const path = join(checkpointDir, name);
  const swap = () => { renameSync(path, path + ".old"); writeFileSync(path, ""); };
  approve.mockImplementationOnce(async () => {
    // Windows itself lets nobody move a database that is in use, so there it can only be swapped between two sessions.
    if (WINDOWS) expect(swap).toThrow(/EBUSY|EPERM|EACCES/); else swap();
    return !WINDOWS;
  });
  expect((await run([[edit("unsafe")]])).reason).toBe("stopped");
  if (WINDOWS) swap();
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

const nextHead = (state: PullSnapshot, head: string) => { state.head = state.checkedHead = head; };
const company = (limitMicroUsd: number | null, spentMicroUsd = 0, month = "2026-12"): CompanyBudget => ({ companyId: "c1", month, limitMicroUsd, spentMicroUsd });

it("refuses a customer route without a spend folder or a word on the company budget, before any state is written", () => {
  const { restart, checkpointDir } = setup();
  expect(() => restart("synthetic/one#1", 2, 4, customer(100), { spendDir: undefined })).toThrow("Invalid repair scope");
  expect(() => restart("synthetic/one#1", 2, 4, customer(100), { companyBudget: undefined })).toThrow("Invalid repair scope");
  expect(readdirSync(checkpointDir)).toEqual([]);
});

it("writes no spend record for local models", async () => {
  const { run, spendDir } = setup();
  await run([[done]]);
  expect(readdirSync(spendDir)).toEqual([]);
});

it("continues one pull request's spend across checkpoint folders and keeps others apart", async () => {
  const { run, restart, temp, state } = setup(5, 20, customer(250));
  expect((await run([[edit("one")], [done]])).reason).toBe("unverified"); // 200 of 250
  nextHead(state, "b");
  expect(await restart(state.pull, 5, 20, customer(250), { checkpointDir: temp() })([[done]])).toMatchObject({ reason: "budget_used", turns: 0 });
  state.pull = "synthetic/one#2";
  expect((await restart()([[done]])).reason).toBe("unverified");
});

it("counts spend made before a budget was set", async () => {
  const { run, restart, state } = setup(5, 20, customer(null));
  expect((await run([[edit("one")], [done]])).reason).toBe("unverified"); // 200 counted, no limit
  nextHead(state, "b");
  expect((await restart(state.pull, 5, 20, customer(250))([[done]])).reason).toBe("budget_used");
});

it("an unpriced turn before a budget was set stops the repair once there is one", async () => {
  const { run, restart, state } = setup(5, 20, customer(null, { turnHoldMicroUsd: null }));
  await run([[done]]);
  nextHead(state, "b");
  expect((await restart(state.pull, 5, 20, customer(1_000_000))([[done]])).reason).toBe("price_unknown");
});

it("a turn whose reported usage has no price is unknown spend, not zero", async () => {
  const policy = customer(1_000_000, { settleMicroUsd: () => null });
  const { run, state } = setup(5, 20, policy);
  await run([[usage(1), done]]);
  nextHead(state, "b");
  expect((await run([[done]])).reason).toBe("price_unknown");
});

it("enforces the platform budget read before every turn", async () => {
  const { restart, state, contents } = setup(5, 20);
  const reads: CompanyBudget[] = [company(1000), company(0)];
  const companyBudget = vi.fn(async () => reads.shift() ?? company(0));
  const run = restart(state.pull, 5, 20, customer(null), { companyBudget });
  expect(await run([[edit("one")], [edit("two")]])).toMatchObject({ reason: "budget_used", rounds: 1, turns: 1 });
  expect(contents()).toBe("one");
  expect(companyBudget).toHaveBeenCalledTimes(2);
  nextHead(state, "b");
  expect(await run([[edit("late")]])).toMatchObject({ reason: "budget_used", rounds: 1 });
});

it("adds this computer's repair spend of the month, over all pull requests, to the platform total", async () => {
  const { restart, state } = setup(5, 20);
  let budget = company(null, 0);
  const start = () => restart(state.pull, 5, 20, customer(null), { companyBudget: async () => budget });
  await start()([[done]]); // 100 counted while the company had no budget
  budget = company(350, 200);
  state.pull = "synthetic/two#1";
  expect((await start()([[done]])).reason).toBe("budget_used"); // 200 + 100 + 100 > 350
  budget = company(350, 200, "2027-01");
  expect((await start()([[done]])).reason).toBe("unverified"); // a new month starts at the platform total
});

it("an admin's raise on the platform counts for the next round without a local approval", async () => {
  const { restart, state } = setup(5, 20);
  let budget = company(50);
  const approveRaise = vi.fn(async () => true);
  const run = restart(state.pull, 5, 20, customer(null), { companyBudget: async () => budget, approveRaise });
  expect(await run([[done]])).toMatchObject({ reason: "budget_used", rounds: 0 });
  budget = company(500);
  expect((await run([[done]])).reason).toBe("unverified");
  expect(approveRaise).not.toHaveBeenCalled();
});

it("stops when the platform budget cannot be read, and never reads it for local models", async () => {
  const { restart, state, contents } = setup(5, 20);
  const companyBudget = vi.fn(async (): Promise<CompanyBudget> => { throw new Error("offline"); });
  expect(await restart(state.pull, 5, 20, customer(null), { companyBudget })([[edit("x")]])).toMatchObject({ reason: "budget_unreadable", rounds: 0, turns: 0 });
  expect(contents()).toBe("start");
  expect((await restart(state.pull, 5, 20, { route: "local" }, { companyBudget })([[done]])).reason).toBe("unverified");
  expect(companyBudget).toHaveBeenCalledTimes(1);
});

it("stop interrupts a hanging budget read", async () => {
  const { restart, state, stop } = setup();
  const pending = restart(state.pull, 2, 4, customer(null), { companyBudget: () => new Promise(() => {}) })([[done]]);
  setTimeout(() => stop.abort(), 10);
  expect(await pending).toMatchObject({ reason: "stopped", rounds: 0 });
});

it("raises the pull request budget only after an explicit yes, to exactly the asked amount", async () => {
  const { run, restart, state } = setup(9, 20, customer(100));
  await run([[done]]);
  nextHead(state, "b");
  for (const answer of [async () => false, async () => { throw new Error("private"); }, async () => "yes" as unknown as boolean]) {
    expect((await restart(state.pull, 9, 20, customer(300), { approveRaise: answer })([[done]])).reason).toBe("budget_used");
  }
  const approveRaise = vi.fn(async () => true);
  expect((await restart(state.pull, 9, 20, customer(300), { approveRaise })([[done]])).reason).toBe("unverified");
  expect(approveRaise).toHaveBeenCalledTimes(1);
  expect(approveRaise).toHaveBeenCalledWith({ pull: state.pull, fromMicroUsd: 100, toMicroUsd: 300, spentMicroUsd: 100 }, expect.any(AbortSignal));
  nextHead(state, "c");
  expect((await restart(state.pull, 9, 20, customer(300))([[done]])).reason).toBe("unverified"); // stored: 300 of 300 used
  nextHead(state, "d");
  expect((await restart(state.pull, 9, 20, customer(300))([[done]])).reason).toBe("budget_used");
});

it("does not ask for a raise that could not help", async () => {
  const { run, restart, state } = setup(9, 20, customer(100));
  await run([[done]]);
  nextHead(state, "b");
  const approveRaise = vi.fn(async () => true);
  expect((await restart(state.pull, 9, 20, customer(150), { approveRaise })([[done]])).reason).toBe("budget_used");
  expect((await restart(state.pull, 9, 20, customer(900), { approveRaise, companyBudget: async () => company(100, 100) })([[done]])).reason).toBe("budget_used");
  expect(approveRaise).not.toHaveBeenCalled();
});

it("uses the policy's model call, holds the quote of the real request and hides provider errors", async () => {
  const seen: number[] = [];
  const policy = customer(null, {
    quoteMicroUsd: request => { seen.push(request.messages.length); return 10; },
    async *stream() { yield usage(); throw new Error("private body"); },
  });
  const { run, state, restart } = setup(5, 20, policy);
  const result = await run();
  expect(result).toMatchObject({ reason: "provider_error", turns: 1 });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(seen).toEqual([1]);
  nextHead(state, "b");
  expect((await restart(state.pull, 5, 20, customer(10))([[done]])).reason).toBe("budget_used"); // the failed call stays charged
});

it("a budget stop or a failed read before the first turn does not use up the head", async () => {
  const { restart, state } = setup(5, 20);
  const answers = [async () => { throw new Error("offline"); }, async () => company(1), async () => company(1000)];
  const run = restart(state.pull, 5, 20, customer(null), { companyBudget: () => answers.shift()!() });
  expect(await run([[done]])).toMatchObject({ reason: "budget_unreadable", rounds: 0, turns: 0 });
  expect(await run([[done]])).toMatchObject({ reason: "budget_used", rounds: 0, turns: 0 });
  expect(await run([[done]])).toMatchObject({ reason: "unverified", rounds: 1, turns: 1 });
});

it("a duplicate head neither reads the budget nor asks for a raise", async () => {
  const { run, restart, state } = setup(5, 20, customer(100));
  await run([[done]]);
  const approveRaise = vi.fn(async () => true), companyBudget = vi.fn(async () => company(null));
  expect((await restart(state.pull, 5, 20, customer(300), { approveRaise, companyBudget })([[done]])).reason).toBe("duplicate");
  expect(approveRaise).not.toHaveBeenCalled();
  expect(companyBudget).not.toHaveBeenCalled();
});

it.each([{ limitMicroUsd: NaN }, { limitMicroUsd: undefined }, { spentMicroUsd: NaN }, { month: "" }])("refuses a malformed company budget %o", async bad => {
  const { restart, state } = setup();
  const companyBudget = async () => ({ ...company(1000), ...bad }) as CompanyBudget;
  expect((await restart(state.pull, 2, 4, customer(null), { companyBudget })([[done]])).reason).toBe("budget_unreadable");
});

it("cost above the hold reaches the company month", async () => {
  const { restart, state } = setup(5, 20);
  const start = () => restart(state.pull, 5, 20, customer(null, { settleMicroUsd: () => 900 }), { companyBudget: async () => company(950) });
  await start()([[usage(), done]]);
  state.pull = "synthetic/two#1";
  expect((await start()([[done]])).reason).toBe("budget_used");
});

it("reads the company budget again after a raise was approved", async () => {
  const { run, restart, state } = setup(5, 20, customer(100));
  await run([[done]]);
  nextHead(state, "b");
  let budget = company(1000);
  const approveRaise = async () => { budget = company(0); return true; };
  expect((await restart(state.pull, 5, 20, customer(900), { approveRaise, companyBudget: async () => budget })([[done]])).reason).toBe("budget_used");
});

it.each(["budget", "raise"])("a PR that changes during the %s question stops before the turn", async mode => {
  const { run, restart, state } = setup(5, 20, customer(100));
  await run([[done]]);
  nextHead(state, "b");
  const close = () => { state.open = false; };
  if (mode === "budget") state.pull = "synthetic/two#1"; // nothing spent there: only the changed PR can stop it
  const result = await restart(state.pull, 5, 20, customer(900), {
    companyBudget: async () => { if (mode === "budget") close(); return company(null); },
    ...(mode === "raise" ? { approveRaise: async () => { close(); return true; } } : {}),
  })([[done]]);
  expect(result).toMatchObject({ reason: "stopped", turns: mode === "budget" ? 0 : 1 });
});

it("stop interrupts an unanswered raise question", async () => {
  const { run, restart, state, stop } = setup(5, 20, customer(100));
  await run([[done]]);
  nextHead(state, "b");
  const pending = restart(state.pull, 5, 20, customer(900), { approveRaise: () => { setTimeout(() => stop.abort(), 10); return new Promise(() => {}); } })([[done]]);
  expect((await pending).reason).toBe("stopped");
});

it("gives the model call the stop signal and masks file text sent to it", async () => {
  const { restart, state, stop } = setup(5, 20);
  let aborted = false, sent = "";
  const read: StreamEvent = { type: "tool_call", call: { id: "1", name: "read_file", argumentsJson: JSON.stringify({ path: "note" }) } };
  let turn = 0;
  const policy = customer(null, {
    mask: text => text.replaceAll("start", "[masked]"),
    async *stream(request, signal) {
      if (turn++ === 0) { yield read; return; }
      sent = JSON.stringify(request.messages);
      signal.addEventListener("abort", () => { aborted = true; });
      stop.abort();
      yield done;
    },
  });
  expect((await restart(state.pull, 5, 20, policy)()).reason).toBe("stopped");
  expect(aborted).toBe(true);
  expect(sent).toContain("[masked]");
  expect(sent).not.toContain("start");
});

it("a provider that throws at once and a lost counter end with a fixed reason", async () => {
  const thrown = setup(5, 20, customer(null, { stream: () => { throw new Error("private"); } }));
  expect(await thrown.run()).toMatchObject({ reason: "provider_error", turns: 1 });
  const lost = setup(5, 20);
  const policy = customer(null, { settleMicroUsd: () => 900, async *stream() { rmSync(join(lost.spendDir, "repair-spend-v1.sqlite")); yield usage(); yield done; } });
  expect(await lost.restart(lost.state.pull, 5, 20, policy)()).toMatchObject({ reason: "spend_unrecorded", turns: 1 });
  expect(() => lost.restart(lost.state.pull, 5, 20, policy)).toThrow("Repair spend changed");
});

it("a pricing function that throws means an unknown price, and its message stays inside", async () => {
  const boom = () => { throw new Error("private"); };
  expect((await setup(5, 20, customer(1000, { quoteMicroUsd: boom })).run([[done]])).reason).toBe("price_unknown");
  const { run, state } = setup(5, 20, customer(1000, { settleMicroUsd: boom }));
  expect((await run([[usage(), done]])).reason).toBe("unverified");
  nextHead(state, "b");
  expect((await run([[done]])).reason).toBe("price_unknown");
});

it("a lost counter does not hide a conflict handoff", async () => {
  const t = setup(5, 20);
  const policy = customer(null, { settleMicroUsd: () => 900, async *stream() {
    yield usage(); t.state.merge = "conflict"; rmSync(join(t.spendDir, "repair-spend-v1.sqlite")); yield done; } });
  expect(await t.restart(t.state.pull, 5, 20, policy)()).toMatchObject({ reason: "handoff", handoff: "resolve_conflict", retainedEdits: 0 });
});
