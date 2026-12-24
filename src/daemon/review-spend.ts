import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelText } from "../core/model-text";
import { LOCAL_PROVIDERS, type StreamEvent } from "../core/providers";
import { priceFor, type PriceOverrides } from "./pricing";
import { refusedUnbilled, type PreparedCall } from "./provider";
import { worstCaseTokens } from "./call-holds";

/**
 * Shared spend ledger for one `braavo code` session (KOD-10).
 *
 * The coding model and the second-model reviewer draw on ONE budget, so a
 * reviewer cannot spend past what the user set for the session.
 *
 * Policy (founder, 2026-12-20): a customer budget is optional and enforced when
 * set; local models are unlimited and never need a budget; our (platform) keys
 * are never a client route and are refused; an unpriced cloud model is refused
 * while a budget is set (never guessed as zero) and allowed, recorded unpriced,
 * when none is set. A call is held at its worst case before it is sent and
 * settled from reported usage; no usage report keeps the held amount, except for a call
 * that certainly was not billed. The input side is bounded by bytes, so a call does not overshoot a set budget.
 */

export type SpendRole = "coder" | "reviewer";
export interface SpendEntry { role: SpendRole; provider: string; model: string; inputTokens: number; outputTokens: number; usd: number | null }
export interface ReviewRecord { path: string; verdict: "ok" | "risky"; reason: string; at: string }

export class SpendRefused extends Error {}

const PLATFORM = /^(PLATFORM|SYSTEM|TRIAL)$/i;

export class SessionSpend {
  readonly entries: SpendEntry[] = [];
  readonly reviews: ReviewRecord[] = [];
  private held = 0;
  constructor(readonly budgetUsd: number | null = null, private readonly overrides: PriceOverrides = {}) {
    if (budgetUsd !== null && (!Number.isFinite(budgetUsd) || budgetUsd < 0)) throw new Error("budget must be a non-negative number");
  }

  /** Settled plus held spend in USD. */
  get spentUsd(): number {
    return this.entries.reduce((sum, e) => sum + (e.usd ?? 0), 0) + this.held;
  }
  get unpricedCalls(): number { return this.entries.filter(e => e.usd === null).length; }

  /** Wrap a prepared call so every request is checked against and recorded in this ledger. */
  meter(call: Extract<PreparedCall, { ok: true }>, role: SpendRole, target: { provider: string; model: string }, maxTokens: number): Extract<PreparedCall, { ok: true }> {
    const ledger = this;
    return {
      ...call,
      async *stream(request, signal): AsyncIterable<StreamEvent> {
        const provider = target.provider.toUpperCase();
        if (PLATFORM.test(provider)) throw new SpendRefused("platform keys are not a client route");
        const local = LOCAL_PROVIDERS.has(provider as never) && !/cloud/i.test(target.model);
        const entry: SpendEntry = { role, provider, model: target.model, inputTokens: 0, outputTokens: 0, usd: local ? 0 : null };
        let hold = 0;
        if (!local && ledger.budgetUsd !== null) {
          const inputEstimate = worstCaseTokens(Buffer.byteLength(JSON.stringify(modelText(request).request)), request.messages.length + 1);
          // An Ollama/LM Studio "cloud" model is a metered cloud route: only an explicit user price counts.
          const price = LOCAL_PROVIDERS.has(provider as never)
            ? ledger.overrides[`${provider}/${target.model}`] ?? null
            : priceFor(provider, target.model, inputEstimate, ledger.overrides);
          if (!price) throw new SpendRefused(`budget set but ${provider}/${target.model} has no price`);
          hold = (inputEstimate / 1e6) * price.inputPerM + (maxTokens / 1e6) * price.outputPerM;
          if (ledger.spentUsd + hold > ledger.budgetUsd) throw new SpendRefused(`session budget used: $${ledger.spentUsd.toFixed(4)} of $${ledger.budgetUsd.toFixed(2)}`);
        }
        ledger.held += hold;
        ledger.entries.push(entry);
        let reported = false;
        try {
          for await (const ev of call.stream(request, signal)) {
            if (ev.type === "usage") {
              reported = true;
              entry.inputTokens = ev.inputTokens; entry.outputTokens = ev.outputTokens;
              if (!local) {
                const p = LOCAL_PROVIDERS.has(provider as never)
                  ? ledger.overrides[`${provider}/${target.model}`] ?? null
                  : priceFor(provider, target.model, ev.inputTokens, ledger.overrides);
                entry.usd = p ? (ev.inputTokens / 1e6) * p.inputPerM + (ev.outputTokens / 1e6) * p.outputPerM : null;
              }
            }
            yield ev;
          }
        } catch (error) {
          if (!reported && refusedUnbilled(error)) { reported = true; entry.usd = 0; }
          throw error;
        } finally {
          ledger.held -= hold;
          // No usage report under a budget: keep the held worst case as the charge (fail closed).
          if (!reported && !local && hold > 0) entry.usd = hold;
        }
      },
    };
  }

  record(review: { path: string; verdict: "ok" | "risky"; reason: string }, now = new Date().toISOString()) {
    // The reason is model text: kept only for a risky verdict and cut short (never a diff by design).
    this.reviews.push({ path: review.path, verdict: review.verdict, reason: review.verdict === "risky" ? review.reason.slice(0, 120) : "", at: now });
  }

  /** The persisted result record: budget, spend per role and every reviewer verdict. */
  summary() {
    const by = (role: SpendRole) => this.entries.filter(e => e.role === role);
    const usd = (list: SpendEntry[]) => list.reduce((s, e) => s + (e.usd ?? 0), 0);
    return {
      version: "review-spend-v1" as const,
      budgetUsd: this.budgetUsd,
      spentUsd: usd(this.entries),
      unpricedCalls: this.unpricedCalls,
      coder: { calls: by("coder").length, usd: usd(by("coder")) },
      reviewer: { calls: by("reviewer").length, usd: usd(by("reviewer")) },
      reviews: this.reviews,
    };
  }

  /** Write the record next to the session checkpoints; returns the file. Holds no key and no diff (a risky reason is model text, cut to 120 characters). */
  write(dir: string, sessionId: string): string {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `review-record-${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
    writeFileSync(file, JSON.stringify(this.summary(), null, 2) + "\n", { mode: 0o600 });
    return file;
  }
}
