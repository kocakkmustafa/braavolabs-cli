// The server assigns the result. Matching two reads is not independent verification.
type RecordValue = Record<string, unknown>;
function record(x: unknown): RecordValue {
  return x && typeof x === "object" && !Array.isArray(x) ? x as RecordValue : {};
}
const id = (x: unknown): x is string => typeof x === "string" && /^[\w-]{1,160}$/.test(x);
const hash = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const sha = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{7,40}$/i.test(x);
const toolRef = (x: unknown): x is string => typeof x === "string" && /^tool_call:[\w-]+$/.test(x);
const count = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : "?";
const keys = ["commits", "pullRequest", "diff", "tests", "ci"] as const;
type Key = typeof keys[number];

function describe(key: Key, ref: RecordValue, receipt: unknown[], code: RecordValue) {
  const { source, value } = ref;
  const v = record(value);
  if (ref.status !== "available") return;
  switch (key) {
    case "commits":
      if (source === "tool_calls:git_commit" && Array.isArray(value) && value.length && value.every(c => sha(record(c).sha) && toolRef(record(c).ref)))
        return value.map(c => `${record(c).sha} (${record(c).ref})`).join(", ");
      break;
    case "pullRequest":
      if (source === "receipt.evidence:pr" && typeof v.url === "string" &&
          /^https:\/\/(github\.com\/[\w.-]+\/[\w.-]+\/pull|gitlab\.com\/[\w./-]+\/merge_requests|bitbucket\.org\/[\w.-]+\/[\w.-]+\/pull-requests)\/\d+$/.test(v.url) &&
          receipt.some(e => record(e).kind === "pr" && record(e).ref === v.url)) return v.url;
      break;
    case "tests":
      if (source === "tool_calls:test-tools" && typeof v.ok === "boolean" && v.truncated === false &&
          typeof v.runs === "number" && count(v.runs) !== "?" && v.runs > 0)
        return `ok=${v.ok} runs=${v.runs} passed=${count(v.passed)} failed=${count(v.failed)} skipped=${count(v.skipped)}`;
      break;
    case "diff":
      if (source === "tool_calls:diff-tools" && count(v.fileCount) !== "?")
        return `files=${v.fileCount}${v.truncated ? " (partial)" : ""}`;
      break;
    case "ci": {
      const commits = record(code.commits).value;
      if (toolRef(source) &&
          describe("pullRequest", record(code.pullRequest), receipt, code) &&
          describe("commits", record(code.commits), receipt, code) &&
          Array.isArray(commits) && commits.some(c => record(c).sha === v.headSha) &&
          ["mergeable_clean", "mergeable_unstable", "unknown"].includes(String(v.mergeStateProxy)))
        return `PR merge proxy only (${v.mergeStateProxy}) · ${v.headSha} · CI unverified`;
    }
  }
}

export async function readEvidence(runId: string, read: (part: "receipt" | "evidence") => Promise<unknown>,
  row?: { state: string | null; status: string; resultStatus: string | null }) {
  const unavailable = (reason: string) => ({ status: "UNAVAILABLE" as const, reason });
  if (!id(runId)) return unavailable("invalid_run");
  let part = "receipt";
  try {
    const r = record(await read("receipt"));
    part = "evidence";
    const pack = record(await read("evidence"));
    const link = record(pack.receipt);
    if (pack.version !== 1 || !hash(pack.packHash) || typeof pack.truncated !== "boolean" ||
        !id(r.id) || !hash(r.contentHash) || !Array.isArray(r.evidence) || !Array.isArray(r.approvalIds) ||
        typeof r.createdAt !== "string" || !Number.isFinite(Date.parse(r.createdAt)) ||
        (r.outcome === "COMPLETED" ? r.resultStatus !== "VERIFIED" && r.resultStatus !== "UNVERIFIED" :
          (r.outcome !== "FAILED" && r.outcome !== "CANCELLED") || r.resultStatus !== null))
      return unavailable("invalid_response");
    if (r.runId !== runId || pack.runId !== runId ||
        ["id", "contentHash", "outcome", "resultStatus", "createdAt"].some(k => r[k] !== link[k]) ||
        (row && ((row.state ?? row.status) !== r.outcome || row.resultStatus !== r.resultStatus)))
      return unavailable("receipt_mismatch");

    const code = record(pack.code);
    const entries = r.evidence.map(record);
    const calls = entries.flatMap(e => {
      if (e.kind !== "diff" && e.kind !== "test" && e.kind !== "artifact" && e.kind !== "log") return [];
      return toolRef(e.ref) ? [`${e.kind} · ${e.ref}${e.kind === "test" ? " · ok=" + (e.ok === true) : ""}`] : [];
    });
    if (r.resultStatus === "VERIFIED") {
      const has = (kind: string) => entries.some(e => e.kind === kind && toolRef(e.ref));
      const hasPr = describe("pullRequest", record(code.pullRequest), r.evidence, code);
      const codeJob = entries.some(e => e.kind === "diff" || e.kind === "test" || e.kind === "pr");
      if (!calls.length || entries.some(e => e.kind === "test" && e.ok !== true) ||
          (codeJob && (!has("diff") || !has("test") || !hasPr)))
        return unavailable("contradictory_receipt");
    }
    const sources = keys.map(key => {
      const ref = record(code[key]);
      const detail = describe(key, ref, r.evidence as unknown[], code);
      if (detail) return { key, source: String(ref.source), detail };
      const reason = ref.status === "unavailable" && ref.source === null && ref.value === null &&
        typeof ref.reason === "string" && /^[\p{L}\p{N} ._():;,'/–-]{1,240}$/u.test(ref.reason)
        ? ref.reason : "invalid_source";
      return { key, source: null, detail: reason };
    });
    if (sources.some(s => s.detail === "invalid_source")) return unavailable("invalid_source");
    return { status: "MATCHED" as const, runId, receiptId: r.id, contentHash: r.contentHash,
      packHash: pack.packHash, outcome: r.outcome, resultStatus: r.resultStatus, truncated: pack.truncated, calls, sources };
  } catch (error) {
    return unavailable(part + (record(error).status === 404 ? "_missing" : "_read_failed"));
  }
}

export function evidenceText(report: Awaited<ReturnType<typeof readEvidence>>): string {
  if (report.status === "UNAVAILABLE") return "UNAVAILABLE · " + report.reason;
  return [
    `Server receipt ${report.receiptId} · ${report.runId} · ${report.outcome} · ${report.resultStatus ?? "N/A"}`,
    `Evidence ${report.packHash}${report.truncated ? " (partial)" : ""}`,
    ...report.calls,
    ...report.sources.map(s => `${s.key} · ${s.source ?? "UNAVAILABLE"} · ${s.detail}`),
  ].join("\n");
}
