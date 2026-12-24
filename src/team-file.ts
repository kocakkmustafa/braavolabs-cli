import { z } from "zod";

export const teamFileLimit = 512 * 1024;
// Only the public starter names may contain spaces.
const publicNames = new Set([
  "Haftalık müşteri e-postası taslağı", "Müşteri Notu Derleyici", "E-posta Taslak Yazarı",
  "Haftalık taslak akışı", "Müşteri kayıtlarını oku", "Haftalık özeti çıkar", "E-posta taslağını yaz",
]);
const text = z.string().max(128).refine(value =>
  !/secret|password|passwd|bearer|authorization|api[-_ ]?key|private[-_ ]?key|cookie|credential|(?:^|[ ._-])token(?:$|[ ._-])|gh[pousr]_|github_pat_|xox[abprs]-|xapp-|whsec_|(?:^|[^a-z0-9])(?:sk|pk|rk)[-_]|AKIA[0-9A-Z]{16}|AIza[\w-]{35}|eyJ[\w-]{5}|[a-f0-9]{32}|c[a-z0-9]{24}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(value));
const role = text.refine(value => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]{0,63}$/u.test(value));
const label = z.union([role, z.string().refine(value => publicNames.has(value))]);
const model = text.refine(value => /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?(?::[\w.-]+)?$/.test(value));

function portableSchedule(value: string): boolean {
  if (value.length > 160) return false;
  const fields = value.trim().split(/ +/);
  if (fields.length !== 5 && fields.length !== 6) return false;
  const month = /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/i;
  const day = /^(sun(day)?|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?)$/i;
  return fields.every((field, index) => field.split(",").every(part => {
    const [range, step, extra] = part.split("/");
    if (extra !== undefined || (step !== undefined && !/^[1-9]\d?$/.test(step))) return false;
    if (range === "*") return true;
    const bounds = range.split("-");
    return bounds.length <= 2 && bounds.every(token => /^\d{1,2}$/.test(token) ||
      (index === fields.length - 2 && month.test(token)) ||
      (index === fields.length - 1 && day.test(token)));
  }));
}

const handle = z.string().regex(/^agent-[1-9]\d*$/);
const step = z.object({
  name: label, agentRole: role, order: z.number(),
  config: z.object({
    needsApproval: z.boolean().optional(), risk: z.enum(["low", "medium", "high"]).optional(),
  }).strict().nullish(),
}).strict();
// EK1-08: the limits of a playbook, the one setting of a job that travels with a team file.
const count = z.number().int().nonnegative().optional();
const playbookCap = z.object({
  maxUsd: z.number().nonnegative().optional(), maxTokens: count, maxSteps: count, timeoutMs: count, maxRetries: count,
  warnRatio: z.number().gt(0).lt(1),
}).strict();
const team = z.object({
  format: z.literal("braavo.team.v1"),
  snapshot: z.object({
    schemaVersion: z.literal(1), name: label, description: z.null(),
    primitives: z.array(label), memorySeeds: z.array(z.never()).max(0),
    agents: z.array(z.object({
      handle, name: label, role, model, maxTokens: z.number().int().positive(),
      systemPrompt: z.literal("[redacted]"), tools: z.array(z.never()).max(0),
    }).strict()),
    pipelines: z.array(z.object({
      name: label, trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]),
      schedule: z.string().refine(portableSchedule).optional(),
      managerAgentHandle: handle.optional(), maxDelegationDepth: z.number().int().min(0).max(10),
      pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]), steps: z.array(step),
      config: z.object({ playbookCap: playbookCap.optional() }).strict(),
    }).strict().refine(job => !job.config.playbookCap || job.trigger === "MANUAL")), // a playbook only starts by hand
  }).strict(),
}).strict();

export function inspectTeamFile(file: unknown) {
  if (typeof file !== "string" || new TextEncoder().encode(file).length > teamFileLimit) throw Error();
  const raw = JSON.parse(file);
  if (JSON.stringify(raw) !== file || !team.safeParse(raw).success) throw Error();
  return file;
}

import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { apiFetch } from "./forge/client";
import { isConfigOwnerCurrent, type Config } from "./forge/config";

const id = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_:-]{1,200}$/.test(s);

async function readTeamFile(path: string) {
  const stream = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await stream.stat();
    if (!stat.isFile() || stat.size > teamFileLimit) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    if ((await stream.read(bytes)).bytesRead !== stat.size) throw Error();
    return inspectTeamFile(new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, stat.size)));
  } finally {
    await stream.close();
  }
}

export async function transferTeamFile(cfg: Config, args: string[]) {
  const [action, tenant, path, company] = args;
  const exporting = action === "export";
  if (!id(tenant) || !path || path.startsWith("-") || !path.endsWith(".json") ||
      args.at(-1) !== "--confirm" || args.slice(0,-1).some(v => v.startsWith("--")) ||
      (exporting ? args.length !== 5 || !id(company) : action !== "import" || args.length !== 4)) throw Error();
  const session = { apiUrl: cfg.apiUrl, token: cfg.token, allowCustomHost: cfg.allowCustomHost };
  if (!session.token) throw Error();
  const body = exporting ? { sourceCompanyId: company } : { file: await readTeamFile(path), confirm: true };
  const actor = await apiFetch("/users/me", { cfg: session });
  if (!isConfigOwnerCurrent(cfg) || actor?.tenant?.id !== tenant || !["ADMIN", "OWNER"].includes(actor.role)) throw Error();
  const reply = await apiFetch("/marketplace/templates/file/" + action, {
    cfg: session, method: "POST", raw: true, body,
  });
  if (!isConfigOwnerCurrent(cfg)) throw Error();
  if (exporting && reply.status === 200) {
    await writeFile(path, inspectTeamFile(reply.body?.file), { flag: "wx", mode: 0o600 });
    return { exported: true };
  }
  const data = reply.body;
  if (!exporting && reply.status === 201 && id(data?.companyId) && data.status === "DRAFT" &&
      data.setupRequired?.reviewBindings === true && typeof data.setupRequired.prompts === "boolean")
    return { companyId: data.companyId, status: "DRAFT", reviewBindings: true, prompts: data.setupRequired.prompts };
  throw Error();
}
