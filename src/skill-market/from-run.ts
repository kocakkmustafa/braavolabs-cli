import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { z } from "zod";
import {
  declaredPermissions,
  MarketError,
  type RegistryPackage,
  registryKey,
  verifyPackage,
  verifySignature,
} from "../daemon/skill-market";
import { builtinPins, spkiKey } from "../daemon/skill-registry-pins";
import { isSkillName, SKILL_BODY_MAX } from "../daemon/skills";
import { classifyApiHost } from "../forge/config";
import { EXIT } from "../forge/exit-codes";
import { t } from "../forge/locale";
import { SECRET_PATTERNS, stripZeroWidth } from "../forge/relay-redaction";
import { hideHomes } from "./home-paths";

/**
 * MAL-12 (BRA-502): turn one reviewed, successful platform run into a skill DRAFT.
 *
 * The source must be a run that was already saved as a playbook (EK1-08, `playbook.capture`),
 * so the platform has checked success, approvals and budget. This client checks again what it
 * can read, and adds one rule the platform does not have: the review must be INDEPENDENT. The
 * person who approved the delivery is not the person who started the run and did not touch it.
 *
 * Nothing here installs. The draft is written to a folder outside every skills folder; a real
 * install still goes through the registry signature and the ENT-03 authority. The package is
 * unsigned unless the caller passes a key; no key is ever looked up. See docs/skill-from-run.md.
 */

export const PROVENANCE_CONTRACT = "braavo.skill-provenance.v1";
/** Text fields of a step's configuration that are instructions; every other field is left out by name. */
const TEXT_KEYS = ["title", "description", "goal", "task", "instructions", "prompt", "systemPrompt"];
const MAX_ACTIVITY_PAGES = 20;
/** The most permissions one skill may declare (the scope rule in daemon/skill-market.ts). */
const MAX_PERMISSIONS = 50;
/** The registry's version rule (platform skills-registry). */
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]{1,40})?$/;

/** A refusal in the user's language. The text must be a key of the locale tables (locale-skill-draft.ts). */
const refuse = (message: string, ...values: unknown[]): never => {
  throw new MarketError(t(message, ...values));
};
/** The platform did not give the answer; `status` is its HTTP status. */
export class PlatformError extends MarketError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Same bytes as the platform's canonicalJson (playbook.ts, evidence-pack.ts, signing.ts): sorted keys, undefined dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row)
      .sort()
      .filter((k) => row[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(row[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// ── what the platform answers (only the fields used; everything else is ignored) ──

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
// The form is checked too: Date.parse alone also takes free text in brackets.
const time = z
  .string()
  .regex(/^\d{4}-\d\d-\d\dT[\d:.]{5,20}(?:Z|[+-]\d\d:?\d\d)$/)
  .refine((v) => Number.isFinite(Date.parse(v)));
// Loose: the definition digest covers every field of a step, also those not used here.
const steps = z.array(
  z.looseObject({
    name: z.string(),
    agentRole: z.string(),
    order: z.number().optional(),
    // Usually an object. Another value is part of the digest too, but has no text fields to copy.
    config: z.unknown(),
  }),
);

const resultStatus = z.enum(["VERIFIED", "UNVERIFIED"]);
const runSchema = z.object({
  id,
  companyId: id,
  pipelineId: id,
  status: z.string(),
  state: z.string().nullish(),
  resultStatus: resultStatus.nullish(),
  trigger: z.string(),
  completedAt: time.nullish(),
  ownerUserId: id.nullish(),
  deliveryApprovedById: id.nullish(),
  deliveryApprovedAt: time.nullish(),
  steps: z.array(
    z.object({
      status: z.string(),
      toolCalls: z.array(z.object({ toolName: z.string(), status: z.string() })),
    }),
  ),
  approvals: z.array(z.object({ status: z.string(), type: z.string(), decidedBy: id.nullish() })),
});

const marker = z.object({
  v: z.literal(1),
  sourceRunId: id,
  sourcePipelineId: id,
  capturedBy: id,
  capturedAt: time,
  definitionDigest: hash,
  agentsDigest: hash,
});
const playbookSchema = z.object({
  id,
  companyId: id,
  name: z.string(),
  trigger: z.literal("MANUAL"),
  steps,
  pipelineType: z.string(),
  managerAgentId: z.string().nullable(),
  maxDelegationDepth: z.number(),
  config: z.object({ playbook: marker }),
});

const evidenceSchema = z.object({
  runId: id,
  packHash: hash,
  truncated: z.literal(false),
  receipt: z.object({ outcome: z.string(), contentHash: hash }),
  code: z.object({
    commits: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("available"),
        value: z.array(z.object({ sha: z.string().regex(/^[0-9a-f]{7,40}$/) })).min(1),
      }),
      z.object({ status: z.literal("unavailable") }),
    ]),
    tests: z.discriminatedUnion("status", [
      z.object({ status: z.literal("available"), value: z.object({ ok: z.boolean() }) }),
      z.object({ status: z.literal("unavailable") }),
    ]),
  }),
});

const activitySchema = z.object({
  items: z.array(
    z.object({ id, action: z.string(), at: time, actor: z.string().optional(), queued: z.boolean().optional() }),
  ),
  nextCursor: z.string().min(1).nullable(),
  // True when the platform left events out: then nothing can be concluded from the log.
  truncated: z.literal(false),
});
const revisionsSchema = z.object({ revisions: z.array(z.object({ actor: z.string() })) });
type Activity = z.infer<typeof activitySchema>["items"][number];

/** GET one API path; never throws for a status. The caller owns the session. */
export type ApiGet = (path: string) => Promise<{ status: number; body: unknown }>;

async function read<T>(
  get: ApiGet,
  path: string,
  schema: z.ZodType<T>,
  what: string,
  explain: Record<number, string> = {},
): Promise<T> {
  const { status, body } = await get(path);
  if (explain[status]) return refuse(explain[status]);
  if (status !== 200)
    throw new PlatformError(t("cannot read from the platform: {0} (HTTP {1})", t(what), status), status);
  // apiFetch gives {} for a body that is no JSON, such as a proxy's own page: that is no answer of the platform.
  if (body && typeof body === "object" && !Array.isArray(body) && !Object.keys(body).length)
    throw new PlatformError(t("cannot read from the platform: {0} (HTTP {1})", t(what), status), status);
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : refuse("missing or not in the expected form: {0}", t(what));
}

// ── the checks ──────────────────────────────────────────────────────────────

/** Events that change the run or its result. After the approval none may follow. */
const CHANGES = new Set([
  "unknown",
  "run.start",
  "job.started",
  "run.execute",
  "run.steer",
  "run.chat.send",
  "run.pause",
  "run.resume",
  "run.retry",
  "run.stop",
  "run.owner.assign",
  "run.handoff_claimed",
  "run_step.rerun",
  "run_step.rollback",
  "run_step.complete",
  "orderedReview.selected",
  "orderedReview.APPROVED",
  "orderedReview.REJECTED",
]);
/** How a person starts a run: directly, or by approving a plan card. */
const STARTS = ["run.start", "job.started"];
/** All a reviewer may have done on the run and still be independent of it. */
const REVIEWER_MAY = new Set([
  "run.delivery.approve",
  "run.explain",
  "approval.requested",
  "approval.approved",
  "approval.rejected",
  "approval.expired",
  "approval.consumed",
  "approval.closed_by_continue",
  // A signed verdict on a step before it runs: a yes or no, like a spend approval. Choosing the reviewers is not here.
  "orderedReview.APPROVED",
  "orderedReview.REJECTED",
]);

/** Words beside the run: an edit changes the transcript only, and no agent gets a message that was not queued. */
const onlyTalk = (e: Activity) => e.action === "run.chat.edit" || (e.action === "run.chat.send" && e.queued === false);

function independentReview(run: z.infer<typeof runSchema>, all: Activity[]) {
  // The platform hides some action names as "unknown". Its own bookkeeping (actor "system") is not a person's change.
  const log = all.filter((e) => !(e.action === "unknown" && e.actor === "system") && !onlyTalk(e));
  const { ownerUserId: owner, deliveryApprovedById: reviewer, deliveryApprovedAt: at } = run;
  if (!owner || !reviewer || !at)
    return refuse("this run's delivery was not reviewed and approved; only a reviewed run can become a skill");
  if (reviewer === owner)
    return refuse("the run was approved by the person who owns it; an independent review by someone else is needed");
  // The owner can be reassigned, so the owner field alone does not say who started the run (same rule as the platform's ordered review).
  const starts = log.filter((e) => STARTS.includes(e.action));
  if (starts.length !== 1 || starts[0].actor !== owner || log.some((e) => e.action === "run.owner.assign")) {
    return refuse("cannot prove who started this run, so its review cannot be shown to be independent");
  }
  const approvals = log.filter((e) => e.action === "run.delivery.approve");
  if (approvals.length !== 1 || approvals[0].actor !== reviewer)
    return refuse("the run's activity log does not confirm this approval");
  if (log.some((e) => e.actor === reviewer && !REVIEWER_MAY.has(e.action)))
    return refuse("the reviewer also worked on this run; an independent review by someone else is needed");
  // A spend approval is a yes or no. The other types answer the agent, change its model or let it act: that is work on the run.
  if (run.approvals.some((a) => a.decidedBy === reviewer && a.type !== "SPEND"))
    return refuse("the reviewer also answered or steered the agent during this run; an independent review is needed");
  const approved = Date.parse(approvals[0].at);
  if (log.some((e) => CHANGES.has(e.action) && Date.parse(e.at) >= approved))
    return refuse("the run changed after it was approved");
  return { reviewer, reviewedAt: new Date(at).toISOString(), startedBy: owner, activityId: approvals[0].id };
}

function successful(run: z.infer<typeof runSchema>) {
  if (run.status !== "COMPLETED" || (run.state != null && run.state !== "COMPLETED")) {
    refuse("only a successfully completed run can become a skill");
  }
  if (!run.steps.length || run.steps.some((s) => s.status !== "COMPLETED"))
    refuse("every step of the run must have completed");
  if (run.trigger !== "manual") refuse("only a run started by a person can become a skill");
  if (run.approvals.some((a) => a.status !== "APPROVED")) refuse("every approval in the run must have been approved");
}

/** What the installer would read from a skill with this name, version and permission; null when it would refuse it. */
const probe = (name: string, version: string, permission: string) =>
  declaredPermissions(`---\nname: ${name}\npermissions: ${permission}\n---\n`, name, version);

/** Tools that really ran, once each. A requested, failed or unfinished call is not evidence that the job needs the tool. */
function permissionsUsed(run: z.infer<typeof runSchema>): string[] {
  const used = new Map<string, string>();
  for (const call of run.steps.flatMap((s) => s.toolCalls)) {
    if (call.status === "COMPLETED" && !used.has(call.toolName.toLowerCase()))
      used.set(call.toolName.toLowerCase(), call.toolName);
  }
  if (!used.size)
    refuse(
      "the run used no tool, so the skill's permissions line would be empty; a skill needs at least one permission",
    );
  if (used.size > MAX_PERMISSIONS)
    refuse("the run used {0} tools; a skill can have at most {1} permissions", used.size, MAX_PERMISSIONS);
  for (const tool of used.values()) {
    const parsed = probe("x", "0.1.0", tool);
    if (parsed?.length !== 1 || parsed[0] !== tool)
      refuse(
        'the run used the tool "{0}", which cannot be written as a skill permission',
        tool.replace(/[^\w.:-]/g, "?").slice(0, 100),
      );
  }
  return [...used.values()].sort();
}

/** What the platform signed about this run (platform templates/playbook-provenance.md), as it came. */
export interface PlatformStatement {
  statement: string;
  signature: string;
}

export interface Provenance {
  contract: typeof PROVENANCE_CONTRACT;
  source: string;
  /** UNVERIFIED: no diff, test or pull request confirmed the result; it rests on the review alone. */
  run: { id: string; completedAt: string | null; resultStatus: "VERIFIED" | "UNVERIFIED" | null; commits: string[] };
  review: { reviewer: string; reviewedAt: string; startedBy: string; activityId: string };
  playbook: { id: string; capturedBy: string; capturedAt: string; definitionDigest: string; agentsDigest: string };
  evidence: { packHash: string; receiptHash: string };
  permissionsUsed: string[];
  /** Missing when the platform did not sign one. */
  platform?: PlatformStatement;
}

/** "unchecked": there is a statement, but no key here to check its signature with. */
export type PlatformCheck = "verified" | "unchecked" | "none";

export interface RunSource {
  provenance: Provenance;
  platformCheck: PlatformCheck;
  /** The platform says that the reviewer also set up or changed an agent that worked in the run; null when it does not know. */
  reviewerSetUpAgents: boolean | null;
  /** The platform has no record of who created the job (for example a template), so the reviewer may have. */
  jobCreatorUnknown: boolean | null;
  playbookName: string;
  steps: z.infer<typeof steps>;
}

/** Read one run and refuse it unless success, independent review and the captured playbook all hold. */
export async function loadReviewedRun(
  get: ApiGet,
  apiUrl: string,
  runId: string,
  playbookId?: string,
  platformKey = "",
): Promise<RunSource> {
  if (!id.safeParse(runId).success || (playbookId !== undefined && !id.safeParse(playbookId).success))
    refuse("that is not a run or playbook id");
  const path = `/runs/${encodeURIComponent(runId)}`;
  const log: Activity[] = [];
  // The log is read before the run and its evidence: a change in between shows up as a run that no longer matches.
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    if (page >= MAX_ACTIVITY_PAGES) refuse("the run's activity log is too long to check");
    const next: z.infer<typeof activitySchema> = await read(
      get,
      `${path}/activity?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      activitySchema,
      "the run's activity log",
    );
    log.push(...next.items);
    if (!next.nextCursor) break;
    cursor = next.nextCursor;
  }
  const run = await read(get, path, runSchema, "the run");
  if (run.id !== runId) refuse("the platform answered with another run");
  successful(run);
  const permissions = permissionsUsed(run);
  const review = independentReview(run, log);
  // The platform lists the last 10 edits of the job's steps, and not who created the job.
  const { revisions } = await read(
    get,
    `/pipelines/${encodeURIComponent(run.pipelineId)}/revisions`,
    revisionsSchema,
    "the edit history of the run's job",
  );
  if (revisions.some((r) => r.actor === review.reviewer))
    refuse("the reviewer also edited the steps of this job; an independent review by someone else is needed");

  const pack = await read(get, `${path}/evidence`, z.record(z.string(), z.unknown()), "the run's evidence", {
    404: "the platform has no receipt for this run, so its success cannot be confirmed",
  });
  const { packHash, ...packBody } = pack;
  if (packHash !== sha256(canonicalJson(packBody))) refuse("the run's evidence does not match its own hash");
  const checked = evidenceSchema.safeParse(pack);
  if (!checked.success) return refuse("the run's evidence is incomplete or not in the expected form");
  const evidence = checked.data;
  if (evidence.runId !== runId || evidence.receipt.outcome !== "COMPLETED")
    refuse("the run's receipt does not confirm success");
  if (evidence.code.tests.status === "available" && !evidence.code.tests.value.ok)
    refuse("the run's tests did not pass");
  const commits = evidence.code.commits.status === "available" ? evidence.code.commits.value.map((c) => c.sha) : [];

  // The playbook.capture record as the API exposes it: the marker the platform wrote on the frozen pipeline.
  let playbook: z.infer<typeof playbookSchema> | undefined;
  if (playbookId)
    playbook = await read(get, `/pipelines/${encodeURIComponent(playbookId)}`, playbookSchema, "the playbook");
  else {
    const rows = await read(
      get,
      `/pipelines?companyId=${encodeURIComponent(run.companyId)}`,
      z.array(z.unknown()),
      "the workspace's playbooks",
    );
    const found = rows
      .map((r) => playbookSchema.safeParse(r))
      .filter((r) => r.success)
      .map((r) => r.data)
      .filter((p) => p.config.playbook.sourceRunId === runId);
    if (found.length === 1) playbook = found[0];
  }
  if (!playbook)
    return refuse("this run was not saved as a playbook; save it first, or name the playbook with --playbook <id>");
  const mark = playbook.config.playbook;
  if (mark.sourceRunId !== runId || mark.sourcePipelineId !== run.pipelineId || playbook.companyId !== run.companyId)
    refuse("the playbook was not captured from this run");
  if (Date.parse(mark.capturedAt) < Date.parse(review.reviewedAt))
    refuse("the playbook was captured before the run was approved");
  const provenance: Provenance = {
    contract: PROVENANCE_CONTRACT,
    source: new URL(apiUrl).host,
    run: {
      id: runId,
      completedAt: run.completedAt ? new Date(run.completedAt).toISOString() : null,
      resultStatus: run.resultStatus ?? null,
      commits,
    },
    review,
    playbook: {
      id: playbook.id,
      capturedBy: mark.capturedBy,
      capturedAt: new Date(mark.capturedAt).toISOString(),
      definitionDigest: mark.definitionDigest,
      agentsDigest: mark.agentsDigest,
    },
    evidence: { packHash: evidence.packHash, receiptHash: evidence.receipt.contentHash },
    permissionsUsed: permissions,
  };
  const source = { playbookName: playbook.name, steps: verifiedSteps(playbook) };
  const platform = await platformStatement(get, playbook.id);
  // Only the platform can tell whether this is a code job, whose missing proof is a fault, or a job without one by nature.
  if (!platform && run.resultStatus === "UNVERIFIED")
    refuse("no machine check confirmed this run and the platform signed no statement about it");
  if (!platform)
    return { ...source, provenance, platformCheck: "none", reviewerSetUpAgents: null, jobCreatorUnknown: null };
  // The pinned key is Braavolabs' own; a self-hosted platform signs with a key this build cannot know.
  const key = classifyApiHost(apiUrl).kind === "official" ? platformKey : "";
  return {
    ...source,
    provenance: { ...provenance, platform },
    ...checkStatement(provenance, platform, key, run.pipelineId),
  };
}

// ── the platform's signed statement ─────────────────────────────────────────

const STATEMENT_CONTRACT = "braavo.run-provenance.v1";
const platformSchema = z.object({
  // Printable ASCII: the text is printed as it came, and a reader must see all of it. The platform writes nothing else.
  statement: z
    .string()
    .max(200_000)
    .regex(/^[\x20-\x7e]*$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
const statementSchema = z.object({
  contract: z.literal(STATEMENT_CONTRACT),
  issuedAt: time,
  run: z.object({
    id,
    completedAt: time.nullable(),
    resultStatus: resultStatus.nullable(),
    commits: z.array(z.string()),
  }),
  review: z.object({
    reviewer: id,
    reviewedAt: time,
    startedBy: id,
    activityId: id,
    reviewerSetUpAgents: z.boolean().nullable(),
  }),
  job: z.object({ id, createdBy: id.nullable() }),
  playbook: z.object({ id, capturedBy: id, capturedAt: time, definitionDigest: hash, agentsDigest: hash }),
  evidence: z.object({ packHash: hash, receiptHash: hash }),
  permissionsUsed: z.array(z.string()),
});

/** The statement, or nothing when this platform does not offer one (route or flag off, or no signing key). */
async function platformStatement(get: ApiGet, playbookId: string): Promise<PlatformStatement | undefined> {
  const { status, body } = await get(`/marketplace/templates/playbooks/${encodeURIComponent(playbookId)}/provenance`);
  if (status === 404 || status === 503) return undefined;
  // The platform looked at its own records and says no. It sees more than this command can.
  if (status === 409) {
    const code = z.object({ code: z.string().regex(/^[a-z_]{1,40}$/) }).safeParse(body);
    return refuse("the platform does not confirm this run: {0}", code.success ? code.data.code : "409");
  }
  return read(async () => ({ status, body }), "", platformSchema, "the platform's signed statement");
}

/** Refuses a statement that says something else than the provenance, or whose signature does not fit the key. */
function checkStatement(
  provenance: Provenance,
  platform: PlatformStatement,
  key: string,
  jobId?: string,
): Pick<RunSource, "platformCheck" | "reviewerSetUpAgents" | "jobCreatorUnknown"> {
  let said: z.infer<typeof statementSchema> | undefined;
  try {
    said = statementSchema.parse(JSON.parse(platform.statement));
  } catch {
    return refuse("missing or not in the expected form: {0}", t("the platform's signed statement"));
  }
  const { reviewerSetUpAgents, ...review } = said.review;
  const facts = (p: Omit<Provenance, "contract" | "source">) =>
    canonicalJson({
      run: p.run,
      review: p.review,
      playbook: p.playbook,
      evidence: p.evidence,
      tools: p.permissionsUsed.map((tool) => tool.toLowerCase()).sort(),
    });
  // A draft does not name the job, so only the command that read the run can compare it.
  if (facts({ ...said, review }) !== facts(provenance) || (jobId !== undefined && said.job.id !== jobId))
    refuse("the platform's signed statement does not match this run");
  if (key && !verifySignature(platform.statement, platform.signature, key))
    refuse("the signature of the platform's statement does not verify");
  return {
    platformCheck: key ? "verified" : "unchecked",
    reviewerSetUpAgents,
    jobCreatorUnknown: said.job.createdBy === null,
  };
}

/** The frozen steps, only when they still hash to the digest taken at capture. */
function verifiedSteps(p: z.infer<typeof playbookSchema>): z.infer<typeof steps> {
  if (p.pipelineType !== "SEQUENTIAL" || !p.steps.length) refuse("only a job with fixed steps can become a skill");
  const digest = sha256(
    canonicalJson({
      steps: p.steps,
      pipelineType: p.pipelineType,
      managerAgentId: p.managerAgentId,
      maxDelegationDepth: p.maxDelegationDepth,
    }),
  );
  if (digest !== p.config.playbook.definitionDigest) refuse("the playbook's steps do not match what was captured");
  // The runner's order: `order`, or the position when an old step has none.
  return p.steps
    .map((s, i) => ({ s, at: s.order ?? i }))
    .sort((a, b) => a.at - b.at)
    .map(({ s }) => s);
}

// ── the draft ───────────────────────────────────────────────────────────────

export const MASK = "«redacted»";
/** One part of a path: a word, camel case, a short number at the end, letters around a number ("i18n", "oauth2client"), "V2Config", or a date. */
const PATH_WORD =
  /^(?:20\d{6}(?:\d{6})?|[A-Z]\d(?:[A-Z][a-z]+)+|(?:[a-z]+|[A-Z]+)?(?:[A-Z][a-z]+)*\d{0,4}|[a-z]\d{1,2}[a-z]|[a-z]{3,}\d{1,3}[a-z]{3,})$/;
/**
 * A long file, function or path name made of ordinary words: long, but no secret. Without a slash the rule is stricter,
 * because grouped keys look alike: at least three words, not all of one length, most of them with a vowel.
 */
export const ordinaryName = (text: string): boolean => {
  const name = text.replace(/^-{0,2}[a-z-]{1,24}=/, "").replace(/^20\d{6}(?:\d{6})?(?=_[a-z])/, "");
  const parts = name.split(/[/._-]/).filter(Boolean);
  if (!parts.every((w) => PATH_WORD.test(w))) return false;
  if (name.includes("/")) return parts.every((w) => w.length <= 24);
  const words = name.match(/[A-Z]?[a-z]+|[A-Z]+/g) ?? [];
  const letters = words.join("").length;
  const spoken = words.filter((w) => /[aeiouy]/i.test(w)).length;
  return (
    words.length >= 3 &&
    new Set(words.map((w) => w.length)).size > 1 &&
    spoken * 2 >= words.length &&
    words.every((w) => w.length <= 24 && (w.length < 5 || /[aeiouy]/i.test(w))) &&
    // Camel case alone: random letters fall into very short pieces.
    (parts.length >= 3 || letters >= words.length * 4) &&
    letters > name.replace(/\D/g, "").length * 2 &&
    !(name.includes("-") && /[A-Z]{4}/.test(name))
  );
};
/**
 * The path after a home's name. Without the name a run of signs can be shorter than the 32 that the relay pattern asks, so
 * a key in it is looked for here: a folder or file name that is not made of words. A run of 32 is left whole for that pattern.
 */
const homeRest = (path: string) =>
  path.replace(/[A-Za-z0-9+/=._-]+/g, (run) =>
    run.length >= 32
      ? run
      : run.replace(/[^/]{8,}/g, (name) =>
          name.split(/[._-]/).every((w) => !w || PATH_WORD.test(w)) || (name.length < 20 && !/\d/.test(name))
            ? name
            : MASK,
        ),
  );
/** "risk-assessment" holds "sk-", but it is a word and not a provider key. */
const insideWord = (found: string, at: number, text: string) =>
  /[A-Za-z]/.test(text[at - 1] ?? "") && /^sk(?:-(?:[a-z]+|\d{1,4}))+-?$/.test(found);

// A secret's name, in the languages of the CLI.
const SECRET_NAME =
  "(?:passwords?|passwd|passphrase|secret|token|(?:api|access|secret|private|signing|encryption|ssh|client|account|master|license)[_ -]?keys?" +
  "|(?:şifre|parola)[a-zıöüşçğ]{0,8}|contraseña|senha|passwort|kennwort|mot de passe|hasło|kata sandi|パスワード|비밀번호|密码|كلمة المرور|पासवर्ड)";
const MARKS = "[\"'*_~`\\\\]{0,6}";
/** ":", "=", "=>" or ":=" after a name, with Markdown marks or a closing tag: `**Password:** x`, "`password`: x", `Password (admin): x`. */
const SEPARATOR = `(${MARKS}(?:[ \\t]+\\([^()\\n]{1,40}\\))?${MARKS}[ \\t]*(?:=>|:=|={1,3}|[:：])(?:</\\w{1,10}>)?[ \\t]*(?:[*_~\`\\\\]{1,6}[ \\t]+)?)`;
/** A value, quoted or up to the next space; never only the marks that close the name. */
const VALUE = "(?![*_~`\\\\]{1,6}(?:\\s|$))[*_~]{0,3}(?:\"(?:[^\"\\\\\\n]|\\\\.)*\"|'[^'\\n]*'|`[^`\\n]+`|\\S+)";
const NAMED = new RegExp(`(${SECRET_NAME})${SEPARATOR}${VALUE}`, "gi");
const PWD = new RegExp(`(?<![A-Za-z])(\\w{0,20}pwd)${SEPARATOR}(${VALUE})`, "gi");
/** "pwd" is also the current folder: a path, or a variable in capitals, stays. A password can start with the same signs. */
const FOLDER =
  /^["'`]?(?:~|\.{1,2}|\$[A-Z_]+|\$\{[A-Z_]+\}|\$\([a-z]+\)|%[A-Z_]+%|\/[\w.@-]+(?=\/)|(?=\/$))(?:\/(?:«redacted»|[\w.@-]*))*["'`]?[.,)]?$/;
const AUTHORIZATION = new RegExp(
  `(authorization)${SEPARATOR}["'\`]?(?:(?:basic|bearer|digest|token|negotiate|api-?key|key|bot)[ \\t]+[^\\s"'\`]+|(?=[^\\s"'\`]{0,512}\\d)[^\\s"'\`]+)`,
  "gi",
);
/** `| Password | x |`: only one word that is not a plain word, so that a table's head stays. */
const CELL = new RegExp(
  `(\\|[ \\t]*${MARKS}${SECRET_NAME}${MARKS}[ \\t]*\\|[ \\t]*)(?!${MARKS}[A-Za-z]?[a-z]+${MARKS}[ \\t]*\\|)[^|\\s]+(?=[ \\t]*\\|)`,
  "gi",
);

/** Letters and a digit, six signs or more: what a password has and most words do not. */
const OPAQUE = "(?=[^\\s|]{0,200}\\d)(?=[^\\s|]{0,200}[A-Za-z])[^\\s|]{6,}";
/** The value on the line below its name: "password:" or "password: |", then nothing else on that line. */
const NEXT_LINE = new RegExp(
  `(${SECRET_NAME}${MARKS}[ \\t]*[:：]${MARKS}[ \\t]*(?:[|>][-+]?[ \\t]*)?\\n[ \\t]*)${OPAQUE}(?=[ \\t]*(?:\\n|$))`,
  "gi",
);
/** "base64-encoded", "color-blue-500", "gpt-4o": words and short numbers, no secret where a sentence or a table names a token. */
const WORDY = "[a-z]+\\d{0,3}(?:-(?:[a-z]+|\\d{1,4}[a-z]?))+(?![^\\s|,.;)`*])";
/** `DB_PASS=x`, `pw: x`; "tests pass: 12", "first pass: 10minutes" and "pass: v1.2" stay. */
const PASS = new RegExp(
  `((?<![A-Za-z])(?:\\w{0,20}_)?(?:pass|pw)${SEPARATOR})(?!\\d{1,6}[a-z]{1,8}(?![\\w-])|v\\d)["'\`]?${OPAQUE}`,
  "gi",
);
/** `SECRET_KEY_BASE=x`: a variable that goes on after the secret's name; an address or a path stays. */
const VARIABLE = new RegExp(
  `(\\b[A-Z_]{0,40}(?:SECRET|TOKEN|PASSWORD|KEY)(?:_[A-Z]{1,20}){1,3}[ \\t]*=[ \\t]*["'\`]?)(?!https?:|[.~]{0,2}/)${OPAQUE}`,
  "g",
);
/** "the password is x", "use password `x`". */
const SPOKEN = new RegExp(`(${SECRET_NAME}[ \\t]+(?:is[ \\t]+["'\`]?|["'\`]))(?!${WORDY})${OPAQUE}`, "gi");
/** `<password>x</password>` */
const ELEMENT = new RegExp(`(<[\\w:-]{0,40}${SECRET_NAME}>)[^<\\n]+(?=</)`, "gi");
const WORDY_CELL = new RegExp(`^${MARKS}(?:${WORDY}|\\d+)${MARKS}$`);
const NAME_CELL = new RegExp(`^${MARKS}[\\w ]{0,30}${SECRET_NAME}${MARKS}$`, "i");

/** A table with a column for a secret: every cell below that head with a digit in it. Under "Token" or "Key", names and numbers stay. */
function maskColumns(text: string): string {
  let columns: number[] | undefined;
  let strict: number[] = [];
  return text
    .split("\n")
    .map((row, i, rows) => {
      if (!row.trimStart().startsWith("|")) {
        columns = undefined;
        return row;
      }
      const cells = row.split("|");
      // Only the first row of a table is its head; a later row of dashes is data.
      if (!columns && /^[\s|:-]+$/.test(rows[i + 1] ?? "") && rows[i + 1].includes("-")) {
        columns = cells.flatMap((cell, at) => (NAME_CELL.test(cell.trim()) ? [at] : []));
        strict = columns.filter((at) => !/token|key/i.test(cells[at]));
        return row;
      }
      return cells
        .map((cell, at) =>
          columns?.includes(at) && /\d/.test(cell) && (strict.includes(at) || !WORDY_CELL.test(cell.trim()))
            ? ` ${MASK} `
            : cell,
        )
        .join("|");
    })
    .join("\n");
}

/** Passwords, keys and tokens by their name or the place they stand in: `password: x`, `-p x`, a table's column, an address. */
export const maskNamed = (text: string) =>
  maskColumns(
    text
      .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK)
      .replace(/\b[sr]k_(?:live|test)_[A-Za-z0-9]+/g, MASK)
      .replace(/\b(?:glpat-|xox[abeprs]-)[\w-]{10,}/g, MASK)
      // Programs with a password option of their own: curl -u user:x, mysql -px, sshpass -p x.
      .replace(
        /(\bcurl\b[^\n]{0,300}?[ \t](?:-u|--user)[ \t=]*["']?(?!\d{1,6}:\d{1,6}(?!\S))[^\s:"']{1,100}:)[^\s"']+/g,
        `$1${MASK}`,
      )
      .replace(
        /(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]{0,300}?[ \t]-p)(?=\S)(?!\d{1,5}:\d|rint\b)(?:"[^"\n]*"|'[^'\n]*'|\S+)/g,
        `$1${MASK}`,
      )
      .replace(/(\bsshpass[ \t]+-p[ \t]*)(?:"[^"\n]*"|'[^'\n]*'|\S+)/g, `$1${MASK}`)
      .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\s=;]{1,100}=[^\n"'|]+/gi, `$1${MASK}`)
      // user:password@ in a URL; "host:4873/npm/@scope" is a port and a path: there "@" starts a path part.
      .replace(
        /(:\/\/)(?!(?:localhost|[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}):\d{1,5}\/(?:[^\s@]{0,256}\/)?@)(?:[^\s/@:]{0,256}:\S{0,256}|[^\s/@]+)@/g,
        `$1${MASK}@`,
      )
      .replace(
        /(?<![\w-])(?!--?(?:primary|foreign|sort|partition)[_-]?key(?![\w-]))(--?[\w-]{0,40}(?:password|passwd|passphrase|pwd|secret|token|key)(?:[ \t]*=[ \t]*|[ \t]+))(?!--)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi,
        `$1${MASK}`,
      )
      // The same option between marks; there the next word is often prose, so only one with a digit.
      .replace(
        /(?<![\w-])(--?[\w-]{0,40}(?:password|passwd|passphrase|pwd|secret|token|key)["'`*]{1,3}(?:,[ \t]*|[ \t]+))(?!--)(?=\S{0,200}\d)\S+/gi,
        `$1${MASK}`,
      )
      .replace(AUTHORIZATION, `$1$2${MASK}`)
      .replace(/\b(Basic[ \t]+)[A-Za-z0-9+/]{6,}={1,2}(?![\w=])/g, `$1${MASK}`)
      .replace(NEXT_LINE, `$1${MASK}`)
      .replace(VARIABLE, `$1${MASK}`)
      .replace(ELEMENT, `$1${MASK}`)
      .replace(NAMED, `$1$2${MASK}`)
      .replace(PASS, `$1${MASK}`)
      .replace(SPOKEN, `$1${MASK}`)
      .replace(PWD, (found: string, name: string, separator: string, value: string) =>
        FOLDER.test(value) ? found : `${name}${separator}${MASK}`,
      )
      .replace(CELL, `$1${MASK}`),
  );
/** No hidden characters; anything that looks like a secret is replaced (relay redaction patterns, and the short forms they miss). */
export const clean = (text: string) =>
  maskNamed(
    SECRET_PATTERNS.reduce(
      (out, pattern) =>
        out.replace(pattern, (found: string, at: number, all: string) =>
          // The provider key and Bearer patterns have a prefix of their own: there a name of words is no excuse.
          (/^(?:sk-|bearer\s)/i.test(found) ? insideWord(found, at, all) : ordinaryName(found)) ? found : MASK,
        ),
      // First: a long path is then judged without the name, and the rest of it stays.
      hideHomes(
        stripZeroWidth(text)
          .replace(/\r\n?/g, "\n")
          .replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u00a0\u2007\u202f]/gu, (c) => (c === "\n" || c === "\t" ? c : " ")),
        MASK,
        homeRest,
      ),
    ),
  );
const line = (text: string) => clean(text).replace(/\s+/g, " ").trim();

export interface Draft {
  name: string;
  version: string;
  permissions: string[];
  /** Sorted by path, as the registry bundles them. */
  files: Array<{ path: string; content: string }>;
  bundle: string;
  sha256: string;
  /** Settings of the job that were not copied, and whether text was masked: for the person who edits the draft. */
  omitted: string[];
  masked: boolean;
  /** The same two facts as fixed English text, for the JSON output. */
  notes: string[];
}

export interface DraftRequest {
  name: string;
  version?: string;
  description?: string;
}

/** One plain YAML value: ": " and " #" would end it for a strict reader. */
function describe(text: string): string {
  const description = line(text)
    .replace(/:(?=\s|$)/g, " -")
    .replace(/\s#+/g, " ")
    .slice(0, 500)
    .replace(/[\s:]+$/, "");
  return /^[\p{L}\p{N}]/u.test(description)
    ? description
    : refuse("the description must start with a letter or a digit");
}

/** Everything that can be refused without the run. Call it before the platform is read. */
export function checkRequest({ name, version = "0.1.0", description }: DraftRequest): void {
  if (!isSkillName(name) || name.endsWith("-"))
    refuse("a skill name uses lowercase letters, digits and dashes, at most 64");
  if (!SEMVER_RE.test(version)) refuse("the version must look like 1.2.3 or 1.2.3-beta");
  // The installer's permission rules also refuse names that look like a secret.
  if (!probe(name, "0.1.0", "x")) refuse('a skill cannot be installed under the name "{0}"; choose another name', name);
  if (!probe("x", version, "x"))
    refuse('a skill cannot be installed with the version "{0}"; choose another version', version);
  if (description !== undefined) describe(description);
}

const provenanceText = (p: unknown) => `${JSON.stringify(p, null, 2)}\n`;

export function buildDraft(source: RunSource, want: DraftRequest): Draft {
  checkRequest(want);
  const { name, version = "0.1.0" } = want;
  const description = describe(want.description ?? `Repeat the reviewed job ${source.playbookName}`);
  const permissions = source.provenance.permissionsUsed;
  const notes: string[] = [];
  const omitted = new Set<string>();
  const body = [
    `# ${name}`,
    "",
    "Follow these steps in order. They come from one reviewed run; see provenance.json.",
    "",
  ];
  source.steps.forEach((step, i) => {
    body.push(`## ${i + 1}. ${line(step.name) || "Step"}`, "");
    if (step.agentRole.trim()) body.push(`Role: ${line(step.agentRole)}`, "");
    const settings = step.config && typeof step.config === "object" && !Array.isArray(step.config) ? step.config : null;
    if (step.config != null && !settings) omitted.add("config");
    for (const [key, value] of Object.entries(settings ?? {})) {
      if (TEXT_KEYS.includes(key) && typeof value === "string") {
        if (value.trim()) body.push(clean(value).trim(), "");
      } else omitted.add(line(key).slice(0, 64));
    }
  });
  const text = body.join("\n").trim();
  if (text.length > SKILL_BODY_MAX)
    refuse("the job's instructions are longer than the {0} characters an agent keeps", SKILL_BODY_MAX);
  const masked = text.includes(MASK) || description.includes(MASK);
  if (omitted.size) notes.push(`step settings not copied: ${[...omitted].sort().join(", ")}`);
  if (masked) notes.push("text that looks like a secret was masked");
  const skillMd = `---\nname: ${name}\ndescription: ${description}\npermissions: ${permissions.join(", ")}\n---\n\n${text}\n`;
  // The same reader the installer uses: a draft it would refuse is never written.
  const declared = declaredPermissions(skillMd, name, version);
  if (declared?.join() !== permissions.join()) refuse("the permissions line does not match the tools the run used");
  const files = [
    { path: "SKILL.md", content: skillMd },
    { path: "provenance.json", content: provenanceText(source.provenance) },
  ];
  const bundle = JSON.stringify({ files, format: 1 }); // the registry's bundleBytes key order
  return {
    name,
    version,
    permissions,
    files,
    bundle,
    sha256: sha256(bundle),
    omitted: [...omitted].sort(),
    masked,
    notes,
  };
}

// ── signing (only with a key the caller passes) ─────────────────────────────

/** An ed25519 private key (PKCS8 PEM) from a file the caller named. The file's content never appears in an error. */
export function readSigningKey(path: string): KeyObject {
  let pem: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 16_384) return refuse("the signing key must be a small regular file");
    if (process.platform !== "win32" && info.mode & 0o077)
      return refuse("other users can read the signing key file; run chmod 600 on it first");
    pem = readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof MarketError) throw error;
    return refuse("cannot read the signing key file");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {
    /* reported below without details */
  }
  return key?.asymmetricKeyType === "ed25519"
    ? key
    : refuse("the signing key must be an ed25519 private key (PKCS8 PEM, not encrypted)");
}

export interface SignedDraft {
  pkg: RegistryPackage;
  publicKey: string;
}

/**
 * Sign the draft as the registry signs an approved version (platform signing.ts, manifestFor), so the CLI's own
 * verifyPackage accepts it for the matching public key and for no other. A draft read from an unofficial host is not signed.
 */
export function signDraft(
  draft: Draft,
  key: KeyObject,
  publisher: string,
  apiUrl: string,
  now = () => new Date(),
  registryKeys: string[] = [builtinPins().active, builtinPins().standby, registryKey()],
): SignedDraft {
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    refuse("the signing key must be an ed25519 private key (PKCS8 PEM, not encrypted)");
  if (!isSkillName(publisher)) refuse("a signed draft needs --publisher <handle>");
  if (classifyApiHost(apiUrl).kind !== "official") refuse("a run from an unofficial host cannot be signed");
  const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
  // Its signature means "the registry scanned and approved this", which nobody did with a draft.
  if (registryKeys.includes(publicKey)) refuse("the registry's own key cannot sign a draft");
  const signedManifest = canonicalJson({
    name: draft.name,
    version: draft.version,
    sha256: draft.sha256,
    publisher,
    trust: "COMMUNITY",
    approvedAt: now().toISOString(),
    files: draft.files.map((f) => ({ path: f.path, size: Buffer.byteLength(f.content), sha256: sha256(f.content) })),
  });
  const pkg = {
    name: draft.name,
    version: draft.version,
    sha256: draft.sha256,
    bundle: draft.bundle,
    signedManifest,
    signature: sign(null, Buffer.from(signedManifest), key).toString("base64"),
  };
  verifyPackage(pkg, { name: draft.name, version: draft.version }, publicKey);
  return { pkg, publicKey };
}

/**
 * The draft's text lies on disk under a name that no agent reads as a skill, so a draft folder that some project links to
 * is still not live. In the bundle it has its real name.
 */
const onDisk = (path: string) => join("skill", path === "SKILL.md" ? "SKILL.md.draft" : path);

// ── writing ─────────────────────────────────────────────────────────────────

const SKILL_HOMES = [".braavo", ".claude", ".codex", ".agents"];
/** The skills folders of the user (also a moved Claude or Codex folder), the current folder and these projects. */
export const skillFolders = (projects: string[]): string[] => [
  ...[homedir(), process.cwd(), ...projects].flatMap((base) => SKILL_HOMES.map((home) => join(base, home, "skills"))),
  ...[process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME].flatMap((home) => (home ? [join(home, "skills")] : [])),
];

/**
 * A path as typed, as it reads at each link on the way, and where it ends. It is walked name by name as the system does:
 * ".." in a link target leaves the folder that was really reached. A target may be missing: links are read, not opened.
 * Stops after 64 links; the system follows fewer.
 */
function linkSteps(path: string): string[] {
  const typed = resolve(path);
  const steps = [typed];
  const names = (p: string) => p.slice(parse(p).root.length).split(sep === "\\" ? /[\\/]/ : sep);
  let at = parse(typed).root;
  let rest = names(typed);
  let links = 0;
  while (rest.length && links <= 64) {
    const [name, ...after] = rest;
    rest = after;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      at = dirname(at);
      continue;
    }
    const entry = join(at, name);
    let target: string;
    try {
      target = readlinkSync(entry);
    } catch {
      at = entry; // not a link, or not there
      continue;
    }
    // As text only while no ".." follows: text cannot tell which folder that one leaves.
    if (!after.includes("..")) steps.push(join(entry, ...after));
    links++;
    if (isAbsolute(target)) at = parse(target).root;
    rest = [...names(target), ...after];
  }
  steps.push(at);
  try {
    steps.push(realpathSync.native(typed)); // the system's own answer, when the path exists
  } catch {
    /* not there yet, or links in a circle */
  }
  return steps;
}

/** Every link in a folder, also in its subfolders: a skill, or a file of it, can be a link to a place outside. */
function linksIn(folder: string, depth = 4): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink()) return [path, join(path, "SKILL.md")];
      return entry.isDirectory() && depth > 1 ? linksIn(path, depth - 1) : [];
    });
  } catch {
    return []; // not there, or not readable
  }
}

/**
 * A draft inside a skills folder would be live at once, without signature or authority. A folder can be reached under
 * more than one path, so every step of the way is checked, against each known skills folder, each link in one, and the
 * usual folder names. Returns the check for one path.
 */
function outsideSkills(live: string[]): (out: string) => void {
  // Names that a disk may treat as equal compare as equal; macOS also has two prefixes that lead to the same place.
  const forms = (p: string) =>
    linkSteps(p).map((x) =>
      x
        .normalize("NFKC")
        .toUpperCase()
        .toLowerCase()
        .replace(/^(?:\/\.nofollow|\/system\/volumes\/data)+(?=\/)/, ""),
    );
  const folders = [...new Set(live.flatMap((f) => [f, ...linksIn(f)]).flatMap(forms))];
  const isLive = (path: string) => {
    const parts = path.split(sep);
    return (
      folders.some((f) => path === f || path.startsWith(f + sep)) ||
      parts.some((p, i) => p === "skills" && SKILL_HOMES.includes(parts[i - 1]))
    );
  };
  return (out) => {
    // The draft's own skill folder is one level down.
    if (
      [out, join(out, "skill"), join(out, "skill", "SKILL.md"), join(out, onDisk("SKILL.md"))]
        .flatMap(forms)
        .some(isLive)
    )
      refuse("choose a folder outside the skills folders: a draft is not an installed skill");
  };
}

/**
 * Write <out>/skill/{SKILL.md.draft,provenance.json} and <out>/skill-package.json. The folder must not exist. An unsigned
 * package carries `signed: false` and no signature fields, so nothing can mistake it for a registry package.
 * `live`: the skills folders that are read on this machine.
 */
export function writeDraft(out: string, live: string[], draft: Draft, signed?: SignedDraft): string {
  const check = outsideSkills(live);
  check(out);
  let parent: string;
  try {
    parent = realpathSync.native(dirname(resolve(out)));
  } catch {
    return refuse("the output folder's parent does not exist");
  }
  const target = join(parent, basename(resolve(out)));
  check(target); // the system's own answer, once more
  try {
    mkdirSync(target, { mode: 0o700 });
  } catch {
    return refuse("cannot create {0}; choose a new folder", target);
  }
  try {
    const put = (path: string, content: string) =>
      writeFileSync(join(target, path), content, { mode: 0o600, flag: "wx" });
    mkdirSync(join(target, "skill"), { mode: 0o700 });
    for (const f of draft.files) put(onDisk(f.path), f.content);
    const { name, version, sha256: digest, bundle } = draft;
    put(
      "skill-package.json",
      `${JSON.stringify(signed ? { signed: true, publicKey: signed.publicKey, ...signed.pkg } : { signed: false, name, version, sha256: digest, bundle }, null, 2)}\n`,
    );
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
  return target;
}

// ── checking a draft ────────────────────────────────────────────────────────

const provenanceSchema = z.object({
  contract: z.literal(PROVENANCE_CONTRACT),
  source: z.string().regex(/^[\w.:[\]-]{1,300}$/),
  run: z.object({
    id,
    completedAt: time.nullable(),
    resultStatus: resultStatus.nullable(),
    commits: z.array(z.string().regex(/^[A-Za-z0-9]{1,100}$/)),
  }),
  review: z.object({ reviewer: id, reviewedAt: time, startedBy: id, activityId: id }),
  playbook: z.object({ id, capturedBy: id, capturedAt: time, definitionDigest: hash, agentsDigest: hash }),
  evidence: z.object({ packHash: hash, receiptHash: hash }),
  permissionsUsed: z.array(z.string()).min(1),
  platform: platformSchema.optional(),
});
const packageText = {
  name: z.string().refine(isSkillName),
  version: z.string().regex(SEMVER_RE),
  sha256: hash,
  bundle: z.string(),
};
const draftPackageSchema = z.discriminatedUnion("signed", [
  z.object({ signed: z.literal(false), ...packageText }),
  z.object({
    signed: z.literal(true),
    publicKey: z.string(),
    signedManifest: z.string(),
    signature: z.string(),
    ...packageText,
  }),
]);
const bundleSchema = z.object({
  format: z.literal(1),
  files: z.tuple([
    z.object({ path: z.literal("SKILL.md"), content: z.string() }),
    z.object({ path: z.literal("provenance.json"), content: z.string() }),
  ]),
});
const MAX_DRAFT_FILE = 4 * 1024 * 1024;

const fromOfficialHost = ({ source }: Provenance) => {
  try {
    return classifyApiHost(`https://${source}`).kind === "official";
  } catch {
    return false;
  }
};

export interface CheckedDraft {
  name: string;
  version: string;
  sha256: string;
  permissions: string[];
  provenance: Provenance;
  platformCheck: PlatformCheck;
  reviewerSetUpAgents: boolean | null;
  jobCreatorUnknown: boolean | null;
  /** The key that signed the package. It says who holds that key, nothing about the registry. */
  publicKey?: string;
}

/**
 * Reads a folder written by writeDraft and refuses it unless its files, hash, permissions, provenance and signatures
 * agree. Works without a connection. With `platformKey` (base64 SPKI) the platform's statement must be there and verify.
 * `pinnedKey` asks the same of a draft that names the official host. The host is not signed, so a draft that names another
 * one is held to the pinned key too: when that does not verify it, the result is "unchecked" or "none", and `draftExit`
 * makes sure that this does not look like success. Without a key the statement is only compared.
 */
export function checkDraft(dir: string, platformKey = "", pinnedKey = ""): CheckedDraft {
  const readText = (path: string): string => {
    let fd: number | undefined;
    try {
      fd = openSync(join(dir, path), "r");
      const info = fstatSync(fd);
      if (info.isFile() && info.size <= MAX_DRAFT_FILE) return readFileSync(fd, "utf8");
    } catch {
      /* reported below */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return refuse("that folder is not a skill draft: {0}", path);
  };
  const parse = <T>(text: string, schema: z.ZodType<T>, path: string): T => {
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      return refuse("that folder is not a skill draft: {0}", path);
    }
  };
  if (platformKey && !spkiKey(platformKey)) refuse("the public key must be one line of base64 (ed25519, SPKI)");
  const pkg = parse(readText("skill-package.json"), draftPackageSchema, "skill-package.json");
  const { files } = parse(pkg.bundle, bundleSchema, "skill-package.json");
  if (sha256(pkg.bundle) !== pkg.sha256) refuse("{0} was changed after the draft was written", "skill-package.json");
  for (const file of files) {
    const path = onDisk(file.path);
    if (readText(path) !== file.content) refuse("{0} was changed after the draft was written", path);
  }
  // A file beside them, such as a real SKILL.md, would be covered by no hash and no signature.
  const known = ["skill", "skill-package.json", ...files.map((f) => onDisk(f.path))];
  const extra = [".", "skill"]
    .flatMap((sub) => readdirSync(join(dir, sub), { withFileTypes: true }).map((f) => ({ f, path: join(sub, f.name) })))
    .find(({ f, path }) => !known.includes(path) && !(f.name === ".DS_Store" && f.isFile()))?.path;
  if (extra) refuse("the draft folder holds a file that is not part of the draft: {0}", line(extra));
  const provenance = parse(files[1].content, provenanceSchema, "skill/provenance.json");
  // As writeDraft wrote it: no fact twice (a reader sees the first, a parser the last) and none that nothing checks.
  const raw = JSON.parse(files[1].content);
  if (files[1].content !== provenanceText(raw) || canonicalJson(raw) !== canonicalJson(provenance))
    refuse("that folder is not a skill draft: {0}", "skill/provenance.json");
  if (!provenance.platform && provenance.run.resultStatus === "UNVERIFIED")
    refuse("no machine check confirmed this run and the platform signed no statement about it");
  const official = fromOfficialHost(provenance);
  if (!provenance.platform && (platformKey || (pinnedKey && official)))
    refuse("the draft holds no statement signed by the platform, so the key has nothing to check");
  const permissions = declaredPermissions(files[0].content, pkg.name, pkg.version);
  if (!permissions || permissions.join() !== provenance.permissionsUsed.join())
    return refuse("the permissions line does not match the tools the run used");
  if (pkg.signed) {
    try {
      verifyPackage(pkg, { name: pkg.name, version: pkg.version }, pkg.publicKey);
    } catch {
      refuse("the package signature does not verify");
    }
  }
  const { platform } = provenance;
  const pinFits = !!platform && !!pinnedKey && verifySignature(platform.statement, platform.signature, pinnedKey);
  return {
    name: pkg.name,
    version: pkg.version,
    sha256: pkg.sha256,
    permissions,
    provenance,
    ...(platform
      ? checkStatement(provenance, platform, platformKey || (official || pinFits ? pinnedKey : ""))
      : { platformCheck: "none" as const, reviewerSetUpAgents: null, jobCreatorUnknown: null }),
    ...(pkg.signed ? { publicKey: pkg.publicKey } : {}),
  };
}

/**
 * The exit code of a draft that was not refused. A build with a pinned key can check, so a draft it did not check is no
 * success for a script. `pinned`: this build has a pin, also when it cannot be used (a broken key rotation).
 */
export const draftExit = (check: PlatformCheck, pinned: boolean): number =>
  pinned && check !== "verified" ? EXIT.VERIFICATION_FAILED : EXIT.OK;
