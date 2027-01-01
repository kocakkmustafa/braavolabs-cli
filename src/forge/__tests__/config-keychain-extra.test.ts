/** YENI-19 r2 extra guards: fallback file mode, service names, disabled backend, pair deletion, fallback warning text. */
import "../../test-support/no-real-keychain";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { loadConfig, loadConfigStrict, resetSessionKeychainState, saveConfig, SESSION_KEYCHAIN_SERVICE } from "../config";
import { KEYCHAIN_SERVICE } from "../keys";
import { getSecretBackend, KeychainDisabledError, setSecretBackend } from "../secret-store";
import { expectMode } from "../../test-support/platform";

let dir = "";
let path = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "braavo-kcx-"));
  path = join(dir, "config.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const base = { apiUrl: "https://braavolabs.com/api/v1" };

describe("keychain extra guards", () => {
  it("fallback file (unusable chain) is written 0600", () => {
    setSecretBackend(memorySecrets({ broken: true }).backend);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    saveConfig({ ...base, token: "T", refreshToken: "R" }, path);
    expectMode(path, 0o600);
  });

  it("service names are fixed and distinct", () => {
    expect(SESSION_KEYCHAIN_SERVICE).toBe("braavo-cli-session");
    expect(KEYCHAIN_SERVICE).toBe("braavo-cli");
    expect(SESSION_KEYCHAIN_SERVICE).not.toBe(KEYCHAIN_SERVICE);
  });

  it("with BRAAVO_NO_KEYCHAIN=1 the real backend refuses get/set/delete before loading any native module", () => {
    expect(process.env.BRAAVO_NO_KEYCHAIN).toBe("1");
    setSecretBackend(undefined);
    const b = getSecretBackend();
    expect(() => b.get("s", "a")).toThrow(KeychainDisabledError);
    expect(() => b.set("s", "a", "v")).toThrow(KeychainDisabledError);
    expect(() => b.delete("s", "a")).toThrow(KeychainDisabledError);
  });

  it("saving without a refreshToken after a token+refresh save deletes the chain refresh item", () => {
    const kc = memorySecrets();
    setSecretBackend(kc.backend);
    saveConfig({ ...base, token: "T1", refreshToken: "R1" }, path);
    expect(kc.items.size).toBe(2);
    saveConfig({ ...base, token: "T2" }, path);
    expect(kc.values()).toEqual(["T2"]);
    expect(loadConfig(path).refreshToken).toBeUndefined();
  });

  it("strict: a store or a file that cannot be read throws, a sign-in that is not there does not", () => {
    const kc = memorySecrets(); setSecretBackend(kc.backend);
    expect(loadConfigStrict(path).token).toBeUndefined();
    saveConfig({ ...base, token: "T" }, path); expect(loadConfigStrict(path).token).toBe("T");
    setSecretBackend({ ...kc.backend, get: () => { throw new Error("locked"); } });
    expect(loadConfig(path).token).toBeUndefined(); expect(() => loadConfigStrict(path)).toThrow("locked");
    setSecretBackend({ ...kc.backend, get: () => { throw new KeychainDisabledError(); } }); expect(loadConfigStrict(path).token).toBeUndefined();
    setSecretBackend(kc.backend); writeFileSync(path, "{"); expect(() => loadConfigStrict(path)).toThrow();
  });

  it("fallback warning names the 0600 config file", () => {
    resetSessionKeychainState();
    setSecretBackend(memorySecrets({ broken: true }).backend);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    saveConfig({ ...base, token: "T" }, path);
    const out = write.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toMatch(/0600|config file/);
  });
});
