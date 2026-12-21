import type { ApprovalDecision } from "./approvalDecision";

const refs = ["receiptRef", "actorRef", "deviceRef", "sessionRef", "phoneSessionRef"] as const;
const scopeRefs = ["tenantRef", "runRef", "approvalRef", "actionRef"] as const;
type Binding = Record<(typeof refs)[number], string> & {
  scope: Record<(typeof scopeRefs)[number], string>;
  decision: ApprovalDecision;
};
type Receipt = Binding & { protocol: "braavo.decision-audit"; version: 1; decidedAtMs: number };

function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((k) => Object.hasOwn(value, k))
  );
}

function matches(value: unknown, expected: string): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value) && value === expected;
}

// Offline #627 consumer only. Bindings must come from a separate trusted
// read, never from the submitted message. This projection grants no authority
// and cannot prove signature validity, session liveness or audit persistence.
export function readDecisionReceipt(value: unknown, expected: Binding & { expiresAtMs: number }): Receipt | null {
  if (!exact(value, [...refs, "scope", "protocol", "version", "decision", "decidedAtMs"])) return null;
  const { protocol, version, scope, decision, decidedAtMs } = value;
  if (
    protocol !== "braavo.decision-audit" ||
    version !== 1 ||
    (decision !== "APPROVED" && decision !== "REJECTED") ||
    decision !== expected.decision ||
    typeof decidedAtMs !== "number" ||
    !Number.isSafeInteger(decidedAtMs) ||
    decidedAtMs <= 0 ||
    !Number.isSafeInteger(expected.expiresAtMs) ||
    decidedAtMs >= expected.expiresAtMs ||
    value.sessionRef === value.phoneSessionRef ||
    !refs.every((k) => matches(value[k], expected[k])) ||
    !exact(scope, scopeRefs) ||
    !scopeRefs.every((k) => matches(scope[k], expected.scope[k]))
  )
    return null;

  const { receiptRef, actorRef, deviceRef, sessionRef, phoneSessionRef } = expected;
  const { tenantRef, runRef, approvalRef, actionRef } = expected.scope;
  return {
    protocol,
    version,
    decision,
    decidedAtMs,
    receiptRef,
    actorRef,
    deviceRef,
    sessionRef,
    phoneSessionRef,
    scope: { tenantRef, runRef, approvalRef, actionRef },
  };
}
