import { createHash, randomBytes } from "node:crypto";
import type { Config } from "../forge/config";
import { apiFetch } from "../forge/client";

const validId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,128}$/.test(value);
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

const VERSION = "goal-verification.v2";

type Binding = { tenantId: string; companyId: string; goalId: string };
type Snapshot = {
  goal: { manager_agent_id: string; reviewBudgetHash: string | null; reviewBudget?: string | null; id: string; company_id: string; status: string; ledger: { awaitingVerification?: boolean } | null };
  tasks: { assignee_agent_id: string; company_id: string; goal_id: string }[];
};

// Bind the entire daemon snapshot, including all task outputs, timestamps,
// plan and assessment history. Never transmit the raw work to the platform.
export function goalRevision(binding: Binding, { goal, tasks }: Snapshot) {
  const { tenantId, companyId, goalId } = binding;
  // A posture text is only worth its hash: never bind or send one that differs.
  if (goal.reviewBudget != null && createHash("sha256").update(goal.reviewBudget).digest("hex") !== goal.reviewBudgetHash) return null;
  if (!validId(tenantId) || !validId(companyId) || !/^gl_[a-f0-9-]{36}$/.test(goalId) ||
      goal.id !== goalId || goal.company_id !== companyId || goal.status !== "WAITING" ||
      goal.ledger?.awaitingVerification !== true || !digest(goal.reviewBudgetHash) ||
      !validId(goal.manager_agent_id) || !Array.isArray(tasks) || !tasks.length ||
      tasks.some(task => !validId(task?.assignee_agent_id) || task.company_id !== companyId || task.goal_id !== goalId)) return null;
  const bytes = JSON.stringify(["goal-v1", tenantId, companyId, goalId, goal, tasks]);
  return createHash("sha256").update(bytes).digest("hex");
}

// A point-in-time observation only. Never persist DONE or reuse a past pass.
export async function checkGoal(cfg: Config, binding: Binding, snapshot: () => Promise<Snapshot>) {
  if (cfg.apiUrl !== "https://braavolabs.com/api/v1" || !cfg.token) return null;
  const initial = await snapshot();
  const revision = goalRevision(binding, initial);
  if (!revision) return null;
  const nonce = randomBytes(32).toString("hex");
  const { companyId, goalId, tenantId } = binding;
  // v2 lets the platform check the budget posture itself. Without usage reports only the old request exists, which such a platform refuses.
  const budgetPosture = initial.goal.reviewBudget;
  const response = await apiFetch("/jobs/goal-verification", {
    cfg, method: "POST", body: { companyId, goalId, revision, nonce, ...(budgetPosture ? { version: VERSION, budgetPosture } : {}) }, signal: AbortSignal.timeout(10000),
  });
  const row = response?.result;
  if (row?.verdict !== "pass" || row.nonce !== nonce || row.companyId !== companyId ||
      row.goalId !== goalId || row.tenantId !== tenantId || row.revision !== revision ||
      !validId(row.userId) || !validId(row.verifierId) || row.userId === row.verifierId ||
      row.verifierId === initial.goal.manager_agent_id ||
      initial.tasks.some(task => task.assignee_agent_id === row.verifierId) ||
      !digest(row.evidenceSha256) || !Number.isSafeInteger(row.issuedAt) ||
      !Number.isSafeInteger(row.expiresAt) || row.expiresAt - row.issuedAt > 300000 ||
      Object.keys(row).length !== (budgetPosture ? 13 : 11) ||
      (budgetPosture && (row.version !== VERSION || row.budgetSha256 !== initial.goal.reviewBudgetHash))) return null;
  if (goalRevision(binding, await snapshot()) !== revision) return null;
  const checkedAt = Date.now();
  if (row.issuedAt > checkedAt || row.expiresAt <= checkedAt) return null;
  return { ...row, checkedAt };
}
