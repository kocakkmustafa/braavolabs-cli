import { DIRECT_DEFAULT_MODEL } from "./direct";
import { t } from "./locale";

// Display only exact public identifiers known locally or supplied by the
// platform fixture. Never echo arbitrary strings from a run or infer a model.
// The names of the platform's price table, as on the desktop and the phone; ended ones stay readable, old runs carry them.
const known = new Set([
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-opus-4",
  "claude-sonnet-5-5",
  "claude-sonnet-5",
  "claude-sonnet-4",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
  "claude-opus",
  "claude-sonnet",
  "claude-haiku",
  "gpt-4o-mini",
  "gpt-4o",
  "gpt-4-turbo",
  "o1",
  "o1-mini",
  "gemini-1.5-pro",
  "gemini-1.5-flash",
  "gemini-pro",
  "gemini-flash",
  "mistral-large",
  "mistral-medium",
  "mistral-small",
  "llama-3.3-70b",
  "llama-3.1-70b",
  "llama-3.1-8b",
  "llama-3.2-3b",
  "mixtral-8x7b",
  "deepseek-chat",
  "deepseek-reasoner",
  "moonshot-v1",
  "qwen-max",
  "qwen-plus",
  "gpt-oss-120b",
  "glm-4.7-flash",
  "glm-4.5-flash",
  "glm-4.6v-flash",
  "glm-4.7",
  "glm-4.6",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-4o-mini-2024-07-18",
  "gemini-3.5-flash-lite",
  "gemini-helium",
  "gemini-4-neon",
  "mistral-large-4-0",
  "mistral-small-latest",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "openai/gpt-6-sol",
  "openai/gpt-6-luna",
  "anthropic/claude-sonnet-5.5",
  "google/gemini-3.5-flash-lite",
  "deepseek-flash",
  "deepseek-v4-pro",
  "kimi-k3.1-pro",
  "kimi-k3",
  "qwen4-max",
  "qwen3.8-max",
  "qwen3.8-flash",
  "llama-3.1-8b-instant",
  ...Object.values(DIRECT_DEFAULT_MODEL),
]);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function observationText(run: unknown, id: string): string {
  if (!record(run) || run.id !== id) return "";
  const data = run.costAttribution;
  if (!record(data) || data.version !== "run-cost-source.v1" || data.status !== "observed") return "";
  const rows = data.sources;
  if (!Array.isArray(rows) || !rows.length || rows.length > 16 || !rows.every(record)) return "";
  const unknown = t("unknown");
  // A member's own key is always paid by that member, and nothing else is: a half of the pair says nothing.
  const lines = rows.map(({ model, ...paid }) => {
    const { keySource, payer } = (paid.keySource === "member") === (paid.payer === "member") ? paid : { keySource: null, payer: null };
    return t("Model: {0} · Key source: {1} · Payer: {2}",
    typeof model === "string" && known.has(model) ? model : unknown,
    keySource === "byok-default" ? t("default BYOK") : keySource === "byok-fallback" ? t("fallback BYOK")
      : keySource === "member" ? t("Member's own key") : unknown,
    payer === "tenant" ? t("tenant") : payer === "member" ? t("Member") : unknown);
  });
  return ["", t("Recent observations only. Payment is unconfirmed."), ...lines].join("\n");
}
