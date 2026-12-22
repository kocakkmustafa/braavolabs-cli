import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RelayBridge, type RelayTransport } from "../relay-bridge";
import { CodexAppServerAdapter, codexIdsFromLine } from "../spawn-codex-adapter";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged } from "../spawn";
import { RunTurns } from "../spawn-turns";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* gone */ } } });
const j = (o: unknown) => JSON.stringify(o);

describe("codexIdsFromLine", () => {
  it("reads thread and turn ids from the documented notifications and responses", () => {
    expect(codexIdsFromLine(j({ method: "thread/started", params: { thread: { id: "thr_1", cwd: "/x" } } }))).toEqual([{ kind: "session", id: "thr_1", source: "codex-app-server-thread-id" }]);
    expect(codexIdsFromLine(j({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_9", items: [], status: "inProgress" } } }))).toEqual([
      { kind: "session", id: "thr_1", source: "codex-app-server-thread-id" }, { kind: "turn", id: "turn_9", source: "codex-app-server-turn-id", threadId: "thr_1" }]);
    expect(codexIdsFromLine(j({ id: 3, result: { turn: { id: "turn_9" } } }))).toEqual([{ kind: "turn", id: "turn_9", source: "codex-app-server-turn-id" }]);
  });
  it("ignores everything else: text, other shapes, hostile ids, never invents", () => {
    for (const l of ["", "hello", "{not json", "[]", "null", j({ method: "item/agentMessage/delta", params: { delta: "thread/started" } }),
      j({ method: "turn/started", params: { threadId: "bad id!", turn: { id: "../x" } } }), j({ method: "turn/started", params: { turn: {} } }),
      j({ method: "thread/started", params: "x" }), j({ id: 1, result: "ok" }), j({ id: 1, result: { thread: { id: 5 } } })]) {
      expect(codexIdsFromLine(l)).toEqual([]);
    }
  });
});

describe("CodexAppServerAdapter", () => {
  it("buffers split lines, reports each id once, survives a throwing reporter and oversized lines", () => {
    const got: string[] = [];
    const a = new CodexAppServerAdapter((r) => { got.push(`${r.kind}:${r.id}`); if (r.id === "boom") throw new Error("x"); });
    const l1 = j({ method: "thread/started", params: { thread: { id: "thr_1" } } });
    a.feed(l1.slice(0, 10)); expect(got).toEqual([]);
    a.feed(l1.slice(10) + "\n" + j({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "boom" } } }) + "\n");
    a.feed(j({ id: 2, result: { turn: { id: "boom" } } }) + "\n"); // same id again: not reported twice
    a.feed("x".repeat(2 * 1024 * 1024)); // oversized line: dropped, memory bounded
    a.feed("tail\n" + j({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_2" } } }) + "\n");
    expect(got).toEqual(["session:thr_1", "turn:boom", "turn:turn_2"]);
  });
});

describe("one thread, each turn once", () => {
  it("ignores another thread's turns and a late repeat of an earlier turn id", () => {
    const got: string[] = [];
    const a = new CodexAppServerAdapter((r) => got.push(`${r.kind}:${r.id}`));
    const ev = (th: string, id: string) => j({ method: "turn/started", params: { threadId: th, turn: { id } } }) + "\n";
    a.feed(j({ method: "thread/started", params: { thread: { id: "main" } } }) + "\n");
    a.feed(ev("main", "A")); a.feed(ev("sub", "S1")); a.feed(ev("main", "B")); a.feed(ev("main", "A"));
    a.feed(j({ method: "thread/started", params: { thread: { id: "other" } } }) + "\n");
    expect(got).toEqual(["session:main", "turn:A", "turn:B"]);
  });
});

describe("official ids reach the run record", () => {
  it("codex: the run adopts thread and each Turn id with the documented sources; claude refuses the codex sources", () => {
    const turns = new RunTurns({ program: "codex", dir: null });
    turns.launch();
    const a = new CodexAppServerAdapter((r) => { turns.report({ kind: r.kind, id: r.id, source: r.source }); });
    a.feed(j({ method: "thread/started", params: { thread: { id: "thr_1" } } }) + "\n");
    a.feed(j({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_1" } } }) + "\n");
    a.feed(j({ method: "turn/started", params: { threadId: "thr_1", turn: { id: "turn_2" } } }) + "\n");
    const s = turns.snapshot();
    expect(s.providerSession).toEqual({ id: "thr_1", source: "codex-app-server-thread-id" });
    expect(s.turns.map((x) => x.providerTurnId)).toEqual(["turn_1", "turn_2"]);
    expect(s.turns[1].idSource).toBe("codex-app-server-turn-id");
    const c = new RunTurns({ program: "claude", dir: null });
    expect(c.report({ kind: "turn", id: "turn_1", source: "codex-app-server-turn-id" }).outcome).toBe("refused_source");
  });
});

describe("end to end: a fake codex through spawn --bridge", () => {
  async function run(root: string, args: string[], body: string) {
    const bin = join(root, "fake-codex");
    writeFileSync(bin, `#!${process.execPath}\n${body}`);
    chmodSync(bin, 0o755);
    const dir = join(root, "runs");
    const turns = new RunTurns({ program: "codex", dir });
    const t: RelayTransport = { async register() { return { sessionId: "s" }; }, async postEvent() {}, subscribeCommands() { return () => {}; } };
    const childRef = makeChildRef();
    const bridge = new RelayBridge(t, makeSpawnBridgeHandlers(childRef, undefined, undefined, { killGraceMs: 300 }, undefined, turns));
    const writes: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string | Uint8Array) => { writes.push(String(c)); return true; }) as typeof process.stdout.write;
    let code: number;
    try { code = await spawnVendorBridged(bin, args, { cwd: root, bridge, childRef, turns, runsDir: dir }); } finally { process.stdout.write = orig; }
    return { code, snap: turns.snapshot(), out: writes.join("") };
  }
  const BODY = [
    'const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'w({ method: "thread/started", params: { thread: { id: "thr_e2e" } } });',
    'w({ method: "turn/started", params: { threadId: "thr_e2e", turn: { id: "turn_e2e1" } } });',
    "setTimeout(() => process.exit(0), 200);",
  ].join("\n");
  it("app-server: adopts the official ids from its stdout and still passes the output through", async () => {
    const root = mkdtempSync(join(tmpdir(), "m7b-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const r = await run(root, ["app-server"], BODY);
    expect(r.code).toBe(0);
    expect(r.snap.providerSession).toEqual({ id: "thr_e2e", source: "codex-app-server-thread-id" });
    expect(r.snap.turns[0]).toMatchObject({ providerTurnId: "turn_e2e1", idSource: "codex-app-server-turn-id" });
    expect(r.out).toContain("thr_e2e");
  });
  it("codex exec: model text that looks like a notification is NOT adopted", async () => {
    const root = mkdtempSync(join(tmpdir(), "m7b-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const r = await run(root, ["exec", "hello"], BODY);
    expect(r.code).toBe(0);
    expect(r.snap.providerSession).toBeUndefined();
    expect(r.snap.turns[0].providerTurnId).toBeUndefined();
    expect(r.snap.turns[0].idSource).toBe("braavo-wrapper");
  });
});
