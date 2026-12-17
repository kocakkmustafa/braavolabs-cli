import { goalCheckpoint } from "./spend-decision";

interface Repair {
  head: string;
  checkedHead: string;
  checks: "passed" | "failed" | "pending";
  rounds: number;
  maxRounds: number;
}

const reasons = new Set(["turns", "agentMessages", "duplicate", "conflict", "forbidden", "unknown"]);
function fields(value: unknown, names: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Offline turn fixtures only. Counters are run-wide across resumes, not PR
// round numbers. A matching count cannot establish event identity or authority.
function loopFailure(receipt: unknown, previousTurns: number): string | null {
  if (fields(receipt, ["version", "action", "reason"]) && receipt.version === "loop-budget.v1" &&
      receipt.action === "stop" && typeof receipt.reason === "string" && reasons.has(receipt.reason)) return receipt.reason;
  if (!fields(receipt, ["version", "action", "usage"]) || receipt.version !== "loop-budget.v1" ||
      receipt.action !== "allow" || !fields(receipt.usage, ["turns", "agentMessages"])) return "unknown";
  const { turns, agentMessages } = receipt.usage;
  return count(turns) && turns === previousTurns + 1 && count(agentMessages) ? null : "unknown";
}

export function loopCheckpoint(receipt: unknown, spend: unknown, state: Parameters<typeof goalCheckpoint>[1], pr?: Repair) {
  const result = goalCheckpoint(spend, state);
  if (result.reason !== "server_only") return result;
  if (pr !== undefined) {
    if (!pr || !count(pr.rounds) || !count(pr.maxRounds) || pr.rounds >= pr.maxRounds) {
      return { ...result, reason: "repair_limit" };
    }
    if (typeof pr.head !== "string" || !pr.head.trim() || pr.head !== pr.checkedHead || pr.checks !== "failed") {
      return { ...result, reason: "checks_required" };
    }
  }
  return { ...result, reason: loopFailure(receipt, state.turns) ?? result.reason };
}
