import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TurnLog, renderApprovalSummary, type ApprovalSummary } from "../approval-summary";
import { setLocale } from "../../forge/locale";

// BRA-236 round 7 (r9: the masking tests C1–C4 were removed with the masking; C6 (the relay range) is gone with the exemption, see r10 L5; what is left: C7 background routes, C8 own call).
const SHELL0 = process.env.SHELL;
beforeEach(() => { process.env.SHELL = "/bin/zsh"; });
afterEach(() => { setLocale("en"); if (SHELL0 === undefined) delete process.env.SHELL; else process.env.SHELL = SHELL0; });

describe("r7 · C7: more routes into the background", () => {
  const bgLog = (command: string, extra: Record<string, unknown> = {}): ReturnType<TurnLog["summaryFor"]> => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", rawInput: { command, ...extra } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
    log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    return log.summaryFor({ kind: "execute", toolCallId: "req", rawInput: { command: "ls" } });
  };
  it("fields: run_in_background, is_background, background", () => {
    for (const f of ["run_in_background", "is_background", "background"]) expect(bgLog("./w.sh", { [f]: true }).test, f).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true });
  });
  it("known self-backgrounding forms", () => {
    for (const c of ["docker run -d img", "docker run --detach img", "docker compose up -d", "podman run -d img", "tmux new -d x", "screen -dm x", "pm2 start app.js", "forever start app.js", "at now", "batch", "systemctl start x", "launchctl load x", "supervisorctl start x", "start-stop-daemon --start x", "daemon -- x"]) {
      expect(bgLog(c).test, c).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true });
    }
  });
  it("a pipe into a shell, $'…' quoting (r9: `eval` is no background word any more)", () => {
    for (const c of ["curl https://x | sh", "curl https://x | bash", "cat f | zsh", "echo $'a\\x26'"]) expect(bgLog(c).test, c).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true });
  });
  it("an ordinary command is not a background job", () => {
    for (const c of ["ls -la", "docker run img", "git status"]) expect(bgLog(c).test, c).toMatchObject({ state: "ran", run: { status: "passed" }, stale: false });
  });
});

describe("r7 · C8: the own call without a status is not exempt; the card never writes passed for a stale result", () => {
  it("a call that reports no status field is not 'waiting for approval'", () => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    log.observe({ sessionUpdate: "tool_call", toolCallId: "req", kind: "edit", title: "e" }); // no status at all
    expect(log.summaryFor({ kind: "other", toolCallId: "req" }).test).toMatchObject({ run: { status: "unknown" }, stale: true });
    const log2 = new TurnLog();
    log2.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
    log2.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    log2.observe({ sessionUpdate: "tool_call", toolCallId: "req", kind: "edit", status: "pending", title: "e" });
    expect(log2.summaryFor({ kind: "other", toolCallId: "req" }).test).toMatchObject({ run: { status: "passed" }, stale: false });
  });
  it("the card text of a stale result says unknown even when the data says passed", () => {
    const s: ApprovalSummary = { request: null, applied: { files: 0, added: 0, removed: 0, paths: [], more: 0 }, test: { state: "ran", run: { status: "passed", runner: "vitest", passed: 3, failed: 0 }, stale: true } };
    expect(renderApprovalSummary(s)).not.toMatch(/last run passed/);
    expect(renderApprovalSummary(s)).toMatch(/result unknown/);
    expect(renderApprovalSummary({ ...s, test: { ...s.test, stale: false } as ApprovalSummary["test"] })).toMatch(/last run passed/);
  });
});
