import { expect, it } from "vitest";
import { permissionReport, permissionSummary } from "../permission-contract";

const item = { name: "demo", version: "1.0.0", permissions: ["mail:read"] };
const bundle = {
  schemaVersion: "2", name: "Hidden", version: "2.0.0", description: null, syntheticDataRef: null,
  skillRequests: [item], pluginRequests: [item], connectorRequests: [{ provider: "demo", scopes: ["mail:read"] }],
  agents: [{ handle: "demo", name: "Hidden", role: "writer", model: "local", maxTokens: 10, toolNames: ["list"] }],
  pipelines: [],
};
const scope = { kind: "skill", target: "demo", version: "1.0.0", permissions: ["mail:read"] };
const review = { contract: "g28.v1", previous: [{ ...scope, permissions: ["old"] },
  { ...scope, kind: "plugin", version: "0.9.0" }, { kind: "connector", target: "removed", permissions: ["read"] }],
  denied: [scope] };

it("derives scope and changes from each exact declaration without transferring denials", () => {
  const report = permissionReport(JSON.stringify(bundle), JSON.stringify(review));
  expect(report).toMatchObject({ installation: "disabled", verifiedGrant: "missing", authorized: false,
    scopes: [{ ...scope, denied: ["mail:read"], change: "changed", removed: ["old"] },
      { kind: "plugin", change: "changed", denied: [] }, { kind: "connector", change: "added", denied: [] },
      { kind: "agent", permissions: ["list"], denied: [] }], removedScopes: [review.previous[2]] });
  const summary = permissionSummary(report, false);
  expect(summary).toContain("Locally denied · mail:read");
  expect(summary).toContain("Removed · Connector · removed");
  expect(summary).not.toContain("Hidden");
  const changed = { ...bundle, skillRequests: [{ ...item, permissions: ["mail:write"] }] };
  const next = permissionSummary(permissionReport(JSON.stringify(changed), JSON.stringify(review)), true);
  expect(next).toContain("mail:write");
  expect(next).not.toContain("Yerel ret");
});

it("distinguishes missing evidence and legacy access", () => {
  const report = permissionReport(JSON.stringify(bundle));
  expect(permissionSummary(report, false)).toContain("denials unknown");
  expect(report).toMatchObject({ localReview: false, verifiedGrant: "missing" });
  expect(permissionReport(JSON.stringify({ ...bundle, schemaVersion: "1", skillRequests: undefined,
    pluginRequests: undefined }))).toEqual({ schemaVersion: "1", authorized: false, access: "unknown" });
});

it.each([{ mode: "allow" }, { granted: true }, { issuer: "self" }, { duration: "always" },
  { denied: [{ ...scope, target: "token-demo" }] }, { denied: [scope, scope] }, { denied: [{ ...scope, permissions: ["*"] }] }])
("rejects invalid review %#", patch => {
  expect(() => permissionReport(JSON.stringify(bundle), JSON.stringify({ ...review, ...patch }))).toThrow();
});

it("rejects duplicate keys, oversized files and embedded decisions", () => {
  for (const input of ['{"name":"dup",' + JSON.stringify(bundle).slice(1), " ".repeat(262145),
    JSON.stringify({ ...bundle, mode: "allow" })]) expect(() => permissionReport(input)).toThrow();
});

it("keeps version-mismatched denials separate and exposes newly requested permissions", () => {
  const text = permissionSummary(permissionReport(JSON.stringify(bundle), JSON.stringify({
    ...review, denied: [{ ...scope, version: "0.8.0" }],
  })), false);
  expect(text).toContain("Unmatched denial · Skill · demo@0.8.0");
  expect(text).not.toContain("Locally denied");
  expect(text).toContain("Previous version · 0.9.0");
  expect(text).toContain("Added · mail:read");
});

it("supports 200 combined rows and legitimate token counters", () => {
  const previous = Array.from({ length: 200 }, (_, i) => ({ ...scope, target: "item" + i }));
  const data = JSON.stringify({ ...bundle, name: "Token counter", pluginRequests: [{ ...item, name: "token_counter" }] });
  expect(permissionSummary(permissionReport(data, JSON.stringify({ ...review, previous })), false)).toContain("token_counter");
});
