import { z } from "zod";
import { apiFetch } from "./client";
import { type Config, isConfigOwnerCurrent } from "./config";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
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
const restriction = z.enum(["require-approval", "deny"]);
const snapshot = z.strictObject({
  version: z.literal("mcp-authority.v1"),
  ...scope,
  authorizationRevision: revision,
  baseline: restriction,
  effective: restriction,
});
export const authorityTarget = z.strictObject({ ...scope, expectedRevision: revision.optional() });
const unavailable = (): never => {
  throw new Error("Unavailable MCP snapshot");
};

// The platform response has exactly ten string fields. Keep diagnostics
// independent of remote bodies and reject duplicate keys before projection.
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
  const value = snapshot.parse(JSON.parse(text));
  const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/g);
  if (keys?.length !== Object.keys(value).length) unavailable();
  return new Response(JSON.stringify(value));
}

// Compare two fresh observations without refreshing credentials, saving
// state, contacting the named tool or treating its restriction as a grant.
export async function readRestrictions(cfg: Config, target: z.infer<typeof authorityTarget>) {
  const { expectedRevision, ...expected } = authorityTarget.parse(target);
  const { companyId, agentId, installationId, toolName } = expected;
  const query = new URLSearchParams({ companyId, agentId, installationId, toolName });
  const { token, apiUrl } = cfg;
  if (!token || apiUrl !== "https://braavolabs.com/api/v1") return unavailable();
  const current = () => {
    if (cfg.token !== token || cfg.apiUrl !== apiUrl || !isConfigOwnerCurrent(cfg)) unavailable();
  };
  const read = async () => {
    current();
    const result = await apiFetch("/marketplace/tool-authority?" + query, {
      cfg: { token, apiUrl },
      raw: true,
      fetchImpl: freshResponse,
    });
    current();
    if (result.status !== 200) return unavailable();
    const row = snapshot.parse(result.body);
    if (
      Object.entries(expected).some(([key, value]) => row[key as keyof typeof expected] !== value) ||
      (expectedRevision && row.authorizationRevision !== expectedRevision) ||
      (row.baseline === "deny" && row.effective !== "deny")
    )
      unavailable();
    return row;
  };
  const first = await read();
  const last = await read();
  current();
  if (
    last.authorizationRevision !== first.authorizationRevision ||
    first.baseline !== last.baseline ||
    first.effective !== last.effective
  )
    unavailable();
  const { version, baseline, effective, authorizationRevision } = last;
  return { version, toolName, baseline, effective, authorizationRevision, authorized: false };
}
