import { expect, it, vi } from "vitest";
import { repairProvider } from "../repair-provider";
import { DEFAULT_MAX_TOKENS } from "../provider";

const keys = { get: () => "synthetic-key-value" };
const request = { messages: [{ role: "user" as const, content: "x".repeat(2000) }] };
const policy = (provider: string, model: string, options = {}, deps = {}) => {
  const result = repairProvider({ provider, model }, { keys, ...deps }, options);
  if (!result.ok) throw new Error(result.message);
  return result.spend;
};

it("prices a customer model from its exact entry: worst-case output plus estimated input", () => {
  const spend = policy("ANTHROPIC", "claude-opus-5-5", { budgetMicroUsd: 5 });
  expect(spend).toMatchObject({ route: "customer", budgetMicroUsd: 5 });
  const input = Math.ceil(JSON.stringify(request).length / 2);
  expect(spend.quoteMicroUsd!(request)).toBe(input * 4 + DEFAULT_MAX_TOKENS * 20);
  expect(spend.settleMicroUsd!(1000, 10)).toBe(4200);
  expect(policy("ANTHROPIC", "claude-opus-5-5", {}, { maxTokens: 10 }).quoteMicroUsd!({ messages: [] })).toBeLessThan(300);
});

it("an unlisted model is unpriced and an explicit zero price is never free", () => {
  const spend = policy("GROQ", "some-model");
  expect(spend.route).toBe("customer");
  expect(spend.quoteMicroUsd!(request)).toBeNull();
  expect(spend.settleMicroUsd!(1, 1)).toBeNull();
  const zero = policy("GROQ", "some-model", { overrides: { "GROQ/some-model": { inputPerM: 0, outputPerM: 0 } } });
  expect(zero.quoteMicroUsd!(request)).toBe(1);
});

it("only a real local model is local; a cloud model behind a local runtime is metered and unpriced", () => {
  expect(policy("OLLAMA", "qwen3").route).toBe("local");
  const cloud = policy("OLLAMA", "qwen3:480b-cloud");
  expect(cloud.route).toBe("customer");
  expect(cloud.quoteMicroUsd!(request)).toBeNull();
});

it("refuses platform, custom and keyless routes before any call", () => {
  for (const provider of ["PLATFORM", "CUSTOM", "GOOGLE"]) expect(repairProvider({ provider, model: "m" }, { keys })).toMatchObject({ ok: false, code: "unsupported" });
  expect(repairProvider({ provider: "GROQ", model: "m" }, { keys: { get: () => undefined } })).toMatchObject({ ok: false, code: "missing-key" });
});

it("calls the same model through the customer's client and masks the key", async () => {
  const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(
    'data: {"choices":[{"delta":{"content":"hi synthetic-key-value"},"finish_reason":"stop"}]}\n\n'
    + 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }));
  const spend = policy("GROQ", "some-model", {}, { fetchImpl });
  const events = [];
  for await (const event of spend.stream!(request, new AbortController().signal)) events.push(event);
  expect(JSON.stringify(events)).not.toContain("synthetic-key-value");
  expect(events).toContainEqual({ type: "usage", inputTokens: 3, outputTokens: 2 });
  const init = fetchImpl.mock.calls[0][1]!;
  expect(JSON.parse(String(init.body))).toMatchObject({ model: "some-model" });
  expect(init.redirect).toBe("error");
});
