import { afterEach, expect, it, vi } from "vitest";
import { teamDefaults } from "../team-defaults";

afterEach(() => vi.unstubAllGlobals());

it("scopes writes to the reviewed version and verifies the server receipt", async () => {
  const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
  const initial = { tenantId: "t", companyId: "c", floor: null, revision: "initial" };
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(cfg.apiUrl + "/companies/c/team-defaults");
    if (init.method === "GET") return Response.json(initial);
    expect(init.method).toBe("PUT");
    const body = JSON.parse(String(init.body));
    expect(body.tenantId).toBe("t");
    return Response.json({ ...initial, floor: body.floor, revision: crypto.randomUUID() });
  });
  vi.stubGlobal("fetch", send);
  const call = (...args: string[]) => teamDefaults(cfg, ["t", "c", ...args]);
  await expect(call("SUPERVISED", "initial")).rejects.toThrow();
  await expect(call("AUTONOMOUS", "initial", "--confirm")).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(await call("show")).toEqual(initial);
  const saved = await call("SUPERVISED", "initial", "--confirm");
  expect(saved.floor).toBe("SUPERVISED");
  expect((await call("revoke", saved.revision, "--confirm")).floor).toBeNull();
  send.mockResolvedValueOnce(Response.json({ ...initial, tenantId: "other" }));
  await expect(call("show")).rejects.toThrow();
});
