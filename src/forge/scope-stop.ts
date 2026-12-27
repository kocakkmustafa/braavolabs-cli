/**
 * ONY-05 / BRA-230: the server's global Stop and agent locks (`/governance/scope-stop`).
 *
 * The server decides everything: who may stop and release, what is in scope and when running work ends. This
 * client shows its answer. A state that could not be read is "unknown", never "running normally"; a stop whose
 * answer was lost may be on. Not the same as `braavo stop <runId>` (one run) or `braavo company stop` (this
 * computer's own agents).
 */
import { ApiError, apiFetch, type FetchLike } from "./client";
import { assertHostSafeForCredentials, type Config } from "./config";
import { dateText, t } from "./locale";
import { lostReason, refusalWords } from "./request-words";
import { sanitize } from "./tui/theme";

export type StopTarget = { scope: "tenant" } | { scope: "company" | "agent"; id: string };
export interface Latch {
  id: string; scope: "tenant" | "company" | "agent"; targetId: string; targetName: string | null;
  reason: string | null; engagedBy: string; engagedByName: string | null; engagedAt: string;
}
export type StopAction = { kind: "list" } | { kind: "stop" | "release"; target: StopTarget };

const PATH = "/governance/scope-stop";
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const textOrNull = (v: unknown): string | null => (text(v) ? v : null);

/** `undefined` = not a valid call. */
export function parseStopArgs(args: readonly string[]): StopAction | undefined {
  if (args.length === 0 || (args.length === 1 && args[0] === "list")) return { kind: "list" };
  const release = args[0] === "release";
  const [scope, id, ...rest] = release ? args.slice(1) : args;
  if (rest.length) return undefined;
  const kind = release ? "release" : "stop";
  if (scope === "team") return id === undefined ? { kind, target: { scope: "tenant" } } : undefined;
  if (scope !== "company" && scope !== "agent") return undefined;
  return id && id.length <= 64 ? { kind, target: { scope, id } } : undefined;
}

/**
 * The argument reader gives every `--flag` the next word as its value, so `--json release team --yes` would read as
 * "stop the team". A flag this command does not know, or a switch that swallowed a word, is not a valid call.
 */
export function stopFlagsValid(flags: Readonly<Record<string, string | boolean>>, action: StopAction): boolean {
  return Object.entries(flags).every(([name, value]) =>
    name === "json" || name === "allow-custom-host" ? value === true
      : name === "yes" ? value === true && action.kind !== "list"
        : name === "reason" ? action.kind === "stop" && typeof value === "string" && value.trim() !== "" && value.trim().length <= 500
          : name === "api" && typeof value === "string" && value !== "");
}

/** The scope in words, for the confirmation. */
export function describeAction(action: Extract<StopAction, { target: StopTarget }>): string {
  const { target, kind } = action;
  if (kind === "release") {
    return target.scope === "tenant" ? t("release the stop of the whole team")
      : target.scope === "company" ? t("release the stop of company {0}", target.id) : t("release the lock of agent {0}", target.id);
  }
  return target.scope === "tenant" ? t("stop all work of the whole team, in every company")
    : target.scope === "company" ? t("stop all work of company {0}", target.id) : t("lock agent {0} and stop every run that can use it", target.id);
}

/** One entry the CLI cannot read makes the whole state unknown: a stop must not disappear from the list. */
export function readLatches(body: unknown): Latch[] {
  const list = (body as { latches?: unknown } | null)?.latches;
  const bad = () => new ApiError(502, t("The server's answer could not be read."));
  if (!Array.isArray(list)) throw bad();
  return list.map((l) => {
    if (!l || !text(l.id) || !text(l.targetId) || !text(l.engagedBy) || !text(l.engagedAt)
      || (l.scope !== "tenant" && l.scope !== "company" && l.scope !== "agent")) throw bad();
    return { id: l.id, scope: l.scope, targetId: l.targetId, targetName: textOrNull(l.targetName), reason: textOrNull(l.reason),
      engagedBy: l.engagedBy, engagedByName: textOrNull(l.engagedByName), engagedAt: l.engagedAt };
  });
}

export function latchText(l: Latch): string {
  const named = l.targetName ? `${sanitize(l.targetName)} (${sanitize(l.targetId)})` : sanitize(l.targetId);
  const what = l.scope === "tenant" ? t("Stopped: the whole team") : l.scope === "company" ? t("Stopped: company {0}", named) : t("Locked: agent {0}", named);
  return [what,
    `  ${t("by {0}, since {1}", sanitize(l.engagedByName ?? l.engagedBy), dateText(l.engagedAt))}`,
    ...(l.reason ? [`  ${t("Reason: {0}", sanitize(l.reason))}`] : [])].join("\n");
}

/** A program that asked for JSON reads the server's text as it was written (the last line in braavo.ts keeps the same rule). */
const inWords = (error: ApiError): string => process.argv.includes("--json") ? error.message : refusalWords(error);

type Deps = { cfg: Config; fetchImpl?: FetchLike };

/** Refused before anything is sent: no "unknown" and no "may have happened", but the reason and its own exit code. */
const assertHost = ({ cfg }: Deps) => assertHostSafeForCredentials(cfg.apiUrl, { allowCustomHost: cfg.allowCustomHost });
const notOffered = () => new ApiError(404, t("This server does not offer the global Stop."));
const notOfferedOrUnknown = () => new ApiError(404, t("This server does not offer the global Stop, or it does not know this company or agent."));

export async function listStops(d: Deps): Promise<Latch[]> {
  assertHost(d);
  try {
    return readLatches(await apiFetch(PATH, d));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw notOffered();
    if (error instanceof ApiError && error.status === 401) throw error;
    // Whatever went wrong: the reader must not take silence for "nothing is stopped".
    const why = lostReason(error) ?? (error instanceof ApiError ? inWords(error) : error instanceof Error ? error.message : String(error));
    throw new ApiError(error instanceof ApiError ? error.status : 503, `${t("What is stopped is unknown. This does not mean that work is running normally.")} ${why}`);
  }
}

const unclear = (why = "") =>
  new ApiError(502, `${t("No clear answer: the change may or may not have happened. Check with: {0}", "braavo stop-all")} ${why}`.trim());

/** A refusal (4xx) changed nothing and is passed on as it is; anything else without an answer is unclear. */
async function change(d: Deps, path: string, body: StopTarget & { reason?: string }): Promise<any> {
  assertHost(d);
  try {
    return await apiFetch(path, { ...d, method: "POST", body });
  } catch (error) {
    // The team itself cannot be missing: a 404 there is the switched-off feature. For a company or an agent it can be either.
    if (error instanceof ApiError && error.status === 404) throw body.scope === "tenant" ? notOffered() : notOfferedOrUnknown();
    if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
    throw unclear(lostReason(error) ?? (error instanceof ApiError ? inWords(error) : error instanceof Error ? error.message : String(error)));
  }
}

const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);

export interface StopResult { latchId: string; stopped: string[]; ended: string[]; failed: string[] }
export async function engageStop(d: Deps, target: StopTarget, reason?: string): Promise<StopResult> {
  const a = await change(d, PATH, { ...target, ...(reason ? { reason } : {}) });
  if (!a || a.scope !== target.scope || !text(a.latchId) || !ids(a.stopped) || !ids(a.ended) || !ids(a.failed)) throw unclear();
  return { latchId: a.latchId, stopped: a.stopped, ended: a.ended, failed: a.failed };
}
export async function releaseStop(d: Deps, target: StopTarget): Promise<string[]> {
  const a = await change(d, `${PATH}/release`, target);
  if (!a || a.success !== true || a.scope !== target.scope || !ids(a.released)) throw unclear();
  return a.released;
}

export function stopResultText(r: StopResult): string {
  return [t("The stop is on. Nothing new starts here until you release it."),
    t("Runs cancelled: {0}. Work already running ends at its next check.", r.stopped.length),
    ...(r.failed.length ? [t("Runs that could not be cancelled: {0}. The stop still refuses their next step.", r.failed.length)] : [])].join("\n");
}
export const releaseResultText = (released: string[]): string =>
  released.length ? t("Released. New work can start unless another stop covers it; cancelled runs stay cancelled.") : t("Nothing was stopped here, so nothing was released.");
