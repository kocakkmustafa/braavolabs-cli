/**
 * MIRROR of @braavo/core (braavolabs platform monorepo, packages/braavo-core/src/model-wire.ts). The CLI is a separate
 * repo and cannot import the workspace package, so the file is copied verbatim below this header.
 * Change it in @braavo/core first, then re-copy.
 */
import type { AIProviderType, ChatToolCall } from "./providers";

/**
 * What differs by model on Chat Completions, for the streaming client. packages/api/src/services/ai-client.ts has the
 * same rules for the server; parity.test.ts keeps the two in step.
 */

/**
 * Request fields that differ by model. All of these models think by default; where the provider lets it be turned off
 * it is, as the models before them did not think either and the token limit of a request includes the thinking.
 */
export function modelFields(
  { provider, model }: { provider: AIProviderType; model: string },
  maxTokens: number,
): Record<string, unknown> {
  const m = model.trim().toLowerCase();
  // `max_tokens` is refused by the o-series and by later OpenAI models; Kimi K3 names only the new field.
  const limit = (provider === "OPENAI" && /^(o\d|gpt-([5-9]|\d\d))/.test(m)) || (provider === "KIMI" && m.startsWith("kimi-k3"))
    ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens };
  // From GPT-5.4 on Chat Completions takes tools only with "none".
  if (provider === "OPENAI" && /^gpt-(5\.[456]|6)(-(sol|luna|terra|mini|nano))?(-\d{4}-\d{2}-\d{2})?$/.test(m)) return { ...limit, reasoning_effort: "none" };
  if (provider === "DEEPSEEK" && /^deepseek-(flash|v4)/.test(m)) return { ...limit, thinking: { type: "disabled" } };
  if (provider === "QWEN" && /^qwen(3\.[5-9]|4)-/.test(m)) return { ...limit, enable_thinking: false };
  // Always reasons, and at "high" when nothing is said.
  if (provider === "MISTRAL" && m.startsWith("mistral-large-4")) return { ...limit, reasoning_effort: "low" };
  return limit;
}

/** Fields of the assistant message that the provider's own page asks to send back with the tool calls. */
export const REPLAYED_FIELDS: Partial<Record<AIProviderType, readonly string[]>> = {
  DEEPSEEK: ["reasoning_content"],
  KIMI: ["reasoning_content"],
  CEREBRAS: ["reasoning"],
  OPENROUTER: ["reasoning_details"],
};

/** The answer's text. Some reasoning models (Mistral Large 4) answer with a list of chunks; only its text chunks are the answer. */
export function openAIText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
}

/**
 * Gathers the reasoning fields of one streamed answer and puts them on its first tool call. Text pieces are joined;
 * pieces that come as a list (OpenRouter) are kept in their order.
 */
export function reasoningCarry(provider: AIProviderType, model: string) {
  const kept: Record<string, unknown> = {};
  return {
    add(delta: Record<string, unknown>): void {
      for (const field of REPLAYED_FIELDS[provider] ?? []) {
        const value = delta[field];
        if (typeof value === "string" && value) kept[field] = `${kept[field] ?? ""}${value}`;
        else if (Array.isArray(value) && value.length)
          kept[field] = [...((kept[field] as unknown[] | undefined) ?? []), ...value];
      }
    },
    onto: (call: ChatToolCall): ChatToolCall =>
      Object.keys(kept).length ? { ...call, carry: { by: `${provider}/${model}`, message: kept } } : call,
  };
}

/** The fields to send back with these calls: only to the model that wrote them. */
export const replayed = (calls: ChatToolCall[], provider: AIProviderType, model: string): Record<string, unknown> =>
  calls[0]?.carry?.by === `${provider}/${model}` ? calls[0].carry.message : {};
