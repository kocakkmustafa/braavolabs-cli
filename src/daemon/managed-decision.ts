import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { PendingCommand } from "./acp";
import { verifySignature } from "./skill-registry-pins";

// ENT-11: on a managed computer only the organization's signed yes lets a coding agent do what needs a person
// (docs/managed-agents.md). This file reads the setting, names the action that is signed and checks the signature.

/** `organization: null`: managed, but nobody can tell by whom, so nothing can be allowed. */
export interface ManagedMode { organization: string | null }

const organizationId = /^[A-Za-z0-9_-]{8,64}$/;
/** An organization or person id as the platform writes it, in the decision's source `org:<person>`. */
const managedSource = /^org:[A-Za-z0-9_-]{8,64}$/;

/**
 * Managed when BRAAVO_ACP_MANAGED is set or the settings file exists. A value that cannot be read, and two values that
 * differ, still mean managed. Not managed only when neither is there.
 */
export function managedMode(file: string, env: NodeJS.ProcessEnv = process.env): ManagedMode | null {
  const named: Array<string | null> = [];
  if (env.BRAAVO_ACP_MANAGED !== undefined) named.push(env.BRAAVO_ACP_MANAGED);
  try {
    const value = (JSON.parse(readFileSync(file, "utf8")) as { organization?: unknown } | null)?.organization;
    named.push(typeof value === "string" ? value : null);
  } catch (error) {
    // A link whose target is not there (yet) is a setting that cannot be read, not a missing one.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(file, { throwIfNoEntry: false })) named.push(null);
  }
  if (!named.length) return null;
  const [first] = named;
  return { organization: first && organizationId.test(first) && named.every(value => value === first) ? first : null };
}

/** What the administrator is shown, and what the signature is bound to: all of it. */
const action = z.strictObject({
  companyId: z.string(), agentId: z.string(), agentName: z.string(), workdir: z.string().nullable(),
  callId: z.string(), tool: z.string(), title: z.string(), paths: z.array(z.string()),
  /** The full command, never clipped; null when the agent named none that can be read. */
  command: z.union([z.string(), z.array(z.string())]).nullable(),
  /** The tool call as the agent sent it (JSON): every argument, folder, variable and file content it named. Null when Braavolabs itself asks. */
  request: z.string().nullable(),
});
export type ManagedAction = Omit<z.infer<typeof action>, "command"> & { command: PendingCommand | null };
const question = z.strictObject({ id: z.string(), organization: z.string().nullable(), challenge: z.string(), action });
export interface ManagedQuestion { id: string; organization: string | null; challenge: string; action: ManagedAction }
export const readManagedQuestion = (value: unknown): ManagedQuestion => question.parse(value);

export function managedActionHash(a: ManagedAction): string {
  return createHash("sha256").update(JSON.stringify(["managed-agent-action.v1", a.companyId, a.agentId, a.agentName, a.workdir,
    a.callId, a.tool, a.title, a.paths, a.command, a.request])).digest("hex");
}

const statement = z.strictObject({
  version: z.literal(1), kind: z.literal("managed-agent-decision"), organization: z.string(), person: z.string(),
  requestId: z.string(), actionHash: z.string(), challenge: z.string(), decision: z.literal("allow"), issuedAt: z.string(),
});

/** The source `org:<person>` when the registry signed a yes to exactly this question for this organization, else null. */
export function verifyManagedDecision(q: ManagedQuestion, proof: unknown, key: string): string | null {
  const { signedDecision, signature } = (proof ?? {}) as { signedDecision?: unknown; signature?: unknown };
  if (!q.organization || typeof signedDecision !== "string" || signedDecision.length > 4_000 || typeof signature !== "string") return null;
  if (!verifySignature(signedDecision, signature, key)) return null;
  try {
    const d = statement.parse(JSON.parse(signedDecision));
    const source = `org:${d.person}`;
    return d.organization === q.organization && d.requestId === q.id && d.challenge === q.challenge &&
      d.actionHash === managedActionHash(q.action) && isManagedAuthority(source) ? source : null;
  } catch { return null; }
}

/** The one source of an allow on a managed computer. */
export const isManagedAuthority = (by: unknown): by is `org:${string}` => typeof by === "string" && managedSource.test(by);
