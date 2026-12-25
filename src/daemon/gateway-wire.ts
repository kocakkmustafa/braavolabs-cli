import type { ChatMessage, ChatStopReason, ChatToolCall, ChatToolDef } from "../core/providers";

/**
 * EK1-06: the two outside formats of the local address, after the public references read on 2026-12-25
 * (developers.openai.com, Chat Completions; platform.claude.com, Messages). Only what the shared provider client can carry
 * is taken: text, function tools, temperature, top_p and the choice of tool. Everything else is refused by name, never
 * dropped in silence, except fields that change nothing about the answer. Texts here are for programs and stay English.
 */
export class WireError extends Error {}

export interface WireCall {
  model: string; system?: string; messages: ChatMessage[]; tools?: ChatToolDef[]; maxTokens?: number; stream: boolean;
  temperature?: number; topP?: number;
  choice?: "auto" | "required" | "none" | { name: string };
  includeUsage?: boolean;
}
export interface WireResult { text: string; calls: ChatToolCall[]; stop: ChatStopReason; inputTokens: number; outputTokens: number }
/** What can go wrong for the tool; each format has its own status and type for it. */
export type Problem = "invalid" | "unauthorized" | "forbidden" | "model" | "limit" | "busy" | "too-large" | "not-found" | "unavailable" | "provider" | "provider-busy";
export interface WireStream { start(): string; text(value: string): string; tool(call: ChatToolCall): string; end(result: WireResult): string; error(kind: Problem, message: string): string }
export interface Wire {
  parse(body: unknown): WireCall;
  answer(id: string, model: string, result: WireResult): unknown;
  stream(id: string, model: string, call: WireCall): WireStream;
  error(kind: Problem, message: string): { status: number; body: unknown };
  models(models: string[]): unknown;
}

const bad = (message: string): never => { throw new WireError(message); };
const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const object = (v: unknown, where: string): Record<string, any> => (isObject(v) ? v : bad(`${where} must be an object`));
const text = (v: unknown, where: string): string => (typeof v === "string" ? v : bad(`${where} must be text`));
const filled = (v: unknown, where: string): string => text(v, where) || bad(`${where} must not be empty`);
/** Leaves as it is, past the masking of personal data: so it can only look like an id. */
const callId = (v: unknown, where: string): string => { const id = filled(v, where); return /^[A-Za-z0-9_.:|/+=-]{1,256}$/.test(id) ? id : bad(`${where} is not an id`); };
const list = (v: unknown, where: string): unknown[] => (Array.isArray(v) ? v : bad(`${where} must be a list`));
const number = (v: unknown, where: string, max: number): number | undefined =>
  v === undefined || v === null ? undefined : typeof v === "number" && v >= 0 && v <= max ? v : bad(`${where} must be a number from 0 to ${max}`);
const count = (v: unknown, where: string): number | undefined =>
  v === undefined || v === null ? undefined : Number.isSafeInteger(v) && (v as number) > 0 ? v as number : bad(`${where} must be a whole number above 0`);
const flag = (v: unknown, where: string): boolean => (v === undefined || v === null ? false : typeof v === "boolean" ? v : bad(`${where} must be true or false`));

/** Field names are shown back; anything that does not look like one is not. */
function only(value: Record<string, any>, known: string[], where = ""): void {
  for (const [key, v] of Object.entries(value)) {
    if (v !== null && v !== undefined && !known.includes(key)) bad(`${where}${/^[a-z_]{1,40}$/i.test(key) ? key : "a field"} is not supported by the local address`);
  }
}
const EMPTY_SCHEMA = { type: "object", properties: {} };
const toolName = (v: unknown, where: string): string => (typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v) ? v : bad(`${where} is not a valid tool name`));
const namedChoice = (name: unknown, tools: ChatToolDef[] | undefined): { name: string } =>
  tools?.some(t => t.name === name) ? { name: name as string } : bad("tool_choice names a tool that is not in tools");
/** Text, or a list of text parts. */
function plain(v: unknown, where: string): string {
  if (typeof v === "string") return v;
  return list(v, where).map((part, i) => {
    const at = `${where}[${i}]`; const p = object(part, at);
    if (p.type !== "text") bad(`${at}: only text is supported by the local address`);
    only(p, ["type", "text", "cache_control"], `${at}.`);
    return text(p.text, `${at}.text`);
  }).join("");
}
function finish(call: WireCall): WireCall {
  if (!call.messages.length) bad("messages must not be empty");
  if (call.choice && !call.tools?.length) { if (call.choice === "required") bad("tool_choice needs tools"); delete call.choice; }
  return call;
}

// ─── OpenAI Chat Completions ─────────────────────────────────────────────

const OPENAI_FIELDS = ["model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature", "top_p", "tools", "tool_choice",
  "n", "store", "logprobs", "parallel_tool_calls", "frequency_penalty", "presence_penalty", "response_format", "user", "metadata", "safety_identifier", "prompt_cache_key"];
/** Accepted only with the value that means "as usual". */
const OPENAI_USUAL: Record<string, (v: unknown) => boolean> = {
  n: v => v === 1, store: v => v === false, logprobs: v => v === false, parallel_tool_calls: v => v === true, frequency_penalty: v => v === 0,
  presence_penalty: v => v === 0, response_format: v => isObject(v) && v.type === "text",
};

/** Checked before money is held: a text that is no JSON object would only fail on its way to the provider. */
function argumentsOf(v: unknown, where: string): string {
  const json = text(v, where) || "{}";
  let value: unknown;
  try { value = JSON.parse(json); } catch { bad(`${where} is not JSON`); }
  object(value, where);
  return json;
}
function openaiMessages(raw: unknown): Pick<WireCall, "system" | "messages"> {
  const system: string[] = []; const messages: ChatMessage[] = [];
  list(raw, "messages").forEach((item, i) => {
    const at = `messages[${i}]`; const m = object(item, at);
    if (m.role === "system" || m.role === "developer") {
      only(m, ["role", "content", "name"], `${at}.`);
      if (messages.length) bad(`${at}: a ${m.role} message is only supported before the conversation`);
      system.push(plain(m.content, `${at}.content`));
    } else if (m.role === "user") {
      only(m, ["role", "content", "name"], `${at}.`);
      messages.push({ role: "user", content: plain(m.content, `${at}.content`) });
    } else if (m.role === "tool") {
      only(m, ["role", "content", "tool_call_id", "name"], `${at}.`);
      messages.push({ role: "tool", toolCallId: callId(m.tool_call_id, `${at}.tool_call_id`), content: plain(m.content, `${at}.content`) });
    } else if (m.role === "assistant") {
      only(m, ["role", "content", "tool_calls", "name", ...(Array.isArray(m.annotations) && !m.annotations.length ? ["annotations"] : [])], `${at}.`);
      const calls = m.tool_calls == null ? [] : list(m.tool_calls, `${at}.tool_calls`).map((c, j) => {
        const where = `${at}.tool_calls[${j}]`; const call = object(c, where); const fn = object(call.function, `${where}.function`);
        if (call.type !== undefined && call.type !== "function") bad(`${where}: only function tools are supported`);
        return { id: callId(call.id, `${where}.id`), name: toolName(fn.name, `${where}.function.name`), argumentsJson: argumentsOf(fn.arguments, `${where}.function.arguments`) };
      });
      messages.push({ role: "assistant", content: m.content == null ? "" : plain(m.content, `${at}.content`), ...(calls.length ? { toolCalls: calls } : {}) });
    } else bad(`${at}.role is not supported`);
  });
  return { ...(system.length ? { system: system.join("\n\n") } : {}), messages };
}

const OPENAI_FINISH: Record<ChatStopReason, string> = { end_turn: "stop", tool_use: "tool_calls", max_tokens: "length", refusal: "content_filter", other: "stop" };
const OPENAI_ERROR: Record<Problem, [status: number, type: string, code: string | null]> = {
  invalid: [400, "invalid_request_error", null], unauthorized: [401, "invalid_request_error", "invalid_api_key"], forbidden: [403, "invalid_request_error", "access_denied"],
  model: [404, "invalid_request_error", "model_not_found"], limit: [429, "insufficient_quota", "insufficient_quota"], busy: [429, "rate_limit_error", "rate_limit_exceeded"],
  "too-large": [413, "invalid_request_error", null], "not-found": [404, "invalid_request_error", null], unavailable: [503, "server_error", null],
  provider: [502, "server_error", null], "provider-busy": [429, "rate_limit_error", "rate_limit_exceeded"],
};
const openaiCall = (call: ChatToolCall) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.argumentsJson || "{}" } });
const openaiUsage = (r: WireResult) => ({ prompt_tokens: r.inputTokens, completion_tokens: r.outputTokens, total_tokens: r.inputTokens + r.outputTokens });
const seconds = () => Math.floor(Date.now() / 1000);

export const openai: Wire = {
  parse(raw) {
    const body = object(raw, "body");
    only(body, OPENAI_FIELDS);
    for (const [key, usual] of Object.entries(OPENAI_USUAL)) if (body[key] != null && !usual(body[key])) bad(`${key}: only the usual value is supported by the local address`);
    const tools = body.tools == null ? undefined : list(body.tools, "tools").map((item, i): ChatToolDef => {
      const at = `tools[${i}]`; const t = object(item, at);
      if (t.type !== "function") bad(`${at}: only function tools are supported`);
      const fn = object(t.function, `${at}.function`);
      only(fn, ["name", "description", "parameters", ...(fn.strict === false ? ["strict"] : [])], `${at}.function.`);
      return { name: toolName(fn.name, `${at}.function.name`), description: fn.description == null ? "" : text(fn.description, `${at}.function.description`),
        inputSchema: fn.parameters == null ? EMPTY_SCHEMA : object(fn.parameters, `${at}.function.parameters`) };
    });
    const c = body.tool_choice;
    const choice = c == null ? undefined : c === "auto" || c === "none" || c === "required" ? c
      : isObject(c) && c.type === "function" ? namedChoice(c.function?.name, tools) : bad("tool_choice is not supported");
    const options = body.stream_options == null ? {} : object(body.stream_options, "stream_options");
    return finish({
      model: filled(body.model, "model"), ...openaiMessages(body.messages), ...(tools?.length ? { tools } : {}), ...(choice ? { choice } : {}),
      maxTokens: count(body.max_completion_tokens, "max_completion_tokens") ?? count(body.max_tokens, "max_tokens"), stream: flag(body.stream, "stream"),
      temperature: number(body.temperature, "temperature", 2), topP: number(body.top_p, "top_p", 1), includeUsage: flag(options.include_usage, "stream_options.include_usage"),
    });
  },
  answer: (id, model, r) => ({
    id: `chatcmpl-${id}`, object: "chat.completion", created: seconds(), model,
    choices: [{ index: 0, message: { role: "assistant", content: r.text || (r.calls.length ? null : ""), refusal: null, ...(r.calls.length ? { tool_calls: r.calls.map(openaiCall) } : {}) },
      logprobs: null, finish_reason: OPENAI_FINISH[r.stop] }],
    usage: openaiUsage(r),
  }),
  stream(id, model, call) {
    const base = { id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: seconds(), model };
    const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    const chunk = (delta: object, reason: string | null = null) => line({ ...base, choices: [{ index: 0, delta, logprobs: null, finish_reason: reason }], ...(call.includeUsage ? { usage: null } : {}) });
    let tools = 0;
    return {
      start: () => chunk({ role: "assistant", content: "" }),
      text: value => chunk({ content: value }),
      tool: c => chunk({ tool_calls: [{ index: tools++, ...openaiCall(c) }] }),
      end: r => `${chunk({}, OPENAI_FINISH[r.stop])}${call.includeUsage ? line({ ...base, choices: [], usage: openaiUsage(r) }) : ""}data: [DONE]\n\n`,
      // The reference names no shape for an error inside a stream. No [DONE] follows, so a cut answer never looks finished.
      error: (kind, message) => line(openai.error(kind, message).body),
    };
  },
  error: (kind, message) => { const [status, type, code] = OPENAI_ERROR[kind]; return { status, body: { error: { message, type, param: null, code } } }; },
  models: models => ({ object: "list", data: models.map(id => ({ id, object: "model", created: 0, owned_by: id.slice(0, id.indexOf("/")).toLowerCase() })) }),
};

// ─── Anthropic Messages ──────────────────────────────────────────────────

const ANTHROPIC_FIELDS = ["model", "messages", "max_tokens", "system", "stream", "temperature", "top_p", "tools", "tool_choice", "metadata", "thinking"];

function anthropicMessages(raw: unknown): ChatMessage[] {
  const out: ChatMessage[] = [];
  list(raw, "messages").forEach((item, i) => {
    const at = `messages[${i}]`; const m = object(item, at);
    only(m, ["role", "content"], `${at}.`);
    if (m.role !== "user" && m.role !== "assistant") bad(`${at}.role is not supported`);
    let words = ""; const calls: ChatToolCall[] = [];
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : list(m.content, `${at}.content`);
    parts.forEach((part, j) => {
      const where = `${at}.content[${j}]`; const b = object(part, where);
      if (b.type === "text") {
        only(b, ["type", "text", "cache_control"], `${where}.`);
        if (calls.length) bad(`${where}: text after a tool call is not supported by the local address`);
        words += text(b.text, `${where}.text`);
      } else if (b.type === "tool_use" && m.role === "assistant") {
        only(b, ["type", "id", "name", "input", "cache_control"], `${where}.`);
        calls.push({ id: callId(b.id, `${where}.id`), name: toolName(b.name, `${where}.name`), argumentsJson: JSON.stringify(object(b.input, `${where}.input`)) });
      } else if (b.type === "tool_result" && m.role === "user") {
        only(b, ["type", "tool_use_id", "content", "is_error", "cache_control"], `${where}.`);
        if (words) bad(`${where}: a tool result must come before text`);
        const result = b.content == null ? "" : plain(b.content, `${where}.content`);
        // The shared client has no field for a failed tool; the model must still learn of it.
        out.push({ role: "tool", toolCallId: callId(b.tool_use_id, `${where}.tool_use_id`), content: flag(b.is_error, `${where}.is_error`) ? `Error: ${result}` : result });
      } else bad(`${where}: this kind of content is not supported by the local address`);
    });
    if (m.role === "assistant") out.push({ role: "assistant", content: words, ...(calls.length ? { toolCalls: calls } : {}) });
    else if (words) out.push({ role: "user", content: words });
  });
  return out;
}

const ANTHROPIC_STOP: Record<ChatStopReason, string> = { end_turn: "end_turn", tool_use: "tool_use", max_tokens: "max_tokens", refusal: "refusal", other: "end_turn" };
const ANTHROPIC_ERROR: Record<Problem, [status: number, type: string]> = {
  invalid: [400, "invalid_request_error"], unauthorized: [401, "authentication_error"], forbidden: [403, "permission_error"], model: [404, "not_found_error"],
  limit: [402, "billing_error"], busy: [429, "rate_limit_error"], "too-large": [413, "request_too_large"], "not-found": [404, "not_found_error"],
  unavailable: [500, "api_error"], provider: [500, "api_error"], "provider-busy": [529, "overloaded_error"],
};
const inputOf = (call: ChatToolCall): unknown => { try { return JSON.parse(call.argumentsJson || "{}"); } catch { return {}; } };

export const anthropic: Wire = {
  parse(raw) {
    const body = object(raw, "body");
    only(body, ANTHROPIC_FIELDS);
    if (body.thinking != null && !(isObject(body.thinking) && body.thinking.type === "disabled")) bad("thinking: only disabled is supported by the local address");
    const tools = body.tools == null ? undefined : list(body.tools, "tools").map((item, i): ChatToolDef => {
      const at = `tools[${i}]`; const t = object(item, at);
      if (t.type != null && t.type !== "custom") bad(`${at}: only tools of the caller are supported`);
      only(t, ["type", "name", "description", "input_schema", "cache_control"], `${at}.`);
      return { name: toolName(t.name, `${at}.name`), description: t.description == null ? "" : text(t.description, `${at}.description`), inputSchema: object(t.input_schema, `${at}.input_schema`) };
    });
    const c = body.tool_choice == null ? undefined : object(body.tool_choice, "tool_choice");
    if (c) only(c, ["type", "name", ...(c.disable_parallel_tool_use === false ? ["disable_parallel_tool_use"] : [])], "tool_choice.");
    const choice = !c ? undefined : c.type === "auto" ? "auto" : c.type === "any" ? "required" : c.type === "none" ? "none"
      : c.type === "tool" ? namedChoice(c.name, tools) : bad("tool_choice is not supported");
    const system = body.system == null ? "" : plain(body.system, "system");
    return finish({
      model: filled(body.model, "model"), ...(system ? { system } : {}), messages: anthropicMessages(body.messages), ...(tools?.length ? { tools } : {}),
      ...(choice ? { choice } : {}), maxTokens: count(body.max_tokens, "max_tokens") ?? bad("max_tokens is required"), stream: flag(body.stream, "stream"),
      temperature: number(body.temperature, "temperature", 1), topP: number(body.top_p, "top_p", 1),
    });
  },
  answer: (id, model, r) => ({
    id: `msg_${id}`, type: "message", role: "assistant", model,
    content: [...(r.text ? [{ type: "text", text: r.text }] : []), ...r.calls.map(c => ({ type: "tool_use", id: c.id, name: c.name, input: inputOf(c) }))],
    stop_reason: ANTHROPIC_STOP[r.stop], stop_sequence: null, usage: { input_tokens: r.inputTokens, output_tokens: r.outputTokens },
  }),
  stream(id, model) {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    let index = -1; let open = false;
    const close = () => { if (!open) return ""; open = false; return event("content_block_stop", { index }); };
    return {
      start: () => event("message_start", { message: { id: `msg_${id}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }),
      text: value => {
        const begin = open ? "" : event("content_block_start", { index: ++index, content_block: { type: "text", text: "" } });
        open = true;
        return begin + event("content_block_delta", { index, delta: { type: "text_delta", text: value } });
      },
      tool: c => [close(), event("content_block_start", { index: ++index, content_block: { type: "tool_use", id: c.id, name: c.name, input: {} } }),
        event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: c.argumentsJson || "{}" } }), event("content_block_stop", { index })].join(""),
      end: r => [close(), event("message_delta", { delta: { stop_reason: ANTHROPIC_STOP[r.stop], stop_sequence: null }, usage: { input_tokens: r.inputTokens, output_tokens: r.outputTokens } }),
        event("message_stop", {})].join(""),
      error: (kind, message) => event("error", { error: (anthropic.error(kind, message).body as { error: object }).error }),
    };
  },
  error: (kind, message) => { const [status, type] = ANTHROPIC_ERROR[kind]; return { status, body: { type: "error", error: { type, message } } }; },
  models: models => ({ data: models.map(id => ({ type: "model", id, display_name: id, created_at: "1970-01-01T00:00:00Z" })), first_id: models[0] ?? null, has_more: false, last_id: models.at(-1) ?? null }),
};

/** The fields for the provider that the shared request type has no place for (`extraBody`). */
export function providerFields(provider: string, call: WireCall): Record<string, unknown> {
  const c = call.choice;
  const choice = c === undefined ? undefined : provider === "ANTHROPIC"
    ? (typeof c === "object" ? { type: "tool", name: c.name } : { type: c === "required" ? "any" : c })
    : (typeof c === "object" ? { type: "function", function: { name: c.name } } : c);
  return { ...(call.temperature === undefined ? {} : { temperature: call.temperature }), ...(call.topP === undefined ? {} : { top_p: call.topP }), ...(choice === undefined ? {} : { tool_choice: choice }) };
}
