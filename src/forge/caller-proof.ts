import { createHash, randomUUID } from "node:crypto";
import type { ExecutorActor, ExecutorIdentity } from "../daemon/executor-key-store";
import type { RequestOpts } from "./client";
import type { Config } from "./config";
import { t } from "./locale";

// EK1-06: proof that a request comes from this enrolled computer (header
// x-braavo-caller). OFF unless BRAAVO_CALLER_IDENTITY is literally "1".
// The key store imports the API client and the client imports this file, so
// the key store is loaded on first use here.
export const callerIdentityEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_CALLER_IDENTITY === "1";

/** Tenant and user per API address and access token: asked once. */
const actors = new Map<string, Promise<ExecutorActor | undefined>>();
/** The enrolled key per API address, tenant and user: the credential store is read once. */
const keys = new Map<string, ExecutorIdentity | undefined>();
/** What could not be found or read is asked again after a minute: not at every request, and not never. */
const MISS_MS = 60_000;
const misses = new Map<string, number>();
const missedLately = (k: string) => Date.now() - (misses.get(k) ?? -Infinity) < MISS_MS;
const sessionKey = (apiUrl: string, token?: string) => JSON.stringify([apiUrl, token]);

/** After this computer was enrolled or revoked: the next request reads the credential store again. */
export function forgetCallerKeys(): void { keys.clear(); misses.clear(); }

/** A renewed login is the same session: keep its answer under the new token. */
export function callerSessionRenewed(apiUrl: string, from?: string, to?: string): void {
  const known = actors.get(sessionKey(apiUrl, from));
  if (!known) return;
  actors.delete(sessionKey(apiUrl, from));
  actors.set(sessionKey(apiUrl, to), known);
}

export interface CallerRequest {
  cfg: Config;
  apiUrl: string;
  url: string;
  method: string;
  /** The body text exactly as it is sent. */
  text?: string;
  save?: RequestOpts["save"];
  /** False once the session changed while the key was looked up. */
  current: () => boolean;
}

/** The header for one attempt, or undefined: without a usable key the server decides. Never throws. */
export async function callerProof(o: CallerRequest): Promise<string | undefined> {
  try {
    const { pathname, search } = new URL(o.url);
    const path = (pathname + search).slice(new URL(o.apiUrl).pathname.replace(/\/+$/, "").length);
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(o.method) || /^\/(auth|device-pairing|executor\/v1)\//.test(path)) return undefined;
    const { apiExecutorRequest, executorKeyStore, sessionActor } = await import("../daemon/executor-key-store");
    const { canonical } = await import("../daemon/executor-client");
    if (!o.current()) return undefined;
    const session = sessionKey(o.apiUrl, o.cfg.token);
    let asked = actors.get(session);
    if (!asked) {
      if (missedLately(session)) return undefined;
      asked = sessionActor(o.cfg, undefined, { save: o.save, timeoutMs: 5_000 }).catch(() => undefined);
      actors.set(session, asked);
    }
    const actor = await asked;
    if (!actor && actors.get(session) === asked) {
      actors.delete(session);
      misses.set(session, Date.now());
    }
    if (!actor || !o.current()) return undefined;
    const account = JSON.stringify([o.apiUrl, actor.tenantId, actor.userId]);
    if (!keys.has(account)) {
      if (missedLately(account)) return undefined;
      misses.set(account, Date.now()); // stands when the read throws
      keys.set(account, executorKeyStore({ apiUrl: o.apiUrl, actor, request: apiExecutorRequest(o.cfg) }).open());
    }
    const key = keys.get(account);
    if (!key) { keys.delete(account); return undefined; }
    misses.delete(account);
    const operation = o.method === "POST" && path.split("?")[0] === "/media/generate" ? "media.generate" : `${o.method} ${path}`;
    const bodyHash = createHash("sha256").update(canonical(JSON.parse(o.text ?? "null")), "utf8").digest("hex");
    const requestId = randomUUID(), issuedAtMs = Date.now();
    const signature = await key.sign(JSON.stringify(["braavo.caller", 1, "ES256", operation, key.tenantId, key.userId,
      "executor", key.computerId, key.keyId, requestId, issuedAtMs, bodyHash]));
    return ["1", "executor", key.computerId, key.keyId, requestId, issuedAtMs, signature].join(".");
  } catch { return undefined; }
}

/** What a refusal of this computer means and which command helps. */
export function callerRefusal(status: number, body: unknown): string | undefined {
  if (status !== 403 || !callerIdentityEnabled()) return undefined;
  const code = (body as { code?: unknown } | null)?.code;
  if (code === "CALLER_IDENTITY_REQUIRED") {
    // The account or the key may have changed outside this process: look again next time.
    actors.clear();
    keys.clear();
    misses.clear();
    return t("Refused: the server needs proof that this computer is connected to your account. If it is connected already, check its clock. To connect it: {0}",
      "BRAAVO_EXECUTOR=1 braavo executor enroll --yes");
  }
  if (code === "MEDIA_ACCESS_DENIED") {
    return t("Refused: this computer may not use this model, or the text looks like a secret, a link or an address. To see and grant models: {0}",
      "braavo media-key grants | grant <applicationId> <provider> <model>");
  }
  return undefined;
}
