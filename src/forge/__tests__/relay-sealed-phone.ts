/**
 * Phone side of a sealed relay session. In the phone app this is product code
 * (lib/relay-sealed-phone.ts); the CLI and the desktop app keep the same file
 * for their whole-path tests. Contract: platform docs/relay-sealed-envelope.md,
 * "Client contract".
 *
 * The phone trusts one thing: the computer key the owner allowed on this
 * phone. It announces itself only to that key, shows only events that carry
 * its own MAC, and can say Yes only to a text it has received sealed.
 */
import {
  APPROVAL_PLACEHOLDER, MAX_WRAPS, RELAY_BUFFER, SEALED_KEY, SEALED_SUITE,
  bindingStatement, commandContext, derive, dialogDigest, eventAuthContext, eventDigest, eventMac, fromB64u, open, parseEnvelope, parseSealed,
  same, seal, toB64u, verifyBinding, wrapContext,
  type AnySealedFrame, type SealedCrypto, type SealedFrame, type SealedKeyFrame, type SealedPeer, type SealedSigner,
} from "../relay-sealed-core";

export interface ShownEvent { epoch: number; ctr: number; event: Record<string, unknown> }
/**
 * `waiting`: no key from the computer yet. `locked`: the owner did not confirm on this phone, or the relay
 * did not take the announcement. `renewed`: the computer made a new key. In both `join()` goes on.
 */
export type SealedPhoneState = "waiting" | "locked" | "renewed" | "announced" | "open";

export interface SealedPhoneOptions {
  sessionId: string;
  crypto: SealedCrypto;
  /** This phone's paired key. Signing may ask the owner, so it happens once at the start and then only in `join()`. */
  me: SealedSigner;
  /** The computer, with the key the owner allowed on this phone. */
  host: SealedPeer;
  post(frame: AnySealedFrame): Promise<void>;
  onEvents(events: ShownEvent[]): void;
  onState?(state: SealedPhoneState): void;
}

interface Epoch {
  epoch: number; hostPub: string; frame: SealedKeyFrame;
  mine?: { shared: Uint8Array; announce: SealedKeyFrame; commandKey: Uint8Array; authKey: Uint8Array };
  content?: Uint8Array;
}

export class SealedPhone {
  private at: Epoch | null = null;
  private state: SealedPhoneState = "waiting";
  private last = 0;
  private sendCtr = 0;
  private shown = new Set<number>();
  /** Opened, but without a valid MAC for this phone: never shown until the computer vouches. */
  private unproven = new Map<string, { ctr: number; p: string }>();
  /** Arrived before this phone had the content key. */
  private early: SealedFrame[] = [];
  private dialogs = new Map<string, { kind: string; text: string } | "conflict">();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** The owner started this session and has not been asked to sign yet. */
  private wanted = true;

  constructor(private readonly o: SealedPhoneOptions) {}

  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }
  private setState(state: SealedPhoneState) {
    if (this.state === state || this.closed) return;
    this.state = state;
    this.o.onState?.(state);
  }
  getState(): SealedPhoneState { return this.state; }

  close(): void {
    this.closed = true;
    this.at = null;
    this.early = [];
    this.unproven.clear();
    this.dialogs.clear();
  }

  /** A sealed payload from the relay. What does not verify is dropped. */
  receive(raw: unknown): Promise<void> {
    const frame = parseSealed(raw);
    if (!frame) return Promise.resolve();
    return this.run(async () => {
      if (this.closed) return;
      if (frame.type === SEALED_KEY) await this.keyFrame(frame);
      else if (this.at && frame.epoch === this.at.epoch && frame.kid === this.o.host.kid) this.eventFrame(frame);
      else if (!this.at || frame.epoch > this.at.epoch) this.hold(frame); // its key frame may still come
    }).then(() => this.queue).then(() => undefined);
  }

  /** The owner's tap: sign for the computer's present key, or send the announcement again. */
  join(): Promise<void> {
    return this.run(async () => { if (!this.closed && this.at && !this.at.content) await this.announce(this.at); });
  }

  private hold(frame: SealedFrame) {
    if (frame.kid !== this.o.host.kid) return;
    this.early.push(frame);
    if (this.early.length > RELAY_BUFFER) this.early.shift();
  }

  private async keyFrame(frame: SealedKeyFrame): Promise<void> {
    const { host, crypto: c, sessionId } = this.o;
    if (frame.sender.keyId !== host.kid || (this.at && frame.epoch < this.at.epoch)) return;
    if (!verifyBinding(c, host.publicKey, frame, sessionId)) return;
    const fresh = !this.at || frame.epoch > this.at.epoch;
    if (fresh) {
      this.at = { epoch: frame.epoch, hostPub: frame.sender.agreementPub, frame };
      this.last = 0;
      this.sendCtr = 0;
      this.shown.clear();
      this.unproven.clear();
      this.early = this.early.filter(f => f.epoch >= frame.epoch);
      this.setState(this.wanted ? "waiting" : "renewed");
    } else if (this.at!.hostPub !== frame.sender.agreementPub) return; // one epoch has one host key
    const at = this.at!;
    at.frame = frame;
    if (at.content) return;
    if (at.mine) { this.unwrap(at); if (at.content) return; }
    // Behind everything already received: a replayed buffer holds old epochs, and only the newest one is worth a signature.
    if (fresh && this.wanted) void this.run(async () => { if (this.wanted && !this.closed && this.at === at) await this.announce(at); });
  }

  private async announce(at: Epoch): Promise<void> {
    const { crypto: c, sessionId, me, host } = this.o;
    this.wanted = false;
    if (!at.mine) {
      const pair = c.agreement();
      const agreementPub = toB64u(pair.publicKey);
      let shared: Uint8Array;
      let binding: string;
      try {
        shared = pair.shared(fromB64u(at.hostPub));
        binding = await me.sign(bindingStatement(me.kid, agreementPub, sessionId, at.epoch));
      } catch { if (this.at === at) this.setState("locked"); return; }
      if (this.at !== at || this.closed) return;
      at.mine = {
        shared, announce: { type: SEALED_KEY, v: 1, suite: SEALED_SUITE, epoch: at.epoch, sender: { keyId: me.kid, agreementPub, binding }, wraps: [] },
        commandKey: derive(c, shared, sessionId, commandContext(at.epoch, me.kid, host.kid)),
        authKey: derive(c, shared, sessionId, eventAuthContext(at.epoch, host.kid, me.kid)),
      };
    }
    try { await this.o.post(at.mine.announce); } catch { if (this.at === at) this.setState("locked"); return; }
    if (this.at === at && !at.content) this.setState("announced");
  }

  private unwrap(at: Epoch): void {
    const { crypto: c, sessionId, me, host } = this.o;
    const wrap = at.frame.wraps.find(w => w.keyId === me.kid);
    if (!wrap || !at.mine || at.frame.wraps.length > MAX_WRAPS) return;
    const context = wrapContext(at.epoch, host.kid, me.kid);
    try { at.content = c.gcmOpen(derive(c, at.mine.shared, sessionId, context), fromB64u(wrap.nonce), fromB64u(wrap.ct), c.encode(context)); }
    catch { return; } // wrapped for an earlier key of this phone
    this.setState("open");
    const early = this.early.filter(f => f.epoch === at.epoch);
    this.early = this.early.filter(f => f.epoch > at.epoch);
    for (const f of early) this.eventFrame(f);
  }

  private eventFrame(frame: SealedFrame): void {
    const { crypto: c, sessionId, me, host } = this.o;
    const at = this.at!;
    if (!at.content || !at.mine) { this.hold(frame); return; }
    if (this.shown.has(frame.ctr)) return;
    let p: string, mac: string | undefined, digest: Uint8Array;
    try {
      const envelope = parseEnvelope(open(c, at.content, sessionId, "events", frame));
      p = envelope.p;
      mac = Object.hasOwn(envelope.m, me.kid) ? envelope.m[me.kid] : undefined;
      digest = eventDigest(c, sessionId, at.epoch, host.kid, frame.ctr, p);
    } catch { return; }
    if (mac === undefined || !same(c.encode(mac), c.encode(eventMac(c, at.mine.authKey, digest)))) {
      // Another phone of the same owner could have made this one. Keep it aside; it moves nothing.
      this.unproven.set(toB64u(digest), { ctr: frame.ctr, p });
      if (this.unproven.size > 2 * RELAY_BUFFER) this.unproven.delete(this.unproven.keys().next().value!);
      return;
    }
    if (frame.ctr <= this.last) return;
    this.last = frame.ctr;
    this.shown.add(frame.ctr);
    const inner = JSON.parse(p) as Record<string, unknown>;
    const out: ShownEvent[] = [];
    if (inner.type !== "vouch") out.push({ epoch: at.epoch, ctr: frame.ctr, event: inner });
    else for (const v of (inner.frames as Array<{ ctr: number; digest: string }>).slice(0, RELAY_BUFFER).sort((a, b) => a.ctr - b.ctr)) {
      const held = this.unproven.get(v.digest);
      if (!held || held.ctr !== v.ctr || v.ctr >= frame.ctr || this.shown.has(v.ctr)) continue;
      this.unproven.delete(v.digest);
      this.shown.add(v.ctr);
      out.push({ epoch: at.epoch, ctr: v.ctr, event: JSON.parse(held.p) as Record<string, unknown> });
    }
    for (const { event } of out) this.note(event);
    if (out.length) this.o.onEvents(out);
  }

  private note(event: Record<string, unknown>): void {
    const { actionId, kind, dialogText } = event;
    if (event.type !== "approval-dialog" || typeof actionId !== "string" || typeof kind !== "string" || typeof dialogText !== "string") return;
    const known = this.dialogs.get(actionId);
    if (known === undefined) this.dialogs.set(actionId, { kind, text: dialogText });
    else if (known === "conflict" || known.kind !== kind || known.text !== dialogText) this.dialogs.set(actionId, "conflict");
  }

  /** The text for a readable approval request, or null while Yes must stay unavailable. */
  dialog(request: { actionId: string; kind: string; dialogText: string }): string | null {
    const known = this.dialogs.get(request.actionId);
    return request.dialogText === APPROVAL_PLACEHOLDER && known && known !== "conflict" && known.kind === request.kind ? known.text : null;
  }

  /** Seal and post a message. Rejects when this phone is not in the session or the relay did not take it. */
  steer(command: { message: string; commandId?: string; turnId?: string }): Promise<void> {
    return this.command({ type: "steer", ...command });
  }

  /** The sealed half of a Yes. The caller sends the readable `approve` after it. */
  approve(actionId: string): Promise<void> {
    const known = this.dialogs.get(actionId);
    if (!known || known === "conflict") return Promise.reject(new Error("no approved text"));
    return this.command({ type: "approve", actionId, dialog: dialogDigest(this.o.crypto, known.text) });
  }

  private command(inner: Record<string, unknown>): Promise<void> {
    return this.run(async () => {
      const at = this.at;
      if (this.closed || !at?.content || !at.mine) throw new Error("not in the sealed session");
      await this.o.post(seal(this.o.crypto, at.mine.commandKey, this.o.sessionId, "commands", at.epoch, this.o.me.kid, ++this.sendCtr, inner));
    });
  }
}
