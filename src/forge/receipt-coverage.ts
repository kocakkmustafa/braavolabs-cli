// MAL-03 + GOZ-04: `braavo runs --receipts <runId>`: run-receipt-coverage.v1,
// run-receipt-match.v1 and run-receipt-causes.v1 (platform receipt-coverage.md,
// receipt-match.md), with the words of the desktop app (src/receiptCoverage.ts).
// Strict: an absent or malformed block is "unavailable", never "covered" or
// "matched". Every amount is the server's own; nothing is added up here.
import { t } from "./locale";

type Row = Record<string, unknown>;

const row = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);
const count = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const money = (x: unknown): x is string => typeof x === "string" && /^(0|[1-9]\d{0,39})$/.test(x);
const maybeMoney = (x: unknown): x is string | null => x === null || money(x);
const label = (x: unknown, size = 160): x is string =>
  typeof x === "string" && !!x && x.length <= size && x.trim() === x &&
  !/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(x);
const runKey = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(x);
const ZERO = BigInt(0);

function usd(x: string) {
  const padded = x.padStart(7, "0");
  return "USD " + padded.slice(0, -6) + "." + padded.slice(-6);
}

export type RunCoverage = {
  heldCalls: number; pending: number; unpricedCalls: number;
  unpricedTokens: { inputTokens: number; outputTokens: number } | null;
  toolCharges: number; outsideMicroUsd: string | null; covered: boolean;
};

export function parseRunCoverage(x: unknown): RunCoverage | null {
  if (!row(x) || x.version !== "run-receipt-coverage.v1" || !count(x.heldCalls) || !count(x.pending) ||
      x.pending > x.heldCalls || !count(x.unpricedCalls) || !count(x.toolCharges) ||
      !maybeMoney(x.outsideMicroUsd) || typeof x.covered !== "boolean") return null;
  let unpricedTokens: RunCoverage["unpricedTokens"] = null;
  if (x.unpricedTokens !== null) {
    const u = x.unpricedTokens;
    if (!row(u) || !count(u.inputTokens) || !count(u.outputTokens)) return null;
    unpricedTokens = { inputTokens: u.inputTokens, outputTokens: u.outputTokens };
  }
  // Outside cost is unknown while any hold is open (contract).
  if (x.pending > 0 && x.outsideMicroUsd !== null) return null;
  // A covered run has nothing outside the receipts: anything else is not a covered run.
  if (x.covered && (x.pending !== 0 || x.unpricedCalls !== 0 || x.toolCharges !== 0 || x.outsideMicroUsd !== "0")) return null;
  return { heldCalls: x.heldCalls, pending: x.pending, unpricedCalls: x.unpricedCalls, unpricedTokens,
    toolCharges: x.toolCharges, outsideMicroUsd: x.outsideMicroUsd, covered: x.covered };
}

type Amounts = { settledMicroUsd: string; recordedMicroUsd: string; outsideMicroUsd: string; shortMicroUsd: string };
export type MatchAgent = Amounts & { agentId: string; matched: boolean };
export type RunMatch =
  | { status: "pending" | "conflict" }
  | { status: "matched" | "differs"; settledMicroUsd: string; unassignedMicroUsd: string; stepsOverRunMicroUsd: string; agents: MatchAgent[] };

export function parseRunMatch(x: unknown): RunMatch | null {
  if (!row(x) || x.version !== "run-receipt-match.v1" || !money(x.settledMicroUsd) ||
      !maybeMoney(x.runRecordedMicroUsd) || !maybeMoney(x.unassignedMicroUsd) ||
      !maybeMoney(x.stepsOverRunMicroUsd) || !Array.isArray(x.agents) || x.agents.length > 1000) return null;
  const status = x.status;
  // Pending and conflict carry no comparison; the amounts are not read at all.
  if (status === "pending" || status === "conflict") return { status };
  if (status !== "matched" && status !== "differs") return null;
  if (x.runRecordedMicroUsd === null || x.unassignedMicroUsd === null || x.stepsOverRunMicroUsd === null) return null;
  const seen = new Set<string>();
  const agents: MatchAgent[] = [];
  let settled = ZERO;
  for (const a of x.agents as unknown[]) {
    if (!row(a) || !label(a.agentId) || seen.has(a.agentId) || !money(a.settledMicroUsd) || !money(a.recordedMicroUsd) ||
        !money(a.outsideMicroUsd) || !money(a.shortMicroUsd) || typeof a.matched !== "boolean") return null;
    if (BigInt(a.recordedMicroUsd) - BigInt(a.settledMicroUsd) !== BigInt(a.outsideMicroUsd) - BigInt(a.shortMicroUsd) ||
        a.matched !== (a.outsideMicroUsd === "0" && a.shortMicroUsd === "0")) return null;
    seen.add(a.agentId);
    settled += BigInt(a.settledMicroUsd);
    agents.push({ agentId: a.agentId, settledMicroUsd: a.settledMicroUsd, recordedMicroUsd: a.recordedMicroUsd,
      outsideMicroUsd: a.outsideMicroUsd, shortMicroUsd: a.shortMicroUsd, matched: a.matched });
  }
  const clean = x.unassignedMicroUsd === "0" && x.stepsOverRunMicroUsd === "0" && agents.every(a => a.matched);
  // `matched` only for a clean run; a clean run is never `differs`.
  if ((status === "matched") !== clean || settled !== BigInt(x.settledMicroUsd)) return null;
  if (clean && x.runRecordedMicroUsd !== x.settledMicroUsd) return null;
  return { status, settledMicroUsd: x.settledMicroUsd, unassignedMicroUsd: x.unassignedMicroUsd,
    stepsOverRunMicroUsd: x.stepsOverRunMicroUsd, agents };
}

export type RunCauses = {
  status: "none" | "expected" | "unexplained" | "unknown";
  toolMicroUsd: string | null; unpricedMicroUsd: string | null; unexplainedMicroUsd: string | null;
  modelStatus: "matched" | "differs" | "unknown";
  models: (Amounts & { agentId: string; model: string })[];
  others: { agentId: string; otherMicroUsd: string }[];
  manager: { ownMicroUsd: string; runLevelMicroUsd: string } | null;
};

export function parseRunCauses(x: unknown): RunCauses | null {
  if (!row(x) || x.version !== "run-receipt-causes.v1" || !maybeMoney(x.toolMicroUsd) || !maybeMoney(x.unpricedMicroUsd) ||
      !maybeMoney(x.unexplainedMicroUsd) || !Array.isArray(x.agents) || x.agents.length > 1000) return null;
  const { status, modelStatus } = x;
  if (status !== "none" && status !== "expected" && status !== "unexplained" && status !== "unknown") return null;
  if (modelStatus !== "matched" && modelStatus !== "differs" && modelStatus !== "unknown") return null;
  if ((status === "unknown") !== (x.unexplainedMicroUsd === null)) return null;
  if ((status === "unexplained") !== (x.unexplainedMicroUsd !== null && x.unexplainedMicroUsd !== "0")) return null;
  if (status !== "unknown" && (x.toolMicroUsd === null || x.unpricedMicroUsd === null)) return null;
  if (status === "none" && (x.toolMicroUsd !== "0" || x.unpricedMicroUsd !== "0")) return null;
  const models: RunCauses["models"] = [];
  const others: RunCauses["others"] = [];
  const seen = new Set<string>();
  for (const a of x.agents as unknown[]) {
    if (!row(a) || !label(a.agentId) || seen.has(a.agentId) || !Array.isArray(a.models) || !maybeMoney(a.otherMicroUsd)) return null;
    seen.add(a.agentId);
    const names = new Set<string>();
    for (const m of a.models as unknown[]) {
      if (!row(m) || !label(m.model, 256) || names.has(m.model) || !money(m.settledMicroUsd) || !maybeMoney(m.recordedMicroUsd) ||
          !maybeMoney(m.outsideMicroUsd) || !maybeMoney(m.shortMicroUsd)) return null;
      names.add(m.model);
      if (m.recordedMicroUsd === null || m.outsideMicroUsd === null || m.shortMicroUsd === null) {
        if (modelStatus === "matched") return null;
        continue;
      }
      if (BigInt(m.recordedMicroUsd) - BigInt(m.settledMicroUsd) !== BigInt(m.outsideMicroUsd) - BigInt(m.shortMicroUsd)) return null;
      if (modelStatus === "matched" && (m.outsideMicroUsd !== "0" || m.shortMicroUsd !== "0")) return null;
      models.push({ agentId: a.agentId, model: m.model, settledMicroUsd: m.settledMicroUsd, recordedMicroUsd: m.recordedMicroUsd,
        outsideMicroUsd: m.outsideMicroUsd, shortMicroUsd: m.shortMicroUsd });
    }
    if (a.otherMicroUsd !== null) others.push({ agentId: a.agentId, otherMicroUsd: a.otherMicroUsd });
  }
  let manager: RunCauses["manager"] = null;
  if (x.manager !== null) {
    const m = x.manager;
    if (!row(m) || !label(m.agentId) || !maybeMoney(m.ownMicroUsd) || !money(m.runLevelMicroUsd)) return null;
    if (m.ownMicroUsd !== null) manager = { ownMicroUsd: m.ownMicroUsd, runLevelMicroUsd: m.runLevelMicroUsd };
  }
  return { status, toolMicroUsd: x.toolMicroUsd, unpricedMicroUsd: x.unpricedMicroUsd, unexplainedMicroUsd: x.unexplainedMicroUsd,
    modelStatus, models, others, manager };
}

export function coverageLines(c: RunCoverage | null): string[] {
  if (!c) return [t("Coverage unavailable")];
  if (c.covered) return [t("Covered · nothing outside the receipts on this run")];
  const lines = [t("Not covered")];
  if (c.pending) lines.push("  " + t("Open holds (no amount yet): {0}", String(c.pending)));
  if (c.unpricedCalls) {
    lines.push("  " + t("Calls without a known price: {0}", String(c.unpricedCalls)));
    lines.push("  " + (c.unpricedTokens
      ? t("Their tokens: {0} in / {1} out", String(c.unpricedTokens.inputTokens), String(c.unpricedTokens.outputTokens))
      : t("Their tokens: unknown")));
  }
  if (c.toolCharges) lines.push("  " + t("Paid-tool charges: {0}", String(c.toolCharges)));
  if (c.outsideMicroUsd === null) lines.push("  " + t("Cost outside receipts: not known yet"));
  else if (c.outsideMicroUsd !== "0") lines.push("  " + t("Cost outside receipts: {0}", usd(c.outsideMicroUsd)));
  return lines;
}

function amountLines(name: string, a: Amounts): string[] {
  const lines = ["• " + t("{0} · settled {1} · recorded {2}", name, usd(a.settledMicroUsd), usd(a.recordedMicroUsd))];
  if (a.outsideMicroUsd !== "0") lines.push("    " + t("recorded beyond receipts: {0}", usd(a.outsideMicroUsd)));
  if (a.shortMicroUsd !== "0") lines.push("    " + t("receipts beyond recorded: {0}", usd(a.shortMicroUsd)));
  return lines;
}

export function matchLines(m: RunMatch | null): string[] {
  if (!m) return [t("Match unavailable")];
  if (!("agents" in m)) return [m.status === "pending" ? t("Match pending · nothing is compared until the run finishes") : t("Conflict · a receipt cannot be tied to a step or agent; no amount shown")];
  const lines = [m.status === "matched" ? t("Matched · receipts equal the recorded cost, agent by agent") : t("Differs from the recorded cost")];
  for (const a of m.agents) lines.push(...amountLines(a.agentId, a));
  if (m.unassignedMicroUsd !== "0") lines.push(t("Recorded on no agent: {0}", usd(m.unassignedMicroUsd)));
  if (m.stepsOverRunMicroUsd !== "0") lines.push(t("Steps record more than the run: {0}", usd(m.stepsOverRunMicroUsd)));
  return lines;
}

/** Why recorded cost is not the receipts, and the same comparison model by model. Null = the server sent something unreadable. */
export function causeLines(c: RunCauses | null): string[] {
  if (!c) return [t("The reason for the difference is not known"), t("Model by model: not known")];
  const lines: string[] = [];
  if (c.status === "unknown") lines.push(t("The reason for the difference is not known"));
  if (c.status === "expected") lines.push(t("Explained · the difference is paid tools or calls without a known price"));
  if (c.status === "unexplained" && c.unexplainedMicroUsd !== null) {
    lines.push(t("Not explained by any record: {0}", usd(c.unexplainedMicroUsd)));
  }
  if (c.toolMicroUsd !== null && c.toolMicroUsd !== "0") lines.push("  " + t("Paid tools, no receipt expected: {0}", usd(c.toolMicroUsd)));
  if (c.unpricedMicroUsd !== null && c.unpricedMicroUsd !== "0") {
    lines.push("  " + t("Calls without a known price, no receipt expected: {0}", usd(c.unpricedMicroUsd)));
  }
  lines.push(c.modelStatus === "matched" ? t("Model by model: matched")
    : c.modelStatus === "differs" ? t("Model by model: differs") : t("Model by model: not known"));
  if (c.modelStatus !== "matched") {
    for (const m of c.models) {
      if (m.outsideMicroUsd !== "0" || m.shortMicroUsd !== "0") lines.push(...amountLines(m.agentId + " / " + m.model, m));
    }
    for (const o of c.others) {
      if (o.otherMicroUsd !== "0") lines.push("• " + t("{0} · recorded without a model: {1}", o.agentId, usd(o.otherMicroUsd)));
    }
  }
  if (c.manager && c.manager.ownMicroUsd !== c.manager.runLevelMicroUsd) {
    lines.push(t("Manager · own calls {0} · run cost outside the workers {1}", usd(c.manager.ownMicroUsd), usd(c.manager.runLevelMicroUsd)));
  }
  return lines;
}

/** The blocks must agree with the snapshot around them, or they read as unavailable. */
function agreeing(usage: Row) {
  const settled = usage.settled;
  const settledCalls = settled === null ? 0 : row(settled) && count(settled.calls) ? settled.calls : null;
  const settledTotal = settled === null ? "0" : row(settled) && money(settled.totalMicroUsd) ? settled.totalMicroUsd : null;
  const open = count(usage.pending) ? usage.pending : null;
  const cancelled = count(usage.cancelled) ? usage.cancelled : null;
  let coverage = parseRunCoverage(usage.coverage);
  if (coverage && (open === null || cancelled === null || settledCalls === null ||
      coverage.pending !== open || coverage.heldCalls !== open + cancelled + settledCalls)) coverage = null;
  let match = parseRunMatch(usage.match);
  if (match && (settledTotal === null || open === null ||
      ("agents" in match && (match.settledMicroUsd !== settledTotal || open > 0)))) match = null;
  return { coverage, match };
}

/** Coverage, match and causes of this run's own receipts. Empty when the server sent no receipts for it. */
export function receiptLines(runId: string, detail: unknown): string[] {
  if (!runKey(runId) || !row(detail) || detail.id !== runId) return [];
  const usage = detail.receiptUsage;
  if (!row(usage) || usage.version !== "run-receipts.v1" || usage.runId !== runId || usage.status !== "partial") return [];
  const { coverage, match } = agreeing(usage);
  const lines = [...coverageLines(coverage), ...matchLines(match)];
  // An older server sends no causes; without a finished comparison there is nothing to explain.
  if (match && "agents" in match && usage.causes !== undefined && usage.causes !== null) {
    const causes = parseRunCauses(usage.causes);
    lines.push(...causeLines(causes && match.status === "differs" && causes.status === "none" ? null : causes));
  }
  return lines;
}

/** The listed runs of a work session (work-session-coverage.v1). Never a session total. Empty when the server sent none. */
export function sessionCoverageLines(detail: unknown): string[] {
  const usage = row(detail) ? detail.workSessionUsage : null;
  if (!row(usage) || usage.coverage === undefined) return [];
  const c = usage.coverage;
  if (!row(c) || c.version !== "work-session-coverage.v1" || !count(c.listedRuns) || !money(c.listedSettledMicroUsd) ||
      !count(c.pending) || !count(c.unpricedCalls) || !count(c.toolCharges) || !maybeMoney(c.outsideMicroUsd) ||
      typeof c.listedRunsCovered !== "boolean" || (c.listedRunsCovered && (c.listedRuns === 0 || c.pending !== 0 ||
      c.unpricedCalls !== 0 || c.toolCharges !== 0 || c.outsideMicroUsd !== "0"))) return [t("Coverage unavailable")];
  const lines = [
    t("Listed runs only: {0} · no session total", String(c.listedRuns)),
    t("Settled on listed runs: {0}", usd(c.listedSettledMicroUsd)),
    c.listedRunsCovered ? t("Listed runs covered") : t("Listed runs not covered"),
  ];
  if (c.listedRunsCovered) return lines;
  if (c.pending) lines.push("  " + t("Open holds (no amount yet): {0}", String(c.pending)));
  if (c.unpricedCalls) lines.push("  " + t("Calls without a known price: {0}", String(c.unpricedCalls)));
  if (c.toolCharges) lines.push("  " + t("Paid-tool charges: {0}", String(c.toolCharges)));
  if (c.outsideMicroUsd === null) lines.push("  " + t("Cost outside receipts: not known yet"));
  else if (c.outsideMicroUsd !== "0") lines.push("  " + t("Cost outside receipts: {0}", usd(c.outsideMicroUsd)));
  return lines;
}

/** The blocks as sent, for `--json`: null where this command would say "unavailable". */
export function receiptJson(runId: string, detail: unknown) {
  const usage = receiptLines(runId, detail).length ? (detail as { receiptUsage: Row }).receiptUsage : null;
  if (!usage) return { runId, receipts: false as const, coverage: null, match: null, causes: null };
  const { coverage, match } = agreeing(usage);
  return { runId, receipts: true as const, coverage: coverage && usage.coverage, match: match && usage.match,
    causes: match && parseRunCauses(usage.causes) ? usage.causes : null };
}
