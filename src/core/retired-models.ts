import type { AIProviderType } from "./providers";

/**
 * Model names that their provider has ended or will end soon (each provider's own model pages, read 2026-12-25).
 * The same list as packages/api/src/lib/retired-models.ts of the platform. A stored name is still sent, because the
 * provider alone knows its last day; when the provider refuses it, the person reads that the model is no longer
 * offered and not a bare status.
 */
export const RETIRED_MODELS: Partial<Record<AIProviderType, readonly string[]>> = {
  ANTHROPIC: [
    "claude-sonnet-4-5", "claude-sonnet-4", "claude-sonnet-4-0", "claude-opus-4-5", "claude-opus-4-1", "claude-opus-4",
    "claude-opus-4-0", "claude-3-7-sonnet", "claude-3-7-sonnet-latest", "claude-3-5-sonnet",
    "claude-3-5-sonnet-latest", "claude-3-5-haiku", "claude-3-5-haiku-latest", "claude-3-opus", "claude-3-opus-latest",
    "claude-3-sonnet", "claude-3-haiku", "claude-2.0", "claude-2.1",
  ],
  OPENAI: ["gpt-4o", "gpt-4o-mini", "gpt-4-turbo", "o1", "o1-mini"],
  GOOGLE: ["gemini-1.5-pro", "gemini-1.5-flash", "gemini-pro"],
  MISTRAL: ["mistral-large-latest", "mistral-medium-latest", "open-mistral-7b"],
  GROQ: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "mixtral-8x7b-32768"],
  OPENROUTER: ["openai/gpt-4o", "anthropic/claude-sonnet-4-5", "google/gemini-pro-1.5"],
  DEEPSEEK: ["deepseek-chat", "deepseek-reasoner", "deepseek-coder"],
  KIMI: ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k", "moonshot-v1-auto"],
  QWEN: ["qwen-max", "qwen-plus", "qwen-turbo", "qwen-long", "qwen2.5-72b-instruct", "qwen2.5-32b-instruct"],
  CEREBRAS: ["glm-4.7"],
};

/**
 * Chat models of the same pages that were never offered here, but can stand in a saved setting or in a provider's live
 * list. Names without their date: `isRetiredModel` also compares without it.
 */
export const ENDED_MODELS: Partial<Record<AIProviderType, readonly string[]>> = {
  OPENAI: [
    "gpt-3.5-turbo", "gpt-3.5-turbo-0125", "gpt-3.5-turbo-1106", "gpt-3.5-turbo-16k", "gpt-4", "gpt-4-0613",
    "gpt-4-0314", "gpt-4-32k", "gpt-4-0125-preview", "gpt-4-1106-preview", "gpt-4-turbo-preview", "gpt-4.1",
    "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4.5-preview", "chatgpt-4o-latest", "gpt-5", "gpt-5-mini", "gpt-5-nano",
    "gpt-5-pro", "gpt-5-chat-latest", "gpt-5-codex", "gpt-5.1", "gpt-5.1-chat-latest", "gpt-5.1-codex",
    "gpt-5.1-codex-max", "gpt-5.1-codex-mini", "gpt-5.2-chat-latest", "gpt-5.2-codex", "gpt-5.3-chat-latest",
    "gpt-5.3-codex", "gpt-5.4-nano", "o1-preview", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini",
  ],
  GOOGLE: [
    "gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro-preview",
    "gemini-3.1-flash-lite", "gemini-3.1-flash-lite-preview", "gemini-4-argon",
  ],
  MISTRAL: [
    "mistral-large-2411", "mistral-large-2512", "mistral-medium-2505", "mistral-medium-2508", "mistral-medium-3-5",
    "mistral-small-2409", "mistral-small-2506", "open-mistral-nemo", "open-mistral-nemo-2407", "codestral-2508",
    "codestral-latest", "devstral-2512", "devstral-latest", "devstral-medium-latest", "devstral-medium-2507",
    "devstral-small-2507", "devstral-small-latest", "magistral-medium-2509", "magistral-medium-latest",
    "magistral-small-2509", "magistral-small-latest", "ministral-3b-2410", "ministral-8b-2410", "pixtral-12b-2409",
    "pixtral-large-2411", "pixtral-large-latest",
  ],
  GROQ: [
    "qwen/qwen3-32b", "qwen/qwen3.6-27b", "qwen-qwq-32b", "meta-llama/llama-4-scout-17b-16e-instruct",
    "meta-llama/llama-4-maverick-17b-128e-instruct", "moonshotai/kimi-k2-instruct", "moonshotai/kimi-k2-instruct-0905",
    "gemma2-9b-it", "deepseek-r1-distill-llama-70b", "llama3-70b-8192", "llama3-8b-8192", "mistral-saba-24b",
    "groq/compound", "groq/compound-mini",
  ],
  KIMI: [
    "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6", "kimi-k2.5", "kimi-k2-0905-preview",
    "kimi-k2-0711-preview", "kimi-k2-turbo-preview", "kimi-k2-thinking", "kimi-k2-thinking-turbo", "kimi-latest",
    "kimi-thinking-preview",
  ],
  QWEN: [
    "qwen-max-latest", "qwen-plus-latest", "qwen-turbo-latest", "qwen-long-latest", "qwen-flash", "qwen3-max",
    "qwen3-coder-plus", "qwen3-coder-flash", "qwen3.5-plus", "qwen3.5-flash", "qwq-plus",
  ],
  CEREBRAS: [
    "zai-glm-4.7", "zai-glm-4.6", "gemma-4-31b", "llama3.1-8b", "llama-3.3-70b", "qwen-3-32b",
    "qwen-3-235b-a22b-instruct-2507",
  ],
};

/** The name without the date of its snapshot: `-20250929`, `-2024-08-06`, `-001`. */
const undated = (name: string): string => name.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|00\d)$/, "");

export function isRetiredModel(provider: string, model: string): boolean {
  const id = provider.toUpperCase();
  const name = model.trim().toLowerCase();
  return [RETIRED_MODELS, ENDED_MODELS].some((list) => {
    const names = Object.hasOwn(list, id) ? list[id as AIProviderType] : undefined;
    return names?.some((n) => n === name || n === undated(name)) ?? false;
  });
}

/**
 * Does this refusal say that the model itself is gone? A wrong address, a rule of the account or something the model
 * cannot do (tools) is another fault and must stay what it is.
 */
export const refusesTheModel = (status: number, body: string): boolean =>
  status === 410 || ((status === 404 || status === 400) && ((/model/i.test(body) && (
    /not[ _]?(?:exist|found|available)|no longer|decommission|deprecat|retired|invalid model|not a valid model|unknown model/i.test(body) ||
    (/model[^\n]{0,80}not supported/i.test(body) && !/tool|function/i.test(body)))) ||
    /no endpoints found for [^\s"]+(?:"|\s*$)/i.test(body)));
