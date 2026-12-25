import type { ChatToolCall, StreamEvent } from "../core/providers";
import type { StreamRequest } from "../core/stream";

// Share only within one coding run (writer and reviewer). Never enumerate
// unrelated credentials or expand placeholders received from a model.
export function credentialScope() {
  const secrets = new Set<string>();
  const mask = (text: string) => {
    for (const secret of secrets) text = text.split(secret).join("[redacted]");
    return text;
  };
  const reject = () => { throw new Error("Provider content blocked [redacted]"); };
  const assertClean = (value: unknown) => {
    if (typeof value === "string") {
      for (const secret of secrets) if (value.includes(secret)) reject();
    } else if (value && typeof value === "object") {
      for (const [key, part] of Object.entries(value)) { assertClean(key); assertClean(part); }
    }
  };
  function checkTool(call: ChatToolCall) {
    assertClean(call);
    let decoded: unknown;
    try { decoded = JSON.parse(call.argumentsJson); } catch { return; }
    assertClean(decoded);
  }

  function protect(request: StreamRequest, model: string): StreamRequest {
    if (!secrets.size) return request;
    // Never rewrite identifiers, tool contracts or executable arguments.
    assertClean(model);
    assertClean(request.tools);
    const messages = request.messages.map(message => {
      if (message.role === "assistant") message.toolCalls?.forEach(checkTool);
      if (message.role === "tool") assertClean(message.toolCallId);
      return { ...message, content: mask(message.content) };
    });
    return { ...request, system: request.system === undefined ? undefined : mask(request.system), messages };
  }

  async function* filter(source: AsyncIterable<StreamEvent>, steady = false): AsyncGenerator<StreamEvent> {
    if (!secrets.size) { yield* source; return; }
    // Hold only a suffix that can still complete a credential in the next
    // delta. Text and reasoning are consumed separately by callers.
    // `steady`: hold the same length whatever the text is, so that neither the size nor the time of a piece
    // depends on the credential. Tool calls then wait for the end, behind the text that came before them.
    const pending = { text: "", reasoning: "" };
    const longest = Math.max(255, ...[...secrets].map(secret => secret.length - 1)); // not the length of the key either
    const later: StreamEvent[] = [];
    for await (const event of source) {
      if (event.type === "text" || event.type === "reasoning") {
        const text = mask(pending[event.type] + event.text);
        let keep = steady ? Math.min(longest, text.length) : 0;
        if (!steady) for (const secret of secrets) {
          for (let i = Math.min(secret.length - 1, text.length); i > keep; i--) {
            if (text.endsWith(secret.slice(0, i))) { keep = i; break; }
          }
        }
        pending[event.type] = text.slice(text.length - keep);
        if (text.length > keep) yield { type: event.type, text: text.slice(0, text.length - keep) };
        continue;
      }
      if (event.type === "tool_call") { checkTool(event.call); if (steady) { later.push(event); continue; } }
      if (event.type === "usage" && ![event.inputTokens, event.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) reject();
      if (event.type === "done") {
        for (const type of ["text", "reasoning"] as const) {
          if (pending[type]) yield { type, text: pending[type] };
          pending[type] = "";
        }
        yield* later;
      }
      yield event;
    }
  }

  function add(secret: string) {
    // Ambiguous overlapping credentials must never release a partial suffix.
    for (const other of secrets) {
      if (other !== secret && (secret.includes(other) || other.includes(secret))) reject();
    }
    secrets.add(secret);
  }
  return { add, mask, protect, filter };
}
