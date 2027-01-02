import "../../test-support/no-real-keychain";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { makeKeyStore, maskKey, KEYCHAIN_SERVICE, type KeyStoreDeps } from "../keys";

/** In-memory fs + chmod recorder for injecting into makeKeyStore. */
function fakeFs() {
  const files = new Map<string, string>();
  const chmods: Array<{ path: string; mode: number }> = [];
  const fs: KeyStoreDeps["fs"] = {
    readFileSync: (p) => {
      if (!files.has(p)) throw new Error("ENOENT");
      return files.get(p)!;
    },
    writeFileSync: (p, data) => void files.set(p, data),
    existsSync: (p) => files.has(p),
    mkdirSync: () => {},
    chmodSync: (p, mode) => void chmods.push({ path: p, mode }),
    rmSync: (p) => void files.delete(p),
  };
  return { files, chmods, fs };
}

describe("maskKey", () => {
  it("never reveals the full key for long secrets", () => {
    const secret = "sk-ant-api03-abcdef1234567890WXYZ";
    const masked = maskKey(secret);
    expect(masked).not.toBe(secret);
    expect(masked).toContain("…");
    expect(masked).toBe("sk-a…WXYZ");
  });

  it("reveals nothing for short secrets", () => {
    expect(maskKey("short")).toBe("…");
    expect(maskKey("")).toBe("…");
  });
});

describe("keychain store (macOS)", () => {
  it("add writes the secret through the keyring API (service braavo-cli, account = provider) and records the name only", () => {
    const { files, fs } = fakeFs();
    const kc = memorySecrets();
    const store = makeKeyStore({ platform: "darwin", dir: "/home/.braavo", secrets: kc.backend, fs });
    store.add("openai", "sk-secret-value-xyz");

    expect(store.secure).toBe(true);
    expect(kc.items.get(kc.key(KEYCHAIN_SERVICE, "openai"))).toBe("sk-secret-value-xyz");
    const index = files.get(join("/home/.braavo", "keys-index.json"))!;
    expect(index).toContain("openai");
    expect(index).not.toContain("sk-secret-value-xyz");
  });

  it("process arguments carry no secret: keys.ts has no child-process path at all", () => {
    const src = readFileSync(join(__dirname, "..", "keys.ts"), "utf8");
    expect(src).not.toMatch(/child_process|execFileSync|spawn|"-w"/);
  });

  it("list masks the secret fetched from the keychain", () => {
    const { fs } = fakeFs();
    const kc = memorySecrets();
    const store = makeKeyStore({ platform: "darwin", dir: "/home/.braavo", secrets: kc.backend, fs });
    store.add("anthropic", "sk-abcdEFGH1234wxyz");
    const list = store.list();
    expect(list).toEqual([{ provider: "anthropic", masked: "sk-a…wxyz" }]);
    expect(JSON.stringify(list)).not.toContain("EFGH1234");
    expect(store.get("anthropic")).toBe("sk-abcdEFGH1234wxyz");
    expect(store.get("nope")).toBeUndefined();
  });

  it("rm deletes the keychain item and drops the name from the index", () => {
    const { files, fs } = fakeFs();
    const kc = memorySecrets();
    const store = makeKeyStore({ platform: "darwin", dir: "/home/.braavo", secrets: kc.backend, fs });
    store.add("openai", "k1");
    store.add("groq", "k2");
    store.remove("openai");
    expect(kc.items.has(kc.key(KEYCHAIN_SERVICE, "openai"))).toBe(false);
    expect(kc.items.has(kc.key(KEYCHAIN_SERVICE, "groq"))).toBe(true);
    const index = files.get(join("/home/.braavo", "keys-index.json"))!;
    expect(index).not.toContain("openai");
    expect(index).toContain("groq");
  });
});

describe("fallback file store (non-macOS)", () => {
  it("add writes keys.json and chmods it to 600", () => {
    const { files, chmods, fs } = fakeFs();
    const store = makeKeyStore({ platform: "linux", dir: "/home/.braavo", secrets: memorySecrets().backend, fs });
    store.add("openai", "sk-linux-secret");
    expect(store.secure).toBe(false);
    expect(files.get(join("/home/.braavo", "keys.json"))).toContain("sk-linux-secret");
    expect(chmods).toContainEqual({ path: join("/home/.braavo", "keys.json"), mode: 0o600 });
  });

  it("list masks fallback secrets and rm removes them", () => {
    const { files, fs } = fakeFs();
    const store = makeKeyStore({ platform: "linux", dir: "/home/.braavo", secrets: memorySecrets().backend, fs });
    store.add("openai", "sk-abcd00001234wxyz");
    expect(store.list()).toEqual([{ provider: "openai", masked: "sk-a…wxyz" }]);
    store.remove("openai");
    expect(store.list()).toEqual([]);
    expect(files.get(join("/home/.braavo", "keys.json"))).not.toContain("sk-abcd00001234wxyz");
  });
});

describe("a provider name typed with capitals", () => {
  it.each(["darwin", "linux"] as const)("is stored, found and removed as the provider it names (%s)", platform => {
    const { fs } = fakeFs();
    const store = makeKeyStore({ platform, dir: "/home/.braavo", secrets: memorySecrets().backend, fs });
    store.add("OpenAI", "sk-made-up-value-0001");
    expect(store.list().map(e => e.provider)).toEqual(["openai"]);
    expect(store.get("openai")).toBe("sk-made-up-value-0001");
    expect(store.get("OpenAI")).toBe("sk-made-up-value-0001");
    store.remove("OPENAI");
    expect(store.list()).toEqual([]);
    expect(store.get("openai")).toBeUndefined();
  });

  it.each(["darwin", "linux"] as const)("a key saved under capitals before is still found, and a new one replaces it (%s)", platform => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    if (platform === "darwin") {
      kc.backend.set(KEYCHAIN_SERVICE, "OpenAI", "sk-made-up-value-0002");
      files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(["OpenAI"]));
    } else files.set(join("/home/.braavo", "keys.json"), JSON.stringify({ OpenAI: "sk-made-up-value-0002" }));
    const store = makeKeyStore({ platform, dir: "/home/.braavo", secrets: kc.backend, fs });
    expect(store.get("openai")).toBe("sk-made-up-value-0002");
    expect(store.list().map(e => e.provider)).toEqual(["openai"]);
    store.add("openai", "sk-made-up-value-0003");
    expect(store.list().map(e => e.provider)).toEqual(["openai"]);
    expect(store.get("openai")).toBe("sk-made-up-value-0003");
    expect(kc.items.has(kc.key(KEYCHAIN_SERVICE, "OpenAI"))).toBe(false);
  });

  it("a save that fails keeps the key saved before", () => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    kc.backend.set(KEYCHAIN_SERVICE, "OpenAI", "sk-made-up-value-0004");
    files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(["OpenAI"]));
    const secrets = { ...kc.backend, get: kc.backend.get.bind(kc.backend), delete: kc.backend.delete.bind(kc.backend), set: () => { throw new Error("made-up failure"); } };
    const store = makeKeyStore({ platform: "darwin", dir: "/home/.braavo", secrets, fs });
    expect(() => store.add("openai", "sk-made-up-value-0005")).toThrow("made-up failure");
    expect(store.get("openai")).toBe("sk-made-up-value-0004");
    expect(store.list().map(e => e.provider)).toEqual(["openai"]);
  });

  it("the new key stays when the credential store reads both spellings as one entry", () => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    const b = kc.backend;
    const secrets = {
      set: (service: string, account: string, secret: string) => b.set(service, account.toLowerCase(), secret),
      get: (service: string, account: string) => b.get(service, account.toLowerCase()),
      delete: (service: string, account: string) => b.delete(service, account.toLowerCase()),
    };
    secrets.set(KEYCHAIN_SERVICE, "OpenAI", "sk-made-up-value-0006");
    files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(["OpenAI"]));
    const store = makeKeyStore({ platform: "darwin", dir: "/home/.braavo", secrets: secrets as typeof b, fs });
    store.add("openai", "sk-made-up-value-0007");
    expect(store.get("openai")).toBe("sk-made-up-value-0007");
    expect(store.list().map(e => e.provider)).toEqual(["openai"]);
  });

  it.each(["darwin", "linux"] as const)("two spellings with capitals are shown once, with the key that is used (%s)", platform => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    const saved = { OPENAI: "sk-made-up-value-0008", OpenAI: "sk-made-up-value-0009" };
    if (platform === "darwin") {
      for (const [name, value] of Object.entries(saved)) kc.backend.set(KEYCHAIN_SERVICE, name, value);
      files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(Object.keys(saved)));
    } else files.set(join("/home/.braavo", "keys.json"), JSON.stringify(saved));
    const store = makeKeyStore({ platform, dir: "/home/.braavo", secrets: kc.backend, fs });
    expect(store.list()).toEqual([{ provider: "openai", masked: maskKey(store.get("openai")!) }]);
  });

  it("shows the spelling that still has its key", () => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    kc.backend.set(KEYCHAIN_SERVICE, "OpenAI", "sk-made-up-value-0010");
    files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(["OPENAI", "OpenAI"]));
    const store = makeKeyStore({ platform: "darwin", dir: "/home/.braavo", secrets: kc.backend, fs });
    expect(store.get("openai")).toBe("sk-made-up-value-0010");
    expect(store.list()).toEqual([{ provider: "openai", masked: maskKey("sk-made-up-value-0010") }]);
  });

  it.each(["darwin", "linux"] as const)("removing by the lower-case name takes a key saved only under capitals (%s)", platform => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    if (platform === "darwin") {
      kc.backend.set(KEYCHAIN_SERVICE, "OpenAI", "sk-made-up-value-0011");
      files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(["OpenAI"]));
    } else files.set(join("/home/.braavo", "keys.json"), JSON.stringify({ OpenAI: "sk-made-up-value-0011" }));
    const store = makeKeyStore({ platform, dir: "/home/.braavo", secrets: kc.backend, fs });
    store.remove("openai");
    expect(store.get("openai")).toBeUndefined();
    expect(store.list()).toEqual([]);
    expect(kc.items.size).toBe(0);
    expect(files.get(join("/home/.braavo", "keys.json")) ?? "").not.toContain("made-up-value");
  });

  it.each(["darwin", "linux"] as const)("the row shown for both spellings is the key that is used (%s)", platform => {
    const { fs, files } = fakeFs();
    const kc = memorySecrets();
    const saved = { OpenAI: "sk-made-up-value-0012", openai: "sk-made-up-value-0013" };
    if (platform === "darwin") {
      for (const [name, value] of Object.entries(saved)) kc.backend.set(KEYCHAIN_SERVICE, name, value);
      files.set(join("/home/.braavo", "keys-index.json"), JSON.stringify(Object.keys(saved)));
    } else files.set(join("/home/.braavo", "keys.json"), JSON.stringify(saved));
    const store = makeKeyStore({ platform, dir: "/home/.braavo", secrets: kc.backend, fs });
    expect(store.list()).toEqual([{ provider: "openai", masked: maskKey(store.get("openai")!) }]);
  });

  it("leaves other names as typed", () => {
    const { fs } = fakeFs();
    const store = makeKeyStore({ platform: "linux", dir: "/home/.braavo", secrets: memorySecrets().backend, fs });
    store.add("Webhook-AbC", "made-up");
    expect(store.list().map(e => e.provider)).toEqual(["Webhook-AbC"]);
    expect(store.get("webhook-abc")).toBeUndefined();
  });
});
