import { createPublicKey, verify } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_REGISTRY_PUBLIC_KEY } from "./skill-registry-key";

/**
 * Registry key pin list (EK3-01 option J, BRA-371): the build pins an ACTIVE public key and an
 * offline STANDBY public key (base64 SPKI, ed25519). Only the active key verifies manifests and
 * revocation lists until a rotation arrives. A rotation is a statement
 * `{ version, kind, from: <active pin>, to: <standby pin>, issuedAt }` signed by the STANDBY
 * private key (held offline), so a stolen active key cannot forge or block it and a lost active
 * key can still be retired. After a verified rotation only the standby verifies; the old active
 * key is never trusted again on this machine. A build without an active pin has no use for the standby
 * alone: it verifies no signature, no rotation can be used and the market stays closed.
 */
export const SKILL_REGISTRY_STANDBY_KEY = "MCowBQYDK2VwAyEAUoV4XkqZx4T+DTXooka+k2uciWsJ23spCkoJL3WkmK0=";

export interface PinList { active: string; standby: string }
export interface KeyRotation { signedRotation: string; signature: string }
export const ROTATION_FILE = ".key-rotation.json";

export const builtinPins = (): PinList => ({ active: SKILL_REGISTRY_PUBLIC_KEY, standby: SKILL_REGISTRY_STANDBY_KEY });

/** The key as a verified ed25519 public key object, or null. Strict: canonical 60-char base64 SPKI only. */
export function spkiKey(key: string) {
  if (typeof key !== "string" || key.length !== 60) return null;
  try {
    const parsed = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    return parsed.asymmetricKeyType === "ed25519" &&
      parsed.export({ format: "der", type: "spki" }).toString("base64") === key ? parsed : null;
  } catch { return null; }
}

export function verifySignature(text: string, signature: string, key: string): boolean {
  const signer = spkiKey(key);
  if (!signer || typeof text !== "string" || typeof signature !== "string" || signature.length !== 88) return false;
  try {
    const bytes = Buffer.from(signature, "base64");
    return bytes.length === 64 && bytes.toString("base64") === signature && verify(null, Buffer.from(text), signer, bytes);
  } catch { return false; }
}

/** A usable pin list: both keys valid, distinct. */
export const pinsComplete = (pins: PinList): boolean =>
  !!spkiKey(pins.active) && !!spkiKey(pins.standby) && pins.active !== pins.standby;

/** True only when the rotation is a well-formed statement from the pinned active to the pinned standby, signed by the standby. */
export function verifyRotation(rotation: KeyRotation | null | undefined, pins: PinList = builtinPins()): boolean {
  if (!rotation || !pinsComplete(pins)) return false;
  if (!verifySignature(rotation.signedRotation, rotation.signature, pins.standby)) return false;
  try {
    const d = JSON.parse(rotation.signedRotation);
    return d?.version === 1 && d.kind === "registry-key-rotation" && d.from === pins.active && d.to === pins.standby &&
      typeof d.issuedAt === "string" && Number.isFinite(Date.parse(d.issuedAt));
  } catch { return false; }
}

/** The one key that verifies registry signatures: the standby after a verified rotation, else the active pin ("" when none). */
export function effectivePin(pins: PinList = builtinPins(), rotation: KeyRotation | null = null): string {
  if (!spkiKey(pins.active)) return "";
  return verifyRotation(rotation, pins) ? pins.standby : pins.active;
}

/** The stored rotation when it verifies against the pins; else null. Never throws. */
export function loadRotation(skillsDir: string, pins: PinList = builtinPins()): KeyRotation | null {
  try {
    const raw = JSON.parse(readFileSync(join(skillsDir, ROTATION_FILE), "utf8")) as KeyRotation;
    const rotation = { signedRotation: raw.signedRotation, signature: raw.signature };
    return verifyRotation(rotation, pins) ? rotation : null;
  } catch { return null; }
}

/** True when a rotation file exists but does not verify (damaged, unreadable or foreign): callers must fail closed. */
export function rotationFileInvalid(skillsDir: string, pins: PinList = builtinPins()): boolean {
  try { readFileSync(join(skillsDir, ROTATION_FILE)); } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; }
  return loadRotation(skillsDir, pins) === null && !superseded(skillsDir, pins);
}

/** A rotation that this build has already absorbed: its target is now the active pin and it is signed by that pin. Harmless, not damage. */
export function absorbed(rotation: KeyRotation, pins: PinList): boolean {
  try {
    const d = JSON.parse(rotation.signedRotation);
    return d?.version === 1 && d.kind === "registry-key-rotation" && d.to === pins.active && d.from !== pins.standby && verifySignature(rotation.signedRotation, rotation.signature, pins.active);
  } catch { return false; }
}
function superseded(skillsDir: string, pins: PinList): boolean {
  try { return absorbed(JSON.parse(readFileSync(join(skillsDir, ROTATION_FILE), "utf8")) as KeyRotation, pins); } catch { return false; }
}

/** Verify and store a rotation (atomic replace). Throws on an invalid one; storing the same rotation again is fine. */
export function saveRotation(skillsDir: string, rotation: KeyRotation, pins: PinList = builtinPins()): void {
  if (!verifyRotation(rotation, pins)) throw new Error("the key rotation does not verify against this build's pinned keys");
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const target = join(skillsDir, ROTATION_FILE);
  const pending = `${target}.pending`;
  rmSync(pending, { force: true });
  writeFileSync(pending, JSON.stringify({ signedRotation: rotation.signedRotation, signature: rotation.signature }), { mode: 0o600, flag: "wx" });
  renameSync(pending, target);
}
