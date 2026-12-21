import { describe, expect, it } from "vitest";
import { readDecisionReceipt } from "../decision-receipt";

// Synthetic device-pairing audit-receipt-v1.json from platform #627.
// Only decision and expiry are needed from the corresponding proof payloads.
const vectors = {
  approved: {
    protocol: "braavo.decision-audit",
    version: 1,
    receiptRef: "c33d2025bbeca226b7f3068083a80811",
    actorRef: "b3ea6eb80bf0aea36aa9e2ae06a8f4c0",
    deviceRef: "be096b57fc631ea82118d5462f0613ea",
    sessionRef: "7a5bb3267f5e06a7ef154c8796286b5a",
    phoneSessionRef: "90b58135c47649aecccf9b2ac93c8b35",
    decidedAtMs: 1800000001000,
    decision: "APPROVED",
    scope: {
      tenantRef: "ca065a8303b4bb785b10acfb91306483",
      runRef: "a0c0ed64aa0036b8b144f834ad037be3",
      approvalRef: "daa467994bd4c1f418327bc2a7286057",
      actionRef: "b580f56f1336dd73d61a4d83c2efeaf8",
    },
  },
  rejected: {
    protocol: "braavo.decision-audit",
    version: 1,
    receiptRef: "4059e2d623691dfd0471a1e28b7d742f",
    actorRef: "b3ea6eb80bf0aea36aa9e2ae06a8f4c0",
    deviceRef: "10681e7fb506da748e569c82292a959d",
    sessionRef: "7a5bb3267f5e06a7ef154c8796286b5a",
    phoneSessionRef: "b97b211c6fadd64c066f44a1d7e191a5",
    decidedAtMs: 1800000002000,
    decision: "REJECTED",
    scope: {
      tenantRef: "ca065a8303b4bb785b10acfb91306483",
      runRef: "a0c0ed64aa0036b8b144f834ad037be3",
      approvalRef: "1b4fc9756fd915056f13b580fd912058",
      actionRef: "91178e7ace337a4f0770fac821d327ee",
    },
  },
} as const;

for (const key of ["approved", "rejected"] as const) {
  const row = vectors[key];
  const expected = {
    ...row,
    expiresAtMs: 1800000120000,
    decision: key === "approved" ? ("APPROVED" as const) : ("REJECTED" as const),
  };
  describe(key, () => {
    it("reads a matching committed projection without sharing mutable scope", () => {
      const result = readDecisionReceipt(row, expected);
      expect(result).toEqual(row);
      expect(result?.scope).not.toBe(row.scope);
    });
    it("rejects absent, foreign, extra and missing fields", () => {
      for (const value of [
        null,
        [],
        vectors,
        vectors[key === "approved" ? "rejected" : "approved"],
        { ...row, signature: "private" },
        { ...row, version: 2 },
        { ...row, protocol: "other" },
        { ...row, scope: { ...row.scope, actionHash: "private" } },
      ]) {
        expect(readDecisionReceipt(value, expected)).toBeNull();
      }
      for (const field of Object.keys(row)) {
        expect(
          readDecisionReceipt(Object.fromEntries(Object.entries(row).filter(([k]) => k !== field)), expected),
        ).toBeNull();
      }
    });
    it("binds every reference and the signed decision", () => {
      for (const field of Object.keys(row).filter((k) => k.endsWith("Ref"))) {
        expect(readDecisionReceipt({ ...row, [field]: "a".repeat(32) }, expected)).toBeNull();
      }
      for (const field of Object.keys(row.scope)) {
        expect(readDecisionReceipt({ ...row, scope: { ...row.scope, [field]: "a".repeat(32) } }, expected)).toBeNull();
      }
      expect(
        readDecisionReceipt({ ...row, decision: key === "approved" ? "REJECTED" : "APPROVED" }, expected),
      ).toBeNull();
    });
    it("rejects invalid references and time even when the bindings agree", () => {
      for (const patch of [
        { phoneSessionRef: row.sessionRef },
        { actorRef: "A".repeat(32) },
        { receiptRef: "private" },
      ]) {
        expect(readDecisionReceipt({ ...row, ...patch }, { ...expected, ...patch })).toBeNull();
      }
      for (const decidedAtMs of [0, -1, 1.2, "1", NaN, Infinity, expected.expiresAtMs, expected.expiresAtMs + 1]) {
        expect(readDecisionReceipt({ ...row, decidedAtMs }, expected)).toBeNull();
      }
    });
  });
}
