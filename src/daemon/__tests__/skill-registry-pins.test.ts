import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SKILL_REGISTRY_PUBLIC_KEY } from "../skill-registry-key";
import {
  builtinPins,
  effectivePin,
  type KeyRotation,
  loadRotation,
  type PinList,
  pinsComplete,
  ROTATION_FILE,
  SKILL_REGISTRY_STANDBY_KEY,
  saveRotation,
  spkiKey,
  verifyRotation,
} from "../skill-registry-pins";

// Ephemeral synthetic keys only; nothing here reads a real key, backup or keychain.
const gen = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
};
const active = gen();
const standby = gen();
const stranger = gen();
const pins: PinList = { active: active.spki, standby: standby.spki };
const statement = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    kind: "registry-key-rotation",
    from: active.spki,
    to: standby.spki,
    issuedAt: "2026-12-21T12:00:00.000Z",
    ...over,
  });
const rotate = (text = statement(), by = standby): KeyRotation => ({
  signedRotation: text,
  signature: sign(null, Buffer.from(text), by.privateKey).toString("base64"),
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pins-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("pin list (EK3-01 J)", () => {
  it("ships an active and a standby key, both real ed25519 keys, and the two differ", () => {
    // The exact values stand here a second time on purpose: a changed pin must never pass unnoticed.
    expect(builtinPins()).toEqual({ active: SKILL_REGISTRY_PUBLIC_KEY, standby: SKILL_REGISTRY_STANDBY_KEY });
    expect(SKILL_REGISTRY_PUBLIC_KEY).toBe("MCowBQYDK2VwAyEAYnLAspGO6ZgCzl66phZGfBT2gNnG0eIGcMg6BBgG3/k=");
    expect(SKILL_REGISTRY_STANDBY_KEY).toBe("MCowBQYDK2VwAyEAUoV4XkqZx4T+DTXooka+k2uciWsJ23spCkoJL3WkmK0=");
    expect(spkiKey(SKILL_REGISTRY_STANDBY_KEY)?.asymmetricKeyType).toBe("ed25519");
    expect(spkiKey(SKILL_REGISTRY_PUBLIC_KEY)?.asymmetricKeyType).toBe("ed25519");
    expect(pinsComplete(builtinPins())).toBe(true);
    expect(effectivePin()).toBe(SKILL_REGISTRY_PUBLIC_KEY);
  });

  it("the shipped pair takes a key change from nobody but the shipped standby", () => {
    const text = statement({ from: SKILL_REGISTRY_PUBLIC_KEY, to: SKILL_REGISTRY_STANDBY_KEY });
    for (const by of [active, standby, stranger]) {
      expect(verifyRotation(rotate(text, by))).toBe(false);
      expect(effectivePin(builtinPins(), rotate(text, by))).toBe(SKILL_REGISTRY_PUBLIC_KEY);
      expect(() => saveRotation(dir, rotate(text, by))).toThrow();
    }
    expect(existsSync(join(dir, ROTATION_FILE))).toBe(false);
  });

  it("the shipped standby alone opens nothing: no key verifies, and no rotation is usable or stored", () => {
    const lone: PinList = { active: "", standby: SKILL_REGISTRY_STANDBY_KEY };
    const toStandby = statement({ to: SKILL_REGISTRY_STANDBY_KEY });
    const fromNothing = statement({ from: "", to: SKILL_REGISTRY_STANDBY_KEY });
    expect(pinsComplete(lone)).toBe(false);
    expect(effectivePin(lone)).toBe("");
    for (const text of [statement(), toStandby, fromNothing]) {
      for (const by of [active, standby, stranger]) {
        expect(verifyRotation(rotate(text, by), lone)).toBe(false);
        expect(effectivePin(lone, rotate(text, by))).toBe("");
        expect(() => saveRotation(dir, rotate(text, by), lone)).toThrow();
      }
    }
    expect(existsSync(join(dir, ROTATION_FILE))).toBe(false);
  });

  it("beside an active key, a change to the shipped standby is refused unless the standby itself signed it", () => {
    const shipped: PinList = { active: active.spki, standby: SKILL_REGISTRY_STANDBY_KEY };
    expect(pinsComplete(shipped)).toBe(true);
    for (const by of [active, standby, stranger]) {
      const forged = rotate(statement({ to: SKILL_REGISTRY_STANDBY_KEY }), by);
      expect(verifyRotation(forged, shipped)).toBe(false);
      expect(effectivePin(shipped, forged)).toBe(active.spki);
      expect(() => saveRotation(dir, forged, shipped)).toThrow();
    }
  });

  it("uses the active key until a rotation verifies", () => {
    expect(effectivePin(pins, null)).toBe(active.spki);
    expect(pinsComplete(pins)).toBe(true);
  });

  it("switches to the standby only on a rotation signed by the standby from the pinned active", () => {
    expect(verifyRotation(rotate(), pins)).toBe(true);
    expect(effectivePin(pins, rotate())).toBe(standby.spki);
  });

  it("rejects a rotation signed by the active key, a stranger, or with a tampered signature", () => {
    expect(verifyRotation(rotate(statement(), active), pins)).toBe(false);
    expect(verifyRotation(rotate(statement(), stranger), pins)).toBe(false);
    const good = rotate();
    const flipped = Buffer.from(good.signature, "base64");
    flipped[0] ^= 1;
    expect(verifyRotation({ ...good, signature: flipped.toString("base64") }, pins)).toBe(false);
    expect(effectivePin(pins, rotate(statement(), active))).toBe(active.spki);
  });

  it("rejects a rotation whose statement names other keys, kind, version or time, or is not JSON", () => {
    for (const over of [
      { from: stranger.spki },
      { to: stranger.spki },
      { kind: "other" },
      { version: 2 },
      { issuedAt: "soon" },
    ]) {
      expect(verifyRotation(rotate(statement(over)), pins)).toBe(false);
    }
    expect(verifyRotation(rotate("not json"), pins)).toBe(false);
    expect(verifyRotation(null, pins)).toBe(false);
  });

  it("is inert with an incomplete or degenerate pin list", () => {
    expect(verifyRotation(rotate(), { active: active.spki, standby: "" })).toBe(false);
    expect(verifyRotation(rotate(), { active: standby.spki, standby: standby.spki })).toBe(false);
    expect(pinsComplete({ active: "x", standby: standby.spki })).toBe(false);
    expect(effectivePin({ active: "", standby: standby.spki }, rotate())).toBe("");
    // Even a statement the standby really signed cannot be used or stored while the active pin is empty.
    const alone: PinList = { active: "", standby: standby.spki };
    const genuine = rotate(statement({ from: "" }));
    expect(verifyRotation(genuine, alone)).toBe(false);
    expect(() => saveRotation(dir, genuine, alone)).toThrow();
  });

  it("stores a verified rotation, reloads it, and refuses to store or load an invalid one", () => {
    expect(loadRotation(dir, pins)).toBeNull();
    expect(() => saveRotation(dir, rotate(statement(), stranger), pins)).toThrow();
    expect(existsSync(join(dir, ROTATION_FILE))).toBe(false);
    saveRotation(dir, rotate(), pins);
    saveRotation(dir, rotate(), pins);
    expect(loadRotation(dir, pins)).toEqual(rotate());
    expect(effectivePin(pins, loadRotation(dir, pins))).toBe(standby.spki);
    writeFileSync(join(dir, ROTATION_FILE), JSON.stringify(rotate(statement(), stranger)));
    expect(loadRotation(dir, pins)).toBeNull();
    writeFileSync(join(dir, ROTATION_FILE), "{broken");
    expect(loadRotation(dir, pins)).toBeNull();
    expect(readFileSync(join(dir, ROTATION_FILE), "utf8")).toBe("{broken");
  });
});
