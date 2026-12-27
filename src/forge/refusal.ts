/**
 * R1-REASONS: why the server refused, stopped or failed something. Beside its old English text the server sends `errorReason`, a code
 * and the values its sentence needs. An older server sends no such field and a newer one may send a code nobody here knows: then a
 * general sentence stands above the server's own text. No sentence claims more about money, sending or a stop than its code proves.
 */
import { numberText, t } from "./locale";
import { sanitize } from "./tui/theme";

export type ErrorReason = { code: string; params: Record<string, string | number> };

/** undefined: an older server, it sends no such field. null: the server knows no reason for its text, or nobody can read it. */
export function readReason(value: unknown): ErrorReason | null | undefined {
  if (value === undefined || value === null) return value;
  const { code, params } = value as { code?: unknown; params?: unknown };
  if (typeof code !== "string" || !code) return null;
  const given = params && typeof params === "object" && !Array.isArray(params) ? Object.entries(params) : [];
  return { code, params: Object.fromEntries(given.filter(([, v]) => typeof v === "string" || typeof v === "number")) as ErrorReason["params"] };
}

type Kind = "money" | "count" | "name";
/** `detail`: the sentence is said of several reasons, so the server's own text stands below it. */
type Sentence = { text: string; values?: readonly (readonly [string, Kind])[]; detail?: true };

const UNREADABLE = "A spend limit or a stop setting could not be checked, so this did not go on. Try again later.";
const MONTH = "The monthly spend limit leaves no room for this. Raise the limit or wait for the next month.";
const BUDGET_USED = "What is left of the budget is not enough for this. Raise the budget, then start again.";
const COMPANY = "This needs an active company. Choose one, then try again.";
const CHANGED = "The run has changed in the meantime. Look at it again, then try again.";
const NO_CALL = "No phone call was placed.";
const JOB_LIMIT: Sentence = { text: "A limit set for this task is used up, so it did not go on. Check the limits of the task, then start again.", detail: true };

/** The same codes and sentences as on the web (`lib/refusal.ts`). */
const SENTENCES = new Map<string, Sentence>([
  ["RUN_LIMIT_TOO_SMALL", { text: "The limit of this run, {0}, is too small. This call can cost up to {1}, and {2} is left for it. Set the limit to at least {3}.",
    values: [["limitUsd", "money"], ["callUsd", "money"], ["leftUsd", "money"], ["neededUsd", "money"]] }],
  ["MONTH_LIMIT_REACHED", { text: MONTH }],
  ["RUN_BUDGET_NO_ROOM", { text: MONTH }],
  ["JOB_BUDGET_EXHAUSTED", { text: BUDGET_USED, detail: true }],
  ["RUN_BUDGET_EXHAUSTED", { text: BUDGET_USED }],
  ["ACTION_OVER_BUDGET", { text: BUDGET_USED }],
  ["RUN_COST_SHARE", { text: "This run has cost {0}. That is more than {1}% of its budget of {2}, so it was stopped.",
    values: [["costUsd", "money"], ["percent", "count"], ["budgetUsd", "money"]] }],
  ["CONNECTOR_CAP_REACHED", { text: "The spend cap of this connector is reached, so this action was not run. Raise the cap in the marketplace settings.", detail: true }],
  ["BUDGET_INVALID", { text: "The budget is not valid. Correct it, then try again.", detail: true }],
  ["SPEND_BUDGET_UNREADABLE", { text: UNREADABLE }],
  ["RUN_BUDGET_UNREADABLE", { text: UNREADABLE }],
  ["STOP_UNREADABLE", { text: UNREADABLE }],
  ["SPEND_UNAVAILABLE", { text: UNREADABLE }],
  ["OWN_KEY_NEEDED", { text: "This needs a provider key of your own. Add one in the settings or check the one that is there." }],
  ["MEMBER_KEY_NEEDED", { text: "The personal provider key that this call needs could not be used here. Check the key in the settings, or ask the person it belongs to." }],
  ["SPEND_PRICE_UNKNOWN", { text: "The price of this model is not known, so no spend limit can be kept with it. Choose another model." }],
  ["TEAM_MODEL_DENIED", { text: "The rules of your team do not allow this model. Choose another one or ask an admin." }],
  ["SPEND_COMPANY_NEEDED", { text: COMPANY }],
  ["SPEND_COMPANY_INACTIVE", { text: COMPANY }],
  ["SPEND_COST_WAITING", { text: "The cost of an earlier call was not known, so this paid call waited. If it is still missing, an admin can enter it." }],
  ["SPEND_HALTED", { text: "Paid calls were stopped for this workspace. If they still are, an admin can contact support." }],
  ["SCOPE_STOPPED", { text: "The global Stop was on, so this did not go on. If it is still on, an admin can lift it." }],
  ["AGENT_LOCKED", { text: "The agent “{0}” was locked, so this did not go on. If it is still locked, an admin can unlock it.", values: [["agent", "name"]] }],
  ["STOPPED_BY_SUPPORT", { text: "This work was stopped by support. Contact support to go on." }],
  ["STEP_FAILURES", { text: "The run was stopped after {0} failed steps in a row. Look at their errors before you start again.", values: [["count", "count"]] }],
  ["RUN_TIMED_OUT", { text: "The run reached its time limit and was stopped.", detail: true }],
  ["RUN_STOPPED", { text: "The run was stopped." }],
  ["RUN_CHANGED", { text: CHANGED }],
  ["STEP_ATTEMPT_SUPERSEDED", { text: CHANGED }],
  ["ACTION_NOT_RUN", { text: "This action was not run.", detail: true }],
  ["CALL_NOT_SENT", { text: "A safety check refused this call before it was sent.", detail: true }],
  ["VOICE_AGENT_DISABLED", { text: NO_CALL, detail: true }],
  ["VOICE_AGENT_INACTIVE", { text: NO_CALL, detail: true }],
  ["VOICE_CALL_LIMIT", { text: NO_CALL, detail: true }],
  ["VOICE_QUOTA_UNREADABLE", { text: NO_CALL, detail: true }],
  ["OUTSIDE_CALL_WINDOW", { text: NO_CALL, detail: true }],
  // It may have been paid: never "nothing happened".
  ["SPEND_OUTCOME_UNKNOWN", { text: "It is not certain how this call ended or what it cost. It may already have been charged. Check with the provider before you try again.", detail: true }],
  ["SPEND_STOPPED", { text: "A spending limit has been reached. Raise the limit, then try again." }],
  ["RUN_LOOP_LIMIT", { text: "The limit on how much the agents may do in one run was reached. To go on, start the job as a new run." }],
  // Steps beside this one may still have spent something, so nothing is said about money already spent.
  ["cost-limit-not-enforced", { text: "The cost limit you approved can no longer be guaranteed, so this did not go on. Start the run again to see the current limit." }],
]);

/** Whose limit it is, when the server says that. */
const LIMIT_OF = new Map([
  ["tenant", "It is the limit of the whole workspace."],
  ["company", "It is the limit of the company."],
  ["project", "It is the limit of the project."],
  ["agent", "It is the limit of the agent."],
  ["run", "It is the limit of this run."],
  ["job", "It is the budget of the task."],
]);
const SCOPED = new Set(["SPEND_STOPPED", "MONTH_LIMIT_REACHED", "RUN_BUDGET_NO_ROOM"]);

/** A job stops at its money, or at its time, steps, tokens or retries: only the first is "raise the budget". */
const sentenceOf = ({ code, params }: ErrorReason): Sentence | undefined =>
  code === "JOB_BUDGET_EXHAUSTED" && params.limit !== "usd" ? JOB_LIMIT : SENTENCES.get(code);

/** A value as it is shown; undefined when it is missing or of another kind. An amount is never rounded to less than the server wrote. */
function shown(value: string | number | undefined, kind: Kind): string | undefined {
  if (kind === "name") return typeof value === "string" && sanitize(value).trim() ? sanitize(value) : undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return kind === "money" ? numberText(value, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 }) : numberText(value);
}

/** The sentence of a code; null when there is none, or when a value it needs is missing. */
export function reasonSentence(reason: ErrorReason): string | null {
  const sentence = sentenceOf(reason);
  if (!sentence) return null;
  const values = (sentence.values ?? []).map(([name, kind]) => shown(reason.params[name], kind));
  if (values.includes(undefined)) return null;
  const said = t(sentence.text, ...values);
  const scope = SCOPED.has(reason.code) ? LIMIT_OF.get(String(reason.params.scope)) : undefined;
  // Japanese and Chinese put no space between two sentences.
  return scope ? `${said}${said.endsWith("。") ? "" : " "}${t(scope)}` : said;
}

const detail = (text: string): string => `\n  ${sanitize(text).trim()}`;
/** The server's own text below a general sentence. */
export const serverSaid = (text: string): string => `${t("The server’s message:")}${detail(text)}`;

/** A text of the server and its reason in the person's words, one or two lines. An empty text without a reason is said to be one. */
export function reasonWords(text: unknown, given?: unknown): string {
  const own = typeof text === "string" && sanitize(text).trim() ? text : null;
  const reason = readReason(given);
  const sentence = reason ? reasonSentence(reason) : null;
  if (!sentence) return own ? serverSaid(own) : t("The server gives no reason.");
  return own && sentenceOf(reason!)?.detail ? sentence + detail(own) : sentence;
}

/**
 * Statuses with a reason. A run that goes on, and one a person cancelled, may still carry the error of an earlier try: cancelling
 * writes no error, so what stands there is never why it was cancelled.
 */
const ENDED = new Set(["FAILED", "STOPPED"]);
type Row = { id?: unknown; status?: unknown; error?: unknown; errorReason?: unknown };
/** Why a run ended; null when it ended well, still runs, was cancelled, or was stopped without a text. */
export function runReason(run: Row): string | null {
  if (!ENDED.has(String(run.status))) return null;
  return run.error || run.errorReason || run.status === "FAILED" ? reasonWords(run.error, run.errorReason) : null;
}

/**
 * The list of runs carries the text of an error without its reason; one run carries both. The reason follows from the text alone, so
 * one run is read per text. An older server or a failed read ends it: then the text itself is shown.
 */
export async function withListReasons<T extends Row>(rows: readonly T[], read: (id: string) => Promise<unknown>): Promise<T[]> {
  const first = new Map<string, string>();
  for (const { id, status, error, errorReason } of rows) {
    if (ENDED.has(String(status)) && typeof id === "string" && typeof error === "string" && error && errorReason === undefined && !first.has(error)) first.set(error, id);
  }
  const reasons = new Map<string, unknown>();
  const look = async ([error, id]: readonly [string, string]): Promise<boolean> => {
    const run = await read(id).catch(() => null) as Row | null;
    if (!run || run.error !== error || run.errorReason === undefined) return false;
    reasons.set(error, run.errorReason);
    return true;
  };
  const [probe, ...rest] = first;
  if (probe && await look(probe)) await Promise.all(rest.map(look));
  return rows.map(row => typeof row.error === "string" && reasons.has(row.error) ? { ...row, errorReason: reasons.get(row.error) } : row);
}
