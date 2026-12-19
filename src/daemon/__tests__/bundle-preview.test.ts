import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewBundle } from "../bundle-preview";

// Synthetic bundle from EK3-06 #642. No permission policy is inferred.
const skill = { name: "summary", version: "1.0.0", permissions: ["items:read"] };
const agent = { handle: "agent-1", name: "Reporter", role: "writer", model: "local", maxTokens: 256, toolNames: ["list"] };
const connector = { provider: "demo", scopes: ["items:read"] };
const bundle = {
  schemaVersion: "2", name: "Example", description: null, version: "1.0.0", syntheticDataRef: null,
  agents: [agent], pipelines: [], connectorRequests: [connector], skillRequests: [skill], pluginRequests: [],
};
const pipeline = { name: "P", trigger: "MANUAL", pipelineType: "SEQUENTIAL", maxDelegationDepth: 1, stepNames: [] };
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function preview(input: unknown) {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  dirs.push(root);
  writeFileSync(join(root, "manifest.json"), typeof input === "string" ? input : JSON.stringify(input));
  return previewBundle(root);
}

it("keeps the exact v2 groups and returns only unknown access for v1", () => {
  expect(preview(bundle)).toMatchObject({ schemaVersion: "2", access: "requested", authorized: false,
    skillRequests: [skill], pluginRequests: [], connectorRequests: [connector],
    agents: [{ handle: "agent-1", toolNames: ["list"] }] });
  const legacy = { ...bundle, schemaVersion: "1", skillRequests: undefined, pluginRequests: undefined };
  expect(preview(legacy)).toEqual({ schemaVersion: "1", access: "unknown", authorized: false });
  expect(() => preview({ ...legacy, schemaVersion: "2" })).toThrow();
});

it.each([
  { schemaVersion: "1" }, { schemaVersion: "3" }, { schemaVersion: 2 },
  { skillRequests: undefined }, { connectorRequests: undefined }, { pluginRequests: undefined },
  { granted: true }, { skillRequests: [{ ...skill, approved: true }] },
  { skillRequests: [{ ...skill, permissions: [] }] }, { skillRequests: [{ ...skill, permissions: ["*"] }] },
  { pluginRequests: [{ ...skill, permissions: ["read", "READ"] }] },
  { skillRequests: [{ ...skill, version: "latest" }] }, { skillRequests: [{ ...skill, name: "api-key" }] },
  { skillRequests: [skill, { ...skill, name: "SUMMARY" }] },
  { connectorRequests: [{ ...connector, scopes: [] }] }, { connectorRequests: [connector, connector] },
  { agents: [{ ...agent, grant: true }] }, { agents: [agent, agent] },
  { agents: [{ ...agent, toolNames: ["list", "LIST"] }] },
  { agents: [{ ...agent, toolNames: ["prefixsk_test_demo"] }] },
  { agents: [{ ...agent, toolNames: ["Ac" + "a".repeat(24)] }] },
  { description: "?key=demo" }, { description: "&signature=demo" },
  { name: "token=private" }, { description: "fake\u001b[2J" }, { description: "\u202efake" },
  { agents: [{ ...agent, role: "token=private" }] }, { agents: [{ ...agent, name: "token=private" }] },
  { agents: [{ ...agent, model: "token=private" }] }, { pipelines: [{ ...pipeline, stepNames: ["token=private"] }] },
  { pipelines: [{ ...pipeline, pipelineType: "HIERARCHICAL", managerAgentHandle: "absent" }] },
  { connectorRequests: [{ ...connector, scopes: ["ghp_abc"] }] }, { syntheticDataRef: "secret" },
])("rejects malformed or unsafe declarations %#", patch => {
  expect(() => preview({ ...bundle, ...patch })).toThrow();
});

it("rejects duplicate decoded keys, prototype fields and excessive nesting", () => {
  const raw = JSON.stringify(bundle);
  for (const prefix of ['"skillRequ\\u0065sts":[],', '"__proto__":{},', '"constructor":{},']) {
    expect(() => preview("{" + prefix + raw.slice(1))).toThrow();
  }
  expect(() => preview(raw.replace('"permissions":', '"permissions":["write"],"permissions":'))).toThrow();
  expect(() => preview("[".repeat(5000) + "]".repeat(5000))).toThrow();
});

it("keeps the last allowed request and refuses overflow instead of truncating", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => "read:" + i);
  const limit = { ...bundle, agents: [{ ...agent, toolNames: ids(100) }],
    skillRequests: ids(50).map(name => ({ ...skill, name, permissions: ids(50) })) };
  expect(preview(limit)).toMatchObject({ agents: [{ handle: agent.handle, toolNames: ids(100) }], skillRequests: limit.skillRequests });
  expect(() => preview({ ...limit, agents: [{ ...agent, toolNames: ids(101) }] })).toThrow();
  expect(() => preview({ ...limit, pluginRequests: [...limit.skillRequests, skill] })).toThrow();
  expect(() => preview({ ...limit, connectorRequests: [{ ...connector, scopes: ids(51) }] })).toThrow();
  expect(() => preview(JSON.stringify(bundle) + " ".repeat(256 * 1024))).toThrow();
});

it("does not follow linked manifests", () => {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  dirs.push(root);
  writeFileSync(join(root, "source"), JSON.stringify(bundle));
  symlinkSync(join(root, "source"), join(root, "manifest.json"));
  expect(() => previewBundle(root)).toThrow();
});
