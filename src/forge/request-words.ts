/**
 * MAL-02: what became of a request, and how it is said. The error objects, the exit codes and what is sent stay as they are;
 * only the last line a person reads is written here. "Not carried out" is said only when that is certain.
 */
import { getLocale, t } from "./locale";
import { RequestTimeoutError } from "./request-scope";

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

/** Refusals the server names by code. A code or a text that is not here is shown as the server wrote it. */
const CODES = new Map([
  ["SEAT_REQUIRED", "You need a seat in this team for this. Ask a workspace admin for one."],
  ["COMPUTER_REQUIRED", "This task runs on a computer, so it cannot be started here."],
  ["SCOPE_STOPPED", "The global Stop is on. An admin can lift it; then try again."],
  ["SPEND_STOPPED", "A spending limit has been reached. Raise the limit, then try again."],
  ["REQUEST_RESULT_GONE", "This request was already sent once and may have been paid, but its result is no longer available. Look whether it is there first: starting again may cost again."],
  ["REQUEST_OUTCOME_UNKNOWN", "This request was already sent once and may have been paid, but its result is no longer available. Look whether it is there first: starting again may cost again."],
  ["REQUEST_RUNNING", "This request is still being worked on. Run the same command again in a moment to get its result; it is not started a second time."],
  ["MODEL_NOT_OFFERED", "The provider no longer offers this model. Choose another one."],
]);
/** The server writes English, so an English reader gets its own text. Only the text about a model names something, so it stays below ours. */
export function refusalWords(error: { message: string; code?: string }): string {
  const known = getLocale() === "en" || error.code === undefined ? undefined : CODES.get(error.code);
  return known ? `${t(known)}${error.code === "MODEL_NOT_OFFERED" ? `\n  ${error.message}` : ""}` : error.message;
}

/** What a command adds below its error, for example what became of the run. */
const outcomes = new WeakMap<object, { why?: string; said: string }>();
export function withOutcome<T>(error: T, said: string, why?: string): T {
  if (isObj(error)) outcomes.set(error, { said, why });
  return error;
}
export const outcomeOf = (error: unknown): { why?: string; said: string } | undefined => isObj(error) ? outcomes.get(error) : undefined;

/** After a yes to a run: whether it was started. */
export function withRunOutcome<T>(error: T): T {
  const why = lostReason(error) ?? (error instanceof RequestTimeoutError ? t("The server did not answer in time.")
    : error instanceof SyntaxError ? t("The server's answer could not be read.") : undefined);
  return withOutcome(error, fateOf(error) === "unknown"
    ? t("It is not known whether the run was started. Look at the list of runs before you say yes again: {0}", "braavo runs")
    : t("The run was not started."), why);
}
