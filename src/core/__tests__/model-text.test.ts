import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directChat, DIRECT_PROVIDERS } from "../../forge/direct";
import { ollamaChat } from "../../forge/local";
import { worstCaseTokens } from "../../daemon/call-holds";
import { prepareCall, type CallSize, type ProviderDeps } from "../../daemon/provider";
import { modelQuestion, modelText, modelTextBytes, modelTextMaskingEnabled } from "../model-text";
import { personalDataMask } from "../personal-data";
import type { ChatMessage, StreamEvent } from "../providers";

const on = () => vi.stubEnv("BRAAVO_MODEL_TEXT_MASKING", "1");
afterEach(() => vi.unstubAllEnvs());
const signal = new AbortController().signal;
const all = async (source: AsyncIterable<StreamEvent>) => { const out: StreamEvent[] = []; for await (const ev of source) out.push(ev); return out; };
const said = (events: StreamEvent[], type = "text") => events.map(e => (e.type === type && "text" in e ? e.text : "")).join("");
async function* stream(...events: StreamEvent[]) { yield* events; }
const PERSONAL = ["ada@x.com", "0532 123 45 67", "TR330006100519786457841326", "4111 1111 1111 1111", "10000000146"];
/** Every mark holds eight signs of chance, the same in the whole program: `real` puts them into a short mark, `short` takes them out. */
const TAG = personalDataMask([]).mask("ada@x.com").slice("[EMAIL".length, -"1]".length);
const real = (text: string) => text.replace(/(EMAIL|PHONE|IBAN|CARD|ID)_(?=\d+(?:\]|%5D))/g, `$1${TAG}`);
const short = (text: string) => text.replaceAll(TAG, "_");

describe("a request", () => {
  const messages: ChatMessage[] = [
    { role: "user", content: "Mail ada@x.com" },
    { role: "assistant", content: "", toolCalls: [{ id: "c", name: "send", argumentsJson: '{ "to":["ada@x.com"], "n": 1.50, "phone":905321234567 }' }] },
    { role: "tool", toolCallId: "c", content: "ok ada@x.com" },
  ];

  it("ships OFF: the very same objects, also for any other value of the switch", () => {
    for (const value of [undefined, "", "0", "true"]) {
      vi.stubEnv("BRAAVO_MODEL_TEXT_MASKING", value);
      expect(modelTextMaskingEnabled()).toBe(false);
      const request = { system: "for b@x.com", messages };
      const text = modelText(request);
      expect(text.request).toBe(request);
      const source = stream();
      expect(text.restoreStream(source)).toBe(source);
      expect(text.restoreText("[EMAIL_1]")).toBe("[EMAIL_1]");
      expect(modelTextBytes("ş", "ada@x.com")).toBe(11);
    }
  });

  it("ON: values leave as marks, the rest stays character for character, the caller's own messages do not change", () => {
    on();
    const before = structuredClone(messages);
    const { request } = modelText({ system: "for b@x.com", messages });
    expect(messages).toEqual(before);
    expect(short(request.system!)).toMatch(/^for \[EMAIL_1\]\n\nSome personal data .* such as \[EMAIL_1\]\./);
    expect(JSON.parse(short(JSON.stringify(request.messages)))).toEqual([
      { role: "user", content: "Mail [EMAIL_2]" },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "send", argumentsJson: '{ "to":["[EMAIL_2]"], "n": 1.50, "phone":"[PHONE_1]" }' }] },
      { role: "tool", toolCallId: "c", content: "ok [EMAIL_2]" },
    ]);
  });

  it("ON: a tool result that is JSON stays JSON, also with a bare number and with a very long text", () => {
    on();
    const sent = (content: string) => modelText({ messages: [{ role: "tool", toolCallId: "c", content }] }).request.messages[0]!.content;
    expect(short(sent(`{"tc":10000000146,"n":[1,2.50]}`))).toBe(`{"tc":"[ID_1]","n":[1,2.50]}`);
    expect(short(sent("ada@x.com, 10000000146"))).toBe("[EMAIL_1], [ID_1]");
    const long = sent(JSON.stringify({ to: "ada@x.com", tc: 10000000146, text: "\n".repeat(5_000_000) }));
    expect(long).not.toContain("ada@x.com");
    expect(() => JSON.parse(long)).not.toThrow();
  }, 60_000);

  it("ON without personal data: unchanged, no extra line for the model", () => {
    on();
    const request = { messages: [{ role: "user" as const, content: "hi" }] };
    expect(modelText(request).request).toBe(request);
    expect(modelQuestion("hi")).toMatchObject({ question: "hi", messages: [{ role: "user", content: "hi" }] });
    expect(modelQuestion("hi")).not.toHaveProperty("system");
  });

  it("ON: a mark cut anywhere in the stream comes back whole, in its order, and nothing that is no mark is lost", async () => {
    on();
    const text = modelText({ messages });
    const answer = real("a[b] [EMAIL_1], [x](y) [EMAIL_1] [EMAIL_9] rows[email_1] 5% %5BEMAIL_1%5D [");
    const whole = `a[b] ada@x.com, [x](y) ada@x.com ${real("[EMAIL_9]")} rows[email_1] 5% ada%40x.com [`;
    for (let size = 1; size <= answer.length; size++) {
      const parts: StreamEvent[] = [];
      for (let i = 0; i < answer.length; i += size) parts.push({ type: "text", text: answer.slice(i, i + size) }, { type: "reasoning", text: answer.slice(i, i + size) });
      const events = await all(text.restoreStream(stream(...parts, { type: "usage", inputTokens: 1, outputTokens: 1 }, { type: "done", stopReason: "end_turn" })));
      expect(said(events)).toBe(whole);
      expect(said(events, "reasoning")).toBe(whole);
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      // A provider that counts along with every piece, and a stream that just ends.
      const counted = await all(text.restoreStream(stream(...parts.flatMap((part): StreamEvent[] => [{ type: "usage", inputTokens: 1, outputTokens: 1 }, part]))));
      expect(said(counted)).toBe(whole);
      expect(counted.filter(e => e.type === "usage")).toHaveLength(parts.length);
    }
  });

  it("ON: tools get the real values, and a broken stream still gives the text it held back", async () => {
    on();
    const text = modelText({ messages });
    const call = { id: "1", name: "send", argumentsJson: real('{"to":"[EMAIL_1]","tel":"[PHONE_1]"}') };
    const events = await all(text.restoreStream(stream({ type: "text", text: "see [EMA" }, { type: "tool_call", call })));
    expect(events).toEqual([{ type: "text", text: "see " }, { type: "text", text: "[EMA" }, { type: "tool_call", call: { ...call, argumentsJson: '{"to":"ada@x.com","tel":"905321234567"}' } }]);
    const seen: StreamEvent[] = [];
    await expect((async () => {
      for await (const ev of text.restoreStream((async function* () { yield { type: "text", text: "[EMA" } as const; throw new Error("cut"); })())) seen.push(ev);
    })()).rejects.toThrow("cut");
    expect(said(seen)).toBe("[EMA");
  });
});

describe("what really leaves", () => {
  const key = randomUUID();
  const sse = (...chunks: unknown[]) => new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");

  it.each(DIRECT_PROVIDERS)("braavo direct %s", async provider => {
    const run = async () => {
      let body = "";
      const res = await directChat(provider, key, "m", `Write to ${PERSONAL.join(", ")}`, { fetchImpl: async (_url, init) => {
        body = init.body;
        const text = real("Done: [EMAIL_1]");
        return new Response(JSON.stringify(provider === "anthropic" ? { content: [{ type: "text", text }] } : { choices: [{ message: { content: text } }] }));
      } });
      return { body, content: res.content };
    };
    const off = await run();
    expect(off.content).toBe(real("Done: [EMAIL_1]"));
    expect(JSON.parse(off.body)).toEqual({ model: "m", ...(provider === "anthropic" ? { max_tokens: 4096 } : {}), messages: [{ role: "user", content: `Write to ${PERSONAL.join(", ")}` }] });
    on();
    const { body, content } = await run();
    for (const value of PERSONAL) expect(body).not.toContain(value);
    expect(short(body)).toContain("Write to [EMAIL_1], [PHONE_1], [IBAN_1], [CARD_1], [ID_1]");
    expect(body).toContain("Never guess the value behind a mark.");
    expect(provider === "anthropic" ? short(JSON.parse(body).system) : JSON.parse(body).messages[0].role).toMatch(provider === "anthropic" ? /such as \[EMAIL_1\]/ : /^system$/);
    expect(content).toBe("Done: ada@x.com");
  });

  it("braavo local", async () => {
    on();
    let body = "";
    const res = await ollamaChat("http://127.0.0.1:1", "m", "Mail ada@x.com", { fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ message: { role: "assistant", content: real("To [EMAIL_1]") }, done: true }));
    } });
    expect(JSON.parse(body).messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(body).not.toContain("ada@x.com");
    expect(res.content).toBe("To ada@x.com");
  });

  const request = { system: "You work for b@x.com", messages: [{ role: "user" as const, content: `Write to ${PERSONAL.join(", ")} ${key}` }] };
  async function daemon(provider: string, deps: Partial<ProviderDeps>) {
    const call = prepareCall({ provider, model: "m" }, { keys: { get: () => key }, ...deps });
    if (!call.ok) throw new Error(call.message);
    return all(call.stream(request, signal));
  }

  it.each(["GROQ", "OLLAMA"])("the daemon and braavo code, %s: masked, measured on what is sent, values and tools restored", async provider => {
    on();
    let body = ""; const sizes: CallSize[] = [];
    const events = await daemon(provider, {
      gate: { reserve: size => { sizes.push(size); return undefined; } },
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        body = String(init.body);
        return sse({ choices: [{ delta: { content: "To [EMA" } }] }, { choices: [{ delta: { content: `IL${TAG}2] now` } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "1", function: { name: "send", arguments: real('{"to":"[EMAIL_1]"}') } }] } }] });
      }) as never,
    });
    for (const value of [...PERSONAL, "b@x.com"]) expect(body).not.toContain(value);
    if (provider === "GROQ") {
      expect(body).not.toContain(key);
      const { messages } = JSON.parse(body) as { messages: ChatMessage[] };
      expect(sizes[0]!.inputBytes).toBeGreaterThanOrEqual(messages.reduce((n, m) => n + Buffer.byteLength(m.content), 0));
      expect(worstCaseTokens(sizes[0]!.inputBytes)).toBeGreaterThan(0);
    } else expect(sizes).toEqual([]);
    expect(said(events)).toBe("To ada@x.com now");
    expect(events.find(e => e.type === "tool_call")).toMatchObject({ call: { name: "send", argumentsJson: '{"to":"b@x.com"}' } });
  });

  it("a key in the answer is still taken out when a mark stands inside it", async () => {
    on();
    const start = randomUUID();
    const call = prepareCall({ provider: "GROQ", model: "m" }, { keys: { get: () => `${start}ada@x.com` }, fetchImpl: (async () => sse({ choices: [{ delta: { content: real(`${start}[EMAIL_1] end`) } }] })) as never });
    if (!call.ok) throw new Error(call.message);
    const events = await all(call.stream({ messages: [{ role: "user", content: "Mail ada@x.com" }] }, signal));
    expect(said(events)).not.toContain(start);
    expect(said(events)).toContain("end");
  });

  it("the daemon with Anthropic's SDK", async () => {
    on();
    let sent = "";
    const events = await daemon("ANTHROPIC", { anthropicClient: async () => ({ messages: { async *stream(params) {
      sent = JSON.stringify(params);
      yield { type: "content_block_delta", delta: { type: "text_delta", text: `To [EMAIL${TAG}2` } };
      yield { type: "content_block_delta", delta: { type: "text_delta", text: "]" } };
      yield { type: "message_stop" };
    } } }) });
    for (const value of [...PERSONAL, "b@x.com", key]) expect(sent).not.toContain(value);
    expect(said(events)).toBe("To ada@x.com");
  });

  it("an estimate made before the call covers what leaves", () => {
    on();
    const { request: sent } = modelText(request);
    expect(modelTextBytes(request.system, request.messages[0].content)).toBe(Buffer.byteLength(sent.system!) + Buffer.byteLength(sent.messages[0].content));
  });
});
