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

export function usd(x: string) {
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
  | { status: "pending" | "conflict"; settledMicroUsd: string }
  | { status: "matched" | "differs"; settledMicroUsd: string; unassignedMicroUsd: string; stepsOverRunMicroUsd: string; agents: MatchAgent[] };

export function parseRunMatch(x: unknown): RunMatch | null {
  if (!row(x) || x.version !== "run-receipt-match.v1" || !money(x.settledMicroUsd) ||
      !maybeMoney(x.runRecordedMicroUsd) || !maybeMoney(x.unassignedMicroUsd) ||
      !maybeMoney(x.stepsOverRunMicroUsd) || !Array.isArray(x.agents) || x.agents.length > 1000 ||
      !x.agents.every((a: unknown) => row(a) && label(a.agentId) && money(a.settledMicroUsd) && maybeMoney(a.recordedMicroUsd) &&
        maybeMoney(a.outsideMicroUsd) && maybeMoney(a.shortMicroUsd) && typeof a.matched === "boolean")) return null;
  const status = x.status;
  // Pending and conflict compare nothing: a compared amount beside them is no such answer.
  if (status === "pending" || status === "conflict") {
    return [x.runRecordedMicroUsd, x.unassignedMicroUsd, x.stepsOverRunMicroUsd].every(v => v === null) &&
      (x.agents as Row[]).every(a => a.recordedMicroUsd === null && a.outsideMicroUsd === null && a.shortMicroUsd === null && a.matched === false)
      ? { status, settledMicroUsd: x.settledMicroUsd } : null;
  }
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
  // The parts are the run's own cost, or the shown gap is not the whole gap.
  if (agents.reduce((n, a) => n + BigInt(a.recordedMicroUsd), ZERO) + BigInt(x.unassignedMicroUsd) - BigInt(x.stepsOverRunMicroUsd)
      !== BigInt(x.runRecordedMicroUsd)) return null;
  return { status, settledMicroUsd: x.settledMicroUsd, unassignedMicroUsd: x.unassignedMicroUsd,
    stepsOverRunMicroUsd: x.stepsOverRunMicroUsd, agents };
}

export type RunCauses = {
  status: "none" | "expected" | "unexplained" | "unknown";
  toolMicroUsd: string | null; unpricedMicroUsd: string | null; unexplainedMicroUsd: string | null;
  modelStatus: "matched" | "differs" | "unknown";
  models: (Amounts & { agentId: string; model: string })[];
  others: { agentId: string; otherMicroUsd: string }[];
  /** Settled per agent over its models: only checked against the match block, never shown. */
  settled: Map<string, bigint>;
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
  // "none" names no amount and "expected" names at least one; anything else explains nothing.
  if ((status === "none" || status === "expected") &&
      (status === "none") !== (x.toolMicroUsd === "0" && x.unpricedMicroUsd === "0")) return null;
  // Cost on no record is cost on no model.
  if (status === "unexplained" && modelStatus === "matched") return null;
  const models: RunCauses["models"] = [];
  const others: RunCauses["others"] = [];
  const settled = new Map<string, bigint>();
  const seen = new Set<string>();
  for (const a of x.agents as unknown[]) {
    if (!row(a) || !label(a.agentId) || seen.has(a.agentId) || !Array.isArray(a.models) || !maybeMoney(a.otherMicroUsd)) return null;
    if (modelStatus === "matched" && a.otherMicroUsd === null) return null;
    seen.add(a.agentId);
    const names = new Set<string>();
    let paid = ZERO;
    for (const m of a.models as unknown[]) {
      if (!row(m) || !label(m.model, 256) || names.has(m.model) || !money(m.settledMicroUsd) || !maybeMoney(m.recordedMicroUsd) ||
          !maybeMoney(m.outsideMicroUsd) || !maybeMoney(m.shortMicroUsd)) return null;
      names.add(m.model);
      paid += BigInt(m.settledMicroUsd);
      if (m.recordedMicroUsd === null || m.outsideMicroUsd === null || m.shortMicroUsd === null) {
        if (modelStatus === "matched") return null;
        continue;
      }
      if (BigInt(m.recordedMicroUsd) - BigInt(m.settledMicroUsd) !== BigInt(m.outsideMicroUsd) - BigInt(m.shortMicroUsd)) return null;
      if (modelStatus === "matched" && (m.outsideMicroUsd !== "0" || m.shortMicroUsd !== "0")) return null;
      models.push({ agentId: a.agentId, model: m.model, settledMicroUsd: m.settledMicroUsd, recordedMicroUsd: m.recordedMicroUsd,
        outsideMicroUsd: m.outsideMicroUsd, shortMicroUsd: m.shortMicroUsd });
    }
    settled.set(a.agentId, paid);
    if (a.otherMicroUsd !== null) others.push({ agentId: a.agentId, otherMicroUsd: a.otherMicroUsd });
  }
  let manager: RunCauses["manager"] = null;
  if (x.manager !== null) {
    const m = x.manager;
    if (!row(m) || !label(m.agentId) || !maybeMoney(m.ownMicroUsd) || !money(m.runLevelMicroUsd)) return null;
    if (m.ownMicroUsd !== null) manager = { ownMicroUsd: m.ownMicroUsd, runLevelMicroUsd: m.runLevelMicroUsd };
  }
  return { status, toolMicroUsd: x.toolMicroUsd, unpricedMicroUsd: x.unpricedMicroUsd, unexplainedMicroUsd: x.unexplainedMicroUsd,
    modelStatus, models, others, manager, settled };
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

/**
 * Causes are read only beside a finished comparison, and only when they agree with it. Null = nothing usable.
 * `rounded`: calls without a known price; the estimate of each one can round by one micro.
 */
function agreeingCauses(match: RunMatch | null, sent: unknown, rounded: number): RunCauses | null {
  const causes = parseRunCauses(sent);
  if (!causes || !match || !("agents" in match)) return null;
  const paid = new Map(match.agents.map(a => [a.agentId, BigInt(a.settledMicroUsd)]));
  for (const id of new Set([...paid.keys(), ...causes.settled.keys()])) {
    if ((paid.get(id) ?? ZERO) !== (causes.settled.get(id) ?? ZERO)) return null;
  }
  // "Matched" leaves no recorded cost unnamed: the models and the cost without a model are the agent's recorded cost.
  if (causes.modelStatus === "matched") {
    for (const id of new Set([...paid.keys(), ...causes.settled.keys()])) {
      const recorded = match.agents.find(a => a.agentId === id)?.recordedMicroUsd ?? "0";
      const named = [...causes.models.filter(m => m.agentId === id).map(m => m.recordedMicroUsd),
        ...causes.others.filter(o => o.agentId === id).map(o => o.otherMicroUsd)].reduce((n, v) => n + BigInt(v), ZERO);
      const gap = named - BigInt(recorded);
      if (gap < ZERO || gap > BigInt(rounded)) return null;
    }
  }
  return causes;
}

/** Why recorded cost is not the receipts, and the same comparison model by model. Null = the server sent something unreadable. */
export function causeLines(c: RunCauses | null, differs: boolean): string[] {
  // Without a difference there is no reason to miss.
  const reason = differs ? [t("The reason for the difference is not known")] : [];
  if (!c) return [...reason, t("Model by model: not known")];
  const lines: string[] = [];
  if (c.status === "unknown") lines.push(...(differs ? reason : [t("Whether every cost is explained is not known")]));
  if (c.status === "none") lines.push(...reason);
  // Rounding can leave a priced call beside equal totals: then there is no difference to explain.
  if (c.status === "expected" && differs) lines.push(t("Explained · the difference is paid tools or calls without a known price"));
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

/** A covered run was compared, and any cost beyond receipts is a short step's own lost row write (never more than it is short). */
function deniesCoverage(match: RunMatch, causes: RunCauses | null): boolean {
  // A paid tool, a call without a price, or a model that cost more than its receipts, is outside them.
  if (causes && ((causes.toolMicroUsd ?? "0") !== "0" || (causes.unpricedMicroUsd ?? "0") !== "0" || causes.models.some(m => m.outsideMicroUsd !== "0"))) return true;
  if (match.status === "pending") return true;
  if (!("agents" in match)) return false;
  const sum = (key: "outsideMicroUsd" | "shortMicroUsd") => match.agents.reduce((n, a) => n + BigInt(a[key]), ZERO);
  return sum("outsideMicroUsd") + BigInt(match.unassignedMicroUsd) > sum("shortMicroUsd");
}

/** The blocks must agree with the snapshot around them, or they read as unavailable. */
function agreeing(usage: Row) {
  const settled = usage.settled;
  // Only this run's own matched receipts, at the revision they add up to.
  const own = row(settled) && settled.version === "job-agent-cost.v1" && settled.runId === usage.runId && settled.status === "matched";
  const settledCalls = settled === null ? 0 : own && count(settled.calls) ? settled.calls : null;
  const settledTotal = settled === null ? "0" : own && money(settled.totalMicroUsd) ? settled.totalMicroUsd : null;
  const open = count(usage.pending) ? usage.pending : null;
  const cancelled = count(usage.cancelled) ? usage.cancelled : null;
  const calls = open === null || cancelled === null || settledCalls === null || usage.revision !== open + 2 * (cancelled + settledCalls)
    ? null : open + cancelled + settledCalls;
  let coverage = parseRunCoverage(usage.coverage);
  if (coverage && (calls === null || coverage.pending !== open || coverage.heldCalls !== calls)) coverage = null;
  let match = parseRunMatch(usage.match);
  if (match && (settledTotal === null || calls === null || open === null ||
      match.settledMicroUsd !== settledTotal || ("agents" in match && open > 0))) match = null;
  if (coverage?.covered && match && deniesCoverage(match, parseRunCauses(usage.causes))) coverage = null;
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
    lines.push(...causeLines(agreeingCauses(match, usage.causes, coverage?.unpricedCalls ?? 0), match.status === "differs"));
  }
  return lines;
}

/**
 * The listed runs of a work session (work-session-coverage.v1). Never a session total. Empty when the server sent none.
 * `total`: the server's session total stands above these lines, so they do not say that there is none.
 */
export function sessionCoverageLines(detail: unknown, total = false): string[] {
  const usage = row(detail) ? detail.workSessionUsage : null;
  if (!row(usage) || usage.coverage === undefined) return [];
  const c = usage.coverage;
  if (!row(c) || c.version !== "work-session-coverage.v1" || !count(c.listedRuns) || !money(c.listedSettledMicroUsd) ||
      !count(c.heldCalls) || !count(c.pending) || !count(c.unpricedCalls) || !count(c.toolCharges) || !maybeMoney(c.outsideMicroUsd) ||
      typeof c.listedRunsCovered !== "boolean" || (c.listedRunsCovered && (usage.closed !== true || c.listedRuns === 0 || c.pending !== 0 ||
      c.unpricedCalls !== 0 || c.toolCharges !== 0 || c.outsideMicroUsd !== "0"))) return [t("Coverage unavailable")];
  // The block sums the very runs listed beside it.
  const jobs = Array.isArray(usage.jobs) ? usage.jobs.filter(row) : [];
  let held = 0, open = 0, settled = ZERO;
  for (const job of jobs) {
    const charge = row(job.settled) ? job.settled : null;
    if (!count(job.pending) || !count(job.cancelled) || (charge && (!count(charge.calls) || !money(charge.totalMicroUsd)))) return [t("Coverage unavailable")];
    held += job.pending + job.cancelled + (charge ? charge.calls as number : 0);
    open += job.pending;
    if (charge) settled += BigInt(charge.totalMicroUsd as string);
  }
  if (c.listedRuns !== jobs.length || c.heldCalls !== held || c.pending !== open || BigInt(c.listedSettledMicroUsd) !== settled ||
      (c.pending > 0 && c.outsideMicroUsd !== null)) return [t("Coverage unavailable")];
  const lines = [
    ...(total ? [] : [t("Listed runs only: {0} · no session total", String(c.listedRuns))]),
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

const pick = (x: unknown, keys: readonly string[]) =>
  Object.fromEntries(keys.filter(k => row(x) && Object.hasOwn(x, k)).map(k => [k, (x as Row)[k]]));
const AMOUNTS = ["settledMicroUsd", "recordedMicroUsd", "outsideMicroUsd", "shortMicroUsd"];

/** The coverage of the listed runs for `--json`: only checked, known fields. Null where the text says "unavailable". */
export function sessionCoverageJson(detail: unknown) {
  if (sessionCoverageLines(detail).length < 2) return null;
  return pick((detail as { workSessionUsage: Row }).workSessionUsage.coverage, ["version", "listedRuns", "listedSettledMicroUsd",
    "heldCalls", "pending", "unpricedCalls", "toolCharges", "outsideMicroUsd", "listedRunsCovered"]);
}

/** absent: the server sent none. unknown: it sent a snapshot without usable receipts. invalid: not an answer about this run. */
export function receiptState(runId: string, detail: unknown): "shown" | "absent" | "unknown" | "invalid" {
  if (!row(detail) || detail.id !== runId) return "invalid";
  if (detail.receiptUsage === undefined || detail.receiptUsage === null) return "absent";
  return receiptLines(runId, detail).length ? "shown" : "unknown";
}

/** The same blocks for `--json`: only checked, known fields. Null where the text says "unavailable" or shows nothing. */
export function receiptJson(runId: string, detail: unknown) {
  const usage = receiptLines(runId, detail).length ? (detail as { receiptUsage: Row }).receiptUsage : null;
  if (!usage) return { runId, receipts: false as const, status: receiptState(runId, detail), coverage: null, match: null, causes: null };
  const { coverage, match } = agreeing(usage);
  const sent = usage as { coverage: Row; match: Row & { agents: Row[] }; causes: Row & { agents: (Row & { models: Row[] })[] } };
  return {
    runId,
    receipts: true as const,
    status: "shown" as const,
    coverage: coverage && { ...pick(sent.coverage, ["version", "heldCalls", "pending", "unpricedCalls"]), unpricedTokens: coverage.unpricedTokens,
      ...pick(sent.coverage, ["toolCharges", "outsideMicroUsd", "covered"]) },
    match: match && { ...pick(sent.match, ["version", "status", "settledMicroUsd", "runRecordedMicroUsd", "unassignedMicroUsd", "stepsOverRunMicroUsd"]),
      agents: sent.match.agents.map(a => pick(a, ["agentId", ...AMOUNTS, "matched"])) },
    causes: agreeingCauses(match, usage.causes, coverage?.unpricedCalls ?? 0) && {
      ...pick(sent.causes, ["version", "status", "toolMicroUsd", "unpricedMicroUsd", "unexplainedMicroUsd", "modelStatus"]),
      agents: sent.causes.agents.map(a => ({ agentId: a.agentId, models: a.models.map(m => pick(m, ["model", ...AMOUNTS])), otherMicroUsd: a.otherMicroUsd })),
      manager: sent.causes.manager && pick(sent.causes.manager, ["agentId", "ownMicroUsd", "runLevelMicroUsd"]),
    },
  };
}
