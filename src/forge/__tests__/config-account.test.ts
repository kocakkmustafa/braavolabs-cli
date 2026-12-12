/** YENI-19 r2: session account is always the resolved path (default path included). */
import "../../test-support/no-real-keychain";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "braavo-home-"));
  vi.resetModules();
  vi.doMock("node:os", async (orig) => ({ ...(await orig<typeof import("node:os")>()), homedir: () => home }));
});
afterEach(() => {
  vi.doUnmock("node:os");
  rmSync(home, { recursive: true, force: true });
});

async function load() {
  const config = await import("../config");
  const secrets = await import("../secret-store");
  const kc = memorySecrets();
  secrets.setSecretBackend(kc.backend);
  return { config, kc };
}

describe("default-path session account", () => {
  it("is the resolved path, never the shared literal 'default'", async () => {
    const { config, kc } = await load();
    config.saveConfig({ apiUrl: "https://braavolabs.com/api/v1", token: "T1", refreshToken: "R1" });
    const accounts = kc.log.filter((e) => e.op === "set").map((e) => e.account);
    expect(accounts).toEqual([`${resolve(config.CONFIG_PATH)}:token`, `${resolve(config.CONFIG_PATH)}:refreshToken`]);
    expect(accounts.some((a) => a.startsWith("default:"))).toBe(false);
  });

  it("moves a legacy default:<field> item to the new account once and deletes the old one", async () => {
    const { config, kc } = await load();
    const svc = config.SESSION_KEYCHAIN_SERVICE;
    config.saveConfig({ apiUrl: "https://braavolabs.com/api/v1", defaultCompany: "c1" });
    kc.items.set(kc.key(svc, "default:token"), "LEGACY-T");
    kc.items.set(kc.key(svc, "default:refreshToken"), "LEGACY-R");
    const first = config.loadConfig();
    expect(first.token).toBe("LEGACY-T");
    expect(first.refreshToken).toBe("LEGACY-R");
    expect(kc.items.has(kc.key(svc, "default:token"))).toBe(false);
    expect(kc.items.has(kc.key(svc, "default:refreshToken"))).toBe(false);
    expect(kc.items.get(kc.key(svc, `${resolve(config.CONFIG_PATH)}:token`))).toBe("LEGACY-T");
    const sets = kc.log.filter((e) => e.op === "set").length;
    config.loadConfig();
    expect(kc.log.filter((e) => e.op === "set").length).toBe(sets); // moved once only
  });

  it("does not touch legacy default:<field> items for a non-default path", async () => {
    const { config, kc } = await load();
    const svc = config.SESSION_KEYCHAIN_SERVICE;
    kc.items.set(kc.key(svc, "default:token"), "LEGACY-T");
    const other = join(home, "other", "config.json");
    config.saveConfig({ apiUrl: "https://braavolabs.com/api/v1" }, other);
    expect(config.loadConfig(other).token).toBeUndefined();
    expect(kc.items.has(kc.key(svc, "default:token"))).toBe(true);
  });
});
