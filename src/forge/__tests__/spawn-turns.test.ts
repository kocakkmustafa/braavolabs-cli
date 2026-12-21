import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { policyFor, type RunDriver, RunTurns } from "../spawn-turns";

// MOB-07: run/turn identity and the operation record, with a scripted driver (no process).
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "bt-"));
  dirs.push(d);
  return d;
};

function make(program = "claude", driver?: Partial<RunDriver>, dir: string | null = null) {
  const t = new RunTurns({ program, dir });
  const writes: string[] = [];
  let stops = 0;
  t.bind({
    async deliver(m) {
      writes.push(m);
      return "written";
    },
    stop() {
      stops++;
      return "signalled";
    },
    ...driver,
  });
  t.launch();
  return { t, writes, stops: () => stops };
}

describe("program id policy", () => {
  it("records per program which source is used and never invents one", () => {
    expect(policyFor("claude").turn).toEqual([]);
    expect(policyFor("claude").session).toEqual(["claude-hook-session_id"]);
    expect(policyFor("codex").turn).toEqual(["codex-app-server-turn-id"]);
    expect(policyFor("somethingelse")).toEqual({
      session: [],
      turn: [],
      note: expect.stringContaining("braavo wraps"),
    });
  });
});

describe("RunTurns", () => {
  it("opens turn 1 on launch with a braavo-minted id", () => {
    const { t } = make();
    const s = t.snapshot();
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toMatchObject({ openedBy: "launch", idSource: "braavo-wrapper", state: "open" });
    expect(s.currentTurnId).toBe(s.turns[0].turnId);
  });

  it("a written steer opens a new turn, supersedes the old one and says execution is unconfirmed", async () => {
    const { t, writes } = make();
    const first = t.currentTurnId;
    const r = await t.steer("do x", { runId: t.runId, expectedTurnId: first! });
    expect(r).toMatchObject({ ok: true, outcome: "written" });
    expect(r.turnId).not.toBe(first);
    expect(writes).toEqual(["do x"]);
    expect(t.snapshot().turns[0].state).toBe("superseded");
    expect(t.operations.at(-1)).toMatchObject({
      kind: "steer",
      target: "explicit",
      supersedes: first,
      messageLength: 4,
    });
    expect(t.operations.at(-1)!.detail).toContain("not confirmed");
  });

  it("refuses a steer or stop for another run or a turn that is no longer current, and does not write or signal", async () => {
    const { t, writes, stops } = make();
    const old = t.currentTurnId!;
    await t.steer("one");
    expect((await t.steer("two", { runId: "run_0000000000000000" })).outcome).toBe("refused_stale_run");
    expect((await t.steer("two", { expectedTurnId: old })).outcome).toBe("refused_stale_turn");
    expect(t.stop({ runId: "run_0000000000000000" }).outcome).toBe("refused_stale_run");
    expect(t.stop({ turnId: old }).outcome).toBe("refused_stale_turn");
    expect(writes).toEqual(["one"]);
    expect(stops()).toBe(0);
    expect(t.stop({ runId: t.runId, turnId: t.currentTurnId! })).toMatchObject({ ok: true, outcome: "accepted" });
    expect(stops()).toBe(1);
    expect(t.state).toBe("stopping");
  });

  it("binds a command without a target to the current run and records it as implicit-current", async () => {
    const { t } = make();
    await t.steer("a");
    expect(t.operations.at(-1)!.target).toBe("implicit-current");
    expect(t.stop().ok).toBe(true);
    expect(t.operations.at(-1)).toMatchObject({ kind: "stop", target: "implicit-current", turnId: t.currentTurnId });
  });

  it("records write failure and a refused line without opening a turn", async () => {
    let next: "failed" | "refused" = "failed";
    const { t } = make("claude", { deliver: async () => next });
    const before = t.snapshot().turns.length;
    expect((await t.steer("x")).outcome).toBe("write_failed");
    next = "refused";
    expect((await t.steer("y")).outcome).toBe("refused_invalid");
    expect(t.snapshot().turns).toHaveLength(before);
  });

  it("serialises steers so every line gets its own turn in order", async () => {
    const order: string[] = [];
    const { t } = make("claude", {
      deliver: async (m) => {
        await new Promise((r) => setTimeout(r, m === "a" ? 20 : 0));
        order.push(m);
        return "written";
      },
    });
    const [a, b] = await Promise.all([t.steer("a"), t.steer("b")]);
    expect(order).toEqual(["a", "b"]);
    expect(a.turnId).not.toBe(b.turnId);
    expect(t.snapshot().turns.map((x) => x.seq)).toEqual([1, 2, 3]);
  });

  it("adopts a provider session id only from a documented source and keeps it verbatim", () => {
    const { t } = make("claude");
    expect(t.report({ kind: "session", id: "abc-123", source: "codex-app-server-thread-id" }).outcome).toBe(
      "refused_source",
    );
    expect(t.report({ kind: "turn", id: "x1", source: "claude-hook-session_id" }).outcome).toBe("refused_source");
    expect(t.report({ kind: "session", id: "bad id!", source: "claude-hook-session_id" }).outcome).toBe(
      "refused_invalid",
    );
    expect(t.report({ kind: "session", id: "abc-123", source: "claude-hook-session_id" }).ok).toBe(true);
    expect(t.snapshot().providerSession).toEqual({ id: "abc-123", source: "claude-hook-session_id" });
    expect(t.report({ kind: "session", id: "other", source: "claude-hook-session_id" }).outcome).toBe(
      "refused_conflict",
    );
    expect(t.snapshot().providerSession!.id).toBe("abc-123");
  });

  it("attaches an official turn id to the current turn, and a different one opens a new turn", () => {
    const { t } = make("codex");
    const first = t.currentTurnId!;
    expect(t.report({ kind: "turn", id: "turn-A", source: "codex-app-server-turn-id" }).turnId).toBe(first);
    expect(t.snapshot().turns[0]).toMatchObject({ providerTurnId: "turn-A", idSource: "codex-app-server-turn-id" });
    expect(t.report({ kind: "turn", id: "turn-A", source: "codex-app-server-turn-id" }).turnId).toBe(first);
    const r = t.report({ kind: "turn", id: "turn-B", source: "codex-app-server-turn-id" });
    expect(r.turnId).not.toBe(first);
    expect(t.snapshot().turns[0].state).toBe("superseded");
    expect(t.snapshot().turns[1]).toMatchObject({ openedBy: "provider", providerTurnId: "turn-B" });
    // the provider's own turn id also satisfies an expected-turn guard
    expect(t.stop({ turnId: "turn-A" }).outcome).toBe("refused_stale_turn");
    expect(t.stop({ turnId: "turn-B" }).ok).toBe(true);
  });

  it("refuses everything after exit and ends the open turn", async () => {
    const { t } = make();
    t.exit(0);
    expect(t.state).toBe("ended");
    expect(t.snapshot().turns[0].state).toBe("ended");
    expect((await t.steer("late")).outcome).toBe("refused_not_running");
    expect(t.stop().outcome).toBe("refused_not_running");
  });

  it("a stopped run marks its turn aborted", () => {
    const { t } = make();
    t.stop();
    t.exit(null);
    expect(t.snapshot().turns[0].state).toBe("aborted");
  });

  it("persists a private JSONL record and snapshot and never stores message text", async () => {
    const dir = tmp();
    const { t } = make("claude", undefined, dir);
    await t.steer("my secret instruction");
    const log = readFileSync(join(dir, `${t.runId}.jsonl`), "utf8");
    expect(log).not.toContain("secret");
    expect(
      log
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).kind),
    ).toEqual(["launch", "steer"]);
    expect(JSON.parse(readFileSync(join(dir, `${t.runId}.json`), "utf8")).currentTurnId).toBe(t.currentTurnId);
  });
});
