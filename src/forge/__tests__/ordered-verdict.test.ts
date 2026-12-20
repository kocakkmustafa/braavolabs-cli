import { afterEach, expect, it, vi } from "vitest";
import { enforceOrderedVerdict, readOrderedVerdict } from "../ordered-verdict";

const scope = {
  tenantId: "t_demo",
  accountId: "u_demo",
  companyId: "c_demo",
  agentId: "a_demo",
  installationId: "i_demo",
  toolName: "mcp_demo_read",
};
const auth = "a".repeat(64);
const verdict = {
  version: "ordered-verdict.v1",
  ...scope,
  authorizationRevision: auth,
  policyRevision: "7",
  effect: "require-approval",
};
const restriction = {
  version: "mcp-authority.v1",
  ...scope,
  authorizationRevision: auth,
  baseline: "require-approval",
  effective: "require-approval",
};
const config = { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic", refreshToken: "never-use" };
const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" };
afterEach(() => vi.unstubAllGlobals());

// Serves the ordered reads and the restriction read in call order.
function serve(orders: object[], snap: object = restriction) {
  const queue = [...orders];
  const send = vi.fn(async (url: string) => {
    const body = url.includes("/tool-authority/ordered?") ? (queue.shift() ?? verdict) : snap;
    return new Response(JSON.stringify(body), { headers });
  });
  vi.stubGlobal("fetch", send);
  return send;
}

it("reports the server verdict with both revisions and never as a grant", async () => {
  const send = serve([verdict, verdict]);
  await expect(readOrderedVerdict(config, scope)).resolves.toEqual({
    version: "ordered-verdict.v1",
    toolName: scope.toolName,
    baseline: "require-approval",
    effective: "require-approval",
    authorizationRevision: auth,
    policyRevision: "7",
    authorized: false,
  });
  // ordered, restriction twice, ordered
  expect(send).toHaveBeenCalledTimes(4);
  expect(String(send.mock.calls[0][0])).toBe(
    "https://braavolabs.com/api/v1/marketplace/tool-authority/ordered?companyId=c_demo&agentId=a_demo&installationId=i_demo&toolName=mcp_demo_read",
  );
});

it.each([{ policyRevision: "8" }, { authorizationRevision: "b".repeat(64) }, { effect: "deny" }])(
  "refuses when the policy version or verdict moves between reads %#",
  async (patch) => {
    serve([verdict, { ...verdict, ...patch }]);
    await expect(readOrderedVerdict(config, scope)).rejects.toThrow();
  },
);

it("refuses a pinned policy version or authorization revision that is no longer current", async () => {
  serve([verdict, verdict]);
  await expect(readOrderedVerdict(config, { ...scope, expectedPolicy: "6" })).rejects.toThrow();
  serve([verdict, verdict]);
  await expect(readOrderedVerdict(config, { ...scope, expectedRevision: "c".repeat(64) })).rejects.toThrow();
  serve([verdict, verdict]);
  await expect(
    readOrderedVerdict(config, { ...scope, expectedPolicy: "7", expectedRevision: auth }),
  ).resolves.toMatchObject({ policyRevision: "7" });
});

it("refuses a verdict weaker than the restriction snapshot", async () => {
  serve([verdict, verdict], { ...restriction, baseline: "deny", effective: "deny" });
  await expect(readOrderedVerdict(config, scope)).rejects.toThrow();
  serve(
    [
      { ...verdict, effect: "deny" },
      { ...verdict, effect: "deny" },
    ],
    { ...restriction, baseline: "deny", effective: "deny" },
  );
  await expect(readOrderedVerdict(config, scope)).resolves.toMatchObject({ effective: "deny" });
});

it.each([
  { effect: "inherit" },
  { effect: "allow" },
  { policyRevision: "0" },
  { policyRevision: "07" },
  { policyRevision: 7 },
  { version: "ordered-verdict.v2" },
  { tenantId: "other" },
  { toolName: "mcp_demo_write" },
  { granted: true },
  { policyRevision: undefined },
  { authorizationRevision: "A".repeat(64) },
])("withholds malformed, unrelated or relaxing verdicts %#", async (patch) => {
  serve([{ ...verdict, ...patch }]);
  await expect(readOrderedVerdict(config, scope)).rejects.toThrow();
});

it("refuses other API roots and missing sign-in before any read", async () => {
  const send = serve([verdict, verdict]);
  await expect(readOrderedVerdict({ ...config, apiUrl: "https://example.org/api/v1" }, scope)).rejects.toThrow();
  await expect(readOrderedVerdict({ ...config, token: undefined }, scope)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("pure gate denies anything stale or malformed", () => {
  expect(enforceOrderedVerdict({}, verdict)).toBe("require-approval");
  expect(
    enforceOrderedVerdict({ policyRevision: "7", authorizationRevision: auth }, { ...verdict, effect: "deny" }),
  ).toBe("deny");
  expect(enforceOrderedVerdict({ policyRevision: "6" }, verdict)).toBe("deny");
  expect(enforceOrderedVerdict({ authorizationRevision: "b".repeat(64) }, verdict)).toBe("deny");
  for (const bad of [null, {}, { ...verdict, effect: "inherit" }, { ...verdict, extra: 1 }]) {
    expect(enforceOrderedVerdict({}, bad)).toBe("deny");
  }
});

it("refuses duplicated keys, oversized bodies, cacheable or aged responses", async () => {
  const text = JSON.stringify(verdict);
  for (const bad of [`{"effect":"deny",${text.slice(1)}`, " ".repeat(4096) + text]) {
    vi.stubGlobal("fetch", async () => new Response(bad, { headers }));
    await expect(readOrderedVerdict(config, scope)).rejects.toThrow();
  }
  for (const extra of [
    { "Cache-Control": "public, max-age=60" },
    { Age: "5" },
    { "Content-Type": "text/plain" },
  ] as Record<string, string>[]) {
    vi.stubGlobal("fetch", async () => new Response(text, { headers: { ...headers, ...extra } }));
    await expect(readOrderedVerdict(config, scope)).rejects.toThrow();
  }
});
