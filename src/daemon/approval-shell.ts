/**
 * BRA-236: a small shell reader. It splits a command into shell WORDS and OPERATORS on the RAW characters (no Unicode normalisation:
 * a full-width quote is an ordinary letter to the shell) and groups the words into simple commands. The approval card uses it only to
 * decide whether ONE test runner command is all there is on the line. Round 9: nothing here (or on the card) masks or hides any part of a command.
 */

export interface Word { type: "word"; start: number; end: number; hasSubst: boolean }
export interface Op { type: "op"; start: number; end: number; text: string }
export interface Comment { type: "comment"; start: number; end: number }
export type Tok = Word | Op | Comment;
export interface Parsed { ok: boolean; toks: Tok[] }

/** Longest first. `<<` / `<<-` (here-documents carry a free-text body) are not understood: the command is then "unparsed". */
const OPS = ["<<<", "<<-", "<<", "&>>", "&>", ">>", ">&", "<&", "&&", "||", "|&", "<(", ">(", ";;", ";", "&", "|", "(", ")", "<", ">", "\n"];
const MAX_DEPTH = 100;
class Unparsed extends Error {}

export function parseShell(src: string): Parsed {
  try { return scan(src); } catch { return { ok: false, toks: [] }; }
}

function scan(src: string): Parsed {
  const n = src.length;
  const toks: Tok[] = [];
  let i = 0;
  let subst = false;
  const fail = (): never => { throw new Unparsed(); };
  const skipSingle = (at: number): number => { const j = src.indexOf("'", at + 1); return j < 0 ? fail() : j + 1; };
  const skipAnsi = (at: number): number => { // `at` is the quote after `$`: backslash escapes work inside
    for (let j = at + 1; j < n; j++) { if (src[j] === "\\") j++; else if (src[j] === "'") return j + 1; }
    return fail();
  };
  const skipBacktick = (at: number): number => {
    for (let j = at + 1; j < n; j++) { if (src[j] === "\\") j++; else if (src[j] === "`") return j + 1; }
    return fail();
  };
  const skipDouble = (at: number, depth: number): number => {
    for (let j = at + 1; j < n;) {
      const c = src[j];
      if (c === "\\") j += 2;
      else if (c === "\"") return j + 1;
      else if (c === "$" && src[j + 1] === "(") { subst = true; j = skipGroup(j + 1, "(", ")", depth + 1); }
      else if (c === "$" && src[j + 1] === "{") { subst = true; j = skipGroup(j + 1, "{", "}", depth + 1); }
      else if (c === "`") { subst = true; j = skipBacktick(j); }
      else j++;
    }
    return fail();
  };
  const skipGroup = (at: number, open: string, close: string, depth: number): number => {
    if (depth > MAX_DEPTH) fail();
    let level = 0;
    for (let j = at; j < n;) {
      const c = src[j];
      if (c === "\\") j += 2;
      else if (c === "'") j = skipSingle(j);
      else if (c === "\"") j = skipDouble(j, depth);
      else if (c === "`") j = skipBacktick(j);
      else if (c === "$" && src[j + 1] === "'") j = skipAnsi(j + 1);
      else if (c === open) { level++; j++; }
      else if (c === close) { level--; j++; if (level === 0) return j; }
      else j++;
    }
    return fail();
  };
  const scanWord = (): Word => {
    const start = i;
    subst = false;
    while (i < n) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\n" || ";&|()<>".includes(c)) break;
      if (c === "\\") { if (i + 1 >= n) fail(); i += 2; }
      else if (c === "'") i = skipSingle(i);
      else if (c === "\"") i = skipDouble(i, 0);
      else if (c === "`") { subst = true; i = skipBacktick(i); }
      else if (c === "$" && src[i + 1] === "'") i = skipAnsi(i + 1);
      else if (c === "$" && src[i + 1] === "(") { subst = true; i = skipGroup(i + 1, "(", ")", 0); }
      else if (c === "$" && src[i + 1] === "{") { subst = true; i = skipGroup(i + 1, "{", "}", 0); }
      else i++;
    }
    return { type: "word", start, end: Math.min(i, n), hasSubst: subst };
  };
  while (i < n) {
    const c = src[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "#") { const e = src.indexOf("\n", i); const end = e < 0 ? n : e; toks.push({ type: "comment", start: i, end }); i = end; continue; }
    const op = OPS.find(o => src.startsWith(o, i));
    if (op) {
      if (op === "<<" || op === "<<-") fail();
      toks.push({ type: "op", start: i, end: i + op.length, text: op });
      i += op.length;
      continue;
    }
    toks.push(scanWord());
  }
  return { ok: true, toks };
}

// ── simple commands ───────────────────────────────────────────────────────────

const SEPARATORS = new Set([";", ";;", "&", "&&", "||", "|", "|&", "\n", "(", ")", "<(", ">("]);
const REDIRECTS = new Set(["<", ">", ">>", ">&", "<&", "&>", "&>>", "<<<"]);

export interface Redirect { op: Op; fd?: Word; target?: Word }
export interface Simple { args: Word[]; redirects: Redirect[] }

/** The simple commands of a parse: the words that are arguments (redirect targets and `2` of `2>&1` are kept apart) and the redirects. */
export function simpleCommands(src: string, toks: Tok[]): Simple[] {
  const out: Simple[] = [];
  let cur: Simple = { args: [], redirects: [] };
  const flush = (): void => { if (cur.args.length || cur.redirects.length) out.push(cur); cur = { args: [], redirects: [] }; };
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.type === "comment") continue;
    if (t.type === "op") {
      if (SEPARATORS.has(t.text)) { flush(); continue; }
      if (REDIRECTS.has(t.text)) {
        const prev = cur.args[cur.args.length - 1];
        const fd = prev && prev.end === t.start && /^\d+$/.test(src.slice(prev.start, prev.end)) ? cur.args.pop() : undefined;
        const next = toks[k + 1];
        const target = next && next.type === "word" ? next : undefined;
        if (target) k++;
        cur.redirects.push({ op: t, ...(fd ? { fd } : {}), ...(target ? { target } : {}) });
      }
      continue;
    }
    cur.args.push(t);
  }
  flush();
  return out;
}
