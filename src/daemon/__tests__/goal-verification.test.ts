import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { checkGoal, goalRevision } from "../goal-verification";
import { apiFetch } from "../../forge/client";

vi.mock("../../forge/client", () => ({ apiFetch: vi.fn() }));
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
const binding = { goalId: "gl_12345678-1234-4123-8123-123456789abc", tenantId: "tenant", companyId: "company" };
const goal = { manager_agent_id: "manager", reviewBudgetHash: "a".repeat(64), id: binding.goalId, company_id: "company", status: "WAITING", ledger: { awaitingVerification: true }, result: "private" };
const tasks = [{ assignee_agent_id: "worker", company_id: "company", goal_id: goal.id, result: "private" }];
const snapshot = async () => ({ goal, tasks });
const answer = (patch = {}) => vi.mocked(apiFetch).mockImplementation(async (_, opts) => ({
  result: { ...opts.body as object, tenantId: "tenant", userId: "owner", verifierId: "reviewer", verdict: "pass",
    evidenceSha256: "c".repeat(64), issuedAt: Date.now()-1000, expiresAt: Date.now()+60000, ...patch },
}));
beforeEach(() => { vi.clearAllMocks(); answer(); });

it("checks again after withdrawal and sends no local evidence", async () => {
  expect(await checkGoal(cfg, binding, snapshot)).toMatchObject({ revision: goalRevision(binding, await snapshot()) });
  expect(JSON.stringify(vi.mocked(apiFetch).mock.calls[0][1].body)).not.toContain("private");
  vi.mocked(apiFetch).mockResolvedValue({ result: null });
  expect(await checkGoal(cfg, binding, snapshot)).toBeNull();
});

it("rejects a task changed during lookup", async () => {
  const read = vi.fn(snapshot).mockResolvedValueOnce({ goal, tasks: [{ ...tasks[0], result: "old" }] });
  expect(await checkGoal(cfg, binding, read)).toBeNull();
});

it("blocks local hosts, mismatched company and incomplete goals before lookup", async () => {
  expect(await checkGoal({ ...cfg, apiUrl: "http://localhost" }, binding, snapshot)).toBeNull();
  expect(await checkGoal(cfg, { ...binding, companyId: "other" }, snapshot)).toBeNull();
  expect(await checkGoal(cfg, binding, async () => ({ goal: { ...goal, status: "RUNNING" }, tasks }))).toBeNull();
  expect(apiFetch).not.toHaveBeenCalled();
});

it.each([{ nonce: "old" }, { revision: "old" }, { goalId: "other" }, { tenantId: "other" },
  { companyId: "other" }, { verifierId: "owner" }, { verifierId: "manager" }, { verifierId: "worker" }, { verifierId: " " }, { revoked: true }, { expiresAt: Date.now() },
  { issuedAt: Date.now()+30000 }, { expiresAt: Date.now()+300000 }, { verdict: "local" }])("rejects %j", async patch => {
  answer(patch);
  expect(await checkGoal(cfg, binding, snapshot)).toBeNull();
});

it.each([null, "b".repeat(64)])("rejects missing or changed budget on re-read (%s)", async reviewBudgetHash => {
  const read = vi.fn(snapshot).mockResolvedValueOnce({ goal, tasks })
    .mockResolvedValueOnce({ goal: { ...goal, reviewBudgetHash: reviewBudgetHash! }, tasks });
  expect(await checkGoal(cfg, binding, read)).toBeNull();
});

it("does not query a legacy daemon without current budget evidence", async () => {
  expect(await checkGoal(cfg, binding, async () => ({ goal: { ...goal, reviewBudgetHash: null }, tasks }))).toBeNull();
  expect(apiFetch).not.toHaveBeenCalled();
});

const posture = JSON.stringify({ version: "budget-posture-v2" });
const budgetSha256 = createHash("sha256").update(posture).digest("hex");
const bound = async () => ({ goal: { ...goal, reviewBudget: posture, reviewBudgetHash: budgetSha256 }, tasks });
const answerV2 = (patch = {}) => vi.mocked(apiFetch).mockImplementation(async (_, opts) => {
  const { budgetPosture: _sent, ...body } = opts.body as Record<string, unknown>;
  return { result: { ...body, budgetSha256, tenantId: "tenant", userId: "owner", verifierId: "reviewer", verdict: "pass",
    evidenceSha256: "c".repeat(64), issuedAt: Date.now()-1000, expiresAt: Date.now()+60000, ...patch } };
});

it("sends the exact posture text with a v2 request and accepts only an answer about it", async () => {
  answerV2();
  expect(await checkGoal(cfg, binding, bound)).toMatchObject({ version: "goal-verification.v2", budgetSha256 });
  expect(vi.mocked(apiFetch).mock.calls[0][1].body).toMatchObject({ version: "goal-verification.v2", budgetPosture: posture });
  for (const patch of [{ budgetSha256: "d".repeat(64) }, { version: "goal-verification.v1" }, { version: undefined }, { extra: 1 }]) {
    answerV2(patch);
    expect(await checkGoal(cfg, binding, bound)).toBeNull();
  }
  answer({ version: undefined }); // a v1-shaped answer to a v2 request
  expect(await checkGoal(cfg, binding, bound)).toBeNull();
});

it("does not ask about a posture that differs from its hash", async () => {
  const forged = async () => ({ goal: { ...goal, reviewBudget: `${posture} `, reviewBudgetHash: budgetSha256 }, tasks });
  expect(await checkGoal(cfg, binding, forged)).toBeNull();
  expect(apiFetch).not.toHaveBeenCalled();
});
