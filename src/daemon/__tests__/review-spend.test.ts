import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamEvent } from "../../core/providers";
import { reviewChange } from "../coder";
import { SessionSpend, SpendRefused } from "../review-spend";
import { expectMode } from "../../test-support/platform";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** A fake provider call; `usage` null reports no usage. */
function fake(text: string, usage: { i: number; o: number } | null) {
  let calls = 0;
  const call = {
    ok: true as const,
    async *stream(): AsyncIterable<StreamEvent> {
      calls++;
      yield { type: "text", text };
      if (usage) yield { type: "usage", inputTokens: usage.i, outputTokens: usage.o };
      yield { type: "done", stopReason: "end_turn" };
    },
  };
  return { call, count: () => calls };
}
const drain = async (it: AsyncIterable<StreamEvent>) => { for await (const _ of it) void _; };
const req = { messages: [{ role: "user" as const, content: "hi" }] };
const sig = () => new AbortController().signal;
const verdict = '{"verdict":"ok","reason":"fine"}';

describe("SessionSpend (KOD-10)", () => {
  it("shares one budget between coder and reviewer", async () => {
    const spend = new SessionSpend(0.01);
    const coder = fake("x", { i: 1000, o: 1000 });
    const rev = fake(verdict, { i: 1000, o: 100 });
    const c = spend.meter(coder.call, "coder", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 400);
    const r = spend.meter(rev.call, "reviewer", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 400);
    await drain(c.stream(req, sig()));
    // coder settled at 1000*2/1e6 + 1000*10/1e6 = 0.012 > 0.01: the reviewer must be refused, never sent.
    expect(spend.spentUsd).toBeCloseTo(0.012, 6);
    await expect(drain(r.stream(req, sig()))).rejects.toBeInstanceOf(SpendRefused);
    expect(rev.count()).toBe(0);
  });

  it("turns a refused review into a risky verdict (fail closed)", async () => {
    const spend = new SessionSpend(0);
    const rev = fake(verdict, { i: 1, o: 1 });
    const r = spend.meter(rev.call, "reviewer", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 400);
    const out = await reviewChange(r, "task", { path: "a.ts", diff: "+x" });
    expect(out.verdict).toBe("risky");
    expect(out.reason).toContain("review failed");
    expect(rev.count()).toBe(0);
  });

  it("holds the worst case before sending and releases it after", async () => {
    const spend = new SessionSpend(10);
    const m = spend.meter(fake("x", { i: 10, o: 10 }).call, "coder", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 1000);
    await drain(m.stream(req, sig()));
    expect(spend.spentUsd).toBeLessThan(0.001);
    expect(spend.entries[0].usd).not.toBeNull();
  });

  it("keeps the held amount when a call reports no usage", async () => {
    const spend = new SessionSpend(1);
    const m = spend.meter(fake("x", null).call, "reviewer", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 400);
    await drain(m.stream(req, sig()));
    expect(spend.entries[0].usd).toBeGreaterThan(0);
  });

  it("never needs a budget for local models and counts them as zero", async () => {
    const spend = new SessionSpend(0);
    const m = spend.meter(fake("x", { i: 9e6, o: 9e6 }).call, "reviewer", { provider: "OLLAMA", model: "llama3" }, 400);
    await drain(m.stream(req, sig()));
    expect(spend.spentUsd).toBe(0);
  });

  it("treats an Ollama cloud model as metered: refused under a budget, not counted as free", async () => {
    const spend = new SessionSpend(1);
    const f = fake("x", { i: 5, o: 5 });
    const m = spend.meter(f.call, "reviewer", { provider: "OLLAMA", model: "gpt-oss:120b-cloud" }, 400);
    await expect(drain(m.stream(req, sig()))).rejects.toBeInstanceOf(SpendRefused);
    expect(f.count()).toBe(0);
    const open = new SessionSpend(null);
    await drain(open.meter(fake("x", { i: 5, o: 5 }).call, "reviewer", { provider: "OLLAMA", model: "gpt-oss:120b-cloud" }, 400).stream(req, sig()));
    expect(open.unpricedCalls).toBe(1);
  });

  it("holds the worst case while the stream is running", async () => {
    const spend = new SessionSpend(10);
    let during = 0;
    const call = { ok: true as const, async *stream(): AsyncIterable<StreamEvent> { during = spend.spentUsd; yield { type: "done", stopReason: "end_turn" }; } };
    await drain(spend.meter(call, "coder", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 1000).stream(req, sig()));
    expect(during).toBeGreaterThan(0.009);
  });

  it("keeps only a short reason for a risky verdict and none for ok", () => {
    const spend = new SessionSpend(null);
    spend.record({ path: "a", verdict: "ok", reason: "looks fine" });
    spend.record({ path: "b", verdict: "risky", reason: "x".repeat(500) });
    expect(spend.reviews[0].reason).toBe("");
    expect(spend.reviews[1].reason).toHaveLength(120);
  });

  it("refuses platform keys even without a budget", async () => {
    const spend = new SessionSpend(null);
    const f = fake("x", null);
    const m = spend.meter(f.call, "coder", { provider: "PLATFORM", model: "claude-sonnet-5-5" }, 400);
    await expect(drain(m.stream(req, sig()))).rejects.toBeInstanceOf(SpendRefused);
    expect(f.count()).toBe(0);
  });

  it("with no budget allows an unpriced customer model and records it unpriced", async () => {
    const spend = new SessionSpend(null);
    const m = spend.meter(fake("x", { i: 5, o: 5 }).call, "reviewer", { provider: "GROQ", model: "some-model" }, 400);
    await drain(m.stream(req, sig()));
    expect(spend.unpricedCalls).toBe(1);
    expect(spend.summary().budgetUsd).toBeNull();
  });

  it("with a budget refuses an unpriced customer model before sending", async () => {
    const spend = new SessionSpend(5);
    const f = fake("x", { i: 5, o: 5 });
    const m = spend.meter(f.call, "reviewer", { provider: "GROQ", model: "some-model" }, 400);
    await expect(drain(m.stream(req, sig()))).rejects.toBeInstanceOf(SpendRefused);
    expect(f.count()).toBe(0);
  });

  it("uses user price overrides for an otherwise unpriced model", async () => {
    const spend = new SessionSpend(5, { "GROQ/some-model": { inputPerM: 1, outputPerM: 2 } });
    const m = spend.meter(fake("x", { i: 1e6, o: 1e6 }).call, "reviewer", { provider: "GROQ", model: "some-model" }, 400);
    await drain(m.stream(req, sig()));
    expect(spend.spentUsd).toBeCloseTo(3, 6);
  });

  it("rejects an invalid budget", () => {
    expect(() => new SessionSpend(-1)).toThrow();
    expect(() => new SessionSpend(Number.NaN)).toThrow();
  });

  it("writes a private result record with verdicts and spend per role, no diff or key", async () => {
    const spend = new SessionSpend(1);
    const c = spend.meter(fake("x", { i: 100, o: 100 }).call, "coder", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 400);
    const r = spend.meter(fake(verdict, { i: 100, o: 10 }).call, "reviewer", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" }, 400);
    await drain(c.stream(req, sig()));
    const review = await reviewChange(r, "task", { path: "a.ts", diff: "+SECRETDIFF" });
    spend.record({ path: "a.ts", ...review });
    const dir = mkdtempSync(join(tmpdir(), "braavo-spend-")); dirs.push(dir);
    const file = spend.write(join(dir, "cp"), "s/../1");
    expect(existsSync(file)).toBe(true);
    expect(file.startsWith(join(dir, "cp"))).toBe(true);
    expectMode(file, 0o600);
    const text = readFileSync(file, "utf8");
    const rec = JSON.parse(text);
    expect(rec.version).toBe("review-spend-v1");
    expect(rec.budgetUsd).toBe(1);
    expect(rec.coder.calls).toBe(1);
    expect(rec.reviewer.calls).toBe(1);
    expect(rec.reviews).toHaveLength(1);
    expect(rec.reviews[0]).toMatchObject({ path: "a.ts", verdict: "ok" });
    expect(text).not.toContain("SECRETDIFF");
  });
});
