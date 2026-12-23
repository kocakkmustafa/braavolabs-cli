import { describe, expect, it } from "vitest";
import { accountRun, compareAccounts } from "../run-accounting";

const settled = (callId: string, model: string, costMicros: string | null, provider = "anthropic") =>
  ({ callId, provider, model, state: "settled", inputTokens: 10, outputTokens: 5, costMicros });
const open = (callId: string, model: string) => ({ callId, provider: "anthropic", model, state: "open", costMicros: null });
const rec = (runId: string, calls: unknown[], taskId = "task1") => ({ version: "run-account.v1", runId, taskId, calls });

describe("run accounting", () => {
  it("sums settled costs exactly per model and in total", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "9007199254740993"), settled("c2", "m1", "2"), settled("c3", "m2", "0")]), "a")!;
    expect(a.models.map(m => [m.model, m.costMicroUsd])).toEqual([["m1", "9007199254740995"], ["m2", "0"]]);
    expect(a).toMatchObject({ taskId: "task1", complete: true, costMicroUsd: "9007199254740995", calls: 3 });
  });

  it("keeps an unknown cost unknown and never turns it into zero", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "5"), settled("c2", "m1", null), settled("c3", "m2", "7")]), "a")!;
    expect(a).toMatchObject({ complete: false, costMicroUsd: null, knownMicroUsd: "12", unknownCostCalls: 1 });
    expect(a.models.find(m => m.model === "m1")).toMatchObject({ costMicroUsd: null, knownMicroUsd: "5" });
    expect(a.models.find(m => m.model === "m2")!.costMicroUsd).toBe("7");
  });

  it("treats an open call as not settled", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "5"), open("c2", "m1")]), "a")!;
    expect(a).toMatchObject({ complete: false, costMicroUsd: null, openCalls: 1, knownMicroUsd: "5" });
  });

  it("has no total for a run without calls", () => {
    expect(accountRun(rec("a", []), "a")).toMatchObject({ complete: false, costMicroUsd: null, models: [] });
  });

  it.each([
    ["wrong run id", rec("b", [])],
    ["wrong version", { ...rec("a", []), version: "run-account.v2" }],
    ["extra field", { ...rec("a", []), prompt: "x" }],
    ["extra call field", rec("a", [{ ...settled("c1", "m1", "1"), messages: [] }])],
    ["duplicate call", rec("a", [settled("c1", "m1", "1"), settled("c1", "m1", "2")])],
    ["negative cost", rec("a", [settled("c1", "m1", "-1")])],
    ["number cost", rec("a", [{ ...settled("c1", "m1", "1"), costMicros: 1 }])],
    ["leading zero cost", rec("a", [settled("c1", "m1", "01")])],
    ["open with cost", rec("a", [{ ...open("c1", "m1"), costMicros: "1" }])],
    ["fractional tokens", rec("a", [{ ...settled("c1", "m1", "1"), inputTokens: 1.5 }])],
    ["bad task", rec("a", [], "../x")],
    ["bad state", rec("a", [{ ...settled("c1", "m1", "1"), state: "paid" }])],
    ["not an object", [] as unknown],
  ])("refuses %s", (_name, raw) => {
    expect(accountRun(raw, "a")).toBeNull();
  });

  it("refuses an invalid run id argument", () => {
    expect(accountRun(rec("../a", []), "../a")).toBeNull();
  });

  it("compares task, models and a cost delta only when both totals are exact", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "100")]), "a");
    const b = accountRun(rec("b", [settled("c1", "m1", "40")]), "b");
    expect(compareAccounts(a, b)).toMatchObject({ sameTask: true, sameModels: true, costDeltaMicroUsd: "-60" });
    const c = accountRun(rec("c", [settled("c1", "m2", null)], "task2"), "c");
    expect(compareAccounts(a, c)).toMatchObject({ sameTask: false, sameModels: false, costDeltaMicroUsd: null });
  });

  it("does not merge names that differ only in the separator and orders models deterministically", () => {
    const a = accountRun(rec("a", [settled("c1", "anthropic/claude-x", "1", "openrouter")]), "a");
    const b = accountRun(rec("b", [settled("c1", "claude-x", "1", "openrouter/anthropic")]), "b");
    expect(compareAccounts(a, b).sameModels).toBe(false);
    const x = accountRun(rec("a", [settled("c1", "m", "1", "p2"), settled("c2", "m", "1", "p1")]), "a")!;
    const y = accountRun(rec("a", [settled("c2", "m", "1", "p1"), settled("c1", "m", "1", "p2")]), "a")!;
    expect(x.models).toEqual(y.models);
  });

  it("gives no cost delta across tasks and marks records as caller-supplied", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "1")], "t1"), "a");
    const b = accountRun(rec("b", [settled("c1", "m1", "2")], "t2"), "b");
    expect(compareAccounts(a, b)).toMatchObject({ source: "caller-supplied", sameTask: false, costDeltaMicroUsd: null });
  });

  it("bounds calls and cost digits", () => {
    const many = (n: number) => rec("a", Array.from({ length: n }, (_, i) => open("c" + i, "m")));
    expect(accountRun(many(10_000), "a")).not.toBeNull();
    expect(accountRun(many(10_001), "a")).toBeNull();
    expect(accountRun(rec("a", [settled("c1", "m", "9".repeat(19))]), "a")).not.toBeNull();
    expect(accountRun(rec("a", [settled("c1", "m", "9".repeat(20))]), "a")).toBeNull();
    expect(accountRun(rec("a", [{ ...open("c1", "m"), inputTokens: 1 }]), "a")).toBeNull();
  });

  it("takes both token counts or neither, and the call ids and model names in real use", () => {
    const call = (patch: object) => accountRun(rec("a", [{ ...settled("c1", "m1", null), ...patch }]), "a");
    expect(call({ inputTokens: null, outputTokens: null })).toMatchObject({ unknownCostCalls: 1, costMicroUsd: null });
    expect(call({ inputTokens: null })).toBeNull();
    expect(call({ outputTokens: null })).toBeNull();
    expect(call({ callId: "r1.s-1.0af3.9b" , model: "@cf/meta/llama-3+x" })).not.toBeNull();
    expect(call({ callId: "a b" })).toBeNull();
    expect(call({ model: "two\nlines" })).toBeNull();
  });

  it("says platform only for two records the caller proved", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "1")]), "a");
    expect(compareAccounts(a, a, true).source).toBe("platform");
    expect(compareAccounts(a, a).source).toBe("caller-supplied");
    expect(compareAccounts(a, null, true).source).toBe("caller-supplied");
  });

  it("reports a missing side as unverified", () => {
    const a = accountRun(rec("a", [settled("c1", "m1", "1")]), "a");
    expect(compareAccounts(a, null)).toMatchObject({ right: null, sameTask: null, sameModels: null, costDeltaMicroUsd: null });
  });
});
