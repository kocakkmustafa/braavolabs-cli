import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals, type ApprovalRelayBridge } from "../relay-approval";
import { TurnLog, maskCommandDetail, maskCommandFull, renderApprovalSummary, showText, type ApprovalSummary } from "../approval-summary";
import { redactKeeping } from "../../forge/relay-protocol";
import { setLocale } from "../../forge/locale";

// BRA-236 round 7 (r9: the masking tests C1–C4 were removed with the masking; what is left: C6 relay range, C7 background routes, C8 own call).
const SHELL0 = process.env.SHELL;
beforeEach(() => { process.env.SHELL = "/bin/zsh"; });
afterEach(() => { setLocale("en"); if (SHELL0 === undefined) delete process.env.SHELL; else process.env.SHELL = SHELL0; });

describe("r7 · C6: the relay really receives the command range", () => {
  class Bridge implements ApprovalRelayBridge {
    requests: Array<{ text: string; keep?: readonly [number, number] }> = []; audits: Array<{ text: string; keep?: readonly [number, number] }> = [];
    getSessionId() { return "sess-1234567890"; }
    async emitApprovalRequest(_a: string, _k: string, text: string, keep?: readonly [number, number]) { this.requests.push({ text, keep }); }
    async emitAudit(text: string, keep?: readonly [number, number]) { this.audits.push({ text, keep }); }
  }
  const closers: Array<() => void> = [];
  afterEach(() => { while (closers.length) closers.pop()!(); });
  function setup() {
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const workdir = mkdtempSync(join(tmpdir(), "braavo-r7-"));
    const co = store.createCompany({ name: "Acme" });
    const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
    store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
    const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
    const bridge = new Bridge();
    void new RelayApprovals(center, bridge);
    return { agent: store.getAgent(created.id)!, center, bridge };
  }
  const summaryFor = (command: string): ApprovalSummary => new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } });
  it("audit line and phone card: the range is passed, is exact, and survives the relay's pass byte for byte", () => {
    const parts = ["sk-" + "x".repeat(24), "z".repeat(40)];
    for (const command of ["sudo -u bearer cleanup-everything ~", `ssh bearer wipe-all ${parts.join(" ")}`, "echo hi"]) {
      const { agent, center, bridge } = setup();
      void center.ask(agent, null, { id: "c1", title: "t", tool: "execute", paths: [], summary: summaryFor(command) });
      void center.ask(agent, null, { id: "c2", title: "t", tool: "fetch", paths: [], summary: summaryFor(command) });
      const seen = [...bridge.audits, ...bridge.requests];
      expect(seen.length, command).toBe(2);
      for (const { text, keep } of seen) {
        expect(keep, command).toBeDefined(); // a bridge call without the range would let the relay redact the command again
        const shown = maskCommandDetail(command).text;
        expect(text.slice(keep![0], keep![1]), command).toBe(shown); // one character off is red
        expect(redactKeeping(text, keep).includes(shown), command).toBe(true);
      }
    }
  });
});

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
