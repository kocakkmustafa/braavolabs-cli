/**
 * ONY-15: the CLI's sealed relay session against a stand-in for the relay that
 * keeps the server's contract (routes, buffer, seq, sealed-peers) and can also
 * misbehave. The phone is the phone app's own engine (relay-sealed-phone.ts).
 * The same path against the real server: platform relay-sealed-cli.db.test.ts.
 */
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, join as join_ } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiExecutorRequest, executorKeyStore } from "../../daemon/executor-key-store";
import { executorStub, tenantId, token, userId, type ExecutorStub } from "../../daemon/__tests__/executor-stub";
import { memorySecrets } from "../../test-support/memory-secrets";
import type { Config } from "../config";
import { RelayBridge, type BridgeHandlers } from "../relay-bridge";
import { RelayPhones } from "../relay-phones";
import {
  APPROVAL_PLACEHOLDER, bindingStatement, commandContext, derive, eventAuthContext, eventDigest, eventMac, fingerprint, fromB64u, open,
  parseSealed, seal, toB64u, verifyBinding, wrapContext, wrapFor, type SealedFrame, type SealedKeyFrame, type SealedPeer,
} from "../relay-sealed-core";
import { KEY_FRAME_EVERY_EVENTS, PEERS_EVERY_MS } from "../relay-sealed-host";
import { nodeSealedCrypto as c } from "../relay-sealed-node";
import { openSealedRelay, openSealedRelayWhenReachable, relayPhonesCommand } from "../relay-sealed-setup";
import { SealedHost } from "../relay-sealed-host.js";
import { sealedRelayEnabled, sealTransport } from "../relay-sealed-transport";
import { createRelayTransport } from "../relay-transport";
import { makeSpawnBridgeHandlers } from "../spawn";
import { RunTurns } from "../spawn-turns";
import { SealedPhone, type ShownEvent } from "./relay-sealed-phone";

const vectors = JSON.parse(readFileSync(join(__dirname, "fixtures/sealed-v1.json"), "utf8"));

function identity(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  return {
    kid, publicKey: "04" + Buffer.from(x!, "base64url").toString("hex") + Buffer.from(y!, "base64url").toString("hex"),
    sign: vi.fn(async (s: string) => sign("sha256", Buffer.from(s), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")),
  };
}
const identityOf = identity;
type Identity = ReturnType<typeof identity>;

const COMPUTER = randomUUID();
const phoneKid = () => `phone.${randomUUID()}.${randomUUID()}`;
const wait = async (ok: () => boolean) => { await vi.waitFor(() => { if (!ok()) throw new Error("not yet"); }, { timeout: 3000, interval: 5 }); };

/** The relay: stores and forwards. `events` is what a curious operator can read. */
class Relay {
  sessionId = `sess_${randomUUID()}`;
  events: any[] = [];
  commands: any[] = [];
  phones: SealedPeer[] = [];
  registered: any[] = [];
  sealing = true;
  peersStatus = 200;
  failEvents = 0;
  /** A server from before the lasting key answers without `you`. */
  old = false;
  /** A server whose answer does not name its own time. */
  timeless = false;
  /** Status per coming post; then 202. */
  refuse: number[] = [];
  looks = 0;
  /** Runs before the phone list is answered. */
  onLook: (() => void | Promise<void>) | undefined;
  onEvent: ((e: any) => void) | undefined;
  private readers = new Set<(chunk: string) => void>();
  constructor(readonly hostKid: string) {}

  fetch = async (url: string, init: any = {}): Promise<any> => {
    const json = (status: number, body: unknown) => ({ status, ok: status < 300, statusText: String(status), headers: new Headers(), json: async () => body });
    const at = new URL(url);
    if (init.method === "POST" && at.pathname.endsWith("/relay/sessions")) {
      this.registered.push(JSON.parse(init.body));
      return json(201, { sessionId: this.sessionId, ...(this.sealing ? { sealed: true } : {}) });
    }
    if (at.pathname.endsWith("/sealed-peers")) {
      this.looks++;
      await this.onLook?.();
      return json(this.peersStatus, { host: { kid: this.hostKid }, phones: this.phones, ...(this.old ? {} : { you: null }), ...(this.timeless ? {} : { now: new Date().toISOString() }) });
    }
    if (at.pathname.endsWith("/events") && this.refuse.length) {
      const status = this.refuse.shift()!;
      if (status !== 202) return json(status, { error: "refused", code: "SEALED_READERS_CHANGED" });
    }
    if (at.pathname.endsWith("/events") && this.failEvents > 0) { this.failEvents--; return json(503, { error: "busy" }); }
    if (at.pathname.endsWith("/events")) { this.push(JSON.parse(init.body)); return json(202, { success: true }); }
    if (at.pathname.endsWith("/commands") && !init.method?.match(/POST/)) {
      expect(at.searchParams.get("include")).toBe("sealed");
      const relay = this;
      let send!: (s: string) => void;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          send = s => controller.enqueue(new TextEncoder().encode(s));
          relay.readers.add(send);
          for (const cmd of relay.commands) send(relay.frame(cmd));
          init.signal?.addEventListener("abort", () => { relay.readers.delete(send); try { controller.close(); } catch { /* closed */ } });
        },
      });
      return { status: 200, ok: true, headers: new Headers(), body };
    }
    throw new Error("unexpected request " + url);
  };
  push(e: any) {
    const stored = { ...e, sessionId: this.sessionId, seq: this.events.length + 1, ts: new Date().toISOString() };
    this.events.push(stored);
    this.onEvent?.(stored);
  }
  private frame = (cmd: any) => `id: ${cmd.seq}\ndata: ${JSON.stringify(cmd)}\n\n`;
  command(cmd: any) {
    const stored = { ...cmd, sessionId: this.sessionId, seq: this.commands.length + 1, ts: new Date().toISOString() };
    this.commands.push(stored);
    for (const send of this.readers) send(this.frame(stored));
  }
}

function phoneOn(relay: Relay, me: Identity, host: SealedPeer) {
  const shown: ShownEvent[] = [];
  const phone = new SealedPhone({ sessionId: relay.sessionId, crypto: c, me, host, onEvents: e => { shown.push(...e); }, post: async f => relay.command(f) });
  const read = async (events = relay.events) => { for (const e of events) await phone.receive(e); };
  return { phone, shown, read, texts: () => shown.map(s => s.event.summary ?? s.event.dialogText) };
}

describe("fixed vectors of the platform contract", () => {
  const pair = (seedHex: string) => {
    const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(seedHex, "hex")]), format: "der", type: "pkcs8" });
    const pub = createPublicKey(privateKey).export({ format: "jwk" }).x!;
    return { pub, shared: (theirs: string) => new Uint8Array(diffieHellman({ privateKey, publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: theirs }, format: "jwk" }) })) };
  };
  const host = pair(vectors.hostAgreementSeedHex);
  const phone = pair(vectors.phoneAgreementSeedHex);
  const { sessionId: S, epoch: E, hostKeyId: H, phoneKeyId: P } = vectors;
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  const content = Buffer.from(vectors.contentKeyHex, "hex");

  it("derives the same keys and seals the same bytes", () => {
    const shared = host.shared(phone.pub);
    expect(shared).toEqual(phone.shared(host.pub));
    const kek = derive(c, shared, S, wrapContext(E, H, P));
    expect(hex(kek)).toBe(vectors.kekHex);
    expect(hex(derive(c, shared, S, commandContext(E, P, H)))).toBe(vectors.commandKdfHex);
    expect(wrapFor(c, kek, content, E, H, P, Buffer.alloc(12, 4))).toEqual(vectors.hostKeyFrame.wraps[0]);
    expect(seal(c, Buffer.from(vectors.commandKdfHex, "hex"), S, "commands", E, P, 1, vectors.command, Buffer.alloc(12, 6))).toEqual(vectors.commandFrame);
    const v = vectors.authenticatedEvent;
    const auth = derive(c, shared, S, eventAuthContext(E, H, P));
    expect(hex(auth)).toBe(v.eventMacHkdfHex);
    const p = JSON.stringify(v.inner);
    const digest = eventDigest(c, S, E, H, 2, p);
    expect(toB64u(digest)).toBe(v.digest);
    expect(eventMac(c, auth, digest)).toBe(v.mac);
    expect(seal(c, content, S, "events", E, H, 2, { p, m: { [P]: v.mac } }, Buffer.alloc(12, 7))).toEqual(v.frame);
    expect(open(c, content, S, "events", v.frame as SealedFrame)).toEqual({ p, m: { [P]: v.mac } });
  });

  it("verifies both bindings and refuses anything else", () => {
    expect(verifyBinding(c, vectors.hostIdentityHex, vectors.hostKeyFrame as SealedKeyFrame, S)).toBe(true);
    expect(verifyBinding(c, vectors.hostIdentityHex, vectors.hostKeyFrame as SealedKeyFrame, S + "x")).toBe(false);
    expect(verifyBinding(c, vectors.hostIdentityHex, vectors.phoneKeyFrame as SealedKeyFrame, S)).toBe(false);
    expect(parseSealed({ ...vectors.eventFrame, sessionId: S, seq: 1, ts: "x" })).toEqual(vectors.eventFrame);
    for (const bad of [{ summary: "x" }, { v: 2 }, { ctr: 0 }, { nonce: "AAAA" }]) expect(parseSealed({ ...vectors.eventFrame, ...bad })).toBeNull();
    expect(() => fromB64u("AB")).toThrow(); // not canonical
  });
});

describe("a sealed session of the CLI", () => {
  let host: Identity, a: Identity, b: Identity, relay: Relay, allow: Map<string, string>, asked: string[], bridge: RelayBridge;
  let handlers: { [K in keyof BridgeHandlers]-?: ReturnType<typeof vi.fn> };
  const cfg = (): Config => ({ apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() });

  beforeEach(() => {
    host = identity(`executor.${COMPUTER}.hk1`);
    a = identity(phoneKid());
    b = identity(phoneKid());
    relay = new Relay(host.kid);
    relay.phones = [a, b].map(({ kid, publicKey }) => ({ kid, publicKey }));
    allow = new Map([[a.kid, a.publicKey], [b.kid, b.publicKey]]);
    asked = [];
    handlers = { onSteer: vi.fn(), onApprove: vi.fn(async () => {}), onReject: vi.fn(async () => {}), onKill: vi.fn(async () => {}), currentTurnId: vi.fn(() => null) };
    const config = cfg();
    const transport = sealTransport(createRelayTransport({ cfg: config, fetchImpl: relay.fetch, sealed: true }), {
      cfg: config, fetchImpl: relay.fetch, identity: { computerId: COMPUTER, keyId: "hk1", sign: host.sign },
      allowed: kid => allow.get(kid), onUnknownPhone: p => { asked.push(p.kid); },
    });
    bridge = new RelayBridge(transport, handlers as unknown as BridgeHandlers);
  });
  afterEach(async () => { await bridge.stop(); vi.useRealTimers(); });

  const begin = async () => { await bridge.start({ surface: "cli", label: "Private label", cwd: "/private/folder" }); await wait(() => relay.events.length > 0); };
  const join = async (me: Identity) => {
    const p = phoneOn(relay, me, host);
    await p.read();
    await wait(() => relay.events.some(e => e.type === "sealed-key" && e.wraps.some((w: any) => w.keyId === me.kid)));
    await p.read();
    expect(p.phone.getState()).toBe("open");
    return p;
  };
  const visible = () => JSON.stringify([relay.registered, relay.events, relay.commands]);

  it("whole path: text, approval and message pass, and the relay sees none of it", async () => {
    await begin();
    const phone = await join(a);
    relay.onEvent = e => { void phone.phone.receive(e); };
    await bridge.emitAgentTurn("Private plan alpha");
    await bridge.emitApprovalRequest("act-1", "shell.exec", "Private: run the billing export?");
    await wait(() => phone.shown.length === 2);
    expect(phone.texts()).toEqual(["Private plan alpha", "Private: run the billing export?"]);
    const clear = relay.events.at(-1);
    expect(clear).toMatchObject({ type: "approval-request", actionId: "act-1", kind: "shell.exec", dialogText: APPROVAL_PLACEHOLDER });
    expect(phone.phone.dialog(clear)).toBe("Private: run the billing export?");

    await phone.phone.steer({ message: "Private answer beta" });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    expect(handlers.onSteer).toHaveBeenCalledWith("Private answer beta", { stillAllowed: expect.any(Function) });
    await phone.phone.approve("act-1");
    await new Promise(r => setTimeout(r, 30));
    expect(handlers.onApprove).not.toHaveBeenCalled(); // the server has not recorded it yet
    relay.command({ type: "approve", actionId: "act-1" });
    await wait(() => handlers.onApprove.mock.calls.length === 1);
    expect(handlers.onApprove).toHaveBeenCalledWith("act-1");
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
    expect(visible()).not.toMatch(/Private|private/);
    expect(relay.registered).toEqual([{ surface: "cli", sealed: { computerId: COMPUTER, keyId: "hk1" } }]);
    expect(a.sign).toHaveBeenCalledTimes(1);
  });

  it("a readable message or a readable yes made up by the relay does nothing; a readable no still counts", async () => {
    await begin();
    await join(a);
    await bridge.emitApprovalRequest("act-1", "shell.exec", "rm -rf build?");
    relay.command({ type: "steer", message: "do evil" });
    relay.command({ type: "approve", actionId: "act-1" });
    relay.command({ type: "reject", actionId: "act-2" });
    await wait(() => handlers.onReject.mock.calls.length === 1);
    expect(handlers.onSteer).not.toHaveBeenCalled();
    expect(handlers.onApprove).not.toHaveBeenCalled();
  });

  it("a phone the server invents or swaps is never let in; the owner is asked, and a yes on the computer lets it in", async () => {
    allow.delete(b.kid);
    const swapped = identity(a.kid);
    relay.phones = [{ kid: a.kid, publicKey: swapped.publicKey }, { kid: b.kid, publicKey: b.publicKey }];
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    expect(asked).toEqual([a.kid, b.kid]);
    for (const p of [swapped, b]) await phoneOn(relay, p, host).read();
    await bridge.emitAgentTurn("only for allowed phones");
    expect(relay.events.filter(e => e.type === "sealed-key").every(e => e.wraps.length === 0)).toBe(true);
    // Later the owner allows b; the event from before arrives once the computer vouches for it.
    const late = phoneOn(relay, b, host);
    await late.read();
    allow.set(b.kid, b.publicKey);
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await wait(() => relay.events.some(e => e.type === "sealed-key" && e.wraps.length === 1));
    await wait(() => relay.events.at(-1).type === "sealed");
    await late.read();
    expect(late.texts()).toEqual(["only for allowed phones"]);
    expect(asked).toEqual([a.kid, b.kid]);
  });

  it("a phone that left and is paired again is asked about again, one that stayed is not", async () => {
    allow.clear();
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    const look = async (...phones: Identity[]) => {
      relay.phones = phones.map(({ kid, publicKey }) => ({ kid, publicKey }));
      vi.advanceTimersByTime(PEERS_EVERY_MS);
      await new Promise(r => setTimeout(r, 30));
    };
    expect(asked).toEqual([a.kid, b.kid]);
    await look(a);
    expect(asked).toEqual([a.kid, b.kid]);
    await look(a, b);
    expect(asked).toEqual([a.kid, b.kid, b.kid]);
    await look(a, b);
    expect(asked).toHaveLength(3);
  });

  it("a sibling phone cannot speak as the computer", async () => {
    await begin();
    const phone = await join(a);
    const spy = await join(b);
    await phone.read();
    const at = (spy.phone as any).at;
    const forge = (ctr: number, inner: unknown, m: Record<string, string>) =>
      seal(c, at.content, relay.sessionId, "events", at.epoch, host.kid, ctr, { p: JSON.stringify(inner), m });
    const p = JSON.stringify({ type: "approval-dialog", actionId: "act-9", kind: "shell.exec", dialogText: "harmless" });
    const own = eventMac(c, at.mine.authKey, eventDigest(c, relay.sessionId, at.epoch, host.kid, 900, p));
    await phone.phone.receive(forge(900, JSON.parse(p), { [a.kid]: own }));
    await phone.phone.receive(forge(901, { type: "agent-turn", summary: "forged" }, {}));
    expect(phone.shown).toEqual([]);
    expect(phone.phone.dialog({ actionId: "act-9", kind: "shell.exec", dialogText: APPROVAL_PLACEHOLDER })).toBeNull();
    relay.onEvent = e => { void phone.phone.receive(e); };
    await bridge.emitAgentTurn("real");
    await wait(() => phone.shown.length === 1);
    expect(phone.texts()).toEqual(["real"]);
  });

  it("a phone taken away gets nothing more and cannot write any more", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    const gone = await join(a);
    const stays = await join(b);
    relay.phones = relay.phones.filter(p => p.kid !== a.kid);
    const before = relay.events.length;
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await wait(() => relay.events.length > before);
    await stays.read();
    expect(b.sign).toHaveBeenCalledTimes(2); // the lasting key asks for no tap
    await wait(() => relay.events.some((e, i) => i > before && e.wraps?.length === 1));
    await bridge.emitAgentTurn("after the revocation");
    await gone.read(); await stays.read();
    expect(gone.texts()).toEqual([]);
    expect(stays.texts()).toEqual(["after the revocation"]);
    await gone.phone.steer({ message: "still here?" }).catch(() => undefined);
    await stays.phone.steer({ message: "yes" });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    expect(handlers.onSteer).toHaveBeenCalledWith("yes", { stillAllowed: expect.any(Function) });
  });

  it("a restarted phone joins again in the same epoch; its old commands cannot be replayed", async () => {
    await begin();
    const first = await join(a);
    await first.phone.steer({ message: "one" });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    const old = [...relay.commands];
    const epoch = relay.events[0].epoch;
    const again = phoneOn(relay, a, host);
    const wraps = relay.events.filter(e => e.type === "sealed-key").length;
    await again.read();
    await wait(() => relay.events.filter(e => e.type === "sealed-key").length > wraps);
    await again.read();
    expect(again.phone.getState()).toBe("open");
    for (const cmd of old) relay.command(cmd); // old announcement and old message once more
    await again.phone.steer({ message: "two" });
    await wait(() => handlers.onSteer.mock.calls.length === 2);
    expect(handlers.onSteer.mock.calls.map(x => x[0])).toEqual(["one", "two"]);
    expect(relay.events.filter(e => e.type === "sealed-key").every(e => e.epoch === epoch)).toBe(true);
  });

  it("another computer key is not trusted by the phone, and no announcement is signed for it", async () => {
    await begin();
    const phone = phoneOn(relay, a, { kid: host.kid, publicKey: identity("x").publicKey });
    await phone.read();
    expect(phone.phone.getState()).toBe("waiting");
    expect(a.sign).not.toHaveBeenCalled();
  });

  it("a yes needs the same text: a second text for one action closes it, on the phone and on the computer", async () => {
    await begin();
    const phone = await join(a);
    await bridge.emitApprovalRequest("act-1", "shell.exec", "first text");
    await phone.read();
    await phone.phone.approve("act-1");
    relay.commands.pop(); // keep the sealed yes back
    const held = parseSealed((relay as any).commands.at(-1));
    expect(held?.type).toBe("sealed-key");
    await bridge.emitApprovalRequest("act-1", "shell.exec", "second text");
    await phone.read();
    expect(phone.phone.dialog(relay.events.at(-1))).toBeNull();
    await expect(phone.phone.approve("act-1")).rejects.toThrow();
    relay.command({ type: "approve", actionId: "act-1" });
    await new Promise(r => setTimeout(r, 30));
    expect(handlers.onApprove).not.toHaveBeenCalled();
  });

  it("the key frame comes back often enough to stay in the relay's buffer", async () => {
    await begin();
    for (let i = 0; i < KEY_FRAME_EVERY_EVENTS + 1; i++) await bridge.emitAgentTurn(`e${i}`);
    expect(relay.events.filter(e => e.type === "sealed-key")).toHaveLength(2);
  });

  it("no readable fallback: a server without sealing refuses the start, and a dead computer key ends the session", async () => {
    relay.sealing = false;
    await expect(bridge.start({ surface: "cli" })).rejects.toThrow("cannot seal");
    expect(relay.events).toEqual([expect.objectContaining({ type: "status", state: "ended" })]);
    relay.sealing = true;
    relay.events = [];
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    relay.peersStatus = 409;
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await new Promise(r => setTimeout(r, 30));
    const n = relay.events.length;
    await bridge.emitAgentTurn("nobody may see this");
    expect(relay.events).toHaveLength(n);
    relay.command({ type: "kill" });
    relay.command({ type: "reject", actionId: "act-1" });
    relay.command({ type: "approve", actionId: "act-1" });
    await wait(() => handlers.onKill.mock.calls.length === 1 && handlers.onReject.mock.calls.length === 1);
    expect(handlers.onApprove).not.toHaveBeenCalled();
  });

  it("Stop arrives while the first key frame cannot be posted; sealing starts when the relay answers again", async () => {
    relay.failEvents = 1;
    await bridge.start({ surface: "cli" });
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
    expect(relay.events).toEqual([]);
    await wait(() => relay.events.length > 0);
    const phone = await join(a);
    await bridge.emitAgentTurn("late but sealed");
    await phone.read();
    expect(phone.texts()).toEqual(["late but sealed"]);
    expect(handlers.onKill).toHaveBeenCalledTimes(1);
  });

  it("a phone the owner removes here is out at once, even while the phone list cannot be read, and is asked about again", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    const gone = await join(a);
    const epoch = relay.events[0].epoch;
    relay.peersStatus = 503;
    allow.delete(a.kid);
    await bridge.emitAgentTurn("after the removal");
    expect(relay.events.at(-1).epoch).toBeGreaterThan(epoch);
    await gone.read();
    expect(gone.texts()).toEqual([]);
    expect(asked).toEqual([]);
    relay.peersStatus = 200;
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await wait(() => asked.length === 1);
    expect(asked).toEqual([a.kid]);
  });

  it("Stop still arrives when the server switched sealing off for a running session", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    relay.peersStatus = 404;
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await new Promise(r => setTimeout(r, 30));
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
  });

  it("the Yes of a phone that was removed before the server's record arrives does not count", async () => {
    await begin();
    const phone = await join(a);
    await bridge.emitApprovalRequest("act-1", "shell.exec", "run it?");
    await phone.read();
    await phone.phone.approve("act-1");
    await phone.phone.steer({ message: "marker" });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    allow.delete(a.kid);
    relay.command({ type: "approve", actionId: "act-1" });
    relay.command({ type: "reject", actionId: "act-0" });
    await wait(() => handlers.onReject.mock.calls.length === 1);
    expect(handlers.onApprove).not.toHaveBeenCalled();
  });

  it("a new epoch says the open questions again, so a phone that joins it can still answer", async () => {
    await begin();
    await join(b);
    await bridge.emitApprovalRequest("act-1", "shell.exec", "still open?");
    await bridge.emitApprovalRequest("act-2", "shell.exec", "already answered?");
    relay.command({ type: "reject", actionId: "act-2" });
    await wait(() => handlers.onReject.mock.calls.length === 1);
    const request = relay.events.find(e => e.actionId === "act-1");
    allow.delete(b.kid);
    relay.events = [];
    await bridge.emitAgentTurn("next");
    const phone = await join(a);
    await wait(() => relay.events.at(-1).type === "sealed");
    await phone.read();
    expect(phone.phone.dialog(request)).toBe("still open?");
    expect(phone.texts()).toEqual(["still open?", "next"]);
    await phone.phone.approve("act-1");
    relay.command({ type: "approve", actionId: "act-1" });
    await wait(() => handlers.onApprove.mock.calls.length === 1);
  });
});

describe("the session is bound to the lasting key of a phone", () => {
  let host: Identity, a: Identity, b: Identity, relay: Relay, allow: Map<string, string>, asked: string[], oldServer: number, bridge: RelayBridge;
  let handlers: { [K in keyof BridgeHandlers]-?: ReturnType<typeof vi.fn> };
  const pause = (ms = 30) => new Promise(r => setTimeout(r, ms));

  beforeEach(() => {
    host = identity(`executor.${COMPUTER}.hk1`);
    [a, b] = [identity(phoneKid()), identity(phoneKid())];
    relay = new Relay(host.kid);
    relay.phones = [a, b].map(({ kid, publicKey }) => ({ kid, publicKey }));
    allow = new Map([[a.kid, a.publicKey], [b.kid, b.publicKey]]);
    asked = [];
    oldServer = 0;
    handlers = { onSteer: vi.fn(), onApprove: vi.fn(async () => {}), onReject: vi.fn(async () => {}), onKill: vi.fn(async () => {}), currentTurnId: vi.fn(() => null) };
    const config: Config = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
    bridge = new RelayBridge(sealTransport(createRelayTransport({ cfg: config, fetchImpl: relay.fetch, sealed: true }), {
      cfg: config, fetchImpl: (url: string, init: any) => relay.fetch(url, init), identity: { computerId: COMPUTER, keyId: "hk1", sign: host.sign },
      allowed: kid => allow.get(kid), onUnknownPhone: p => { asked.push(p.kid); }, onOldServer: () => { oldServer++; },
    }), handlers as unknown as BridgeHandlers);
  });
  afterEach(async () => { await bridge.stop(); vi.useRealTimers(); });
  const begin = async () => { await bridge.start({ surface: "cli" }); await wait(() => relay.events.length > 0); };
  const join = async (me: Identity) => {
    const p = phoneOn(relay, me, host);
    await p.read();
    await wait(() => relay.events.some(e => e.type === "sealed-key" && e.wraps.some((w: any) => w.keyId === me.kid)));
    await p.read();
    expect(p.phone.getState()).toBe("open");
    return p;
  };
  const question = async (p: Awaited<ReturnType<typeof join>>) => {
    await bridge.emitApprovalRequest("act-1", "shell.exec", "run it?");
    await p.read();
  };
  const remove = (me: Identity) => { relay.phones = relay.phones.filter(p => p.kid !== me.kid); };

  it("a message that was under way when its phone was removed is not carried out", async () => {
    await begin();
    const [gone, stays] = [await join(a), await join(b)];
    remove(a); // the regular look is up to 30 seconds away
    await gone.phone.steer({ message: "from the lost phone" });
    await stays.phone.steer({ message: "from the other" });
    await wait(() => handlers.onSteer.mock.calls.length > 0);
    expect(handlers.onSteer.mock.calls.map(x => x[0])).toEqual(["from the other"]);
  });

  describe("a line that waits behind a write the program has not taken yet", () => {
    /** `spawn --bridge` with a program whose input takes the first line only on `release`. */
    const program = () => {
      const turns = new RunTurns({ program: "claude", dir: null });
      const writes: string[] = [];
      let release = () => {};
      const input = Object.assign(new EventEmitter(), {
        writable: true,
        write: (line: string, done: (error?: Error) => void) => { writes.push(line); if (writes.length === 1) release = () => done(); else done(); return true; },
      });
      turns.launch();
      const real = makeSpawnBridgeHandlers({ current: { stdin: input, kill: () => true } } as never, undefined, undefined, { killImpl: () => undefined } as never, undefined, turns);
      let arrived = 0;
      handlers.onSteer.mockImplementation((...args: Parameters<typeof real.onSteer>) => { arrived++; return real.onSteer(...args); });
      handlers.onKill.mockImplementation(() => real.onKill());
      return { turns, writes, release: () => release(), arrived: () => arrived };
    };
    const outcomes = (turns: RunTurns) => turns.operations.filter(op => op.kind === "steer").map(op => op.outcome);
    const twoLines = async () => {
      const run = program();
      await begin();
      const [gone, stays] = [await join(a), await join(b)];
      await stays.phone.steer({ message: "first" });
      await wait(() => run.writes.length === 1);
      await gone.phone.steer({ message: "waits" });
      await stays.phone.steer({ message: "last" });
      await wait(() => run.arrived() === 3);
      return run;
    };

    it("is not written after its phone was removed on the server or on this computer; the other phone's line is", async () => {
      for (const drop of [() => remove(a), () => { allow.delete(a.kid); }]) {
        const run = await twoLines();
        drop();
        run.release();
        await wait(() => outcomes(run.turns).length === 3);
        expect(run.writes).toEqual(["first\n", "last\n"]);
        expect(outcomes(run.turns)).toEqual(["written", "refused_phone", "written"]);
        await bridge.stop();
        relay.events.length = relay.commands.length = 0;
        relay.phones = [a, b].map(({ kid, publicKey }) => ({ kid, publicKey }));
        allow.set(a.kid, a.publicKey);
      }
    });

    it("is written in order while its phone is still paired", async () => {
      const run = await twoLines();
      run.release();
      await wait(() => run.writes.length === 3);
      expect(run.writes).toEqual(["first\n", "waits\n", "last\n"]);
    });

    it("is not written while the phones cannot be read", async () => {
      const run = await twoLines();
      relay.peersStatus = 503;
      run.release();
      await wait(() => outcomes(run.turns).length === 3);
      expect(run.writes).toEqual(["first\n"]);
      expect(outcomes(run.turns)).toEqual(["written", "refused_phone", "refused_phone"]);
    });

    it("is not written when a Stop arrives during the question", async () => {
      const run = await twoLines();
      relay.onLook = async () => {
        relay.onLook = undefined;
        relay.command({ type: "kill" });
        await wait(() => handlers.onKill.mock.calls.length === 1);
      };
      run.release();
      await wait(() => outcomes(run.turns).length === 3);
      expect(run.writes).toEqual(["first\n"]);
      expect(outcomes(run.turns)).toEqual(["written", "refused_not_running", "refused_not_running"]);
    });

    it("a slow old answer to the question brings no removed phone back; another key under the same id and an ended session are a no", async () => {
      await begin();
      const [gone, stays] = [await join(a), await join(b)];
      await gone.phone.steer({ message: "one" });
      await wait(() => handlers.onSteer.mock.calls.length === 1);
      const { stillAllowed } = handlers.onSteer.mock.calls[0]![1] as { stillAllowed: () => Promise<boolean> };
      expect(await stillAllowed()).toBe(true);
      const paired = relay.phones;
      relay.phones = paired.map(p => (p.kid === a.kid ? { ...p, publicKey: identityOf(a.kid).publicKey } : p));
      expect(await stillAllowed()).toBe(false);
      relay.phones = paired;
      // The relay reads the list with the phone in it, and its answer is late.
      let answer: (() => void) | undefined;
      const plain = relay.fetch;
      relay.fetch = async (url: string, init?: any) => {
        const res = await plain(url, init);
        if (!url.endsWith("/sealed-peers") || answer) return res;
        const old = await res.json();
        await new Promise<void>(resolve => { answer = resolve; });
        return { ...res, json: async () => old };
      };
      const asked = stillAllowed();
      await wait(() => answer !== undefined);
      remove(a);
      await stays.phone.steer({ message: "two" }); // the computer reads the phones again
      await wait(() => handlers.onSteer.mock.calls.length === 2);
      answer!();
      expect(await asked).toBe(false);
      const epoch = Math.max(...relay.events.map(e => e.epoch ?? 0));
      await bridge.emitAgentTurn("not for the lost phone");
      expect(relay.events.filter(e => e.type === "sealed").at(-1).epoch).toBeGreaterThan(epoch);
      const last = handlers.onSteer.mock.calls[1]![1] as { stillAllowed: () => Promise<boolean> };
      expect(await last.stillAllowed()).toBe(true);
      await bridge.stop();
      expect(await last.stillAllowed()).toBe(false);
    });
  });

  it("the Yes of a phone removed on the server does not count, though both halves arrived", async () => {
    await begin();
    const phone = await join(a);
    await question(phone);
    remove(a);
    await phone.phone.approve("act-1");
    relay.command({ type: "approve", actionId: "act-1" });
    await pause();
    expect(handlers.onApprove).not.toHaveBeenCalled();
  });

  it("while the phones cannot be read no message is carried out, and a Yes waits for the next regular look", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    const phone = await join(a);
    await question(phone);
    relay.peersStatus = 503;
    const before = relay.looks;
    await phone.phone.steer({ message: "unknown" });
    await wait(() => relay.looks === before + 2);
    await phone.phone.approve("act-1");
    relay.command({ type: "approve", actionId: "act-1" });
    await wait(() => relay.looks >= before + 4);
    await pause();
    expect(handlers.onSteer).not.toHaveBeenCalled();
    expect(handlers.onApprove).not.toHaveBeenCalled();
    relay.peersStatus = 200;
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await wait(() => handlers.onApprove.mock.calls.length === 1);
    expect(handlers.onSteer).not.toHaveBeenCalled();
  });

  it.each(["reject", "kill"] as const)("a readable %s that arrives during the look wins over the Yes and over a message", async type => {
    await begin();
    const phone = await join(a);
    await question(phone);
    let sent = false;
    relay.onLook = async () => {
      if (sent) return;
      sent = true;
      relay.command(type === "reject" ? { type, actionId: "act-1" } : { type });
      await wait(() => (type === "reject" ? handlers.onReject : handlers.onKill).mock.calls.length === 1);
    };
    await phone.phone.approve("act-1");
    relay.command({ type: "approve", actionId: "act-1" });
    await wait(() => sent);
    await pause();
    expect(handlers.onApprove).not.toHaveBeenCalled();
    if (type === "kill") {
      sent = false;
      handlers.onKill.mockClear();
      await phone.phone.steer({ message: "before the Stop" });
      await wait(() => sent);
      await pause();
      expect(handlers.onSteer).not.toHaveBeenCalled();
    }
  });

  it("when the relay says that a reader is gone, the event goes again in a new epoch, which the staying phone joins by itself", async () => {
    await begin();
    const [gone, stays] = [await join(a), await join(b)];
    const epoch = relay.events[0].epoch;
    remove(a);
    relay.refuse = [409];
    relay.onEvent = e => { void stays.phone.receive(e); };
    await bridge.emitAgentTurn("only for those who stay");
    await wait(() => stays.shown.length === 1);
    await gone.read();
    expect(gone.texts()).toEqual([]);
    expect(stays.texts()).toEqual(["only for those who stay"]);
    expect(relay.events.filter(e => e.type === "sealed").every(e => e.epoch > epoch)).toBe(true);
  });

  it("a new epoch starts also when the list looks unchanged; a second refusal is followed by a pause", async () => {
    await begin();
    const epoch = relay.events[0].epoch;
    relay.refuse = [409];
    await bridge.emitAgentTurn("one");
    expect(relay.events.at(-1).epoch).toBeGreaterThan(epoch);
    relay.refuse = [409, 409, 409, 409];
    await bridge.emitAgentTurn("two");
    expect(relay.refuse).toHaveLength(2);
    const looks = relay.looks;
    await bridge.emitAgentTurn("three"); // within the pause: nothing is posted or read
    expect(relay.refuse).toHaveLength(2);
    expect(relay.looks).toBe(looks);
  });

  it("a key frame that is refused for a removed phone is followed by a new epoch at once, and the phone that asked gets in", async () => {
    await begin();
    await join(a);
    const epoch = relay.events[0].epoch;
    const p = phoneOn(relay, b, host);
    remove(a);
    relay.refuse = [409];
    relay.onEvent = e => { void p.phone.receive(e); };
    await p.read();
    await wait(() => p.phone.getState() === "open");
    expect(relay.events.at(-1).epoch).toBeGreaterThan(epoch);
    expect(relay.events.some(e => e.type === "sealed-key" && e.epoch > epoch && e.wraps.some((w: any) => w.keyId === a.kid))).toBe(false);
  });

  it("key frames that are refused again and again start no storm of epochs", async () => {
    await begin();
    // Every frame that lets the phone in is refused; the empty one that starts an epoch is not.
    relay.refuse = Array(20).fill([409, 202]).flat();
    const p = phoneOn(relay, b, host);
    relay.onEvent = e => { void p.phone.receive(e); };
    await p.read();
    await pause(150);
    expect(new Set(relay.events.map(e => e.epoch)).size).toBeLessThanOrEqual(2);
  });

  it("another phone that joins after one was removed here gets a new epoch, not the one the removed phone reads", async () => {
    await begin();
    const gone = await join(a);
    const epoch = relay.events[0].epoch, at = relay.events.length;
    allow.delete(a.kid);
    const p = phoneOn(relay, b, host);
    relay.onEvent = e => { void p.phone.receive(e); };
    await p.read();
    await wait(() => p.phone.getState() === "open");
    expect(relay.events.slice(at).map(e => e.epoch).every(e => e > epoch)).toBe(true);
    await gone.read();
    expect(gone.phone.getState()).not.toBe("open");
  });

  it("a question asked while the relay refuses still reaches the phone, and its text follows with the next epoch", async () => {
    await begin();
    await join(a);
    relay.refuse = [409, 409];
    await bridge.emitApprovalRequest("act-1", "shell.exec", "run it?");
    const request = relay.events.find(e => e.actionId === "act-1");
    expect(request).toMatchObject({ type: "approval-request" });
    expect(JSON.stringify(relay.events)).not.toContain("run it?");
    const p = phoneOn(relay, a, host);
    relay.onEvent = e => { void p.phone.receive(e); };
    await p.read();
    expect(p.phone.dialog(request)).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6_000 });
    await bridge.emitAgentTurn("next");
    await wait(() => p.phone.dialog(request) !== null);
    expect(p.phone.dialog(request)).toBe("run it?");
  });

  it("a question asked in the pause gets its text at the next look, also when a look inside the pause had already started a new epoch", async () => {
    const posted: any[] = [], refuse = [409, 409];
    let quiet = false;
    const sealedHost = new SealedHost({
      sessionId: relay.sessionId, crypto: c, identity: host, allowed: () => undefined, peers: async () => [], onCommand: () => {},
      async post(frame) {
        const status = quiet ? refuse.shift() : undefined;
        if (status) throw Object.assign(new Error("refused"), { status });
        posted.push(frame);
      },
    });
    await sealedHost.refresh();
    quiet = true;
    await expect(sealedHost.event({ type: "agent-turn", summary: "refused twice" })).rejects.toThrow();
    await sealedHost.refresh(); // a new epoch, inside the pause
    const at = posted.length, epoch = posted.at(-1).epoch;
    expect(await sealedHost.approval("act-2", "shell.exec", "and this?")).toMatchObject({ type: "approval-request", actionId: "act-2" });
    expect(posted).toHaveLength(at);
    await sealedHost.refresh();
    expect(posted.slice(at).map(f => [f.type, f.epoch])).toEqual([["sealed", epoch]]);
  });

  it("a paired key is not a phone of a sealed session: it is not asked about, not let in and not kept in the list", async () => {
    const paired = identity(`device.${randomUUID()}.k`);
    relay.phones = [{ kid: paired.kid, publicKey: paired.publicKey }];
    allow.set(paired.kid, paired.publicKey);
    await begin();
    await phoneOn(relay, paired, host).read();
    await pause();
    expect(asked).toEqual([]);
    expect(relay.events.every(e => !e.wraps?.length)).toBe(true);
    const dir = mkdtempSync(join_(tmpdir(), "relay-paired-"));
    try {
      const file = join_(dir, "p.json");
      writeFileSync(file, JSON.stringify({ v: 1, scopes: { s: [{ kid: paired.kid, publicKey: paired.publicKey, state: "allowed" }] } }));
      const list = new RelayPhones(file, "s");
      expect(list.allowed(paired.kid)).toBeUndefined();
      list.ask(paired);
      expect(list.list()).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("a server from before the lasting key: said once, no phone gets in, Stop arrives", async () => {
    relay.old = true;
    vi.useFakeTimers({ toFake: ["setInterval"] });
    await begin();
    await phoneOn(relay, a, host).read();
    vi.advanceTimersByTime(PEERS_EVERY_MS);
    await pause();
    expect(oldServer).toBe(1);
    expect(relay.events.every(e => !e.wraps?.length)).toBe(true);
    relay.command({ type: "kill" });
    await wait(() => handlers.onKill.mock.calls.length === 1);
  });

  it("another key of the same phone is a new phone and is asked about", async () => {
    const next = identity(phoneKid());
    relay.phones = [{ kid: next.kid, publicKey: next.publicKey }];
    await begin();
    await phoneOn(relay, next, host).read();
    await pause();
    expect(asked).toEqual([next.kid]);
    expect(relay.events.every(e => !e.wraps?.length)).toBe(true);
  });
});

describe("opening it on this computer", () => {
  let dir: string;
  let stub: ExecutorStub;
  beforeEach(async () => { dir = mkdtempSync(join(tmpdir(), "relay-setup-")); stub = await executorStub(); });
  afterEach(async () => { rmSync(dir, { recursive: true, force: true }); await stub.close(); });

  it("is on only for the literal 1", () => {
    expect([undefined, "", "0", "true", "1 "].map(v => sealedRelayEnabled({ BRAAVO_SEALED_RELAY: v }))).toEqual([false, false, false, false, false]);
    expect(sealedRelayEnabled({ BRAAVO_SEALED_RELAY: "1" })).toBe(true);
  });

  it("needs an enrolled computer, says who asks, and lets in only what the owner typed", async () => {
    const login: Config = { apiUrl: stub.url, token };
    const { backend } = memorySecrets();
    const said: string[] = [];
    const say = (line: string) => { said.push(line); };
    await expect(openSealedRelay(login, dir, say, { backend })).rejects.toThrow("enroll");
    const identity = await executorKeyStore({ apiUrl: stub.url, actor: { tenantId, userId }, request: apiExecutorRequest(login), backend }).enroll();
    const open = await openSealedRelay(login, dir, say, { backend });
    expect(said[0]).toContain(fingerprint(c, identity.publicKey));
    const phone = identityOf(phoneKid());
    const mark = fingerprint(c, phone.publicKey);
    const kept = vi.spyOn(RelayPhones.prototype, "ask"), live = new Set([phone.kid]);
    open.onUnknownPhone!(phone, live);
    expect(kept).toHaveBeenCalledWith(phone, live); // so that a full list keeps the phones in use
    kept.mockRestore();
    expect(said[1]).toContain(`braavo relay-phones allow ${mark}`);
    expect(open.allowed(phone.kid)).toBeUndefined();
    const run = (...args: string[]) => relayPhonesCommand(login, dir, args, say, { backend });
    expect(await run("allow", "nonsense")).toBe(2);
    expect(await run("allow", ...fingerprint(c, identityOf("x").publicKey).split(" "))).toBe(1);
    expect(await run("allow", ...mark.split(" "))).toBe(0);
    expect(open.allowed(phone.kid)).toBe(phone.publicKey);
    expect(await run()).toBe(0);
    expect(said.at(-1)).toContain(mark);
    expect(await run("remove", mark)).toBe(0);
    expect(open.allowed(phone.kid)).toBeUndefined(); // a running session sees it at once
  });

  it("the daemon waits for a server that does not answer, but not for a computer that is not enrolled", async () => {
    const login: Config = { apiUrl: stub.url, token };
    const { backend } = memorySecrets();
    let calls = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (++calls === 1) throw calls && Object.assign(new Error("no answer"), { name: "RequestTimeoutError" });
      return calls === 2 ? new Response("{}", { status: 503 }) : fetch(url, init);
    }) as never;
    const waits: number[] = [];
    const off = new AbortController();
    const start = () => openSealedRelayWhenReachable(login, dir, () => {}, s => { waits.push(s); }, off.signal, { backend, fetchImpl, firstDelayS: 0.01 });
    await expect(start()).rejects.toThrow("enroll");
    expect(waits).toEqual([0.01, 0.02]);
    calls = 0;
    const pending = openSealedRelayWhenReachable(login, dir, () => {}, () => off.abort(), off.signal, { backend, fetchImpl });
    expect(await pending).toBeNull();
  });
});

describe("the owner's list of phones", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "relay-phones-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("asks, allows by fingerprint, keeps an allowed key when another one is offered, and removes", () => {
    const file = join(dir, "relay-phones.json");
    const list = new RelayPhones(file, "account-1");
    const kid = phoneKid();
    const [real, other] = [identity(kid), identity(kid)];
    expect(list.allow(fingerprint(c, real.publicKey))).toBe(false);
    list.ask(real);
    expect(list.allowed(real.kid)).toBeUndefined();
    expect(list.allow(fingerprint(c, real.publicKey).toLowerCase().replace(/ /g, ""))).toBe(true);
    list.ask(other);
    expect(list.allowed(real.kid)).toBe(real.publicKey);
    expect(new RelayPhones(file, "account-2").allowed(real.kid)).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain("private");
    expect(list.remove(fingerprint(c, real.publicKey))).toBe(true);
    expect(list.allowed(real.kid)).toBeUndefined();
    writeFileSync(file, "broken");
    expect(list.allowed(real.kid)).toBeUndefined();
  });

  it("two programs never write at the same time: the second is refused and nothing of the first is lost", () => {
    const file = join(dir, "shared.json");
    const [service, command] = [new RelayPhones(file, "s"), new RelayPhones(file, "other account")];
    const [first, second] = [identity(phoneKid()), identity(phoneKid())];
    const inner = RelayPhones.prototype as unknown as { save(rows: unknown[], held: () => boolean): void };
    const { save } = inner;
    let refused = 0;
    const spy = vi.spyOn(inner, "save").mockImplementation(function (this: unknown, rows, held) {
      if (!refused) { try { command.ask(second); } catch { refused++; } } // right between reading and writing
      save.call(this as never, rows, held);
    });
    try { service.ask(first); } finally { spy.mockRestore(); }
    expect(refused).toBe(1);
    command.ask(second); // the next look of the other one
    expect([service.list(), command.list()].map(rows => rows.map(r => r.kid))).toEqual([[first.kid], [second.kid]]);
    expect(readdirSync(dir)).toEqual(["shared.json"]);
  });

  it("a lock somebody holds is respected, one left behind is not; the owner's command waits, a session does not", () => {
    const file = join(dir, "p.json"), lock = `${file}.lock`;
    const list = new RelayPhones(file, "s");
    const phone = identity(phoneKid()), mark = fingerprint(c, phone.publicKey);
    list.ask(phone);
    writeFileSync(lock, "another program");
    const started = Date.now();
    list.ask(phone); // known already: nothing to write
    expect(() => list.ask(identity(phoneKid()))).toThrow("another process");
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(() => list.allow(mark)).toThrow("another process");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(list.allowed(phone.kid)).toBeUndefined();
    expect(readFileSync(lock, "utf8")).toBe("another program");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(list.allow(mark)).toBe(true);
    expect(list.allowed(phone.kid)).toBe(phone.publicKey);
    expect(readdirSync(dir)).toEqual(["p.json"]);
  });

  it("a program that lost its lock writes nothing, and a new lock taken by mistake for an old one goes back", () => {
    const file = join(dir, "p.json"), lock = `${file}.lock`;
    const list = new RelayPhones(file, "s");
    const phone = identity(phoneKid());
    list.ask(phone);
    const before = readFileSync(file, "utf8");
    // Another program takes the lock over while this one is between reading and writing.
    const slow = { kid: phoneKid(), get publicKey() { if (existsSync(lock)) writeFileSync(lock, "another program"); return phone.publicKey; } };
    expect(() => list.ask(slow)).toThrow("another process");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(lock, "utf8")).toBe("another program");
    // The lock is old when it is looked at, and somebody else's new one when it is taken away.
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    const now = Date.now();
    let looks = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => { if (++looks === 2) { rmSync(lock); writeFileSync(lock, "the new owner"); } return now; });
    try { expect(() => list.ask(identity(phoneKid()))).toThrow("another process"); } finally { clock.mockRestore(); }
    expect(looks).toBeGreaterThanOrEqual(2);
    expect(readFileSync(lock, "utf8")).toBe("the new owner");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(["p.json", "p.json.lock"]);
  });

  it("a list full of allowed phones makes room for a new one, which still has to be allowed", () => {
    const list = new RelayPhones(join(dir, "full.json"), "s");
    const phones = Array.from({ length: 64 }, () => identity(phoneKid()));
    for (const p of phones) { list.ask(p); list.allow(fingerprint(c, p.publicKey)); }
    const next = identity(phoneKid());
    list.ask(next);
    expect(list.list()).toHaveLength(64);
    expect(list.allowed(phones[0]!.kid)).toBeUndefined();
    expect(list.allowed(phones[1]!.kid)).toBe(phones[1]!.publicKey);
    expect(list.allowed(next.kid)).toBeUndefined();
    expect(list.allow(fingerprint(c, next.publicKey))).toBe(true);
    // One that is in use stays, however old it is, and so does a question of a phone that is there.
    const later = identity(phoneKid()), last = identity(phoneKid());
    list.ask(later, new Set([phones[1]!.kid, later.kid]));
    expect(list.allowed(phones[1]!.kid)).toBe(phones[1]!.publicKey);
    expect(list.allowed(phones[2]!.kid)).toBeUndefined();
    list.ask(last, new Set([later.kid, last.kid]));
    expect(list.list().filter(r => r.state === "asking").map(r => r.kid)).toEqual([later.kid, last.kid]);
  });

  it("a full list drops the oldest question, never an allowed phone", () => {
    const list = new RelayPhones(join(dir, "p.json"), "s");
    const first = identity(phoneKid());
    list.ask(first);
    list.allow(fingerprint(c, first.publicKey));
    for (let i = 0; i < 70; i++) list.ask({ kid: phoneKid(), publicKey: first.publicKey });
    expect(list.list()).toHaveLength(64);
    expect(list.allowed(first.kid)).toBe(first.publicKey);
  });
});

it("the binding text is the contract's", () => {
  expect(bindingStatement("k", "p", "s", 3)).toBe("braavo.relay.agreement.v1\nk\np\ns\n3");
});

describe("receipts inside a sealed session (MOB-07)", () => {
  let host: Identity, me: Identity, relay: Relay, bridge: RelayBridge, phone: ReturnType<typeof phoneOn>;
  let handlers: { [K in keyof BridgeHandlers]-?: ReturnType<typeof vi.fn> };
  const open = async (receipts = true) => {
    host = identity(`executor.${COMPUTER}.hk1`);
    me = identity(phoneKid());
    relay = new Relay(host.kid);
    relay.phones = [{ kid: me.kid, publicKey: me.publicKey }];
    handlers = { onSteer: vi.fn(() => "written"), onApprove: vi.fn(async () => {}), onReject: vi.fn(async () => {}), onKill: vi.fn(async () => "signalled"), currentTurnId: vi.fn(() => null) };
    const config: Config = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
    const transport = sealTransport(createRelayTransport({ cfg: config, fetchImpl: relay.fetch, sealed: true, receipts }), {
      cfg: config, fetchImpl: relay.fetch, identity: { computerId: COMPUTER, keyId: "hk1", sign: host.sign }, allowed: () => me.publicKey, receipts,
    });
    bridge = new RelayBridge(transport, handlers as unknown as BridgeHandlers, { receipts });
    await bridge.start({ surface: "cli" });
    await wait(() => relay.events.length > 0);
    phone = phoneOn(relay, me, host);
    await phone.read();
    relay.onEvent = e => { void phone.phone.receive(e); };
    await wait(() => phone.phone.getState() === "open");
  };
  afterEach(async () => { await bridge.stop(); });
  const told = () => phone.shown.filter(s => s.event.type === "command-receipt").map(s => [s.event.commandId, s.event.outcome]);
  const id = (n: number) => `cmd_0000000${n}`;
  /** A command that waited in the relay's queue. */
  const late = (cmd: any, ageMs: number) => {
    const stored = { ...cmd, sessionId: relay.sessionId, seq: relay.commands.length + 1, ts: new Date(Date.now() - ageMs).toISOString() };
    relay.commands.push(stored);
    for (const send of (relay as any).readers) send((relay as any).frame(stored));
  };

  it("message and Stop are answered sealed; the relay sees neither an answer nor its kind", async () => {
    await open();
    await phone.phone.steer({ message: "go", commandId: id(1) });
    await wait(() => told().length === 1);
    relay.command({ type: "kill", commandId: id(2) });
    await wait(() => told().length === 2);
    bridge.emitTurn("t".repeat(128));
    await wait(() => phone.shown.some(s => s.event.type === "turn"));
    expect(told()).toEqual([[id(1), "written"], [id(2), "signalled"]]);
    expect(JSON.stringify(relay.events)).not.toMatch(/command-receipt|"turn"|cmd_0000|written|signalled/);
    // One size for all of them: the length does not tell a refusal from a delivery either.
    expect(new Set(relay.events.filter(e => e.type === "sealed").map(e => e.ct.length)).size).toBe(1);
  });

  it("the same message sent again is not carried out twice and gets the same answer", async () => {
    await open();
    for (let i = 1; i <= 2; i++) { await phone.phone.steer({ message: "go", commandId: id(1) }); await wait(() => told().length === i); }
    expect(handlers.onSteer).toHaveBeenCalledTimes(1);
    expect(told()).toEqual([[id(1), "written"], [id(1), "written"]]);
  });

  it("a message that ran before the computer listened anew is never told as not run", async () => {
    await open();
    await phone.phone.steer({ message: "go", commandId: id(1) });
    await wait(() => told().length === 1);
    const epoch = relay.events.at(-1).epoch;
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + 5_000); // an epoch is numbered by the second
    (bridge as any).attach((bridge as any).sessionId, (bridge as any).generation); // as after a lost command stream: a new host, a new epoch
    await wait(() => relay.events.at(-1).epoch > epoch);
    bridge.emitTurn("turn-after-that");
    await wait(() => phone.shown.some(s => s.event.type === "turn"));
    clock.mockRestore();
    relay.peersStatus = 503;
    await phone.phone.steer({ message: "go", commandId: id(1) });
    await wait(() => told().length === 2);
    await phone.phone.steer({ message: "other", commandId: id(2) });
    await wait(() => told().length === 3);
    expect(told()).toEqual([[id(1), "written"], [id(1), "written"], [id(2), "refused_not_taken"]]);
    expect(handlers.onSteer).toHaveBeenCalledTimes(1);
  });

  it("a message that is dropped is not silent: too old, or the phones cannot be read", async () => {
    await open();
    await phone.phone.steer({ message: "now", commandId: id(1) });
    await wait(() => told().length === 1);
    const direct = relay.command.bind(relay);
    relay.command = cmd => late(cmd, 11 * 60_000);
    await phone.phone.steer({ message: "eleven minutes old", commandId: id(2) });
    await wait(() => told().length === 2);
    relay.command = direct;
    relay.peersStatus = 503;
    await phone.phone.steer({ message: "nobody can say who asks", commandId: id(3) });
    await wait(() => told().length === 3);
    expect(told().slice(1)).toEqual([[id(2), "refused_expired"], [id(3), "refused_not_taken"]]);
    expect(handlers.onSteer).toHaveBeenCalledTimes(1);
    // The same message delivered again when the phones can be read: it was told as not run, so it stays not run.
    relay.peersStatus = 200;
    await phone.phone.steer({ message: "nobody can say who asks", commandId: id(3) });
    await wait(() => told().length === 4);
    expect(told()[3]).toEqual([id(3), "refused_not_taken"]);
    expect(handlers.onSteer).toHaveBeenCalledTimes(1);
  });

  it("a new time on this computer makes no message old: its age is measured by the server alone", async () => {
    await open();
    await phone.phone.steer({ message: "one", commandId: id(1) });
    await wait(() => told().length === 1);
    const real = Date.now.bind(Date);
    let n = 1;
    for (const by of [11 * 60_000, -11 * 60_000]) {
      const count = ++n;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + by);
      try {
        await phone.phone.steer({ message: `after ${by}`, commandId: id(count) });
        await wait(() => told().length === count);
      } finally { clock.mockRestore(); }
    }
    expect(told().map(([, outcome]) => outcome)).toEqual(["written", "written", "written"]);
  });

  it("the very first message is measured too; without the server's time no message is refused for its age", async () => {
    await open();
    relay.command = cmd => late(cmd, 11 * 60_000);
    await phone.phone.steer({ message: "old", commandId: id(1) });
    await wait(() => told().length === 1);
    relay.timeless = true;
    await phone.phone.steer({ message: "old, but nobody can say so", commandId: id(2) });
    await wait(() => told().length === 2);
    expect(told()).toEqual([[id(1), "refused_expired"], [id(2), "written"]]);
  });

  it("after a restart the answer about a message without a known end is opened by a phone that joins only later", async () => {
    await open();
    await bridge.stop();
    // The phone is away while the computer comes back to the same session.
    relay.onEvent = undefined;
    const from = relay.events.length;
    const known = new Map<string, any>([[`steer ${id(1)}`, null]]);
    const config: Config = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
    const transport = sealTransport(createRelayTransport({ cfg: config, fetchImpl: relay.fetch, sealed: true, receipts: true }), {
      cfg: config, fetchImpl: relay.fetch, identity: { computerId: COMPUTER, keyId: "hk1", sign: host.sign }, allowed: () => me.publicKey, receipts: true,
    });
    const memory = { load: () => [...known], put: (k: string, r: any) => { known.set(k, r); return true; } };
    bridge = new RelayBridge(transport, handlers as unknown as BridgeHandlers, { receipts: true, memory });
    // An epoch is numbered by the second; a computer that starts again takes longer than that.
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + 5_000);
    try {
      await bridge.start({ surface: "cli" }, { resumeSessionId: relay.sessionId, resumeAfterSeq: relay.commands.length });
      await wait(() => relay.events.slice(from).some(e => e.type === "sealed"));
      expect(told()).toEqual([]);
      const missed = relay.events.slice(from);
      relay.onEvent = e => { void phone.phone.receive(e); };
      await phone.read(missed);
      await wait(() => told().length === 1);
      expect(told()).toEqual([[id(1), "write_failed"]]);
    } finally { clock.mockRestore(); }
  });

  it("the answer to the Stop that ends the session still gets out", async () => {
    await open();
    handlers.onKill.mockImplementation(async () => { void bridge.stop(); return "signalled"; });
    relay.command({ type: "kill", commandId: id(1) });
    await wait(() => told().length === 1);
    expect(told()).toEqual([[id(1), "signalled"]]);
  });

  it("switch off: nothing is answered, also not for a dropped message", async () => {
    await open(false);
    const before = relay.events.length;
    await phone.phone.steer({ message: "go", commandId: id(1) });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    relay.peersStatus = 503;
    await phone.phone.steer({ message: "dropped", commandId: id(2) });
    await new Promise(r => setTimeout(r, 80));
    expect(relay.events).toHaveLength(before);
  });
});
