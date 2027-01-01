import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged, type BridgedChildLike, type SpawnImplBridged } from "../spawn";
import { RelayBridge, type RelayTransport } from "../relay-bridge";

// BRA-231 PR-2b: a phone Stop of `braavo spawn --bridge` ends the WHOLE process tree (group SIGTERM, then SIGKILL) and tells the phone.

// D5: a red (or failing) test must not leave processes or temp dirs behind: everything real is registered here and removed afterwards.
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* already gone */ } } });
/** Real processes write their pids to `pidFile`; afterwards their groups are killed and the temp dir is removed, pass or fail. */
function cleanupLater(dir: string, pidFile: string, spy?: { mockRestore(): void }) {
  cleanups.push(() => {
    spy?.mockRestore();
    if (existsSync(pidFile)) for (const pid of readFileSync(pidFile, "utf8").trim().split(" ").map(Number).filter(n => n > 1)) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* not a group leader */ }
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
}

// A killed process whose parent is gone stays a zombie until the machine's init collects it, and some inits do that only
// every second or two. kill(pid, 0) still answers for a zombie although the process has ended, so on Linux ask for its state.
const zombie = (pid: number) => { try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return stat[stat.lastIndexOf(")") + 2] === "Z"; } catch { return false; } };
const alive = (pid: number) => { try { process.kill(pid, 0); } catch { return false; } return !zombie(pid); };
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
  // Only Linux shows the state of an ended process in /proc, and Windows keeps none.
  it.runIf(process.platform === "linux")("an ended process that nobody has collected yet counts as ended, a running one as alive (real processes)", async () => {
    // The shell starts a child and then becomes `sleep`, which never collects it: the zombie stays for as long as we like.
    // The child waits on fd 3 until we close it, and we close it only after the shell is gone, so the shell cannot collect it first.
    const holder = spawn("/bin/sh", ["-c", "(read line <&3) & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore", "pipe"] });
    cleanups.push(() => holder.kill("SIGKILL"));
    const ended = await new Promise<number>(resolve => holder.stdout!.once("data", data => resolve(Number(String(data)))));
    expect(await waitUntil(() => readFileSync(`/proc/${holder.pid}/comm`, "utf8") === "sleep\n")).toBe(true);
    expect(alive(ended)).toBe(true);
    (holder.stdio[3] as Writable).end();
    expect(await waitUntil(() => zombie(ended))).toBe(true);
    expect(() => process.kill(ended, 0)).not.toThrow(); // the signal probe alone would call it alive
    expect(alive(ended)).toBe(false);
    expect(alive(holder.pid!)).toBe(true);
  });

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
    cleanupLater(dir, pidFile, stderrSpy);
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

  it("negative (r Y1): the vendor CLI leaves on the FIRST SIGTERM but its grandchild ignores it — the group is swept as soon as the leader exits, long before the grace (real processes)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-spawn-sweep-"));
    const pidFile = join(dir, "pids");
    const ready = join(dir, "kid-ready");   // the grandchild says so once its SIGTERM-ignoring handler is installed (otherwise SIGTERM may kill it before)
    const script = `
      process.on("SIGTERM", () => process.exit(0));
      const kid = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(ready)}) + ",'1');setInterval(()=>{},1000)"], { stdio: "ignore" });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + kid.pid);
      setInterval(() => {}, 1000);`;
    const tr = transport(); const childRef = makeChildRef();
    const handlers = makeSpawnBridgeHandlers(childRef, () => {}, () => {}, { killGraceMs: 30_000 }); // a grace timer cannot be what saves us
    const bridge = new RelayBridge(tr.t, handlers);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    cleanupLater(dir, pidFile, stderrSpy);
    const done = spawnVendorBridged(process.execPath, ["-e", script], { bridge, childRef, cwd: dir });
    expect(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().split(" ").length === 2)).toBe(true);
    const [childPid, kidPid] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
    expect(await waitUntil(() => existsSync(ready))).toBe(true);
    expect(alive(kidPid)).toBe(true);
    tr.emit({ type: "kill" });
    await done;                                        // braavo would call process.exit right here
    expect(alive(childPid)).toBe(false);
    expect(await waitUntil(() => !alive(kidPid), 1_500)).toBe(true); // the SIGTERM-ignoring grandchild is dead without any grace
  }, 20_000);

  /** These are about process groups, with a made-up program: on Windows they look at the rule of the other systems. */
  function as(platform: NodeJS.Platform) {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    cleanups.push(() => Object.defineProperty(process, "platform", real));
  }
  const withGroups = () => { if (process.platform === "win32") as("linux"); };

  it("negative (r O2): on Windows there are no process groups — the child is not detached and a Stop ends it with child.kill, never a negative pid", async () => {
    as("win32");
    const tr = transport(); const childRef = makeChildRef(); const killed: Array<[number, string]> = [];
    const killImpl = (pid: number, sig: NodeJS.Signals) => { killed.push([pid, sig]); };
    const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}, undefined, { killImpl, killGraceMs: 50 }));
    const fake = fakeChild(321);
    const seen: Array<Record<string, unknown>> = [];
    const p = spawnVendorBridged("C:\\claude.exe", [], { bridge, childRef, killImpl, spawnImpl: ((_c: string, _a: string[], opts: Record<string, unknown>) => { seen.push(opts); return fake.child; }) as unknown as SpawnImplBridged });
    await tick();
    expect(seen[0]).toMatchObject({ detached: false });
    tr.emit({ type: "kill" });
    await tick();
    expect(killed).toEqual([]);                         // no group signal at all
    expect(fake.killSignals).toContain("SIGTERM");      // the child itself was asked to end
    process.emit("SIGINT");
    expect(fake.killSignals).toContain("SIGINT");       // the terminal's Ctrl-C reaches it as well
    fake.exit(1); await p;
    expect(killed).toEqual([]);
  });

  it("negative (r O2): a group signal that throws (not ESRCH on a gone group, but unsupported) falls back to child.kill", async () => {
    withGroups();
    const tr = transport(); const childRef = makeChildRef();
    const killImpl = () => { throw new Error("EPERM-like"); };
    const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}, undefined, { killImpl, killGraceMs: 50 }));
    const fake = fakeChild(654);
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, killImpl, spawnImpl: (() => fake.child) as SpawnImplBridged });
    await tick();
    tr.emit({ type: "kill" });
    await tick();
    expect(fake.killSignals).toContain("SIGTERM");
    fake.exit(1); await p;
  });

  it("negative (r O1): SIGQUIT is forwarded to the group, and a braavo that exits any other way (process 'exit') sweeps the live child's group synchronously", async () => {
    withGroups();
    const tr = transport(); const childRef = makeChildRef(); const killed: Array<[number, string]> = [];
    const killImpl = (pid: number, sig: NodeJS.Signals) => { killed.push([pid, sig]); };
    const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}, undefined, { killImpl }));
    const fake = fakeChild(1234);
    const exitBefore = new Set(process.listeners("exit"));
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, killImpl, spawnImpl: (() => fake.child) as SpawnImplBridged });
    await tick();
    process.emit("SIGQUIT");
    expect(killed).toEqual([[-1234, "SIGQUIT"]]);
    const mine = process.listeners("exit").filter(l => !exitBefore.has(l));
    expect(mine).toHaveLength(1);                       // braavo is about to die with the child alive
    (mine[0] as () => void)();
    expect(killed.at(-1)).toEqual([-1234, "SIGKILL"]);
    fake.exit(0); await p;
    expect(process.listeners("exit").filter(l => !exitBefore.has(l))).toHaveLength(0); // removed once the child is gone
  });

  it("negative (r D1): the second-press counter forgets after a few seconds — a Ctrl-C an hour later is a plain SIGINT again, two quick presses still escalate", async () => {
    withGroups();
    vi.useFakeTimers();
    try {
      const tr = transport(); const childRef = makeChildRef(); const killed: Array<[number, string]> = [];
      const killImpl = (pid: number, sig: NodeJS.Signals) => { killed.push([pid, sig]); };
      const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}, undefined, { killImpl }));
      const fake = fakeChild(88);
      const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, killImpl, spawnImpl: (() => fake.child) as SpawnImplBridged });
      await vi.advanceTimersByTimeAsync(5);
      process.emit("SIGINT");
      await vi.advanceTimersByTimeAsync(3_600_000);
      process.emit("SIGINT");
      process.emit("SIGINT");
      expect(killed).toEqual([[-88, "SIGINT"], [-88, "SIGINT"], [-88, "SIGKILL"]]);
      fake.exit(0); await p;
    } finally { vi.useRealTimers(); }
  });

  it("a child with a pid is signalled as a GROUP (-pid): SIGTERM at once, SIGKILL after the grace, and the phone hears both steps", async () => {
    withGroups();
    vi.useFakeTimers();
    try {
      const tr = transport(); const childRef = makeChildRef(); const phone: string[] = []; const killed: Array<[number, string]> = [];
      const handlers = makeSpawnBridgeHandlers(childRef, () => {}, text => phone.push(text), { killGraceMs: 1_000, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
      const bridge = new RelayBridge(tr.t, handlers);
      const fake = fakeChild(4242);
      const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: (() => fake.child) as SpawnImplBridged, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
      await vi.advanceTimersByTimeAsync(5);
      tr.emit({ type: "kill" });
      await vi.advanceTimersByTimeAsync(5);
      expect(killed).toEqual([[-4242, "SIGTERM"]]);
      expect(phone).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(killed).toEqual([[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
      expect(phone).toHaveLength(2);
      fake.exit(null); await p;
      expect(killed.at(-1)).toEqual([-4242, "SIGKILL"]); // the exit sweeps the group once more
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("with receipts (%s) the phone is also told what a Stop cannot undo", nameHalfDone => {
    const phone: string[] = []; const childRef = makeChildRef();
    childRef.current = fakeChild(4243).child;
    void makeSpawnBridgeHandlers(childRef, () => {}, text => phone.push(text), { killGraceMs: 1, killImpl: () => {}, nameHalfDone }).onKill();
    expect(phone).toHaveLength(1);
    expect(phone[0]!.includes("half done")).toBe(nameHalfDone);
  });

  it("a child that leaves on SIGTERM alone is not announced as forced, and leftovers of its group are swept AT ONCE (no grace to wait for)", async () => {
    withGroups();
    vi.useFakeTimers();
    try {
      const tr = transport(); const childRef = makeChildRef(); const phone: string[] = []; const killed: Array<[number, string]> = [];
      const handlers = makeSpawnBridgeHandlers(childRef, () => {}, text => phone.push(text), { killGraceMs: 1_000, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
      const bridge = new RelayBridge(tr.t, handlers);
      const fake = fakeChild(777);
      const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: (() => fake.child) as SpawnImplBridged, killImpl: (pid, sig) => { killed.push([pid, sig]); } });
      await vi.advanceTimersByTimeAsync(5);
      tr.emit({ type: "kill" });
      await vi.advanceTimersByTimeAsync(5);
      fake.exit(null); await p;                        // the leader left by itself
      expect(killed).toEqual([[-777, "SIGTERM"], [-777, "SIGKILL"]]); // a grandchild may have stayed: the group is swept right now
      await vi.advanceTimersByTimeAsync(1_000);
      expect(killed).toHaveLength(2);                  // and the grace timer does not signal a group that is already gone (pid reuse)
      expect(phone).toHaveLength(1);                   // but the phone is not told "forced": the session had already ended
    } finally { vi.useRealTimers(); }
  });

  it("the spawn is its own process group (detached), so a group kill cannot hit braavo itself", async () => {
    withGroups();
    const tr = transport(); const childRef = makeChildRef();
    const bridge = new RelayBridge(tr.t, makeSpawnBridgeHandlers(childRef, () => {}));
    const fake = fakeChild(5);
    const seen: Array<Record<string, unknown>> = [];
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: ((_c: string, _a: string[], opts: Record<string, unknown>) => { seen.push(opts); return fake.child; }) as unknown as SpawnImplBridged, killImpl: () => {} });
    await tick();
    expect(seen[0]).toMatchObject({ stdio: "pipe", detached: true });
    fake.exit(0); await p;
  });

  it("the terminal's Ctrl-C / hangup still reaches the child's whole group (it left braavo's group), and the handlers are removed at exit", async () => {
    withGroups();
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
