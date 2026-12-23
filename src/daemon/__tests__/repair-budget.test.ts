import { describe, expect, it, vi } from "vitest";
import { platformBudget, type OwnReports } from "../repair-budget";

const claims = Buffer.from(JSON.stringify({ tenantId: "t1", userId: "u1" })).toString("base64url");
const cfg = { apiUrl: "https://api.braavolabs.com/api/v1", token: `h.${claims}.s` } as never;
const signal = () => new AbortController().signal;
const line = (limitUsd: unknown, spentUsd: unknown = "0.000000", limitReadable: unknown = true) => ({ limitReadable, limitUsd, spentUsd });
const ledger = (over: Record<string, unknown> = {}) => ({
  version: "budget-ledger-v1", month: "2026-12", company: line(25.5, "1.250001"), tenant: line(null, "3.000000"), unknownCostCalls: 0, ...over,
});
const view = (over: Record<string, unknown> = {}, inside: Record<string, unknown> = {}) => ({ companyId: "c1", unpricedRunCount: 0, ledger: ledger(inside), ...over });

function source(body: unknown, options: { status?: number; agent?: unknown; agentId?: string; own?: OwnReports; cfg?: never } = {}) {
  const fetchImpl = vi.fn(async (url: string, _init?: { method?: string }) => {
    const answer = url.includes("/agents/") ? options.agent : body;
    const status = options.status ?? 200;
    return { ok: status < 400, status, statusText: "", url, json: async () => answer, text: async () => JSON.stringify(answer) };
  });
  return { fetchImpl, read: platformBudget({ cfg: options.cfg ?? cfg, fetchImpl, companyId: "c1", agentId: options.agentId, own: options.own }) };
}
const refused = (read: (s: AbortSignal) => Promise<unknown>) => expect(read(signal())).rejects.toThrow("Company budget could not be read");

describe("budgets from the platform", () => {
  it("reads the company and tenant limits with one GET, again on every call", async () => {
    const { read, fetchImpl } = source(view({}, { tenant: line(100, "3.000000") }));
    expect(await read(signal())).toEqual({ companyId: "c1", month: "2026-12", limitMicroUsd: 25_500_000, spentMicroUsd: 1_250_001, reportedMicroUsd: 0,
      others: [{ key: "tenant:t1", limitMicroUsd: 100_000_000, spentMicroUsd: 3_000_000, reportedMicroUsd: 0 }] });
    await read(signal());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.braavolabs.com/api/v1/companies/c1/budget/projects");
    expect(fetchImpl.mock.calls[0][1]?.method).toBe("GET");
  });

  it("no budget is null, zero is zero, cents are exact", async () => {
    expect(await source(view({}, { company: line(null) })).read(signal())).toMatchObject({ limitMicroUsd: null });
    expect(await source(view({}, { company: line(0) })).read(signal())).toMatchObject({ limitMicroUsd: 0, spentMicroUsd: 0 });
    expect(await source(view({}, { company: line(0.29) })).read(signal())).toMatchObject({ limitMicroUsd: 290_000 });
  });

  it("unknown spend stops the repair only while a limit is set", async () => {
    const none = { company: line(null), unknownCostCalls: 2 };
    expect(await source(view({ unpricedRunCount: 1 }, none)).read(signal())).toMatchObject({ limitMicroUsd: null });
    await refused(source(view({}, { ...none, tenant: line(5) })).read);
    await refused(source(view({}, { unknownCostCalls: 1 })).read);
    await refused(source(view({ unpricedRunCount: 1 })).read);
  });

  it.each([
    ["another company", { companyId: "c2" }, {}],
    ["no ledger (an older platform)", { ledger: undefined }, {}],
    ["a ledger the platform could not read", { ledger: null }, {}],
    ["no count of runs without a cost", { unpricedRunCount: undefined }, {}],
    ["another version", {}, { version: "budget-ledger-v2" }],
    ["a stored limit that does not parse", {}, { company: line(null, "0.000000", false) }],
    ["a stored tenant limit that does not parse", {}, { tenant: line(null, "0.000000", false) }],
    ["no tenant line", {}, { tenant: undefined }],
    ["no limit field", {}, { company: { limitReadable: true, spentUsd: "0" } }],
    ["bad limit", {}, { company: line(-1) }],
    ["limit as text", {}, { company: line("5") }],
    ["fractional cent", {}, { company: line(1.005) }],
    ["bad month", {}, { month: "2026-13" }],
    ["month as list", {}, { month: ["2026-12"] }],
    ["negative total", {}, { company: line(5, "-1.000000") }],
    ["no total", {}, { company: line(5, null) }],
    ["unknown calls as text", {}, { unknownCostCalls: "0" }],
  ])("refuses %s", async (_name, over, inside) => refused(source(view(over, inside)).read));

  it.each([401, 403, 404, 500])("refuses HTTP %s", async status => refused(source({ error: "private" }, { status }).read));

  it("a tenant limit needs a readable account; without a limit it does not matter", async () => {
    const odd = { apiUrl: "https://api.braavolabs.com/api/v1", token: "synthetic" } as never;
    await refused(source(view({}, { tenant: line(5) }), { cfg: odd }).read);
    expect((await source(view(), { cfg: odd }).read(signal())).others).toEqual([]);
  });

  it("the agent's limit and month count beside the others", async () => {
    const agent = (l: unknown, over = {}) => ({ agentId: "a1", agent: { agentId: "a1", companyId: "c1", ledger: ledger({ agent: l }), ...over } });
    const good = source(view(), agent(line(5, "2.000000")));
    expect((await good.read(signal())).others?.[1]).toEqual({ key: "agent:a1", limitMicroUsd: 5_000_000, spentMicroUsd: 2_000_000 });
    expect(good.fetchImpl.mock.calls[1][0]).toBe("https://api.braavolabs.com/api/v1/agents/a1/budget");
    await refused(source(view(), agent(line(null, "0", false))).read);
    await refused(source(view(), agent(undefined)).read);
    await refused(source(view(), agent(line(5), { companyId: "c2" })).read);
    await refused(source(view(), agent(line(5), { agentId: "a2" })).read);
    await refused(source(view(), agent(line(5), { ledger: ledger({ month: "2026-11", agent: line(5) }) })).read);
    await refused(source(view({}, { company: line(null) }), agent(line(5), { ledger: ledger({ unknownCostCalls: 1, agent: line(5) }) })).read);
  });

  it("asks what this computer reported before the platform, for the platform's month", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-31T23:59:59Z"), toFake: ["Date"] });
    try {
      const own = vi.fn((month: string) => (month === "2027-01" ? { company: 1, tenant: 2 } : { company: 700, tenant: 900 }));
      const s = source(view(), { own });
      s.fetchImpl.mockImplementationOnce(async url => {
        expect(own).toHaveBeenCalledTimes(2);
        return { ok: true, status: 200, statusText: "", url, json: async () => view({}, { month: "2027-01" }), text: async () => "" } as never;
      });
      expect(await s.read(signal())).toMatchObject({ reportedMicroUsd: 1, others: [{ reportedMicroUsd: 2 }] });
      expect(await s.read(signal())).toMatchObject({ reportedMicroUsd: 700, others: [{ reportedMicroUsd: 900 }] });
    } finally { vi.useRealTimers(); }
  });

  it("rejects ids that could change the path", () => {
    for (const companyId of ["", "../x", "a/b", "a?b"]) expect(() => platformBudget({ cfg, companyId })).toThrow("Invalid repair budget source");
    expect(() => platformBudget({ cfg, companyId: "c1", agentId: "a/b" })).toThrow();
  });
});
