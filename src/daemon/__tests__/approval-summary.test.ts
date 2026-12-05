import { afterEach, describe, expect, it } from "vitest";
import { TurnLog, detectRunner, diffCounts, maskCommand, parseTestCounts, renderApprovalSummary, type ApprovalSummary } from "../approval-summary";
import { setLocale } from "../../forge/locale";

// BRA-236 phase 1: the approval card tells how big the change is and how the tests stand: counts and paths only.
afterEach(() => setLocale("en"));

const diff = (path: string, oldText: string | null, newText: string) => ({ type: "diff", path, oldText, newText });
const editCall = (id: string, path: string, oldText: string | null, newText: string) =>
  ({ sessionUpdate: "tool_call", toolCallId: id, title: `Edit ${path}`, kind: "edit", status: "pending", content: [diff(path, oldText, newText)] });
const done = (id: string, text?: string, status = "completed") =>
  ({ sessionUpdate: "tool_call_update", toolCallId: id, status, ...(text ? { content: [{ type: "content", content: { type: "text", text } }] } : {}) });
const testCall = (id: string, command: string) => ({ sessionUpdate: "tool_call", toolCallId: id, title: `Run ${command}`, kind: "execute", status: "pending", rawInput: { command } });

describe("diffCounts", () => {
  it("counts only the lines that really changed", () => {
    expect(diffCounts("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ added: 2, removed: 1, created: false });
    expect(diffCounts("a\nb\n", "a\nb\n")).toEqual({ added: 0, removed: 0, created: false });
  });
  it("a new file has no removed lines and says so", () => {
    expect(diffCounts(null, "x\ny\n")).toEqual({ added: 2, removed: 0, created: true });
    expect(diffCounts(null, "")).toEqual({ added: 0, removed: 0, created: true });
  });
  it("CRLF does not count as a change", () => {
    expect(diffCounts("a\r\nb\r\n", "a\nb\nc\n")).toEqual({ added: 1, removed: 0, created: false });
  });
  it("counts the whole text of a big file, not the 8000 characters an event keeps", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    expect(big.length).toBeGreaterThan(8000);
    expect(diffCounts(big, `${big}\nextra 1\nextra 2`)).toEqual({ added: 2, removed: 0, created: false });
  });
});

describe("detectRunner / parseTestCounts", () => {
  it.each([
    ["pnpm vitest run", "vitest"], ["npx jest --ci", "jest"], ["python -m pytest -q", "pytest"], ["cargo test --lib", "cargo"], ["cargo nextest run", "cargo"],
    ["go test ./...", "go"], ["pnpm test", "pnpm test"], ["npm run test", "npm test"], ["yarn test", "yarn test"], ["bun test", "bun test"],
    ["dotnet test", "dotnet"], ["mvn -q test", "maven"], ["./gradlew test", "gradle"], ["bundle exec rspec", "rspec"], ["vendor/bin/phpunit", "phpunit"], ["mocha spec/", "mocha"],
  ])("%s → %s", (command, runner) => expect(detectRunner(command)).toBe(runner));
  it("is null for a command that is not a test run", () => {
    expect(detectRunner("ls -la")).toBeNull();
    expect(detectRunner("git commit -m 'add tests'")).toBeNull();
  });
  it("reads the counts of the four known output shapes (digits only)", () => {
    expect(parseTestCounts("Test Files  1 failed | 74 passed (75)\n      Tests  2 failed | 41 passed (43)")).toEqual({ passed: 41, failed: 2 });
    expect(parseTestCounts("Tests:       2 failed, 41 passed, 43 total")).toEqual({ passed: 41, failed: 2 });
    expect(parseTestCounts("== 2 failed, 41 passed in 1.20s ==")).toEqual({ passed: 41, failed: 2 });
    expect(parseTestCounts("test result: ok. 200 passed; 0 failed; 0 ignored\ntest result: ok. 26 passed; 0 failed; 5 ignored", "cargo")).toEqual({ passed: 226, failed: 0 });
    expect(parseTestCounts("all good, nothing to count")).toEqual({});
  });
});

describe("maskCommand", () => {
  it("keeps 80 characters, marks the cut, and masks secrets BEFORE cutting", () => {
    const long = `pnpm test ${"ab ".repeat(60)}`;
    const masked = maskCommand(long);
    expect(masked.length).toBeLessThanOrEqual(81);
    expect(masked.endsWith("…")).toBe(true);
    const withSecret = `curl -H "Authorization: Bearer ${"a".repeat(40)}" https://example.test/${"p".repeat(90)}`;
    expect(maskCommand(withSecret)).not.toContain("aaaaaaaa");
    expect(maskCommand(`run --token ${"k".repeat(40)} ok`)).not.toContain("kkkkkkkk");
    expect(maskCommand("echo hi")).toBe("echo hi");
  });
});

describe("TurnLog", () => {
  it("this request: every diff block of the permission request, from the raw text", () => {
    const log = new TurnLog();
    const s = log.summaryFor({ kind: "edit", toolCallId: "t1", title: "Edit", content: [diff("src/a.ts", "a\nb\n", "a\nB\nc\n"), diff("src/new.ts", null, "x\n")] });
    expect(s.request).toEqual({ kind: "files", files: [{ path: "src/a.ts", added: 2, removed: 1, created: false }, { path: "src/new.ts", added: 1, removed: 0, created: true }], more: 0 });
  });
  it("an edit request with no diff says there is no preview (never an invented number)", () => {
    expect(new TurnLog().summaryFor({ kind: "edit", toolCallId: "t1", title: "Edit src/a.ts" }).request).toEqual({ kind: "no-preview" });
    expect(new TurnLog().summaryFor({ kind: "execute", toolCallId: "t2", title: "Run something" }).request).toEqual({ kind: "no-preview" });
  });
  it("a command request carries the masked first 80 characters, not the command itself", () => {
    const s = new TurnLog().summaryFor({ kind: "execute", toolCallId: "t1", title: "Run", rawInput: { command: `echo ${"z".repeat(200)}` } });
    expect(s.request?.kind).toBe("command");
    expect((s.request as { command: string }).command.length).toBeLessThanOrEqual(81);
  });
  it("a read gets no request line at all", () => {
    expect(new TurnLog().summaryFor({ kind: "read", toolCallId: "t1", title: "Read", locations: [{ path: "/x" }] }).request).toBeNull();
  });
  it("applied edits: only calls that completed count; totals per file; failed ones do not", () => {
    const log = new TurnLog();
    log.observe(editCall("e1", "src/a.ts", "a\n", "a\nb\nc\n")); log.observe(done("e1"));
    log.observe(editCall("e2", "src/a.ts", "a\nb\nc\n", "a\nb\n")); log.observe(done("e2"));
    log.observe(editCall("e3", "src/b.ts", null, "n1\nn2\n")); log.observe(done("e3"));
    log.observe(editCall("e4", "src/c.ts", "q\n", "r\n")); log.observe(done("e4", undefined, "failed"));
    const a = log.summaryFor({ kind: "read", toolCallId: "x", title: "r" }).applied;
    expect(a.files).toBe(2);
    expect(a.added).toBe(2 + 2); // a.ts +2 (e1) +0 (e2); b.ts +2
    expect(a.removed).toBe(1); // a.ts -1 (e2)
    expect(a.paths).toEqual(["src/a.ts", "src/b.ts"]);
  });
  it("a diff that arrives only on the update (not the call) is counted too, and a resent diff for the same call is not counted twice", () => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit", kind: "edit", status: "pending" });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "in_progress", content: [diff("src/a.ts", "a\n", "a\nb\n")] });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed", content: [diff("src/a.ts", "a\n", "a\nb\n")] });
    const a = log.summaryFor({ kind: "read", toolCallId: "x", title: "r" }).applied;
    expect({ files: a.files, added: a.added, removed: a.removed }).toEqual({ files: 1, added: 1, removed: 0 });
  });
  it("lists at most 5 paths and counts the rest", () => {
    const log = new TurnLog();
    for (let i = 0; i < 8; i++) { log.observe(editCall(`e${i}`, `src/f${i}.ts`, "a\n", "b\n")); log.observe(done(`e${i}`)); }
    const a = log.summaryFor({ kind: "read", toolCallId: "x", title: "r" }).applied;
    expect(a.files).toBe(8); expect(a.paths).toHaveLength(5); expect(a.more).toBe(3);
  });
  it("tests: never seen → none", () => {
    expect(new TurnLog().summaryFor({ kind: "read", toolCallId: "x", title: "r" }).test).toEqual({ state: "none" });
  });
  it("tests: last run wins, counts come from the output, nothing of the output is kept", () => {
    const log = new TurnLog();
    log.observe(testCall("t1", "pnpm vitest run")); log.observe(done("t1", "Tests  2 failed | 41 passed (43)"));
    const s = log.summaryFor({ kind: "read", toolCallId: "x", title: "r" });
    expect(s.test).toEqual({ state: "ran", run: { status: "failed", runner: "vitest", passed: 41, failed: 2 }, stale: false });
    log.observe(testCall("t2", "pnpm vitest run")); log.observe(done("t2", "Tests  43 passed (43)\nSECRET-OUTPUT-LINE"));
    const s2 = log.summaryFor({ kind: "read", toolCallId: "x", title: "r" });
    expect(s2.test).toEqual({ state: "ran", run: { status: "passed", runner: "vitest", passed: 43, failed: 0 }, stale: false });
    expect(JSON.stringify(s2)).not.toContain("SECRET-OUTPUT-LINE");
  });
  it("tests: status alone is enough for an unknown output shape; failed status is failed", () => {
    const log = new TurnLog();
    log.observe(testCall("t1", "go test ./...")); log.observe(done("t1", "ok  \tpkg\t0.1s"));
    expect(log.summaryFor({ kind: "read", toolCallId: "x", title: "r" }).test).toEqual({ state: "ran", run: { status: "passed", runner: "go" }, stale: false });
    log.observe(testCall("t2", "go test ./...")); log.observe(done("t2", "FAIL", "failed"));
    expect(log.summaryFor({ kind: "read", toolCallId: "x", title: "r" }).test).toEqual({ state: "ran", run: { status: "failed", runner: "go" }, stale: false });
  });
  it("tests: an edit applied after the last run makes it stale", () => {
    const log = new TurnLog();
    log.observe(testCall("t1", "cargo test")); log.observe(done("t1", "test result: ok. 3 passed; 0 failed"));
    log.observe(editCall("e1", "src/a.rs", "a\n", "b\n")); log.observe(done("e1"));
    const s = log.summaryFor({ kind: "read", toolCallId: "x", title: "r" });
    expect(s.test).toMatchObject({ state: "ran", stale: true });
  });
  it("tests: a command that is not a test run does not count; a run still in progress does not count", () => {
    const log = new TurnLog();
    log.observe(testCall("t1", "ls -la")); log.observe(done("t1", "total 0"));
    log.observe(testCall("t2", "pnpm test")); log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "in_progress" });
    expect(log.summaryFor({ kind: "read", toolCallId: "x", title: "r" }).test).toEqual({ state: "none" });
  });
  it("garbage updates never throw", () => {
    const log = new TurnLog();
    for (const u of [null, undefined, 5, "x", {}, { sessionUpdate: "tool_call" }, { sessionUpdate: "tool_call_update", content: "no" }, { sessionUpdate: "tool_call", content: [null, 1, { type: "diff" }] }]) expect(() => log.observe(u)).not.toThrow();
    expect(() => log.summaryFor(null)).not.toThrow();
    expect(() => log.summaryFor({ content: [{ type: "diff", path: 5, newText: 7 }], rawInput: { command: 9 } })).not.toThrow();
  });
});

const baseSummary = (over: Partial<ApprovalSummary> = {}): ApprovalSummary => ({
  request: { kind: "files", files: [{ path: "src/a.ts", added: 12, removed: 3, created: false }], more: 0 },
  applied: { files: 2, added: 30, removed: 8, paths: ["src/a.ts", "src/b.ts"], more: 0 },
  test: { state: "ran", run: { status: "failed", runner: "vitest", passed: 41, failed: 2 }, stale: true },
  ...over,
});

describe("renderApprovalSummary", () => {
  it("one short fixed-shape text with counts and paths, marked as the agent's own report", () => {
    const text = renderApprovalSummary(baseSummary());
    expect(text).toContain("src/a.ts (+12 −3)");
    expect(text).toContain("files changed: 2 (+30 −8)");
    expect(text).toContain("vitest");
    expect(text).toContain("2 failed, 41 passed");
    expect(text).toMatch(/not run since the last change/i);
    expect(text).toMatch(/as reported by the agent/i);
    expect(text.length).toBeLessThanOrEqual(500);
  });
  it("new file, command, no preview, no tests, no applied edits", () => {
    expect(renderApprovalSummary(baseSummary({ request: { kind: "files", files: [{ path: "n.ts", added: 4, removed: 0, created: true }], more: 0 } }))).toMatch(/n\.ts \(new file/);
    expect(renderApprovalSummary(baseSummary({ request: { kind: "command", command: "pnpm test" } }))).toContain("pnpm test");
    expect(renderApprovalSummary(baseSummary({ request: { kind: "no-preview" } }))).toMatch(/no preview/i);
    const bare = renderApprovalSummary(baseSummary({ request: null, applied: { files: 0, added: 0, removed: 0, paths: [], more: 0 }, test: { state: "none" } }));
    expect(bare).toMatch(/no test/i);
    expect(bare).not.toMatch(/So far/);
  });
  it("test states: passed fresh, unknown status, none", () => {
    expect(renderApprovalSummary(baseSummary({ test: { state: "ran", run: { status: "passed", runner: "go" }, stale: false } }))).toMatch(/go.*passed|passed.*go/i);
    expect(renderApprovalSummary(baseSummary({ test: { state: "ran", run: { status: "unknown", runner: "go" }, stale: false } }))).toMatch(/unknown/i);
  });
  it("never longer than 500 characters, in every language, even at the worst case", () => {
    const worst = baseSummary({
      request: { kind: "files", files: Array.from({ length: 9 }, (_, i) => ({ path: `${"d".repeat(120)}/file${i}.ts`, added: 123456, removed: 654321, created: false })), more: 4 },
      applied: { files: 99999, added: 9999999, removed: 9999999, paths: [], more: 0 },
      test: { state: "ran", run: { status: "failed", runner: "pnpm test", passed: 99999, failed: 99999 }, stale: true },
    });
    for (const locale of ["en", "tr", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "id", "ko", "pl", "hi", "zh-Hans"]) {
      setLocale(locale);
      const text = renderApprovalSummary(worst);
      expect(text.length, locale).toBeLessThanOrEqual(500);
      expect(text, locale).not.toMatch(/\{\d\}/);
    }
  });
  it("every phrase exists in all 14 languages (no English leaks into a translated card)", () => {
    setLocale("en"); const english = renderApprovalSummary(baseSummary());
    for (const locale of ["tr", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "id", "ko", "pl", "hi", "zh-Hans"]) {
      setLocale(locale);
      const text = renderApprovalSummary(baseSummary());
      expect(text, locale).not.toBe(english);
      expect(text, locale).not.toMatch(/not run since|as reported by the agent|This request|So far/i);
    }
  });
  it("diff text and test output never reach the card", () => {
    const log = new TurnLog();
    log.observe(editCall("e1", "src/a.ts", "SECRET-OLD\n", "SECRET-NEW\n")); log.observe(done("e1"));
    log.observe(testCall("t1", "pnpm vitest run")); log.observe(done("t1", "Tests  1 passed (1)\nSECRET-TEST-OUTPUT"));
    const text = renderApprovalSummary(log.summaryFor({ kind: "edit", toolCallId: "e2", title: "Edit", content: [diff("src/b.ts", "SECRET-OLD2\n", "SECRET-NEW2\n")] }));
    expect(text).not.toMatch(/SECRET/);
  });
});
