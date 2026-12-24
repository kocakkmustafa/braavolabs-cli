import { afterEach, expect, it } from "vitest";
import { LOCALES, setLocale } from "../locale";
import { sessionTotalRows } from "../locale-session-total";
import { sessionCoverageLines } from "../receipt-coverage";
import { hasSessionTotal, sessionLines, sessionUsage, chatUsage } from "../sessionUsage";

const job = { runId: "r", pending: 1, cancelled: 2, settled: {
  version: "job-agent-cost.v1", runId: "r", status: "matched", calls: 1, totalMicroUsd: "1",
} };
const snapshot = { version: "work-session-usage.v1", operation: "replace", sessionId: "s",
  closed: true, revision: 4, complete: false, status: "unknown", totalMicroUsd: null, tokens: null,
  jobs: [job, { ...job, runId: "b", settled: null }] };
const read = (changes = {}) => sessionUsage("r", { id: "r", receiptUsage: job,
  workSessionUsage: { ...snapshot, ...changes } });

it("shows each posting once, never as session spend, even after closure or replay", () => {
  read();
  expect(read()).toMatchObject({ totalMicroUsd: null, tokens: null, revision: 4 });
  expect(sessionLines(read(), "en").join(" ").match(/\$0.000001/g)).toHaveLength(1);
  expect(read({ jobs: [job] }).totalMicroUsd).toBeNull();
  expect(read({ jobs: [{ ...job, settled: null }] }).jobs[0].postedMicroUsd).toBeNull();
  expect(sessionUsage("r", null).jobs).toEqual([]);
  expect(sessionUsage("x", { id: "r", workSessionUsage: snapshot }).jobs).toEqual([]);
});
it.each([{ jobs: [] }, { jobs: [job, job] }, { jobs: [snapshot.jobs[1]] }, { complete: true },
  { revision: -1 }, { operation: "add" }, { jobs: [{ ...job, settled: { ...job.settled, runId: "b" } }] },
  { jobs: [{ ...job, settled: { ...job.settled, totalMicroUsd: "-1" } }] }])("rejects conflicting evidence %j", changes => {
  expect(read(changes).jobs).toEqual([]);
});

// EK1-04: the server's own session total, as platform session-totals.ts sends it.
const paid = (runId: string, calls: number, totalMicroUsd: string) => ({ runId, pending: 0, cancelled: 0,
  settled: { version: "job-agent-cost.v1", runId, status: "matched", calls, totalMicroUsd } });
const coverage = { version: "work-session-coverage.v1", listedRuns: 2, listedSettledMicroUsd: "1250000", heldCalls: 3, pending: 0,
  unpricedCalls: 0, toolCharges: 0, outsideMicroUsd: "0", listedRunsCovered: true };
const matched = { version: "work-session-totals.v1", status: "matched", final: true, totalMicroUsd: "1250000", calls: 3,
  tokens: { inputTokens: 7, outputTokens: 2 } };
const none = { ...matched, final: false, totalMicroUsd: null, calls: null, tokens: null };
const session = { jobs: [paid("r", 2, "1000000"), paid("b", 1, "250000")], coverage };
const OLD = "Session total · Cost and tokens unknown";
const lines = (changes: object) => sessionLines(read({ ...session, ...changes }), "en");
afterEach(() => { setLocale("en"); });

it("shows the server's total of the whole session, and what can still change", () => {
  expect(lines({ totals: matched }).slice(0, 3)).toEqual(["Session total · USD 1.250000 · Model calls: 3", "Tokens: 7 in / 2 out", "s · v4"]);
  expect(lines({ totals: matched }).join()).not.toContain("unknown");
  expect(lines({ totals: { ...matched, final: false, tokens: null } }).slice(1, 3))
    .toEqual(["Tokens unknown", "Part of it can still be run again, and the total can then grow."]);
  const view = read({ ...session, totals: { ...matched, note: "x" } });
  expect(view).toMatchObject({ status: "unknown", totalMicroUsd: null, tokens: null });
  expect(view).toHaveProperty("totals", matched);
  expect(hasSessionTotal(view)).toBe(true);
  const detail = { workSessionUsage: { ...snapshot, ...session } };
  expect(sessionCoverageLines(detail).join()).toContain("no session total");
  expect(sessionCoverageLines(detail, true)).toEqual(sessionCoverageLines(detail).slice(1));
});
it("says why there is no total, and shows no amount for it", () => {
  const reasons = [["not-covered", "part of the cost"], ["estimated", "only an estimate"], ["unreadable", "could not read"]];
  for (const [reason, text] of reasons) {
    const [first, second, third] = lines({ totals: { ...none, status: "unknown", reason } });
    expect([first, third]).toEqual([OLD, "s · v4"]);
    expect(second).toContain(text);
  }
  expect(lines({ closed: false, totals: { ...none, status: "unknown", reason: "open" } })[1]).toContain("still open");
  expect(lines({ totals: { ...none, status: "mismatch" } })[1]).toContain("contradict each other");
  expect(hasSessionTotal(read({ ...session, totals: { ...none, status: "mismatch" } }))).toBe(false);
});
it.each<[string, object]>([
  ["an old server", {}], ["null", { totals: null }], ["another version", { totals: { ...matched, version: "work-session-totals.v2" } }],
  ["another status", { totals: { ...matched, status: "partial" } }],
  ["less than the postings", { totals: { ...matched, totalMicroUsd: "1249999" } }], ["one run's cost", { totals: { ...matched, totalMicroUsd: "1000000" } }],
  ["other calls", { totals: { ...matched, calls: 2 } }], ["a negative amount", { totals: { ...matched, totalMicroUsd: "-1250000" } }],
  ["a number for the amount", { totals: { ...matched, totalMicroUsd: 1250000 } }], ["no word on final", { totals: { ...matched, final: undefined } }],
  ["negative tokens", { totals: { ...matched, tokens: { inputTokens: -1, outputTokens: 0 } } }], ["endless tokens", { totals: { ...matched, tokens: { inputTokens: Infinity, outputTokens: 0 } } }],
  ["half the tokens", { totals: { ...matched, tokens: { inputTokens: 7 } } }], ["an open session", { closed: false, totals: matched }],
  ["an open hold", { jobs: [{ ...session.jobs[0], pending: 1 }, session.jobs[1]], totals: matched }],
  ["no coverage", { coverage: null, totals: matched }], ["uncovered runs", { coverage: { ...coverage, listedRunsCovered: false }, totals: matched }],
  ["an unknown with an amount", { totals: { ...none, status: "unknown", reason: "estimated", totalMicroUsd: "5" } }],
  ["an unknown reason", { totals: { ...none, status: "unknown", reason: "later" } }], ["open, but closed", { totals: { ...none, status: "unknown", reason: "open" } }],
])("stays exactly as without a total for %s", (_name, changes) => {
  const { totals: _totals, ...rest } = changes as { totals?: unknown };
  expect(lines(changes)).toEqual(lines(rest));
  expect(lines(changes)[0]).toBe(OLD);
  expect(read({ ...session, ...changes })).not.toHaveProperty("totals");
});
it("has the new words in every language, with every number kept", () => {
  const seen = new Set<string>();
  for (const locale of LOCALES) {
    setLocale(locale);
    const all = sessionLines(read({ ...session, totals: { ...matched, final: false } }), locale).slice(0, 3).join("\n");
    for (const n of ["USD 1.250000", "3", "7", "2"]) expect(all).toContain(n);
    seen.add(all);
  }
  expect(seen.size).toBe(LOCALES.length);
  for (const row of sessionTotalRows) expect(new Set(row).size).toBe(LOCALES.length);
});
it("separates last reply from incomplete history", () => {
  expect(chatUsage("en", { inputTokens: 7, outputTokens: 2 })).toContain("7 / 2 tokens · Chat total · Cost and tokens unknown");
  expect(chatUsage("en", { inputTokens: 7, outputTokens: 0 })).toContain("Last request · Input / output 7 / ?");
  expect(chatUsage("tr", { inputTokens: -1, outputTokens: 0 })).toBe(chatUsage("tr"));
});
