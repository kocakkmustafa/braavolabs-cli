import { afterEach, describe, expect, it } from "vitest";
import { approvalAdviceText, parseApprovalAdvice } from "../approvalAdvice";
import { adviceRows } from "../locale-advice";
import { catalogue, LOCALES, setLocale } from "../locale";

const advice = (over: Record<string, unknown> = {}) => ({
  version: "pending-advisory.v1", authority: "none", approvalId: "a1", restriction: "require-approval", refusedBy: [],
  unchecked: ["agent_tool_list"], agent: "limit_set", advisory: {},
  budget: { state: "within", limitMicros: "5000000", remainingMicros: "4250000", estimateMicros: "30" },
  agentMonth: { state: "within", limitMicros: "10000000", usedMicros: "1500000" }, ...over,
});
const text = (over: Record<string, unknown> = {}) => approvalAdviceText(parseApprovalAdvice("a1", advice(over))!).split("\n");
afterEach(() => { setLocale("en"); });

describe("approval advice (ONY-07)", () => {
  it("takes only this card's own, complete advice", () => {
    expect(parseApprovalAdvice("a1", advice())).toMatchObject({ approvalId: "a1", restriction: "require-approval" });
    for (const bad of [null, [], "x", advice({ approvalId: "a2" }), advice({ version: "pending-advisory.v2" }), advice({ authority: "approve" }),
      advice({ restriction: "allow" }), advice({ restriction: "deny" }), advice({ refusedBy: ["policy"] }), advice({ refusedBy: "policy" }),
      advice({ refusedBy: ["<b>"], restriction: "deny" }), advice({ unchecked: undefined }), advice({ budget: null }), advice({ agentMonth: undefined }),
      advice({ budget: { state: "within", limitMicros: 5, remainingMicros: "1", estimateMicros: "1" } }),
      advice({ agentMonth: { state: "within", limitMicros: "1", usedMicros: "1e9" } })]) expect(parseApprovalAdvice("a1", bad)).toBeNull();
  });
  it("shows money exactly and an unknown reason by its code", () => {
    expect(text()).toEqual([
      "None of the checks made now would refuse this call.",
      "Run budget: $4.25 left of $5.00 · this call: about $0.00003",
      "Agent this month: $1.50 of $10.00",
      "Not checked: whether the agent may use this tool",
      "For information only: you decide, and the server checks again before the call runs.",
    ]);
    expect(text({ restriction: "deny", refusedBy: ["agent_month", "something_new"] })[0]).toBe("The server would refuse this call now: the agent's monthly limit · something_new");
  });
  it("says so when an amount could not be read", () => {
    const none = { limitMicros: null, remainingMicros: null, estimateMicros: null };
    expect(text({ budget: { state: "unknown", ...none }, agentMonth: { state: "unknown", limitMicros: null, usedMicros: null } }).slice(1, 3))
      .toEqual(["This run has no budget that could be read.", "The agent's monthly spending or limit could not be read."]);
    expect(text({ budget: { state: "not_paid", ...none }, agentMonth: null, unchecked: [] })).toHaveLength(2);
  });
  it("names the refusals by what the server means", () => {
    const why = (code: string) => text({ restriction: "deny", refusedBy: [code] })[0];
    expect(why("call_cap")).toContain("number of paid calls allowed in one run");
    expect(why("step_allowance")).toContain("this step's share");
    expect(why("plan")).toContain("plan or subscription");
    expect(why("provider_key")).toContain("missing or could not be read");
    expect(why("monthly_limit")).toContain("company");
  });
  it("is written in every language, every reason included", () => {
    const refusedBy = ["policy", "paid_calls_off", "agent_paid_off", "run_budget", "call_cap", "step_allowance", "agent_month", "monthly_limit",
      "task_effect", "plan", "provider_key", "rate_limit"];
    const seen = new Set<string>();
    for (const locale of LOCALES) {
      setLocale(locale);
      const out = text({ restriction: "deny", refusedBy, unchecked: ["agent_tool_list", "run_stops", "connector_limits"] }).join("\n");
      expect(out, locale).not.toMatch(/[a-z]_[a-z]|\{\d\}/);
      seen.add(out);
      for (const [key] of adviceRows) expect(catalogue[locale][key], locale + key).toBeTruthy();
    }
    expect(seen.size).toBe(LOCALES.length);
    expect(adviceRows.every(r => r.length === LOCALES.length)).toBe(true);
  });
});
