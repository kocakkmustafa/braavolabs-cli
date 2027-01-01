/**
 * braavo keys — LOCAL BYOK key storage. These keys are stored/listed/deleted
 * on this machine only; they are NEVER sent to the server (a future Lane-A
 * direct-provider mode will consume them). A key value is never printed or
 * logged — `list` shows a masked fingerprint (first4…last4) only.
 *
 * macOS: the login keychain via the in-process @napi-rs/keyring API (service
 * "braavo-cli", account = provider; same items the old `security` calls wrote).
 * The secret is never passed as a process argument (visible in `ps`). With a names-only index file so `list` knows what to fetch.
 * Other OSes: a fallback ~/.braavo/keys.json, chmod 600, with an honest warning.
 *
 * Dependencies (exec / fs / platform / paths) are injected so tests exercise
 * both the keychain and fallback branches without touching a real keychain.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isAIProvider } from "../core/providers";
import { CONFIG_DIR } from "./config";
import { getSecretBackend, type SecretBackend } from "./secret-store";

export const KEYCHAIN_SERVICE = "braavo-cli";

/** Reveal nothing meaningful: first4…last4 for long keys, just … for short. */
export function maskKey(secret: string): string {
  const s = (secret ?? "").trim();
  if (s.length <= 8) return "…";
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/** The name a key is kept under: lower case for a model provider, however it was typed; every other name as typed. */
export const keyName = (name: string): string => isAIProvider(name.toUpperCase()) ? name.toLowerCase() : name;

export interface KeyEntry {
  provider: string;
  masked: string;
}

export interface KeyStoreDeps {
  platform: NodeJS.Platform;
  dir: string;
  /** Credential store (in-process; no child process, no argv). */
  secrets: SecretBackend;
  fs: {
    readFileSync: (p: string) => string;
    writeFileSync: (p: string, data: string) => void;
    existsSync: (p: string) => boolean;
    mkdirSync: (p: string) => void;
    chmodSync: (p: string, mode: number) => void;
    rmSync: (p: string) => void;
  };
}

export interface KeyStore {
  /** True when secrets live in the OS keychain (macOS), false = plaintext file. */
  readonly secure: boolean;
  add(provider: string, secret: string): void;
  list(): KeyEntry[];
  remove(provider: string): void;
  /** Retrieve the raw secret for local use (e.g. `braavo direct`). Never logged by callers. */
  get(provider: string): string | undefined;
}

function defaultDeps(): KeyStoreDeps {
  return {
    platform: process.platform,
    dir: CONFIG_DIR,
    get secrets() { return getSecretBackend(); },
    fs: {
      readFileSync: (p) => readFileSync(p, "utf8"),
      writeFileSync: (p, data) => writeFileSync(p, data),
      existsSync: (p) => existsSync(p),
      mkdirSync: (p) => mkdirSync(p, { recursive: true }),
      chmodSync: (p, mode) => chmodSync(p, mode),
      rmSync: (p) => rmSync(p),
    },
  };
}

/** One provider, one key: a name saved with capitals before is the same provider. */
function anyCase(store: KeyStore, names: () => string[]): KeyStore {
  const saved = (provider: string) => names().filter(n => keyName(n) === keyName(provider));
  return {
    secure: store.secure,
    add(provider, secret) {
      // The older spelling goes first, so that removing it can never take the new key along.
      for (const name of saved(provider)) if (name !== keyName(provider)) store.remove(name);
      store.add(keyName(provider), secret);
    },
    list() {
      const entries = store.list();
      const names = entries.map(e => e.provider);
      return entries.filter(e => e.provider === keyName(e.provider) || !names.includes(keyName(e.provider)))
        .map(e => ({ ...e, provider: keyName(e.provider) }));
    },
    remove(provider) {
      for (const name of new Set([keyName(provider), ...saved(provider)])) store.remove(name);
    },
    get(provider) {
      const found = store.get(keyName(provider));
      if (found !== undefined) return found;
      const older = saved(provider).find(name => name !== keyName(provider));
      return older === undefined ? undefined : store.get(older);
    },
  };
}

export function makeKeyStore(partial: Partial<KeyStoreDeps> = {}): KeyStore {
  const deps: KeyStoreDeps = { ...defaultDeps(), ...partial };
  const isMac = deps.platform === "darwin";
  const indexPath = join(deps.dir, "keys-index.json");
  const filePath = join(deps.dir, "keys.json");

  const readJson = <T>(p: string, fallback: T): T => {
    try {
      if (!deps.fs.existsSync(p)) return fallback;
      return JSON.parse(deps.fs.readFileSync(p)) as T;
    } catch {
      return fallback;
    }
  };

  const writeIndex = (names: string[]): void => {
    deps.fs.mkdirSync(deps.dir);
    deps.fs.writeFileSync(indexPath, JSON.stringify([...new Set(names)].sort(), null, 2));
  };

  const writeFallbackFile = (map: Record<string, string>): void => {
    deps.fs.mkdirSync(deps.dir);
    deps.fs.writeFileSync(filePath, JSON.stringify(map, null, 2));
    deps.fs.chmodSync(filePath, 0o600);
  };

  if (isMac) {
    return anyCase({
      secure: true,
      add(provider, secret) {
        // setPassword upserts (updates if the item already exists).
        deps.secrets.set(KEYCHAIN_SERVICE, provider, secret);
        const names = readJson<string[]>(indexPath, []);
        names.push(provider);
        writeIndex(names);
      },
      list() {
        const names = readJson<string[]>(indexPath, []);
        return names.map((provider) => {
          let masked = "(missing)";
          try {
            const secret = deps.secrets.get(KEYCHAIN_SERVICE, provider);
            if (secret !== null) masked = maskKey(secret);
          } catch {
            /* item was removed out-of-band */
          }
          return { provider, masked };
        });
      },
      remove(provider) {
        try {
          deps.secrets.delete(KEYCHAIN_SERVICE, provider);
        } catch {
          /* not in keychain; still drop from index below */
        }
        const names = readJson<string[]>(indexPath, []).filter((n) => n !== provider);
        writeIndex(names);
      },
      get(provider) {
        try {
          return deps.secrets.get(KEYCHAIN_SERVICE, provider)?.trim() ?? undefined;
        } catch {
          return undefined;
        }
      },
    }, () => readJson<string[]>(indexPath, []));
  }

  // Fallback: plaintext file, locked to the owner.
  return anyCase({
    secure: false,
    add(provider, secret) {
      const map = readJson<Record<string, string>>(filePath, {});
      map[provider] = secret;
      writeFallbackFile(map);
    },
    list() {
      const map = readJson<Record<string, string>>(filePath, {});
      return Object.entries(map).map(([provider, secret]) => ({ provider, masked: maskKey(secret) }));
    },
    remove(provider) {
      const map = readJson<Record<string, string>>(filePath, {});
      delete map[provider];
      writeFallbackFile(map);
    },
    get(provider) {
      const map = readJson<Record<string, string>>(filePath, {});
      return map[provider];
    },
  }, () => Object.keys(readJson<Record<string, string>>(filePath, {})));
}
