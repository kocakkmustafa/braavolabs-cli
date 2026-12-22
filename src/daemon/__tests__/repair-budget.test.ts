import { describe, expect, it, vi } from "vitest";
import { platformBudget } from "../repair-budget";

const cfg = { apiUrl: "https://api.braavolabs.com/api/v1", token: "synthetic" } as never;
const signal = () => new AbortController().signal;
const project = (spentUsd: string | null) => ({ pipelineId: "p", name: "P", runCount: 1, spentUsd, sharePct: null, lastRunAt: null });
const view = (over: Record<string, unknown> = {}) => ({
  companyId: "c1", month: "2026-12", budget: { limitUsd: 25.5, spentUsd: 1.25 },
  totalSpentUsd: "1.250001", projects: [project("1.250001")], ...over,
});

function source(body: unknown, options: { status?: number; agents?: unknown; agentId?: string } = {}) {
  const fetchImpl = vi.fn(async (url: string, _init?: { method?: string }) => {
    const answer = url.endsWith("/agents") ? options.agents : body;
    const status = options.status ?? 200;
    return { ok: status < 400, status, statusText: "", url, json: async () => answer, text: async () => JSON.stringify(answer) };
  });
  return { fetchImpl, read: platformBudget({ cfg, fetchImpl, companyId: "c1", agentId: options.agentId }) };
}
const refused = (read: (s: AbortSignal) => Promise<unknown>) => expect(read(signal())).rejects.toThrow("Company budget could not be read");

describe("company budget from the platform", () => {
  it("reads the limit and the exact month total with one GET, again on every call", async () => {
    const { read, fetchImpl } = source(view());
    expect(await read(signal())).toEqual({ companyId: "c1", month: "2026-12", limitMicroUsd: 25_500_000, spentMicroUsd: 1_250_001 });
    await read(signal());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.braavolabs.com/api/v1/companies/c1/budget/projects");
    expect(fetchImpl.mock.calls[0][1]?.method).toBe("GET");
  });

  it("no budget is null, zero is zero, an empty month is zero spend", async () => {
    expect(await source(view({ budget: { limitUsd: null }, projects: [project(null)], totalSpentUsd: null })).read(signal())).toMatchObject({ limitMicroUsd: null });
    expect(await source(view({ budget: { limitUsd: 0 }, projects: [], totalSpentUsd: null })).read(signal())).toMatchObject({ limitMicroUsd: 0, spentMicroUsd: 0 });
    expect(await source(view({ budget: { limitUsd: 0.29 } })).read(signal())).toMatchObject({ limitMicroUsd: 290_000 });
  });

  it.each([
    ["another company", { companyId: "c2" }],
    ["no limit field", { budget: {} }],
    ["no budget", { budget: undefined }],
    ["bad limit", { budget: { limitUsd: -1 } }],
    ["fractional cent", { budget: { limitUsd: 1.005 } }],
    ["bad month", { month: "2026-13" }],
    ["month as list", { month: ["2026-12"] }],
    ["runs of unknown cost", { projects: [project("1.0"), project(null)] }],
    ["runs but no total", { totalSpentUsd: null }],
    ["cut list", { truncated: true }],
    ["negative total", { totalSpentUsd: "-1.000000" }],
    ["no list", { projects: undefined }],
  ])("refuses %s", async (_name, over) => refused(source(view(over)).read));

  it.each([401, 403, 404, 500])("refuses HTTP %s", async status => refused(source({ error: "private" }, { status }).read));

  it("agent budget: none passes, 0 turns paid calls off, anything it cannot enforce is refused", async () => {
    const agents = (monthlyBudgetUsd: unknown) => ({ agentId: "a1", agents: [{ id: "a0", monthlyBudgetUsd: "0" }, { id: "a1", monthlyBudgetUsd }] });
    expect(await source(view(), agents(null)).read(signal())).toMatchObject({ limitMicroUsd: 25_500_000 });
    expect(await source(view(), agents("0")).read(signal())).toMatchObject({ limitMicroUsd: 0 });
    await refused(source(view(), agents("5.00")).read);
    await refused(source(view(), agents(undefined)).read);
    await refused(source(view(), { agentId: "a9", agents: [] }).read);
  });

  it("rejects ids that could change the path", () => {
    for (const companyId of ["", "../x", "a/b", "a?b"]) expect(() => platformBudget({ cfg, companyId })).toThrow("Invalid repair budget source");
    expect(() => platformBudget({ cfg, companyId: "c1", agentId: "a/b" })).toThrow();
  });
});
