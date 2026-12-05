import { t } from "../forge/locale";
import { redact } from "../forge/relay-protocol";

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
export interface TestRun { status: "passed" | "failed" | "unknown"; runner: string; passed?: number; failed?: number }
export interface ApprovalSummary {
  /** This request: its own diff blocks, a masked command, "no preview" (the agent sent none), or nothing for a harmless kind. */
  request: { kind: "files"; files: FileChange[]; more: number } | { kind: "command"; command: string } | { kind: "no-preview" } | null;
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
export const COMMAND_CHARS = 80;
export const SUMMARY_CHARS = 500;

const lines = (s: string): string[] => (s === "" ? [] : s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"));

/**
 * Control characters (Cc: ESC, tab, newline \u2026), every Unicode FORMAT character (Cf: zero-width space/joiner, U+2060, U+FEFF, soft hyphen,
 * U+061C, bidi controls, tag characters), line/paragraph separators (Zl, Zp) and lone surrogates shown as visible `\uXXXX` text: a path or
 * command cannot repaint, reverse or hide anything on the card. The shown text is never normalised (BRA-236 review K4).
 */
const visible = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Zs}⠀ㅤᅟᅠ͏]/gu, c => {
  if (c === " ") return c; // the ordinary space is the one blank that stays; every lookalike blank is shown as an escape
  const cp = c.codePointAt(0) ?? 0;
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
});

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
const NOT_A_RUN = /^(?:-h|--help|--version|--collect-only|--co|--listTests|--list-tests|--list|-list|--no-run|--showConfig)$/;
/** After the runner only these may follow (output filters): anything else could print a count of its own. */
const FILTERS = new Set(["tail", "head", "tee", "cat"]);

/** One command segment (no `&&`/`;`/`|`): the runner it STARTS, after env assignments and the usual launchers; null when it starts anything else. */
function segmentRunner(segment: string): string | null {
  let tok = segment.trim().split(/\s+/).filter(Boolean);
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

/**
 * Like `detectRunner`, but a runner followed by something that is not an output filter (`| grep`, `; echo`, `&& lint`) is still REPORTED,
 * with `trailing: true`: it was a test run, but what follows may print or hide the result, so the card must not read counts from it
 * and must not keep the earlier result either (BRA-236 review K2: when in doubt the card says "unknown", never an old "passed").
 */
export function analyzeCommand(command: string): { runner: string; trailing: boolean } | null {
  const segments = command.slice(0, MAX_COMMAND_INPUT).replace(/[0-9]*>&[0-9]*|&>/g, " ").split(/&&|\|\||[;|\n&]/).map(x => x.trim()).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const runner = segmentRunner(segments[i]);
    if (runner) return { runner, trailing: !segments.slice(i + 1).every(x => FILTERS.has(baseName(x.split(/\s+/)[0]))) };
  }
  return null;
}

/**
 * "N failed" / "N passed" out of the output of the common runners (vitest, jest, pytest, cargo). Digits only; the text is
 * not kept. Linear: a number starts only at the start of a digit run and has at most 9 digits (a longer run is not a count),
 * so a huge line of digits cannot stall the daemon (review P1-1).
 */
export function parseTestCounts(output: string, runner = ""): { passed?: number; failed?: number } {
  const text = output.length > SCAN_TAIL ? output.slice(-SCAN_TAIL) : output;
  const pick = (word: string): number | undefined => {
    const all = [...text.matchAll(new RegExp(`(?<!\\d)(\\d{1,9})(?!\\d)[ \\t]{1,4}${word}\\b`, "g"))].map(m => Number(m[1]));
    if (!all.length) return undefined;
    return runner === "cargo" ? all.reduce((x, y) => x + y, 0) : all[all.length - 1];
  };
  const passed = pick("passed"), failed = pick("failed");
  return { ...(passed === undefined ? {} : { passed }), ...(failed === undefined ? {} : { failed }) };
}

// ── masking a command for the card ────────────────────────────────────────────

const MASK = "«redacted»";
/**
 * The value of a secret ends where the shell's structure begins (BRA-236 review K1): an unquoted value never contains a space, a quote,
 * `;` `&` `|` `<` `>` `(` `)` `$` or a backtick, and a double-quoted value never contains `$` or a backtick (a command substitution RUNS).
 * Where a value does not fit, the rule does not match and the text is SHOWN: when in doubt the card shows what runs.
 */
const V_BARE = "[^\\s\"'$`;&|<>()]+";
const VALUE = `(?:"[^"$\`]*"|'[^']*'|${V_BARE})`;
/** Every rule is linear (bounded repeats, no nested open-ended quantifiers) and runs on the WHOLE command before anything is cut. `suffix` replaces everything after capture group 1 (the kept prefix). */
const SECRET_RULES: Array<[RegExp, string]> = [
  [new RegExp(`(\\b[a-z][a-z0-9+.-]{0,20}:\\/\\/)[^\\s/@"'$\`;&|<>()]+@`, "gi"), `${MASK}@`], // https://user:password@host, https://token@host
  [new RegExp(`(authorization["']?\\s*[:=]\\s*["']?)(?:(?:basic|bearer|token|digest|negotiate|apikey)\\s+)?${V_BARE}`, "gi"), MASK],
  [new RegExp(`((?:^|[\\s"'])[a-z0-9_-]{0,40}(?:api-?key|token|secret|passw(?:or)?d|auth)[a-z0-9_-]{0,40}["']?\\s*:\\s*["']?)${V_BARE}`, "gi"), MASK], // header: value
  [new RegExp(`\\b([A-Za-z0-9_]{0,40}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|AUTH)[A-Za-z0-9_]{0,40})[ \\t]{0,3}=[ \\t]{0,3}${VALUE}`, "gi"), `=${MASK}`], // NAME=value, NAME = value
  [new RegExp(`((?<![\\w-])--?(?:(?:client|oauth|bearer|bot|app|admin|root|db|user|private|session|refresh|id)-)?(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key|access-?token|auth)\\s+)${VALUE}`, "gi"), MASK], // --password value (`--skip-auth` is a flag, not a secret)
  // `-pSecret` / `-p'a secret'` and `-p abc` / `-a abc`: only after tools where it IS the password (`mkdir -p dir`, `cp -pR`, `ls -pa` stay readable).
  [new RegExp(`(\\b(?:docker\\s+login|mysql\\w{0,10}|mariadb|sshpass|redis-cli|mongosh?|7za?|unrar|rar)\\b[^|;&\\n]{0,200}?\\s-p)(?=[^\\s-])${VALUE}`, "g"), MASK],
  [new RegExp(`(\\b(?:docker\\s+login|mysql\\w{0,10}|mariadb|sshpass|redis-cli|mongosh?)\\b[^|;&\\n]{0,200}?\\s-[pa]\\s+)${VALUE}`, "g"), MASK],
  // `npm config set //r/:_authToken abc`, `aws configure set aws_secret_access_key abc`: the value follows the name after a space.
  [new RegExp(`(\\bset\\s+[^\\s"'$\`;&|<>()]{0,80}(?:token|secret|passw(?:or)?d|passphrase|key|auth)[^\\s"'$\`;&|<>()]{0,40}\\s+)${VALUE}`, "gi"), MASK],
  // Cookie: a=b; c=d — the value may hold `;` only when another `name=` pair follows; any other `;`, `&`, `|`, `$`, backtick, quote or newline ends it.
  // Inside quotes (`-H 'Cookie: a=b; c=d'`) the value runs to the closing quote; a `$` or backtick ends it (it would run).
  [new RegExp(`(["'](?:set-)?cookie\\s*:\\s*)[^"'\\n$\`]{1,500}`, "gi"), MASK],
  // Unquoted, the shell ends the word at a space or separator: `Cookie: a=b; FOO=1 cmd` is a header word, then a COMMAND that runs.
  [new RegExp(`((?:^|\\s)(?:set-)?cookie\\s*:\\s*)${V_BARE}`, "gi"), MASK],
  [new RegExp(`(\\b(?:curl|wget|http|https|xh)\\b[^|;&\\n]{0,300}?\\s(?:-b|--cookie|--load-cookies)(?:\\s+|=))${VALUE}`, "gi"), MASK],
  [new RegExp(`(\\s-u\\s*|\\s--user[=\\s]+)[^\\s:"'$\`;&|<>()]*:${V_BARE}`, "g"), MASK], // curl -u user:pass
  [/\b(?:[rsp]k_(?:live|test)_[A-Za-z0-9]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, MASK], // well-known key shapes
];

/** The text the rules MATCH on: Unicode-normalised (full-width `ＰＡＳＳＷＯＲＤ` becomes `PASSWORD`) with the same length as the original, so match positions carry over. Never shown. */
const matchForm = (text: string): { folded: string; start: number[]; end: number[] } => {
  let folded = "";
  const start: number[] = [], end: number[] = [];
  let offset = 0;
  for (const c of text) { // one code point at a time: a character that grows or shrinks when normalised cannot shift the others
    for (const f of c.normalize("NFKC")) for (let i = 0; i < f.length; i++) { folded += f[i]; start.push(offset); end.push(offset + c.length); }
    offset += c.length;
  }
  return { folded, start, end };
};

/**
 * Finds the secrets on the match form and replaces them in the ORIGINAL text, through the position maps: what is not a secret is shown
 * exactly as it was sent. All rules look at the same text; overlapping hits are merged into one mask.
 */
function maskSecrets(original: string): string {
  const { folded, start, end } = matchForm(original);
  const spans: Array<[number, number, string]> = [];
  for (const [pattern, suffix] of SECRET_RULES) {
    for (const m of folded.matchAll(pattern)) {
      const index = m.index ?? 0, keep = (m[1] ?? "").length, last = index + m[0].length - 1;
      if (last < index + keep) continue;
      spans.push([keep === 0 ? start[index] : end[index + keep - 1], end[last], suffix]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "", at = 0, cur: [number, number, string] | null = null;
  const flush = (): void => { if (cur) { out += original.slice(at, cur[0]) + cur[2]; at = cur[1]; } };
  for (const span of spans) {
    if (cur && span[0] < cur[1]) cur[1] = Math.max(cur[1], span[1]);
    else { flush(); cur = [...span]; }
  }
  flush();
  return out + original.slice(at);
}

/** A path-looking word (absolute, `./`, `../`, `~/`) a reader needs to see: the relay's redaction blanks any 32+ run of path characters, so it is shown in pieces too. */
const PATHWORD = /(?<=^|[\s"'=(])((?:~|\.{1,2})?\/[A-Za-z0-9+_.\-\/=]{31,})/g;

/** `scheme://[userinfo@]HOST`: the host is what a reader must see (BRA-236 review K5). */
const HOST = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/(?:[^\s/@"']*@)?)([^\s/:?#"'@]{1,253})/gi;
/** A host the relay's own redaction would blank (a run of 32+ address characters) is shown in pieces joined by `·`, so every letter stays readable. */
const hostPieces = (host: string): string => (host.length < 32 ? host : (host.match(/.{1,28}/g) ?? [host]).join("·"));

/**
 * A command as the card may show it: secrets masked on the whole text FIRST (named secrets, header values, URL userinfo, `-p`/`-u`,
 * well-known key shapes; never over a shell separator or a substitution), control and format characters made visible (a newline is
 * shown, not folded), then the relay's own `redact()` for long opaque tokens (a URL host is spared), and only then cut to 80 characters.
 * A mask is best effort: it cannot know every secret shape, so the card says "as reported by the agent" and the full command stays on the computer.
 */
export function maskCommand(command: string): string {
  const shown = visible(maskSecrets(command.slice(0, MAX_COMMAND_INPUT)));
  const hosts: string[] = [];
  const spared = shown
    .replace(HOST, (_m, before: string, host: string) => { hosts.push(hostPieces(host)); return `${before}\u0000${hosts.length - 1}\u0000`; })
    .replace(PATHWORD, (word: string) => { hosts.push(hostPieces(word)); return `\u0000${hosts.length - 1}\u0000`; });
  const text = redact(spared).replace(/\u0000(\d+)\u0000/g, (_m, i: string) => hosts[Number(i)] ?? "").replace(/ {2,}/g, " ").trim();
  // The cut never falls inside a host: it moves out to the end of the last host (at most 300 characters in all).
  let cut = COMMAND_CHARS;
  for (const m of text.matchAll(HOST)) cut = Math.max(cut, Math.min((m.index ?? 0) + m[0].length, 300));
  return text.length > cut ? `${text.slice(0, cut)}…` : text;
}

// ── reading what the agent reports ────────────────────────────────────────────

const str = (v: unknown, n: number): string => (typeof v === "string" ? v.slice(0, n) : "");
const commandOf = (raw: any): string => {
  const c = raw?.command;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter(x => typeof x === "string").join(" ");
  return "";
};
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
  return parts.join("\n");
};
/** Two paths name the same file when they are equal or one is the other with leading folders (absolute vs relative). */
const samePath = (a: string, b: string): boolean => {
  const x = a.replace(/^\.\//, ""), y = b.replace(/^\.\//, "");
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};

interface Call { kind: string; title: string; command: string; diffs: FileChange[]; counts: { passed?: number; failed?: number } | null }

/**
 * A small per-turn log of what the agent reported through `session/update`: which edits completed and how the last
 * test run ended. It keeps numbers and paths, nothing else. Never throws: a malformed update is skipped.
 */
export class TurnLog {
  private calls = new Map<string, Call>();
  private settled = new Set<string>();
  private totals = new Map<string, { added: number; removed: number }>();
  private editSeq = 0;
  private lastTest: { run: TestRun; seq: number } | null = null;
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
        call = { kind: "", title: "", command: "", diffs: [], counts: null };
        this.calls.set(id, call);
      }
      if (typeof update.kind === "string") call.kind = update.kind.slice(0, 40);
      if (typeof update.title === "string") call.title = update.title.slice(0, 300);
      const command = commandOf(update.rawInput);
      if (command) call.command = command.slice(0, MAX_COMMAND_INPUT);
      const diffs = diffsOf(update.content);
      if (diffs.length) call.diffs = diffs.slice(0, MAX_FILES); // a resent diff REPLACES the earlier one: never counted twice
      // Only an execute call that STARTS a known runner is read for counts (the scan is bounded and linear).
      const found = call.kind === "execute" && call.command ? analyzeCommand(call.command) : null;
      const runner = found?.runner ?? null;
      const out = runner && !found?.trailing ? textsOf(update) : ""; // a trailing command may print counts of its own: never read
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
      if ((status !== "completed" && status !== "failed") || this.settled.has(id)) return;
      this.settled.add(id);
      if (status === "completed" && call.diffs.length) {
        for (const f of call.diffs) {
          const t0 = this.totals.get(f.path) ?? { added: 0, removed: 0 };
          this.totals.set(f.path, { added: t0.added + f.added, removed: t0.removed + f.removed });
        }
        this.editSeq += 1;
      } else if (status === "completed" && (call.kind === "edit" || call.kind === "delete" || call.kind === "move")) {
        this.editSeq += 1; // an edit that came without a diff still changed files: the earlier test result is stale (Codex P2)
      }
      if (runner) {
        const c = found?.trailing ? null : call.counts;
        // The status alone proves nothing (a runner that exits 0 with nothing run, a wrapper that hides a failure): "passed" needs
        // counts that say so; a failed status or any failed count is "failed"; everything else is "unknown".
        const status2: TestRun["status"] = found?.trailing ? "unknown" : status === "failed" || (c?.failed ?? 0) > 0 ? "failed" : c && (c.passed ?? 0) > 0 ? "passed" : "unknown";
        const run: TestRun = { status: status2, runner, ...(c ? { passed: c.passed ?? 0, failed: c.failed ?? 0 } : {}) };
        this.lastTest = { run, seq: this.editSeq };
      }
    } catch { /* a malformed update is skipped */ }
  }

  /** The summary for one permission request (`params.toolCall` of `session/request_permission`). */
  summaryFor(toolCall: any): ApprovalSummary {
    let request: ApprovalSummary["request"] = null;
    try {
      const kind = str(toolCall?.kind, 40);
      const command = commandOf(toolCall?.rawInput);
      const named: string[] = (Array.isArray(toolCall?.locations) ? toolCall.locations : []).map((l: any) => str(l?.path, 500)).filter(Boolean);
      // A diff path the request does not name (or a request that names no path at all) is marked: the card warns.
      const files = diffsOf(toolCall?.content).map(f => (!named.some(p => samePath(p, f.path)) ? { ...f, unmatched: true as const } : f));
      if (kind === "execute") request = command ? { kind: "command", command: maskCommand(command) } : { kind: "no-preview" }; // a diff on a command is not what runs
      else if (kind === "read" || kind === "fetch" || kind === "search") request = null; // one-tap kinds: a diff on them is not an edit, never shown as one
      else if (files.length) request = { kind: "files", files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) };
      else if (kind === "edit" || kind === "delete" || kind === "move") request = { kind: "no-preview" };
    } catch { request = null; }
    const paths = [...this.totals.keys()];
    let added = 0, removed = 0;
    for (const v of this.totals.values()) { added += v.added; removed += v.removed; }
    const last = this.lastTest;
    return {
      request,
      applied: { files: paths.length, added, removed, paths: paths.slice(0, MAX_PATHS), more: Math.max(0, paths.length - MAX_PATHS) },
      // A full record cannot say whether the last run is still current: show it as unknown and stale, never as a fresh "passed".
      test: last ? { state: "ran", run: this.overflow ? { ...last.run, status: "unknown" } : last.run, stale: this.overflow || this.editSeq > last.seq } : { state: "none" },
    };
  }
}

/**
 * Long paths keep their tail (the file name matters most) and stay under 32 characters of path characters in a row:
 * the relay masks any longer run as a secret token, which would blank the very file name this line is for.
 */
const shortPath = (p: string): string => {
  const v = visible(p).replace(/"/g, "\\u0022"); // a quote in a path must not end the quoted name: one file never looks like two
  if (v.length <= 31) return `"${v}"`;
  const segments = v.split("/");
  if (!segments.includes("..")) return `"…${v.slice(-30)}"`;
  // A path that climbs with `..` keeps every `..` and its last part: the middle folders are dropped, never the head (BRA-236 review K5).
  const parts = [...segments];
  for (let i = 0; i < parts.length - 1 && parts.join("/").length > 31; i++) if (parts[i] !== ".." && parts[i] !== "") parts[i] = "…";
  const joined = parts.filter((s, i) => !(s === "…" && parts[i - 1] === "…")).join("/");
  return `"${joined.length > 31 ? `${joined.slice(0, 30)}…` : joined}"`;
};
const MAX_CARD_FILES = 3;

/** The fixed-shape card text, in the daemon's language, at most 500 characters; the "as reported by the agent" label is never cut. */
export function renderApprovalSummary(s: ApprovalSummary): string {
  const parts: string[] = [];
  const r = s.request;
  if (r?.kind === "files") {
    const shown = r.files.slice(0, MAX_CARD_FILES).map(f => f.created
      ? `${shortPath(f.path)} (${t("new file")}, +${f.added})`
      : `${shortPath(f.path)} (+${f.added} −${f.removed})`);
    const rest = r.files.length - shown.length + r.more;
    parts.push(t("This request: {0}.", shown.join(", ") + (rest > 0 ? ` ${t("and {0} more", rest)}` : "")));
    if (r.files.some(f => f.unmatched)) parts.push(t("Warning: a file in this preview is not among the paths this request names."));
  } else if (r?.kind === "command") parts.push(t("This request runs: {0}.", visible(r.command)));
  else if (r?.kind === "no-preview") parts.push(t("This request: the agent sent no preview."));
  if (s.applied.files > 0) parts.push(t("So far this turn, files changed: {0} (+{1} −{2}).", s.applied.files, s.applied.added, s.applied.removed));
  if (s.test.state === "none") parts.push(t("Test: no test run seen in this turn."));
  else {
    const { run, stale } = s.test;
    const detail = run.passed !== undefined || run.failed !== undefined ? `${visible(run.runner)}, ${t("{0} failed, {1} passed", run.failed ?? 0, run.passed ?? 0)}` : visible(run.runner);
    parts.push(t(run.status === "passed" ? "Test: last run passed ({0})." : run.status === "failed" ? "Test: last run failed ({0})." : "Test: last run, result unknown ({0}).", detail));
    if (stale) parts.push(t("Not run since the last change."));
  }
  const label = t("As reported by the agent.");
  return `${parts.join(" ").slice(0, SUMMARY_CHARS - label.length - 1)} ${label}`;
}
