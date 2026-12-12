/** YENI-19: session tokens live in the OS keychain, never as plaintext in config.json. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { clearConfig, loadConfig, saveConfig, SESSION_KEYCHAIN_SERVICE, type Config } from "../config";
import { setSecretBackend } from "../secret-store";

const TOKEN = "tok-SECRET-access-123456";
const REFRESH = "tok-SECRET-refresh-654321";
let dir = "";
let path = "";
let kc = memorySecrets();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "braavo-kc-"));
  path = join(dir, "config.json");
  kc = memorySecrets();
  setSecretBackend(kc.backend);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const cfg = (): Config => ({ apiUrl: "https://braavolabs.com/api/v1", token: TOKEN, refreshToken: REFRESH, defaultCompany: "c1" });
const onDisk = () => readFileSync(path, "utf8");

describe("session tokens in the OS keychain", () => {
  it("save leaves no plaintext token on disk and load round-trips through the keychain", () => {
    saveConfig(cfg(), path);
    expect(onDisk()).not.toContain(TOKEN);
    expect(onDisk()).not.toContain(REFRESH);
    expect(onDisk()).not.toMatch(/"(token|refreshToken)"/);
    expect(JSON.parse(onDisk()).defaultCompany).toBe("c1");
    expect(kc.values()).toEqual(expect.arrayContaining([TOKEN, REFRESH]));
    const loaded = loadConfig(path);
    expect(loaded.token).toBe(TOKEN);
    expect(loaded.refreshToken).toBe(REFRESH);
  });

  it("migrates a legacy plaintext file once: tokens move to the keychain, other settings stay", () => {
    writeFileSync(path, JSON.stringify(cfg()), { mode: 0o600 });
    const first = loadConfig(path);
    expect(first.token).toBe(TOKEN);
    expect(onDisk()).not.toContain(TOKEN);
    expect(onDisk()).not.toContain(REFRESH);
    expect(JSON.parse(onDisk())).toMatchObject({ apiUrl: "https://braavolabs.com/api/v1", defaultCompany: "c1" });
    expect(kc.values()).toEqual(expect.arrayContaining([TOKEN, REFRESH]));

    const sets = kc.log.filter((e) => e.op === "set").length;
    expect(sets).toBe(2);
    const second = loadConfig(path);
    expect(second.token).toBe(TOKEN);
    expect(kc.log.filter((e) => e.op === "set").length).toBe(sets); // not migrated again
  });

  it("logout (clearConfig) deletes the tokens from the keychain", () => {
    saveConfig(cfg(), path);
    expect(kc.items.size).toBe(2);
    clearConfig(path);
    expect(kc.items.size).toBe(0);
    expect(existsSync(path)).toBe(false);
    expect(loadConfig(path).token).toBeUndefined();
  });

  it("uses the dedicated session service name", () => {
    saveConfig(cfg(), path);
    expect(kc.log.filter((e) => e.op === "set").every((e) => e.service === SESSION_KEYCHAIN_SERVICE)).toBe(true);
  });

  it("unusable keychain: warns once and falls back to the 0600 file (documented policy), still working", () => {
    const broken = memorySecrets({ broken: true });
    setSecretBackend(broken.backend);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    saveConfig(cfg(), path);
    expect(onDisk()).toContain(TOKEN); // explicit, warned fallback
    expect(write.mock.calls.some((c) => String(c[0]).includes("keychain unavailable"))).toBe(true);
    expect(loadConfig(path).token).toBe(TOKEN);
  });
});
