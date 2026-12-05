/**
 * BRA-236 round 4: a small shell reader for the approval card. The card must never hide what RUNS, so a command is first split into
 * shell WORDS and OPERATORS on the RAW characters (no Unicode normalisation: a full-width quote is an ordinary letter to the shell),
 * and secret masking changes only the value part INSIDE one word. A mask can never spread over two words or over an operator, a word
 * with a substitution is never masked, and a command name never is. When the text does not parse cleanly nothing is masked at all.
 * Display only: this never changes what is executed.
 */

export interface Word { type: "word"; start: number; end: number; hasSubst: boolean; isCommandName: boolean }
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
    return { type: "word", start, end: Math.min(i, n), hasSubst: subst, isCommandName: false };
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
  const parsed: Parsed = { ok: true, toks };
  markCommandNames(src, simpleCommands(src, toks));
  return parsed;
}

// ── simple commands ───────────────────────────────────────────────────────────

const SEPARATORS = new Set([";", ";;", "&", "&&", "||", "|", "|&", "\n", "(", ")", "<(", ">("]);
const REDIRECTS = new Set(["<", ">", ">>", ">&", "<&", "&>", "&>>", "<<<"]);
const WRAPPERS = new Set(["env", "sudo", "doas", "time", "nice", "nohup", "command", "exec", "builtin"]);
const isAssignment = (raw: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw);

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

const baseOf = (raw: string): string => raw.replace(/^["']|["']$/g, "").toLowerCase().replace(/^.*\//, "");

const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);
/** Options of the wrappers that take a VALUE (`sudo -u root cmd`, `nice -n 5 cmd`): the value is not the command. */
const WRAPPER_VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U"]),
  doas: new Set(["-u", "-C"]),
  nice: new Set(["-n"]),
  env: new Set(["-u", "-C", "-S"]),
  time: new Set(["-f", "-o"]),
};
const NO_OPTIONS: ReadonlySet<string> = new Set();

/** The command name of each simple command (after shell keywords, assignments and wrappers such as `env`, `sudo`, `time`) is flagged: no rule masks it. */
function markCommandNames(src: string, cmds: Simple[]): void {
  for (const c of cmds) {
    const n = c.args.length;
    const raw = (i: number): string => src.slice(c.args[i].start, c.args[i].end);
    let k = 0;
    while (k < n && KEYWORDS.has(raw(k))) { c.args[k].isCommandName = true; k++; }
    while (k < n && isAssignment(raw(k))) k++;
    for (let guard = 0; k < n && guard < 5; guard++) {
      c.args[k].isCommandName = true;
      const base = baseOf(raw(k));
      if (!WRAPPERS.has(base)) break;
      k++;
      const takesValue = WRAPPER_VALUE_OPTIONS[base] ?? NO_OPTIONS;
      while (k < n) {
        const r = raw(k);
        if (r.startsWith("-")) k += takesValue.has(r) ? 2 : 1;
        else if (isAssignment(r)) k++;
        else break;
      }
    }
  }
}

/** Index and base name of the real command of a simple command (its first flagged word that is not a wrapper). */
export function commandOf(src: string, c: Simple): { index: number; name: string } {
  let idx = -1;
  for (let k = 0; k < c.args.length; k++) if (c.args[k].isCommandName) idx = k;
  return idx < 0 ? { index: -1, name: "" } : { index: idx, name: baseOf(src.slice(c.args[idx].start, c.args[idx].end)) };
}

// ── masking inside one word ───────────────────────────────────────────────────

export const MASK = "«redacted»";
export type Edit = [number, number, string];

const norm = (s: string): string => s.normalize("NFKC").toLowerCase();
/** Key words are matched on a normalised copy of an already delimited word; quotes and operators are never matched on it. */
const KEYISH = /(?:key|token|secret|passw(?:or)?d|pass|pwd|credential|auth(?!or(?!iz))|cookie)/;
/** A key that names a PROGRAM to run (`GIT_ASKPASS`, `credential.helper`, `KEY_HOOK`): its value is code, never a secret: shown, never masked (round 5, A1 d). */
const EXEC_KEY = /(?:askpass|helper|command|cmd|exec|editor|pager|hook|process|program|script|shell)/;
const keyish = (name: string): boolean => { const n = norm(name); return KEYISH.test(n) && !EXEC_KEY.test(n); };

/**
 * Round 5, A1: a value is masked ONLY when it is certainly harmless to hide: one plain word (once its quotes are taken off) of
 * `A-Z a-z 0-9 _ . + / = : @ % ~ -`, that does not start with `-` (an option) and is not a path (`/`, `./`, `../`, `~`). Anything else is shown as it is:
 * showing a secret is better than hiding what runs.
 */
const PLAIN_VALUE = /^[A-Za-z0-9_.+/=:@%~-]+$/;
export function maskable(text: string): boolean {
  const bare = text.replace(/["']/g, "");
  return PLAIN_VALUE.test(bare) && !bare.startsWith("-") && !/^(?:\/|\.\/|\.\.\/|~)/.test(bare);
}

/**
 * Round 5, A2: programs that run their arguments as CODE (a shell, a remote shell, a container exec, `xargs`, `watch`, `awk`, `sed` ...). One list.
 * `find` (-exec), `git` (-c) and the interpreters (-c / -e) are caught by the flag test below, not by name.
 */
export const CODE_COMMANDS: ReadonlySet<string> = new Set(["eval", "sh", "bash", "zsh", "dash", "ksh", "fish", "su", "ssh", "xargs", "watch", "docker", "podman", "kubectl", "nsenter", "chroot", "awk", "sed"]);
const CODE_FLAGS: ReadonlySet<string> = new Set(["-c", "-e", "-lc", "-ic", "-ec", "-xc", "-cl", "--command", "--exec", "-exec", "-execdir", "-ok", "-okdir"]);
/** Does this simple command hand code to something? Then none of its words is masked. */
export function carriesCode(src: string, c: Simple): boolean {
  if (CODE_COMMANDS.has(commandOf(src, c).name)) return true;
  if (commandOf(src, c).name !== "sshpass" && c.args.some(w => CODE_COMMANDS.has(baseOf(src.slice(w.start, w.end))))) return true; // `timeout 10 ssh host ...`: a wrapper we do not know hides the program
  return c.args.some(w => {
    const raw = src.slice(w.start, w.end).replace(/^["']|["']$/g, "");
    return CODE_FLAGS.has(raw) || raw.startsWith("--command=") || raw.startsWith("--exec=");
  });
}
const PLAIN_NAME = /^[^\s"'$`\\]+$/;
const FLAG_NEXT = /^--?(?:(?:client|oauth|bearer|bot|app|admin|root|db|user|private|session|refresh|id)-)?(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key|access-?token|auth)$/;
const SCHEMES = new Set(["basic", "bearer", "token", "digest", "negotiate", "apikey"]);
const PASSWORD_TOOLS = /^(?:mysql\w{0,10}|mariadb|sshpass|redis-cli|mongosh?|7za?|unrar|rar)$/;
const SEPARATE_P_TOOLS = /^(?:mysql\w{0,10}|mariadb|sshpass|redis-cli|mongosh?)$/;
const HTTP_TOOLS = /^(?:curl|wget|http|https|xh)$/;
const SHAPES = /(?:[rsp]k_(?:live|test)_[A-Za-z0-9]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;
const USERINFO = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)([^\s/@"'$`;&|<>()]+)@/gi;

/** The mask edits for secrets: every edit lies inside ONE word that has no substitution and is not a command name. */
export function secretEdits(src: string, cmds: Simple[]): Edit[] {
  const out: Edit[] = [];
  let edits: Edit[] = [];
  const text = (w: Word): string => src.slice(w.start, w.end);
  const maskWhole = (w: Word | undefined): void => { if (w && !w.hasSubst && !w.isCommandName) edits.push([w.start, w.end, MASK]); };
  const maskFrom = (w: Word, offset: number): void => { if (w.start + offset < w.end) edits.push([w.start + offset, w.end, MASK]); };
  for (const c of cmds) {
    edits = [];
    const a = c.args;
    const { index: ci, name } = commandOf(src, c);
    const passTool = PASSWORD_TOOLS.test(name) || (name === "docker" && ci >= 0 && ci + 1 < a.length && text(a[ci + 1]) === "login");
    for (let k = 0; k < a.length; k++) {
      const w = a[k];
      if (w.isCommandName || w.hasSubst) continue;
      const raw = text(w);
      const eq = raw.indexOf("=");
      if (eq > 0 && PLAIN_NAME.test(raw.slice(0, eq)) && keyish(raw.slice(0, eq))) { // NAME=value, --token=value
        if (eq + 1 < raw.length) maskFrom(w, eq + 1); else maskWhole(a[k + 1]);
      } else if (raw.startsWith("=") && k > 0 && !text(a[k - 1]).includes("=") && PLAIN_NAME.test(text(a[k - 1])) && keyish(text(a[k - 1]))) { // NAME = value
        if (raw.length > 1) maskFrom(w, 1); else maskWhole(a[k + 1]);
      }
      const header = /^(["']?)([A-Za-z0-9_-]{1,40}):[ \t]*/.exec(raw); // Cookie: x, 'Authorization: Bearer x', Cookie:x
      if (header && keyish(header[2])) {
        let valueStart = w.start + header[0].length;
        const valueEnd = header[1] && raw.length > header[0].length && raw.endsWith(header[1]) ? w.end - 1 : w.end;
        const scheme = /^([A-Za-z]+)[ \t]+/.exec(src.slice(valueStart, valueEnd)); // `Bearer x`: the scheme stays visible, the credential is the one plain word after it
        if (scheme && SCHEMES.has(norm(scheme[1]))) valueStart += scheme[0].length;
        if (valueStart < valueEnd) {
          const value = src.slice(valueStart, valueEnd);
          if (maskable(value)) edits.push([valueStart, valueEnd, MASK]);
          else for (const m of value.matchAll(/([A-Za-z0-9_.-]+)=([A-Za-z0-9_.+/=:@%~-]+)/g)) edits.push([valueStart + (m.index ?? 0) + m[1].length + 1, valueStart + (m.index ?? 0) + m[0].length, MASK]); // Cookie: a=1; b=2
        }
        else { const next = a[k + 1]; if (next && SCHEMES.has(norm(text(next)))) maskWhole(a[k + 2]); else maskWhole(next); }
      }
      if (FLAG_NEXT.test(norm(raw))) maskWhole(a[k + 1]); // --token VALUE: the ONE word after it
      if (passTool) {
        if (raw === "-p" && SEPARATE_P_TOOLS.test(name)) maskWhole(a[k + 1]);
        else if (/^-p[^-]/.test(raw)) maskFrom(w, 2);
        if (name === "redis-cli" && raw === "-a") maskWhole(a[k + 1]);
      }
      if (name === "docker" && raw === "-p" && passTool) maskWhole(a[k + 1]);
      if (HTTP_TOOLS.test(name)) {
        if (raw === "-u" || raw === "--user" || raw === "-b" || raw === "--cookie" || raw === "--load-cookies") maskWhole(a[k + 1]);
        else if (/^-u./.test(raw) && raw.includes(":")) maskFrom(w, 2);
        else if (raw.startsWith("--user=")) maskFrom(w, 7);
      }
      if (raw === "set" && k + 2 < a.length && !a[k + 1].hasSubst && keyish(text(a[k + 1]))) maskWhole(a[k + 2]); // npm config set _authToken X
      for (const m of raw.matchAll(/[?&]([A-Za-z0-9_.-]{1,40})=([^&#"'\s$`\\;]+)/g)) { // an address query: ?token=VALUE&x=1 (round 5, A6): only the value is masked
        if (keyish(m[1])) edits.push([w.start + (m.index ?? 0) + 1 + m[1].length + 1, w.start + (m.index ?? 0) + m[0].length, MASK]);
      }
      for (const m of raw.matchAll(USERINFO)) edits.push([w.start + (m.index ?? 0) + m[1].length, w.start + (m.index ?? 0) + m[1].length + m[2].length, MASK]);
      for (const m of raw.matchAll(SHAPES)) edits.push([w.start + (m.index ?? 0), w.start + (m.index ?? 0) + m[0].length, MASK]);
    }
    if (!carriesCode(src, c)) for (const e of edits) if (maskable(src.slice(e[0], e[1]))) out.push(e);
  }
  return out;
}

/** Overlapping edits become one (the first one's text); the result is applied on the original, left to right. */
export function mergeEdits(edits: Edit[]): Edit[] {
  const sorted = [...edits].sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  const out: Edit[] = [];
  for (const e of sorted) {
    const last = out[out.length - 1];
    if (last && e[0] < last[1]) last[1] = Math.max(last[1], e[1]);
    else out.push([e[0], e[1], e[2]]);
  }
  return out;
}

export function applyEdits(src: string, edits: Edit[]): string {
  let out = "", at = 0;
  for (const e of mergeEdits(edits)) { out += src.slice(at, e[0]) + e[2]; at = e[1]; }
  return out + src.slice(at);
}
