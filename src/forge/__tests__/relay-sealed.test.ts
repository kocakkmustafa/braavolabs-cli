/**
 * ONY-15: the CLI's sealed relay session against a stand-in for the relay that
 * keeps the server's contract (routes, buffer, seq, sealed-peers) and can also
 * misbehave. The phone is the phone app's own engine (relay-sealed-phone.ts).
 * The same path against the real server: platform relay-sealed-cli.db.test.ts.
 */
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { sealedRelayEnabled, sealTransport } from "../relay-sealed-transport";
import { createRelayTransport } from "../relay-transport";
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
    if (at.pathname.endsWith("/sealed-peers")) return json(this.peersStatus, { host: { kid: this.hostKid }, phones: this.phones });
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
    a = identity("device.dev-a.pk1");
    b = identity("device.dev-b.pk1");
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
    expect(handlers.onSteer).toHaveBeenCalledWith("Private answer beta");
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
    expect(stays.phone.getState()).toBe("renewed"); // no second signature without a tap
    await stays.phone.join();
    await wait(() => relay.events.some((e, i) => i > before && e.wraps?.length === 1));
    await bridge.emitAgentTurn("after the revocation");
    await gone.read(); await stays.read();
    expect(gone.texts()).toEqual([]);
    expect(stays.texts()).toEqual(["after the revocation"]);
    await gone.phone.steer({ message: "still here?" }).catch(() => undefined);
    await stays.phone.steer({ message: "yes" });
    await wait(() => handlers.onSteer.mock.calls.length === 1);
    expect(handlers.onSteer).toHaveBeenCalledWith("yes");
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
    const phone = identityOf("device.p.k");
    const mark = fingerprint(c, phone.publicKey);
    open.onUnknownPhone!(phone);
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
    const [real, other] = [identity("device.p.k"), identity("device.p.k")];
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

  it("a full list drops the oldest question, never an allowed phone", () => {
    const list = new RelayPhones(join(dir, "p.json"), "s");
    const first = identity("device.first.k");
    list.ask(first);
    list.allow(fingerprint(c, first.publicKey));
    for (let i = 0; i < 70; i++) list.ask({ kid: `device.p${i}.k`, publicKey: first.publicKey });
    expect(list.list()).toHaveLength(64);
    expect(list.allowed(first.kid)).toBe(first.publicKey);
  });
});

it("the binding text is the contract's", () => {
  expect(bindingStatement("k", "p", "s", 3)).toBe("braavo.relay.agreement.v1\nk\np\ns\n3");
});
