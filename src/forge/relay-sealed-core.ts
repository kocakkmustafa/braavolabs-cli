/**
 * Sealed relay frames v1: strings, checks and operations shared by the host
 * (relay-sealed-host.ts) and the phone. Contract: platform
 * docs/relay-sealed-envelope.md; fixed vectors: sealed-v1.json.
 *
 * This file is kept byte for byte the same in the CLI, the desktop app and
 * the phone app. It has no import and no platform call: every cryptographic
 * operation is injected, so each app uses what its runtime offers.
 */

/** Primitives. `gcmOpen` throws when the tag is wrong; `verify` never throws. */
export interface SealedCrypto {
  random(length: number): Uint8Array;
  agreement(): { publicKey: Uint8Array; shared(theirPublicKey: Uint8Array): Uint8Array };
  hkdfSha256(input: Uint8Array, salt: Uint8Array, info: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  /** AES-256-GCM; the 16-byte tag follows the ciphertext. */
  gcmSeal(key: Uint8Array, nonce: Uint8Array, plain: Uint8Array, aad: Uint8Array): Uint8Array;
  gcmOpen(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array;
  /** ES256 with an uncompressed P-256 public key in hex and a raw r||s signature. */
  verify(publicKeyHex: string, signature: Uint8Array, message: Uint8Array): boolean;
  encode(text: string): Uint8Array;
  /** Strict UTF-8: throws on malformed input. */
  decode(bytes: Uint8Array): string;
}

/** An enrolled identity key. The private half stays wherever it lives. */
export interface SealedSigner { kid: string; sign(statement: string): Promise<string> }
export interface SealedPeer { kid: string; publicKey: string }

export const SEALED = "sealed";
export const SEALED_KEY = "sealed-key";
export const SEALED_SUITE = "X25519-HKDF-SHA256-A256GCM";
export const APPROVAL_PLACEHOLDER = "Sealed approval: open it on your paired device";
export const MAX_WRAPS = 8;
/** The relay keeps this many frames; a vouch never needs to name more. */
export const RELAY_BUFFER = 250;

export interface SealedFrame { type: "sealed"; v: 1; suite: typeof SEALED_SUITE; epoch: number; kid: string; ctr: number; nonce: string; ct: string }
export interface SealedWrap { keyId: string; nonce: string; ct: string }
export interface SealedKeyFrame {
  type: "sealed-key"; v: 1; suite: typeof SEALED_SUITE; epoch: number;
  sender: { keyId: string; agreementPub: string; binding: string };
  wraps: SealedWrap[];
}
export type AnySealedFrame = SealedFrame | SealedKeyFrame;
export type Direction = "events" | "commands";

// ── base64url without padding ───────────────────────────────────────────

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const VALUES = new Map([...ALPHABET].map((c, i) => [c.charCodeAt(0), i] as const));

export function toB64u(bytes: Uint8Array): string {
  const parts: string[] = [];
  let part = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    part += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]!;
    if (i + 1 < bytes.length) part += ALPHABET[(n >> 6) & 63]!;
    if (i + 2 < bytes.length) part += ALPHABET[n & 63]!;
    if (part.length > 8192) { parts.push(part); part = ""; }
  }
  return parts.join("") + part;
}

/** Canonical only: a string that would encode back differently is refused. */
export function fromB64u(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new Error("base64url");
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0, held = 0, at = 0;
  for (let i = 0; i < text.length; i++) {
    const v = VALUES.get(text.charCodeAt(i));
    if (v === undefined) throw new Error("base64url");
    held = (held << 6) | v;
    bits += 6;
    if (bits >= 8) { bits -= 8; out[at++] = (held >> bits) & 255; held &= (1 << bits) - 1; }
  }
  if (held !== 0) throw new Error("base64url");
  return out;
}

// ── canonical strings ───────────────────────────────────────────────────

export const bindingStatement = (kid: string, agreementPub: string, sessionId: string, epoch: number) =>
  `braavo.relay.agreement.v1\n${kid}\n${agreementPub}\n${sessionId}\n${epoch}`;
export const wrapContext = (epoch: number, hostKid: string, phoneKid: string) =>
  `braavo.relay.sealed.v1/wrap\n${epoch}\n${hostKid}\n${phoneKid}`;
export const commandContext = (epoch: number, phoneKid: string, hostKid: string) =>
  `braavo.relay.sealed.v1/commands\n${epoch}\n${phoneKid}\n${hostKid}`;
export const eventAuthContext = (epoch: number, hostKid: string, phoneKid: string) =>
  `braavo.relay.sealed.v1/event-auth\n${epoch}\n${hostKid}\n${phoneKid}`;
export const frameContext = (sessionId: string, direction: Direction, epoch: number, kid: string, ctr: number) =>
  `braavo.relay.sealed.v1/frame\n${sessionId}\n${direction}\n${epoch}\n${kid}\n${ctr}`;

/** What two people compare: 80 bits of SHA-256 over the public key's lowercase hex. */
export function fingerprint(c: SealedCrypto, publicKeyHex: string): string {
  const hex = [...c.sha256(c.encode(publicKeyHex)).subarray(0, 10)].map(b => b.toString(16).padStart(2, "0")).join("");
  return hex.toUpperCase().match(/.{4}/g)!.join(" ");
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PHONE_KID = new RegExp(`^phone\\.${UUID}\\.${UUID}$`);
/** The lasting key of a phone. A paired key (`device.…`) is not an identity of a sealed session. */
export const isPhoneKid = (v: unknown): v is string => typeof v === "string" && PHONE_KID.test(v);

export const isPublicKey = (v: unknown): v is string => typeof v === "string" && /^04[0-9a-f]{128}$/.test(v);

// ── strict parsing of what the relay delivers ───────────────────────────

const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const kidText = (v: unknown): v is string => typeof v === "string" && /^[\x21-\x7e]{1,200}$/.test(v);
const encoded = (v: unknown, length?: number): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v) && (length === undefined ? v.length <= 270_000 : v.length === length);
const positive = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max;

/** Is this relay payload meant for the sealed layer at all? */
export const isSealedPayload = (raw: unknown): boolean => plain(raw) && (raw.type === SEALED || raw.type === SEALED_KEY);

/** The relay adds sessionId, seq and ts; everything else must be exactly the frame. Null when it is not. */
export function parseSealed(raw: unknown): AnySealedFrame | null {
  if (!plain(raw)) return null;
  const { sessionId: _s, seq: _q, ts: _t, ...f } = raw;
  if (f.v !== 1 || f.suite !== SEALED_SUITE || !positive(f.epoch, 2_147_483_647)) return null;
  if (f.type === SEALED) {
    return only(f, ["type", "v", "suite", "epoch", "kid", "ctr", "nonce", "ct"]) && kidText(f.kid) &&
      positive(f.ctr, Number.MAX_SAFE_INTEGER) && encoded(f.nonce, 16) && encoded(f.ct) ? f as unknown as SealedFrame : null;
  }
  if (f.type !== SEALED_KEY || !only(f, ["type", "v", "suite", "epoch", "sender", "wraps"])) return null;
  const { sender, wraps } = f;
  if (!plain(sender) || !only(sender, ["keyId", "agreementPub", "binding"]) || !kidText(sender.keyId) ||
      !encoded(sender.agreementPub, 43) || !encoded(sender.binding, 86)) return null;
  if (!Array.isArray(wraps) || wraps.length > MAX_WRAPS || new Set(wraps.map(w => plain(w) ? w.keyId : w)).size !== wraps.length) return null;
  return wraps.every(w => plain(w) && only(w, ["keyId", "nonce", "ct"]) && kidText(w.keyId) && encoded(w.nonce, 16) && encoded(w.ct, 64))
    ? f as unknown as SealedKeyFrame : null;
}

// ── operations ──────────────────────────────────────────────────────────

/** Compare without an early exit. */
export function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function derive(c: SealedCrypto, shared: Uint8Array, sessionId: string, info: string): Uint8Array {
  return c.hkdfSha256(shared, c.encode(sessionId), c.encode(info));
}

export function verifyBinding(c: SealedCrypto, publicKey: string, frame: SealedKeyFrame, sessionId: string): boolean {
  const { keyId, agreementPub, binding } = frame.sender;
  try { return c.verify(publicKey, fromB64u(binding), c.encode(bindingStatement(keyId, agreementPub, sessionId, frame.epoch))); }
  catch { return false; }
}

export function seal(c: SealedCrypto, key: Uint8Array, sessionId: string, direction: Direction, epoch: number, kid: string, ctr: number,
  value: unknown, nonce = c.random(12)): SealedFrame {
  const ct = c.gcmSeal(key, nonce, c.encode(JSON.stringify(value)), c.encode(frameContext(sessionId, direction, epoch, kid, ctr)));
  return { type: SEALED, v: 1, suite: SEALED_SUITE, epoch, kid, ctr, nonce: toB64u(nonce), ct: toB64u(ct) };
}

/** Throws when the frame was not made with this key for exactly this place. */
export function open(c: SealedCrypto, key: Uint8Array, sessionId: string, direction: Direction, f: SealedFrame): unknown {
  return JSON.parse(c.decode(c.gcmOpen(key, fromB64u(f.nonce), fromB64u(f.ct),
    c.encode(frameContext(sessionId, direction, f.epoch, f.kid, f.ctr)))));
}

export function wrapFor(c: SealedCrypto, kek: Uint8Array, contentKey: Uint8Array, epoch: number, hostKid: string, phoneKid: string,
  nonce = c.random(12)): SealedWrap {
  return { keyId: phoneKid, nonce: toB64u(nonce), ct: toB64u(c.gcmSeal(kek, nonce, contentKey, c.encode(wrapContext(epoch, hostKid, phoneKid)))) };
}

export function eventDigest(c: SealedCrypto, sessionId: string, epoch: number, hostKid: string, ctr: number, payload: string): Uint8Array {
  return c.sha256(c.encode(`${frameContext(sessionId, "events", epoch, hostKid, ctr)}\n${payload}`));
}
export const eventMac = (c: SealedCrypto, authKey: Uint8Array, digest: Uint8Array): string =>
  toB64u(c.hmacSha256(authKey, digest).subarray(0, 16));

/** Digest of an approval text; the phone's sealed yes names it, so a yes counts only for the text that was read. */
export const dialogDigest = (c: SealedCrypto, dialogText: string): string => toB64u(c.sha256(c.encode(dialogText)));

/** Plaintext of a sealed event: the inner event as text, and one MAC per phone. */
export interface EventEnvelope { p: string; m: Record<string, string> }
export function parseEnvelope(v: unknown): EventEnvelope {
  if (!plain(v) || !only(v, ["p", "m"]) || typeof v.p !== "string" || !plain(v.m) || Object.keys(v.m).length > MAX_WRAPS ||
      !Object.values(v.m).every(m => encoded(m, 22))) throw new Error("not an event");
  return v as unknown as EventEnvelope;
}
