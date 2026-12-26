/**
 * MAL-02 (BRA-426), CLI side: pre-run cost offer and explicit consent.
 *
 * Platform contract (merged #792): POST /pipelines/:id/cost-quote returns
 * { quote, consentRequired }. With the server flag on, POST /pipelines/:id/run
 * must carry costConsent { quoteId, upperBoundUsd } equal to the current quote.
 * upperBoundUsd is a 6-decimal USD string only when the quote is "verified";
 * otherwise it is null ("unknown"). Unknown is never zero: it is printed as
 * "unknown" and consent to it is the word "unknown", never an amount.
 *
 * Behind BRAAVO_RUN_COST_CONSENT=1 (OFF by default; see braavo.ts `run`).
 */

import { ApiError } from "./client";
import { t } from "./locale";
import { ConfirmationRequiredError } from "./output";
import { wrapWords } from "./terminal-text";

export const RUN_COST_CONSENT_ENV = "BRAAVO_RUN_COST_CONSENT";

export function runCostConsentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[RUN_COST_CONSENT_ENV] === "1";
}

export type QuoteStatus = "verified" | "unverified" | "unbounded";

export interface CostQuote {
  status: QuoteStatus;
  /** Decimal USD with 6 places when verified, else null (unknown). */
  upperBoundUsd: string | null;
  taskBudgetUsd: string | null;
  unverifiedReasons: string[];
  quoteId: string;
  /** OFFER_MS after the offer arrived (ms on this computer's clock); a wrong clock cannot block an approval. */
  endsAtMs: number;
}

export interface CostConsent {
  quoteId: string;
  upperBoundUsd: string | null;
}

/** The least the server gives a quote (it accepts one for 5 to 10 minutes); past it the server decides. */
export const OFFER_MS = 5 * 60_000;

const USD = /^\d{1,12}\.\d{6}$/;
const QUOTE_ID = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** UTC ISO time to ms; NaN for anything else, a day that does not exist included. */
function instantMs(value: unknown): number {
  if (typeof value !== "string" || !INSTANT.test(value)) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : Number.NaN;
}

/** The server's offer cannot be read. Its text is ours, so it may be wrapped. */
export class CostOfferError extends ApiError {}

/** Strict parse of the server answer. Anything unexpected throws: never guess an amount. */
export function parseCostQuote(body: unknown, arrivedAt = Date.now()): CostQuote {
  const q = (body as { quote?: unknown } | null)?.quote as Record<string, unknown> | undefined;
  /** `field`: the part of the answer that is wrong, by its name in the protocol. */
  const bad = (field: string) => new CostOfferError(502, t("The server's cost offer could not be read ({0}). Nothing was started.", field));
  if (!q || typeof q !== "object") throw bad("quote");
  const { status, upperBoundUsd, taskBudgetUsd, unverifiedReasons, quoteId } = q;
  if (status !== "verified" && status !== "unverified" && status !== "unbounded") throw bad("status");
  if (typeof quoteId !== "string" || !QUOTE_ID.test(quoteId)) throw bad("quoteId");
  if (status === "verified") {
    if (typeof upperBoundUsd !== "string" || !USD.test(upperBoundUsd)) throw bad("upperBoundUsd");
  } else if (upperBoundUsd !== null) throw bad("upperBoundUsd");
  if (taskBudgetUsd !== null && (typeof taskBudgetUsd !== "string" || !USD.test(taskBudgetUsd))) throw bad("taskBudgetUsd");
  if (!Array.isArray(unverifiedReasons) || unverifiedReasons.some((r) => typeof r !== "string")) throw bad("unverifiedReasons");
  if (status === "unverified" && unverifiedReasons.length === 0) throw bad("unverifiedReasons");
  if (q.validUntil !== undefined && Number.isNaN(instantMs(q.validUntil))) throw bad("validUntil");
  return {
    status,
    quoteId,
    upperBoundUsd: status === "verified" ? (upperBoundUsd as string) : null,
    taskBudgetUsd: (taskBudgetUsd as string | null) ?? null,
    unverifiedReasons: unverifiedReasons as string[],
    endsAtMs: arrivedAt + OFFER_MS,
  };
}

export function quoteExpired(q: CostQuote, now = Date.now()): boolean {
  return now >= q.endsAtMs;
}

export const expiredText = () => t("The cost offer has expired. Nothing was started. Ask for a new offer.");

/**
 * The value of --budget as the number the server takes, or null when it is not one
 * positive amount with at most 6 decimals. The text is counted in micro-USD, so an
 * amount that a number cannot carry exactly to the server is refused, not rounded.
 */
export function parseRunBudget(text: string): { maxUsd: number } | null {
  const m = /^(0|[1-9]\d{0,11})(?:\.(\d{1,6}))?$/.exec(text);
  if (!m) return null;
  const micros = Number(m[1] + (m[2] ?? "").padEnd(6, "0"));
  const maxUsd = Number(text);
  if (micros <= 0 || !Number.isSafeInteger(micros) || Math.round(maxUsd * 1e6) !== micros) return null;
  return { maxUsd };
}

/** The exact string the person must approve: the amount, "unknown" (budget set, not verified) or "unknown-unbounded" (no budget at all). */
export function offerValue(q: CostQuote): string {
  return q.upperBoundUsd ?? (q.status === "unbounded" ? "unknown-unbounded" : "unknown");
}

/** A word of the server on one line, without signs that could repaint the terminal; what is cut says so. */
const strip = (s: string) => {
  const clean = [...s.replace(/(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, "?")];
  return clean.length > 80 ? `${clean.slice(0, 80).join("")}…` : clean.join("");
};

/** The server's codes in the words of the web, the phone and the desktop. A code that is not here is shown as it is. */
const REASONS = new Map([
  ["spend-cap-off", "The spend cap is off, so the budget is only checked between steps."],
  ["provider-google-price-unconfirmed", "Google's current prices for these models could not be confirmed."],
  ["provider-deepseek-output-may-exceed-max-tokens", "DeepSeek output can exceed the token limit before it is stopped."],
  ["provider-custom-endpoint-unmetered", "A custom endpoint is not metered."],
  ["provider-local-remote-base-url", "A local model is pointed at a public host that may be a paid service."],
  ["provider-unknown", "A connected provider is not recognized."],
  ["provider-proxy-base-url", "A provider uses its own proxy address that we cannot price."],
]);

/** So many reasons at most, so that the limit above them stays on the screen; the rest is counted. */
const MAX_REASONS = 20;

/** Human offer lines in the person's language. Unknown is never rendered as an amount, zero included. */
export function renderOffer(q: CostQuote, pipelineId: string): string[] {
  const lines = [t("Cost limit offer for pipeline {0}", strip(pipelineId))];
  if (q.status === "verified") {
    lines.push(`  ${t("Upper limit: {0} (verified: your task budget is enforced before every provider call)", `$${q.upperBoundUsd}`)}`);
    return lines;
  }
  lines.push(`  ${t("Upper limit: unknown (NOT verified)")}`);
  if (q.status === "unbounded") {
    lines.push(`  ${t("Reason: no task budget is set, so the run has no upper cost limit.")}`);
    return lines;
  }
  if (q.taskBudgetUsd) lines.push(`  ${t("Task budget set: {0}, but it is not guaranteed.", `$${q.taskBudgetUsd}`)}`);
  lines.push(`  ${t("Reasons:")}`);
  const codes = [...new Set(q.unverifiedReasons)];
  for (const code of codes.slice(0, MAX_REASONS)) {
    const words = REASONS.get(code);
    lines.push(`  - ${words ? t(words) : strip(code)}`);
  }
  if (codes.length > MAX_REASONS) lines.push(`  - ${t("and {0} more", codes.length - MAX_REASONS)}`);
  return lines;
}

/** A typed or flag value matches only the exact offer (an optional leading "$" is allowed). */
export function approvalMatches(q: CostQuote, typed: string): boolean {
  const v = typed.trim().replace(/^\$/, "");
  return v === offerValue(q);
}

export interface ConsentIo {
  fetchQuote: () => Promise<unknown>;
  print: (line: string) => void;
  /** Interactive prompt; undefined when there is no terminal. */
  ask?: (question: string) => Promise<string>;
  /** Value of --approve-cost: string, true (bare) or undefined. */
  approveFlag: string | boolean | undefined;
  pipelineId: string;
  /** Columns of the screen the offer is printed on; undefined when nobody watches: then no line is broken. */
  width?: number;
  /** The same for the question, which goes to another stream. */
  askWidth?: number;
}

/** Show the offer and return the consent to send, or throw before anything starts. */
export async function obtainCostConsent(io: ConsentIo): Promise<CostConsent> {
  const raw = await io.fetchQuote();
  const quote = parseCostQuote(raw);
  for (const line of renderOffer(quote, io.pipelineId)) io.print(wrapWords(line, io.width));
  const want = offerValue(quote);
  if (io.approveFlag === true) {
    throw new ConfirmationRequiredError(t("{0} needs the exact value to approve: {1}. Nothing was started.", "--approve-cost", want));
  }
  let typed: string;
  if (typeof io.approveFlag === "string") typed = io.approveFlag;
  else if (io.ask) {
    const question = quote.upperBoundUsd === null
      ? t("Type {0} to start the run without a known upper limit. Anything else cancels.", want)
      : t("Type {0} to approve at most this amount and start the run. Anything else cancels.", want);
    // The answer has a line of its own, so that it also stands whole and in its own direction.
    typed = await io.ask(`${wrapWords(question, io.askWidth)}\n> `);
  } else {
    throw new ConfirmationRequiredError(t("The cost needs your approval. To approve this offer, run the command again with {0}. Nothing was started.", `--approve-cost ${want}`));
  }
  if (!approvalMatches(quote, typed)) {
    throw new ConfirmationRequiredError(t("The approved value does not match the offer ({0}). Nothing was started.", want));
  }
  if (quoteExpired(quote)) throw new ConfirmationRequiredError(expiredText());
  return { quoteId: quote.quoteId, upperBoundUsd: quote.upperBoundUsd };
}

/** A refused start (stale or expired offer) becomes a clear, non-started message. */
export function explainStartRefusal(err: unknown): Error {
  if (err instanceof ApiError && err.status === 409 && /cost limit/i.test(err.message)) {
    return new ConfirmationRequiredError(
      t("The cost limit changed or the offer ran out. Nothing was started. Run the command again to see the new offer."),
    );
  }
  return err as Error;
}
