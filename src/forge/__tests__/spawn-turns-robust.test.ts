import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlRequest, listRuns, RunTurns, serveRunControl } from "../spawn-turns";
import { expectMode, WINDOWS } from "../../test-support/platform";

// MOB-07 review fixes: unconfirmed writes, queue bound, control channel hardening, record shape checks.
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "br-")); dirs.push(d); return d; };

describe("RunTurns robustness", () => {
  it("records an unconfirmed write as write_failed without opening a turn, and keeps later steers moving", async () => {
    const t = new RunTurns({ program: "claude", dir: null, writeTimeoutMs: 30 });
    let hang = true;
    t.bind({ deliver: () => (hang ? new Promise(() => undefined) : Promise.resolve("written")), stop: () => "signalled" });
    t.launch();
    const r = await t.steer("stuck");
    expect(r.outcome).toBe("write_failed");
    expect(t.operations.at(-1)!.detail).toContain("may still be written");
    expect(t.snapshot().turns).toHaveLength(1);
    hang = false;
    expect((await t.steer("next")).outcome).toBe("written");
  });

  it("refuses steers as busy once too many wait behind an unconfirmed write", async () => {
    const t = new RunTurns({ program: "claude", dir: null, writeTimeoutMs: 200 });
    t.bind({ deliver: () => new Promise(() => undefined), stop: () => "signalled" });
    t.launch();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => t.steer(`m${i}`)));
    expect(results.filter((r) => r.outcome === "refused_busy")).toHaveLength(2);
  });

  describe("a line from a phone that had to wait (ONY-15)", () => {
    /** The first line hangs in the program's input until `release`. */
    function waiting(writeTimeoutMs = 3000) {
      const t = new RunTurns({ program: "claude", dir: null, writeTimeoutMs });
      const writes: string[] = [];
      let release!: () => void;
      const first = new Promise<"written">((resolve) => { release = () => resolve("written"); });
      t.bind({ deliver: (m) => { writes.push(m); return writes.length === 1 ? first : Promise.resolve("written"); }, stop: () => "signalled" });
      t.launch();
      return { t, writes, release, head: t.steer("first") };
    }

    it("is not written when its phone was removed, and the lines of others go on in order", async () => {
      const { t, writes, release, head } = waiting();
      const gone = t.steer("removed", { stillAllowed: async () => false });
      const stays = t.steer("stays", { stillAllowed: async () => true });
      const local = t.steer("from this computer");
      release();
      expect((await head).outcome).toBe("written");
      expect((await gone).outcome).toBe("refused_phone");
      expect([(await stays).outcome, (await local).outcome]).toEqual(["written", "written"]);
      expect(writes).toEqual(["first", "stays", "from this computer"]);
      const record = t.operations.find((op) => op.outcome === "refused_phone")!;
      expect(record.detail).toContain("not written");
      expect(JSON.stringify(record)).not.toContain("removed");
    });

    it("is not written when the question fails or gets no answer in time, and holds nobody up for longer", async () => {
      const { t, writes, release, head } = waiting(40);
      const failed = t.steer("failed", { stillAllowed: () => Promise.reject(new Error("offline")) });
      const silent = t.steer("silent", { stillAllowed: () => new Promise(() => undefined) });
      const after = t.steer("after");
      release();
      await head;
      expect([(await failed).outcome, (await silent).outcome, (await after).outcome]).toEqual(["refused_phone", "refused_phone", "written"]);
      expect(writes).toEqual(["first", "after"]);
    });

    it("a server that does not answer costs the waiting lines one wait together, and the next jam asks again", async () => {
      const { t, release, head } = waiting(60);
      let asked = 0;
      const silent = () => { asked++; return new Promise<boolean>(() => undefined); };
      const lines = [1, 2, 3].map((n) => t.steer(`line ${n}`, { stillAllowed: silent }));
      release();
      await head;
      expect((await Promise.all(lines)).map((r) => r.outcome)).toEqual(["refused_phone", "refused_phone", "refused_phone"]);
      expect(asked).toBe(1);
      const next = t.steer("alone"), waits = t.steer("asked again", { stillAllowed: async () => { asked++; return true; } });
      expect([(await next).outcome, (await waits).outcome, asked]).toEqual(["written", "written", 2]);
    });

    it("a Stop or the end of the run does not wait for the answer: every waiting line has its record at once", async () => {
      for (const end of [(t: RunTurns) => t.stop(), (t: RunTurns) => t.exit(0)]) {
        const { t, writes, release, head } = waiting(60_000);
        let asked!: () => void;
        const question = new Promise<void>((resolve) => { asked = resolve; });
        const phone = t.steer("phone", { stillAllowed: () => { asked(); return new Promise(() => undefined); } });
        const local = t.steer("local");
        release();
        await head;
        await question;
        end(t);
        expect([(await phone).outcome, (await local).outcome]).toEqual(["refused_not_running", "refused_not_running"]);
        expect(writes).toEqual(["first"]);
      }
    });

    it("is not written when a Stop, the end of the run or of its turn comes during the question", async () => {
      for (const [during, outcome] of [
        [(t: RunTurns) => { t.stop(); }, "refused_not_running"],
        [(t: RunTurns) => { t.exit(0); }, "refused_not_running"],
        [(t: RunTurns) => { t.report({ kind: "turn", id: "turn-of-codex", source: "codex-app-server-turn-id" }); t.providerTurnEnded("turn-of-codex"); }, "refused_stale_turn"],
      ] as const) {
        const t = new RunTurns({ program: "codex", dir: null });
        const writes: string[] = [];
        let release!: () => void;
        t.bind({ deliver: (m) => { writes.push(m); return new Promise((resolve) => { release = () => resolve("failed"); }); }, stop: () => "signalled" });
        t.launch();
        const head = t.steer("first"); // it fails, so the turn stays the one the second line names
        const second = t.steer("second", { expectedTurnId: t.currentTurnId!, stillAllowed: async () => { during(t); return true; } });
        await Promise.resolve();
        release();
        await head;
        expect((await second).outcome).toBe(outcome);
        expect(writes).toEqual(["first"]);
      }
    });

    it("asks nothing when it did not wait, and not for a line that is refused anyway", async () => {
      let asked = 0;
      const stillAllowed = async () => { asked++; return false; };
      const { t, release, head } = waiting();
      const stale = t.steer("stale", { expectedTurnId: "turn_deadbeef0000", stillAllowed });
      release();
      await head;
      expect((await stale).outcome).toBe("refused_stale_turn");
      expect((await t.steer("alone", { stillAllowed })).outcome).toBe("written");
      expect(asked).toBe(0);
    });
  });

  it("rejects a run id that is not run_<16 hex>", () => {
    expect(() => new RunTurns({ program: "claude", dir: null, runId: "../evil" })).toThrow();
  });

  it("listRuns skips records of the wrong shape", () => {
    const dir = tmp();
    writeFileSync(join(dir, "run_0123456789abcdef.json"), "null");
    writeFileSync(join(dir, "run_fedcba9876543210.json"), JSON.stringify({ runId: "run_fedcba9876543210" }));
    expect(listRuns(dir)).toEqual([]);
  });
});

describe("control channel", () => {
  async function serve() {
    const dir = tmp();
    const t = new RunTurns({ program: "claude", dir });
    const writes: string[] = [];
    t.bind({ deliver: async (m) => { writes.push(m); return "written"; }, stop: () => "signalled" });
    t.launch();
    const c = await serveRunControl(t, dir);
    return { t, writes, c, dir };
  }
  const raw = (address: string, line: string) =>
    new Promise<string>((resolve) => {
      const s = createConnection(address);
      let out = "";
      s.on("connect", () => s.write(line));
      s.on("data", (d) => { out += d; });
      s.on("close", () => resolve(out));
      s.on("error", () => resolve(out));
    });

  it("is owner-only and answers status for its own run only", async () => {
    const { t, c, dir } = await serve();
    expectMode(dir, 0o700);
    if (!WINDOWS) expectMode(c.address, 0o600); // a pipe there, not a file
    expectMode(join(dir, `${t.runId}.jsonl`), 0o600);
    expect(await controlRequest(c.address, { op: "status", runId: t.runId })).toMatchObject({ ok: true, run: { runId: t.runId } });
    expect(await controlRequest(c.address, { op: "status", runId: "run_0000000000000000" })).toMatchObject({ ok: false });
    c.close();
  });

  it("refuses non-JSON, a request without a run id, an unknown op and an oversized line", async () => {
    const { c } = await serve();
    expect(await raw(c.address, "nope\n")).toContain("refused_invalid");
    expect(await raw(c.address, '{"op":"stop"}\n')).toContain("runId required");
    expect(await raw(c.address, '{"op":"fly","runId":"run_0000000000000000"}\n')).toContain("unknown op");
    expect(await raw(c.address, "x".repeat(20_000))).toBe("");
    c.close();
  });

  it("serves one request per connection: a second request on the same connection is not run", async () => {
    const { t, writes, c } = await serve();
    const body = JSON.stringify({ op: "steer", runId: t.runId, message: "once" });
    await raw(c.address, `${body}\n${body}\n`);
    await new Promise((r) => setTimeout(r, 100));
    expect(writes).toEqual(["once"]);
    c.close();
  });
});
