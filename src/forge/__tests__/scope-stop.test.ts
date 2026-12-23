import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogue, LOCALES, setLocale } from "../locale";
import { scopeStopRows } from "../locale-scope-stop";
import { describeAction, engageStop, latchText, listStops, parseStopArgs, readLatches, releaseResultText, releaseStop, stopResultText } from "../scope-stop";

const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() } as any;
const answer = (body: unknown, status = 200) =>
  vi.fn(async (_url: string, _init?: any) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const latch = (o: object = {}) => ({
  id: "l1", scope: "company", targetId: "cmp_1", targetName: "Acme", reason: "budget", engagedBy: "u1", engagedByName: "Kim", engagedAt: "2026-12-23T08:00:00.000Z", ...o,
});
afterEach(() => { setLocale("en"); });

describe("stop-all arguments", () => {
  it("reads the documented calls", () => {
    expect(parseStopArgs([])).toEqual({ kind: "list" });
    expect(parseStopArgs(["list"])).toEqual({ kind: "list" });
    expect(parseStopArgs(["team"])).toEqual({ kind: "stop", target: { scope: "tenant" } });
    expect(parseStopArgs(["company", "c"])).toEqual({ kind: "stop", target: { scope: "company", id: "c" } });
    expect(parseStopArgs(["release", "agent", "a"])).toEqual({ kind: "release", target: { scope: "agent", id: "a" } });
  });
  it.each([["release"], ["company"], ["agent"], ["team", "x"], ["list", "x"], ["company", "a", "b"], ["tenant"], ["cmp_1"], ["company", "x".repeat(65)]])(
    "refuses %s %s", (...args) => { expect(parseStopArgs(args.filter((a): a is string => typeof a === "string"))).toBeUndefined(); });
  it("names every scope in words", () => {
    expect(describeAction({ kind: "stop", target: { scope: "tenant" } })).toContain("whole team");
    expect(describeAction({ kind: "stop", target: { scope: "company", id: "c9" } })).toContain("company c9");
    expect(describeAction({ kind: "release", target: { scope: "agent", id: "a9" } })).toContain("agent a9");
  });
});

describe("present state", () => {
  it("shows what is stopped, by whom and since when", async () => {
    const fetchImpl = answer({ latches: [latch(), latch({ id: "l2", scope: "tenant", targetId: "t", targetName: null, reason: null, engagedByName: null })] });
    const got = await listStops({ cfg, fetchImpl });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://braavolabs.com/api/v1/governance/scope-stop");
    expect(latchText(got[0]!)).toMatch(/^Stopped: company Acme \(cmp_1\)\n {2}by Kim, since Dec 23, 2026.*UTC\n {2}Reason: budget$/);
    expect(latchText(got[1]!)).toMatch(/^Stopped: the whole team\n {2}by u1, since .*UTC$/);
  });
  it("keeps names from writing to the terminal", () => {
    expect(latchText(readLatches({ latches: [latch({ targetName: "A\u001b[2J‮B", reason: "x\ny" })] })[0]!)).not.toMatch(/[\u001b‮]|x\ny/);
  });
  it.each([[{}], [null], [{ latches: {} }], [{ latches: [latch(), null] }], [{ latches: [latch({ scope: "galaxy" })] }], [{ latches: [latch({ engagedAt: 5 })] }]])(
    "says unknown, never nothing, for the unreadable answer %j", async (body) => {
      await expect(listStops({ cfg, fetchImpl: answer(body) })).rejects.toThrow(/unknown.*does not mean/i);
    });
  it("says unknown when the server fails or cannot be reached", async () => {
    await expect(listStops({ cfg, fetchImpl: answer({ error: "down" }, 500) })).rejects.toThrow(/unknown/);
    await expect(listStops({ cfg, fetchImpl: vi.fn(async () => { throw new TypeError("offline"); }) })).rejects.toThrow(/unknown/);
  });
  it("says that the server does not offer it on 404", async () => {
    await expect(listStops({ cfg, fetchImpl: answer({ error: "Not found" }, 404) })).rejects.toMatchObject({ status: 404, message: "This server does not offer the global Stop." });
  });
});

describe("stop and release", () => {
  const done = { success: false, scope: "company", latchId: "l1", stopped: ["r1", "r2"], ended: [], failed: ["r3"] };
  it("sends the scope once and reports the runs that could not be cancelled", async () => {
    const fetchImpl = answer(done);
    const result = await engageStop({ cfg, fetchImpl }, { scope: "company", id: "cmp_1" }, "budget");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0]![1].body)).toEqual({ scope: "company", id: "cmp_1", reason: "budget" });
    expect(stopResultText(result)).toMatch(/The stop is on[\s\S]*Runs cancelled: 2[\s\S]*could not be cancelled: 1/);
    expect(stopResultText({ ...result, failed: [] })).not.toContain("could not");
  });
  it("releases without a reason and tells an empty release apart", async () => {
    const fetchImpl = answer({ success: true, scope: "tenant", released: ["l1"] });
    expect(releaseResultText(await releaseStop({ cfg, fetchImpl }, { scope: "tenant" }))).toMatch(/^Released/);
    expect(fetchImpl.mock.calls[0]![0]).toMatch(/\/governance\/scope-stop\/release$/);
    expect(JSON.parse(fetchImpl.mock.calls[0]![1].body)).toEqual({ scope: "tenant" });
    expect(releaseResultText([])).toMatch(/^Nothing was stopped/);
  });
  it.each([[403, "Insufficient permissions"], [409, "x"]])("passes the refusal %i on as it is", async (status, error) => {
    await expect(engageStop({ cfg, fetchImpl: answer({ error }, status) }, { scope: "company", id: "c" })).rejects.toMatchObject({ status, message: error });
    await expect(releaseStop({ cfg, fetchImpl: answer({ error }, status) }, { scope: "company", id: "c" })).rejects.toMatchObject({ status, message: error });
  });
  it("says that the server does not offer it when the team cannot be found", async () => {
    await expect(engageStop({ cfg, fetchImpl: answer({ error: "Not found" }, 404) }, { scope: "tenant" })).rejects.toMatchObject({ status: 404, message: "This server does not offer the global Stop." });
  });
  it.each(["Not found", "Company not found", "Agent not found"])("has one wording for a company or an agent when the server answers 404 (%s)", async (error) => {
    const expected = { status: 404, message: "This server does not offer the global Stop, or it does not know this company or agent." };
    for (const scope of ["company", "agent"] as const) {
      await expect(engageStop({ cfg, fetchImpl: answer({ error }, 404) }, { scope, id: "x" })).rejects.toMatchObject(expected);
      await expect(releaseStop({ cfg, fetchImpl: answer({ error }, 404) }, { scope, id: "x" })).rejects.toMatchObject(expected);
    }
  });
  it("an untrusted host is refused as such, before anything is sent", async () => {
    const fetchImpl = answer({}); const d = { cfg: { ...cfg, apiUrl: "https://elsewhere.example/api/v1" }, fetchImpl };
    for (const call of [() => listStops(d), () => engageStop(d, { scope: "tenant" }), () => releaseStop(d, { scope: "tenant" })]) {
      await expect(call()).rejects.toMatchObject({ name: "UntrustedHostError" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("never reports success or failure without a clear answer", async () => {
    for (const fetchImpl of [answer({}), answer({ ...done, scope: "tenant" }), answer({ ...done, failed: "r3" }), answer({ error: "x" }, 500), answer({ error: "x" }, 408), vi.fn(async () => { throw new TypeError("cut"); })]) {
      await expect(engageStop({ cfg, fetchImpl }, { scope: "company", id: "c" })).rejects.toThrow(/may or may not/);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    for (const body of [{}, { success: false, scope: "tenant", released: [] }, { success: true, scope: "agent", released: [] }, { success: true, scope: "tenant" }]) {
      await expect(releaseStop({ cfg, fetchImpl: answer(body) }, { scope: "tenant" })).rejects.toThrow(/may or may not/);
    }
  });
});

it("has every text in all fourteen languages with the same placeholders", () => {
  for (const row of scopeStopRows) {
    expect(row, row[0]).toHaveLength(LOCALES.length);
    const marks = (s: string) => (s.match(/\{\d\}/g) ?? []).sort().join();
    for (const locale of LOCALES) {
      const text = catalogue[locale][row[0]!];
      expect(text, `${locale}: ${row[0]}`).toBeTruthy();
      expect(marks(text!), `${locale}: ${row[0]}`).toBe(marks(row[0]!));
      if (locale !== "en") expect(text, `${locale}: ${row[0]}`).not.toBe(row[0]);
    }
  }
});
