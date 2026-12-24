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

/** Every value the text gives up, in its order. */
function valuesOf(text: string): string[] {
  const mask = personalDataMask([text]);
  const masked = mask.mask(text);
  expect(mask.restore(masked)).toBe(text);
  return [...masked.matchAll(/\[(?:EMAIL|PHONE|IBAN|CARD|ID)_\w+\]/g)].map(m => mask.restore(m[0]));
}

describe("the detector is the platform's", () => {
  it.each<[string, string[]]>([
    ["Write to ada.l+x@mail.example.co.uk.", ["ada.l+x@mail.example.co.uk"]],
    ["<şule@örnek.com>;b@x.io,_c_d@x.io _e@x.io_", ["şule@örnek.com", "b@x.io", "_c_d@x.io", "e@x.io"]],
    ["+90 532 123 45 67 532 987 65 43", ["+90 532 123 45 67", "532 987 65 43"]],
    ["(415) 555-2671, 020 7946 0958; 06 12 34 56 78; +49 30 1234567", ["(415) 555-2671", "020 7946 0958", "06 12 34 56 78", "+49 30 1234567"]],
    ["IBAN TR33 0006 1005 1978 6457 8413 26, card 5500005555555559, TC 10000000146.", ["TR33 0006 1005 1978 6457 8413 26", "5500005555555559", "10000000146"]],
    ["Revenue 5368709120 on 01.02.2024 15:30, icon@2x.png, git@github.com:a/b, 192.168.10.200, 1700000000000", []],
    ["o'brien@x.com ada@x.com1 +49 30 1234 5678 4111111111111112", []],
  ])("%s", (text, values) => expect(valuesOf(text)).toEqual(values));

  it("a mark that already stands in the text keeps its own meaning, and the same text gives the same marks", () => {
    const text = "[EMAIL_1] [email_7] is not ada@x.com";
    const mask = personalDataMask([text]);
    const masked = mask.mask(text);
    const mark = /\[EMAIL_[0-9a-f]{8}_1\]/.exec(masked)![0];
    expect(masked).toBe(`[EMAIL_1] [email_7] is not ${mark}`);
    expect(mask.restore(`[EMAIL_1] [EMAIL_2] ${mark} ${mark.toLowerCase()}`)).toBe("[EMAIL_1] [EMAIL_2] ada@x.com ada@x.com");
    expect(personalDataMask([text]).mask(text)).toBe(masked);
    // Somebody who writes the next tag into the text gets another one.
    const guess = mark.slice(7, 15);
    const other = personalDataMask([text, guess]).mask(text);
    expect(other).not.toContain(guess);
  });

  it("a tag is chance: another program gives the same text another one, so nobody can try values against it", async () => {
    const tag = (mask: typeof personalDataMask) => mask(["x"], true).mask("ada@x.com");
    vi.resetModules();
    const other = (await import("../personal-data")).personalDataMask;
    expect(tag(personalDataMask)).toMatch(/^\[EMAIL_[0-9a-f]{8}_1\]$/);
    expect(tag(other)).not.toBe(tag(personalDataMask));
  });

  it("a short mark counts only as it was given out: `rows[email_1]` in an answer stays code", () => {
    const mask = personalDataMask(["ada@x.com"]);
    mask.mask("ada@x.com");
    expect(mask.restore("rows[email_1] [EMAIL_1]")).toBe("rows[email_1] ada@x.com");
  });
});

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
    expect(request.system).toMatch(/^for \[EMAIL_1\]\n\nSome personal data .* such as \[EMAIL_1\]\./);
    expect(request.messages).toEqual([
      { role: "user", content: "Mail [EMAIL_2]" },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "send", argumentsJson: '{ "to":["[EMAIL_2]"], "n": 1.50, "phone":"[PHONE_1]" }' }] },
      { role: "tool", toolCallId: "c", content: "ok [EMAIL_2]" },
    ]);
  });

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
    const answer = "a[b] [EMAIL_1], [x](y) [EMAIL_1] [EMAIL_9] [";
    const whole = "a[b] ada@x.com, [x](y) ada@x.com [EMAIL_9] [";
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
    const call = { id: "1", name: "send", argumentsJson: '{"to":"[EMAIL_1]","tel":"[PHONE_1]"}' };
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
        const text = "Done: [EMAIL_1]";
        return new Response(JSON.stringify(provider === "anthropic" ? { content: [{ type: "text", text }] } : { choices: [{ message: { content: text } }] }));
      } });
      return { body, content: res.content };
    };
    const off = await run();
    expect(off.content).toBe("Done: [EMAIL_1]");
    expect(JSON.parse(off.body)).toEqual({ model: "m", ...(provider === "anthropic" ? { max_tokens: 4096 } : {}), messages: [{ role: "user", content: `Write to ${PERSONAL.join(", ")}` }] });
    on();
    const { body, content } = await run();
    for (const value of PERSONAL) expect(body).not.toContain(value);
    expect(body).toContain("Write to [EMAIL_1], [PHONE_1], [IBAN_1], [CARD_1], [ID_1]");
    expect(body).toContain("Never guess the value behind a mark.");
    expect(provider === "anthropic" ? JSON.parse(body).system : JSON.parse(body).messages[0].role).toMatch(provider === "anthropic" ? /such as \[EMAIL_1\]/ : /^system$/);
    expect(content).toBe("Done: ada@x.com");
  });

  it("braavo local", async () => {
    on();
    let body = "";
    const res = await ollamaChat("http://127.0.0.1:1", "m", "Mail ada@x.com", { fetchImpl: async (_url, init) => {
      body = init.body;
      return new Response(JSON.stringify({ message: { role: "assistant", content: "To [EMAIL_1]" }, done: true }));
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
        return sse({ choices: [{ delta: { content: "To [EMA" } }] }, { choices: [{ delta: { content: "IL_2] now" } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "1", function: { name: "send", arguments: '{"to":"[EMAIL_1]"}' } }] } }] });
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
    const call = prepareCall({ provider: "GROQ", model: "m" }, { keys: { get: () => `${start}ada@x.com` }, fetchImpl: (async () => sse({ choices: [{ delta: { content: `${start}[EMAIL_1] end` } }] })) as never });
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
      yield { type: "content_block_delta", delta: { type: "text_delta", text: "To [EMAIL_2" } };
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
