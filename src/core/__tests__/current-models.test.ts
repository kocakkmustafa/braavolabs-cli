import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareCall } from "../../daemon/provider";
import { DIRECT_DEFAULT_MODEL, DIRECT_PROVIDERS, directChat } from "../../forge/direct";
import { LOCALES, setLocale, t } from "../../forge/locale";
import { retiredModelRows } from "../../forge/locale-retired-model";
import { observationText } from "../../forge/run-attribution";
import type { ChatToolCall } from "../providers";
import { isRetiredModel } from "../retired-models";
import { collectStream, streamOpenAICompatible } from "../stream";
import { MODEL_TIERS } from "../templates";

const sse = (...chunks: unknown[]) =>
  new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`);
const finish = { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
const tools = [{ name: "t", description: "d", inputSchema: { type: "object" } }];

afterEach(() => {
  setLocale("en");
});

describe("requests by model", () => {
  const sent = async (provider: "OPENAI" | "DEEPSEEK" | "KIMI" | "GROQ", model: string, toolCalls?: ChatToolCall[]) => {
    const fetchImpl = vi.fn(async (_url: string, _init: any) => sse(finish));
    const messages = toolCalls
      ? [
          { role: "assistant" as const, content: "", toolCalls },
          { role: "tool" as const, toolCallId: "a", content: "r" },
        ]
      : [{ role: "user" as const, content: "q" }];
    await collectStream(
      streamOpenAICompatible({ provider, model }, { messages, maxTokens: 10, tools }, { fetchImpl: fetchImpl as never }),
    );
    return JSON.parse(fetchImpl.mock.calls[0][1].body);
  };

  it("uses the limit field and the thinking switch that the model takes", async () => {
    const gpt = await sent("OPENAI", "gpt-6-sol");
    expect(gpt).toMatchObject({ max_completion_tokens: 10, reasoning_effort: "none" });
    expect(gpt).not.toHaveProperty("max_tokens");
    expect(await sent("DEEPSEEK", "deepseek-flash")).toMatchObject({ max_tokens: 10, thinking: { type: "disabled" } });
    const groq = await sent("GROQ", "openai/gpt-oss-120b");
    expect(groq.max_tokens).toBe(10);
    expect(groq).not.toHaveProperty("reasoning_effort");
  });

  it("gives reasoning back with its tool calls, and only to the model that wrote it", async () => {
    const fetchImpl = async () =>
      sse(
        { choices: [{ delta: { reasoning_content: "first " } }] },
        { choices: [{ delta: { reasoning_content: "second" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "t", arguments: "{}" } }] } }] },
        finish,
      );
    const { toolCalls } = await collectStream(
      streamOpenAICompatible(
        { provider: "KIMI", model: "kimi-k3" },
        { messages: [], maxTokens: 10 },
        { fetchImpl: fetchImpl as never, requireFinish: true },
      ),
    );
    expect((await sent("KIMI", "kimi-k3", toolCalls)).messages[0].reasoning_content).toBe("first second");
    expect(JSON.stringify(await sent("GROQ", "openai/gpt-oss-120b", toolCalls))).not.toContain("first second");
  });
});

describe("a model that its provider has ended", () => {
  const sentence = (provider: string, model: string) =>
    t('The model "{0}" is no longer offered by {1}. Choose another model.', model, provider);
  const refusal = (status: number, message: string) => async () =>
    new Response(JSON.stringify({ error: { message } }), { status });
  const failure = async (model: string, fetchImpl: unknown) => {
    const call = prepareCall({ provider: "GROQ", model }, { keys: { get: () => randomUUID() }, fetchImpl: fetchImpl as never });
    if (!call.ok) throw new Error(call.message);
    const read = async () => {
      for await (const _ of call.stream({ messages: [{ role: "user", content: "q" }] }, new AbortController().signal)) {
        /* read */
      }
      return "no failure";
    };
    return read().catch((error: Error) => error.message);
  };

  it("ends an agent's call with the sentence, and only for the refusal of the model", async () => {
    const old = "llama-3.3-70b-versatile";
    expect(await failure(old, refusal(404, "model not found"))).toBe(sentence("GROQ", old));
    expect(await failure(old, refusal(400, `The model ${old} has been decommissioned`))).toBe(sentence("GROQ", old));
    expect(await failure(old, refusal(400, "prompt is too long"))).toContain("[redacted]");
    expect(await failure(old, refusal(429, "x"))).toContain("[redacted]");
    expect(await failure("openai/gpt-oss-120b", refusal(404, "x"))).toContain("[redacted]");
  });

  it("ends a direct question with the sentence", async () => {
    await expect(
      directChat("openai", randomUUID(), "gpt-4o-mini", "q", { fetchImpl: refusal(404, "The model does not exist") }),
    ).rejects.toMatchObject({ status: 404, message: sentence("openai", "gpt-4o-mini") });
  });

  it("knows Anthropic's refusal, which names the reason only in its type", async () => {
    const model = "claude-sonnet-4-20250514";
    const body = { type: "error", error: { type: "not_found_error", message: `model: ${model}` } };
    const fetchImpl = async () => new Response(JSON.stringify(body), { status: 404 });
    await expect(directChat("anthropic", randomUUID(), model, "q", { fetchImpl })).rejects.toMatchObject({
      message: sentence("anthropic", model),
    });
  });

  it("says it in every language", () => {
    for (const row of retiredModelRows) expect(new Set(row).size).toBe(LOCALES.length);
    const seen = LOCALES.map((locale) => {
      setLocale(locale);
      const text = sentence("OPENAI", "gpt-4o");
      expect(text).toContain("gpt-4o");
      expect(text).toContain("OPENAI");
      return text;
    });
    expect(new Set(seen).size).toBe(LOCALES.length);
  });
});

describe("the lists of this repository", () => {
  it("suggested models and the defaults of a direct question are not ended ones", () => {
    const suggested = Object.values(MODEL_TIERS).flat();
    expect(suggested.length).toBeGreaterThan(3);
    for (const { provider, model } of suggested) expect(isRetiredModel(provider, model), model).toBe(false);
    for (const p of DIRECT_PROVIDERS) expect(isRetiredModel(p, DIRECT_DEFAULT_MODEL[p]), p).toBe(false);
  });

  it("old and new direct defaults stay readable on the run's cost lines", () => {
    for (const model of [...Object.values(DIRECT_DEFAULT_MODEL), "gpt-4o-mini", "llama-3.1-8b-instant", "deepseek-chat"]) {
      const run = {
        id: "r",
        costAttribution: {
          version: "run-cost-source.v1",
          status: "observed",
          sources: [{ model, keySource: "byok-default", payer: "tenant" }],
        },
      };
      expect(observationText(run, "r")).toContain(model);
    }
  });
});

it("names the models that the platform offers on a run's cost line, and nothing it does not know", () => {
  const line = (model: string) => observationText({ id: "r", costAttribution: { version: "run-cost-source.v1", status: "observed",
    sources: [{ model, keySource: "byok-default", payer: "tenant" }] } }, "r");
  for (const m of ["claude-opus-5-5", "gpt-6-sol", "openai/gpt-oss-120b", "gemini-helium", "mistral-large-4-0", "qwen-max"]) {
    expect(line(m)).toContain(`Model: ${m} `);
  }
  expect(line("private-name")).toContain("Model: unknown ");
});
