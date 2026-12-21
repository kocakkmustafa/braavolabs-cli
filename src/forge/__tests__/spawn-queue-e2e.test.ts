import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayBridge, type RelayTransport } from "../relay-bridge";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged } from "../spawn";
import { controlRequest, listInstructions, RunTurns, runSpawnRunsCommand } from "../spawn-turns";

// SOH-04 end to end, locally: a fake external program (real process group) behind the real control socket and the real
// `runSpawnRunsCommand`. Two receipt-bound instructions are sent while the first turn is current: only the first can
// be written, the second is expired, never retargeted to the newer turn, and the program receives exactly one line.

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
async function until(cond: () => boolean, ms = 8_000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
}

const FAKE = `
const fs = require("node:fs");
const [pidFile] = process.argv.slice(2);
fs.writeFileSync(pidFile, String(process.pid));
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => { fs.appendFileSync(pidFile + ".in", l + "\\n"); });
setInterval(() => {}, 1000);
`;

describe("SOH-04 end to end with a fake external program", () => {
  it("binds queued instructions to the turn current at receipt and never retargets", async () => {
    const root = mkdtempSync(join(tmpdir(), "sq-e2e-"));
    const script = join(root, "fake.js");
    writeFileSync(script, FAKE);
    const pidFile = join(root, "a.pid");
    const dir = join(root, "runs");
    const turns = new RunTurns({ program: "claude", dir });
    const t: RelayTransport = {
      async register() {
        return { sessionId: "sess_a" };
      },
      async postEvent() {},
      subscribeCommands() {
        return () => {};
      },
    };
    const childRef = makeChildRef();
    const handlers = makeSpawnBridgeHandlers(childRef, undefined, undefined, { killGraceMs: 300 }, undefined, turns);
    const bridge = new RelayBridge(t, handlers);
    const done = spawnVendorBridged(process.execPath, [script, pidFile], {
      cwd: root,
      bridge,
      childRef,
      turns,
      runsDir: dir,
    });
    cleanups.push(() => {
      try {
        process.kill(-Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        /* gone */
      }
      rmSync(root, { recursive: true, force: true });
    });

    expect(await until(() => existsSync(pidFile) && !!turns.snapshot().control)).toBe(true);
    const addr = turns.snapshot().control!;
    const turn1 = turns.currentTurnId!;

    // two instructions arrive together while turn 1 is current (one connection each, like two phone taps)
    const [r1, r2] = await Promise.all([
      controlRequest(addr, {
        op: "steer",
        runId: turns.runId,
        message: "first",
        expectedTurnId: turn1,
        bindAtReceipt: true,
      }),
      controlRequest(addr, {
        op: "steer",
        runId: turns.runId,
        message: "second",
        expectedTurnId: turn1,
        bindAtReceipt: true,
      }),
    ]);
    // both name turn 1. The control answer is the durable queued receipt (or a stale refusal if it arrived after the write);
    // the final outcome is in the ledger: exactly one is written, the other expired (or was refused stale at receipt).
    for (const r of [r1, r2]) expect(["queued", "refused_stale_turn"]).toContain(r.outcome);
    expect(
      await until(
        () => listInstructions(dir, turns.runId).every((i) => i.state !== "pending") && existsSync(pidFile + ".in"),
      ),
    ).toBe(true);
    expect(
      readFileSync(pidFile + ".in", "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1); // exactly one line reached the program
    const ledger = listInstructions(dir, turns.runId);
    expect(ledger.length).toBeGreaterThanOrEqual(1);
    expect(ledger.every((i) => i.boundTurnId === turn1)).toBe(true);
    expect(ledger.filter((i) => i.state === "written")).toHaveLength(1);
    expect(ledger.filter((i) => i.state !== "written").every((i) => i.state === "refused_expired")).toBe(true);

    // the CLI surface shows the same ledger, without text
    const out: string[] = [];
    const io = { dir, out: (l: string) => out.push(l), err: (l: string) => out.push("ERR " + l) };
    expect(await runSpawnRunsCommand(["queue", turns.runId], io)).toBe(0);
    expect(out.join("\n")).toContain("state=written");
    expect(out.join("\n")).not.toMatch(/first|second/);
    expect(out.join("\n")).toContain("state=written");
    expect(await runSpawnRunsCommand(["steer", turns.runId, "--queue", "third"], io)).toBe(0); // current is turn 2 now: allowed
    expect(out.join("\n")).toMatch(/instruction=op_/);

    expect(await runSpawnRunsCommand(["stop", turns.runId], io)).toBe(0);
    await Promise.race([done, new Promise((r) => setTimeout(r, 8_000))]);
  }, 30_000);
});
