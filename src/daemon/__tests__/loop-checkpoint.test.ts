import { expect, it } from "vitest";
import { loopCheckpoint } from "../loop-checkpoint";

const spend = { version: "spend-cap.v1", decision: "allow", reason: "reserved", maxMicroUsd: "10000" };
const allow = { version: "loop-budget.v1", action: "allow", usage: { turns: 2, agentMessages: 0 } };
const goal = { turns: 1, limit: 3, stopped: false, retry: false };
const repair = { head: "synthetic-2", checkedHead: "synthetic-2", checks: "failed" as const, rounds: 1, maxRounds: 2 };

it.each(["turns", "agentMessages", "duplicate", "conflict", "forbidden", "unknown"])("preserves server stop %s", reason => {
  const receipt = { version: allow.version, action: "stop", reason };
  for (const pr of [undefined, repair]) {
    expect(loopCheckpoint(receipt, spend, goal, pr)).toEqual({ action: "stop", reason, verification: "unverified" });
  }
});

it("does not dispatch after a fresh claim, transport replay or new attempt", () => {
  expect(loopCheckpoint(allow, spend, goal).reason).toBe("server_only");
  expect(loopCheckpoint(allow, spend, { ...goal, retry: true }).reason).toBe("retry");
  expect(loopCheckpoint(allow, spend, { ...goal, turns: 2 }).reason).toBe("unknown");
  expect(loopCheckpoint({ ...allow, usage: { turns: 3, agentMessages: 1 } }, spend, { ...goal, turns: 2 }))
    .toEqual({ action: "stop", reason: "server_only", verification: "unverified" });
  expect(loopCheckpoint(allow, spend, { ...goal, stopped: true }).reason).toBe("stopped");
  expect(loopCheckpoint(allow, { ...spend, decision: "deny", reason: "company" }, goal).reason).toBe("company_cap");
});

it("bounds synthetic PR repairs across head changes without treating checks as independent verification", () => {
  expect(loopCheckpoint(allow, spend, goal, repair).reason).toBe("server_only");
  expect(loopCheckpoint(allow, spend, goal, { ...repair, head: "new" }).reason).toBe("checks_required");
  for (const checks of ["passed", "pending"] as const) {
    expect(loopCheckpoint(allow, spend, goal, { ...repair, checks })).toMatchObject({ action: "stop", verification: "unverified", reason: "checks_required" });
  }
  for (const rounds of [2, 3, -1, 0.5, NaN]) {
    expect(loopCheckpoint(allow, spend, goal, { ...repair, rounds }).reason).toBe("repair_limit");
  }
});

it.each([null, {}, { ...allow, version: "v2" }, { ...allow, secret: "private" }, { ...allow, usage: null },
  ...[-1, 0.5, "0", Infinity, undefined, Number.MAX_SAFE_INTEGER + 1].map(agentMessages => ({ ...allow, usage: { turns: 2, agentMessages } })),
  { version: allow.version, action: "stop", reason: "private" }])("fails closed without returning input", receipt => {
  expect(loopCheckpoint(receipt, spend, goal, repair)).toEqual({ action: "stop", reason: "unknown", verification: "unverified" });
});
