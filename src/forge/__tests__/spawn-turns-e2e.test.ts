import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayBridge, type RelayTransport } from "../relay-bridge";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged } from "../spawn";
import { controlRequest, listRuns, RunTurns, runSpawnRunsCommand } from "../spawn-turns";

// MOB-07 end to end, locally: a FAKE external program (a real node process, its own process group) is launched through
// spawnVendorBridged with a run record and control socket; Stop and steer go through the real socket and the real
// `runSpawnRunsCommand`. Two runs live at once to prove a command only ever reaches the run it names.

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* already gone */
    }
  }
});
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(cond: () => boolean, ms = 8_000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
}

// The fake program: echoes each stdin line, and (like an official hook would) reports its own session id through the
// control address braavo gave it in the environment. It never prints or needs any provider key.
const FAKE = `
const net = require("node:net");
const fs = require("node:fs");
const [pidFile, sessionId] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
let tries = 0;
(function report() {
  const s = net.createConnection(process.env.BRAAVO_RUN_CONTROL);
  s.on("connect", () => s.write(JSON.stringify({ op: "report", runId: process.env.BRAAVO_RUN_ID, kind: "session", id: sessionId, source: "claude-hook-session_id" }) + "\\n"));
  s.on("data", () => {});
  // braavo starts the control socket a moment after the child; a hook retries the same way
  s.on("error", () => { if (++tries < 40) setTimeout(report, 50); });
})();
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => { fs.appendFileSync(pidFile + ".in", l + "\\n"); console.log("got:" + l); });
setInterval(() => {}, 1000);
`;

function startRun(root: string, name: string) {
  const script = join(root, "fake.js");
  if (!existsSync(script)) writeFileSync(script, FAKE);
  const pidFile = join(root, `${name}.pid`);
  const dir = join(root, "runs");
  const turns = new RunTurns({ program: "claude", dir });
  const t: RelayTransport = {
    async register() {
      return { sessionId: `sess_${name}` };
    },
    async postEvent() {},
    subscribeCommands() {
      return () => {};
    },
  };
  const childRef = makeChildRef();
  const handlers = makeSpawnBridgeHandlers(childRef, undefined, undefined, { killGraceMs: 300 }, undefined, turns);
  const bridge = new RelayBridge(t, handlers);
  const done = spawnVendorBridged(process.execPath, [script, pidFile, `session-${name}`], {
    cwd: root,
    bridge,
    childRef,
    turns,
    runsDir: dir,
  });
  const pid = () => Number(readFileSync(pidFile, "utf8"));
  cleanups.push(() => {
    if (existsSync(pidFile)) {
      try {
        process.kill(-pid(), "SIGKILL");
      } catch {
        /* gone */
      }
    }
  });
  return { turns, done, pid, pidFile, dir };
}

describe("MOB-07 end to end with a fake external program", () => {
  it("stop and steer reach exactly the named run; stale or foreign targets are refused and recorded", async () => {
    const root = mkdtempSync(join(tmpdir(), "m7-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const A = startRun(root, "a");
    const B = startRun(root, "b");
    expect(await until(() => existsSync(A.pidFile) && existsSync(B.pidFile))).toBe(true);
    // the fake program's own hook-style report arrives over the control socket
    expect(await until(() => !!A.turns.snapshot().providerSession && !!A.turns.snapshot().control)).toBe(true);
    expect(A.turns.snapshot().providerSession).toEqual({ id: "session-a", source: "claude-hook-session_id" });
    expect(A.turns.runId).not.toBe(B.turns.runId);

    const addrA = A.turns.snapshot().control!;
    const turn1 = A.turns.currentTurnId!;

    // steer A by run id and expected turn: written, a new wrapper turn
    const steer = await controlRequest(addrA, {
      op: "steer",
      runId: A.turns.runId,
      expectedTurnId: turn1,
      message: "go left",
    });
    expect(steer).toMatchObject({ ok: true, outcome: "written", runId: A.turns.runId });
    const turn2 = A.turns.currentTurnId!;
    expect(
      await until(() => existsSync(A.pidFile + ".in") && readFileSync(A.pidFile + ".in", "utf8") === "go left\n"),
    ).toBe(true); // the line really reached the program, once
    expect(turn2).not.toBe(turn1);

    // the same steer with the old turn is stale; a request carrying B's run id sent to A's socket is refused, A untouched
    expect(
      await controlRequest(addrA, { op: "steer", runId: A.turns.runId, expectedTurnId: turn1, message: "late" }),
    ).toMatchObject({ ok: false, outcome: "refused_stale_turn" });
    expect(await controlRequest(addrA, { op: "stop", runId: B.turns.runId })).toMatchObject({
      ok: false,
      outcome: "refused_stale_run",
    });
    expect(await controlRequest(addrA, { op: "stop", runId: A.turns.runId, turnId: turn1 })).toMatchObject({
      ok: false,
      outcome: "refused_stale_turn",
    });
    expect(alive(A.pid())).toBe(true);
    expect(alive(B.pid())).toBe(true);

    // the CLI surface: list, then stop A by run id and turn id
    const out: string[] = [];
    const io = { dir: A.dir, out: (l: string) => out.push(l), err: (l: string) => out.push("ERR " + l) };
    expect(await runSpawnRunsCommand(["runs"], io)).toBe(0);
    expect(out.join("\n")).toContain(A.turns.runId);
    expect(out.join("\n")).toContain("provider-session=session-a (claude-hook-session_id)");
    expect(await runSpawnRunsCommand(["stop", A.turns.runId, "--turn", turn2], io)).toBe(0);
    expect(await Promise.race([A.done, new Promise<number>((r) => setTimeout(() => r(-1), 8_000))])).not.toBe(-1);
    expect(await until(() => !alive(A.pid()))).toBe(true);

    // B kept running: Stop of A never touched it, and B can still be steered
    expect(alive(B.pid())).toBe(true);
    expect(
      await controlRequest(B.turns.snapshot().control!, { op: "steer", runId: B.turns.runId, message: "still here" }),
    ).toMatchObject({ ok: true, outcome: "written" });

    // after the run ended, a late stop is refused by the CLI (the run has ended) and nothing new is recorded as accepted
    expect(A.turns.state).toBe("ended");
    expect(await runSpawnRunsCommand(["stop", A.turns.runId], io)).toBe(1);
    const log = readFileSync(join(A.dir, `${A.turns.runId}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(log.map((o) => `${o.kind}:${o.outcome}`)).toEqual([
      "launch:accepted",
      "report:accepted",
      "steer:written",
      "steer:refused_stale_turn",
      "stop:refused_stale_run",
      "stop:refused_stale_turn",
      "stop:accepted",
      "exit:accepted",
    ]);
    expect(JSON.stringify(log)).not.toContain("go left");
    expect(listRuns(A.dir).find((r) => r.runId === A.turns.runId)).toMatchObject({
      state: "ended",
      turns: [{ state: "superseded" }, { state: "aborted" }],
    });

    // stop B through the CLI too, then wait for it
    expect(await runSpawnRunsCommand(["stop", B.turns.runId], io)).toBe(0);
    await B.done;
    expect(await until(() => !alive(B.pid()))).toBe(true);
  }, 30_000);
});
