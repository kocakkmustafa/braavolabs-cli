/**
 * MOB-07: braavo as the JSON-RPC client of `codex app-server` (BRAAVO_RELAY_RECEIPTS=1 only). A FAKE app-server answers in the
 * message shapes of `codex app-server generate-json-schema` (codex-cli 0.169.0). No real codex, no login, no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeChildRef, makeSpawnBridgeHandlers, spawnVendorBridged, type BridgedChildLike } from "../spawn";
import { RelayBridge, type RelayTransport } from "../relay-bridge";
import type { SessionEventInput } from "../relay-protocol";
import { RunTurns } from "../spawn-turns";
import { drivesCodexAppServer } from "../spawn-codex-adapter";

const tick = () => new Promise((r) => setTimeout(r, 10));
let spies: Array<{ mockRestore(): void }> = [];
beforeEach(() => { spies = [vi.spyOn(process.stdout, "write").mockImplementation(() => true), vi.spyOn(process.stderr, "write").mockImplementation(() => true)]; });
afterEach(() => { for (const s of spies) s.mockRestore(); });

const turnObj = (id: string, status = "inProgress") => ({ id, items: [], status });

function fakeAppServer(o: { steerError?: boolean; silent?: boolean } = {}) {
  const got: any[] = [];
  const events: string[] = [];
  const exits: Array<(c: number | null, s: null) => void> = [];
  let data: (c: Buffer | string) => void = () => {};
  let turns = 0;
  const emit = (m: unknown) => data(JSON.stringify(m) + "\n");
  const answer = (m: any) => {
    if (m.method === "initialize") emit({ id: m.id, result: { codexHome: "/x", platformFamily: "unix", platformOs: "macos", userAgent: "fake" } });
    else if (m.method === "thread/start") { emit({ id: m.id, result: { thread: { id: "th-1" } } }); emit({ method: "thread/started", params: { thread: { id: "th-1" } } }); }
    else if (m.method === "turn/start") { const id = `turn-${++turns}`; emit({ id: m.id, result: { turn: turnObj(id) } }); emit({ method: "turn/started", params: { threadId: "th-1", turn: turnObj(id) } }); }
    else if (m.method === "turn/steer") emit(o.steerError ? { id: m.id, error: { code: -32600, message: "no active turn" } } : { id: m.id, result: { turnId: m.params.expectedTurnId } });
    else if (m.method === "turn/interrupt") emit({ id: m.id, result: {} });
  };
  // no pid: a signal goes to this fake's own kill(), never to a real process group
  const child: BridgedChildLike = {
    stdout: { on: (ev, cb) => { if (ev === "data") data = cb; } }, stderr: { on: () => {} },
    stdin: { write: (d, done) => { for (const line of d.split("\n").filter(Boolean)) { const m = JSON.parse(line); got.push(m); events.push(m.method ?? "answer"); if (!o.silent) queueMicrotask(() => answer(m)); } done?.(); } },
    on: (ev: "error" | "exit", cb: any) => { if (ev === "exit") exits.push(cb); },
    kill: (signal) => { events.push(String(signal)); },
  };
  return { child, got, events, emit, exit: () => { for (const cb of exits) cb(0, null); }, complete: (id: string) => emit({ method: "turn/completed", params: { threadId: "th-1", turn: turnObj(id, "completed") } }) };
}

async function start(opts: { steerError?: boolean; silent?: boolean } = {}) {
  const server = fakeAppServer(opts);
  const posts: SessionEventInput[] = [];
  let onCmd: (raw: unknown) => void = () => {};
  const transport: RelayTransport = { async register() { return { sessionId: "s" }; }, async postEvent(_s, e) { posts.push(e); }, subscribeCommands(_s, cb) { onCmd = cb; return () => {}; } };
  const childRef = makeChildRef();
  const turns = new RunTurns({ program: "codex", dir: null });
  const bridge = new RelayBridge(transport, makeSpawnBridgeHandlers(childRef, () => {}, undefined, {}, undefined, turns), { receipts: true });
  const done = spawnVendorBridged("/bin/codex", ["-c", "forced_login_method=api", "app-server"], {
    cwd: "/work", bridge, childRef, turns, receipts: true, spawnImpl: () => server.child, killImpl: () => {},
  });
  await tick();
  return {
    server, turns, posts, of: (type: string) => posts.filter((p) => p.type === type) as any[],
    send: async (raw: unknown) => { onCmd(raw); await tick(); },
    end: async () => { server.exit(); await done; },
  };
}

describe("drivesCodexAppServer", () => {
  it("only the stdio server itself, not its subcommands or another transport", () => {
    expect(drivesCodexAppServer(["app-server"])).toBe(true);
    expect(drivesCodexAppServer(["-c", "a=b", "app-server", "--listen", "stdio://", "-c", "x=y"])).toBe(true);
    for (const args of [["exec"], ["app-server", "generate-json-schema", "--out", "d"], ["app-server", "--listen", "ws://127.0.0.1:1"], ["app-server", "--listen=unix://"], ["app-server", "proxy"]]) expect(drivesCodexAppServer(args), args.join(" ")).toBe(false);
  });
});

describe("braavo drives codex app-server", () => {
  it("initializes, starts a restricted thread and records the official thread id", async () => {
    const r = await start();
    expect(r.server.events).toEqual(["initialize", "initialized", "thread/start"]);
    expect(r.server.got[0].params.clientInfo.name).toBe("braavo");
    expect(r.server.got[1]).toEqual({ method: "initialized" });
    expect(r.server.got[2].params).toEqual({ cwd: "/work", approvalPolicy: "untrusted", approvalsReviewer: "user", sandbox: "read-only" });
    expect(r.turns.snapshot().providerSession).toEqual({ id: "th-1", source: "codex-app-server-thread-id" });
    await r.end();
  });

  it("idle: turn/start; active: turn/steer with expectedTurnId; completed: turn/start again", async () => {
    const r = await start();
    await r.send({ type: "steer", message: "first task", commandId: "cmd_00000001" });
    expect(r.server.got.at(-1)).toMatchObject({ method: "turn/start", params: { threadId: "th-1", input: [{ type: "text", text: "first task" }] } });
    const t1 = r.turns.currentTurnId!;
    expect(r.turns.snapshot().turns.at(-1)).toMatchObject({ providerTurnId: "turn-1", idSource: "codex-app-server-turn-id" });
    expect(r.turns.snapshot().turns).toHaveLength(2);
    await r.send({ type: "steer", message: "more", commandId: "cmd_00000002", turnId: t1 });
    expect(r.server.got.at(-1)).toMatchObject({ method: "turn/steer", params: { threadId: "th-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "more" }] } });
    const t2 = r.turns.currentTurnId!;
    expect(r.of("command-receipt").map((c) => c.outcome)).toEqual(["written", "written"]);
    r.server.complete("turn-1"); await tick();
    expect(r.turns.currentTurnId).toBeNull();
    expect(r.of("turn").at(-1)).toEqual({ type: "turn", turnId: null });
    // the completed turn is stale: nothing is sent, nothing retargeted
    const sent = r.server.got.length;
    await r.send({ type: "steer", message: "late", commandId: "cmd_00000003", turnId: t2 });
    expect(r.server.got).toHaveLength(sent);
    expect(r.of("command-receipt").at(-1)).toMatchObject({ outcome: "refused_stale_turn" });
    await r.send({ type: "steer", message: "next", commandId: "cmd_00000004" });
    expect(r.server.got.at(-1)).toMatchObject({ method: "turn/start" });
    expect(r.turns.snapshot().turns.at(-1)).toMatchObject({ providerTurnId: "turn-2" });
    await r.end();
  });

  it("a turn/steer the server refuses is reported and never retried as a new turn", async () => {
    const r = await start({ steerError: true });
    await r.send({ type: "steer", message: "a", commandId: "cmd_00000001" });
    await r.send({ type: "steer", message: "b", commandId: "cmd_00000002" });
    expect(r.of("command-receipt").at(-1)).toMatchObject({ commandId: "cmd_00000002", outcome: "refused_invalid" });
    expect(r.server.events.filter((e) => e === "turn/start")).toHaveLength(1);
    await r.end();
  });

  it("every request of the server is answered with a refusal, never an approval", async () => {
    const r = await start();
    const methods = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "execCommandApproval", "applyPatchApproval",
      "item/permissions/requestApproval", "mcpServer/elicitation/request", "item/tool/requestUserInput", "item/tool/call", "account/chatgptAuthTokens/refresh", "attestation/generate", "something/new"];
    const before = r.server.got.length;
    for (const [i, method] of methods.entries()) r.server.emit({ id: i, method, params: { threadId: "th-1" } });
    await tick();
    const answers = r.server.got.slice(before);
    expect(answers.map((a) => a.id)).toEqual(methods.map((_m, i) => i));
    expect(answers.slice(0, 6).map((a) => a.result)).toEqual([{ decision: "decline" }, { decision: "decline" }, { decision: "denied" }, { decision: "denied" }, { permissions: {}, scope: "turn" }, { action: "decline" }]);
    for (const a of answers.slice(6)) { expect(a.result).toBeUndefined(); expect(a.error.code).toBe(-32601); }
    expect(JSON.stringify(answers)).not.toMatch(/accept|approved/);
    await r.end();
  });

  it("Stop sends turn/interrupt for the active turn, then ends the process group as before", async () => {
    const r = await start();
    await r.send({ type: "steer", message: "work" });
    await r.send({ type: "kill", commandId: "cmd_00000009" });
    expect(r.server.got.at(-1)).toMatchObject({ method: "turn/interrupt", params: { threadId: "th-1", turnId: "turn-1" } });
    expect(r.server.events.indexOf("turn/interrupt")).toBeLessThan(r.server.events.indexOf("SIGTERM"));
    expect(r.of("command-receipt").at(-1)).toMatchObject({ outcome: "signalled" });
    await r.end();
  });

  it("a silent server never delays the Stop", async () => {
    const r = await start({ silent: true });
    await r.send({ type: "kill", commandId: "cmd_00000010" });
    expect(r.server.events).toContain("SIGTERM");
    await r.end();
  });

  it("stores no model text", async () => {
    const r = await start();
    await r.send({ type: "steer", message: "private words" });
    r.server.emit({ method: "item/agentMessage/delta", params: { threadId: "th-1", turnId: "turn-1", delta: "model words" } });
    await tick();
    expect(JSON.stringify([r.turns.snapshot(), r.turns.operations])).not.toMatch(/private words|model words/);
    await r.end();
  });

  it("with the switch OFF, or for another program or command, stdin gets the plain line and nothing else", async () => {
    for (const o of [{ receipts: false }, { args: ["exec", "-"] }, { program: "claude" }] as Array<{ receipts?: boolean; args?: string[]; program?: string }>) {
      const server = fakeAppServer({ silent: true });
      const childRef = makeChildRef();
      const writes: string[] = [];
      server.child.stdin.write = (d, done) => { writes.push(d); done?.(); };
      const turns = new RunTurns({ program: o.program ?? "codex", dir: null });
      const handlers = makeSpawnBridgeHandlers(childRef, () => {}, undefined, {}, undefined, turns);
      const transport: RelayTransport = { async register() { return { sessionId: "s" }; }, async postEvent() {}, subscribeCommands() { return () => {}; } };
      const done = spawnVendorBridged("/bin/codex", o.args ?? ["app-server"], { bridge: new RelayBridge(transport, handlers), childRef, turns, receipts: o.receipts ?? true, spawnImpl: () => server.child, killImpl: () => {} });
      handlers.onSteer("plain");
      await tick();
      expect(writes).toEqual(["plain\n"]);
      server.exit(); await done;
    }
  });
});
