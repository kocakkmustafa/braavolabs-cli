import { DIRECT_DEFAULT_MODEL } from "./direct";
import { t } from "./locale";

// Display only exact public identifiers known locally or supplied by the
// platform fixture. Never echo arbitrary strings from a run or infer a model.
// Names that were a default before stay readable: old runs carry them.
const known = new Set([
  "deepseek-chat", "deepseek-flash", "gpt-4o-mini", "llama-3.1-8b-instant",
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
