import { t } from "../forge/locale";
import { redact } from "../forge/relay-protocol";

/**
 * BRA-236 phase 1: what an approval card says about the change and the tests: COUNTS and PATHS only. No file content,
 * no diff text, no test output text is ever kept or shown. Everything here is what the coding agent REPORTED (its own
 * tool calls); it is not verified and the card says so. The decision stays bound to `approvalActionHash` (tool, title,
 * paths, call id), which this summary never touches.
 */

export interface FileChange { path: string; added: number; removed: number; created: boolean }
export interface TestRun { status: "passed" | "failed" | "unknown"; runner: string; passed?: number; failed?: number }
export interface ApprovalSummary {
  /** This request: its own diff blocks, a masked command, "no preview" (the agent sent none), or nothing for a harmless kind. */
  request: { kind: "files"; files: FileChange[]; more: number } | { kind: "command"; command: string } | { kind: "no-preview" } | null;
  /** Edits of this turn the agent reported as completed (after approval). */
  applied: { files: number; added: number; removed: number; paths: string[]; more: number };
  /** The last test run this turn; `stale` = an edit was applied after it. */
  test: { state: "none" } | { state: "ran"; run: TestRun; stale: boolean };
}

const MAX_FILES = 20;
const MAX_PATHS = 5;
const MAX_CALLS = 2_000;
const SCAN_TAIL = 20_000;
export const COMMAND_CHARS = 80;
export const SUMMARY_CHARS = 500;

const lines = (s: string): string[] => (s === "" ? [] : s.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"));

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

const RUNNERS: Array<[RegExp, string]> = [
  [/\bvitest\b/, "vitest"], [/\bjest\b/, "jest"], [/\bpytest\b|\bpy\.test\b/, "pytest"], [/\bmocha\b/, "mocha"], [/\brspec\b/, "rspec"], [/\bphpunit\b/, "phpunit"],
  [/\bcargo\s+(?:test|nextest)\b/, "cargo"], [/\bgo\s+test\b/, "go"], [/\bdotnet\s+test\b/, "dotnet"], [/\bmvn\b[^\n]*\btest\b/, "maven"], [/\bgradlew?\b[^\n]*\btest\b/, "gradle"],
];

/** The name of the test runner a command starts, or null when it is not a test run. Names only, never the command. */
export function detectRunner(command: string): string | null {
  const c = command.toLowerCase();
  for (const [re, name] of RUNNERS) if (re.test(c)) return name;
  const pm = /\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/.exec(c);
  return pm ? `${pm[1]} test` : null;
}

/** "N failed" / "N passed" out of the output of the common runners (vitest, jest, pytest, cargo). Digits only; the text is not kept. */
export function parseTestCounts(output: string, runner = ""): { passed?: number; failed?: number } {
  const text = output.length > SCAN_TAIL ? output.slice(-SCAN_TAIL) : output;
  const pick = (word: string): number | undefined => {
    const all = [...text.matchAll(new RegExp(`(\\d+)\\s+${word}\\b`, "g"))].map(m => Number(m[1]));
    if (!all.length) return undefined;
    return runner === "cargo" ? all.reduce((x, y) => x + y, 0) : all[all.length - 1];
  };
  const passed = pick("passed"), failed = pick("failed");
  return { ...(passed === undefined ? {} : { passed }), ...(failed === undefined ? {} : { failed }) };
}

/** A command as the card may show it: secrets masked on the WHOLE text first (a cut could hide half a token), then 80 characters. */
export function maskCommand(command: string): string {
  const masked = redact(command.slice(0, 2_000)).replace(/\s+/g, " ").trim();
  return masked.length > COMMAND_CHARS ? `${masked.slice(0, COMMAND_CHARS)}…` : masked;
}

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
    const path = str(c.path, 500);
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

interface Call { title: string; command: string; diffs: FileChange[]; counts: { passed?: number; failed?: number } | null }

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

  observe(update: any): void {
    try {
      if (!update || typeof update !== "object") return;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
      const id = str(update.toolCallId, 200);
      if (!id) return;
      let call = this.calls.get(id);
      if (!call) {
        if (this.calls.size >= MAX_CALLS) return;
        call = { title: "", command: "", diffs: [], counts: null };
        this.calls.set(id, call);
      }
      if (typeof update.title === "string") call.title = update.title.slice(0, 300);
      const command = commandOf(update.rawInput);
      if (command) call.command = command.slice(0, 2_000);
      const diffs = diffsOf(update.content);
      if (diffs.length) call.diffs = diffs.slice(0, MAX_FILES); // a resent diff REPLACES the earlier one: never counted twice
      const out = textsOf(update);
      if (out) {
        const counts = parseTestCounts(out, detectRunner(call.command || call.title) ?? "");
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
      const runner = detectRunner(call.command || call.title);
      if (runner) {
        const c = call.counts;
        const failedCount = c?.failed ?? 0;
        const run: TestRun = {
          status: status === "failed" || failedCount > 0 ? "failed" : "passed", runner,
          ...(c ? { passed: c.passed ?? 0, failed: c.failed ?? 0 } : {}),
        };
        this.lastTest = { run, seq: this.editSeq };
      }
    } catch { /* a malformed update is skipped */ }
  }

  /** The summary for one permission request (`params.toolCall` of `session/request_permission`). */
  summaryFor(toolCall: any): ApprovalSummary {
    let request: ApprovalSummary["request"] = null;
    try {
      const kind = str(toolCall?.kind, 40);
      const files = diffsOf(toolCall?.content);
      if (files.length) request = { kind: "files", files: files.slice(0, MAX_FILES), more: Math.max(0, files.length - MAX_FILES) };
      else if (kind === "edit" || kind === "delete" || kind === "move") request = { kind: "no-preview" };
      else if (kind === "execute") {
        const command = commandOf(toolCall?.rawInput);
        request = command ? { kind: "command", command: maskCommand(command) } : { kind: "no-preview" };
      }
    } catch { request = null; }
    const paths = [...this.totals.keys()];
    let added = 0, removed = 0;
    for (const v of this.totals.values()) { added += v.added; removed += v.removed; }
    return {
      request,
      applied: { files: paths.length, added, removed, paths: paths.slice(0, MAX_PATHS), more: Math.max(0, paths.length - MAX_PATHS) },
      test: this.lastTest ? { state: "ran", run: this.lastTest.run, stale: this.editSeq > this.lastTest.seq } : { state: "none" },
    };
  }
}

/** Long paths keep their tail (the file name matters most). */
const shortPath = (p: string): string => (p.length > 50 ? `…${p.slice(-49)}` : p);
const MAX_CARD_FILES = 3;

/** The fixed-shape card text, in the daemon's language, at most 500 characters. */
export function renderApprovalSummary(s: ApprovalSummary): string {
  const parts: string[] = [];
  const r = s.request;
  if (r?.kind === "files") {
    const shown = r.files.slice(0, MAX_CARD_FILES).map(f => f.created
      ? `${shortPath(f.path)} (${t("new file")}, +${f.added})`
      : `${shortPath(f.path)} (+${f.added} −${f.removed})`);
    const rest = r.files.length - shown.length + r.more;
    parts.push(t("This request: {0}.", shown.join(", ") + (rest > 0 ? ` ${t("and {0} more", rest)}` : "")));
  } else if (r?.kind === "command") parts.push(t("This request runs: {0}.", r.command));
  else if (r?.kind === "no-preview") parts.push(t("This request: the agent sent no preview."));
  if (s.applied.files > 0) parts.push(t("So far this turn, files changed: {0} (+{1} −{2}).", s.applied.files, s.applied.added, s.applied.removed));
  if (s.test.state === "none") parts.push(t("Test: no test run seen in this turn."));
  else {
    const { run, stale } = s.test;
    const detail = run.passed !== undefined || run.failed !== undefined ? `${run.runner}, ${t("{0} failed, {1} passed", run.failed ?? 0, run.passed ?? 0)}` : run.runner;
    parts.push(t(run.status === "passed" ? "Test: last run passed ({0})." : run.status === "failed" ? "Test: last run failed ({0})." : "Test: last run, result unknown ({0}).", detail));
    if (stale) parts.push(t("Not run since the last change."));
  }
  parts.push(t("As reported by the agent."));
  return parts.join(" ").slice(0, SUMMARY_CHARS);
}
