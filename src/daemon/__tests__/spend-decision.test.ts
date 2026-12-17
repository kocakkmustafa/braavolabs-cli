import { expect, it } from "vitest";
import { goalCheckpoint, spendDecision } from "../spend-decision";

const reserved = { version: "spend-cap.v1", decision: "allow", reason: "reserved", maxMicroUsd: "10000" };
const denied = { ...reserved, decision: "deny", reason: "company" };
const unbounded = { ...reserved, decision: "unknown", reason: "unbounded", maxMicroUsd: null };
const state = { turns: 1, limit: 3, stopped: false, retry: false, report: undefined };

it("distinguishes the three backend fixtures without granting local execution", () => {
  expect(spendDecision(reserved)).toEqual({ kind: "reserved", maxMicroUsd: "10000" });
  expect(spendDecision(denied)).toEqual({ kind: "company_cap", maxMicroUsd: "10000" });
  expect(spendDecision(unbounded)).toEqual({ kind: "unbounded" });
  expect(goalCheckpoint(reserved, state)).toEqual({ action: "stop", reason: "server_only", verification: "unverified" });
  expect(goalCheckpoint(denied, state).reason).toBe("company_cap");
  expect(goalCheckpoint(unbounded, state).reason).toBe("unbounded");
});

it.each([null, [], {}, { ...reserved, version: "spend-cap.v2" }, { ...reserved, reason: "company" },
  { ...denied, decision: "allow" }, { ...unbounded, maxMicroUsd: "1" }, { ...reserved, secret: "private" },
  ...[null, false, -1, 42, "01", "1.0", "1e3", " 1", "-3", "123\n", "1".repeat(200)].map(maxMicroUsd => ({ ...reserved, maxMicroUsd })),
])("rejects malformed or unsupported decisions without echoing input", value => {
  expect(spendDecision(value)).toEqual({ kind: "unknown" });
  expect(goalCheckpoint(value, state)).toEqual({ action: "stop", reason: "unknown", verification: "unverified" });
});

it("preserves exact units above the JS integer range", () => {
  const maxMicroUsd = "9007199254740993";
  expect(spendDecision({ ...reserved, maxMicroUsd })).toEqual({ kind: "reserved", maxMicroUsd });
});

it("never reuses a reservation after Stop, retry, or exhausted turns", () => {
  expect(goalCheckpoint(reserved, { ...state, stopped: true, retry: true }).reason).toBe("stopped");
  expect(goalCheckpoint(reserved, { ...state, retry: true }).reason).toBe("retry");
  for (const turns of [3, 4, -1, NaN, 0.1, Infinity]) {
    expect(goalCheckpoint(reserved, { ...state, turns }).reason).toBe("turn_limit");
  }
  expect(goalCheckpoint(reserved, { ...state, limit: 0 }).reason).toBe("turn_limit");
});

it("local completion and successful checks cannot stand in for a verifier or override a denial", () => {
  const report = { run: "completed", verification: "unverified" } as const;
  expect(goalCheckpoint(reserved, { ...state, report }).reason).toBe("verification_required");
  expect(goalCheckpoint(denied, { ...state, report }).reason).toBe("company_cap");
  for (const run of ["partial", "failed"] as const) {
    expect(goalCheckpoint(reserved, { ...state, report: { ...report, run } }).reason).toBe("incomplete");
  }
});
