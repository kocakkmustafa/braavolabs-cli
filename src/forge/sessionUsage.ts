import { t } from "./locale";
import { sessionCoverageJson, usd } from "./receipt-coverage";

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
export const usageId = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

type Receipt = { runId: string; postedMicroUsd: string | null; pending: number; cancelled: number };
const unknown = { status: "unknown", totalMicroUsd: null, tokens: null, jobs: [] as Receipt[] } as const;

/** The server's own answer about the whole session (`work-session-totals.v1`). Only "matched" has an amount. */
export type SessionTotals =
  | { version: "work-session-totals.v1"; status: "matched"; final: boolean; totalMicroUsd: string; calls: number;
      tokens: { inputTokens: number; outputTokens: number } | null }
  | { version: "work-session-totals.v1"; status: "unknown"; reason: "open" | "not-covered" | "estimated" | "unreadable" }
  | { version: "work-session-totals.v1"; status: "mismatch" };

/**
 * EK1-04. Null for an old server and for anything that is not exactly the documented answer (platform
 * session-totals.md). An amount counts only when it is the sum of the postings listed beside it and the
 * coverage says that nothing is outside them: a total below what is known, or one run's cost, is no total.
 */
function sessionTotals(detail: Record<string, unknown>, usage: Record<string, unknown>, jobs: readonly Receipt[], calls: number): SessionTotals | null {
  const v = usage.totals;
  if (!record(v) || v.version !== "work-session-totals.v1") return null;
  const version = v.version;
  if (v.status === "unknown" || v.status === "mismatch") {
    if (v.final !== false || v.totalMicroUsd !== null || v.calls !== null || v.tokens !== null) return null;
    if (v.status === "mismatch") return usage.closed ? { version, status: v.status } : null;
    const { reason } = v;
    if (reason !== "open" && reason !== "not-covered" && reason !== "estimated" && reason !== "unreadable") return null;
    return (reason === "open") === !usage.closed ? { version, status: v.status, reason } : null;
  }
  if (v.status !== "matched" || !usage.closed || typeof v.final !== "boolean" || v.calls !== calls || jobs.some(j => j.pending) ||
      typeof v.totalMicroUsd !== "string" || !/^(0|[1-9]\d{0,38})$/.test(v.totalMicroUsd) ||
      jobs.reduce((sum, j) => sum + BigInt(j.postedMicroUsd ?? 0), BigInt(0)) !== BigInt(v.totalMicroUsd) ||
      sessionCoverageJson(detail)?.listedRunsCovered !== true) return null;
  const read = v.tokens;
  let tokens = null;
  if (read !== null) {
    if (!record(read) || !count(read.inputTokens) || !count(read.outputTokens)) return null;
    tokens = { inputTokens: read.inputTokens, outputTokens: read.outputTokens };
  }
  return { version, status: "matched", final: v.final, totalMicroUsd: v.totalMicroUsd, calls, tokens };
}

// One fresh authorized detail per lookup. V1 proves membership and individual
// postings only. Never merge revisions, nested model amounts or receiptUsage.
export function sessionUsage(id: string, detail: unknown) {
  if (!usageId(id) || !record(detail) || detail.id !== id) return unknown;
  const s = detail.workSessionUsage;
  if (!record(s) || s.version !== "work-session-usage.v1" || s.operation !== "replace" ||
      !usageId(s.sessionId) || !count(s.revision) || typeof s.closed !== "boolean" ||
      s.complete !== false || s.status !== "unknown" || s.totalMicroUsd !== null ||
      s.tokens !== null || !Array.isArray(s.jobs)) return unknown;
  const seen = new Set<string>();
  const jobs: Receipt[] = [];
  let calls = 0;
  for (const row of s.jobs) {
    if (!record(row) || !usageId(row.runId) || seen.has(row.runId) ||
        !count(row.pending) || !count(row.cancelled)) return unknown;
    seen.add(row.runId);
    const charge = row.settled;
    let postedMicroUsd = null;
    if (charge !== null) {
      if (!record(charge) || charge.version !== "job-agent-cost.v1" || charge.runId !== row.runId ||
          charge.status !== "matched" || !count(charge.calls) || !charge.calls ||
          typeof charge.totalMicroUsd !== "string" || !/^(0|[1-9]\d{0,38})$/.test(charge.totalMicroUsd)) return unknown;
      postedMicroUsd = charge.totalMicroUsd;
      calls += charge.calls;
    }
    jobs.push({ runId: row.runId, postedMicroUsd, pending: row.pending, cancelled: row.cancelled });
  }
  if (!seen.has(id)) return unknown;
  // The v1 fields stay "unknown", as the server sends them; a total is only in `totals`.
  const totals = sessionTotals(detail, s, jobs, calls);
  return { ...unknown, sessionId: s.sessionId, revision: s.revision, jobs, ...(totals ? { totals } : {}) };
}

/** The server's total stands on the screen. */
export const hasSessionTotal = (view: ReturnType<typeof sessionUsage>) => "totals" in view && view.totals?.status === "matched";

/** Null: there is no usable answer, so the heading stays as it always was. */
function totalLines(totals: SessionTotals): string[] | null {
  if (totals.status !== "matched") return null;
  const { tokens } = totals;
  return [
    t("Session total · {0} · Model calls: {1}", usd(totals.totalMicroUsd), String(totals.calls)),
    tokens ? t("Tokens: {0} in / {1} out", String(tokens.inputTokens), String(tokens.outputTokens)) : t("Tokens unknown"),
    ...(totals.final ? [] : [t("Part of it can still be run again, and the total can then grow.")]),
  ];
}

function whyUnknown(totals: SessionTotals): string[] {
  if (totals.status === "mismatch") return [t("The server's records contradict each other, so there is no total.")];
  if (totals.status !== "unknown") return [];
  switch (totals.reason) {
    case "open": return [t("The session is still open: runs can still be added.")];
    case "not-covered": return [t("A run is not finished, or part of the cost is not in the receipts.")];
    case "estimated": return [t("Part of the cost is only an estimate.")];
    case "unreadable": return [t("The server could not read all records of the session.")];
  }
}

export function sessionLines(view: ReturnType<typeof sessionUsage>, locale: string) {
  const tr = locale === "tr";
  const heading = tr ? "Oturum toplamı · Tutar ve token bilinmiyor" : "Session total · Cost and tokens unknown";
  if (!("sessionId" in view)) return [heading];
  const totals = "totals" in view ? view.totals : undefined;
  const head = totals ? totalLines(totals) ?? [heading, ...whyUnknown(totals)] : [heading];
  return [...head, view.sessionId + " · v" + view.revision, ...view.jobs.map(job => {
    const value = job.postedMicroUsd?.padStart(7, "0");
    const amount = value ? "$" + value.slice(0, -6) + "." + value.slice(-6) : "—";
    return [job.runId, (tr ? "İşlenen " : "Posted ") + amount, (tr ? "Bekleyen " : "Pending ") + job.pending,
      (tr ? "İptal " : "Cancelled ") + job.cancelled].join(" · ");
  })];
}

export function chatUsage(locale: string, usage?: { inputTokens: number; outputTokens: number }) {
  const tr = locale === "tr";
  const total = tr ? "Sohbet toplamı · Tutar ve token bilinmiyor" : "Chat total · Cost and tokens unknown";
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens) ||
      !count(usage.inputTokens + usage.outputTokens) || !(usage.inputTokens + usage.outputTokens)) return total;
  return (tr ? "Son istek · Giriş / çıkış " : "Last request · Input / output ") +
    (usage.inputTokens || "?") + " / " + (usage.outputTokens || "?") + " tokens · " + total;
}
