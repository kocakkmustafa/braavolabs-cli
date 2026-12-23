// Run accounting (EK2-08): bind one isolated run to its task, its models and
// the settled cost of each call. Pure and read-only: no network, no spend, no
// file access. The record mirrors the platform's usage-report.v1 shape
// (MAL-01 #741): a cost is a settled micro-USD integer string or null, and null
// means unknown. An unknown or still-open call is never counted as zero, so a
// total is only a number when every call of the run is settled with a known cost.
const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const CALL_ID = /^[a-zA-Z0-9_:.-]{1,200}$/;
const NAME = /^[a-zA-Z0-9._:/@+-]{1,200}$/;
const MICROS = /^(0|[1-9]\d{0,18})$/;
const MAX_CALLS = 10_000;

export interface ModelAccount {
  provider: string;
  model: string;
  calls: number;
  openCalls: number;
  unknownCostCalls: number;
  knownMicroUsd: string;
  // Exact total, or null when any call of this model is open or has an unknown cost.
  costMicroUsd: string | null;
}

export interface RunAccount {
  runId: string;
  taskId: string;
  models: ModelAccount[];
  calls: number;
  openCalls: number;
  unknownCostCalls: number;
  knownMicroUsd: string;
  complete: boolean;
  costMicroUsd: string | null;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => {
  const own = Object.keys(v);
  return own.length === keys.length && keys.every(k => own.includes(k));
};
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

// Returns null for anything that is not a well-formed, strictly shaped record
// for exactly this run. A caller must then treat the run's cost as unverified.
export function accountRun(raw: unknown, runId: string): RunAccount | null {
  if (!ID.test(runId) || !object(raw) || !exact(raw, ["version", "runId", "taskId", "calls"])) return null;
  if (raw.version !== "run-account.v1" || raw.runId !== runId) return null;
  const taskId = raw.taskId;
  const calls = raw.calls;
  if (typeof taskId !== "string" || !ID.test(taskId)) return null;
  if (!Array.isArray(calls) || calls.length > MAX_CALLS) return null;
  const seen = new Set<string>();
  const by = new Map<string, { provider: string; model: string; calls: number; open: number; unknown: number; known: bigint }>();
  for (const call of calls) {
    if (!object(call)) return null;
    const { callId, provider, model, state, costMicros } = call;
    if (typeof callId !== "string" || !CALL_ID.test(callId) || seen.has(callId)) return null;
    if (typeof provider !== "string" || !NAME.test(provider) || typeof model !== "string" || !NAME.test(model)) return null;
    if (state === "open") {
      // A call without a settled report carries no cost and no tokens.
      if (!exact(call, ["callId", "provider", "model", "state", "costMicros"]) || costMicros !== null) return null;
    } else if (state === "settled") {
      if (!exact(call, ["callId", "provider", "model", "state", "inputTokens", "outputTokens", "costMicros"]) ||
          // Both counts, or neither: a call that ended without a readable usage.
          !((count(call.inputTokens) && count(call.outputTokens)) || (call.inputTokens === null && call.outputTokens === null)) ||
          (costMicros !== null && (typeof costMicros !== "string" || !MICROS.test(costMicros)))) return null;
    } else return null;
    seen.add(callId);
    const key = provider + "\n" + model;
    const row = by.get(key) ?? { provider, model, calls: 0, open: 0, unknown: 0, known: 0n };
    row.calls++;
    if (state === "open") row.open++;
    else if (costMicros === null) row.unknown++;
    else row.known += BigInt(costMicros as string);
    by.set(key, row);
  }
  const models: ModelAccount[] = [...by.values()]
    .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
    .map(r => ({
      provider: r.provider, model: r.model, calls: r.calls, openCalls: r.open, unknownCostCalls: r.unknown,
      knownMicroUsd: r.known.toString(),
      costMicroUsd: r.open === 0 && r.unknown === 0 && r.calls > 0 ? r.known.toString() : null,
    }));
  const total = [...by.values()].reduce((s, r) => s + r.known, 0n);
  const open = models.reduce((s, m) => s + m.openCalls, 0);
  const unknown = models.reduce((s, m) => s + m.unknownCostCalls, 0);
  const complete = models.length > 0 && open === 0 && unknown === 0;
  return {
    runId, taskId, models, calls: calls.length, openCalls: open, unknownCostCalls: unknown,
    knownMicroUsd: total.toString(), complete, costMicroUsd: complete ? total.toString() : null,
  };
}

export interface RunAccountComparison {
  left: RunAccount | null;
  right: RunAccount | null;
  // "platform" = the caller found both records equal to the platform's stored reports
  // (code-accounts.ts); otherwise they are only the caller's declaration.
  source: "caller-supplied" | "platform";
  // null = not verifiable (a side has no valid record).
  sameTask: boolean | null;
  sameModels: boolean | null;
  // right minus left in micro-USD, only when both totals are exact.
  costDeltaMicroUsd: string | null;
}

export function compareAccounts(left: RunAccount | null, right: RunAccount | null, proven = false): RunAccountComparison {
  if (!left || !right) return { left, right, source: "caller-supplied", sameTask: null, sameModels: null, costDeltaMicroUsd: null };
  const names = (r: RunAccount) => r.models.map(m => m.provider + "\t" + m.model).join("\n");
  return {
    left, right, source: proven ? "platform" : "caller-supplied",
    sameTask: left.taskId === right.taskId,
    sameModels: names(left) === names(right),
    costDeltaMicroUsd: left.taskId === right.taskId && left.costMicroUsd !== null && right.costMicroUsd !== null
      ? (BigInt(right.costMicroUsd) - BigInt(left.costMicroUsd)).toString() : null,
  };
}
