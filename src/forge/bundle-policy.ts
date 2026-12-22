import { createHash } from "node:crypto";
import { z } from "zod";
import { apiFetch } from "./client";
import { isConfigOwnerCurrent, type Config } from "./config";
import { t } from "./locale";

// EK3-02. Read the platform's shared policy for the connector tools a package
// asks for, before anything is installed. The platform answers each tool from
// the trusted organization authority it reads itself (ENT-01 and ONY-06); the
// CLI sends only ids it was told, never an account or grant. The answer is a
// restriction preview: it can narrow access, it is never a grant.
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
export const policyTarget = z.strictObject({ companyId: id, agentId: id, installationId: id });
export const policyRevision = z.string().regex(/^[a-f0-9]{64}$/);
const TOOL = /^mcp_[A-Za-z0-9_.-]{1,143}$/;
const MAX_TOOLS = 20;
const answer = z.strictObject({
  toolName: z.string(), effective: z.enum(["require-approval", "deny"]), previewOnly: z.literal(true),
  revision: policyRevision.nullable(),
}).refine(row => row.effective === "deny" || row.revision !== null);

async function freshResponse(url: string, init?: any) {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const cache = response.headers.get("cache-control")?.toLowerCase().split(",").map(s => s.trim());
  const age = response.headers.get("age");
  if (response.status !== 200 || response.redirected || (age !== null && age !== "0") ||
      !cache?.includes("private") || !cache.includes("no-store") ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      !response.body) {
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
type PolicyTool = {
  toolName: string; provider: string; scope: string; effective: "require-approval" | "deny"; revision: string | null;
};
export type BundlePolicy =
  | { source: "platform"; status: "available"; tools: PolicyTool[]; unchecked: number; revision: string; authorized: false }
  | { source: "platform"; status: "changed"; tools: []; unchecked: number; expected: string; revision: string; authorized: false }
  | { source: "platform"; status: "unavailable"; tools: []; unchecked: number; authorized: false };

export const unavailablePolicy = (unchecked = 0): BundlePolicy =>
  ({ source: "platform", status: "unavailable", tools: [], unchecked, authorized: false });

// The platform names a connector tool mcp_<provider>_<scope> and splits at the
// first underscore, so a provider containing one cannot be asked about; "p" is
// the reserved per-installation namespace.
const toolFor = (row: Connector, scope: string) =>
  /^[A-Za-z0-9.-]+$/.test(row.provider) && row.provider !== "p" && TOOL.test(`mcp_${row.provider}_${scope}`)
    ? `mcp_${row.provider}_${scope}` : undefined;

// One revision for the whole answer: the target, every requested scope (also the
// ones that were not checked) and the authority revision behind each verdict.
// CLI and desktop compute the same value from the same answers.
const packageRevision = (
  target: z.infer<typeof policyTarget>, rows: { provider: string; scope: string; tool?: PolicyTool }[],
) => createHash("sha256").update(
  JSON.stringify(["bundle-policy.v1", target.companyId, target.agentId, target.installationId,
    rows.map(row => [row.provider, row.scope, row.tool?.effective ?? null, row.tool?.revision ?? null])]),
).digest("hex");

export async function readBundlePolicy(
  cfg: Config, manifestText: string, target: z.infer<typeof policyTarget>, connectors: Connector[],
  expected?: string,
): Promise<BundlePolicy> {
  const { companyId, agentId, installationId } = policyTarget.parse(target);
  const rows = connectors.flatMap(row => row.scopes.map(scope => ({ row, scope, toolName: toolFor(row, scope) })));
  const asked = rows.filter((r): r is typeof r & { toolName: string } => r.toolName !== undefined).slice(0, MAX_TOOLS);
  const unchecked = rows.length - asked.length;
  const { token, apiUrl } = cfg;
  if (!token || apiUrl !== "https://braavolabs.com/api/v1" || !asked.length) return unavailablePolicy(rows.length);
  const current = () => {
    if (cfg.token !== token || cfg.apiUrl !== apiUrl || !isConfigOwnerCurrent(cfg)) throw new Error("Unavailable policy");
  };
  const manifest = JSON.parse(manifestText);
  const ask = async () => {
    const tools: PolicyTool[] = [];
    for (const { row, scope, toolName } of asked) {
      current();
      const result = await apiFetch(`/export/${encodeURIComponent(companyId)}/micro-app/policy`, {
        cfg: { token, apiUrl }, method: "POST", raw: true, fetchImpl: freshResponse,
        body: { manifest, agentId, installationId, toolName },
      });
      current();
      const verdict = result.status === 200 ? answer.parse(result.body) : undefined;
      if (verdict?.toolName !== toolName) throw new Error("Unavailable policy");
      tools.push({ toolName, provider: row.provider, scope, effective: verdict.effective, revision: verdict.revision });
    }
    return tools;
  };
  const revisionOf = (tools: PolicyTool[]) => packageRevision({ companyId, agentId, installationId }, rows.map(
    ({ row, scope, toolName }) => ({ provider: row.provider, scope, tool: tools.find(tool => tool.toolName === toolName) })));
  try {
    const tools = await ask();
    const revision = revisionOf(tools);
    // Several tools are several reads: only an unchanged second pass shows they belong together.
    if (tools.length > 1 && revisionOf(await ask()) !== revision) return unavailablePolicy(rows.length);
    if (expected !== undefined && expected !== revision) {
      return { source: "platform", status: "changed", tools: [], unchecked: rows.length, expected: expected, revision, authorized: false };
    }
    return { source: "platform", status: "available", tools, unchecked, revision, authorized: false };
  } catch {
    return unavailablePolicy(rows.length);
  }
}

export function policySummary(policy: BundlePolicy, tr: boolean) {
  const label = (v: string) => v === "deny" ? (tr ? "Engelli" : "Blocked") : (tr ? "Onay gerekir" : "Approval required");
  if (policy.status === "unavailable") {
    return tr ? "Ortak politika · Okunamadı. Hiçbir araç için erişim doğrulanmadı."
      : "Shared policy · Could not be read. No tool access verified.";
  }
  if (policy.status === "changed") return t("The shared policy changed. Expected revision {0}, current revision {1}. Read it again before you rely on it.", policy.expected, policy.revision);
  const lines = [tr
    ? "Ortak politika · Platformun kuruluş yetkisinden okunan kısıtlama. İzin vermez. Kurulum kapalı."
    : "Shared policy · Restriction read from the platform's organization authority. Grants nothing. Installation disabled."];
  for (const row of policy.tools) lines.push(`  ${row.provider} · ${row.scope} · ${label(row.effective)}`);
  if (policy.unchecked) lines.push(tr ? `  Sorulmayan araç · ${policy.unchecked}` : `  Tools not checked · ${policy.unchecked}`);
  lines.push("  " + t("Policy revision {0}", policy.revision));
  return lines.join("\n");
}
