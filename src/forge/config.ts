/**
 * braavo config — token + defaults live in ~/.braavo/config.json.
 *
 * The config shape (apiUrl/token/refreshToken) drives an identical
 * refresh-retry loop everywhere, plus a `defaultCompany` set by `braavo use`.
 * Paths are injectable so tests round-trip against a tmp file, never real $HOME.
 */
import { chmodSync, closeSync, openSync, readFileSync, renameSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { t, getLocale } from "./locale";
import { getSecretBackend, KeychainDisabledError } from "./secret-store";

export interface Config {
  apiUrl: string;
  token?: string;
  refreshToken?: string;
  /** Default company id used by `braavo ask` when --company is omitted. */
  defaultCompany?: string;
  /**
   * The user's explicit opt-in to a self-hosted / non-official API host, set by
   * `--allow-custom-host`. Persisted next to apiUrl so the decision travels with
   * the host it was made about — a later `--api` change to a DIFFERENT unknown
   * host is a fresh decision and must be opted into again.
   */
  allowCustomHost?: boolean;
}

export const CONFIG_DIR = join(homedir(), ".braavo");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const DEFAULT_API =
  process.env.BRAAVO_API_URL ?? "https://braavolabs.com/api/v1";

/**
 * ── Custom-host credential safety (BR-P0-004) ────────────────────────────────
 *
 * `apiUrl` is attacker-influenceable from three directions: the `--api` flag
 * (which braavo.ts persists to config before running ANY command), the
 * BRAAVO_API_URL env var, and ~/.braavo/config.json itself. forge/client.ts
 * builds `${cfg.apiUrl}${path}`, so whatever lands there receives the user's
 * email + password on `braavo login` and the Bearer token on every other call.
 *
 * Policy: HTTPS required; official hosts and loopback allowlisted; anything
 * else denied unless the user explicitly opts in (self-hosting is a supported
 * deployment, so "custom host" must be possible — just never silent). The
 * exact ORIGIN is always named, so the user sees where credentials would go.
 */

/** Hosts shipped as trusted. Compared by exact equality — never by suffix,
 * which `braavolabs.com.evil.test` would satisfy. */
export const OFFICIAL_API_HOSTS = [
  "braavolabs.com",
  "www.braavolabs.com",
  "api.braavolabs.com",
] as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export type HostClassification =
  | { kind: "official"; origin: string; https: true }
  | { kind: "loopback"; origin: string; https: boolean }
  | { kind: "custom"; origin: string; https: boolean }
  | { kind: "invalid"; reason: string };

/** Raised when an API host must not receive credentials. */
export class UntrustedHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UntrustedHostError";
  }
}

/**
 * Classify an API base URL. Pure and side-effect free so it can be used for
 * both the hard gate and for warning copy.
 */
export function classifyApiHost(apiUrl: string): HostClassification {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return { kind: "invalid", reason: "not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { kind: "invalid", reason: `unsupported scheme ${url.protocol}` };
  }
  const https = url.protocol === "https:";
  // `origin` deliberately drops path/query — an apiUrl can carry a token in a
  // query string, and warning copy must never echo a secret.
  const origin = url.origin;
  const host = url.hostname.toLowerCase();

  if (LOOPBACK_HOSTS.has(host)) return { kind: "loopback", origin, https };
  if ((OFFICIAL_API_HOSTS as readonly string[]).includes(host) && https) {
    return { kind: "official", origin, https: true };
  }
  return { kind: "custom", origin, https };
}

/**
 * Gate an API base URL before credentials (password, token, refresh token) are
 * sent to it. Throws UntrustedHostError with the exact origin when unsafe.
 *
 * @param opts.allowCustomHost the user's explicit opt-in for a self-hosted
 *   deployment. It permits an UNKNOWN host — it does NOT permit plaintext
 *   HTTP, which would still put credentials on the wire in the clear.
 */
export function assertHostSafeForCredentials(
  apiUrl: string,
  opts: { allowCustomHost?: boolean } = {},
): void {
  const c = classifyApiHost(apiUrl);

  if (c.kind === "invalid") {
    throw new UntrustedHostError(
      t("Refusing to send credentials: API URL is unusable ({0}).", apiHostReasonText(c.reason)),
    );
  }
  if (c.kind === "official" || c.kind === "loopback") return;

  if (!opts.allowCustomHost) {
    if (getLocale() !== "en") throw new UntrustedHostError(t("Untrusted API host {0}. Credentials will not be sent. For your own HTTPS server, explicitly use --allow-custom-host.", c.origin));
    throw new UntrustedHostError(
      `Refusing to send credentials to an unrecognised host.\n` +
        `  Destination: ${c.origin}\n` +
        `  Official:    ${OFFICIAL_API_HOSTS.map((h) => `https://${h}`).join(", ")}\n` +
        `If you self-host Braavolabs and this address is yours, re-run with ` +
        `--allow-custom-host. If you did not set this address, someone else may have.`,
    );
  }
  if (!c.https) {
    throw new UntrustedHostError(
      t("Refusing to send credentials over plaintext HTTP to {0}. Use https:// — --allow-custom-host permits an unknown host, not an unencrypted one.", c.origin),
    );
  }
}

/** Only authored classification prose is translated; the raw classification is stable. */
export function apiHostReasonText(reason: string): string {
  return reason.startsWith("unsupported scheme ") ? t("unsupported scheme {0}", reason.slice(19)) : t(reason);
}


/**
 * ── Session tokens live in the OS credential store ───────────────────────────
 *
 * token / refreshToken are kept in the OS keychain (service below), NOT in
 * config.json; the file holds only non-secret settings. A config.json that
 * still carries tokens (older CLI versions) is migrated once on load: the
 * tokens move to the keychain and are removed from the file.
 *
 * Fallback policy (chosen: warn loudly + keep the 0600 file, rather than
 * hard-fail): if the credential store is unusable (headless Linux without a
 * Secret Service, native module missing) the CLI must stay usable, so tokens
 * stay in the 0600 file and a one-time stderr warning says so. Failing closed
 * would lock those users out of login entirely. The file is never *worse*
 * than before this change.
 */
export const SESSION_KEYCHAIN_SERVICE = "braavo-cli-session";
const SECRET_FIELDS = ["token", "refreshToken"] as const;
let warnedFallback = false;

/** Test seam: forget that the one-time fallback warning was already shown. */
export function resetSessionKeychainState(): void {
  warnedFallback = false;
}

function sessionAccount(path: string, field: string): string {
  return `${resolve(path)}:${field}`;
}

function warnFallback(error: unknown): void {
  if (warnedFallback || error instanceof KeychainDisabledError) return;
  warnedFallback = true;
  const why = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${t("Warning: OS keychain unavailable ({0}); session tokens are stored in the 0600 config file instead.", why)}\n`);
}

/** Pre-r2 builds kept the default path's items under the literal account `default:<field>`; move them once. */
function adoptLegacyDefaultAccount(path: string): void {
  if (path !== CONFIG_PATH) return;
  try {
    const kc = getSecretBackend();
    for (const field of SECRET_FIELDS) {
      const legacy = `default:${field}`;
      const old = kc.get(SESSION_KEYCHAIN_SERVICE, legacy);
      if (!old) continue;
      const account = sessionAccount(path, field);
      if (!kc.get(SESSION_KEYCHAIN_SERVICE, account)) kc.set(SESSION_KEYCHAIN_SERVICE, account, old);
      kc.delete(SESSION_KEYCHAIN_SERVICE, legacy);
    }
  } catch { /* keychain unusable: nothing to move */ }
}

/**
 * Write the WHOLE secret pair: a field without a value is deleted from the chain, so one account's
 * leftover half can never pair with another account's other half. If a write fails, everything
 * written in this round is removed again (no mixed pair) and the error is rethrown.
 */
function storeSecrets(values: Partial<Record<(typeof SECRET_FIELDS)[number], unknown>>, path: string): void {
  const kc = getSecretBackend();
  const written: string[] = [];
  try {
    for (const field of SECRET_FIELDS) {
      const account = sessionAccount(path, field);
      const v = values[field];
      if (typeof v === "string" && v) {
        kc.set(SESSION_KEYCHAIN_SERVICE, account, v);
        written.push(account);
      } else kc.delete(SESSION_KEYCHAIN_SERVICE, account);
    }
  } catch (error) {
    for (const account of written) {
      try { kc.delete(SESSION_KEYCHAIN_SERVICE, account); } catch { /* best effort */ }
    }
    throw error;
  }
}

/** Fill token fields the file does not hold from the keychain; unusable store reads as absent. */
function overlaySecrets(config: Config, path: string, strict = false): Config {
  adoptLegacyDefaultAccount(path);
  for (const field of SECRET_FIELDS) {
    if (typeof config[field] === "string") continue;
    try {
      const v = getSecretBackend().get(SESSION_KEYCHAIN_SERVICE, sessionAccount(path, field));
      if (v) config[field] = v;
    } catch (error) { // keychain unusable: behave as logged out for that field
      if (strict && !(error instanceof KeychainDisabledError)) throw error;
    }
  }
  return config;
}

/** Move tokens into the keychain; returns the config safe to write to disk, or the full one on fallback. */
function stripSecrets(c: Config, path: string): Config {
  const out: Config = { ...c };
  try {
    storeSecrets(c, path);
    for (const field of SECRET_FIELDS) delete out[field];
    return out;
  } catch (error) {
    warnFallback(error);
    return { ...c };
  }
}

function persistConfig(c: Config, path: string): void {
  writeAtomic(stripSecrets(c, path), path);
}

function clearSecrets(path: string): void {
  let failure: unknown;
  for (const field of SECRET_FIELDS) {
    try {
      getSecretBackend().delete(SESSION_KEYCHAIN_SERVICE, sessionAccount(path, field));
    } catch (error) {
      if (!(error instanceof KeychainDisabledError)) failure ??= error;
    }
  }
  if (failure !== undefined) {
    const why = failure instanceof Error ? failure.message : String(failure);
    process.stderr.write(`${t("Warning: could not remove the session from the OS keychain ({0}); the item may still be stored there.", why)}\n`);
  }
}

/** One-time move of tokens still sitting in config.json into the keychain. Caller holds the lock. */
function migrateLegacyTokens(path: string): void {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch { return; }
  if (!raw || typeof raw !== "object" || !SECRET_FIELDS.some((f) => typeof raw[f] === "string")) return;
  try {
    storeSecrets(raw, path);
  } catch (error) {
    warnFallback(error); // keep the file as-is; retried on the next load
    return;
  }
  for (const f of SECRET_FIELDS) delete raw[f];
  writeAtomic(raw, path);
}

interface DiskConfig {
  config: Config;
  present: boolean;
  valid: boolean;
}

/** Non-secret disk generation; kept out of the public config JSON and shape. */
export interface ConfigOwner extends Pick<Config, "apiUrl" | "token" | "refreshToken"> {
  readonly path: string;
  readonly nonce: string;
  readonly present: boolean;
}
const configOwners = new WeakMap<Config, ConfigOwner>();

function changedOwner(): Error {
  const error = new Error(t("Session changed while the command was pending"));
  error.name = "SessionChangedError";
  return error;
}

function readConfig(path: string): DiskConfig {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { config: { apiUrl: DEFAULT_API }, present: false, valid: true };
  }
  try {
    const parsed = JSON.parse(contents);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("Invalid config"));
    return { config: overlaySecrets({ apiUrl: DEFAULT_API, ...parsed }, path), present: true, valid: true };
  } catch {
    return { config: { apiUrl: DEFAULT_API }, present: true, valid: false };
  }
}

/** Commands started side by side wait this long for each other. One that finds the lock taken for longer is refused. */
const LOCK_WAIT_MS = 500;
const LOCK_STEP_MS = 10;

/** All CLI writers share this short lock; no network work occurs while held. */
function withConfigLock<T>(path: string, write: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const lockPath = `${path}.lock`;
  let lock: number | undefined;
  for (const until = performance.now() + LOCK_WAIT_MS; lock === undefined;) {
    try {
      lock = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= until) throw new Error(t("Config is being updated by another process; retry the command."));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_STEP_MS);
    }
  }
  try {
    return write();
  } finally {
    try { closeSync(lock); } finally { rmSync(lockPath, { force: true }); }
  }
}

/** Atomic replacement also lets readers see a complete credential-safe file. */
function writeAtomic(value: unknown, path: string): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readNonce(path: string): string | undefined {
  let contents: string;
  try {
    contents = readFileSync(`${path}.owner`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let marker: { version?: unknown; nonce?: unknown } | undefined;
  try { marker = JSON.parse(contents); } catch { /* said below, with the file's name */ }
  if (marker?.version !== 1 || typeof marker.nonce !== "string" || !marker.nonce) {
    throw new Error(`${t("Invalid config session owner marker")}: ${path}.owner`);
  }
  return marker.nonce;
}

function writeNonce(path: string, nonce = randomUUID()): string {
  writeAtomic({ version: 1, nonce }, `${path}.owner`);
  return nonce;
}

function ownerSnapshot(path: string, nonce: string, disk: DiskConfig): ConfigOwner {
  return Object.freeze({ path: resolve(path), nonce, present: disk.present,
    apiUrl: disk.config.apiUrl, token: disk.config.token, refreshToken: disk.config.refreshToken });
}

function samePair(a: Pick<Config, "apiUrl" | "token" | "refreshToken">, b: Pick<Config, "apiUrl" | "token" | "refreshToken">): boolean {
  return a.apiUrl === b.apiUrl && a.token === b.token && a.refreshToken === b.refreshToken;
}

function matchesOwner(path: string, owner: ConfigOwner, nonce: string | undefined, disk: DiskConfig): boolean {
  return disk.valid && owner.path === resolve(path) && owner.nonce === nonce &&
    owner.present === disk.present && samePair(disk.config, owner);
}

function applyCommittedConfig(cfg: Config, committed: Config): void {
  Object.assign(cfg, committed);
  if (!("defaultCompany" in committed)) delete cfg.defaultCompany;
  if (!("allowCustomHost" in committed)) delete cfg.allowCustomHost;
}

export function loadConfig(path: string = CONFIG_PATH): Config {
  // Pair + generation must come from one critical section. Two independent
  // atomic reads can otherwise combine a pre-transition config with its new nonce.
  return withConfigLock(path, () => {
    migrateLegacyTokens(path);
    const disk = readConfig(path);
    const nonce = readNonce(path) ?? writeNonce(path);
    if (disk.valid) configOwners.set(disk.config, ownerSnapshot(path, nonce, disk));
    return disk.config;
  });
}

/** Throws when the stored sign-in cannot be read, where `loadConfig` answers as if nobody was signed in. For what a sign-out
 * ends for good: a locked keychain for one moment is no sign-out. */
export function loadConfigStrict(path: string = CONFIG_PATH): Config {
  const config = loadConfig(path);
  if (config.token) return config;
  if (!readConfig(path).valid) throw new Error(t("Invalid config"));
  return overlaySecrets(config, path, true);
}

/** Recheck a loaded config's disk generation before a relay command acts.
 * Pure reads: a second CLI process can log out without mutating this object.
 * Ephemeral configs have only the in-memory session contract. */
export function isConfigOwnerCurrent(cfg: Config): boolean {
  const owner = configOwners.get(cfg);
  if (!owner) return true;
  try {
    const nonce = readNonce(owner.path);
    const disk = readConfig(owner.path);
    return nonce === readNonce(owner.path) && matchesOwner(owner.path, owner, nonce, disk) &&
      samePair(disk.config, cfg);
  } catch {
    return false;
  }
}

/** Capture before prompts/network; a previously loaded owner cannot be rebound to B. */
/** False for a config that did not come from a file. */
export const hasConfigOwner = (cfg: Config): boolean => configOwners.has(cfg);

/** Takes the pair that another program on this computer saved when it renewed the SAME sign-in. A sign-in, a sign-out or
 * another address starts a new generation (nonce), and nothing is taken from that one. */
export function adoptRenewedPair(cfg: Config): boolean {
  const owner = configOwners.get(cfg);
  if (!owner) return false;
  return withConfigLock(owner.path, () => {
    const disk = readConfig(owner.path);
    const nonce = readNonce(owner.path);
    if (!disk.valid || !disk.present || !nonce || nonce !== owner.nonce || disk.config.apiUrl !== cfg.apiUrl ||
        !disk.config.token || samePair(disk.config, cfg)) return false;
    cfg.token = disk.config.token; cfg.refreshToken = disk.config.refreshToken;
    configOwners.set(cfg, ownerSnapshot(owner.path, nonce, disk));
    return true;
  });
}

export function captureConfigOwner(cfg: Config, path: string = CONFIG_PATH): ConfigOwner {
  return withConfigLock(path, () => {
    const disk = readConfig(path);
    const nonce = readNonce(path) ?? writeNonce(path);
    const known = configOwners.get(cfg);
    if (!disk.valid || !samePair(disk.config, cfg) || (known && !matchesOwner(path, known, nonce, disk))) {
      throw changedOwner();
    }
    const owner = ownerSnapshot(path, nonce, disk);
    configOwners.set(cfg, owner);
    return owner;
  });
}

export function saveConfig(c: Config, path: string = CONFIG_PATH): void {
  withConfigLock(path, () => {
    readNonce(path); // A corrupt marker is not silently replaced.
    // Publish the invalidation first: a failed subsequent config write must
    // still prevent pending old commands from committing successfully.
    const nonce = writeNonce(path);
    persistConfig(c, path);
    configOwners.set(c, ownerSnapshot(path, nonce, { config: c, present: true, valid: true }));
  });
}

/** Refresh keeps the same generation and changes only authentication fields. */
export function saveConfigIfCurrent(
  next: Config,
  owner: Pick<Config, "apiUrl" | "token" | "refreshToken">,
  path: string = CONFIG_PATH,
): boolean {
  return withConfigLock(path, () => {
    const disk = readConfig(path);
    const nonce = readNonce(path);
    const known = configOwners.get(next) ?? configOwners.get(owner);
    if (!known || !disk.present || !matchesOwner(path, { ...known,
      apiUrl: owner.apiUrl, token: owner.token, refreshToken: owner.refreshToken }, nonce, disk) || next.apiUrl !== owner.apiUrl) {
      return false;
    }
    const committed = { ...disk.config, token: next.token, refreshToken: next.refreshToken };
    persistConfig(committed, path);
    applyCommittedConfig(next, committed);
    configOwners.set(next, ownerSnapshot(path, nonce!, { config: committed, present: true, valid: true }));
    return true;
  });
}

const tenantOf = (token?: string): string | undefined => {
  try {
    const { tenantId } = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8")) as { tenantId?: unknown };
    return typeof tenantId === "string" && tenantId ? tenantId : undefined;
  } catch { return undefined; }
};
/** True when both tokens name a workspace and it is not the same one. Read only to choose defaults, never as a proof. */
export function otherTenant(before: string | undefined, after: string | undefined): boolean {
  const [old, now] = [tenantOf(before), tenantOf(after)];
  return old !== undefined && now !== undefined && old !== now;
}

/** Email-login may replace an unchanged present OR initially absent owner. */
export function commitLoginIfCurrent(
  cfg: Config,
  pair: Pick<Config, "token" | "refreshToken">,
  owner: ConfigOwner,
  path: string = CONFIG_PATH,
): boolean {
  return withConfigLock(path, () => {
    const disk = readConfig(path);
    if (!matchesOwner(path, owner, readNonce(path), disk) || !samePair(cfg, owner)) return false;
    if (typeof pair.token !== "string" || !pair.token.trim() ||
        (pair.refreshToken !== undefined && (typeof pair.refreshToken !== "string" || !pair.refreshToken.trim()))) {
      throw new Error(t("Invalid authentication response"));
    }
    const committed = { ...disk.config, token: pair.token, refreshToken: pair.refreshToken };
    // The company of the account before belongs to another workspace.
    if (otherTenant(disk.config.token, pair.token)) delete committed.defaultCompany;
    const nonce = writeNonce(path);
    persistConfig(committed, path);
    applyCommittedConfig(cfg, committed);
    configOwners.set(cfg, ownerSnapshot(path, nonce, { config: committed, present: true, valid: true }));
    return true;
  });
}

export function clearConfig(path: string = CONFIG_PATH): void {
  withConfigLock(path, () => {
    readNonce(path);
    writeNonce(path); // Tombstone survives deletion, including an already absent config.
    rmSync(path, { force: true });
    clearSecrets(path);
  });
}
