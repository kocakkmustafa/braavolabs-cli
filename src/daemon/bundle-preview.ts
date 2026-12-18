import { lstatSync, realpathSync } from "node:fs";
import { z } from "zod";
import { projectText } from "./project-formats";

const invalid = (): never => { throw new Error("Invalid permission manifest"); };

// JSON.parse silently keeps the last duplicate. Count decoded member names
// before accepting that projection. Bound nesting and collection sizes before
// schema validation can allocate errors for an oversized array.
function parse(text: string) {
  const value = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/g)) {
    if (token === "{" || token === "[") {
      if (stack.length >= 6) invalid();
      stack.push(new Set());
    } else if (token === "}" || token === "]") stack.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const seen = stack.at(-1);
      if (!seen || seen.size >= 12 || seen.has(key)) return invalid();
      seen.add(key);
    }
  }
  function bound(node: unknown) {
    if (Array.isArray(node) && node.length > 100) invalid();
    if (node && typeof node === "object") Object.values(node).forEach(bound);
  }
  bound(value);
  return value;
}

// EK3-06 v2. Never echo free-form metadata, invalid fields or parser errors.
const unsafe = [
  /[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u,
  /secret|password|credential|api[-_ ]?key|bearer|private[-_ ]?key|authorization|basic\s+\S+/i,
  /(?:token|passwd|cookie|memory)\s*["']?\s*[:=]|[?&](?:token|key|secret|sig|signature|password)=/i,
  /[a-z]+:\/\/|\S@\S|\d{12}|-----BEGIN/i,
  /(?:^|[^a-z0-9])(?:sk|pk|rk)[-_]|(?:rk|sk|pk)_(?:live|test)_[a-z0-9]+/i,
  /AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[0-9A-Za-z_-]{5,}|gh[pousr]_|github_pat_|xox[abprs]-|xapp-|whsec_/i,
  /(?<![a-z0-9])c[a-z0-9]{24}(?![a-z0-9])/,
  /[a-z0-9+/]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i,
];
const identifier = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,63}$/i);
const version = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
const safe = (value: string) => value.length <= 2000 && !unsafe.some(pattern => pattern.test(value));
const request = identifier.refine(safe);
const distinct = (names: string[]) => names.length === new Set(names.map(v => v.toLowerCase())).size;
const permissions = z.array(request).min(1).max(50).refine(distinct);
const components = z.array(z.strictObject({ name: request, version: version.refine(safe), permissions }))
  .max(50).refine(rows => distinct(rows.map(row => row.name)));

function shared(v2: boolean) {
  const id = v2 ? request : identifier;
  const display = (limit = 200, optional = false) => z.string().min(v2 || !optional ? 1 : 0).max(limit)
    .refine(value => !v2 || safe(value));
  return {
    name: display(), version: v2 ? version.refine(safe) : version,
    description: display(2000, true).nullable(), syntheticDataRef: id.nullable(),
    agents: z.array(z.strictObject({
      handle: id, name: display(), role: display(), model: display(), maxTokens: z.int().positive().max(1_000_000),
      toolNames: z.array(id).max(100).refine(names => !v2 || distinct(names)),
    })).max(50).refine(rows => !v2 || distinct(rows.map(row => row.handle))),
    pipelines: z.array(z.strictObject({
      name: display(), description: display(2000, true).optional(), schedule: display(200, true).optional(),
      trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]), pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]),
      managerAgentHandle: id.optional(), maxDelegationDepth: z.int().min(0).max(10), stepNames: z.array(display()).max(100),
    })).max(50),
    connectorRequests: z.array(z.strictObject({ provider: id, scopes: v2 ? permissions : z.array(id).max(50) }))
      .max(50).refine(rows => !v2 || distinct(rows.map(row => row.provider))),
  };
}

const manifest = z.discriminatedUnion("schemaVersion", [
  z.strictObject({ schemaVersion: z.literal("1"), ...shared(false) }),
  z.strictObject({ schemaVersion: z.literal("2"), ...shared(true), skillRequests: components, pluginRequests: components }),
]);

export function previewBundle(root: string) {
  if (!lstatSync(root).isDirectory()) return invalid();
  const text = projectText(realpathSync(root), [], "manifest.json");
  if (!text) return invalid();
  const data = manifest.parse(parse(text));
  const handles = new Set(data.agents.map(a => a.handle));
  for (const p of data.pipelines) {
    if (p.managerAgentHandle ? !handles.has(p.managerAgentHandle) : p.pipelineType === "HIERARCHICAL") invalid();
  }
  if (data.schemaVersion === "1") return { schemaVersion: "1", access: "unknown", authorized: false } as const;
  return {
    schemaVersion: "2", access: "requested", authorized: false,
    skillRequests: data.skillRequests, pluginRequests: data.pluginRequests,
    connectorRequests: data.connectorRequests, agents: data.agents.map(({ handle, toolNames }) => ({ handle, toolNames })),
  } as const;
}
