// ─── Redaction ──────────────────────────────────────────────────────────
// Defense-in-depth BACKSTOP, NOT the primary guarantee. The primary
// guarantee is upstream discipline: `output` is bounded (MAX_OUTPUT_B64_LEN)
// and everything else here is already a short human summary, not a raw
// secret dump — this contract should never be HANDED a secret in the first
// place. `redact()` below is the last line of defense for the cases that
// discipline misses. Three simple, cheap patterns:
//   - `sk-...` style provider API key prefixes
//   - `Bearer <opaque>` authorization-header-shaped tokens
//   - long (>=32 char) opaque runs — alnum/[-_.] (JWT/hex-secret shaped) OR
//     standard base64 alphabet (+, /, = — the char class deliberately
//     INCLUDES +/=/ so a standard-base64-encoded secret does not split into
//     sub-32-char alnum runs at each `+`/`/` and pass through unredacted;
//     base64url's `-`/`_` are covered too) — same fix the Desktop mirror
//     carries (adversarial review P2-1).
// This will over-redact some legitimate long identifiers (hashes, commit
// SHAs) — an acceptable false-positive rate for a mirrored, human-readable
// audit/approval feed where under-redaction is the far worse failure mode.
//
// KNOWN, ACCEPTED GAPS (this is a backstop, not a guarantee — do not try to
// "fix" these here, tighten the upstream discipline instead):
//   - a secret SHORTER than 32 chars is not caught by this pattern
//   - the event API cannot join fragments across emitOutput() calls.
//     spawn --bridge screens unfinished runs per pipe before this layer.
//     Different streams and secrets outside these patterns remain gaps.
export const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(?<![A-Za-z0-9+/=._-])[A-Za-z0-9+/=._-]{32,}(?![A-Za-z0-9+/=._-])/g,
];

/**
 * BRA-350: invisible characters (the Unicode class Default_Ignorable_Code_Point: zero-width and joiner characters, soft hyphen,
 * bidi marks and overrides, invisible operators, variation selectors, tag characters, byte order mark and the like) are removed
 * before the patterns run: they split a long opaque run into short pieces that no pattern matches, while the text looks the same.
 */
export const ZERO_WIDTH = /\p{Default_Ignorable_Code_Point}/gu;
export function stripZeroWidth(text: string): string {
  return text.replace(ZERO_WIDTH, "");
}

export function redact(text: string): string {
  // BRA-350: the patterns run on the text without invisible characters. When nothing matches, the original is returned as it was
  // (the Arabic locale wraps its arguments in U+2068/U+2069 on purpose); when something matches, the redacted clean text is returned.
  const clean = stripZeroWidth(text);
  let out = clean;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "«redacted»");
  }
  return out === clean ? text : out;
}
