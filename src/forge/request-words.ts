/**
 * MAL-02: what became of a request, and how it is said. The error objects, the exit codes and what is sent stay as they are;
 * only the last line a person reads is written here. "Not carried out" is said only when that is certain.
 */
import { getLocale, t } from "./locale";
import { ranBefore, readReason, reasonSentence, reasonWords, serverSaid } from "./refusal";
import { RequestTimeoutError } from "./request-scope";
import { sanitize } from "./tui/theme";

/** not_sent: it never left. refused: the server said no before it did anything. unknown: it may have arrived. */
export type DeliveryState = "not_sent" | "refused" | "unknown";
type Fate = { state: DeliveryState; host: string; reads: boolean };

const fates = new WeakMap<object, Fate>();
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";

export function noteFate(error: unknown, fate: Fate): void {
  if (isObj(error)) fates.set(error, fate);
}
/** Without a note nobody knows. */
export const fateOf = (error: unknown): DeliveryState => (isObj(error) ? fates.get(error)?.state : undefined) ?? "unknown";

/** A 4xx is decided before anything is done; 408 and 499 come from something that gave up waiting. */
export const refuses = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 499;

/** Looking up the name, connecting and the TLS handshake all come before the first byte of the request. */
const BEFORE = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID"]);
/** True only when the request certainly did not leave this computer. */
export function neverArrived(error: unknown): boolean {
  const cause = isObj(error) ? error.cause : undefined;
  const before = (e: unknown): boolean => isObj(e) && (Array.isArray(e.errors) && e.errors.length ? e.errors.every(before)
    : BEFORE.has(String(e.code)) || e.syscall === "connect" || e.syscall === "getaddrinfo");
  return before(cause);
}

/** What fetch itself throws: "fetch failed", or "terminated" when the answer broke off. */
const lost = (e: unknown): e is TypeError => e instanceof TypeError && (e.message === "fetch failed" || e.message === "terminated");

/** One sentence about a lost connection; null for everything that is not one. */
export function lostReason(error: unknown): string | null {
  if (!lost(error)) return null;
  const cause = error.cause as { code?: unknown; name?: unknown } | undefined;
  const detail = [fates.get(error)?.host, cause?.code ?? cause?.name].filter(v => typeof v === "string" && v && v !== "Error").join(", ") || "?";
  return neverArrived(error) ? t("The server could not be reached ({0}). Check the connection.", detail)
    : t("The connection to the server broke before an answer came ({0}).", detail);
}

/** The last line of any command after a lost connection: what happened and what to do. Null: the error speaks for itself. */
export function lostWords(error: unknown): string | null {
  const why = lostReason(error);
  if (!why) return null;
  const fate = fates.get(error as object);
  if (!fate) return why;
  if (fate.reads) return `${why} ${t("Try again.")}`;
  return `${why} ${fate.state === "unknown" ? t("It is not known whether the request arrived. Check what happened before you send it again.") : t("The request was not carried out.")}`;
}

/** Refusals the server names by code alone. */
const CODES = new Map([
  ["SEAT_REQUIRED", "You need a seat in this team for this. Ask a workspace admin for one."],
  ["COMPUTER_REQUIRED", "This task runs on a computer, so it cannot be started here."],
  ["REQUEST_RESULT_GONE", "This request was already sent once and may have been paid, but its result is no longer available. Look whether it is there first: starting again may cost again."],
  ["REQUEST_OUTCOME_UNKNOWN", "This request was already sent once and may have been paid, but its result is no longer available. Look whether it is there first: starting again may cost again."],
  ["REQUEST_RUNNING", "This request is still being worked on. Run the same command again in a moment to get its result; it is not started a second time."],
  ["MODEL_NOT_OFFERED", "The provider no longer offers this model. Choose another one."],
]);
/** Texts of an older server that carry SCOPE_STOPPED but are not the global Stop. */
const OTHER_STOP = /(?:Agent ".+" is locked|Stop state could not be read|This work was stopped by support)$/s;
type Refused = { message: string; code?: string; reason?: unknown; fromServer?: true };
/**
 * A refused request in the person's words. The reason comes first: every stop has the code SCOPE_STOPPED, and only the reason tells a
 * lock, support or an unreadable stop apart. From an older server the text is good enough for an English reader; for the others
 * it stands below a sentence that says whose words it is. A message this program wrote itself stays as it is.
 */
export function refusalWords(error: Refused): string {
  const reason = readReason(error.reason);
  // Refused just now, so the Stop is on: said in the present here, and in the past of a run that ended earlier.
  // Not where earlier work may have cost money: "then try again" could do it twice.
  if (reason) return reason.code === "SCOPE_STOPPED" && !ranBefore(reason) ? t("The global Stop is on. An admin can lift it; then try again.") :reasonWords(error.message, reason);
  if (reason === undefined && getLocale() === "en") return error.message;
  const other = error.code === "SCOPE_STOPPED" && OTHER_STOP.test(error.message);
  const known = error.code === undefined || other ? undefined : CODES.get(error.code);
  // Only the text about a model names something, so it stays below ours.
  if (known) return `${t(known)}${error.code === "MODEL_NOT_OFFERED" ? `\n  ${sanitize(error.message)}` : ""}`;
  // Without a reason nobody knows whether an earlier model was paid before the Stop, so "then try again" is not said.
  const params: Record<string, number> = error.code === "SCOPE_STOPPED" ? { mayHaveCost: 1 } : {};
  const named = error.code === undefined || other ? null : { code: error.code, params };
  return named && reasonSentence(named) ? reasonWords(error.message, named) : error.fromServer ? serverSaid(error.message) : error.message;
}

/** What a command adds below its error, for example what became of the run. */
const outcomes = new WeakMap<object, { why?: string; said: string }>();
export function withOutcome<T>(error: T, said: string, why?: string): T {
  if (isObj(error)) outcomes.set(error, { said, why });
  return error;
}
export const outcomeOf = (error: unknown): { why?: string; said: string } | undefined => isObj(error) ? outcomes.get(error) : undefined;

/** Refusals of a repeated request: the first one may have started the run. */
const FIRST_MAY_RUN = new Set(["REQUEST_RESULT_GONE", "REQUEST_OUTCOME_UNKNOWN", "REQUEST_RUNNING"]);
/** After a yes to a run: whether it was started. */
export function withRunOutcome<T>(error: T): T {
  const why = lostReason(error) ?? (error instanceof RequestTimeoutError ? t("The server did not answer in time.")
    : error instanceof SyntaxError ? t("The server's answer could not be read.") : undefined);
  const code = isObj(error) ? error.code : undefined;
  const ran = isObj(error) && ranBefore(readReason(error.reason));
  return withOutcome(error, ran || fateOf(error) === "unknown" || (typeof code === "string" && FIRST_MAY_RUN.has(code))
    ? t("It is not known whether the run was started. Look at the list of runs before you say yes again: {0}", "braavo runs")
    : t("The run was not started."), why);
}
