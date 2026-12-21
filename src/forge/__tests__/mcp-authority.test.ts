import { afterEach, expect, it, vi } from "vitest";
import { readRestrictions } from "../mcp-authority";

const scope = {
  tenantId: "t_demo",
  accountId: "u_demo",
  companyId: "c_demo",
  agentId: "a_demo",
  installationId: "i_demo",
  toolName: "mcp_demo_read",
};
const snapshot = {
  version: "mcp-authority.v1",
  ...scope,
  authorizationRevision: "a".repeat(64),
  baseline: "require-approval",
  effective: "require-approval",
};
const config = { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic", refreshToken: "never-use" };
const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" };
function stub(body: string, status = 200) {
  const send = vi.fn(async () => new Response(body, { status, headers }));
  vi.stubGlobal("fetch", send);
  return send;
}
afterEach(() => vi.unstubAllGlobals());

it.each([
  ...Object.keys(snapshot).map((key) => ({ [key]: undefined })),
  ...Object.keys(scope).map((key) => ({ [key]: "other" })),
  { toolName: "mcp_demo_read_all" },
  { version: "mcp-authority.v2" },
  { baseline: "inherit" },
  { effective: "allow" },
  { effective: "inherit" },
  { baseline: "deny", effective: "require-approval" },
  { authorizationRevision: "a".repeat(63) },
  { authorizationRevision: "A".repeat(64) },
  { granted: true },
  { endpoint: "private" },
  { credentials: "private" },
])("withholds missing, inconsistent and unrelated fields %#", async (patch) => {
  const send = stub(JSON.stringify({ ...snapshot, ...patch }));
  await expect(readRestrictions(config, scope)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([301, 307, 400, 401, 404, 503])("never refreshes or replays a failed %i read", async (status) => {
  const send = stub(JSON.stringify(snapshot), status);
  await expect(readRestrictions(config, scope)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it("rejects malformed, oversized or ambiguous JSON", async () => {
  const text = JSON.stringify(snapshot);
  for (const bad of ["{", " ".repeat(4096) + text, '{"effect\\u0069ve":"deny",' + text.slice(1)]) {
    stub(bad);
    await expect(readRestrictions(config, scope)).rejects.toThrow();
  }
});

it("refuses other API roots even with custom-host consent", async () => {
  const send = stub(JSON.stringify(snapshot));
  for (const apiUrl of ["http://localhost", config.apiUrl + "/other", "https://example.org/api/v1"]) {
    await expect(readRestrictions({ ...config, apiUrl, allowCustomHost: true }, scope)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it.each<Record<string, string>>([
  { "Cache-Control": 'public, ext="x, private, no-store, y"' },
  { "Cache-Control": "private, no-store, public" },
  { Age: "120" },
  { Age: "invalid" },
])("refuses ambiguous cache directives and aged responses %#", async (extra) => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(snapshot), { headers: { ...headers, ...extra } }));
  await expect(readRestrictions(config, scope)).rejects.toThrow();
});
