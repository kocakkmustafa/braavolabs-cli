import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listInstructions, type RunDriver, RunTurns, runSpawnRunsCommand } from "../spawn-turns";

// SOH-04: the local instruction queue is bound to the turn current at receipt; a durable queued receipt is separate
// from written / refused_expired; an instruction is never retargeted to a later turn. Scripted driver, no process.
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sq-"));
  dirs.push(d);
  return d;
};

function make(driver?: Partial<RunDriver>) {
  const dir = tmp();
  const t = new RunTurns({ program: "claude", dir });
  const writes: string[] = [];
  t.bind({
    async deliver(m) {
      writes.push(m);
      return "written";
    },
    stop: () => "signalled",
    ...driver,
  });
  t.launch();
  return { t, dir, writes };
}

describe("instruction queue bound at receipt", () => {
  it("records a queued receipt, then written on a new turn", async () => {
    const { t, writes, dir } = make();
    const turn1 = t.currentTurnId!;
    const r = await t.steer("secret-text-do-X", { runId: t.runId, bindAtReceipt: true });
    expect(r).toMatchObject({ ok: true, outcome: "written" });
    expect(r.instructionId).toBeTruthy();
    expect(writes).toEqual(["secret-text-do-X"]);
    const ops = t.operations.filter((o) => o.instructionId === r.instructionId || o.opId === r.instructionId);
    expect(ops.map((o) => `${o.kind}:${o.outcome}`)).toEqual(["queue:queued", "steer:written"]);
    expect(ops[0].turnId).toBe(turn1);
    expect(ops[1].turnId).not.toBe(turn1);
    expect(readFileSync(join(dir, `${t.runId}.jsonl`), "utf8")).not.toContain("secret-text-do-X");
    expect(listInstructions(dir, t.runId)).toEqual([
      expect.objectContaining({ instructionId: r.instructionId, boundTurnId: turn1, state: "written" }),
    ]);
  });

  it("expires a queued instruction whose turn was superseded while it waited; never retargets", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let first = true;
    const writes: string[] = [];
    const { t } = make({
      async deliver(m) {
        if (first) {
          first = false;
          await gate;
        }
        writes.push(m);
        return "written";
      },
    });
    const turn1 = t.currentTurnId!;
    const a = t.steer("A", { bindAtReceipt: true });
    const b = t.steer("B", { bindAtReceipt: true }); // received while turn 1 is current, so bound to turn 1
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.outcome).toBe("written");
    expect(rb).toMatchObject({ ok: false, outcome: "refused_expired", turnId: ra.turnId });
    expect(writes).toEqual(["A"]);
    expect(listInstructions(t.stateDir!, t.runId).map((i) => [i.boundTurnId, i.state])).toEqual([
      [turn1, "written"],
      [turn1, "refused_expired"],
    ]);
  });

  it("an explicit turn that is not current at receipt is refused without a queued receipt", async () => {
    const { t, writes } = make();
    const r = await t.steer("late", { runId: t.runId, expectedTurnId: "turn_deadbeef0000", bindAtReceipt: true });
    expect(r).toMatchObject({ ok: false, outcome: "refused_stale_turn" });
    expect(t.operations.some((o) => o.kind === "queue")).toBe(false);
    expect(writes).toEqual([]);
  });

  it("a queued instruction left behind an ended run is recorded not_running; later ones are refused", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const { t } = make({
      async deliver() {
        await gate;
        return "written";
      },
    });
    const a = t.steer("A", { bindAtReceipt: true });
    const b = t.steer("B", { bindAtReceipt: true });
    t.exit(0);
    release();
    const [, rb] = await Promise.all([a, b]);
    expect(rb.outcome).toBe("refused_not_running");
    expect(listInstructions(t.stateDir!, t.runId).at(-1)?.state).toBe("refused_not_running");
    expect((await t.steer("C", { bindAtReceipt: true })).outcome).toBe("refused_not_running");
  });

  it("exit gives waiting instructions their final record at once, and a write that lands after exit opens no turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const { t } = make({
      async deliver() {
        await gate;
        return "written";
      },
    });
    const a = t.steer("A", { bindAtReceipt: true });
    const b = t.steer("B", { bindAtReceipt: true });
    const turnsBefore = t.snapshot().turns.length;
    t.exit(null);
    expect(listInstructions(t.stateDir!, t.runId).map((i) => i.state)).toEqual([
      "refused_not_running",
      "refused_not_running",
    ]); // before the queue drains
    release();
    await Promise.all([a, b]);
    expect(t.snapshot().turns).toHaveLength(turnsBefore);
    const finals = t.operations.filter((o) => o.kind === "steer" && o.instructionId);
    expect(finals).toHaveLength(2); // exactly one final record each, never two
  });

  it("answers the queued receipt through onQueued before delivery finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const { t } = make({
      async deliver() {
        await gate;
        return "written";
      },
    });
    const seen: string[] = [];
    const p = t.steer("A", { bindAtReceipt: true, onQueued: (r) => seen.push(r.outcome) });
    expect(seen).toEqual(["queued"]);
    release();
    expect((await p).outcome).toBe("written");
  });

  it("a provider turn opened by report expires an instruction bound to the older turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const writes: string[] = [];
    const t = new RunTurns({ program: "codex", dir: null });
    t.bind({
      async deliver(m) {
        await gate;
        writes.push(m);
        return "written";
      },
      stop: () => "signalled",
    });
    t.launch();
    expect(t.report({ kind: "turn", id: "turn-prov-1", source: "codex-app-server-turn-id" }).ok).toBe(true); // attaches to turn 1
    const bound = t.currentTurnId;
    const q = t.steer("B", { bindAtReceipt: true });
    expect(t.report({ kind: "turn", id: "turn-prov-2", source: "codex-app-server-turn-id" }).ok).toBe(true); // provider opened a new turn
    expect(t.currentTurnId).not.toBe(bound);
    release();
    expect(await q).toMatchObject({ ok: false, outcome: "refused_expired" });
    expect(writes).toEqual([]);
  });

  it("the legacy path without bindAtReceipt keeps binding at delivery and writes no queue receipt", async () => {
    const { t } = make();
    const r = await t.steer("x");
    expect(r.outcome).toBe("written");
    expect(r.instructionId).toBeUndefined();
    expect(t.operations.some((o) => o.kind === "queue")).toBe(false);
  });

  it("is bounded: more than 8 waiting instructions are refused busy", async () => {
    const never = new Promise<"written">(() => undefined);
    const { t } = make({ deliver: () => never });
    const rs = Array.from({ length: 10 }, (_, i) => t.steer(`m${i}`, { bindAtReceipt: true }));
    expect((await rs[9]).outcome).toBe("refused_busy");
  });

  it("`spawn queue` lists the ledger from the record without message text", async () => {
    const { t, dir } = make();
    await t.steer("hello-text", { bindAtReceipt: true });
    const out: string[] = [];
    expect(await runSpawnRunsCommand(["queue", t.runId], { dir, out: (l) => out.push(l), err: () => undefined })).toBe(
      0,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("state=written");
    expect(out[0]).not.toContain("hello-text");
  });
});
