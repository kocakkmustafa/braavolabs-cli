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

/** Control, ANSI-escape and bidi-override characters shown as visible `\uXXXX` text: a path or command cannot repaint or reverse the card. */
const visible = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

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
  const segments = command.slice(0, MAX_COMMAND_INPUT).replace(/[0-9]*>&[0-9]*|&>/g, " ").split(/&&|\|\||[;|\n&]/).map(x => x.trim()).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const runner = segmentRunner(segments[i]);
    // Everything after the runner must be an output filter: `vitest --version; echo '120 passed'` is not a test run.
    if (runner) return segments.slice(i + 1).every(x => FILTERS.has(baseName(x.split(/\s+/)[0]))) ? runner : null;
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
/** Every rule is linear (bounded repeats, no nested open-ended quantifiers) and runs on the WHOLE command before anything is cut. */
const SECRET_RULES: Array<[RegExp, string]> = [
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@"']+@/gi, `$1${MASK}@`], // https://user:password@host, https://token@host
  [/(authorization["']?\s*[:=]\s*["']?)(?:(?:basic|bearer|token|digest|negotiate|apikey)\s+)?[^\s"']+/gi, `$1${MASK}`],
  [/((?:^|[\s"'])[a-z0-9_-]{0,40}(?:api-?key|token|secret|passw(?:or)?d|auth)[a-z0-9_-]{0,40}["']?\s*:\s*["']?)[^\s"']+/gi, `$1${MASK}`], // header: value
  [/\b([A-Za-z0-9_]{0,40}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIAL|AUTH)[A-Za-z0-9_]{0,40})[ \t]{0,3}=[ \t]{0,3}("[^"]*"|'[^']*'|[^\s"']+)/gi, `$1=${MASK}`], // NAME=value, NAME = value
  [/(--?(?:password|passwd|passphrase|pass|pwd|token|secret|api-?key|access-?token|auth)\s+)("[^"]*"|'[^']*'|[^\s"']+)/gi, `$1${MASK}`], // --password value
  [/(\s-p)(?=[^\s-])(?:"[^"]*"|'[^']*'|[^\s"']+)/g, `$1${MASK}`], // mysql -pSecret, -p'a secret'
  // `-p abc` / `-a abc` as a separate argument: only after tools where it IS the password (`mkdir -p dir`, `cp -p` stay readable).
  [/(\b(?:docker\s+login|mysql\w{0,10}|mariadb|sshpass|redis-cli|mongosh?)\b[^|;&\n]{0,200}?\s-[pa]\s+)("[^"]*"|'[^']*'|[^\s"']+)/g, `$1${MASK}`],
  // `npm config set //r/:_authToken abc`, `aws configure set aws_secret_access_key abc`: the value follows the name after a space.
  [/(\bset\s+[^\s"']{0,80}(?:token|secret|passw(?:or)?d|passphrase|key|auth)[^\s"']{0,40}\s+)("[^"]*"|'[^']*'|[^\s"']+)/gi, `$1${MASK}`],
  [/((?:set-)?cookie["']?\s*:\s*)[^"'\n]{1,500}/gi, `$1${MASK}`], // Cookie: a=b; c=d
  [/(\b(?:curl|wget|http|https|xh)\b[^|;&\n]{0,300}?\s(?:-b|--cookie|--load-cookies)(?:\s+|=))("[^"]*"|'[^']*'|[^\s"']+)/gi, `$1${MASK}`],
  [/(\s-u\s*|\s--user[=\s]+)[^\s:"']*:[^\s"']+/g, `$1${MASK}`], // curl -u user:pass
  [/\b(?:[rsp]k_(?:live|test)_[A-Za-z0-9]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, MASK], // well-known key shapes
];

/**
 * A command as the card may show it: secrets masked on the whole text FIRST (named secrets, header values, URL userinfo, `-p`/`-u`,
 * well-known key shapes, then the relay's own `redact()` for long opaque tokens), whitespace folded, control characters made
 * visible, and only then cut to 80 characters. A mask is best effort: it cannot know every secret shape, so the card says
 * "as reported by the agent" and the full command stays on the computer.
 */
export function maskCommand(command: string): string {
  let text = command.slice(0, MAX_COMMAND_INPUT).normalize("NFKC"); // full-width `ＰＡＳＳＷＯＲＤ` folds to ASCII before the rules
  for (const [pattern, replacement] of SECRET_RULES) text = text.replace(pattern, replacement);
  text = visible(redact(text).replace(/[\t\n\r\v\f]+/g, " ").replace(/ {2,}/g, " ").trim());
  return text.length > COMMAND_CHARS ? `${text.slice(0, COMMAND_CHARS)}…` : text;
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
      const runner = call.kind === "execute" && call.command ? detectRunner(call.command) : null;
      const out = runner ? textsOf(update) : "";
      if (out) {
        const counts = parseTestCounts(out, runner ?? "");
        if (counts.passed !== undefined || counts.failed !== undefined) call.counts = counts;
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
      }
      if (runner) {
        const c = call.counts;
        // The status alone proves nothing (a runner that exits 0 with nothing run, a wrapper that hides a failure): "passed" needs
        // counts that say so; a failed status or any failed count is "failed"; everything else is "unknown".
        const status2: TestRun["status"] = status === "failed" || (c?.failed ?? 0) > 0 ? "failed" : c && (c.passed ?? 0) > 0 ? "passed" : "unknown";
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
const shortPath = (p: string): string => { const v = visible(p); return `"${v.length > 31 ? `…${v.slice(-30)}` : v}"`; };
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
