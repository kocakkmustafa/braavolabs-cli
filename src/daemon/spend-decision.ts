import type { LocalReport } from "./run-evidence";

// Internal fixture consumer only. No route or runner binding. A displayed
// reservation is neither a receipt of payment nor permission to dispatch.
type Decision =
  | { kind: "reserved" | "company_cap"; maxMicroUsd: string }
  | { kind: "unbounded" | "unknown" };

export function spendDecision(input: unknown): Decision {
  const unknown = { kind: "unknown" } as const;
  if (!input || typeof input !== "object" || Array.isArray(input)) return unknown;
  const keys = Object.keys(input);
  if (keys.length !== 4 || !["version", "decision", "reason", "maxMicroUsd"].every(k => keys.includes(k))) return unknown;
  const { version, decision, reason, maxMicroUsd } = input as Record<string, unknown>;
  if (version !== "spend-cap.v1") return unknown;
  if (decision === "unknown" && reason === "unbounded" && maxMicroUsd === null) return { kind: "unbounded" };
  // Local display bound only. Never coerce exact micro-USD to a JS number.
  if (typeof maxMicroUsd !== "string" || !/^(0|[1-9][0-9]{0,63})$/.test(maxMicroUsd)) return unknown;
  if (decision === "deny" && reason === "company") return { kind: "company_cap", maxMicroUsd };
  if (decision === "allow" && reason === "reserved") return { kind: "reserved", maxMicroUsd };
  return unknown;
}

interface GoalState {
  turns: number;
  limit: number;
  stopped: boolean;
  retry: boolean;
  report?: Pick<LocalReport, "run" | "verification">;
}

export function goalCheckpoint(input: unknown, state: GoalState) {
  const stop = (reason: string) => ({ action: "stop", reason, verification: "unverified" } as const);
  if (state.stopped !== false) return stop("stopped");
  if (!Number.isSafeInteger(state.turns) || !Number.isSafeInteger(state.limit) ||
      state.turns < 0 || state.turns >= state.limit) return stop("turn_limit");
  if (state.retry !== false) return stop("retry");
  const decision = spendDecision(input);
  if (decision.kind !== "reserved") return stop(decision.kind);
  if (!state.report) return stop("server_only");
  return stop(state.report.run === "completed" ? "verification_required" : "incomplete");
}
