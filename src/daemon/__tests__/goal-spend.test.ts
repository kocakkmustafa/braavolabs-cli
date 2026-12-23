import { afterEach, describe, expect, it } from "vitest";
import { DaemonStore } from "../store";
import { goalSpendBlock, unknownUsage } from "../goal-spend";

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });
const NOW = new Date().toISOString();

function world(provider: string, model: string, o: { company?: number | null; agent?: number | null } = {}) {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const co = store.createCompany({ name: "Acme", monthlyBudgetUsd: o.company ?? undefined });
  const agent = store.createAgent({ companyId: co.id, name: "GM", role: "ceo", provider: provider as never, model, budgetUsdMonthly: o.agent ?? undefined });
  return { store, co, agent: store.getAgent(agent.id)! };
}
const block = (w: ReturnType<typeof world>, chars = 0) => goalSpendBlock(w.store, w.co.id, w.agent, NOW, chars);

describe("goal spend gate (KOD-11)", () => {
  it("lets a local model run with no budget at all", () => {
    expect(block(world("OLLAMA", "llama3"))).toBeNull();
    expect(block(world("LMSTUDIO", "x"), 1e9)).toBeNull();
  });
  it("still holds a budget that is set on a local model", () => {
    expect(block(world("OLLAMA", "llama3", { agent: 0 }))).toContain("budget");
    const w = world("OLLAMA", "llama3", { company: 5, agent: 5 });
    expect(block(w)).toBeNull();
    w.store.recordCost({ companyId: w.co.id, agentId: w.agent.id, provider: "OLLAMA", model: "llama3", inputTokens: 1, outputTokens: 1, usd: 5 });
    expect(block(w)).toContain("budget used");
  });
  it("refuses platform-like, CUSTOM, unknown and cloud-named local models", () => {
    for (const [p, m] of [["CUSTOM", "x"], ["PLATFORM", "x"], ["SYSTEM", "x"], ["TRIAL", "x"], ["NOPE", "x"], ["OLLAMA", "kimi:cloud"], ["LMSTUDIO", "gpt-oss:cloud"], ["OLLAMA", " "]])
      expect(block(world(p, m)), `${p}/${m}`).not.toBeNull();
  });
  it("lets a customer-key model run without a budget, even unpriced", () => {
    expect(block(world("GROQ", "any"))).toBeNull();
    expect(block(world("ANTHROPIC", "claude-haiku-4-5"))).toBeNull();
  });
  it("under a set budget a customer model needs a known price and room for the worst case", () => {
    expect(block(world("GROQ", "any", { agent: 5 }))).toContain("no price");
    expect(block(world("ANTHROPIC", "claude-haiku-4-5", { agent: 5 }))).toBeNull();
    expect(block(world("GROQ", "any", { company: 5 }))).toContain("no price");
    expect(block(world("ANTHROPIC", "claude-haiku-4-5", { agent: 0.001 }))).toContain("cannot cover");
    expect(block(world("ANTHROPIC", "claude-haiku-4-5", { agent: 5 }), 40_000_000)).toContain("cannot cover");
  });
  it("counts the bytes of the whole call, so text of several bytes per character cannot pass as small", () => {
    const text = "語".repeat(100_000); // 300 kB: up to 0.3 USD of input at 1 USD per million tokens
    const w = world("ANTHROPIC", "claude-haiku-4-5", { agent: 0.2 });
    expect(block(w, text.length)).toBeNull();
    expect(block(w, Buffer.byteLength(text))).toContain("cannot cover");
  });
  it("counts calls that run now, of the whole company, until their cost is booked", async () => {
    const w = world("ANTHROPIC", "claude-haiku-4-5", { company: 1 });
    const other = w.store.createAgent({ companyId: w.co.id, name: "Other", role: "cto", provider: "ANTHROPIC", model: "claude-haiku-4-5" }).id;
    const end = w.store.callHolds.add(w.co.id, other, 0.99);
    expect(block(w)).toContain("cannot cover");
    end(true);
    expect(block(w)).toContain("cannot cover"); // ended, its cost row is not there yet
    w.store.recordCost({ companyId: w.co.id, agentId: other, provider: "ANTHROPIC", model: "claude-haiku-4-5", inputTokens: 1, outputTokens: 1 });
    expect(block(w)).toBeNull();
    w.store.callHolds.add(w.co.id, other, 0.99)(true);
    await new Promise(resolve => setImmediate(resolve)); // no cost row came: the hold does not stay
    expect(block(w)).toBeNull();
    w.store.callHolds.add(w.co.id, other, null);
    expect(block(w)).toContain("no known price");
  });
  it("unknown usage under a set budget stops the goal", () => {
    const w = world("ANTHROPIC", "claude-haiku-4-5", { agent: 5 });
    w.store.recordCost({ companyId: w.co.id, agentId: w.agent.id, provider: "ANTHROPIC", model: "unpriced-model", inputTokens: 1, outputTokens: 1 });
    expect(block(w)).toContain("not known");
  });
  it("charges the worst case, never zero, when a customer call reports no usage", () => {
    expect(unknownUsage({ provider: "OLLAMA", model: "x" }, 1000)).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(unknownUsage({ provider: "ANTHROPIC", model: "claude-haiku-4-5" }, 1000)).toEqual({ inputTokens: 1000 + 2 * 64 + 1024, outputTokens: 4096 });
  });
});
