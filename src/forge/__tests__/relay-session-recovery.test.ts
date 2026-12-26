import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayBridge, type RelayTransport, type SessionGone, type SubscribeOptions } from "../relay-bridge";
import { ApiError } from "../client";
import { classifyRelayError } from "../relay-session";
import type { SessionEventInput, SessionRegistration } from "../relay-protocol";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const REG: SessionRegistration = { surface: "cli", label: "Braavo chat · test" };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

/** Fake relay: hands out sess_1, sess_2…; remembers each subscription so a test can say "the server forgot it". */
function fakeRelay() {
  let n = 0;
  const registers: number[] = []; // fake-clock time of every register attempt
  const posts: Array<{ id: string; ev: SessionEventInput }> = [];
  const subs: Array<{ id: string; onCmd: (raw: unknown) => void; opts: SubscribeOptions; closed: boolean }> = [];
  let postError: unknown = null;
  let registerHook: (() => Promise<void>) | null = null;
  const transport: RelayTransport = {
    async register() {
      registers.push(Date.now());
      if (registerHook) await registerHook();
      n += 1;
      return { sessionId: `sess_${n}` };
    },
    async postEvent(id, ev) {
      if (postError) throw postError;
      posts.push({ id, ev });
    },
    subscribeCommands(id, onCmd, opts = {}) {
      const sub = { id, onCmd, opts, closed: false };
      subs.push(sub);
      return () => { sub.closed = true; };
    },
  };
  return {
    transport, registers, posts, subs,
    gone: (why: SessionGone, i = subs.length - 1) => subs[i].opts.onGone?.(why),
    failPostsWith: (e: unknown) => { postError = e; },
    onRegister: (hook: (() => Promise<void>) | null) => { registerHook = hook; },
  };
}

const noopHandlers = { onSteer() {}, async onApprove() {}, async onReject() {}, async onKill() {} };
const daemon = (r: ReturnType<typeof fakeRelay>, options: ConstructorParameters<typeof RelayBridge>[2] = {}) =>
  new RelayBridge(r.transport, noopHandlers, { recover: true, ...options });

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

describe("RelayBridge: session reuse (BRA-095)", () => {
  it("a clock set back does not hold up the new registration", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG);
    vi.setSystemTime(Date.now() - 3_600_000);
    r.gone("404");
    await tick(61_000);
    expect(r.registers).toHaveLength(2);
    await bridge.stop();
  });

  it("resumes the stored session after the stored cursor: no registration", async () => {
    const r = fakeRelay();
    const registered = vi.fn();
    const bridge = daemon(r, { onRegistered: registered });
    expect(await bridge.start(REG, { resumeSessionId: "sess_old", resumeAfterSeq: 12 })).toEqual({ sessionId: "sess_old", resumed: true });
    expect(r.registers).toHaveLength(0);
    expect(r.subs.map(s => [s.id, s.opts.afterSeq])).toEqual([["sess_old", 12]]);
    expect(registered).toHaveBeenCalledTimes(1);
  });

  it("registers and reports the id for persistence when nothing is stored", async () => {
    const r = fakeRelay();
    const ids: Array<string | null> = [];
    const bridge = daemon(r, { onSessionId: id => ids.push(id) });
    expect(await bridge.start(REG, { resumeSessionId: null })).toEqual({ sessionId: "sess_1", resumed: false });
    expect(ids).toEqual(["sess_1"]);
    expect(r.subs[0].opts.afterSeq).toBe(0);
  });

  it("reports every delivered command seq (so the next resume skips it)", async () => {
    const r = fakeRelay();
    const seen: Array<[string, number]> = [];
    const bridge = daemon(r, { onCommandSeq: (id, seq) => seen.push([id, seq]) });
    await bridge.start(REG, { resumeSessionId: "sess_old", resumeAfterSeq: 4 });
    r.subs[0].opts.onSeq?.(5);
    r.subs[0].opts.onSeq?.(6);
    expect(seen).toEqual([["sess_old", 5], ["sess_old", 6]]);
  });

  it("stop() posts ended, clears the persisted id and never resumes a cleanly ended session", async () => {
    const r = fakeRelay();
    const ids: Array<string | null> = [];
    const bridge = daemon(r, { onSessionId: id => ids.push(id) });
    await bridge.start(REG);
    await bridge.stop();
    expect(ids).toEqual(["sess_1", null]);
    expect(r.posts.at(-1)).toEqual({ id: "sess_1", ev: { type: "status", state: "ended" } });
    expect(r.subs[0].closed).toBe(true);
  });
});

describe("RelayBridge: re-registration when the server forgets the session (BRA-095)", () => {
  it("404 on a resumed session: registers once, persists the new id, restarts the cursor, notifies", async () => {
    const r = fakeRelay();
    const ids: Array<string | null> = [];
    const registered = vi.fn();
    const bridge = daemon(r, { onSessionId: id => ids.push(id), onRegistered: registered });
    await bridge.start(REG, { resumeSessionId: "sess_old", resumeAfterSeq: 9 });
    r.gone("404");
    await tick();
    expect(r.registers).toHaveLength(1);
    expect(bridge.getSessionId()).toBe("sess_1");
    expect(ids).toEqual(["sess_1"]);
    expect(r.subs.map(s => [s.id, s.opts.afterSeq])).toEqual([["sess_old", 9], ["sess_1", 0]]);
    expect(r.subs[0].closed).toBe(true);
    expect(registered).toHaveBeenCalledTimes(2);
  });

  it("a session registered again in the middle of a turn is told that turn (MOB-07)", async () => {
    const r = fakeRelay();
    const bridge: RelayBridge = daemon(r, { receipts: true, onRegistered: () => bridge.emitTurn("chat-1") });
    await bridge.start(REG);
    await tick();
    r.gone("404");
    await tick(60_000);
    const turns = () => r.posts.filter(p => p.ev.type === "turn").map(p => [p.id, (p.ev as { turnId: string | null }).turnId]);
    expect(turns()).toEqual([["sess_1", "chat-1"], ["sess_2", "chat-1"]]);
    // Within one session the same turn is still said once.
    bridge.emitTurn("chat-1");
    await tick();
    expect(turns()).toHaveLength(2);
  });

  it("`done` (session ended server-side, e.g. phone kill) also re-registers", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.gone("done");
    await tick();
    expect(bridge.getSessionId()).toBe("sess_1");
  });

  it("a second gone signal while a registration is in flight registers only once", async () => {
    const r = fakeRelay();
    let release!: () => void;
    r.onRegister(() => new Promise<void>(res => { release = res; }));
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" }).catch(() => {});
    r.gone("404");
    await tick();
    r.gone("404"); // stale duplicate from the same stream
    await tick();
    expect(r.registers).toHaveLength(1);
    release();
    await tick();
    expect(r.registers).toHaveLength(1);
    expect(bridge.getSessionId()).toBe("sess_1");
  });

  it("a 404 when posting an event triggers recovery; the failed event is dropped, later ones go to the new session", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.failPostsWith(new ApiError(404, "Session not found"));
    await bridge.emitAgentTurn("lost");
    r.failPostsWith(null);
    await tick();
    expect(bridge.getSessionId()).toBe("sess_1");
    await bridge.emitAgentTurn("kept");
    expect(r.posts.map(p => [p.id, p.ev.type])).toEqual([["sess_1", "agent-turn"]]);
  });

  it("transient post failures and auth failures never register a new session", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    for (const e of [new ApiError(401, "x"), new ApiError(503, "x"), new Error("net")]) {
      r.failPostsWith(e);
      await bridge.emitAgentTurn("x");
    }
    await tick(600_000);
    expect(r.registers).toHaveLength(0);
    expect(bridge.getSessionId()).toBe("sess_old");
  });

  it("without `recover` (spawn --bridge) a gone session is left alone", async () => {
    const r = fakeRelay();
    const bridge = new RelayBridge(r.transport, noopHandlers);
    await bridge.start(REG);
    r.gone("done");
    await tick(600_000);
    expect(r.registers).toHaveLength(1);
    expect(bridge.getSessionId()).toBe("sess_1");
  });
});

describe("RelayBridge: auth failures keep the session (decision table: auth → retry)", () => {
  it("re-subscribes (never registers) after 30 s, then 60 s, from the saved cursor; a delivered command resets the backoff", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old", resumeAfterSeq: 5 });
    r.gone("auth");
    await tick(29_999);
    expect(r.subs).toHaveLength(1);
    await tick(1);
    expect(r.subs).toHaveLength(2);
    expect(r.subs[1].id).toBe("sess_old");
    expect(r.subs[1].opts.afterSeq).toBe(5);
    r.gone("auth");
    await tick(59_999);
    expect(r.subs).toHaveLength(2);
    await tick(1);
    expect(r.subs).toHaveLength(3);
    r.subs[2].opts.onSeq?.(6); // the stream works again
    r.gone("auth");
    await tick(30_000);
    expect(r.subs).toHaveLength(4);
    expect(r.subs[3].opts.afterSeq).toBe(6);
    expect(r.registers).toHaveLength(0);
  });
});

describe("RelayBridge: bounded, non-stormy recovery", () => {
  it("a `done` storm backs off 30 → 60 → 120 s; a healthy session resets it", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG); // t=0 register #1
    for (const [i, wait] of [[2, 30], [3, 60], [4, 120]] as const) {
      r.gone("done");
      await tick(wait * 1000 - 1);
      expect(r.registers).toHaveLength(i - 1);
      await tick(1);
      expect(r.registers).toHaveLength(i);
    }
    await tick(5 * 60_000); // the session lives well past the 2-minute storm window
    r.gone("done"); // e.g. a phone kill: replaced at once
    await tick();
    expect(r.registers).toHaveLength(5);
    r.gone("done"); // ended again right away: the storm counter starts over at 30 s
    await tick(29_999);
    expect(r.registers).toHaveLength(5);
    await tick(1);
    expect(r.registers).toHaveLength(6);
  });

  it("any non-404 refusal (`transient`) keeps the session and re-subscribes, never registers", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old", resumeAfterSeq: 2 });
    r.gone("transient");
    await tick(30_000);
    expect(r.subs).toHaveLength(2);
    expect(r.subs[1]).toMatchObject({ id: "sess_old", opts: { afterSeq: 2 } });
    expect(r.registers).toHaveLength(0);
  });

  it("a pending re-subscribe is dropped when the session is replaced meanwhile (a stale timer must not block the next retry)", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.gone("auth"); // re-subscribe timer armed (30 s)
    r.failPostsWith(new ApiError(404, "Session not found"));
    await bridge.emitAgentTurn("x"); // a 404 on post: the session is replaced at once
    r.failPostsWith(null);
    await tick();
    expect(bridge.getSessionId()).toBe("sess_1");
    r.gone("auth"); // the NEW session hits an auth problem: its retry must be scheduled, not skipped
    await tick(30_000);
    expect(r.subs.filter(s => s.id === "sess_1")).toHaveLength(2);
    expect(r.subs.filter(s => s.id === "sess_old")).toHaveLength(1); // the obsolete timer never re-subscribed the old session
  });

  it("the auth backoff starts over after the stream stayed healthy for 5 minutes", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.gone("auth");
    await tick(30_000); // re-subscribed (attempt 1)
    r.gone("auth");
    await tick(60_000); // re-subscribed (attempt 2): delay is now 60 s
    expect(r.subs).toHaveLength(3);
    await tick(6 * 60_000); // healthy, but silent
    r.gone("auth");
    await tick(29_999);
    expect(r.subs).toHaveLength(3);
    await tick(1); // back to 30 s, not 120 s
    expect(r.subs).toHaveLength(4);
  });

  it("a failed registration retries after 30, 60, 120, 240, then every 300 s", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.onRegister(async () => { throw new ApiError(503, "down"); });
    r.gone("404");
    await tick(); // attempt 1 at t=0
    for (const wait of [30, 60, 120, 240, 300, 300]) {
      const before = r.registers.length;
      await tick(wait * 1000 - 1);
      expect(r.registers).toHaveLength(before);
      await tick(1);
      expect(r.registers).toHaveLength(before + 1);
    }
  });

  it("start() after a failed recovery resets it: the new generation can recover again", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.onRegister(async () => { throw new ApiError(503, "down"); });
    r.gone("404");
    await tick(); // recovery 1 failed, retry timer armed
    r.onRegister(null);
    await bridge.start(REG, { resumeSessionId: "sess_other" }); // e.g. the daemon's connect() ran again
    r.gone("404");
    await tick();
    expect(bridge.getSessionId()).toBe("sess_1");
  });

  it("stop() cancels a recovery in flight: the late registration is ended, nothing is resumed", async () => {
    const r = fakeRelay();
    let release!: () => void;
    const ids: Array<string | null> = [];
    const bridge = daemon(r, { onSessionId: id => ids.push(id) });
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.onRegister(() => new Promise<void>(res => { release = res; }));
    r.gone("404");
    await tick();
    await bridge.stop();
    release();
    await tick();
    expect(bridge.getSessionId()).toBeNull();
    expect(r.posts.at(-1)).toEqual({ id: "sess_1", ev: { type: "status", state: "ended" } });
    expect(ids).toEqual([null]); // never persisted the stale session
  });

  it("stop() cancels a scheduled retry", async () => {
    const r = fakeRelay();
    const bridge = daemon(r);
    await bridge.start(REG, { resumeSessionId: "sess_old" });
    r.onRegister(async () => { throw new ApiError(503, "down"); });
    r.gone("404");
    await tick();
    const before = r.registers.length;
    await bridge.stop();
    await tick(3_600_000);
    expect(r.registers).toHaveLength(before);
  });
});
