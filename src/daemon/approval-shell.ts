/**
 * BRA-236 round 4: a small shell reader for the approval card. The card must never hide what RUNS, so a command is first split into
 * shell WORDS and OPERATORS on the RAW characters (no Unicode normalisation: a full-width quote is an ordinary letter to the shell),
 * and secret masking (round 6: two exact forms only) changes only the value part INSIDE one word. A mask can never spread over two words or over an operator, a word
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

/** The program name a word spells to the shell: quotes and escapes ANYWHERE in the word are taken off (`m'ake'`, `b\ash`, `$'sh'`), then the path prefix. */
const baseOf = (raw: string): string => raw.replace(/\\(.)/gs, "$1").replace(/\$(?=['"])/g, "").replace(/["']/g, "").toLowerCase().replace(/^.*\//, "");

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

// ── masking inside one word (BRA-236 round 6) ─────────────────────────────────
// Exactly TWO forms are ever masked: a word that is ALL of `NAME=VALUE` (S1) or `--long-flag=VALUE` (S2), and the value of a secret query
// parameter inside a word that is a whole http(s) address (A4). The next word is NEVER a value. Everything else is shown as written:
// a secret in the open is better than code that is hidden.

export const MASK = "«redacted»";
export type Edit = [number, number, string];

/** Parts (split at `_` and `-`) that make a name a secret's name: ONE PART must be one of them (`KEYBOARD`, `TOKENIZE`, `NOTTOKEN` are not). */
export const SECRET_NAME_PARTS: ReadonlySet<string> = new Set(["token", "secret", "password", "passwd", "pwd", "apikey", "key", "auth", "credential", "bearer", "cookie", "session", "passphrase", "pass", "sshpass"]);
/** A part that makes a name NEVER masked (S1 and S2): the value is a program, a place or a target, not a secret. */
export const EXCLUDED_NAME_PARTS: ReadonlySet<string> = new Set(["program", "provider", "process", "script", "plugin", "command", "cmd", "helper", "askpass", "exec", "hook", "path", "file", "dir", "url", "uri", "host", "endpoint", "editor", "pager", "sock", "socket", "enable", "enabled", "extension", "extensions", "loader", "bin", "binary", "eval", "sh", "gen"]);
const secretName = (name: string): boolean => {
  const parts = name.toLowerCase().split(/[_-]+/).filter(Boolean);
  return parts.some(x => SECRET_NAME_PARTS.has(x)) && !parts.some(x => EXCLUDED_NAME_PARTS.has(x));
};
/** A value that is certainly harmless to hide: plain characters only (no `%`), not an option, not a path. */
const VALUE_CHARS = /^[A-Za-z0-9_.+/=:@~-]+$/;
export function maskableValue(v: string): boolean {
  return v !== "" && VALUE_CHARS.test(v) && !v.startsWith("-") && !/^(?:\/|\.\/|\.\.\/|~)/.test(v);
}

/** Programs that run their arguments (or a script) as CODE. By NAME: any word of a simple command (quotes, escapes and path prefix taken off; a trailing version dropped: `perl5.36`, `python3.12`) that is listed switches masking off for that command. */
export const CODE_PROGRAMS: ReadonlySet<string> = new Set(["eval", "env", "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "su", "ssh", "sshpass", "xargs", "watch", "parallel", "docker", "podman", "kubectl", "nsenter", "chroot", "find", "git", "make", "gmake", "awk", "gawk", "sed", "node", "nodejs", "deno", "bun", "perl", "ruby", "php", "lua", "pypy", "python", "Rscript", "osascript", "pwsh", "powershell", "tclsh", "expect"].map(s => s.toLowerCase()));
const codeProgram = (base: string): boolean => CODE_PROGRAMS.has(base) || CODE_PROGRAMS.has(base.replace(/[0-9.]+$/, ""));
export function carriesCode(src: string, c: Simple): boolean {
  return c.args.some(w => codeProgram(baseOf(src.slice(w.start, w.end))));
}

/** S1 applies only when the shell that RUNS the command is a sh-family shell. The daemon's `$SHELL` is a GUESS (the agent may run the command with another shell); csh/tcsh/fish, an unknown or an unset shell: never. */
export function shellMasksAssignments(shell: string | undefined = process.env.SHELL): boolean {
  return !!shell && /^(?:sh|bash|zsh|dash|ksh)$/.test(shell.replace(/^.*\//, ""));
}

/** Round 8, D1: `--flag=DEĞER` is masked ONLY after one of these programs (exact bare name, first word after the leading assignments). Any other program: shown as written. */
export const S2_PROGRAMS: ReadonlySet<string> = new Set(["curl", "wget", "http", "https", "gh", "glab", "aws", "gcloud", "az", "doctl", "heroku", "vercel", "netlify", "stripe", "supabase", "firebase", "npm", "pnpm", "yarn", "pip", "pip3", "twine", "psql", "mysql", "mongosh", "redis-cli", "terraform", "helm", "sentry-cli"]);
/** Round 8, D1b: a string with ANY of these is never masked (S1, S2): a value could run as a program on the same line. */
const NO_MASK_CHARS = /[;&|\n`$<>(){}]/;

/** How the command reached the card: a string (shell text: `undefined`), an argv array (its items), or an array whose items are not known any more (`opaque`). */
export type CommandForm = undefined | readonly string[] | "opaque";
export interface MaskOptions { shell?: string | undefined; platform?: string; argv?: CommandForm }

const S2 = /^(["']?)(--[A-Za-z][A-Za-z0-9-]*)=(["']?)([^"'\\$`]*)\3\1$/;
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_.+/=:@~-]*)$/; // unquoted, no backslash, no `$`, no backtick
const STRUCTURE_WORDS = new Set(["export", "readonly", "local", "declare", "typeset"]);
const ADDRESS = /^["']?https?:\/\//i;

/** The leading assignment sequence of the string: [word, name, value] of each `AD=DEĞER` word from the very start, only blanks between (an optional bare `export`/`readonly`/`local`/`declare`/`typeset` first). */
function leadingAssignments(src: string, toks: Tok[]): { list: Array<{ w: Word; name: string; value: string }>; program: number } {
  const out: Array<{ w: Word; name: string; value: string }> = [];
  let k = 0, prevEnd = 0, structure = false;
  const gapOk = (start: number): boolean => /^[ \t]*$/.test(src.slice(prevEnd, start));
  const first = toks[0];
  if (first && first.type === "word" && gapOk(first.start) && STRUCTURE_WORDS.has(src.slice(first.start, first.end))) { prevEnd = first.end; k = 1; structure = true; }
  for (; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.type !== "word" || !gapOk(tk.start) || tk.hasSubst) break;
    const m = ASSIGNMENT.exec(src.slice(tk.start, tk.end));
    if (!m) break;
    out.push({ w: tk, name: m[1], value: m[2] });
    prevEnd = tk.end;
  }
  return { list: out, program: structure ? -1 : k };
}

/**
 * The mask edits for secrets (round 8, an ALLOW-LIST). Nothing of S1/S2 on Windows, nor in a string with any of `; & | newline ` $ < > ( ) { }`.
 * `AD=DEĞER` (S1): only a STRING command, only in its leading assignment sequence, only under a sh-family shell.
 * `--flag=DEĞER` (S2): only when the first word after the leading assignments is a program of `S2_PROGRAMS` (bare, exact) and the word is not after a bare `--`;
 * an argv array: only when argv[0] is on the list and the item is in argv[1..]; an `opaque` array: never.
 * The secret query value of a whole http(s) address (A4) is unchanged. Never in a simple command that carries code.
 */
export function secretEdits(src: string, cmds: Simple[], toks: Tok[] = [], opts: MaskOptions = {}): Edit[] {
  const out: Edit[] = [];
  const shell = "shell" in opts ? opts.shell : process.env.SHELL;
  const platform = opts.platform ?? process.platform;
  const form = opts.argv;
  const masking = platform !== "win32" && !NO_MASK_CHARS.test(src);
  const codeCmds = new Set<Simple>(cmds.filter(c => carriesCode(src, c)));
  if (masking && form === undefined && toks.length) {
    const lead = leadingAssignments(src, toks);
    if (shellMasksAssignments(shell) && !(cmds[0] && codeCmds.has(cmds[0]))) {
      for (const { w, name, value } of lead.list) {
        if (secretName(name) && maskableValue(value) && !w.isCommandName) { const at = w.start + name.length + 1; out.push([at, at + value.length, MASK]); }
      }
    }
    const prog = lead.program >= 0 ? toks[lead.program] : undefined;
    if (prog && prog.type === "word" && S2_PROGRAMS.has(src.slice(prog.start, prog.end))) {
      let bareDashes = false;
      for (const c of cmds) {
        if (codeCmds.has(c)) continue;
        for (const w of c.args) {
          if (w.start <= prog.start) continue;
          const raw = src.slice(w.start, w.end);
          if (raw === "--") { bareDashes = true; continue; }
          if (bareDashes || w.hasSubst || w.isCommandName) continue;
          const m = S2.exec(raw);
          if (m) {
            const [, q1, flag, q2, value] = m;
            if (secretName(flag) && maskableValue(value)) { const at = w.start + q1.length + flag.length + 1 + q2.length; out.push([at, at + value.length, MASK]); }
          }
        }
      }
    }
  } else if (masking && Array.isArray(form) && S2_PROGRAMS.has(form[0] ?? "") && form.join(" ") === src) {
    let at = form[0].length + 1, bareDashes = false;
    for (const item of form.slice(1)) {
      if (item === "--") bareDashes = true;
      else {
        const m = /^(--[A-Za-z][A-Za-z0-9-]*)=(.*)$/.exec(item);
        if (m && !bareDashes && secretName(m[1]) && maskableValue(m[2])) out.push([at + m[1].length + 1, at + item.length, MASK]);
      }
      at += item.length + 1;
    }
  }
  if (platform === "win32") return out;
  for (const c of cmds) {
    for (const w of c.args) {
      const raw = src.slice(w.start, w.end);
      if (codeCmds.has(c) || w.hasSubst || w.isCommandName) continue;
      if (ADDRESS.test(raw) && !/[\\$`]/.test(raw)) {
        for (const q of raw.matchAll(/[?&]([A-Za-z0-9_.-]{1,40})=([^&#"'\s]+)/g)) {
          if (secretName(q[1]) && maskableValue(q[2])) {
            const at = w.start + (q.index ?? 0) + 1 + q[1].length + 1;
            out.push([at, at + q[2].length, MASK]);
          }
        }
      }
    }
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
