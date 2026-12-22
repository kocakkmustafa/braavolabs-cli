import { afterEach, expect, it, vi } from "vitest";
import { policySummary, readBundlePolicy, unavailablePolicy } from "../bundle-policy";

const target = { companyId: "c_demo", agentId: "a_demo", installationId: "i_demo" };
const config = { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic", refreshToken: "never-use" };
const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" };
const manifest = JSON.stringify({ schemaVersion: "2" });
const rev = "a".repeat(64);
const connectors = [{ provider: "demo", scopes: ["read", "write"] }];
afterEach(() => vi.unstubAllGlobals());

function serve(reply: (body: any) => { status?: number; body: object; headers?: Record<string, string> }) {
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const out = reply(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200, headers: out.headers ?? headers });
  });
  vi.stubGlobal("fetch", send);
  return send;
}

it("asks the platform per tool with ids only and reports a restriction, never a grant", async () => {
  const send = serve(b => ({ body: { toolName: b.toolName, effective: b.toolName.endsWith("write") ? "deny" : "require-approval", previewOnly: true, revision: rev } }));
  const policy = await readBundlePolicy(config as any, manifest, target, connectors);
  expect(policy).toMatchObject({ status: "available", authorized: false, unchecked: 0 });
  expect(policy.tools.map(t => [t.toolName, t.effective])).toEqual([
    ["mcp_demo_read", "require-approval"], ["mcp_demo_write", "deny"]]);
  expect(String(send.mock.calls[0][0])).toBe("https://braavolabs.com/api/v1/export/c_demo/micro-app/policy");
  const body = JSON.parse(String(send.mock.calls[0][1].body));
  expect(Object.keys(body).sort()).toEqual(["agentId", "installationId", "manifest", "toolName"]);
  expect(policySummary(policy, false)).toContain("demo · write · Blocked");
});

it.each([
  ["a grant-like verdict", { body: { toolName: "mcp_demo_read", effective: "allow", previewOnly: true, revision: rev } }],
  ["a different tool", { body: { toolName: "mcp_demo_other", effective: "deny", previewOnly: true, revision: rev } }],
  ["an extra field", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, revision: rev, accountId: "u" } }],
  ["a non preview answer", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: false, revision: rev } }],
  ["an answer without a revision", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true } }],
  ["an open verdict with no authority behind it", { body: { toolName: "mcp_demo_read", effective: "require-approval", previewOnly: true, revision: null } }],
  ["a malformed revision", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, revision: "A".repeat(64) } }],
  ["an error", { status: 403, body: {} }],
  ["a cacheable answer", { body: { toolName: "mcp_demo_read", effective: "deny", previewOnly: true, revision: rev }, headers: { "Content-Type": "application/json" } }],
])("fails closed on %s", async (_name, out) => {
  serve(() => out as any);
  await expect(readBundlePolicy(config as any, manifest, target, connectors)).resolves.toEqual(unavailablePolicy(2));
});

it("never sends a credential to another host and skips tools the platform cannot name", async () => {
  const send = serve(b => ({ body: { toolName: b.toolName, effective: "deny", previewOnly: true, revision: rev } }));
  await expect(readBundlePolicy({ ...config, apiUrl: "https://evil.example/api/v1" } as any, manifest, target, connectors))
    .resolves.toEqual(unavailablePolicy(2));
  const odd = await readBundlePolicy(config as any, manifest, target, [{ provider: "a_b", scopes: ["x"] }, { provider: "demo", scopes: ["read"] }]);
  expect(odd).toMatchObject({ status: "available", unchecked: 1 });
  expect(send).toHaveBeenCalledTimes(1);
});

it("rejects unsafe ids before any request", async () => {
  const send = serve(() => ({ body: {} }));
  await expect(readBundlePolicy(config as any, manifest, { ...target, companyId: "../x" }, connectors)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

// The same answers must give the same revision in the CLI and the desktop app: this value stands in both test files.
const GOLDEN = "d01aed5bf99da0707f2b5d03bd737ee6f2d9735662e0fcc9cd1bdc459c229359";
const answers = (over: Record<string, string | null> = {}) => (b: any) => ({ body: {
  toolName: b.toolName, effective: b.toolName.endsWith("write") ? "deny" : "require-approval", previewOnly: true,
  revision: b.toolName in over ? over[b.toolName] : b.toolName.endsWith("write") ? null : rev } });

it("pins the answer to one revision and says when it changed", async () => {
  serve(answers());
  const first = await readBundlePolicy(config as any, manifest, target, connectors);
  expect(first).toMatchObject({ status: "available", revision: GOLDEN, tools: [{ revision: rev }, { revision: null }] });
  expect(policySummary(first, false)).toContain("Policy revision " + GOLDEN);
  await expect(readBundlePolicy(config as any, manifest, target, connectors, GOLDEN)).resolves.toEqual(first);
  const other = "b".repeat(64);
  const changed = await readBundlePolicy(config as any, manifest, target, connectors, other);
  expect(changed).toEqual({ source: "platform", status: "changed", tools: [], unchecked: 2, expected: other, revision: GOLDEN, authorized: false });
  expect(policySummary(changed, false)).toBe(`The shared policy changed. Expected revision ${other}, current revision ${GOLDEN}. Read it again before you rely on it.`);
});

it("refuses answers that moved while the package was read", async () => {
  let count = 0;
  serve(b => answers(++count > 2 ? { mcp_demo_read: "b".repeat(64) } : {})(b));
  await expect(readBundlePolicy(config as any, manifest, target, connectors)).resolves.toEqual(unavailablePolicy(2));
  expect(count).toBe(4);
});
