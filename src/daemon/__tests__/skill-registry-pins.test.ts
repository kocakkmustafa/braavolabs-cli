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
  it("ships empty: no real pin is set until the founder approves one", () => {
    expect(SKILL_REGISTRY_PUBLIC_KEY).toBe("");
    expect(SKILL_REGISTRY_STANDBY_KEY).toBe("");
    expect(builtinPins()).toEqual({ active: "", standby: "" });
    expect(effectivePin()).toBe("");
    expect(effectivePin(builtinPins(), rotate())).toBe("");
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
