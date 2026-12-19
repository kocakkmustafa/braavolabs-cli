import { z } from "zod";
const invalid = (): never => { throw new Error("Invalid permission manifest"); };

// JSON.parse silently keeps the last duplicate. Count decoded member names
// before accepting that projection. Bound nesting and collection sizes before
// schema validation can allocate errors for an oversized array.
function parse(text: string) {
  if (new TextEncoder().encode(text).length > 256 * 1024) return invalid();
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
  function bound(node: unknown, limit = 100) {
    if (Array.isArray(node) && node.length > limit) invalid();
    if (node && typeof node === "object") {
      for (const [field, child] of Object.entries(node)) {
        bound(child, node === value && (field === "previous" || field === "denied") ? 200 : 100);
      }
    }
  }
  bound(value);
  return value;
}

// EK3-06 v2. Never echo free-form metadata, invalid fields or parser errors.
const unsafe = [
  /[\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u,
  /secret|password|credential|api[-_ ]?key|bearer|private[-_ ]?key|authorization|basic\s+\S+/i,
  /(?:token|passwd|cookie|sessionid|memory)\s*["']?\s*[:=]|[?&](?:token|key|secret|sig|signature|password)=/i,
  /[a-z]+:\/\/|\S@\S|\d{12}|-----BEGIN/i,
  /(?:^|[^a-z0-9])(?:sk|pk|rk)[-_]|(?:rk|sk|pk)_(?:live|test)_[a-z0-9]+/i,
  /AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[0-9A-Za-z_-]{5,}|gh[pousr]_|github_pat_|xox[abprs]-|xapp-|whsec_/i,
  /(?<![a-z0-9])c[a-z0-9]{24}(?![a-z0-9])/,
  /[a-z0-9+/]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i,
];
const identifier = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,63}$/i);
const version = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
const safe = (value: string) => value.length <= 2000 && !unsafe.some(pattern => pattern.test(value));
const request = identifier.refine(value => safe(value) && !/^(?:token|passwd|cookie|sessionid)[.-]/i.test(value));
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

function declarations(text: string) {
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

// G28 v1. Keep byte-identical in CLI and desktop. The separate, optional
// local comparison can only report restrictions. No issuer, account, grant,
// ENT-01 preference or ONY-06 standing decision is accepted from a file.
const scope = z.strictObject({
  kind: z.enum(["skill", "plugin", "connector", "agent"]),
  target: request,
  version: version.refine(safe).optional(),
  permissions: z.array(request).max(100).refine(distinct),
}).refine(row => (row.kind === "skill" || row.kind === "plugin") === (row.version !== undefined)
  && (row.kind === "agent" || row.permissions.length > 0));
type Scope = z.infer<typeof scope>;
const key = (row: Scope) => row.kind + "/" + row.target;
const group = z.array(scope).max(200).refine(rows => distinct(rows.map(key)));
const comparison = z.strictObject({
  contract: z.literal("g28.v1"),
  previous: group.optional(),
  denied: group,
});

export function permissionReport(text: string, reviewText?: string) {
  const data = declarations(text);
  const review = reviewText === undefined ? undefined : comparison.parse(parse(reviewText));
  if (data.schemaVersion === "1") return data;

  const requested = group.parse([
    ...data.skillRequests.map(({ name, ...rest }) => ({ kind: "skill", target: name, ...rest })),
    ...data.pluginRequests.map(({ name, ...rest }) => ({ kind: "plugin", target: name, ...rest })),
    ...data.connectorRequests.map(({ provider, scopes }) => ({ kind: "connector", target: provider, permissions: scopes })),
    ...data.agents.map(({ handle, toolNames }) => ({ kind: "agent", target: handle, permissions: toolNames })),
  ]);
  const previous = new Map(review?.previous?.map(row => [key(row), row]));
  const denied = new Map(review?.denied.map(row => [key(row), row]));
  const unmatchedDenials = review?.denied.flatMap(row => {
    const current = requested.find(item => key(item) === key(row));
    const permissions = row.permissions.filter(p => !current || current.version !== row.version || !current.permissions.includes(p));
    return permissions.length ? [{ ...row, permissions }] : [];
  }) ?? [];
  const scopes = requested.map(row => {
    const old = previous.get(key(row));
    previous.delete(key(row));
    const restriction = denied.get(key(row));
    const changed = !old || old.version !== row.version || old.permissions.length !== row.permissions.length
      || old.permissions.some(p => !row.permissions.includes(p));
    return {
      ...row,
      change: !review?.previous ? "unknown" : !old ? "added" : changed ? "changed" : "unchanged",
      previousVersion: old?.version,
      added: review?.previous ? row.permissions.filter(p => !old?.permissions.includes(p)) : [],
      removed: old?.permissions.filter(p => !row.permissions.includes(p)) ?? [],
      denied: restriction?.version === row.version
        ? row.permissions.filter(p => restriction?.permissions.includes(p)) : [],
    };
  });
  return { ...data, contract: "g28.v1", installation: "disabled", verifiedGrant: "missing",
    localReview: !!review, scopes, unmatchedDenials, removedScopes: [...previous.values()] } as const;
}

export function permissionSummary(report: ReturnType<typeof permissionReport>, tr: boolean) {
  if (report.schemaVersion === "1") return tr ? "v1 · Kapsam bilinmiyor. Yükseltme ve kurulum yok."
    : "Legacy v1 · Access unknown. No upgrade or installation.";
  const labels: Record<string, string> = tr
    ? { skill: "Beceri", plugin: "Eklenti", connector: "Bağlayıcı", agent: "Ajan araçları",
        unknown: "karşılaştırılmadı", added: "yeni", changed: "değişti", unchanged: "aynı" }
    : { skill: "Skill", plugin: "Plugin", connector: "Connector", agent: "Agent tools",
        unknown: "not compared", added: "new", changed: "changed", unchanged: "unchanged" };
  const title = (row: Scope) => labels[row.kind] + " · " + row.target + (row.version ? "@" + row.version : "");
  const removed = tr ? "Kaldırılan" : "Removed";
  const lines = [tr
    ? "Paketin istediği erişim · Beyanlar doğrulanmadı. Doğrulanmış izin yok. Tercih izin vermez. Kurulum kapalı."
    : "Requested package access · Unverified declarations. No access granted or verified. Preferences cannot grant access. Installation disabled."];
  lines.push(report.localReview
    ? (tr ? "Yerel karşılaştırma · Retler yalnızca seçilen dosyadan." : "Local review · Denials from the selected file only.")
    : (tr ? "Önceki kapsam ve retler bilinmiyor." : "Previous scope and denials unknown."));
  if (!report.scopes.length) lines.push(tr ? "Erişim beyan edilmedi." : "No requests declared.");
  for (const row of report.scopes) {
    lines.push(title(row) + " (" + labels[row.change] + ") · " +
      (row.permissions.join(", ") || (tr ? "Araç beyan edilmedi." : "No tools declared.")));
    if (row.previousVersion && row.previousVersion !== row.version)
      lines.push("  " + (tr ? "Önceki sürüm" : "Previous version") + " · " + row.previousVersion);
    if (row.added.length) lines.push("  " + (tr ? "Eklenen" : "Added") + " · " + row.added.join(", "));
    if (row.denied.length) lines.push("  " + (tr ? "Yerel ret" : "Locally denied") + " · " + row.denied.join(", "));
    if (row.removed.length) lines.push("  " + removed + " · " + row.removed.join(", "));
  }
  for (const row of report.removedScopes) lines.push(removed + " · " + title(row) + " · " + row.permissions.join(", "));
  for (const row of report.unmatchedDenials)
    lines.push((tr ? "İstekle eşleşmeyen ret" : "Unmatched denial") + " · " + title(row) + " · " + row.permissions.join(", "));
  return lines.join("\n");
}
