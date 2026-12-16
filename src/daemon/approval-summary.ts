import { t } from "../forge/locale";
import { parseShell, simpleCommands } from "./approval-shell";
import { privateApprovalText } from "./approval-privacy";

export { parseShell };

/**
 * BRA-236 phase 1: what an approval card says about the change and the tests: COUNTS and PATHS only. No file content,
 * no diff text, no test output text is ever kept or shown. Everything here is what the coding agent REPORTED (its own
 * tool calls); it is not verified and the card says so. The decision stays bound to `approvalActionHash` (tool, title,
 * paths, call id), which this summary never touches.
 */

export interface FileChange {
  path: string; added: number; removed: number; created: boolean;
  /** Set (only when true) when the diff names a path the request itself does not name: the card says so. */
  unmatched?: true;
}
export interface TestRun { status: "passed" | "failed" | "unknown"; runner: string; /** The command that ran, exactly as the card shows it (never masked). */ command?: string; /** The unchanged head of the command (the "not shown" mark when it is cut): the card uses it when it is full. */ brief?: string; passed?: number; failed?: number }
export interface ApprovalSummary {
  /** This request: its own diff blocks, a masked command, "no preview" (the agent sent none), or nothing for a harmless kind. */
  request: { kind: "files"; files: FileChange[]; more: number } | { kind: "command"; command: string; truncated?: true } | { kind: "no-preview" } | null;
  /** Edits of this turn the agent reported as completed (after approval). */
  applied: { files: number; added: number; removed: number; paths: string[]; more: number };
  /** The last test run this turn; `stale` = an edit was applied after it (or the record of the turn is incomplete). */
  test: { state: "none" } | { state: "ran"; run: TestRun; stale: boolean };
}

const MAX_FILES = 20;
const MAX_PATHS = 5;
const MAX_CALLS = 2_000;
const SCAN_TAIL = 20_000;
const MAX_COMMAND_INPUT = 20_000;
// A clipped card can retain a value after dropping its option name or @. The
// ApprovalCenter passes this same summary object to its observers. Keep only
// the pre-clip verdict in memory, outside the serialized card and action hash.
const privateSummaries = new WeakSet<ApprovalSummary>();
export const isPrivateSummary = (summary: ApprovalSummary): boolean => privateSummaries.has(summary);
const privateField = (value: unknown): boolean =>
  typeof value === "string" && (value.length > MAX_COMMAND_INPUT || privateApprovalText(value));
export const COMMAND_CHARS = 80;
export const SUMMARY_CHARS = 500;

const lines = (s: string): string[] => (s === "" ? [] : s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"));

/**
 * Control characters (Cc: ESC, tab, newline \u2026), every Unicode FORMAT character (Cf: zero-width space/joiner, U+2060, U+FEFF, soft hyphen,
 * U+061C, bidi controls, tag characters), line/paragraph separators (Zl, Zp) and lone surrogates shown as visible `\uXXXX` text: a path or
 * command cannot repaint, reverse or hide anything on the card. The shown text is never normalised (BRA-236 review K4).
 */
const visible = (text: string): string => text.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Zs}⠀ㅤᅟᅠ͏]/gu, c => {
  if (c === " ") return c; // the ordinary space is the one blank that stays; every lookalike blank is shown as an escape
  if (c === "\\") return "\\\\"; // a plain backslash is doubled, so a typed `‮` never looks like the escape of a real U+202E (BRA-236 round 4, A7)
  const cp = c.codePointAt(0) ?? 0;
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
});
/** The card's visible form of any text (tests use it as "the original, as the card writes it"). */
export const showText = visible;

/**
 * Added/removed line counts between two texts, from the RAW text (an event keeps only 8000 characters, so a count
 * taken from that would be short). Common leading and trailing lines are skipped, the rest is compared as a multiset:
 * O(n), not a perfect diff (a pure re-ordering counts as unchanged), good enough for "how big is this change".
 */
export function diffCounts(oldText: string | null, newText: string): { added: number; removed: number; created: boolean } {
  const b = lines(newText);
  if (oldText === null) return { added: b.length, removed: 0, created: true };
  const a = lines(oldText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const seen = new Map<string, number>();
  for (let i = start; i < endA; i++) seen.set(a[i], (seen.get(a[i]) ?? 0) + 1);
  let added = 0;
  for (let i = start; i < endB; i++) {
    const n = seen.get(b[i]) ?? 0;
    if (n > 0) seen.set(b[i], n - 1); else added++;
  }
  let removed = 0;
  for (const n of seen.values()) removed += n;
  return { added, removed, created: false };
}

// ── which command is a test run ───────────────────────────────────────────────

const PM = new Set(["npm", "pnpm", "yarn", "bun"]);
const DIRECT = new Map([["vitest", "vitest"], ["jest", "jest"], ["pytest", "pytest"], ["py.test", "pytest"], ["mocha", "mocha"], ["rspec", "rspec"], ["phpunit", "phpunit"]]);
const baseName = (token: string): string => token.slice(token.lastIndexOf("/") + 1);
/** A runner is a bare name or one under `node_modules/.bin/`: `/tmp/x/vitest` or `./evil/jest` is some other program (BRA-236 review ORTA-2). */
const trustedRunnerPath = (token: string): boolean => !token.includes("/") || /(^|\/)(?:node_modules\/\.bin|vendor\/bin)\/[^/]+$/.test(token);
/** Flags that print help, a version or a list instead of running the tests. */
const NOT_A_RUN = /^(?:-h|--help|--version|--collect-only|--co|--listTests|--list-tests|--list|-list|--no-run|--showConfig|--dry-run)$/;

/** One command segment (no `&&`/`;`/`|`): the runner it STARTS, after env assignments and the usual launchers; null when it starts anything else. */
function segmentRunner(segment: string): string | null {
  let tok = segment.trim().split(/\s+/).filter(Boolean);
  if (tok.some(x => NOT_A_RUN.test(x))) return null; // checked on EVERY word first: `npx` drops flags below
  while (tok.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok[0])) tok = tok.slice(1); // CI=1 …
  for (let guard = 0; guard < 4 && tok.length; guard++) {
    const head = baseName(tok[0]);
    if (head === "env" || head === "time" || head === "nice" || head === "nohup") tok = tok.slice(1);
    else if (head === "npx" || head === "bunx" || head === "pnpx") tok = tok.slice(1).filter(x => !/^-/.test(x));
    else if ((head === "uv" || head === "poetry" || head === "pipenv") && tok[1] === "run") tok = tok.slice(2);
    else if (head === "bundle" && tok[1] === "exec") tok = tok.slice(2);
    else if (/^python[0-9.]*$/.test(head) && tok[1] === "-m") tok = tok.slice(2);
    else if (PM.has(head)) {
      if (tok.slice(1).some(x => NOT_A_RUN.test(x))) return null;
      if (tok[1] === "test" || (tok[1] === "run" && tok[2] === "test")) return `${head} test`;
      if (tok[1] === "exec" || tok[1] === "dlx") tok = tok.slice(2);
      else if (head !== "npm") tok = tok.slice(1); // pnpm/yarn/bun run a bin directly: `pnpm vitest`
      else return null;
    } else break;
    while (tok.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok[0])) tok = tok.slice(1);
  }
  if (!tok.length) return null;
  const program = baseName(tok[0]);
  if (tok.slice(1).some(x => NOT_A_RUN.test(x))) return null;
  const direct = DIRECT.get(program);
  if (direct && tok[1] === "list") return null; // `vitest list` prints the names of the tests, it runs none
  if (direct) return trustedRunnerPath(tok[0]) ? direct : null;
  if (program === "cargo") return tok[1] === "test" || tok[1] === "nextest" ? "cargo" : null;
  if (program === "go") return tok[1] === "test" ? "go" : null;
  if (program === "dotnet") return tok[1] === "test" ? "dotnet" : null;
  if (program === "mvn" || program === "mvnw") return tok.slice(1).includes("test") ? "maven" : null;
  if (program === "gradle" || program === "gradlew") return tok.slice(1).includes("test") ? "gradle" : null;
  return null;
}

/**
 * The name of the test runner a command STARTS, or null when it is not a test run (BRA-236 review: a word anywhere in the
 * command, a config file, `pnpm add -D vitest` or `echo 'go test later'` are not test runs). Names only, never the command.
 */
export function detectRunner(command: string): string | null {
  const found = analyzeCommand(command);
  return found && !found.trailing ? found.runner : null;
}

const MAX_PARSE = 200_000;

/**
 * Does this command START a known test runner, and is it NOTHING but that (BRA-236 round 4, B1)? `trailing: false` only for ONE simple command
 * (assignment prefixes and `2>&1` allowed): any `;` `&&` `||` `|` `&`, a substitution or a redirect to a file makes it `trailing: true`: it was a test run,
 * but nothing it printed can be trusted as ITS result. A command that does not parse is `trailing: true` whenever a runner name starts a part of it.
 */
export function analyzeCommand(command: string): { runner: string; trailing: boolean } | null {
  const parsed = parseShell(command.slice(0, MAX_PARSE));
  if (!parsed.ok) {
    for (const segment of command.slice(0, MAX_COMMAND_INPUT).split(/&&|\|\||[;|\n&]/)) {
      const runner = segmentRunner(segment);
      if (runner) return { runner, trailing: true };
    }
    return null;
  }
  const cmds = simpleCommands(command, parsed.toks);
  let runner: string | null = null;
  for (const c of cmds) {
    runner = segmentRunner(c.args.map(w => command.slice(w.start, w.end).replace(/^["']|["']$/g, "")).join(" "));
    if (runner) break;
  }
  if (!runner) return null;
  const allowed = new Set<unknown>();
  for (const r of cmds[0]?.redirects ?? []) {
    // Only `2>&1` (stderr into stdout) is free: `1>&2`, `1>&-`, `>&-` and `>file` move or close the output the counts are read from.
    if (r.op.text === ">&" && r.fd && r.fd.end === r.op.start && command.slice(r.fd.start, r.fd.end) === "2" && r.target && r.target.start === r.op.end && command.slice(r.target.start, r.target.end) === "1") allowed.add(r.op);
  }
  const simple = cmds.length === 1 && parsed.toks.every(tok => tok.type !== "op" || allowed.has(tok)) && !cmds[0].args.some(w => w.hasSubst);
  return { runner, trailing: !simple };
}

/**
 * "N failed" / "N passed" out of the output of the common runners (vitest, jest, pytest, cargo). Digits only; the text is
 * not kept. Linear: a number starts only at the start of a digit run and has at most 9 digits (a longer run is not a count),
 * so a huge line of digits cannot stall the daemon (review P1-1).
 */
export function parseTestCounts(output: string, runner = ""): { passed?: number; failed?: number } {
  const tail = output.length > SCAN_TAIL ? output.slice(-SCAN_TAIL) : output;
  const text = tail.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, ""); // colour codes must not hide "1 error" (round 5, B3)
  /** `worst`: the largest count anywhere in the output (a failure is never outvoted by a later "0 failed"); the passed count is the last one. cargo adds its test binaries up. */
  const pick = (word: string, worst: boolean, after = ""): number | undefined => {
    const all = [...text.matchAll(new RegExp(`(?<!\\d)(\\d{1,9})(?!\\d)[ \\t]{1,4}${word}\\b${after}`, "gm"))].map(m => Number(m[1]));
    if (!all.length) return undefined;
    if (runner === "cargo") return all.reduce((x, y) => x + y, 0);
    return worst ? Math.max(...all) : all[all.length - 1];
  };
  const passed = pick("passed", false);
  // An error (a collection error, an unhandled error) is a failure: "3 passed, 1 error" is never a pass. "error" counts only as the end of a phrase ("1 error handlers" is prose).
  const errors = pick("errors?", true, "(?=[ \\t]*(?:$|[,;|)\\]=.]|in\\s))(?!\\.\\w)");
  const failedOnly = pick("failed", true), failing = pick("failing", true);
  const kinds = [failedOnly, errors, failing].filter((n): n is number => n !== undefined);
  const failed = kinds.length ? kinds.reduce((x, y) => x + y, 0) : undefined;
  return { ...(passed === undefined ? {} : { passed }), ...(failed === undefined ? {} : { failed }) };
}

// ── showing a command on the card (round 9: exactly what will run; nothing is masked and nothing is left out silently) ──

/** `scheme://[userinfo@]HOST`: the host is what a reader must see. */
const HOST = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/(?:[^\s/@"']*@)?)([^\s/:?#"'@]{1,253})/gi;

export interface MaskedCommand { text: string; truncated?: true }

/** An argv array as one text: the items joined by a blank; an item that is empty or holds a blank or a quote is put in single quotes, so two different arrays never read the same. */
export const argvText = (argv: readonly string[]): string => argv.map(i => (i === "" || /[\s'"]/.test(i) ? `'${i.replace(/'/g, "'\\''")}'` : i)).join(" ");

/** The whole command as the card writes it (an argv array: its items, borders visible): control characters made visible; nothing cut, nothing added, nothing hidden. */
export function maskCommandFull(command: string, argv?: readonly string[]): MaskedCommand {
  return { text: showText(argv ? argvText(argv) : command) };
}

const gapMark = (n: number): string => ` ${t("… [{0} characters not shown] …", n)} `;

/** Head + visible marker + LAST part (+ every host in full): nothing is dropped silently. */
function clip(text: string, limit: number, head: number, tail: number): { text: string; cut: boolean } {
  if (text.length <= limit) return { text, cut: false };
  const must: Array<[number, number]> = [[0, head], [Math.max(0, text.length - tail), text.length]];
  let budget = 320;
  for (const m of text.matchAll(HOST)) {
    const s = m.index ?? 0, e = s + m[0].length; // the whole `scheme://[userinfo@]host`, never a cut host
    if (e - s <= budget) { must.push([s, e]); budget -= e - s; }
  }
  must.sort((x, y) => x[0] - y[0]);
  const ranges: Array<[number, number]> = [];
  for (const [s, e] of must) {
    const last = ranges[ranges.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e); else ranges.push([s, e]);
  }
  let out = "", at = 0, cut = false;
  for (let [s, e] of ranges) {
    if (s > 0 && (text.charCodeAt(s) & 0xfc00) === 0xdc00) s--;
    if (e < text.length && (text.charCodeAt(e) & 0xfc00) === 0xdc00) e++;
    if (s > at) { out += gapMark(s - at); cut = true; }
    out += text.slice(Math.max(s, at), e);
    at = Math.max(at, e);
  }
  return { text: out, cut };
}

/**
 * A command as the card shows it: the command itself, control and format characters made visible, and a limit that never drops text silently
 * (head + visible mark + last part + every host). Nothing is masked.
 */
export function maskCommandDetail(command: string, limit = COMMAND_CHARS, head = 48, tail = 24, argv?: readonly string[]): MaskedCommand {
  const base = argv ? argvText(argv) : command;
  const huge = base.length > MAX_PARSE;
  const full: MaskedCommand = huge
    ? { text: `${showText(base.slice(0, 4000))}${gapMark(base.length - 8000)}${showText(base.slice(-4000))}` }
    : maskCommandFull(command, argv);
  const shown = clip(full.text, limit, head, tail);
  return { text: shown.text, ...(shown.cut || huge ? { truncated: true as const } : {}) };
}

/** The command as a plain string (see `maskCommandDetail`). */
export const maskCommand = (command: string): string => maskCommandDetail(command).text;

const BRIEF_CHARS = 24;
/** The short form of a test command: its UNCHANGED head; when it is cut, the existing "not shown" mark says so. Nothing is rewritten, nothing is dropped from the middle. */
function briefOf(command: string, argv?: readonly string[], total?: number): string {
  return headWithCount(command, argv, total, BRIEF_CHARS);
}
/** The unchanged head of `n` characters and the "not shown" mark with the TRUE number of characters left out (`total`: the length before any input cut). */
function headWithCount(command: string, argv: readonly string[] | undefined, total: number | undefined, n: number): string {
  const base = argv ? argvText(argv) : command;
  const all = Math.max(total ?? base.length, base.length);
  if (all <= n) return showText(base);
  let end = n;
  if ((base.charCodeAt(end) & 0xfc00) === 0xdc00) end--; // never between the halves of a surrogate pair
  return `${showText(base.slice(0, end))}${gapMark(all - end)}`.trimEnd();
}

// ── reading what the agent reports ────────────────────────────────────────────

const str = (v: unknown, n: number): string => (typeof v === "string" ? v.slice(0, n) : "");
const commandOf = (raw: any): string => {
  const c = raw?.command;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter(x => typeof x === "string").join(" ");
  return "";
};
/** The agent's `rawInput.command` is an ARRAY (argv) or a STRING (shell text); this is where the card learns which. Undefined = string (or none). */
const argvOf = (raw: any): string[] | undefined => (Array.isArray(raw?.command) ? raw.command.filter((x: unknown): x is string => typeof x === "string") : undefined);
const diffsOf = (content: unknown): FileChange[] => {
  const out: FileChange[] = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (c?.type !== "diff" || typeof c.newText !== "string") continue;
    const path = visible(str(c.path, 500));
    if (!path) continue;
    out.push({ path, ...diffCounts(typeof c.oldText === "string" ? c.oldText : null, c.newText) });
  }
  return out;
};
const textsOf = (update: any): string => {
  const parts: string[] = [];
  for (const c of Array.isArray(update?.content) ? update.content : []) if (c?.type === "content" && typeof c.content?.text === "string") parts.push(c.content.text);
  if (typeof update?.rawOutput === "string") parts.push(update.rawOutput);
  else if (update?.rawOutput && typeof update.rawOutput === "object") for (const k of ["stdout", "output", "stderr"]) if (typeof update.rawOutput[k] === "string") parts.push(update.rawOutput[k]);
  return parts.join("\n");
};
/** Two paths name the same file when they are equal or one is the other with leading folders (absolute vs relative). */
const samePath = (a: string, b: string): boolean => {
  const x = a.replace(/^\.\//, ""), y = b.replace(/^\.\//, "");
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};

interface Call { tooLong?: boolean; total?: number; kind: string; title: string; command: string; argv?: string[]; diffs: FileChange[]; counts: { passed?: number; failed?: number } | null; start: number; end?: number; runner?: boolean; pure?: boolean; abnormal?: boolean; exit?: number; background?: boolean; running?: boolean; pending?: boolean }

/** Tools known to only READ: everything else that finishes after a test started makes its result stale. */
const READ_ONLY_KINDS = new Set(["read", "search"]);

/**
 * Rounds 9, 10 and 11: did this call throw a job into the BACKGROUND? The call itself returns "completed" at once, the job runs on, and no end event of
 * such a job is recognised, so it counts as running until the end of the turn. The safe side wins: in doubt "unknown"; a false alarm is accepted, an escape is not.
 * The command text is prepared first: a backslash + line end is removed (line continuation), then every quote and backslash is removed (`no"hu"p`, `no\hup`, `'nohup'` all
 * become `nohup`), then it is split into words at blanks, `; & | ( ) $ < > { } ,`, a backtick and `=` (a redirection ends a word: `nohup>log x`; a brace list makes words: `{nohup,sleep} 9`).
 * A word counts by itself AND by its last path part (`/usr/bin/nohup`), compared in LOWER case (macOS file systems ignore case: `NOHUP x` runs `nohup`); tool names, sub-commands and
 * long flags (`--detach`, `--background`) too. The single-letter flag sets (`-d`, `-b`, `-f`) are read from the raw text and stay case-SENSITIVE (`ssh -F file` and `docker -D` are no
 * background jobs). A tool word and its flag or sub-command may stand ANYWHERE in the command (no "same simple command"). A lone `&` (not `&&`) counts too.
 * The first word after `|` or `|&` (blanks, `(` and `{` skipped; own name or last path part) in a shell set counts, and so does the word `eval` (it builds a command from text).
 * Known false alarms: `ls src/daemon`, `cat ./at`, `echo "nohup"`, `git commit -m "start service"`, `eval "$(ssh-agent)"`, `docker ps; grep -d skip x`, a quoted `&` in an address.
 * Known escapes (background jobs these rules do not see) are the fixture tables of approval-summary-r10.test.ts and approval-summary-r11.test.ts.
 */
const BACKGROUND_WORDS = new Set(["nohup", "setsid", "disown", "at", "batch", "daemon", "daemonize", "start-stop-daemon", "systemd-run", "pm2", "forever", "crontab", "coproc", "supervisorctl", "bg", "start-process", "start-job", "eval"]);
const PIPE_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "csh", "tcsh", "pwsh", "powershell"]);
const SERVICE_TOOLS = new Set(["systemctl", "launchctl"]);
const SERVICE_START = new Set(["start", "restart", "enable", "load", "bootstrap", "kickstart", "submit"]);
const CONTAINER_TOOLS = new Set(["docker", "podman", "compose", "docker-compose", "podman-compose"]);
const WORD_BOUNDARY = /[\s;&|()$`=<>{},]+/;
const lastPart = (w: string): string => w.replace(/^.*\//, "");
const lonelyAmp = (command: string): boolean => /(?:^|[^&>|])&(?![&>])/.test(command);
const backgroundOf = (rawInput: any, command: string): boolean => {
  if (rawInput && typeof rawInput === "object" && (rawInput.run_in_background === true || rawInput.runInBackground === true || rawInput.is_background === true || rawInput.isBackground === true || rawInput.background === true)) return true;
  if (!command) return false;
  if (lonelyAmp(command) || command.includes("$'")) return true;
  const prepared = command.replace(/\\\r?\n/g, "").replace(/['"\\]/g, "");
  for (const m of prepared.toLowerCase().matchAll(/\|&?[\s({]*([^\s;&|()$`=<>{},]+)/g)) if (PIPE_SHELLS.has(m[1]) || PIPE_SHELLS.has(lastPart(m[1]))) return true;
  const raw = prepared.split(WORD_BOUNDARY).filter(Boolean);
  const words = new Set<string>();
  for (const w of raw) { const l = w.toLowerCase(); words.add(l); words.add(lastPart(l)); }
  const has = (...names: string[]): boolean => names.some(n => words.has(n));
  const hasIn = (set: ReadonlySet<string>): boolean => [...words].some(w => set.has(w));
  const flag = (re: RegExp): boolean => raw.some(w => re.test(w)); // single-letter sets: raw text, case-sensitive
  for (const w of words) if (BACKGROUND_WORDS.has(w)) return true;
  if (hasIn(SERVICE_TOOLS) && hasIn(SERVICE_START)) return true;
  if (has("tmux", "screen") && flag(/^-[A-Za-z]*d[A-Za-z]*$/)) return true;
  if (has("tmux") && has("send-keys")) return true;
  if (hasIn(CONTAINER_TOOLS) && (flag(/^-[A-Za-z]*d[A-Za-z]*$/) || has("--detach"))) return true;
  if (has("docker", "podman") && has("start", "restart")) return true;
  if (has("sudo") && (flag(/^-[A-Za-z]*b[A-Za-z]*$/) || has("--background"))) return true;
  if (has("ssh") && flag(/^-[A-Za-z]*f[A-Za-z]*$/)) return true;
  if (has("service") && has("start", "restart", "reload")) return true;
  return false;
};

/** The exit code a tool update reports (ACP agents differ in where they put it); null when it reports none. */
const exitCodeOf = (update: any): number | null => {
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const o = update?.rawOutput;
  if (o && typeof o === "object") return num(o.exit_code) ?? num(o.exitCode) ?? num(o.returncode) ?? num(o.code);
  return num(update?._meta?.exit_code) ?? num(update?._meta?.exitCode);
};

/** The tool ended by a signal, a time-out or a kill: whatever it printed, it did not finish its job (round 5, B2). */
const abnormalOf = (update: any): boolean => {
  const o = update?.rawOutput;
  if (!o || typeof o !== "object") return false;
  return !!(o.signal || o.timed_out || o.timedOut || o.timeout || o.killed || o.terminated);
};

/**
 * A small per-turn log of what the agent reported through `session/update`: which edits completed and how the last
 * test run ended. It keeps numbers and paths, nothing else. Never throws: a malformed update is skipped.
 */
export class TurnLog {
  private calls = new Map<string, Call>();
  private settled = new Set<string>();
  private totals = new Map<string, { added: number; removed: number }>();
  /** A logical clock: every tool start and every tool end takes one tick. A test result is current while no tool that may change something overlapped or followed the test (see `summaryFor`). */
  private tick = 0;
  private lastTest: { run: TestRun; start: number; end: number; privateCommand: boolean } | null = null;
  /** The record is full: later calls were not kept, so what we know of the turn may be out of date. */
  private overflow = false;

  observe(update: any): void {
    try {
      if (!update || typeof update !== "object") return;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
      const id = str(update.toolCallId, 200);
      if (!id) return;
      let call = this.calls.get(id);
      if (!call) {
        if (this.calls.size >= MAX_CALLS) { this.overflow = true; return; }
        call = { kind: "", title: "", command: "", diffs: [], counts: null, start: ++this.tick };
        this.calls.set(id, call);
      }
      if (typeof update.kind === "string") call.kind = update.kind.slice(0, 40);
      if (typeof update.title === "string") call.title = update.title.slice(0, 300);
      const command = commandOf(update.rawInput);
      if (command) { call.command = command.slice(0, MAX_COMMAND_INPUT); call.argv = argvOf(update.rawInput); call.total = command.length; if (command.length > MAX_COMMAND_INPUT) call.tooLong = true; } // round 10, L4: what is past the limit is never read, so such a run is never a proof
      if (!READ_ONLY_KINDS.has(call.kind) && backgroundOf(update.rawInput, command)) call.background = true;
      const diffs = diffsOf(update.content);
      if (diffs.length) call.diffs = diffs.slice(0, MAX_FILES); // a resent diff REPLACES the earlier one: never counted twice
      // A call that STARTS a known runner is read for counts; only ONE simple command counts as proof (analyzeCommand: `trailing: false`).
      const found = call.kind === "execute" && call.command ? analyzeCommand(call.command) : null;
      const runner = found?.runner ?? null;
      const proof = !!found && !found.trailing && !call.tooLong; // L4: a command over the input limit is unknown, never passed
      if (runner) call.runner = true;
      if (runner && proof) call.pure = true; // a test and nothing else: only such a call is exempt from making a result stale
      const exit = exitCodeOf(update);
      if (exit !== null) call.exit = exit;
      if (abnormalOf(update)) call.abnormal = true;
      const out = runner && proof ? textsOf(update) : ""; // another command on the line may print counts of its own: never read
      if (out) {
        const counts = parseTestCounts(out, runner ?? "");
        if (counts.passed !== undefined || counts.failed !== undefined) {
          // Streamed output: a later chunk never erases a failure seen earlier in the SAME run (Codex P2).
          const prev = call.counts;
          const failed = Math.max(prev?.failed ?? 0, counts.failed ?? 0);
          call.counts = { ...(counts.passed ?? prev?.passed) === undefined ? {} : { passed: counts.passed ?? prev?.passed }, ...(counts.failed === undefined && prev?.failed === undefined ? {} : { failed }) };
        }
      }
      const status = typeof update.status === "string" ? update.status : "";
      if (status === "pending") call.pending = true;
      if (status !== "" && status !== "pending") call.running = true; // it has begun to run (a call that only waits for approval stays `pending`)
      if ((status !== "completed" && status !== "failed") || this.settled.has(id)) return;
      this.settled.add(id);
      call.end = ++this.tick;
      if (status === "completed" && call.diffs.length) {
        for (const f of call.diffs) {
          const t0 = this.totals.get(f.path) ?? { added: 0, removed: 0 };
          this.totals.set(f.path, { added: t0.added + f.added, removed: t0.removed + f.removed });
        }
      }
      if (runner) {
        const c = proof ? call.counts : null;
        // "passed" needs ALL of: one simple known runner command, an exit code that is exactly 0 (no code, null, a signal or a time-out is NOT a proof),
        // counts that were read, a passed count above zero and no failure; a failed status, a non-zero code or any failed count is "failed"; everything else is "unknown".
        const exitOk = call.exit === 0 && status === "completed" && !call.abnormal;
        const status2: TestRun["status"] = !proof ? "unknown"
          : status === "failed" || (call.exit !== undefined && call.exit !== 0) || (c?.failed ?? 0) > 0 ? "failed"
          : c && (c.passed ?? 0) > 0 && exitOk ? "passed" : "unknown";
        const shownCommand = call.tooLong ? headWithCount(call.command, call.argv, call.total ?? call.command.length, 48) : maskCommandDetail(call.command, 48, 30, 12, call.argv).text;
        const run: TestRun = { status: status2, runner, command: shownCommand, brief: briefOf(call.command, call.argv, call.total), ...(c ? { passed: c.passed ?? 0, failed: c.failed ?? 0 } : {}) };
        this.lastTest = { run, start: call.start, end: call.end ?? this.tick,
          privateCommand: !!call.tooLong || privateApprovalText(call.command) };
      }
    } catch { /* a malformed update is skipped */ }
  }

  /** The summary for one permission request (`params.toolCall` of `session/request_permission`). */
  summaryFor(toolCall: any): ApprovalSummary {
    let request: ApprovalSummary["request"] = null;
    let withheld = this.lastTest?.privateCommand ?? false;
    try {
      // ACP passes the original tool call here even though the permission
      // request itself already has shorter title, kind and path fields.
      const locations = Array.isArray(toolCall?.locations) ? toolCall.locations : [];
      withheld ||= privateField(toolCall?.title) || privateField(toolCall?.kind)
        || locations.some((l: any) => privateField(l?.path))
        || (Array.isArray(toolCall?.content) && toolCall.content.some((c: any) => c?.type === "diff" && privateField(c.path)));
      const kind = str(toolCall?.kind, 40);
      const command = commandOf(toolCall?.rawInput);
      const named: string[] = locations.map((l: any) => str(l?.path, 500)).filter(Boolean);
      // A diff path the request does not name (or a request that names no path at all) is marked: the card warns.
      const files = diffsOf(toolCall?.content).map(f => (!named.some(p => samePath(p, f.path)) ? { ...f, unmatched: true as const } : f));
      if (kind === "execute") { // a diff on a command is not what runs
        withheld ||= privateField(command);
        if (!command) request = { kind: "no-preview" };
        else { const d = maskCommandDetail(command, COMMAND_CHARS, 48, 24, argvOf(toolCall?.rawInput)); request = { kind: "command", command: d.text, ...(d.truncated ? { truncated: true as const } : {}) }; }
      }
      else if (kind === "read" || kind === "fetch" || kind === "search") request = null; // one-tap kinds: a diff on them is not an edit, never shown as one
      else if (files.length) request = { kind: "files", files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) };
      else if (kind === "edit" || kind === "delete" || kind === "move") request = { kind: "no-preview" };
    } catch { request = null; withheld = true; }
    const paths = [...this.totals.keys()];
    let added = 0, removed = 0;
    for (const v of this.totals.values()) { added += v.added; removed += v.removed; }
    const last = this.lastTest;
    // Rounds 5 and 6, B4/B1/B2: ANY tool but a known reader (every shell command, every edit with or without preview, failed or not, `other`, a sub-agent)
    // that ENDED after the test started, or is STILL RUNNING (whenever it began), or was thrown to the background before the test ended (no end of it is ever seen),
    // may have changed what the test looked at. A pure test run is a test itself. The ONLY exemption is the call this very request is about, while it has not run yet.
    const own = str(toolCall?.toolCallId, 200);
    let stale = this.overflow;
    if (last) for (const [id, c] of this.calls) {
      if (c.pure || READ_ONLY_KINDS.has(c.kind) || c.start === last.start) continue;
      if (c.end === undefined && id === own && c.pending && !c.running) continue; // the call this request is about, while it has not run yet
      if (c.end === undefined || c.end > last.start || (c.background && c.start < last.end)) { stale = true; break; }
    }
    const summary: ApprovalSummary = {
      request,
      applied: { files: paths.length, added, removed, paths: paths.slice(0, MAX_PATHS), more: Math.max(0, paths.length - MAX_PATHS) },
      // A full record cannot say whether the last run is still current: show it as unknown and stale, never as a fresh "passed".
      // A result that is not current is never passed in the data either (the API reads the same object as the card).
      test: last ? { state: "ran", run: this.overflow || (stale && last.run.status === "passed") ? { ...last.run, status: "unknown" } : last.run, stale } : { state: "none" },
    };
    if (withheld) privateSummaries.add(summary);
    return summary;
  }
}

/** A path as the card writes it: as it is (round 11: no pieces, no re-writing; the phone copy goes through the bridge's own filter). A long one keeps its tail with a visible `…`. */
const shortPath = (p: string): string => {
  const v = visible(p).replace(/"/g, "\\u0022"); // a quote in a path must not end the quoted name: one file never looks like two
  if (v.length <= 31) return `"${v}"`;
  const segments = v.split("/");
  if (!segments.includes("..")) return `"…${v.slice(-30)}"`;
  // A path that climbs with `..` keeps its first part, EVERY `..`, the folder after the last `..` and the last part (the file name):
  // the cut is in the middle (a visible `…`); no part is rewritten.
  const lastDots = segments.lastIndexOf("..");
  const parts: string[] = [];
  segments.forEach((s, i) => {
    if (i === 0 || i === segments.length - 1 || s === ".." || i === lastDots + 1) parts.push(s);
    else if (parts[parts.length - 1] !== "…") parts.push("…");
  });
  return `"${parts.join("/")}"`;
};
const MAX_CARD_FILES = 3;

const middleCut = (text: string, remove: number): string => {
  const keep = Math.max(16, text.length - remove - 1);
  if (keep >= text.length) return text;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
};

/**
 * The fixed-shape card text, in the daemon's language, at most 500 characters; the "as reported by the agent" label is never cut.
 * When the parts do not fit, they shrink in this order (BRA-236 round 5, B1): the TEST line first (addresses become a count, then the runner's name alone),
 * then the "files changed so far" line, then the COMMAND (in the middle, with a visible `…`: its head and its last part stay). The warning lines
 * and the "not run since the last change" line are never dropped and never cut. A stale result is never written as "passed".
 */
export function renderApprovalSummary(s: ApprovalSummary): string {
  const label = t("As reported by the agent.");
  const cap = SUMMARY_CHARS - label.length - 1;
  interface Parts { req: string; warn: string[]; applied: string; test: string; stale: string; cmd?: string }
  const build = (shrink: number, testLevel: number, withApplied: boolean): Parts => {
    const out: Parts = { req: "", warn: [], applied: "", test: "", stale: "" };
    const r = s.request;
    if (r?.kind === "files") {
      const shown = r.files.slice(0, MAX_CARD_FILES).map(f => f.created
        ? `${shortPath(f.path)} (${t("new file")}, +${f.added})`
        : `${shortPath(f.path)} (+${f.added} −${f.removed})`);
      const rest = r.files.length - shown.length + r.more;
      out.req = t("This request: {0}.", shown.join(", ") + (rest > 0 ? ` ${t("and {0} more", rest)}` : ""));
      if (r.files.some(f => f.unmatched)) out.warn.push(t("Warning: a file in this preview is not among the paths this request names."));
    } else if (r?.kind === "command") {
      out.cmd = shrink > 0 ? middleCut(r.command, shrink) : r.command; // already in visible form
      out.req = t("This request runs: {0}.", out.cmd);
      if (r.truncated || shrink > 0) out.warn.push(t("Warning: the command is not shown in full."));
    } else if (r?.kind === "no-preview") out.req = t("This request: the agent sent no preview.");
    if (withApplied && s.applied.files > 0) out.applied = t("So far this turn, files changed: {0} (+{1} −{2}).", s.applied.files, s.applied.added, s.applied.removed);
    if (s.test.state === "none") out.test = t("Test: no test run seen in this turn.");
    else {
      const { run, stale } = s.test;
      const status = stale && run.status === "passed" ? "unknown" : run.status; // a result that is no longer current is never a "passed"
      const what = testLevel === 0 ? run.command ?? visible(run.runner) : testLevel === 1 ? run.brief ?? visible(run.runner) : visible(run.runner);
      const counts = testLevel < 2 && (run.passed !== undefined || run.failed !== undefined);
      const detail = counts ? `${what}, ${t("{0} failed, {1} passed", run.failed ?? 0, run.passed ?? 0)}` : what;
      out.test = t(status === "passed" ? "Test: last run passed ({0})." : status === "failed" ? "Test: last run failed ({0})." : "Test: last run, result unknown ({0}).", detail);
      if (stale) out.stale = t("Not run since the last change.");
    }
    return out;
  };
  const join = (p: Parts): string => [p.req, ...p.warn, p.applied, p.test, p.stale].filter(Boolean).join(" ");
  const finish = (text: string): string => `${text} ${label}`;
  let p = build(0, 0, true);
  for (const [testLevel, withApplied] of [[0, true], [1, true], [2, true], [2, false]] as const) {
    p = build(0, testLevel, withApplied);
    if (join(p).length <= cap) return finish(join(p));
  }
  // The command shrinks in the middle (a few passes: the extra warning line is added by the first one).
  let shrink = join(p).length - cap + 4;
  for (let i = 0; i < 5 && s.request?.kind === "command"; i++) {
    p = build(shrink, 2, false);
    if (join(p).length <= cap) return finish(join(p));
    shrink += join(p).length - cap;
  }
  // Last resort (a card whose fixed lines alone are long, or a files request): only the request line gives way, with a visible `…`.
  const others = join({ ...p, req: "" }).length + (p.req ? 1 : 0);
  p = { ...p, req: `${p.req.slice(0, Math.max(0, cap - others - 1))}…` };
  return finish(join(p).slice(0, cap));
}
