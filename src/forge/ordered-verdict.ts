// BRA-476 EK2-03. Client enforcement of the platform's ordered-rules verdict
// for one MCP tool. The server evaluates the ordered rules on its own current
// policy version (a per-tenant epoch) and the issuer-bound authorization
// revision. This client never evaluates rules itself and never relaxes them:
// two fresh reads must agree, pinned revisions must still match, the verdict
// may not be weaker than the restriction snapshot, and nothing here is a grant.
import { z } from "zod";
import { apiFetch } from "./client";
import { type Config, isConfigOwnerCurrent } from "./config";
import { readRestrictions } from "./mcp-authority";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const policy = z.string().regex(/^[1-9][0-9]{0,18}$/);
const scope = {
  tenantId: id,
  accountId: id,
  companyId: id,
  agentId: id,
  installationId: id,
  toolName: z
    .string()
    .max(147)
    .regex(/^mcp_[a-z0-9][a-z0-9-]{1,60}[a-z0-9]_[A-Za-z0-9_.-]+$/),
};
const effect = z.enum(["require-approval", "deny"]);
const verdict = z.strictObject({
  version: z.literal("ordered-verdict.v1"),
  ...scope,
  authorizationRevision: revision,
  policyRevision: policy,
  effect,
});
export type OrderedVerdict = z.infer<typeof verdict>;
export const orderedTarget = z.strictObject({
  ...scope,
  expectedRevision: revision.optional(),
  expectedPolicy: policy.optional(),
});
type Pin = { authorizationRevision?: string; policyRevision?: string };
const unavailable = (): never => {
  throw new Error("Unavailable ordered verdict");
};
const rank = { "require-approval": 1, deny: 2 } as const;

/** Pure gate for a client about to act on a platform tool. Anything stale,
 * malformed or missing denies; otherwise the server's verdict stands. */
export function enforceOrderedVerdict(pinned: Pin, fresh: unknown): "deny" | "require-approval" {
  const row = verdict.safeParse(fresh);
  if (!row.success) return "deny";
  if (
    (pinned.authorizationRevision !== undefined && pinned.authorizationRevision !== row.data.authorizationRevision) ||
    (pinned.policyRevision !== undefined && pinned.policyRevision !== row.data.policyRevision)
  )
    return "deny";
  return row.data.effect;
}

// Exactly ten string fields, fresh and private. Diagnostics never echo bodies.
async function freshResponse(url: string, init?: RequestInit) {
  const request = { ...init, cache: "no-store" as const };
  const response = await fetch(url, request);
  const cache = response.headers
    .get("cache-control")
    ?.toLowerCase()
    .split(",")
    .map((s) => s.trim());
  const age = response.headers.get("age");
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    (age !== null && age !== "0") ||
    cache?.length !== 2 ||
    !cache.includes("private") ||
    !cache.includes("no-store") ||
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
    !response.body
  ) {
    await response.body?.cancel();
    return new Response("{}", { status: response.status === 401 ? 401 : 502 });
  }
  const bytes: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 4096) unavailable();
    bytes.push(Buffer.from(chunk));
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
  const value = verdict.parse(JSON.parse(text));
  const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/g);
  if (keys?.length !== Object.keys(value).length) unavailable();
  return new Response(JSON.stringify(value));
}

/** Two fresh verdict reads around the restriction snapshot. Every read must
 * name the same target and revisions; the verdict may only add restriction. */
export async function readOrderedVerdict(cfg: Config, target: z.infer<typeof orderedTarget>) {
  const { expectedRevision, expectedPolicy, ...expected } = orderedTarget.parse(target);
  const { companyId, agentId, installationId, toolName } = expected;
  const query = new URLSearchParams({ companyId, agentId, installationId, toolName });
  const { token, apiUrl } = cfg;
  if (!token || apiUrl !== "https://braavolabs.com/api/v1") return unavailable();
  const current = () => {
    if (cfg.token !== token || cfg.apiUrl !== apiUrl || !isConfigOwnerCurrent(cfg)) unavailable();
  };
  const read = async () => {
    current();
    const result = await apiFetch("/marketplace/tool-authority/ordered?" + query, {
      cfg: { token, apiUrl },
      raw: true,
      fetchImpl: freshResponse,
    });
    current();
    if (result.status !== 200) return unavailable();
    const row = verdict.parse(result.body);
    if (
      Object.entries(expected).some(([key, value]) => row[key as keyof typeof expected] !== value) ||
      enforceOrderedVerdict({ authorizationRevision: expectedRevision, policyRevision: expectedPolicy }, row) !==
        row.effect
    ) {
      unavailable();
    }
    return row;
  };
  const first = await read();
  const restriction = await readRestrictions(cfg, { ...expected, expectedRevision: first.authorizationRevision });
  const last = await read();
  current();
  if (
    last.authorizationRevision !== first.authorizationRevision ||
    last.policyRevision !== first.policyRevision ||
    last.effect !== first.effect ||
    rank[last.effect] < rank[restriction.effective]
  )
    unavailable();
  const { version, authorizationRevision, policyRevision } = last;
  return {
    version,
    toolName,
    baseline: restriction.baseline,
    effective: last.effect,
    authorizationRevision,
    policyRevision,
    authorized: false as const,
  };
}
