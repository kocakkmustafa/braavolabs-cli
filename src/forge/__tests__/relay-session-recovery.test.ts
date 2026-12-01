import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayBridge, type RelayTransport, type SessionGone } from "../relay-bridge";
import { ApiError } from "../client";
import { classifyRelayError } from "../relay-session";
import type { SessionEventInput, SessionRegistration } from "../relay-protocol";

afterEach(() => { vi.useRealTimers(); });

const REG: SessionRegistration = { surface: "cli", label: "Braavo chat · test" };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

/** Fake relay: hands out sess_1, sess_2…; remembers each subscription so a test can say "the server forgot it". */
function fakeRelay(opts: { failRegisterTimes?: number } = {}) {
  let n = 0;
  let failures = opts.failRegisterTimes ?? 0;
  const registers: SessionRegistration[] = [];
  const posts: Array<{ id: string; ev: SessionEventInput }> = [];
  const subs: Array<{ id: string; onCmd: (raw: unknown) => void; onGone?: (why: SessionGone) => void; closed: boolean }> = [];
  let postError: unknown = null;
  const transport: RelayTransport = {
    async register(reg) {
      registers.push(reg);
      if (failures > 0) { failures--; throw new ApiError(503, "down"); }
      n += 1;
      return { sessionId: `sess_${n}` };
    },
    async postEvent(id, ev) {
      if (postError) throw postError;
      posts.push({ id, ev });
    },
    subscribeCommands(id, onCmd, onGone) {
      const sub = { id, onCmd, onGone, closed: false };
      subs.push(sub);
      return () => { sub.closed = true; };
    },
  };
  return { transport, registers, posts, subs, failPostsWith: (e: unknown) => { postError = e; } };
}

const noopHandlers = { onSteer() {}, async onApprove() {}, async onReject() {}, async onKill() {} };

describe("classifyRelayError", () => {
  it("only a 404 means the session is gone", () => {
    expect(classifyRelayError(new ApiError(404, "x"))).toBe("404");
    expect(classifyRelayError(new ApiError(401, "x"))).toBe("auth");
    expect(classifyRelayError(new ApiError(403, "x"))).toBe("auth");
    expect(classifyRelayError(new ApiError(503, "x"))).toBe("transient");
    expect(classifyRelayError(new Error("socket hang up"))).toBe("transient");
    expect(classifyRelayError(undefined)).toBe("transient");
  });
});

describe("RelayBridge — session reuse (BRA-095)", () => {
  it("resumes the stored session: no registration, subscribes to the stored id", async () => {
    const r = fakeRelay();
    const registered = vi.fn();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true, onRegistered: registered });
    const res = await bridge.start(REG, { resumeSessionId: "sess_old" });
    expect(res).toEqual({ sessionId: "sess_old", resumed: true });
    expect(r.registers).toHaveLength(0);
    expect(r.subs.map(s => s.id)).toEqual(["sess_old"]);
    expect(bridge.getSessionId()).toBe("sess_old");
    expect(registered).toHaveBeenCalledTimes(1);
  });

  it("registers and reports the id for persistence when nothing is stored", async () => {
    const r = fakeRelay();
    const ids: Array<string | null> = [];
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true, onSessionId: id => ids.push(id) });
    expect(await bridge.start(REG, { resumeSessionId: null })).toEqual({ sessionId: "sess_1", resumed: false });
    expect(ids).toEqual(["sess_1"]);
  });

  it("stop() posts ended, clears the persisted id and never resumes a cleanly ended session", async () => {
    const r = fakeRelay();
    const ids: Array<string | null> = [];
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true, onSessionId: id => ids.push(id) });
    await bridge.start(REG);
    await bridge.stop();
    expect(ids).toEqual(["sess_1", null]);
    expect(r.posts.at(-1)).toEqual({ id: "sess_1", ev: { type: "status", state: "ended" } });
    expect(r.subs[0].closed).toBe(true);
  });
});

describe("RelayBridge — re-registration when the server forgets the session (BRA-095)", () => {
  it("404 on the command stream: registers a new session once, persists it, resubscribes, notifies", async () => {
    const r = fakeRelay();
    const ids: Array<string | null> = [];
    const registered = vi.fn();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true, onSessionId: id => ids.push(id), onRegistered: registered });
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.subs[0].onGone?.("404");
    await flush();
    expect(r.registers).toHaveLength(1);
    expect(bridge.getSessionId()).toBe("sess_1");
    expect(ids).toEqual(["sess_1"]);
    expect(r.subs.map(s => s.id)).toEqual(["sess_old", "sess_1"]);
    expect(r.subs[0].closed).toBe(true);
    expect(registered).toHaveBeenCalledTimes(2);
  });

  it("`done` (session ended server-side, e.g. phone kill) also re-registers", async () => {
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true });
    await bridge.start(REG);
    r.subs[0].onGone?.("done");
    await flush();
    expect(bridge.getSessionId()).toBe("sess_2");
  });

  it("a duplicate gone signal while recovering registers only once", async () => {
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true });
    await bridge.start(REG);
    r.subs[0].onGone?.("404");
    r.subs[0].onGone?.("404");
    await flush();
    expect(r.registers).toHaveLength(2); // initial + exactly one recovery
  });

  it("a 404 when posting an event triggers recovery; the failed event is dropped, later ones go to the new session", async () => {
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true });
    await bridge.start(REG);
    r.failPostsWith(new ApiError(404, "Session not found"));
    await bridge.emitAgentTurn("lost");
    r.failPostsWith(null);
    await flush();
    expect(bridge.getSessionId()).toBe("sess_2");
    await bridge.emitAgentTurn("kept");
    expect(r.posts.map(p => [p.id, p.ev.type])).toEqual([["sess_2", "agent-turn"]]);
  });

  it("auth and transient failures never register a new session", async () => {
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true });
    await bridge.start(REG);
    for (const e of [new ApiError(401, "x"), new ApiError(503, "x"), new Error("net")]) {
      r.failPostsWith(e);
      await bridge.emitAgentTurn("x");
    }
    await flush();
    expect(r.registers).toHaveLength(1);
    expect(bridge.getSessionId()).toBe("sess_1");
  });

  it("without `recover` (spawn --bridge) a gone session is left alone", async () => {
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers);
    await bridge.start(REG);
    r.subs[0].onGone?.("done");
    await flush();
    expect(r.registers).toHaveLength(1);
    expect(bridge.getSessionId()).toBe("sess_1");
  });

  it("a failed recovery retries with backoff 30 s → 60 s and stops when the bridge stops", async () => {
    vi.useFakeTimers();
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers, { recover: true });
    await bridge.start(REG);
    // Next two registrations fail, the third succeeds.
    const original = r.transport.register;
    let fails = 2;
    r.transport.register = async (reg) => { if (fails-- > 0) { r.registers.push(reg); throw new ApiError(503, "down"); } return original(reg); };
    r.subs[0].onGone?.("404");
    await vi.advanceTimersByTimeAsync(0);
    expect(r.registers).toHaveLength(2); // initial + first failed attempt
    await vi.advanceTimersByTimeAsync(29_000);
    expect(r.registers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000); // t=30 s: second attempt (fails)
    expect(r.registers).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(r.registers).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1_000); // t=90 s: third attempt succeeds
    expect(bridge.getSessionId()).toBe("sess_2");

    // A stopped bridge never recovers.
    const r2 = fakeRelay();
    const b2 = new RelayBridge(r2.transport, noopHandlers, { recover: true });
    await b2.start(REG);
    r2.transport.register = async () => { throw new ApiError(503, "down"); };
    r2.subs[0].onGone?.("404");
    await vi.advanceTimersByTimeAsync(0);
    await b2.stop();
    const before = r2.registers.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(r2.registers).toHaveLength(before);
  });
});
