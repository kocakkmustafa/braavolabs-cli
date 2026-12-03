import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged, type BridgedChildLike, type SpawnImplBridged } from "../spawn";
import { RelayBridge, type RelayTransport } from "../relay-bridge";

// BRA-231 PR-2b: a phone Stop of `braavo spawn --bridge` ends the WHOLE process tree (group SIGTERM, then SIGKILL) and tells the phone.

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function waitUntil(cond: () => boolean, ms = 6_000) { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return cond(); }
const tick = () => new Promise(r => setTimeout(r, 0));

function transport() {
  let onCmd: ((raw: unknown) => void) | null = null;
  const t: RelayTransport = {
    async register() { return { sessionId: "sess_stop" }; },
    async postEvent() {},
    subscribeCommands(_id, cb) { onCmd = cb; return () => {}; },
  };
  return { t, emit: (raw: unknown) => onCmd?.(raw) };
}

function fakeChild(pid?: number) {
  const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  const child: BridgedChildLike & { pid?: number } = {
    pid,
    stdout: { on() {} }, stderr: { on() {} }, stdin: { write() {} },
    on: ((ev: string, cb: any) => { if (ev === "exit") exitCbs.push(cb); }) as never,
    kill: s => { killSignals.push(s); },
  };
  return { child, killSignals, exit: (code: number | null = null) => exitCbs.forEach(cb => cb(code, null)) };
}

describe("spawn --bridge: a phone Stop ends the whole tree", () => {
  it("negative: a child that ignores SIGTERM with a grandchild that also ignores it — both are dead after the escalation (real processes)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-spawn-stop-"));
    const pidFile = join(dir, "pids");
    const script = `
      process.on("SIGTERM", () => {});
      const kid = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + kid.pid);
      setInterval(() => {}, 1000);`;
    const tr = transport();
    const childRef = makeChildRef();
    const phone: string[] = [];
    const handlers = makeSpawnBridgeHandlers(childRef, () => {}, text => phone.push(text), { killGraceMs: 300 });
    const bridge = new RelayBridge(tr.t, handlers);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const done = spawnVendorBridged(process.execPath, ["-e", script], { bridge, childRef, cwd: dir });
    expect(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().split(" ").length === 2)).toBe(true);
    const [childPid, kidPid] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
    expect(alive(childPid) && alive(kidPid)).toBe(true);
    await tick();
    tr.emit({ type: "kill" });
    const code = await done;
    expect(await waitUntil(() => !alive(childPid) && !alive(kidPid))).toBe(true); // the grandchild is dead too
    expect(code).not.toBe(0);
    expect(phone.length).toBeGreaterThanOrEqual(1);
    stderrSpy.mockRestore();
  }, 20_000);

  it("a child with a pid is signalled as a GROUP (-pid): SIGTERM at once, SIGKILL after the grace, and the phone hears both steps", async () => {
    vi.useFakeTimers();
    try {
      const tr = transport(); const childRef = makeChildRef(); const phone: string[] = []; const killed: Array<[number, string]> = [];
      const handlers = makeSpawnBridgeHandlers(childRef, () => {}, text => phone.push(text), { killGraceMs: 1_000, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
      const bridge = new RelayBridge(tr.t, handlers);
      const fake = fakeChild(4242);
      const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: (() => fake.child) as SpawnImplBridged });
      await vi.advanceTimersByTimeAsync(5);
      tr.emit({ type: "kill" });
      await vi.advanceTimersByTimeAsync(5);
      expect(killed).toEqual([[-4242, "SIGTERM"]]);
      expect(phone).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(killed).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
      expect(phone).toHaveLength(2);
      fake.exit(null); await p;
    } finally { vi.useRealTimers(); }
  });

  it("a child that leaves on SIGTERM alone is not force-killed or announced as forced, but leftovers of its group are still swept after the grace", async () => {
    vi.useFakeTimers();
    try {
      const tr = transport(); const childRef = makeChildRef(); const phone: string[] = []; const killed: Array<[number, string]> = [];
      const handlers = makeSpawnBridgeHandlers(childRef, () => {}, text => phone.push(text), { killGraceMs: 1_000, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
      const bridge = new RelayBridge(tr.t, handlers);
      const fake = fakeChild(777);
      const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: (() => fake.child) as SpawnImplBridged });
      await vi.advanceTimersByTimeAsync(5);
      tr.emit({ type: "kill" });
      await vi.advanceTimersByTimeAsync(5);
      fake.exit(null); await p;                        // the leader left by itself
      await vi.advanceTimersByTimeAsync(1_000);
      expect(killed).toEqual([[-777, "SIGTERM"], [-777, "SIGKILL"]]); // a grandchild may have stayed: the group is swept
      expect(phone).toHaveLength(1);                   // but the phone is not told "forced": the session had already ended
    } finally { vi.useRealTimers(); }
  });

  it("the spawn is its own process group (detached), so a group kill cannot hit braavo itself", async () => {
    const tr = transport(); const childRef = makeChildRef();
    const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}));
    const fake = fakeChild(5);
    const seen: Array<Record<string, unknown>> = [];
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: ((_c: string, _a: string[], opts: Record<string, unknown>) => { seen.push(opts); return fake.child; }) as unknown as SpawnImplBridged });
    await tick();
    expect(seen[0]).toMatchObject({ stdio: "pipe", detached: true });
    fake.exit(0); await p;
  });

  it("the terminal's Ctrl-C / hangup still reaches the child's whole group (it left braavo's group), and the handlers are removed at exit", async () => {
    const tr = transport(); const childRef = makeChildRef(); const killed: Array<[number, string]> = [];
    const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}, undefined, { killImpl: (pid, sig) => { killed.push([pid, sig]); } }));
    const fake = fakeChild(99);
    const before = process.listenerCount("SIGHUP");
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: (() => fake.child) as SpawnImplBridged, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
    await tick();
    expect(process.listenerCount("SIGHUP")).toBe(before + 1);
    process.emit("SIGHUP");
    expect(killed).toEqual([[-99, "SIGHUP"]]);
    fake.exit(0); await p;
    expect(process.listenerCount("SIGHUP")).toBe(before);
  });
});
