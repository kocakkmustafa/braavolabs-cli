import { fork } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlAddress, listRuns, pruneRuns, reconcileRuns, RunTurns, runSpawnRunsCommand, serveRunControl, type RunSnapshot } from "../spawn-turns";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* gone */ } } });
const DAY = 86_400_000;
const rid = (n: number) => `run_${n.toString(16).padStart(16, "0")}`;
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "m7p-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };

function put(dir: string, n: number, over: Partial<RunSnapshot> = {}, ageDays = 0) {
  const runId = rid(n);
  const snap: RunSnapshot = { v: 1, runId, program: "claude", startedAt: new Date(Date.now() - ageDays * DAY).toISOString(), state: "ended", currentTurnId: null, turns: [], idPolicy: "x", ...over };
  writeFileSync(join(dir, `${runId}.json`), JSON.stringify(snap));
  writeFileSync(join(dir, `${runId}.jsonl`), "");
  const when = new Date(Date.now() - ageDays * DAY);
  utimesSync(join(dir, `${runId}.json`), when, when);
  return runId;
}

describe("pruneRuns", () => {
  it("removes old ENDED runs only; a running run is never removed, however old", () => {
    const dir = tmp();
    put(dir, 1, {}, 30); put(dir, 2, {}, 1); put(dir, 3, { state: "running", control: join(dir, "x.sock") }, 90);
    expect(pruneRuns(dir)).toBe(1);
    expect(existsSync(join(dir, `${rid(1)}.json`))).toBe(false);
    expect(existsSync(join(dir, `${rid(1)}.jsonl`))).toBe(false);
    expect(existsSync(join(dir, `${rid(2)}.json`))).toBe(true);
    expect(existsSync(join(dir, `${rid(3)}.json`))).toBe(true);
  });
  it("the count limit is applied over ALL ended records, newest kept", () => {
    const dir = tmp();
    for (let i = 1; i <= 7; i++) put(dir, i, {}, i / 10);
    expect(pruneRuns(dir, { keepMax: 3 })).toBe(4);
    expect(listRuns(dir).map((r) => r.runId).sort()).toEqual([rid(1), rid(2), rid(3)]);
  });
  it("keeps the named run, odd files and links; leaves unreadable snapshots alone", () => {
    const dir = tmp();
    put(dir, 1, {}, 30); put(dir, 2, {}, 30);
    writeFileSync(join(dir, `${rid(3)}.json`), "{not json"); // unreadable: not touched
    writeFileSync(join(dir, "notes.txt"), "keep");
    const outside = tmp(); writeFileSync(join(outside, "secret"), "s");
    // a link where a record file should be: never followed, never removed through
    const linked = rid(4);
    symlinkSync(join(outside, "secret"), join(dir, `${linked}.json`));
    expect(pruneRuns(dir, { keepRunId: rid(1), olderThanDays: 1 })).toBe(1);
    expect(existsSync(join(dir, `${rid(1)}.json`))).toBe(true);
    expect(existsSync(join(dir, `${rid(2)}.json`))).toBe(false);
    expect(existsSync(join(dir, `${rid(3)}.json`))).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
    expect(lstatSync(join(dir, `${linked}.json`)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("s");
  });
  it("a missing directory is fine; the command prints a translated count and checks its argument", async () => {
    expect(pruneRuns(join(tmpdir(), "nope-m7p"))).toBe(0);
    const dir = tmp(); put(dir, 1, {}, 40);
    const out: string[] = []; const err: string[] = [];
    expect(await runSpawnRunsCommand(["prune"], { dir, out: (l) => out.push(l), err: (l) => err.push(l) })).toBe(0);
    expect(out).toEqual(["pruned 1 old run records"]);
    expect(await runSpawnRunsCommand(["prune", "--days", "x"], { dir, out: () => {}, err: (l) => err.push(l) })).toBe(2);
  });
});

describe("reconcileRuns: a SIGKILLed braavo", () => {
  it("a real process that owned the socket and was killed with SIGKILL is shown ended and lost; a live run is untouched", async () => {
    const dir = tmp();
    // live run in this process
    const live = new RunTurns({ program: "claude", dir });
    live.launch();
    const ctl = await serveRunControl(live, dir);
    cleanups.push(() => ctl.close());
    // a second process that owns a run socket, then dies without a word
    const addr = controlAddress(dir, rid(9));
    const script = join(dir, "owner.js");
    writeFileSync(script, 'const net=require("node:net");net.createServer((s)=>s.end("{}\\n")).listen(process.argv[2],()=>process.send("up"));setInterval(()=>{},1000);');
    const child = fork(script, [addr], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    cleanups.push(() => child.kill("SIGKILL"));
    await new Promise<void>((r) => child.once("message", () => r()));
    const turnId = "turn_aaaaaaaaaaaa";
    put(dir, 9, { state: "running", control: addr, pid: child.pid, currentTurnId: turnId, turns: [{ turnId, seq: 1, openedBy: "launch", idSource: "braavo-wrapper", state: "open" }] });
    expect(await reconcileRuns(dir)).toEqual([]); // still alive
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect(await reconcileRuns(dir)).toEqual([rid(9)]);
    const run = listRuns(dir).find((r) => r.runId === rid(9))!;
    expect(run).toMatchObject({ state: "ended", lost: true, exitCode: null });
    expect(run.control).toBeUndefined();
    expect(run.turns[0].state).toBe("aborted");
    expect(readFileSync(join(dir, `${rid(9)}.jsonl`), "utf8")).toContain("marked lost");
    expect(existsSync(addr)).toBe(false); // stale socket removed
    expect(listRuns(dir).find((r) => r.runId === live.runId)!.state).toBe("running");
    // `spawn runs` says so
    const out: string[] = [];
    await runSpawnRunsCommand(["runs"], { dir, out: (l) => out.push(l), err: () => {} });
    expect(out.find((l) => l.startsWith(rid(9)))).toContain("lost=true");
    expect(out.find((l) => l.startsWith(live.runId))).toContain("running");
    expect(await reconcileRuns(dir)).toEqual([]); // nothing more to do
  });
  it("a run without a control address gets 30 s to start it, then counts as lost", async () => {
    const dir = tmp();
    put(dir, 1, { state: "running" }, 0);
    put(dir, 2, { state: "running", startedAt: new Date(Date.now() - 120_000).toISOString() }, 0);
    expect(await reconcileRuns(dir)).toEqual([rid(2)]);
  });
  it("an edited control address is never connected to; a run with a live program pid is not called lost", async () => {
    const dir = tmp();
    put(dir, 1, { state: "running", control: "/tmp/elsewhere.sock" });
    put(dir, 2, { state: "running", pid: process.pid, startedAt: new Date(Date.now() - 120_000).toISOString() });
    expect(await reconcileRuns(dir)).toEqual([]);
    expect(listRuns(dir).every((r) => r.state === "running")).toBe(true);
  });
  it("a snapshot with a damaged turn list is skipped, not a crash", async () => {
    const dir = tmp();
    put(dir, 1, { state: "running", turns: [null] as never });
    put(dir, 2, {});
    const out: string[] = [];
    expect(await runSpawnRunsCommand(["runs"], { dir, out: (l) => out.push(l), err: () => {} })).toBe(0);
    expect(out).toHaveLength(1);
  });
  it("a missing socket file is dead; a stop on a lost run says it has ended", async () => {
    const dir = tmp();
    const id = put(dir, 5, { state: "running", control: join(dir, `${rid(5)}.sock`) });
    const err: string[] = [];
    expect(await runSpawnRunsCommand(["stop", id], { dir, out: () => {}, err: (l) => err.push(l) })).toBe(1);
    expect(err[0]).toContain("has ended");
  });
});
