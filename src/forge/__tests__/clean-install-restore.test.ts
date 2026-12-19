import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../config";
import { setSecretBackend } from "../secret-store";
import { templateRequest, transferTemplate } from "../team-template";

const apiUrl = "https://braavolabs.com/api/v1";
function freshProfile() {
  const dir = mkdtempSync(join(tmpdir(), "braavo-restore-"));
  const path = join(dir, "config.json");
  const secrets = new Map<string, string>();
  setSecretBackend({
    get: (_, key) => secrets.get(key) ?? null,
    set: (_, key, value) => { secrets.set(key, value); },
    delete: (_, key) => secrets.delete(key),
  });
  return { path, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

afterEach(() => {
  setSecretBackend(undefined);
  vi.unstubAllGlobals();
});

it("does not install into a replacement profile even when the tenant is unchanged", async () => {
  const profile = freshProfile();
  try {
    const { path } = profile;
    const request = templateRequest(["install", "portable-team", "target", "--confirm"])!;
    const send = vi.fn(async () => {
      saveConfig({ apiUrl, token: "replacement" }, path);
      return Response.json({ role: "OWNER", tenant: { id: "target" } });
    });
    vi.stubGlobal("fetch", send);
    await expect(transferTemplate(loadConfig(path), request)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    saveConfig({ apiUrl, token: "recipient" }, path);
    await expect(transferTemplate(loadConfig(path), request)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(loadConfig(path).token).toBe("replacement");
    expect(readFileSync(path, "utf8")).not.toContain("replacement");
  } finally {
    profile.dispose();
  }
});
