import { t } from "./locale";
import { redact, stripZeroWidth } from "./relay-redaction";

export type Risk = "destructive" | "secret" | "unknown";
const limit = 65536;

/** Advisory indicators on the pending action itself. No shell expansion,
 * execution, logging, "safe" verdict, or reuse as an authorization decision. */
export function commandRisk(input: unknown): Risk[] {
  let raw: string;
  if (typeof input === "string") raw = input;
  else if (Array.isArray(input) && input.length && input.length <= 1024) {
    let length = 0;
    for (const arg of input) {
      if (typeof arg !== "string" || (length += arg.length + 1) > limit) return ["unknown"];
    }
    raw = input.join(" ");
  } else return ["unknown"];
  if (raw.length > limit || !raw.trim()) return ["unknown"];

  const unquoted = stripZeroWidth(raw).toLowerCase().replace(/['"]/g, "");
  // Backslashes may be shell escapes or path separators.
  const text = unquoted.includes("\\")
    ? unquoted.replaceAll("\\", "") + "\n" + unquoted.replaceAll("\\", "/")
    : unquoted;
  const risks: Risk[] = [];
  if (
    /\b(?:rm|rmdir|unlink|shred|truncate|remove-item|erase|del|mkfs|wipefs|diskpart)\b|\bfind\b[^;&|\n]{0,512}-delete\b/.test(
      text,
    ) ||
    /\bgit\b[^;&|\n]{0,512}\b(?:reset\s+--hard|clean\b|push\b[^;&|\n]{0,100}(?:--force|-f\b))/.test(text) ||
    /\b(?:drop\s+(?:table|database|schema)|delete\s+from|dd\s+[^;\n]{0,200}of=)|(^|[^>])>(?![>&])/.test(text)
  )
    risks.push("destructive");

  if (
    redact(raw) !== raw ||
    /(?:^|[^a-z0-9])(?:token|password|passwd|authorization|bearer|secret|api[-_]?key|private[-_]?key|credentials?|printenv|env)(?![a-z0-9])/.test(
      text,
    ) ||
    /(?:\.env\b|\.ssh[/]|\.aws[/]|\.npmrc\b|\.netrc\b|\.docker\/config|id_(?:rsa|ed25519)|sk-[\w-]{8}|:\/\/[^\s/]{1,256}@|\b(?:curl|wget)\b[^;\n]{0,160}\s(?:-u|--user)\b)/.test(
      text,
    )
  )
    risks.push("secret");
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(raw) || /\$\(|`|\beval\b/.test(text))
    risks.push("unknown");
  return risks;
}

export function riskCard(ref: string, detail: unknown) {
  const id = typeof ref === "string" && /^ap_[0-9a-f-]{1,80}$/.test(ref) ? ref : undefined;
  const pending = detail as { id?: unknown; command?: unknown } | null;
  const risks: Risk[] = id && pending?.id === id ? commandRisk(pending.command) : ["unknown"];
  return { id, risks, reviewOnly: true };
}

export function riskLabels(risks: Risk[]): string {
  const labels = {
    destructive: t("Potentially destructive"),
    secret: t("Possible secret exposure"),
    unknown: t("Risk unknown"),
  };
  return risks.length ? risks.map((r) => labels[r]).join(" · ") : t("No known indicators. Review required.");
}
