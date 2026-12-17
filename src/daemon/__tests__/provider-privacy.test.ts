import { expect, it, vi } from "vitest";
import { prepareCall, type ProviderDeps } from "../provider";
import type { ChatMessage, StreamEvent } from "../../core/providers";

const key = "synthetic_never_for_agent_0123456789";
const keys = { get: () => key };
const target = { provider: "GROQ", model: "demo" };
const signal = new AbortController().signal;
const sse = (...deltas: unknown[]) => new Response(deltas.map(delta =>
  "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n").join("") + "data: [DONE]\n\n");
function prepare(deps: ProviderDeps, provider = "GROQ") {
  const call = prepareCall({ ...target, provider }, deps);
  if (!call.ok) throw new Error("unexpected unavailable fixture");
  return call;
}
async function collect(call: ReturnType<typeof prepare>, messages: ChatMessage[] = []) {
  const events: StreamEvent[] = [];
  for await (const ev of call.stream({ messages, system: "system " + key }, signal)) events.push(ev);
  return events;
}

it("keeps the authentication header, masks agent content and hides the prepared credential", async () => {
  const fetchImpl = vi.fn(async (_url: unknown, _init: any) => sse({ content: "ok" }));
  const call = prepare({ keys, fetchImpl: fetchImpl as never });
  const messages: ChatMessage[] = [{ role: "user", content: key }, { role: "tool", toolCallId: "1", content: key }];
  await collect(call, messages);
  const init = fetchImpl.mock.calls[0][1];
  expect(init.headers.Authorization).toBe("Bearer " + key);
  expect(init.body).not.toContain(key);
  expect(JSON.parse(init.body).messages.map((m: ChatMessage) => m.content)).toEqual(["system [redacted]", "[redacted]", "[redacted]"]);
  expect(JSON.stringify(call)).not.toContain(key);
  expect(call).not.toHaveProperty("apiKey");
  expect(messages[0].content).toBe(key);
});

it("masks split text and reasoning echoes even with interleaved channels", async () => {
  const events = await collect(prepare({ keys, fetchImpl: async () => sse(
    { content: "start " + key.slice(0, 6) }, { reasoning_content: key.slice(0, 15) },
    { content: key.slice(6) + " end" }, { reasoning_content: key.slice(15) },
  ) }));
  const channel = (type: string) => events.map(e => e.type === type && "text" in e ? e.text : "").join("");
  expect(channel("text")).toBe("start [redacted] end");
  expect(channel("reasoning")).toBe("[redacted]");
});

it("drops raw provider diagnostics even when the key crosses a truncation boundary", async () => {
  const call = prepare({ keys, fetchImpl: async () => new Response("x".repeat(180) + key, { status: 403 }) });
  await expect(collect(call)).rejects.toThrow(/403.*\[redacted\]/);
  await expect(collect(call)).rejects.not.toThrow(/synthetic/);
});

it("keeps credentials outside the SDK payload and suppresses SDK diagnostics", async () => {
  let payload: unknown;
  const call = prepare({ keys, anthropicClient: async token => {
    expect(token).toBe(key);
    return { messages: { async *stream(params) { payload = params; throw new Error(key); } } };
  } }, "ANTHROPIC");
  await expect(collect(call, [{ role: "user", content: key }])).rejects.toThrow("[redacted]");
  expect(JSON.stringify(payload)).not.toContain(key);
});

it("refuses secret-bearing tool calls without rewriting executable arguments", async () => {
  const call = prepare({ keys, fetchImpl: async () => sse({ tool_calls: [
    { id: "tool", function: { name: "write_file", arguments: JSON.stringify({ content: key }) } },
  ] }) });
  await expect(collect(call)).rejects.toThrow("[redacted]");
});

it("rejects malformed provider usage before it reaches the ledger", async () => {
  const call = prepare({ keys, fetchImpl: async () => new Response("data: " +
    JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: key } }) + "\n\n") });
  await expect(collect(call)).rejects.toThrow("[redacted]");
});

it("protects both active credentials on writer and reviewer calls without mixing authentication", async () => {
  const { credentialScope } = await import("../credential-scope");
  const credentials = credentialScope();
  const other = "synthetic_review_0123456789";
  const fetchImpl = vi.fn(async (_url: unknown, _init: any) => sse({ content: "ok" }));
  const writer = prepare({ keys, credentials, fetchImpl: fetchImpl as never });
  const reviewer = prepare({ keys: { get: () => other }, credentials, fetchImpl: fetchImpl as never });
  for (const call of [writer, reviewer]) await collect(call, [{ role: "user", content: key + " " + other }]);
  expect(fetchImpl.mock.calls.map(c => c[1].headers.Authorization)).toEqual(["Bearer " + key, "Bearer " + other]);
  for (const [, init] of fetchImpl.mock.calls) expect(init.body).not.toMatch(/synthetic_/);
});

it("blocks overlapping active keys and leaves separate sessions independent", async () => {
  const { credentialScope } = await import("../credential-scope");
  const scope = credentialScope();
  scope.add(key);
  expect(() => scope.add(key + "-longer")).toThrow("[redacted]");
  expect(credentialScope().mask(key)).toBe(key);
});

it("blocks encoded credentials in a structured tool argument before it can be used", async () => {
  const call = prepare({ keys, fetchImpl: async () => sse({ tool_calls: [
    { id: "tool", function: { name: "write_file", arguments: JSON.stringify({ content: key }).replace("s", "\\u0073") } },
  ] }) });
  await expect(collect(call)).rejects.toThrow("[redacted]");
});

it("masks before shortening the review prompt and after decoding the review reason", async () => {
  const { reviewChange } = await import("../coder");
  const reason = JSON.stringify({ verdict: "risky", reason: key }).replace("synthetic", "\\u0073ynthetic");
  const fetchImpl = vi.fn(async (_url: unknown, _init: any) => sse({ content: reason }));
  const result = await reviewChange(prepare({ keys, fetchImpl: fetchImpl as never }), "x".repeat(1988) + key,
    { path: "demo", diff: "ok" });
  expect(fetchImpl.mock.calls[0][1].body).not.toContain("synthetic");
  expect(result).toEqual({ verdict: "risky", reason: "[redacted]" });
});
