const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const usageId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

type Receipt = { runId: string; postedMicroUsd: string | null; pending: number; cancelled: number };
const unknown = { status: "unknown", totalMicroUsd: null, tokens: null, jobs: [] as Receipt[] } as const;

// One fresh authorized detail per lookup. V1 proves membership and individual
// postings only. Never merge revisions, nested model amounts or receiptUsage.
export function sessionUsage(id: string, detail: unknown) {
  if (!usageId(id) || !record(detail) || detail.id !== id) return unknown;
  const s = detail.workSessionUsage;
  if (
    !record(s) ||
    s.version !== "work-session-usage.v1" ||
    s.operation !== "replace" ||
    !usageId(s.sessionId) ||
    !count(s.revision) ||
    typeof s.closed !== "boolean" ||
    s.complete !== false ||
    s.status !== "unknown" ||
    s.totalMicroUsd !== null ||
    s.tokens !== null ||
    !Array.isArray(s.jobs)
  )
    return unknown;
  const seen = new Set<string>();
  const jobs: Receipt[] = [];
  for (const row of s.jobs) {
    if (!record(row) || !usageId(row.runId) || seen.has(row.runId) || !count(row.pending) || !count(row.cancelled))
      return unknown;
    seen.add(row.runId);
    const charge = row.settled;
    let postedMicroUsd = null;
    if (charge !== null) {
      if (
        !record(charge) ||
        charge.version !== "job-agent-cost.v1" ||
        charge.runId !== row.runId ||
        charge.status !== "matched" ||
        !count(charge.calls) ||
        !charge.calls ||
        typeof charge.totalMicroUsd !== "string" ||
        !/^(0|[1-9]\d{0,38})$/.test(charge.totalMicroUsd)
      )
        return unknown;
      postedMicroUsd = charge.totalMicroUsd;
    }
    jobs.push({ runId: row.runId, postedMicroUsd, pending: row.pending, cancelled: row.cancelled });
  }
  return seen.has(id) ? { ...unknown, sessionId: s.sessionId, revision: s.revision, jobs } : unknown;
}

export function sessionLines(view: ReturnType<typeof sessionUsage>, locale: string) {
  const tr = locale === "tr";
  const heading = tr ? "Oturum toplamı · Tutar ve token bilinmiyor" : "Session total · Cost and tokens unknown";
  if (!("sessionId" in view)) return [heading];
  return [
    heading,
    view.sessionId + " · v" + view.revision,
    ...view.jobs.map((job) => {
      const value = job.postedMicroUsd?.padStart(7, "0");
      const amount = value ? "$" + value.slice(0, -6) + "." + value.slice(-6) : "—";
      return [
        job.runId,
        (tr ? "İşlenen " : "Posted ") + amount,
        (tr ? "Bekleyen " : "Pending ") + job.pending,
        (tr ? "İptal " : "Cancelled ") + job.cancelled,
      ].join(" · ");
    }),
  ];
}

export function chatUsage(locale: string, usage?: { inputTokens: number; outputTokens: number }) {
  const tr = locale === "tr";
  const total = tr ? "Sohbet toplamı · Tutar ve token bilinmiyor" : "Chat total · Cost and tokens unknown";
  if (
    !usage ||
    !count(usage.inputTokens) ||
    !count(usage.outputTokens) ||
    !count(usage.inputTokens + usage.outputTokens) ||
    !(usage.inputTokens + usage.outputTokens)
  )
    return total;
  return (
    (tr ? "Son istek · Giriş / çıkış " : "Last request · Input / output ") +
    (usage.inputTokens || "?") +
    " / " +
    (usage.outputTokens || "?") +
    " tokens · " +
    total
  );
}
