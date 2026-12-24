import { type PersonalDataMask, personalDataMask } from "./personal-data";
import type { StreamEvent } from "./providers";
import type { StreamRequest } from "./stream";

/**
 * EK1-06: text that goes to a model without the server leaves with marks in place of personal data, and the answer gets the
 * values back. The server does the same for its own calls (platform lib/model-text.ts). Every way out here uses it: the daemon
 * and coding calls (daemon/provider.ts), `braavo direct` and `braavo local`. Limits: docs/model-text-masking.md.
 *
 * BRAAVO_MODEL_TEXT_MASKING=1, OFF by default: every request is byte for byte what it was.
 */
export const modelTextMaskingEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_MODEL_TEXT_MASKING === "1";

const note = (mark: string, tools: boolean) => `Some personal data in this conversation is replaced by marks such as ${mark}. Where you mean such a value, in an answer or in a tool call, write its mark exactly as it stands. Never guess the value behind a mark.${tools ? " A value may hold spaces, brackets or a plus sign: put its mark in quotes in a shell command." : ""}`;

/** Arguments are JSON, and so are many tool results: every text and number in them is masked on its own; all else stays character for character. */
function maskJson(json: string, mask: PersonalDataMask["mask"]): string {
  try { JSON.parse(json); } catch { return mask(json); }
  const token = /"|-?\d[\d.eE+-]*/g;
  let out = "", from = 0;
  for (let m = token.exec(json); m; m = token.exec(json)) {
    if (m[0] === "\"") { // to the quote that has no backslash of its own; a pattern for it fails on very long texts
      let end = m.index + 1;
      while (json[end] !== "\"") end += json[end] === "\\" ? 2 : 1;
      token.lastIndex = end + 1;
    }
    const raw = json.slice(m.index, token.lastIndex);
    const value = m[0] === "\"" ? JSON.parse(raw) as string : raw;
    const next = mask(value);
    if (next === value) continue;
    out += json.slice(from, m.index) + JSON.stringify(next);
    from = token.lastIndex;
  }
  return from ? out + json.slice(from) : json;
}

/** An end of a text that can still become a mark with the next piece of the stream, also one in a web address (%5B…%5D). */
const OPEN_MARK = /(?:\[|%5B)(?:[a-z]{0,5}|(?:email|phone|iban|card|id)_[0-9a-f_]{0,16}(?:%5?)?)$|%5?$/i;

type Conversation = Pick<StreamRequest, "system" | "messages" | "tools">;
export interface ModelText<R> {
  request: R;
  restoreText(answer: string): string;
  restoreStream(source: AsyncIterable<StreamEvent>): AsyncIterable<StreamEvent>;
}

/** With the switch OFF, or without personal data, exactly what came in. */
export function modelText<R extends Conversation>(request: R): ModelText<R> {
  const same: ModelText<R> = { request, restoreText: answer => answer, restoreStream: source => source };
  if (!modelTextMaskingEnabled()) return same;
  const calls = (m: R["messages"][number]) => (m.role === "assistant" && m.toolCalls) || [];
  const tools = !!request.tools?.length;
  const data = personalDataMask([request.system ?? "", ...request.messages.flatMap(m => [m.content, ...calls(m).map(c => c.argumentsJson)])]);
  const system = data.mask(request.system ?? "");
  const messages = request.messages.map(m => ({
    ...m, content: m.role === "tool" ? maskJson(m.content, data.mask) : data.mask(m.content),
    ...(calls(m).length ? { toolCalls: calls(m).map(c => ({ ...c, argumentsJson: maskJson(c.argumentsJson, data.mask) })) } : {}),
  })) as R["messages"];
  if (!data.example) return same;
  return {
    request: { ...request, system: (system ? `${system}\n\n` : "") + note(data.example, tools), messages },
    restoreText: data.restore,
    // The values hold no quote, backslash or control character, so arguments stay JSON.
    async *restoreStream(source) {
      const held = { text: "", reasoning: "" };
      function* rest(): Generator<StreamEvent> {
        for (const type of ["text", "reasoning"] as const) {
          const text = held[type];
          held[type] = "";
          if (text) yield { type, text };
        }
      }
      try {
        for await (const event of source) {
          // Some providers count along with every piece: a count ends no text.
          if (event.type === "usage") yield event;
          else if (event.type === "text" || event.type === "reasoning") {
            const text = held[event.type] + event.text;
            const open = text.search(OPEN_MARK);
            held[event.type] = open < 0 ? "" : text.slice(open);
            const ready = open < 0 ? text : text.slice(0, open);
            if (ready) yield { type: event.type, text: data.restore(ready) };
          } else {
            yield* rest();
            yield event.type === "tool_call" ? { type: "tool_call", call: { ...event.call, argumentsJson: data.restore(event.call.argumentsJson) } } : event;
          }
        }
      } catch (error) { yield* rest(); throw error; }
      yield* rest();
    },
  };
}

export interface ModelMessage { role: "system" | "user"; content: string }
export interface ModelQuestion {
  /** Only when something was replaced: how the model is to use the marks. */
  system?: string;
  question: string;
  /** Both as chat messages. */
  messages: ModelMessage[];
  restore(answer: string): string;
}

/** The same for a call that is one question. */
export function modelQuestion(question: string): ModelQuestion {
  const { request: { system, messages: [first] }, restoreText } = modelText<Conversation>({ messages: [{ role: "user", content: question }] });
  const user: ModelMessage = { role: "user", content: first.content };
  return { question: user.content, restore: restoreText, ...(system ? { system, messages: [{ role: "system", content: system }, user] } : { messages: [user] }) };
}

/** UTF-8 size of what a call with this system text and question sends, for an estimate made before the call. Without tools: with them the note is one sentence longer. */
export function modelTextBytes(system: string, question: string): number {
  const { request } = modelText<Conversation>({ system, messages: [{ role: "user", content: question }] });
  return Buffer.byteLength(request.system ?? "") + Buffer.byteLength(request.messages[0].content);
}
