import { expect, it } from "vitest";
import { readEvidence, evidenceText } from "../server-evidence";

const url = "https://github.com/org/project/pull/7";
const receipt = { id: "rc1", runId: "r1", outcome: "COMPLETED", resultStatus: "VERIFIED",
  contentHash: "a".repeat(64), createdAt: "2026-01-01T00:00:00Z", approvalIds: [], evidence: [{kind:"pr", ref:url}, {kind:"diff",ref:"tool_call:c1"}, {kind:"test",ref:"tool_call:c2",ok:true}] };
const available = (source: string, value: unknown) => ({status:"available", source, value});
const code = {
  commits: available("tool_calls:git_commit", [{sha:"ab12345",ref:"tool_call:c3"}]),
  pullRequest: available("receipt.evidence:pr", {url}),
  tests: available("tool_calls:test-tools", {runs:1, ok:true, passed:3, failed:0, skipped:null, truncated:false}),
  diff: available("tool_calls:diff-tools", {fileCount:2}),
  ci: available("tool_call:status1", {headSha:"ab12345", mergeStateProxy:"mergeable_clean"}),
};
const pack = {runId:"r1", receipt, code, version:1, packHash:"b".repeat(64), truncated:false};
const read = (p: unknown) => readEvidence("r1", async part => part === "receipt" ? receipt : p);

it("shows individual sources, test counts and PR proxy separately", async () => {
  const text = evidenceText(await read(pack));
  for (const token of ["VERIFIED", url, "tool_calls:git_commit", "ab12345", "tool_call:c3", "tool_call:c2", "passed=3", "files=2", "CI unverified"])
    expect(text).toContain(token);
});
it.each([{runId:"r2"}, {receipt:{...receipt,id:"other"}}, {receipt:{...receipt,contentHash:"c".repeat(64)}},
  {receipt:{...receipt,resultStatus:"UNVERIFIED"}}, {version:2}, {code:{}},
  {code:{...code, ci:available("tool_call:status1",{headSha:"bb12345",mergeStateProxy:"mergeable_clean"})}},
  {code:{...code,pullRequest:available("receipt.evidence:pr",{url:url+"1"})}}])("fails closed for inconsistent evidence %#", async delta => {
  expect((await read({...pack,...delta})).status).toBe("UNAVAILABLE");
});
it("rejects a stale list row", async () => {
  const report = await readEvidence("r1", async part => part === "receipt" ? receipt : pack,
    {state:"COMPLETED",status:"COMPLETED",resultStatus:"UNVERIFIED"});
  expect(evidenceText(report)).toContain("receipt_mismatch");
});
it("distinguishes a missing pack from a failed read without exposing errors", async () => {
  for (const status of [404,500]) {
    const report = await readEvidence("r1", async part => {
      if (part === "receipt") return receipt;
      throw {status, message:"private"};
    });
    expect(report).toEqual({status:"UNAVAILABLE",reason:status === 404 ? "evidence_missing" : "evidence_read_failed"});
  }
});
it("rejects empty or failed evidence even if both responses claim verification", async () => {
  for (const evidence of [[], [...receipt.evidence, {kind:"test",ref:"tool_call:f",ok:false}]]) {
    const report = await readEvidence("r1", async part => part === "receipt" ? {...receipt,evidence} : pack);
    expect(evidenceText(report)).toContain("contradictory_receipt");
  }
});
it("distinguishes non-applicable verification", async () => {
  const failed = {...receipt,outcome:"FAILED",resultStatus:null};
  const report = await readEvidence("r1", async part => part === "receipt" ? failed : {...pack,receipt:failed});
  expect(evidenceText(report)).toContain("FAILED · N/A");
});
