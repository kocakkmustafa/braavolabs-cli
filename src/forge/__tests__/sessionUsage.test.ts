import { expect, it } from "vitest";
import { chatUsage, sessionLines, sessionUsage } from "../sessionUsage";

const job = {
  runId: "r",
  pending: 1,
  cancelled: 2,
  settled: {
    version: "job-agent-cost.v1",
    runId: "r",
    status: "matched",
    calls: 1,
    totalMicroUsd: "1",
  },
};
const snapshot = {
  version: "work-session-usage.v1",
  operation: "replace",
  sessionId: "s",
  closed: true,
  revision: 4,
  complete: false,
  status: "unknown",
  totalMicroUsd: null,
  tokens: null,
  jobs: [job, { ...job, runId: "b", settled: null }],
};
const read = (changes = {}) =>
  sessionUsage("r", { id: "r", receiptUsage: job, workSessionUsage: { ...snapshot, ...changes } });

it("shows each posting once, never as session spend, even after closure or replay", () => {
  read();
  expect(read()).toMatchObject({ totalMicroUsd: null, tokens: null, revision: 4 });
  expect(
    sessionLines(read(), "en")
      .join(" ")
      .match(/\$0.000001/g),
  ).toHaveLength(1);
  expect(read({ jobs: [job] }).totalMicroUsd).toBeNull();
  expect(read({ jobs: [{ ...job, settled: null }] }).jobs[0].postedMicroUsd).toBeNull();
  expect(sessionUsage("r", null).jobs).toEqual([]);
  expect(sessionUsage("x", { id: "r", workSessionUsage: snapshot }).jobs).toEqual([]);
});
it.each([
  { jobs: [] },
  { jobs: [job, job] },
  { jobs: [snapshot.jobs[1]] },
  { complete: true },
  { revision: -1 },
  { operation: "add" },
  { jobs: [{ ...job, settled: { ...job.settled, runId: "b" } }] },
  { jobs: [{ ...job, settled: { ...job.settled, totalMicroUsd: "-1" } }] },
])("rejects conflicting evidence %j", (changes) => {
  expect(read(changes).jobs).toEqual([]);
});
it("separates last reply from incomplete history", () => {
  expect(chatUsage("en", { inputTokens: 7, outputTokens: 2 })).toContain(
    "7 / 2 tokens · Chat total · Cost and tokens unknown",
  );
  expect(chatUsage("en", { inputTokens: 7, outputTokens: 0 })).toContain("Last request · Input / output 7 / ?");
  expect(chatUsage("tr", { inputTokens: -1, outputTokens: 0 })).toBe(chatUsage("tr"));
});
