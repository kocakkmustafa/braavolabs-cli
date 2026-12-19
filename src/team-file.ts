import { z } from "zod";

export const teamFileLimit = 512 * 1024;
const text = z.string().max(512).refine(value =>
  !/[\p{Cc}\p{Cf}]|secret|password|bearer|api[-_ ]?key|private[-_ ]?key|cookie|credential|https?:\/\/|sk-[a-z0-9]{12}/iu.test(value));
const label = text.refine(value => /^[\p{L}\p{M}\p{N}_.: -]+$/u.test(value));
const handle = z.string().regex(/^agent-[1-9]\d*$/);
const step = z.object({
  name: label, agentRole: label, order: z.number(),
  config: z.object({
    needsApproval: z.boolean().optional(), risk: z.enum(["low", "medium", "high"]).optional(),
  }).strict().nullish(),
}).strict();
const team = z.object({
  format: z.literal("braavo.team.v1"),
  snapshot: z.object({
    schemaVersion: z.literal(1), name: label, description: text.nullable(),
    primitives: z.array(label), memorySeeds: z.array(z.never()).max(0),
    agents: z.array(z.object({
      handle, name: label, role: label, model: text, maxTokens: z.number().int().positive(),
      systemPrompt: z.literal("[redacted]"), tools: z.array(z.never()).max(0),
    }).strict()),
    pipelines: z.array(z.object({
      name: label, description: text.optional(), trigger: z.enum(["MANUAL", "SCHEDULED", "WEBHOOK", "EVENT"]),
      schedule: z.string().regex(/^[a-z0-9*,/ -]+$/i).optional(),
      managerAgentHandle: handle.optional(), maxDelegationDepth: z.number().int().min(0).max(10),
      pipelineType: z.enum(["SEQUENTIAL", "HIERARCHICAL"]), steps: z.array(step), config: z.object({}).strict(),
    }).strict()),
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
