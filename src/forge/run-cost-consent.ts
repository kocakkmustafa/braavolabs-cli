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
  /** The server accepts the quote id until then (ms); absent when an older server names no expiry. */
  validUntilMs?: number;
}

export interface CostConsent {
  quoteId: string;
  upperBoundUsd: string | null;
}

const USD = /^\d{1,12}\.\d{6}$/;
const QUOTE_ID = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** UTC ISO time to ms; NaN for anything else, a day that does not exist included. */
function instantMs(value: unknown): number {
  if (typeof value !== "string" || !INSTANT.test(value)) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : Number.NaN;
}

/** Strict parse of the server answer. Anything unexpected throws: never guess an amount. */
export function parseCostQuote(body: unknown): CostQuote {
  const q = (body as { quote?: unknown } | null)?.quote as Record<string, unknown> | undefined;
  const bad = (why: string) => new ApiError(502, `Invalid cost quote from the server (${why}); nothing was started.`);
  if (!q || typeof q !== "object") throw bad("missing quote");
  const { status, upperBoundUsd, taskBudgetUsd, unverifiedReasons, quoteId } = q;
  if (status !== "verified" && status !== "unverified" && status !== "unbounded") throw bad("status");
  if (typeof quoteId !== "string" || !QUOTE_ID.test(quoteId)) throw bad("quote id");
  if (status === "verified") {
    if (typeof upperBoundUsd !== "string" || !USD.test(upperBoundUsd)) throw bad("limit");
  } else if (upperBoundUsd !== null) throw bad("limit on a quote that is not verified");
  if (taskBudgetUsd !== null && (typeof taskBudgetUsd !== "string" || !USD.test(taskBudgetUsd))) throw bad("budget");
  if (!Array.isArray(unverifiedReasons) || unverifiedReasons.some((r) => typeof r !== "string")) throw bad("reasons");
  if (status === "unverified" && unverifiedReasons.length === 0) throw bad("no reasons");
  const validUntilMs = q.validUntil === undefined ? undefined : instantMs(q.validUntil);
  if (Number.isNaN(validUntilMs)) throw bad("expiry");
  return {
    status,
    quoteId,
    upperBoundUsd: status === "verified" ? (upperBoundUsd as string) : null,
    taskBudgetUsd: (taskBudgetUsd as string | null) ?? null,
    unverifiedReasons: unverifiedReasons as string[],
    ...(validUntilMs === undefined ? {} : { validUntilMs }),
  };
}

/** True once the server's own expiry has passed. A quote without one does not expire here. */
export function quoteExpired(q: CostQuote, now = Date.now()): boolean {
  return q.validUntilMs !== undefined && now >= q.validUntilMs;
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

const strip = (s: string) =>
  Array.from(s, (ch) => {
    const c = ch.charCodeAt(0);
    const bad =
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x2028 && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) ||
      c === 0xfeff;
    return bad ? "?" : ch;
  })
    .join("")
    .slice(0, 80);

/** Human offer lines. Unknown is never rendered as an amount, zero included. */
export function renderOffer(q: CostQuote, pipelineId: string): string[] {
  const lines = [`Cost limit offer for pipeline ${strip(pipelineId)}`];
  if (q.status === "verified") {
    lines.push(
      `  Upper limit: $${q.upperBoundUsd} (verified: your task budget is enforced before every provider call)`,
    );
  } else if (q.status === "unverified") {
    lines.push("  Upper limit: unknown (NOT verified)");
    if (q.taskBudgetUsd) lines.push(`  Task budget set: $${q.taskBudgetUsd}, but it is not guaranteed.`);
    lines.push(`  Reasons: ${q.unverifiedReasons.slice(0, 10).map(strip).join(", ")}`);
  } else {
    lines.push("  Upper limit: unknown (NOT verified)");
    lines.push("  Reason: no task budget is set, so the run has no upper cost limit.");
  }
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
}

/** Show the offer and return the consent to send, or throw before anything starts. */
export async function obtainCostConsent(io: ConsentIo): Promise<CostConsent> {
  const raw = await io.fetchQuote();
  const quote = parseCostQuote(raw);
  for (const line of renderOffer(quote, io.pipelineId)) io.print(line);
  const want = offerValue(quote);
  if (io.approveFlag === true) {
    throw new ConfirmationRequiredError(
      `--approve-cost needs the exact value to approve (${want}). Nothing was started.`,
    );
  }
  let typed: string;
  if (typeof io.approveFlag === "string") typed = io.approveFlag;
  else if (io.ask) {
    typed = await io.ask(
      `Type ${want.startsWith("unknown") ? `the word "${want}"` : want} to approve exactly this limit, anything else cancels: `,
    );
  } else {
    throw new ConfirmationRequiredError(
      `Cost approval needed. Re-run with --approve-cost ${want} to approve exactly this limit. Nothing was started.`,
    );
  }
  if (!approvalMatches(quote, typed)) {
    throw new ConfirmationRequiredError(`The approved value does not match the offer (${want}). Nothing was started.`);
  }
  if (quoteExpired(quote)) throw new ConfirmationRequiredError(expiredText());
  return { quoteId: quote.quoteId, upperBoundUsd: quote.upperBoundUsd };
}

/** A refused start (stale or expired offer) becomes a clear, non-started message. */
export function explainStartRefusal(err: unknown): Error {
  if (err instanceof ApiError && err.status === 409 && /cost limit/i.test(err.message)) {
    return new ConfirmationRequiredError(
      "The cost limit offer changed, so the run was refused. Nothing was started. Run the command again to see the new offer.",
    );
  }
  return err as Error;
}
