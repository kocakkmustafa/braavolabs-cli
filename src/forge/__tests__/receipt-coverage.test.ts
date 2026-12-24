import { afterEach, describe, expect, it } from "vitest";
import { LOCALES, setLocale } from "../locale";
import { receiptRows } from "../locale-receipts";
import { receiptJson, receiptLines, receiptState, sessionCoverageJson, sessionCoverageLines } from "../receipt-coverage";

const agent = (agentId: string, settled: string, recorded: string, outside = "0", short = "0") => ({
  agentId, settledMicroUsd: settled, recordedMicroUsd: recorded, outsideMicroUsd: outside, shortMicroUsd: short,
  matched: outside === "0" && short === "0",
});
const model = (name: string, settled: string, recorded: string | null, outside: string | null = "0", short: string | null = "0") => ({
  model: name, settledMicroUsd: settled, recordedMicroUsd: recorded, outsideMicroUsd: outside, shortMicroUsd: short,
});
const coverage = (o: object = {}) => ({ version: "run-receipt-coverage.v1", heldCalls: 2, pending: 0, unpricedCalls: 0,
  unpricedTokens: { inputTokens: 0, outputTokens: 0 }, toolCharges: 0, outsideMicroUsd: "0", covered: true, ...o });
const match = (o: object = {}) => ({ version: "run-receipt-match.v1", status: "matched", settledMicroUsd: "47", runRecordedMicroUsd: "47",
  unassignedMicroUsd: "0", stepsOverRunMicroUsd: "0", agents: [agent("a", "47", "47")], ...o });
const causes = (o: object = {}) => ({ version: "run-receipt-causes.v1", status: "none", toolMicroUsd: "0", unpricedMicroUsd: "0",
  unexplainedMicroUsd: "0", modelStatus: "matched", agents: [{ agentId: "a", models: [model("m", "47", "47")], otherMicroUsd: "0" }],
  manager: null, ...o });
const detail = (o: object = {}) => ({ id: "r1", receiptUsage: { version: "run-receipts.v1", runId: "r1", status: "partial", revision: 4,
  pending: 0, cancelled: 0, settled: { version: "job-agent-cost.v1", runId: "r1", status: "matched", calls: 2, totalMicroUsd: "47" }, coverage: coverage(), match: match(), causes: causes(), ...o } });
const read = (o: object = {}) => receiptLines("r1", detail(o));
const gap = { coverage: coverage({ covered: false, toolCharges: 1, outsideMicroUsd: "10" }),
  match: match({ status: "differs", runRecordedMicroUsd: "57", agents: [agent("a", "47", "57", "10")] }) };
const differs = (o: object = {}) => ({ ...gap.match, ...o });

/** As the server sends it: nothing is compared, so no compared amount and no agent is matched. */
const uncompared = (status: string, o: object = {}) => match({ status, runRecordedMicroUsd: null, unassignedMicroUsd: null, stepsOverRunMicroUsd: null,
  agents: [{ agentId: "a", settledMicroUsd: "47", recordedMicroUsd: null, outsideMicroUsd: null, shortMicroUsd: null, matched: false }], ...o });

afterEach(() => setLocale("en"));

describe("run receipts in the CLI (MAL-03, GOZ-04)", () => {
  it("says covered and matched only for a clean finished run", () => {
    expect(read()).toEqual([
      "Covered · nothing outside the receipts on this run",
      "Matched · receipts equal the recorded cost, agent by agent",
      "• a · settled USD 0.000047 · recorded USD 0.000047",
      "Model by model: matched",
    ]);
  });

  it("tells a paid tool from a recording gap", () => {
    const tool = read({ ...gap, causes: causes({ status: "expected", toolMicroUsd: "10", agents: [{ agentId: "a", models: [model("m", "47", "47")], otherMicroUsd: "10" }] }) }).join("\n");
    expect(tool).toContain("Explained · the difference is paid tools or calls without a known price\n  Paid tools, no receipt expected: USD 0.000010");
    expect(tool).not.toMatch(/Covered|Matched|Not explained/);
    const lost = read({ ...gap, causes: causes({ status: "unexplained", unexplainedMicroUsd: "10", modelStatus: "differs",
      agents: [{ agentId: "a", models: [model("m", "47", "50", "3")], otherMicroUsd: "7" }],
      manager: { agentId: "a", ownMicroUsd: "50", runLevelMicroUsd: "57" } }) });
    expect(lost.slice(-6)).toEqual(["Not explained by any record: USD 0.000010", "Model by model: differs",
      "• a / m · settled USD 0.000047 · recorded USD 0.000050", "    recorded beyond receipts: USD 0.000003",
      "• a · recorded without a model: USD 0.000007",
      "Manager · own calls USD 0.000050 · run cost outside the workers USD 0.000057"]);
  });

  it("never reads a pending, malformed or contradicting block as covered or matched", () => {
    expect(read({ match: uncompared("pending"), causes: null, coverage: coverage({ covered: false, outsideMicroUsd: null }) })).toEqual([
      "Not covered", "  Cost outside receipts: not known yet", "Match pending · nothing is compared until the run finishes"]);
    for (const o of [{ coverage: undefined }, { coverage: coverage({ unpricedCalls: 1 }) }, { coverage: coverage({ heldCalls: 9 }) }]) {
      expect(read(o)[0]).toBe("Coverage unavailable");
      expect(receiptJson("r1", detail(o)).coverage).toBeNull();
    }
    for (const o of [{ match: undefined }, { match: match({ unassignedMicroUsd: "2" }) }, { match: match({ settledMicroUsd: "1" }) },
      { match: match({ agents: [agent("a", "47", "49")] }) }]) {
      expect(read(o).slice(1)).toEqual(["Match unavailable"]);
      expect(receiptJson("r1", detail(o))).toMatchObject({ receipts: true, match: null, causes: null });
    }
    const one = (settled: string, other: string | null, agentId = "a") =>
      ({ agents: [{ agentId, models: [model("m", settled, settled)], otherMicroUsd: other }] });
    for (const o of [{ status: "none", toolMicroUsd: "5" }, { status: "expected", toolMicroUsd: "0" }, one("47", null), { agents: [] },
      one("46", "0"), one("47", "0", "b")]) {
      const sent = causes({ status: "expected", toolMicroUsd: "10", ...o });
      expect(read({ ...gap, causes: sent }).slice(-2), JSON.stringify(o)).toEqual(["The reason for the difference is not known", "Model by model: not known"]);
      expect(receiptJson("r1", detail({ ...gap, causes: sent })).causes).toBeNull();
    }
    // Beside a match there is no difference, so no missing reason either.
    expect(read({ causes: causes(one("46", "0")) }).slice(2)).toEqual([expect.stringContaining("• a"), "Model by model: not known"]);
    expect(read({ match: gap.match })).toContain("The reason for the difference is not known");
  });

  it("has nothing to show without receipts for this very run", () => {
    for (const body of [null, {}, { id: "r1" }, { ...detail(), id: "r2" }, detail({ runId: "r2" }), detail({ status: "unknown" })]) {
      expect(receiptLines("r1", body)).toEqual([]);
      expect(receiptJson("r1", body)).toEqual({ runId: "r1", receipts: false, status: receiptState("r1", body), coverage: null, match: null, causes: null });
    }
    expect([null, {}, { ...detail(), id: "r2" }].map(b => receiptState("r1", b))).toEqual(["invalid", "invalid", "invalid"]);
    expect([{ id: "r1" }, { id: "r1", receiptUsage: null }].map(b => receiptState("r1", b))).toEqual(["absent", "absent"]);
    expect([detail({ status: "unknown" }), detail({ runId: "r2" }), detail()].map(b => receiptState("r1", b))).toEqual(["unknown", "unknown", "shown"]);
    // An older server compares, but gives no causes.
    expect(read({ causes: undefined })).toHaveLength(3);
  });

  it("keeps agent and model names from writing to the terminal", () => {
    expect(read({ match: match({ agents: [agent("a\u001b[2J", "47", "47")] }) }).slice(1)).toEqual(["Match unavailable"]);
    expect(read({ causes: causes({ agents: [{ agentId: "a", models: [model("m\n", "47", "47")], otherMicroUsd: "0" }] }) }).slice(-1))
      .toEqual(["Model by model: not known"]);
  });

  it("rejects receipts of another run, a gap that is not whole, and coverage beside a gap", () => {
    const own = { version: "job-agent-cost.v1", runId: "r1", status: "matched", calls: 2, totalMicroUsd: "47" };
    for (const o of [{ settled: { ...own, runId: "r2" } }, { settled: { ...own, status: "conflict" } }, { settled: { ...own, version: "v2" } }, { revision: 5 }]) {
      expect(read(o), JSON.stringify(o)).toEqual(["Coverage unavailable", "Match unavailable"]);
    }
    expect(read({ match: differs({ runRecordedMicroUsd: "1000000" }) })[1]).toBe("Match unavailable");
    expect(read({ match: differs() })[0]).toBe("Coverage unavailable");
    expect(read({ match: uncompared("pending") })[0]).toBe("Coverage unavailable");
    // Nor beside a paid tool, or a model that cost more than its receipts while another one cost less.
    expect(read({ causes: causes({ status: "expected", toolMicroUsd: "10", agents: [{ agentId: "a", models: [model("m", "47", "47")], otherMicroUsd: "10" }] }) })[0]).toBe("Coverage unavailable");
    expect(read({ causes: causes({ status: "unexplained", unexplainedMicroUsd: "7", modelStatus: "differs",
      agents: [{ agentId: "a", models: [model("m", "47", "40", "0", "7"), model("n", "0", "7", "7")], otherMicroUsd: "0" }] }) })[0]).toBe("Coverage unavailable");
    // Not compared, yet with a compared amount or another total: no such answer.
    for (const status of ["pending", "conflict"]) for (const o of [{ runRecordedMicroUsd: "5" }, { settledMicroUsd: "999" }, { agents: [agent("a", "47", "47")] }]) {
      expect(read({ match: uncompared(status, o), causes: null, coverage: coverage({ covered: false, outsideMicroUsd: null }) })[2], JSON.stringify(o)).toBe("Match unavailable");
    }
    // Rounding can leave a priced call beside equal totals: no difference is explained then.
    expect(read({ coverage: coverage({ covered: false, unpricedCalls: 1 }), causes: causes({ status: "expected", unpricedMicroUsd: "1" }) }).join("\n")).not.toContain("the difference is");
    // The run cost on no step is the short step's own: covered, though the rows differ.
    expect(read({ match: match({ status: "differs", unassignedMicroUsd: "47", agents: [agent("a", "47", "0", "0", "47")] }) })[0]).toMatch(/^Covered/);
  });

  it("keeps the server's own unknown, and the model comparison when only the reason is missing", () => {
    expect(read({ causes: causes({ status: "unknown", unpricedMicroUsd: null, unexplainedMicroUsd: null }) }).slice(-2))
      .toEqual(["Whether every cost is explained is not known", "Model by model: matched"]);
    const named = (otherMicroUsd: string, recorded = "47") => causes({ agents: [{ agentId: "a", models: [model("m", "47", recorded)], otherMicroUsd }] });
    expect(read({ match: differs(), causes: named("10") }).slice(-2)).toEqual(["The reason for the difference is not known", "Model by model: matched"]);
    // "Matched" beside recorded cost that no line names, or names twice, is not believed.
    for (const other of ["0", "9", "11"]) {
      expect(read({ match: differs(), causes: named(other) }).slice(-1), other).toEqual(["Model by model: not known"]);
    }
    expect(read({ causes: named("900") }).slice(-1)).toEqual(["Model by model: not known"]);
    // The estimate of a call without a known price can round by one micro.
    const rounded = coverage({ covered: false, unpricedCalls: 1, toolCharges: 1, outsideMicroUsd: "10" });
    expect(read({ coverage: rounded, match: differs(), causes: named("11") }).slice(-1)).toEqual(["Model by model: matched"]);
  });

  it("does not read models as matched beside cost that no record explains", () => {
    expect(read({ match: differs(), causes: causes({ status: "unexplained", unexplainedMicroUsd: "10",
      agents: [{ agentId: "a", models: [model("m", "47", "47")], otherMicroUsd: "10" }] }) }).slice(-1)).toEqual(["Model by model: not known"]);
  });

  it("does not read a run as covered beside the cost of a call without a known price", () => {
    expect(read({ causes: causes({ status: "expected", unpricedMicroUsd: "5" }) })[0]).toBe("Coverage unavailable");
  });

  it("gives --json only checked, known fields", () => {
    const odd = { ...detail({ match: { ...match(), note: "x\u202e" }, coverage: { ...coverage(), note: "y" }, causes: { ...causes(), note: "z" } }) };
    expect(receiptJson("r1", odd)).toEqual({ runId: "r1", receipts: true, status: "shown", coverage: coverage(), match: match(), causes: causes() });
    expect(receiptJson("r1", detail({ match: uncompared("pending") }))).toMatchObject({ match: uncompared("pending"), causes: null });
    const hostile = [{ ...uncompared("pending").agents[0], agentId: "a\u001b[2J" }];
    for (const o of [{ agents: hostile }, { runRecordedMicroUsd: "5" }, { settledMicroUsd: "999" }]) {
      expect(receiptJson("r1", detail({ match: uncompared("pending", o) })), JSON.stringify(o)).toMatchObject({ match: null, causes: null });
    }
    expect(receiptJson("r1", detail({ ...gap, causes: causes({ agents: [{ agentId: "a", models: [model("m", "47", "47")], otherMicroUsd: "10" }] }) }))).toMatchObject({ causes: { status: "none", modelStatus: "matched" } });
  });

  it("shows the listed runs of a session, never a session total", () => {
    const job = (pending: number, cancelled: number, calls: number, totalMicroUsd: string) => ({ pending, cancelled, settled: { calls, totalMicroUsd } });
    const session = (o: object = {}, jobs: object[] = [job(0, 1, 1, "40"), job(0, 0, 1, "7")]) => ({ workSessionUsage: { closed: true, jobs, coverage: { version: "work-session-coverage.v1", listedRuns: 2,
      listedSettledMicroUsd: "47", heldCalls: 3, pending: 0, unpricedCalls: 0, toolCharges: 0, outsideMicroUsd: "0", listedRunsCovered: true, ...o } } });
    expect(sessionCoverageLines(session())).toEqual(["Listed runs only: 2 · no session total", "Settled on listed runs: USD 0.000047", "Listed runs covered"]);
    expect(sessionCoverageLines(session({ listedRunsCovered: false, pending: 1, outsideMicroUsd: null }, [job(1, 0, 1, "40"), job(0, 0, 1, "7")])).slice(2))
      .toEqual(["Listed runs not covered", "  Open holds (no amount yet): 1", "  Cost outside receipts: not known yet"]);
    expect(sessionCoverageLines(session({ outsideMicroUsd: "1" }))).toEqual(["Coverage unavailable"]);
    expect(sessionCoverageLines({ workSessionUsage: { coverage: null } })).toEqual(["Coverage unavailable"]);
    expect(sessionCoverageLines({ workSessionUsage: {} })).toEqual([]);
    // Runs can still be added to an open session, so it is never covered.
    expect(sessionCoverageLines({ workSessionUsage: { ...session().workSessionUsage, closed: false } })).toEqual(["Coverage unavailable"]);
    // It must be the sum of the runs listed beside it.
    for (const o of [{ listedRuns: 5 }, { listedSettledMicroUsd: "48" }, { heldCalls: 4 }, { listedRunsCovered: false, pending: 1, outsideMicroUsd: null }]) {
      expect(sessionCoverageLines(session(o)), JSON.stringify(o)).toEqual(["Coverage unavailable"]);
    }
    expect(sessionCoverageLines(session({ listedRunsCovered: false, pending: 1 }, [job(1, 0, 1, "40"), job(0, 0, 1, "7")]))).toEqual(["Coverage unavailable"]);
    expect(sessionCoverageJson(session({ note: "x" }))).toEqual(session().workSessionUsage.coverage);
    expect(sessionCoverageJson(session({ outsideMicroUsd: "1" }))).toBeNull();
  });

  it("speaks every language, with every amount kept", () => {
    const seen = new Set<string>();
    for (const locale of LOCALES) {
      setLocale(locale);
      const all = read({ ...gap, causes: causes({ status: "expected", toolMicroUsd: "10", agents: [{ agentId: "a", models: [model("m", "47", "47")], otherMicroUsd: "10" }] }) }).join("\n");
      expect(all).toContain("USD 0.000010");
      expect(all).not.toMatch(/\{\d\}/);
      seen.add(all);
    }
    expect(seen.size).toBe(14);
    for (const row of receiptRows) {
      expect(row).toHaveLength(14);
      for (const cell of row) expect((cell.match(/\{\d\}/g) ?? []).sort()).toEqual((row[0].match(/\{\d\}/g) ?? []).sort());
    }
  });
});
