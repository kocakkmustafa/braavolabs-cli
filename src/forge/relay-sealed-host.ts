/**
 * Host side of a sealed relay session: the computer that runs the work.
 * Kept byte for byte the same in the CLI and the desktop app. Contract:
 * platform docs/relay-sealed-envelope.md, "Client contract".
 *
 * Three rules decide everything here:
 *  - a phone reads and writes only after its key frame verifies against a key
 *    the owner allowed ON THIS COMPUTER. The relay's list of phones only says
 *    which of those are still paired; it can take a phone away, never add one;
 *  - what arrives readable is not trusted. A readable `steer` is dropped, and
 *    a readable `approve` waits for the phone's sealed yes to the same text;
 *  - a command can be older than the removal of its phone. Before a message or
 *    a yes is acted on, the phones are read again; without an answer it is not.
 */
import {
  APPROVAL_PLACEHOLDER, MAX_WRAPS, RELAY_BUFFER, SEALED_KEY, SEALED_SUITE,
  bindingStatement, commandContext, derive, dialogDigest, eventAuthContext, eventDigest, eventMac, fromB64u, isPhoneKid, isPublicKey, open, parseSealed,
  seal, toB64u, verifyBinding, wrapContext, wrapFor,
  type AnySealedFrame, type SealedCrypto, type SealedKeyFrame, type SealedPeer, type SealedSigner, type SealedWrap,
} from "./relay-sealed-core";

/** Why the host gave up: the session is unknown or not sealed, or this computer's key no longer counts. */
export type SealedEnd = "refused";
/** Open questions. `sealed`: the phones whose sealed Yes arrived. */
export type SealedApprovals = Map<string, Approval>;
interface Approval { kind: string; text: string; dialog: string; sealed: Set<string>; readable: boolean }
/** Status of a failed relay call, if there was one. */
const statusOf = (error: unknown) => (error as { status?: unknown } | null)?.status;

export interface SealedHostOptions {
  sessionId: string;
  crypto: SealedCrypto;
  identity: SealedSigner;
  /** Post one frame. Rejects when the relay did not take it. */
  post(frame: AnySealedFrame): Promise<void>;
  /** GET sealed-peers: the phones the server still counts as paired. */
  peers(): Promise<SealedPeer[]>;
  /** The key the owner allowed on this computer for that phone, read again each time. */
  allowed(kid: string): string | undefined;
  /** A paired phone the owner has not allowed here yet. Called once per phone and key; again when it throws, after an allowed phone was removed, and when a phone that had left is paired again. */
  onUnknownPhone?(peer: SealedPeer, live: ReadonlySet<string>): void;
  /**
   * A command the phone sealed, or a readable one that may be used. `stillAllowed` comes with a message: whoever lets it wait asks
   * right before it is used whether its phone still counts and no Stop came since. No answer is a no. It never rejects.
   */
  onCommand(command: Record<string, unknown>, stillAllowed?: () => Promise<boolean>): void;
  onEnd?(why: SealedEnd): void;
  /** Kept by the caller, so that a new host of the same session still knows the open questions. */
  approvals?: SealedApprovals;
  now?(): number;
  /** The server's own time (ms) as it was with the last answer of `peers`. Absent: the server does not name it. */
  serverTime?(): number | undefined;
  /** Relay commands v2: a message this host drops is told to the phone, sealed, as long as its phone still counts. Default off. */
  receipts?: boolean;
  /** Whether whoever takes the commands has had the message with this id, also from an earlier host of this session. It then knows what became of it and never carries it out again. */
  taken?(commandId: string): boolean;
}

interface Phone {
  publicKey: string; agreementPub: string; commandKey: Uint8Array; authKey: Uint8Array; wrap: SealedWrap; lastCtr: number;
  /** Agreement keys this phone used before in this epoch. An old one announced again changes nothing. */
  retired: Set<string>;
}

export const PEERS_EVERY_MS = 30_000;
export const KEY_FRAME_EVERY_EVENTS = 50;
/** The relay forgets a quiet session's frames after an hour. */
export const KEY_FRAME_EVERY_MS = 20 * 60_000;
/** After a second refusal in a row nothing is posted for this long. */
export const QUIET_MS = 5_000;
export const EPOCH_MAX_MS = 24 * 3_600_000;
const EPOCH_MAX_EVENTS = 1_000_000;
/** A phone that needs more fresh keys than this in one epoch gets a new epoch instead. */
const MAX_REJOINS = 32;
const MAX_APPROVALS = 200;
/** With receipts on, a message that waited longer than this is told, not carried out (the relay's own rule for a readable one). */
export const COMMAND_MAX_AGE_MS = 10 * 60_000;
/** Message ids whose answer is known here (oldest forgotten first). */
const MAX_ANSWERS = 500;
/** One length for every `turn` and `command-receipt`, above the longest of them: the size must not tell the server which it is. Measured as it is sealed, a string inside JSON, where each quote counts twice. */
export const SIGNAL_LENGTH = 400;
const padded = (inner: Record<string, unknown>): Record<string, unknown> => inner.type !== "turn" && inner.type !== "command-receipt" ? inner
  : { ...inner, pad: "".padEnd(Math.max(0, SIGNAL_LENGTH - JSON.stringify(JSON.stringify({ ...inner, pad: "" })).length), "0") };
/** Questions whose text a new epoch says again, newest first. */
const MAX_REPEATED = 20;
/** Epoch numbers follow the clock, so a restarted host always starts above its last one. */
const EPOCH_ZERO_MS = Date.UTC(2026, 0, 1);

export class SealedHost {
  private epoch = 0;
  private epochStarted = 0;
  private content: Uint8Array = new Uint8Array(0);
  private agreement!: ReturnType<SealedCrypto["agreement"]>;
  private binding = "";
  private ctr = 0;
  private phones = new Map<string, Phone>();
  private sent: Array<{ ctr: number; digest: string }> = [];
  private live = new Map<string, string>();
  private reported = new Set<string>();
  /** Newest valid announcement of a paired phone the owner has not allowed yet. */
  private waiting = new Map<string, SealedKeyFrame>();
  private readonly approvals: SealedApprovals;
  private sinceKeyFrame = 0;
  private keyFrameAt = 0;
  private keyFrameOwed = false;
  private vouchOwed = false;
  /** Open questions whose text this epoch has not said again yet. */
  private repeatOwed: string[] = [];
  /** No epoch yet, or a phone was lost and the new epoch could not start: nothing more is sealed in the old one. */
  private rotationOwed = true;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ended = false;
  private quietUntil = 0;
  /** A refused key frame is answered with a new epoch at once, but not again and again. */
  private quickAt = -Infinity;
  /** How many Stops arrived. A message or Yes that was on its way before one no longer counts. */
  private stops = 0;
  /** What became of a message with an id: `null` when it was handed on, else what the phone was told. */
  private answers = new Map<string, string | null>();

  constructor(private readonly o: SealedHostOptions) {
    this.approvals = o.approvals ?? new Map();
    // Half a Yes to an earlier host counts for nothing here.
    for (const a of this.approvals.values()) { a.sealed.clear(); a.readable = false; }
  }

  private now() { return (this.o.now ?? Date.now)(); }

  /** One thing at a time: counters, key frames and epochs must reach the relay in order. */
  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Reads the peers and publishes the first key frame. Rejects when that failed; it may be called again. */
  async start(): Promise<void> {
    await this.run(async () => {
      if (this.ended) return;
      this.setLive(await this.o.peers());
      if (this.ended) return;
      if (this.rotationOwed || this.lost()) await this.rotate();
      else if (this.keyFrameOwed) await this.publishKeyFrame();
    });
    if (this.ended || this.timer) return;
    this.timer = setInterval(() => { void this.refresh(); }, PEERS_EVERY_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.phones.clear();
    this.waiting.clear();
    this.content = new Uint8Array(0);
  }

  private end(why: SealedEnd): void {
    if (this.ended) return;
    this.stop();
    this.o.onEnd?.(why);
  }

  /** Reads the phones, twice at most. False: they are not known now, so nothing may be done in a phone's name. */
  private async look(): Promise<boolean> {
    for (let attempt = 0; attempt < 2 && !this.ended; attempt++) {
      try {
        const peers = await this.o.peers();
        if (this.ended) return false;
        this.setLive(peers);
        return true;
      } catch (error) { if (statusOf(error) === 409) this.end("refused"); }
    }
    return false;
  }

  private async post(frame: AnySealedFrame): Promise<void> {
    try { await this.o.post(frame); }
    catch (error) {
      // The server counts a reader of this epoch as gone. Nothing more is sealed in it, whatever the list says.
      if (statusOf(error) === 409) this.rotationOwed = true;
      throw error;
    }
  }

  private listed(peers: SealedPeer[]): Map<string, string> {
    return new Map(peers.filter(p => isPhoneKid(p.kid) && isPublicKey(p.publicKey)).map(p => [p.kid, p.publicKey]));
  }

  /**
   * Whether the phone of a waiting message still counts. It is asked outside the queue, where a slow post would hold it up, so it
   * changes nothing here, and what this computer learned meanwhile counts as well: a slow old answer brings no phone back.
   */
  private async stillCounts(kid: string, publicKey: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2 && !this.ended; attempt++) {
      try {
        const live = this.listed(await this.o.peers());
        return !this.ended && live.get(kid) === publicKey && this.trusted(kid) === publicKey;
      } catch { /* once more */ }
    }
    return false;
  }

  private setLive(peers: SealedPeer[]): void {
    this.live = this.listed(peers);
    // A phone that left is told again when it comes back: the owner's list may have dropped its question meanwhile.
    const here = new Set([...this.live].map(([kid, publicKey]) => `${kid} ${publicKey}`));
    for (const name of this.reported) if (!here.has(name)) this.reported.delete(name);
    for (const [kid, publicKey] of this.live) {
      const name = `${kid} ${publicKey}`;
      if (this.o.allowed(kid) === publicKey) { this.reported.delete(name); continue; }
      if (this.reported.has(name)) continue;
      try { this.o.onUnknownPhone?.({ kid, publicKey }, new Set(this.live.keys())); this.reported.add(name); } catch { /* not noted: the next look tells it again */ }
    }
  }

  /** Allowed here AND still paired there, with one and the same key. */
  private trusted(kid: string): string | undefined {
    const key = this.o.allowed(kid);
    return key !== undefined && isPublicKey(key) && this.live.get(kid) === key ? key : undefined;
  }

  /** Regular look: who is still paired, who was allowed meanwhile, is the key frame still in the relay's buffer. */
  async refresh(): Promise<void> {
    await this.run(async () => {
      if (this.ended) return;
      // Without an answer nothing is known about the phones. What the owner removed here still leaves now.
      const looked = await this.look();
      if (this.ended) return;
      if (looked) for (const [actionId, open] of [...this.approvals]) this.grant(actionId, open);
      if (this.lost() || this.rotationOwed || this.now() - this.epochStarted > EPOCH_MAX_MS || this.ctr > EPOCH_MAX_EVENTS) return await this.rotate();
      for (const [kid, frame] of [...this.waiting]) {
        if (!this.live.has(kid)) { this.waiting.delete(kid); continue; }
        if (this.trusted(kid) === undefined) continue;
        this.waiting.delete(kid);
        await this.accept(frame);
      }
      if (this.keyFrameOwed || this.now() - this.keyFrameAt > KEY_FRAME_EVERY_MS) await this.publishKeyFrame();
      await this.repeat();
      if (this.vouchOwed) await this.vouch();
    }).catch(() => undefined);
  }

  /** A phone in this epoch that may not read any more. */
  private lost(): boolean { return [...this.phones].some(([kid, p]) => this.trusted(kid) !== p.publicKey); }

  private async rotate(): Promise<void> {
    this.rotationOwed = true;
    const { crypto: c, identity } = this.o;
    const epoch = Math.max(this.epoch + 1, Math.floor((this.now() - EPOCH_ZERO_MS) / 1000), 1);
    const agreement = c.agreement();
    const binding = await identity.sign(bindingStatement(identity.kid, toB64u(agreement.publicKey), this.o.sessionId, epoch));
    if (this.ended) return;
    // From here on nothing of the old epoch is used or accepted any more.
    this.epoch = epoch;
    this.epochStarted = this.now();
    this.agreement = agreement;
    this.binding = binding;
    this.content = c.random(32);
    this.ctr = 0;
    this.phones.clear();
    this.waiting.clear();
    this.sent = [];
    this.vouchOwed = false;
    this.rotationOwed = false;
    this.repeatOwed = [...this.approvals.keys()].slice(-MAX_REPEATED);
    await this.publishKeyFrame();
    await this.repeat();
  }

  /** A phone that joins this epoch needs the text of the questions that are still open. */
  private async repeat(): Promise<void> {
    for (let actionId = this.repeatOwed[0]; actionId !== undefined; actionId = this.repeatOwed[0]) {
      const open = this.approvals.get(actionId);
      if (open) await this.sendInner({ type: "approval-dialog", actionId, kind: open.kind, dialogText: open.text }, true);
      this.repeatOwed.shift();
    }
  }

  private async publishKeyFrame(): Promise<void> {
    const frame: SealedKeyFrame = {
      type: SEALED_KEY, v: 1, suite: SEALED_SUITE, epoch: this.epoch,
      sender: { keyId: this.o.identity.kid, agreementPub: toB64u(this.agreement.publicKey), binding: this.binding },
      wraps: [...this.phones.values()].map(p => p.wrap),
    };
    this.keyFrameOwed = true;
    await this.post(frame);
    this.keyFrameOwed = false;
    this.sinceKeyFrame = 0;
    this.keyFrameAt = this.now();
  }

  /** Tell phones that joined late which of the buffered events were really ours. */
  private async vouch(): Promise<void> {
    this.vouchOwed = true;
    if (this.sent.length) await this.sendInner({ type: "vouch", frames: this.sent.slice(-RELAY_BUFFER) }, false);
    this.vouchOwed = false;
  }

  /** Seal and post one event. Rejects when the relay did not take it; the mirror is best effort. */
  event(inner: Record<string, unknown>): Promise<void> {
    return this.run(async () => {
      if (this.ended) throw new Error("sealed session is over");
      if (this.now() < this.quietUntil) throw Object.assign(new Error("the relay refuses this session at the moment"), { status: 409 });
      try { await this.deliver(inner); }
      catch (error) {
        if (statusOf(error) !== 409) throw error;
        if (!(await this.look())) throw error;
        try { await this.deliver(inner); }
        catch (second) {
          if (statusOf(second) === 409) this.quietUntil = this.now() + QUIET_MS;
          throw second;
        }
      }
    });
  }

  private async deliver(inner: Record<string, unknown>): Promise<void> {
    if (this.rotationOwed || this.lost()) await this.rotate();
    if (this.keyFrameOwed || this.sinceKeyFrame >= KEY_FRAME_EVERY_EVENTS) await this.publishKeyFrame();
    await this.repeat();
    if (this.vouchOwed) await this.vouch();
    if (this.ended) throw new Error("sealed session is over");
    await this.sendInner(inner, true);
  }

  private async sendInner(inner: Record<string, unknown>, remember: boolean): Promise<void> {
    const { crypto: c, sessionId, identity: { kid } } = this.o;
    const ctr = ++this.ctr;
    const p = JSON.stringify(padded(inner));
    const digest = eventDigest(c, sessionId, this.epoch, kid, ctr, p);
    const m = Object.fromEntries([...this.phones].map(([phone, k]) => [phone, eventMac(c, k.authKey, digest)]));
    if (remember) {
      this.sent.push({ ctr, digest: toB64u(digest) });
      if (this.sent.length > RELAY_BUFFER) this.sent.shift();
    }
    this.sinceKeyFrame++;
    await this.post(seal(c, this.content, sessionId, "events", this.epoch, kid, ctr, { p, m }));
  }

  /** The text goes sealed, first; the relay gets only the ids. Returns the readable part to post. */
  async approval(actionId: string, kind: string, dialogText: string): Promise<{ type: "approval-request"; actionId: string; kind: string; dialogText: string }> {
    this.approvals.delete(actionId);
    this.approvals.set(actionId, { kind, text: dialogText, dialog: dialogDigest(this.o.crypto, dialogText), sealed: new Set(), readable: false });
    if (this.approvals.size > MAX_APPROVALS) this.approvals.delete(this.approvals.keys().next().value!);
    // Refused for the moment: the text is owed (repeat) and goes with the next event, look or epoch. The question itself goes
    // out now, so that the phone has something to put the text to; until then it offers only No.
    try { await this.event({ type: "approval-dialog", actionId, kind, dialogText }); }
    catch (error) {
      if (this.ended || statusOf(error) !== 409) throw error;
      if (!this.repeatOwed.includes(actionId)) this.repeatOwed.push(actionId);
    }
    return { type: "approval-request", actionId, kind, dialogText: APPROVAL_PLACEHOLDER };
  }

  // ── from the phone ─────────────────────────────────────────────────────

  /** A readable command. Stop and No are always honoured, also when sealing has ended; Yes only together with the sealed Yes. */
  readable(command: Record<string, unknown>): void {
    if (command.type === "kill" || command.type === "reject") {
      if (command.type === "reject") this.approvals.delete(String(command.actionId));
      else {
        this.stops++;
        for (const a of this.approvals.values()) { a.sealed.clear(); a.readable = false; }
      }
      this.o.onCommand(command);
    } else if (command.type === "approve" && !this.ended) {
      const actionId = String(command.actionId);
      const open = this.approvals.get(actionId);
      if (!open) return;
      open.readable = true;
      void this.run(() => this.settle(actionId, open)).catch(() => undefined);
    }
  }

  private ready(open: Approval): boolean {
    return open.readable && [...open.sealed].some(by => this.trusted(by) !== undefined);
  }
  /** Both halves are here: is the phone that said Yes still one? Without an answer the question stays open for the next regular look. */
  private async settle(actionId: string, open: Approval): Promise<void> {
    if (!this.ended && this.ready(open) && await this.look()) this.grant(actionId, open);
  }
  /** Only right after a look. A No, a Stop or a new text that came meanwhile has changed the question. */
  private grant(actionId: string, open: Approval): void {
    if (this.ended || this.approvals.get(actionId) !== open || !this.ready(open)) return;
    this.approvals.delete(actionId);
    this.o.onCommand({ type: "approve", actionId });
  }

  /** A sealed frame as the relay delivered it. Anything that does not verify is dropped without a word. */
  async receive(raw: unknown): Promise<void> {
    const frame = parseSealed(raw);
    if (!frame) return;
    const { stops } = this;
    await this.run(async () => {
      if (this.ended || frame.epoch !== this.epoch) return;
      if (frame.type === SEALED_KEY) return await this.announced(frame);
      const phone = this.phones.get(frame.kid);
      if (!phone || this.trusted(frame.kid) !== phone.publicKey || frame.ctr <= phone.lastCtr) return;
      let inner: unknown;
      try { inner = open(this.o.crypto, phone.commandKey, this.o.sessionId, "commands", frame); } catch { return; }
      phone.lastCtr = frame.ctr;
      const command = inner as Record<string, unknown> | null;
      if (stops !== this.stops) { this.dropped(command, "refused_not_running"); return; }
      if (command?.type === "steer") {
        const told = this.answers.get(String(command.commandId));
        if (told) { this.dropped(command, told); return; }
        const looked = await this.look();
        // Its phone was removed: nobody is told anything.
        if (looked && this.trusted(frame.kid) !== phone.publicKey) return;
        // Without the phones it is certainly not handed on, now or later. That is another answer than "not known".
        if (!looked || stops !== this.stops) this.dropped(command, looked ? "refused_not_running" : "refused_not_taken");
        else if (this.waited(raw) <= COMMAND_MAX_AGE_MS || !this.dropped(command, "refused_expired")) {
          this.answered(command, null);
          this.o.onCommand(command, async () => stops === this.stops && await this.stillCounts(frame.kid, phone.publicKey) && stops === this.stops);
        }
      } else if (command?.type === "approve" && typeof command.actionId === "string") {
        const open = this.approvals.get(command.actionId);
        if (!open || open.dialog !== command.dialog) return;
        open.sealed.add(frame.kid);
        await this.settle(command.actionId, open);
      }
    }).catch(() => undefined);
  }

  /** How long a command was under way, both times from the server: this computer's clock may be wrong or set anew. Not known: 0, nothing is refused for its age. */
  private waited(raw: unknown): number {
    const sent = Date.parse(String((raw as { ts?: unknown }).ts));
    const waited = (this.o.serverTime?.() ?? NaN) - sent;
    return Number.isFinite(waited) ? waited : 0;
  }

  /** False: this message carries no id (or receipts are off), so nothing can be told about it here. */
  private answered(command: Record<string, unknown> | null, outcome: string | null): boolean {
    const id = command?.type === "steer" ? command.commandId : undefined;
    if (!this.o.receipts || typeof id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return false;
    // Handed on before: whoever took it answers, and nothing else is said about it.
    if (this.answers.get(id) === null) return false;
    this.answers.set(id, outcome);
    if (this.answers.size > MAX_ANSWERS) this.answers.delete(this.answers.keys().next().value!);
    return true;
  }

  /** Tells the phone, sealed, that its message was not handed on. Not awaited: the queue this runs in also carries the answer. */
  private dropped(command: Record<string, unknown> | null, outcome: string): boolean {
    const id = command?.type === "steer" ? command.commandId : undefined;
    if (this.o.receipts && typeof id === "string" && this.o.taken?.(id)) { // it may have run: the true answer is there, not here
      this.answered(command, null);
      this.o.onCommand(command!, async () => false);
      return true;
    }
    if (!this.answered(command, outcome)) return false;
    void this.event({ type: "command-receipt", commandId: command!.commandId, outcome }).catch(() => undefined);
    return true;
  }

  private async announced(frame: SealedKeyFrame): Promise<void> {
    const { keyId, agreementPub } = frame.sender;
    if (frame.wraps.length || !isPhoneKid(keyId)) return;
    const known = this.phones.get(keyId);
    if (known && (known.agreementPub === agreementPub || known.retired.has(agreementPub))) return;
    // A phone paired a moment ago is not in the last list yet.
    if (!this.live.has(keyId) && !(await this.look())) return;
    const listed = this.live.get(keyId);
    if (listed === undefined || !verifyBinding(this.o.crypto, listed, frame, this.o.sessionId)) return;
    if (this.trusted(keyId) === undefined) { this.waiting.set(keyId, frame); return; }
    await this.accept(frame);
  }

  private async accept(frame: SealedKeyFrame): Promise<void> {
    const { crypto: c, sessionId, identity } = this.o;
    const { keyId, agreementPub } = frame.sender;
    const publicKey = this.trusted(keyId);
    if (frame.epoch !== this.epoch || publicKey === undefined || !verifyBinding(c, publicKey, frame, sessionId)) return;
    const known = this.phones.get(keyId);
    // Whoever has to go goes first: this epoch is over, and the phone announces itself for the next one.
    if (this.rotationOwed || this.lost()) return await this.rotate();
    if (!known && this.phones.size >= MAX_WRAPS) return;
    if (known && known.retired.size >= MAX_REJOINS) return await this.rotate();
    let shared: Uint8Array;
    try { shared = this.agreement.shared(fromB64u(agreementPub)); } catch { return; }
    // A restarted phone brings a new agreement key, so its counter may start again: the command key is new as well.
    const kek = derive(c, shared, sessionId, wrapContext(this.epoch, identity.kid, keyId));
    this.phones.set(keyId, {
      publicKey, agreementPub, lastCtr: 0,
      commandKey: derive(c, shared, sessionId, commandContext(this.epoch, keyId, identity.kid)),
      authKey: derive(c, shared, sessionId, eventAuthContext(this.epoch, identity.kid, keyId)),
      wrap: wrapFor(c, kek, this.content, this.epoch, identity.kid, keyId),
      retired: known ? new Set([...known.retired, known.agreementPub]) : new Set(),
    });
    this.vouchOwed = true;
    try {
      await this.publishKeyFrame();
      await this.vouch();
    } catch (error) {
      if (statusOf(error) !== 409 || this.now() - this.quickAt < QUIET_MS) throw error;
      this.quickAt = this.now();
      if (await this.look()) await this.rotate();
    }
  }
}
