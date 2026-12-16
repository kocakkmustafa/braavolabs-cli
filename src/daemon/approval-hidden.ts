import { t } from "../forge/locale";
import { SECRET_PATTERNS, stripZeroWidth } from "../forge/relay-protocol";
import { renderApprovalSummary } from "./approval-summary";
import type { ApprovalInfo } from "./workers";

/**
 * BRA-339: "hidden" for a request that is about to be shown on the phone. One pure rule, computed from the RAW request (never from the
 * text the phone ends up with): a request is hidden when (a) the bridge filter (`redact`, relay-protocol.ts) would change the text,
 * (b) the relay server's filter (mirrored below) would match it, (c) the text is cut to a limit (the 600-character request line, the
 * 4000-character line, the 300-character title and 500-character path clips upstream). `n` is the number of characters hidden
 * (null = could not be counted). Anything that throws counts as hidden: the safe side is "approve on the computer".
 */
export const WHAT_LIMIT = 600;
export const LINE_LIMIT = 4000;
/** Room kept at the end of a phone line for the marker, so a cut can never remove it (the longest marker is 80 characters). */
export const MARKER_RESERVE = 80;
const BODY_LIMIT = LINE_LIMIT - MARKER_RESERVE - 1;
/** Upstream clips (acp.ts `clip(title, 300)`, `clip(path, 500)`): a text that long may have been cut before it reached us. */
const TITLE_CLIP = 300;
const PATH_CLIP = 500;

/**
 * The relay server's own redaction patterns, MIRRORED by hand from platform/packages/api/src/modules/relay/protocol.ts:60-62
 * (origin/main, 2026-12-06). When the server's list changes this one has to be updated; `relay-approval-hidden.test.ts` pins it.
 * Today the bridge's own rule is a superset of these (see the test), so the mirror adds nothing yet: it is a guard.
 */
export const SERVER_REDACT_MIRROR: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(?<![A-Za-z0-9._-])[A-Za-z0-9._-]{32,}(?![A-Za-z0-9._-])/g,
];

export interface Hidden { hidden: boolean; n: number | null }
const SAFE: Hidden = { hidden: true, n: null };

/** `cut` = characters already cut off before this text was built; `upstreamCut` = a clip upstream may have cut more (count unknown). */
export function hiddenOfText(text: string, cut = 0, upstreamCut = false, server: readonly RegExp[] = SERVER_REDACT_MIRROR, rawInvisible = 0): Hidden {
  try {
    // BRA-350: the bridge removes invisible characters before it filters. What the user would see is not what was asked, so any
    // removal counts as hidden (strictest side), and the text is counted the way the bridge sees it.
    const stripped = stripZeroWidth(text);
    // U+2068/U+2069 are not counted HERE: the Arabic locale wraps every argument in them (src/forge/locale.ts). Those that come from
    // the request itself are counted by `rawInvisible` (see `invisibleCount`), which looks at the raw request text before any wrapping.
    const invisible = text.replace(/[⁨⁩]/g, "").length - stripped.length;
    text = stripped;
    let client = invisible + rawInvisible;
    let filtered = text;
    for (const p of SECRET_PATTERNS) filtered = filtered.replace(p, m => { client += m.length; return "«redacted»"; });
    let serverN = 0;
    for (const p of server) text.replace(p, m => { serverN += m.length; return m; });
    const over = Math.max(0, text.length - BODY_LIMIT);
    const cutTotal = cut + over;
    if (!client && !serverN && !cutTotal && !upstreamCut) return { hidden: false, n: 0 };
    if (upstreamCut) return SAFE; // a clip upstream cut an unknown number of characters
    return { hidden: true, n: (client || serverN) + cutTotal };
  } catch { return SAFE; }
}

/** BRA-350: how many invisible characters (every Default_Ignorable one, U+2068/2069 included) the raw request texts hold. */
export function invisibleCount(...raw: string[]): number {
  let n = 0;
  for (const s of raw) n += s.length - stripZeroWidth(s).length;
  return n;
}

/** BRA-350: the hidden verdict of a line sent after a decision ("Approved (..): <title>"); the title is the raw request title. */
export function hiddenOfTitleLine(line: string, title: string): Hidden {
  try { return hiddenOfText(line, 0, title.length >= TITLE_CLIP, SERVER_REDACT_MIRROR, invisibleCount(title)); } catch { return SAFE; }
}

/** What `approval-ref` is: `ap_` + the first 8 characters of the id (see relay-approval.ts). */
export function approvalRef(id: string): string { return id.slice(0, 11); }

// BRA-337: the bridge's length rules miss short explicit credentials. Detect
// field names, not values. Never rewrite a command and offer the result for
// approval. Normalisation is for this phone-only decision, never for display.
export function privateApprovalText(text: string): boolean {
  // The local summary renders control and formatting characters as visible
  // Unicode escapes. Check that representation as well as raw titles.
  const decoded = text.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  const clean = stripZeroWidth(decoded).replace(/['"\\]/g, "");
  return /(?:token|secret|pass(?:word|wd|phrase)?|pwd|(?:api|access|private)key|(?:\b|_)key|auth(?:orization)?|cookie|session[-_]?id|bearer)\s*[:=]/i.test(clean)
    || /--?[\w-]{0,64}(?:token|secret|pass(?:word|wd|phrase)?|pwd|key|auth(?:orization)?|cookie|session[-_]?id|bearer)(?=\s|$)/i.test(clean)
    || /\bBearer\s+\S/i.test(clean)
    || /(?:^|\s)(?:-u|--(?:proxy-)?user[=\s])\s*[^\s:]*:\S/i.test(clean);
}

export interface PhoneText {
  private?: true;
  /** The "title · paths" part after the 600-character cut, the characters that cut removed, and whether an upstream clip may have cut more. */
  what: string; cut: number; upstreamCut: boolean;
  /** BRA-350: invisible characters in the raw request text (title, paths, agent name, report), counted before the locale adds anything. */
  invisible: number;
  /** The two lines the phone could be shown, before any marker: the "approve on your computer" audit line and the request card text. */
  audit: string; dialog: string;
}

/** Builds the phone texts of a request from the raw request. May throw on an unreadable request (callers treat that as hidden). */
export function phoneText(info: ApprovalInfo): PhoneText {
  const full = `${info.title}${info.paths.length ? ` · ${info.paths.join(", ")}` : ""}`;
  const what = full.slice(0, WHAT_LIMIT);
  const upstreamCut = info.title.length >= TITLE_CLIP || info.paths.some(p => p.length >= PATH_CLIP);
  // BRA-236: the agent's own report of the change and the tests, one short line; none → the old text exactly.
  let extra = "";
  try { if (info.summary) extra = ` ${renderApprovalSummary(info.summary)}`; } catch { extra = ""; }
  // Check before phone clipping too: a summary can retain the value but
  // shorten away the option name. Never put raw request fields in the notice.
  const agent = String(info.agentName), tool = String(info.tool);
  const summary = info.summary;
  if ([full, agent, tool, extra,
    summary?.request?.kind === "command" ? summary.request.command : "",
    summary?.test?.state === "ran" ? summary.test.run.command ?? "" : "",
  ].some(privateApprovalText)) {
    return {
      private: true, what: "", cut: 0, upstreamCut: false, invisible: 0, dialog: "",
      audit: t("Approve on your computer: the request could not be shown") + " (" + approvalRef(info.id) + ")",
    };
  }
  const minutes = Math.max(1, Math.round(info.timeoutMs / 60_000));
  return {
    what, cut: full.length - what.length, upstreamCut,
    invisible: invisibleCount(full, agent, extra),
    audit: t("Approve on your computer: {0} ({1}). Run: braavo company approve {2}", what, tool, approvalRef(info.id)) + extra,
    dialog: t("{0} asks to use {1}: {2}. It is rejected automatically in {3} min.", agent, tool, what, minutes) + extra,
  };
}

/** The request's hidden verdict (card text form), from the raw request. Throws never: an unreadable request is hidden. */
export function hiddenOf(info: ApprovalInfo, server: readonly RegExp[] = SERVER_REDACT_MIRROR): Hidden {
  try { const p = phoneText(info); return p.private ? SAFE : hiddenOfText(p.dialog, p.cut, p.upstreamCut, server, p.invisible); } catch { return SAFE; }
}

/** The line the phone reads at the end of a hidden request. No number when it could not be counted. */
export function markerText(n: number | null): string {
  return n === null ? t("[characters hidden; see it on your computer]") : t("[{0} characters hidden; see it on your computer]", n);
}

/** Appends the marker AFTER any cut: the body is kept to a length that always leaves room for it. A request that is not hidden is returned as it is. */
export function withMarker(line: string, h: Hidden): string {
  return h.hidden ? `${line.slice(0, BODY_LIMIT)} ${markerText(h.n)}` : line;
}
