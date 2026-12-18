import { createHash, randomBytes } from "node:crypto";
import type { Config } from "../forge/config";
import { apiFetch } from "../forge/client";

type Binding = { tenantId: string; companyId: string; goalId: string };
type Snapshot = {
  goal: { id: string; company_id: string; status: string; ledger: { awaitingVerification?: boolean } | null };
  tasks: { company_id: string; goal_id: string }[];
};

// Bind the entire daemon snapshot, including all task outputs, timestamps,
// plan and assessment history. Never transmit the raw work to the platform.
export function goalRevision(binding: Binding, { goal, tasks }: Snapshot) {
  const { tenantId, companyId, goalId } = binding;
  if (!/^[\w-]{1,128}$/.test(tenantId) || !/^gl_[a-f0-9-]{36}$/.test(goalId) ||
      goal.id !== goalId || goal.company_id !== companyId || goal.status !== "WAITING" ||
      goal.ledger?.awaitingVerification !== true || !Array.isArray(tasks) ||
      tasks.some(task => task.company_id !== companyId || task.goal_id !== goalId)) return null;
  const bytes = JSON.stringify(["goal-v1", tenantId, companyId, goalId, goal, tasks]);
  return createHash("sha256").update(bytes).digest("hex");
}

// A point-in-time observation only. Never persist DONE or reuse a past pass.
export async function checkGoal(cfg: Config, binding: Binding, snapshot: () => Promise<Snapshot>) {
  if (cfg.apiUrl !== "https://braavolabs.com/api/v1" || !cfg.token) return null;
  const revision = goalRevision(binding, await snapshot());
  if (!revision) return null;
  const nonce = randomBytes(32).toString("hex");
  const { companyId, goalId, tenantId } = binding;
  const response = await apiFetch("/jobs/goal-verification", {
    cfg, method: "POST", body: { companyId, goalId, revision, nonce }, signal: AbortSignal.timeout(10000),
  });
  const row = response?.result;
  if (row?.verdict !== "pass" || row.nonce !== nonce || row.companyId !== companyId ||
      row.goalId !== goalId || row.tenantId !== tenantId || row.revision !== revision ||
      typeof row.userId !== "string" || !row.userId || typeof row.verifierId !== "string" ||
      !row.verifierId || row.userId === row.verifierId || typeof row.evidenceSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(row.evidenceSha256) || !Number.isSafeInteger(row.issuedAt) ||
      !Number.isSafeInteger(row.expiresAt) || row.expiresAt - row.issuedAt > 300000 ||
      Object.keys(row).length !== 11) return null;
  if (goalRevision(binding, await snapshot()) !== revision) return null;
  const checkedAt = Date.now();
  if (row.issuedAt > checkedAt || row.expiresAt <= checkedAt) return null;
  return { ...row, checkedAt };
}
