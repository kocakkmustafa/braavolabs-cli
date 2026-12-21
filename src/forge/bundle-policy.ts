import { z } from "zod";
import { apiFetch } from "./client";
import { type Config, isConfigOwnerCurrent } from "./config";

// EK3-02. Read the platform's shared policy for the connector tools a package
// asks for, before anything is installed. The platform answers each tool from
// the trusted organization authority it reads itself (ENT-01 and ONY-06); the
// CLI sends only ids it was told, never an account or grant. The answer is a
// restriction preview: it can narrow access, it is never a grant.
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
export const policyTarget = z.strictObject({ companyId: id, agentId: id, installationId: id });
const TOOL = /^mcp_[A-Za-z0-9_.-]{1,143}$/;
const MAX_TOOLS = 20;
const answer = z.strictObject({
  toolName: z.string(),
  effective: z.enum(["require-approval", "deny"]),
  previewOnly: z.literal(true),
});

async function freshResponse(url: string, init?: any) {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const cache = response.headers
    .get("cache-control")
    ?.toLowerCase()
    .split(",")
    .map((s) => s.trim());
  const age = response.headers.get("age");
  if (
    response.status !== 200 ||
    response.redirected ||
    (age !== null && age !== "0") ||
    !cache?.includes("private") ||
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
    if ((size += chunk.length) > 2048) throw new Error("Unavailable policy");
    bytes.push(Buffer.from(chunk));
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
  const value = answer.parse(JSON.parse(text));
  if (text.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length !== Object.keys(value).length) throw new Error("Unavailable policy");
  return new Response(JSON.stringify(value));
}

type Connector = { provider: string; scopes: string[] };
type PolicyTool = { toolName: string; provider: string; scope: string; effective: "require-approval" | "deny" };
export type BundlePolicy =
  | { source: "platform"; status: "available"; tools: PolicyTool[]; unchecked: number; authorized: false }
  | { source: "platform"; status: "unavailable"; tools: []; unchecked: number; authorized: false };

export const unavailablePolicy = (unchecked = 0): BundlePolicy => ({
  source: "platform",
  status: "unavailable",
  tools: [],
  unchecked,
  authorized: false,
});

// The platform names a connector tool mcp_<provider>_<scope> and splits at the
// first underscore, so a provider containing one cannot be asked about; "p" is
// the reserved per-installation namespace.
const toolFor = (row: Connector, scope: string) =>
  /^[A-Za-z0-9.-]+$/.test(row.provider) && row.provider !== "p" && TOOL.test(`mcp_${row.provider}_${scope}`)
    ? `mcp_${row.provider}_${scope}`
    : undefined;

export async function readBundlePolicy(
  cfg: Config,
  manifestText: string,
  target: z.infer<typeof policyTarget>,
  connectors: Connector[],
): Promise<BundlePolicy> {
  const { companyId, agentId, installationId } = policyTarget.parse(target);
  const rows = connectors.flatMap((row) => row.scopes.map((scope) => ({ row, scope, toolName: toolFor(row, scope) })));
  const asked = rows.filter((r): r is typeof r & { toolName: string } => r.toolName !== undefined).slice(0, MAX_TOOLS);
  const unchecked = rows.length - asked.length;
  const { token, apiUrl } = cfg;
  if (!token || apiUrl !== "https://braavolabs.com/api/v1" || !asked.length) return unavailablePolicy(rows.length);
  const current = () => {
    if (cfg.token !== token || cfg.apiUrl !== apiUrl || !isConfigOwnerCurrent(cfg))
      throw new Error("Unavailable policy");
  };
  const manifest = JSON.parse(manifestText);
  const tools: PolicyTool[] = [];
  try {
    for (const { row, scope, toolName } of asked) {
      current();
      const result = await apiFetch(`/export/${encodeURIComponent(companyId)}/micro-app/policy`, {
        cfg: { token, apiUrl },
        method: "POST",
        raw: true,
        fetchImpl: freshResponse,
        body: { manifest, agentId, installationId, toolName },
      });
      current();
      if (result.status !== 200) return unavailablePolicy(rows.length);
      const row2 = answer.parse(result.body);
      if (row2.toolName !== toolName) return unavailablePolicy(rows.length);
      tools.push({ toolName, provider: row.provider, scope, effective: row2.effective });
    }
  } catch {
    return unavailablePolicy(rows.length);
  }
  return { source: "platform", status: "available", tools, unchecked, authorized: false };
}

export function policySummary(policy: BundlePolicy, tr: boolean) {
  const label = (v: string) =>
    v === "deny" ? (tr ? "Engelli" : "Blocked") : tr ? "Onay gerekir" : "Approval required";
  if (policy.status === "unavailable") {
    return tr
      ? "Ortak politika · Okunamadı. Hiçbir araç için erişim doğrulanmadı."
      : "Shared policy · Could not be read. No tool access verified.";
  }
  const lines = [
    tr
      ? "Ortak politika · Platformun kuruluş yetkisinden okunan kısıtlama. İzin vermez. Kurulum kapalı."
      : "Shared policy · Restriction read from the platform's organization authority. Grants nothing. Installation disabled.",
  ];
  for (const row of policy.tools) lines.push(`  ${row.provider} · ${row.scope} · ${label(row.effective)}`);
  if (policy.unchecked)
    lines.push(tr ? `  Sorulmayan araç · ${policy.unchecked}` : `  Tools not checked · ${policy.unchecked}`);
  return lines.join("\n");
}
