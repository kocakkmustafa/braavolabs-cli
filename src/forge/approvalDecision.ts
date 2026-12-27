import { stillOpen } from "./approval-open";
import { t } from "./locale";
export type ApprovalDecision = "APPROVED" | "REJECTED";

/** The decision can commit even when the subsequent handoff does not finish. */
export interface ApprovalDecisionOutcome {
  success: true;
  decision: ApprovalDecision;
  claimFailed?: boolean;
  error?: string;
  /** The server's code for `error`, when it sends one (refusal.ts). */
  errorReason?: unknown;
}

export function parseApprovalDecision(value: unknown, expected: ApprovalDecision): ApprovalDecisionOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(t("Invalid approval decision response."));
  }
  const result = value as Record<string, unknown>;
  if (result.success !== true || result.decision !== expected ||
      (result.claimFailed !== undefined && typeof result.claimFailed !== "boolean") ||
      (result.claimFailed === true && expected !== "APPROVED")) {
    throw new Error(t("Invalid approval decision response."));
  }
  return {
    success: true,
    decision: expected,
    ...(result.claimFailed === undefined ? {} : { claimFailed: result.claimFailed as boolean }),
    ...(typeof result.error === "string" && result.error.trim() ? { error: result.error.trim() } : {}),
    ...(result.errorReason === undefined ? {} : { errorReason: result.errorReason }),
  };
}

/** The platform uses 409 for several different races. A conflict never
 * establishes the winning decision, even when a response also says success. */
export function approvalConflict(body: unknown) {
  const data = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (data.code === "APPROVAL_TAKEN_BACK") return { reason: "taken_back", message: t("The program took this request back. Nobody decided it.") };
  const open = stillOpen(data.code);
  if (open) return open;
  // RUN_NOT_READY: the same for every sentence, also for a run that changed while the decision was written.
  switch (data.code === "RUN_NOT_READY" ? "Run is not waiting for this approval" : data.error ?? data.message) {
    case "Approval expired":
      return { reason: "expired", message: t("Approval expired.") };
    case "Approval already decided":
    case "Approval was just decided by another admin":
      return { reason: "already_decided", message: t("Approval already decided.") };
    case "Approval was closed by the system (the run was stopped or the approval expired)":
      return { reason: "closed", message: t("The system closed this approval.") };
    // OTO-02: the ask stays open; only a no is taken.
    case "Outside asks are switched off; this one can only be refused":
    case "The outside program is no longer connected; this can only be refused":
    case "Work of this company is stopped; this can only be refused":
      return { reason: "only_deny", message: t("This can only be denied now. The program is no longer connected, requests from outside are switched off, or work is stopped.") };
    // Rolled back: the approval is still open, its run does not wait, for example because it is paused.
    case "Run is not waiting for this approval":
    case "The run is not waiting for this yet; try again":
    case "Run cannot be resumed from its current state":
    case "Wait for tool checkpoints and resume explicitly":
      return { reason: "run_not_waiting", message: t("The run is not waiting for an answer right now, for example because it is paused. Nothing was decided; the request still waits.") };
    default:
      return { reason: "conflict", message: t("Approval conflict. The outcome is unknown.") };
  }
}
