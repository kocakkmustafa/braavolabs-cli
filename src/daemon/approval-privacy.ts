// BRA-337: the bridge's length rules miss short explicit credentials. Detect
// field names, not values. Never rewrite a command and offer the result for
// approval. Normalisation is for this phone-only decision, never for display.
export function privateApprovalText(text: string): boolean {
  // The local summary renders control and formatting characters as visible
  // Unicode escapes. Check that representation as well as raw titles.
  const decoded = text.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const clean = decoded.replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/['"\\]/g, "");
  return /(?:token|secret|pass(?:word|wd|phrase)?|pwd|(?:api|access|private)key|(?:\b|_)key|auth(?:orization)?|cookie|session[-_]?id|bearer)\s*[:=]/i.test(clean)
    || /--?[\w-]{0,64}(?:token|secret|pass(?:word|wd|phrase)?|pwd|key|auth(?:orization)?|cookie|session[-_]?id|bearer)(?=\s|$)/i.test(clean)
    || /\/\/[^\s/:?#@]*:[^\s/?#@]+@/.test(clean)
    || /\bBearer\s+\S/i.test(clean)
    || /(?:^|\s)(?:-u|--(?:proxy-)?user[=\s])\s*[^\s:]*:\S/i.test(clean);
}
