/**
 * MOB-07 relay commands v2, computer side (BRAAVO_RELAY_RECEIPTS=1; OFF by default), and the prune order of `spawn --bridge`.
 * Fake relay transport and fake piped child only: no network, no real program.
 */
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged, type BridgedChildLike } from "../spawn";
import { RelayBridge, type RelayTransport } from "../relay-bridge";
import { parseControlCommand, type SessionEventInput } from "../relay-protocol";
import { RunTurns } from "../spawn-turns";

const tick = () => new Promise((r) => setTimeout(r, 5));
const cleanups: Array<() => void> = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "m7r-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };
let spies: Array<{ mockRestore(): void }> = [];
beforeEach(() => { spies = [vi.spyOn(process.stdout, "write").mockImplementation(() => true), vi.spyOn(process.stderr, "write").mockImplementation(() => true)]; });
afterEach(() => { for (const s of spies) s.mockRestore(); while (cleanups.length) cleanups.pop()!(); });

function fakeChild() {
  const exits: Array<(c: number | null, s: NodeJS.Signals | null) => void> = [];
  const writes: string[] = [];
  const signals: unknown[] = [];
  const child: BridgedChildLike = {
    stdout: { on: () => {} }, stderr: { on: () => {} },
    stdin: { write: (d, done) => { writes.push(d); done?.(); } },
    on: (ev: "error" | "exit", cb: any) => { if (ev === "exit") exits.push(cb); },
    kill: (s) => { signals.push(s); },
  };
  return { child, writes, signals, exit: (c: number) => { for (const cb of exits) cb(c, null); } };
}

function run(receipts: boolean) {
  const posts: SessionEventInput[] = [];
  let onCmd: (raw: unknown) => void = () => {};
  const transport: RelayTransport = {
    async register() { return { sessionId: "sess_1" }; },
    async postEvent(_s, e) { posts.push(e); },
    subscribeCommands(_s, cb) { onCmd = cb; return () => {}; },
  };
  const childRef = makeChildRef();
  const turns = new RunTurns({ program: "claude", dir: null });
  const handlers = makeSpawnBridgeHandlers(childRef, () => {}, undefined, { killGraceMs: 5_000 }, undefined, turns);
  const bridge = new RelayBridge(transport, handlers, { receipts });
  const fake = fakeChild();
  const done = spawnVendorBridged("/bin/claude", [], { bridge, childRef, turns, receipts, spawnImpl: () => fake.child, killImpl: () => {} });
  const of = (type: string) => posts.filter((p) => p.type === type) as any[];
  return { turns, fake, done, posts, of, send: async (raw: unknown) => { onCmd(raw); await tick(); } };
}

describe("relay v2 command parsing", () => {
  it("OFF drops the new fields; ON keeps valid ones, ignores a steer with a malformed id, never refuses a Stop", () => {
    const steer = { type: "steer", message: "go", commandId: "cmd_00000001", turnId: "turn_aaaaaaaaaaaa" };
    expect(parseControlCommand(steer, false)).toEqual({ type: "steer", message: "go" });
    expect(parseControlCommand({ type: "kill", commandId: "cmd_00000001" }, false)).toEqual({ type: "kill" });
    expect(parseControlCommand(steer, true)).toEqual(steer);
    expect(parseControlCommand({ ...steer, commandId: "short" }, true)).toBeNull();
    expect(parseControlCommand({ ...steer, turnId: "-bad" }, true)).toBeNull();
    expect(parseControlCommand({ type: "kill", commandId: "no spaces!" }, true)).toEqual({ type: "kill" });
    expect(parseControlCommand({ type: "kill", commandId: "cmd_00000001", turnId: "turn_old" }, true)).toEqual({ type: "kill", commandId: "cmd_00000001" });
  });
});

describe("spawn --bridge with receipts ON", () => {
  it("posts the turn after registration and on change, and one receipt per command", async () => {
    const r = run(true);
    await tick();
    const first = r.turns.currentTurnId!;
    expect(r.of("turn")).toEqual([{ type: "turn", turnId: first }]);
    await r.send({ type: "steer", message: "go left", commandId: "cmd_00000001", turnId: first });
    const second = r.turns.currentTurnId!;
    expect(second).not.toBe(first);
    expect(r.of("turn").at(-1)).toEqual({ type: "turn", turnId: second });
    expect(r.of("command-receipt")).toEqual([{ type: "command-receipt", commandId: "cmd_00000001", outcome: "written", turnId: second }]);
    expect(r.fake.writes).toEqual(["go left\n"]);
    r.fake.exit(0); await r.done;
    expect(r.of("turn").at(-1)).toEqual({ type: "turn", turnId: null });
    expect(r.posts.at(-1)).toEqual({ type: "status", state: "ended" });
  });

  it("a steer for an older turn is refused and not written; without turnId it binds to the current turn", async () => {
    const r = run(true);
    await tick();
    const first = r.turns.currentTurnId!;
    await r.send({ type: "steer", message: "one" });
    expect(r.of("command-receipt")).toEqual([]); // no commandId, no receipt
    await r.send({ type: "steer", message: "late", commandId: "cmd_00000002", turnId: first });
    expect(r.of("command-receipt").at(-1)).toEqual({ type: "command-receipt", commandId: "cmd_00000002", outcome: "refused_stale_turn", turnId: r.turns.currentTurnId });
    expect(r.fake.writes).toEqual(["one\n"]);
    await r.send({ type: "steer", message: "with\u0007bell", commandId: "cmd_00000003" });
    expect(r.of("command-receipt").at(-1)).toMatchObject({ commandId: "cmd_00000003", outcome: "refused_invalid" });
    r.fake.exit(0); await r.done;
  });

  it("the same commandId is never executed twice and repeats its receipt", async () => {
    const r = run(true);
    await tick();
    await r.send({ type: "steer", message: "once", commandId: "cmd_00000004" });
    await r.send({ type: "steer", message: "once", commandId: "cmd_00000004" });
    expect(r.fake.writes).toEqual(["once\n"]);
    expect(r.of("command-receipt")).toHaveLength(2);
    expect(r.of("command-receipt")[1]).toEqual(r.of("command-receipt")[0]);
    r.fake.exit(0); await r.done;
  });

  it("a Stop answers signalled, also when it names an old turn; a repeat does not signal again", async () => {
    const r = run(true);
    await tick();
    await r.send({ type: "kill", commandId: "cmd_00000005", turnId: "turn_old" });
    await r.send({ type: "kill", commandId: "cmd_00000005" });
    expect(r.of("command-receipt").map((c) => c.outcome)).toEqual(["signalled", "signalled"]);
    expect(r.turns.operations.filter((o) => o.kind === "stop")).toHaveLength(1);
    r.fake.exit(0); await r.done;
  });
});

describe("spawn --bridge with receipts OFF", () => {
  it("posts neither turn nor receipt events and ignores turnId as before", async () => {
    const r = run(false);
    await tick();
    await r.send({ type: "steer", message: "go", commandId: "cmd_00000006", turnId: "turn_old" });
    await r.send({ type: "steer", message: "go", commandId: "cmd_00000006" });
    expect(r.fake.writes).toEqual(["go\n", "go\n"]);
    expect(r.posts.filter((p) => p.type !== "status" && p.type !== "audit")).toEqual([]);
    r.fake.exit(0); await r.done;
  });
});

describe("old run records are pruned before the child can report", () => {
  it("pruning is done when the child is started", async () => {
    const dir = tmp();
    const old = join(dir, "run_0000000000000001.json");
    writeFileSync(old, JSON.stringify({ v: 1, runId: "run_0000000000000001", program: "claude", startedAt: "2000-01-01T00:00:00.000Z", state: "ended", currentTurnId: null, turns: [], idPolicy: "x" }));
    utimesSync(old, new Date(0), new Date(0));
    const transport: RelayTransport = { async register() { return { sessionId: "s" }; }, async postEvent() {}, subscribeCommands() { return () => {}; } };
    const childRef = makeChildRef();
    const turns = new RunTurns({ program: "claude", dir });
    const bridge = new RelayBridge(transport, makeSpawnBridgeHandlers(childRef, () => {}, undefined, {}, undefined, turns));
    const fake = fakeChild();
    let oldPresentAtStart = true;
    const done = spawnVendorBridged("/bin/claude", [], { bridge, childRef, turns, runsDir: dir, killImpl: () => {}, spawnImpl: () => { oldPresentAtStart = existsSync(old); return fake.child; } });
    fake.exit(0); await done;
    expect(oldPresentAtStart).toBe(false);
  });
});
