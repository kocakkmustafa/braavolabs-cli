import { readFileSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "./real-place";
import { apiFetch, type RawResult } from "../forge/client";
import type { Config } from "../forge/config";
import type { CompletionAuthority } from "./code-completion";
import { textDigest } from "./turn-rewind";

// BRA-424 KOD-09: CompletionAuthority bound to the platform routes
// /api/v1/coding-completions/v1 (platform coding-completion module). OFF:
// used only when BRAAVO_CODING_COMPLETION is literally "1" and a signer of
// this computer's enrolled executor key is supplied. Every request is signed
// with that key over the platform's canonical statement; tenant and user are
// the access token's, the device is the enrolled computer.
//
// lookup(key) attests the terminal outcome "completed" with the hash of the
// durable closure record and returns the receipt it gets back. The server
// answers the same statement idempotently (same receipt) and refuses any
// other statement for the attempt (other hash, outcome, device or key), so a
// refusal is never followed by the unbound signed lookup: a receipt is only
// ever the one for this exact closure. notifyCompletion calls it only after
// durable local closure. consumeOnce is the signed delivery ack, once per
// account/run/attempt across devices.
//
// Known limit: the server accepts statements issued at most 30 s before or
// 5 s after its clock; a computer clock outside that window gets "unknown"
// for every completion (no retry, by the seam's design).
export const codingCompletionEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_CODING_COMPLETION === "1";

export interface CompletionSigner {
  computerId: string;
  keyId: string;
  // ES256 over the UTF-8 statement, base64url (raw r||s), as the platform verifies.
  sign(statement: string): Promise<string>;
}

export type CompletionRequest = (path: "attestations" | "deliveries", body: unknown) => Promise<{ status: number; body: unknown }>;

const domain = "braavo.coding-completion";
const statement = (actor: { tenantId: string; userId: string }, op: string, s: CompletionSigner, ...rest: (string | number)[]) =>
  JSON.stringify([domain, 1, "ES256", op, actor.tenantId, actor.userId, s.computerId, s.keyId, ...rest]);

export function httpCompletionAuthority(o: {
  tenantId: string; account: string; run: string; attempt: string;
  signer: CompletionSigner;
  // sha256 hex of the durable local closure record.
  workHash: () => string;
  request: CompletionRequest;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}): CompletionAuthority | undefined {
  if (!codingCompletionEnabled(o.env)) return undefined;
  // The platform takes only a lowercase UUID computer id.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(o.signer.computerId)) return undefined;
  const actor = { tenantId: o.tenantId, userId: o.account };
  const s = o.signer;
  const now = o.now ?? Date.now;
  const signed = async (op: string, body: Record<string, unknown>, ...rest: (string | number)[]) => {
    const issuedAtMs = now();
    return { ...body, computerId: s.computerId, keyId: s.keyId, issuedAtMs,
      signature: await s.sign(statement(actor, op, s, ...rest, issuedAtMs)) };
  };
  return {
    current: () => ({ account: o.account, device: s.computerId, run: o.run, attempt: o.attempt }),
    async lookup(key) {
      const workHash = o.workHash();
      if (!/^[0-9a-f]{64}$/.test(workHash)) return null;
      const attested = await o.request("attestations",
        await signed("attest", { key, outcome: "completed", workHash }, key, "completed", workHash));
      if (attested.status !== 201) return null;
      const b = attested.body as { outcome?: unknown; receipt?: unknown } | null;
      return b && b.outcome === "completed" ? b.receipt ?? null : null;
    },
    async consumeOnce(key, receipt) {
      const ack = await o.request("deliveries", await signed("deliver", { key, receipt }, key, receipt));
      return ack.status === 200 ? ack.body : null;
    },
  };
}

// The transport through the CLI's credential-gated client (host gate, no
// redirects, token refresh). Non-2xx answers come back as a status, never
// as a thrown body; network errors throw and notifyCompletion reports
// "unknown" without retrying.
export function apiCompletionRequest(cfg: Config, fetchImpl?: Parameters<typeof apiFetch>[1]["fetchImpl"]): CompletionRequest {
  return async (path, body) => {
    const r = (await apiFetch(`/coding-completions/v1/${path}`, { method: "POST", body, cfg, raw: true, timeoutMs: 15_000, fetchImpl })) as RawResult;
    return { status: r.status, body: r.body };
  };
}

// The work hash the server binds: sha256 of the durable closure record that
// codeSession(folder, ..., id, ...).finish(true) wrote before it notifies.
export function closureDigest(folder: string, id: string): string {
  return textDigest(readFileSync(join(realPath(folder), "code-" + textDigest(id), "state"), "utf8"));
}
