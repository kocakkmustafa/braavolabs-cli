import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { callerIdentityEnabled, forgetCallerKeys } from "../forge/caller-proof";
import { apiFetch, type RawResult, type RequestOpts } from "../forge/client";
import type { Config } from "../forge/config";
import { t } from "../forge/locale";
import { getSecretBackend, type SecretBackend } from "../forge/secret-store";

// EK2-04 b: this computer's enrolled P-256 executor key (platform
// executor-contract.md, "Identity"). OFF unless BRAAVO_EXECUTOR is literally
// "1". The key lives only in the OS credential store through SecretBackend.
// There is no file fallback: without a working store nothing is generated,
// enrolled or signed. The private half never leaves this module.
export const executorEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_EXECUTOR === "1";

export const EXECUTOR_KEY_SERVICE = "braavo-cli-executor";
export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const publicKeyText = z.string().regex(/^04[0-9a-f]{128}$/);
const ownerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export interface ExecutorActor { tenantId: string; userId: string }
export interface ExecutorIdentity extends ExecutorActor {
  computerId: string;
  keyId: string;
  /** Uncompressed P-256, lowercase hex. */
  publicKey: string;
  /** ES256 over the UTF-8 statement: raw r||s, base64url without padding. */
  sign(statement: string): Promise<string>;
}
export type ExecutorRequest = (method: "GET" | "POST" | "DELETE", path: string, body?: unknown, timeoutMs?: number) => Promise<{ status: number; body: unknown }>;

export class ExecutorError extends Error {
  constructor(message: string) { super(message); this.name = "ExecutorError"; }
}

/** Credential-gated transport (host gate, no redirects). Network errors throw; every status is returned. */
export function apiExecutorRequest(cfg: Config, fetchImpl?: Parameters<typeof apiFetch>[1]["fetchImpl"]): ExecutorRequest {
  return async (method, path, body, timeoutMs = 10_000) => {
    const r = (await apiFetch(`/executor/v1${path}`, { method, body, cfg, raw: true, timeoutMs, fetchImpl })) as RawResult;
    return { status: r.status, body: r.body };
  };
}

/** Tenant and user of the signed-in session, as the server sees them. */
export async function sessionActor(cfg: Config, fetchImpl?: Parameters<typeof apiFetch>[1]["fetchImpl"],
  o: Pick<RequestOpts, "save" | "timeoutMs"> = {}): Promise<ExecutorActor> {
  const me = z.object({ id: ownerId, tenant: z.object({ id: ownerId }) }).safeParse(await apiFetch("/users/me", { cfg, fetchImpl, ...o }));
  if (!me.success) throw new ExecutorError(t("The account could not be read."));
  return { tenantId: me.data.tenant.id, userId: me.data.id };
}

export const executorStatement = (op: string, a: ExecutorActor, ...fields: (string | number)[]) =>
  JSON.stringify(["braavo.executor", 1, "ES256", op, a.tenantId, a.userId, ...fields]);

export function computerIdFor(a: ExecutorActor, publicKey: string): string {
  const h = createHash("sha256").update(JSON.stringify(["braavo.executor", 1, "computer-id", a.tenantId, a.userId, publicKey]), "utf8").digest();
  h[6] = (h[6] & 0x0f) | 0x80;
  h[8] = (h[8] & 0x3f) | 0x80;
  return h.toString("hex", 0, 16).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

const rawPublic = (key: KeyObject): string => {
  const { x, y } = createPublicKey(key).export({ format: "jwk" });
  return "04" + Buffer.from(x!, "base64url").toString("hex") + Buffer.from(y!, "base64url").toString("hex");
};

/** The one-time code of an enrollment. Never logged or stored. */
export const enrollmentCode = /^\d{8}$/;
const recordSchema = z.strictObject({
  v: z.literal(1), apiUrl: z.string(), tenantId: ownerId, userId: ownerId, computerId: uuid, keyId: uuid,
  publicKey: publicKeyText, privateKey: z.string().regex(/^[A-Za-z0-9_-]{100,400}$/),
  // pending: whether the enrollment counted is unknown. code: not enrolled, the server waits for this key's code.
  state: z.enum(["pending", "code", "enrolled"]),
});
type KeyRecord = z.infer<typeof recordSchema>;

export function executorKeyStore(o: {
  apiUrl: string; actor: ExecutorActor; request: ExecutorRequest; backend?: SecretBackend; now?: () => number;
}) {
  const { actor, request } = o;
  const apiUrl = o.apiUrl.replace(/\/+$/, "");
  const now = o.now ?? Date.now;
  ownerId.parse(actor.tenantId); ownerId.parse(actor.userId);
  // One key per API, tenant and user: a key is never offered to another account.
  const account = createHash("sha256").update(JSON.stringify([apiUrl, actor.tenantId, actor.userId]), "utf8").digest("hex");

  function store<T>(use: (backend: SecretBackend) => T): T {
    try { return use(o.backend ?? getSecretBackend()); }
    catch { throw new ExecutorError(t("No safe credential store on this computer. The executor key is never kept in a file, so nothing was done.")); }
  }
  function load(): { record: KeyRecord; key: KeyObject } | undefined {
    const text = store(b => b.get(EXECUTOR_KEY_SERVICE, account));
    if (text === null) return undefined;
    try {
      const record = recordSchema.parse(JSON.parse(text));
      const key = createPrivateKey({ key: Buffer.from(record.privateKey, "base64url"), format: "der", type: "pkcs8" });
      if (record.apiUrl === apiUrl && record.tenantId === actor.tenantId && record.userId === actor.userId &&
          key.asymmetricKeyDetails?.namedCurve === "prime256v1" && rawPublic(key) === record.publicKey &&
          computerIdFor(actor, record.publicKey) === record.computerId) return { record, key };
    } catch { /* never echo the stored text */ }
    throw new ExecutorError(t("The stored executor key is not valid for this account. Revoke this computer and enroll again."));
  }
  function save(record: KeyRecord): void {
    const text = JSON.stringify(record);
    store(b => b.set(EXECUTOR_KEY_SERVICE, account, text));
    if (store(b => b.get(EXECUTOR_KEY_SERVICE, account)) !== text) {
      throw new ExecutorError(t("The credential store did not keep the executor key. Nothing was enrolled."));
    }
  }
  const remove = () => {
    try { store(b => b.delete(EXECUTOR_KEY_SERVICE, account)); }
    catch { throw new ExecutorError(t("The executor key could not be removed from the credential store. Run revoke again.")); }
  };
  const identity = ({ record, key }: { record: KeyRecord; key: KeyObject }): ExecutorIdentity => ({
    ...actor, computerId: record.computerId, keyId: record.keyId, publicKey: record.publicKey,
    sign: async statement => sign("sha256", Buffer.from(statement, "utf8"), { key, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  });
  // Permanent on the server. 409 also means "no live credential with this id".
  async function revokeRemote(computerId: string): Promise<void> {
    const r = await request("DELETE", `/computers/${computerId}`);
    if (r.status !== 200 && r.status !== 409) throw new ExecutorError(t("The server did not confirm the revocation. Try again."));
  }
  const again = "braavo executor enroll --yes";
  /** The code goes to the person's verified e-mail address and belongs to this public key. */
  async function sendCode({ computerId, publicKey }: KeyRecord): Promise<void> {
    const r = await request("POST", "/enroll/code", { computerId, publicKey });
    if (r.status === 429) throw new ExecutorError(t("Too many codes were requested. Wait a while, then run: {0}", again));
    if (r.status !== 202) throw new ExecutorError(t("The server did not send a code. Try again later: {0}", again));
  }

  return {
    /** The enrolled identity, or undefined. A key whose enrollment was never confirmed is not an identity. */
    open(): ExecutorIdentity | undefined {
      const saved = load();
      return saved?.record.state === "enrolled" ? identity(saved) : undefined;
    },
    /** `code`: finishes an enrollment that waits for it. `ask`: asks the person in the terminal; "" stops. */
    async enroll({ code, ask }: { code?: string; ask?: (question: string) => Promise<string> } = {}): Promise<ExecutorIdentity> {
      let saved = load();
      if (saved?.record.state === "enrolled") return identity(saved);
      if (code !== undefined && saved?.record.state !== "code") {
        throw new ExecutorError(t("No enrollment on this computer waits for a code. Start with: {0}", again));
      }
      if (saved?.record.state === "pending") {
        // The earlier enrollment reply was lost: whether it counted is unknown.
        // Close that id for good and start with a new key.
        await revokeRemote(saved.record.computerId);
        remove();
        saved = undefined;
      }
      if (!saved) {
        const { privateKey: key } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
        const publicKey = rawPublic(key);
        saved = { key, record: {
          v: 1, apiUrl, ...{ tenantId: actor.tenantId, userId: actor.userId }, computerId: computerIdFor(actor, publicKey), keyId: randomUUID(),
          publicKey, privateKey: key.export({ format: "der", type: "pkcs8" }).toString("base64url"), state: "pending",
        } };
      }
      const { record } = saved;
      const me = identity(saved);
      const { computerId, keyId, publicKey } = record;
      const app = callerIdentityEnabled() ? "cli" : undefined;
      let r: Awaited<ReturnType<ExecutorRequest>>;
      for (let left = 4; ; left--) {
        // Pending while the reply is out, also with a code: a lost reply closes this key at the next enroll.
        save({ ...record, state: "pending" });
        const issuedAtMs = now();
        const signature = await me.sign(executorStatement("enroll", actor, computerId, keyId, publicKey, issuedAtMs, ...(app ? [app] : [])));
        r = await request("POST", "/enroll", { computerId, keyId, publicKey, issuedAtMs, signature,
          ...(app ? { app } : {}), ...(code !== undefined ? { code } : {}) });
        const answer = r.status === 409 ? (r.body as { error?: unknown } | null)?.error : undefined;
        if (answer !== "code_required" && answer !== "code_invalid") break;
        save({ ...record, state: "code" }); // not enrolled: the same key can be finished later
        const refused = answer === "code_invalid";
        if ((refused && !ask) || left <= 1) {
          throw new ExecutorError(t("The code was not accepted: it is wrong, expired or used up. For a new code run: {0}", again));
        }
        if (!refused) await sendCode(record);
        code = "";
        if (ask) {
          const question = refused ? t("The code was not accepted. Code from the e-mail (8 digits):")
            : t("A code was sent to your verified e-mail address. Code (8 digits):");
          do code = (await ask(question + " ")).replace(/\s/g, ""); while (code && !enrollmentCode.test(code));
        }
        if (!code) {
          throw new ExecutorError(t("This computer is not enrolled yet. Finish within 10 minutes with the code from the e-mail: {0}", again + " --code <code>"));
        }
        const waiting = load()?.record;
        if (waiting?.computerId !== computerId || waiting.state !== "code") {
          throw new ExecutorError(t("Another enrollment ran at the same time. Run enroll again."));
        }
      }
      if (r.status >= 400 && r.status < 500 && r.status !== 408) {
        remove(); // a definite refusal: this key was not enrolled
        throw new ExecutorError(r.status === 404 ? t("Computer execution is not available on this server.")
          : t("The server refused to enroll this computer. An admin or owner with a verified email is needed."));
      }
      if (r.status !== 201 || !z.strictObject({ computerId: z.literal(computerId), keyId: z.literal(keyId) }).safeParse(r.body).success) {
        throw new ExecutorError(t("The enrollment result is unknown. Run enroll again."));
      }
      let stored: string | undefined;
      try { stored = load()?.record.computerId; }
      catch { throw new ExecutorError(t("The enrollment result is unknown. Run enroll again.")); }
      if (stored !== computerId) throw new ExecutorError(t("Another enrollment ran at the same time. Run enroll again."));
      // The server has enrolled this key. A key that stays pending is replaced by the next enroll.
      try { save({ ...record, state: "enrolled" }); }
      catch { throw new ExecutorError(t("The enrollment result is unknown. Run enroll again.")); }
      forgetCallerKeys();
      return me;
    },
    /** Revokes on the server first; the local key is removed only after the server confirmed. */
    async revoke(): Promise<boolean> {
      let id: string | undefined;
      try { id = load()?.record.computerId; }
      catch (error) {
        // An unreadable record cannot sign; its id may still be readable for the revocation.
        const text = store(b => b.get(EXECUTOR_KEY_SERVICE, account));
        let raw: unknown;
        try { raw = JSON.parse(text ?? "null"); } catch { raw = undefined; }
        const known = z.object({ computerId: uuid }).safeParse(raw);
        if (!known.success) { remove(); throw error; }
        id = known.data.computerId;
      }
      if (!id) return false;
      await revokeRemote(id);
      try { remove(); }
      finally { forgetCallerKeys(); }
      return true;
    },
  };
}
