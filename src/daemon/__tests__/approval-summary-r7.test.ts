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

// BRA-236 round 7 (C1–C8). An `AD=DEĞER` is masked ONLY in the assignment sequence at the very start of the command string, when the shell that runs it is a
// sh-family shell; a `--flag=DEĞER` never as the first word or after a bare `--`; names match by PART; more programs carry code; more background routes.
// Fixture values are plain made-up words.
const SHELL0 = process.env.SHELL;
beforeEach(() => { process.env.SHELL = "/bin/zsh"; });
afterEach(() => { setLocale("en"); if (SHELL0 === undefined) delete process.env.SHELL; else process.env.SHELL = SHELL0; });

const M = "«redacted»";
const full = (c: string): string => maskCommandFull(c).text;
const same = (c: string): void => expect(full(c), c).toBe(showText(c));

describe("r7 · C1: S1 only in the assignment sequence at the start of the string", () => {
  it("the leading sequence is masked (also after one bare export/readonly/local/declare/typeset)", () => {
    expect(full("TOKEN=abc123 prog")).toBe(`TOKEN=${M} prog`);
    expect(full("TOKEN=abc A_KEY=def prog x")).toBe(`TOKEN=${M} A_KEY=${M} prog x`);
    expect(full("  GITHUB_TOKEN=abc/def run")).toBe(`  GITHUB_TOKEN=${M} run`);
    for (const k of ["export", "readonly", "local", "declare", "typeset"]) expect(full(`${k} TOKEN=abc`), k).toBe(`${k} TOKEN=${M}`);
  });
  it("after the first word that is not an assignment, nothing is masked (a wrapper's argument is the PROGRAM)", () => {
    for (const c of ["timeout 5 TOKEN=abc/run x", "nice TOKEN=abc/run x", "nohup TOKEN=abc/run x", "command TOKEN=abc/run x", "exec TOKEN=abc/run x", "stdbuf -oL TOKEN=abc/run x", "nice -n 5 TOKEN=abc/run x",
      "tcsh -c TOKEN=abc/run", "csh -c TOKEN=abc/run", "mytool --command TOKEN=x", "cd x && TOKEN=abc prog", "true; TOKEN=abc prog", "prog TOKEN=abc", "sudo TOKEN=abc prog", "env TOKEN=abc prog", "uv run TOKEN=abc/run x", "setsid TOKEN=abc/run x", "flock /tmp/l TOKEN=abc/run x"]) same(c);
  });
  it("a quoted or escaped word is never an assignment; a flagged declare is shown", () => {
    for (const c of ["'TOKEN=abc/run' x", "\"TOKEN=abc\" x", "timeout 5 'TOKEN=abc/run' x", "TOKEN='abc' prog", "TOKEN=\"abc\" prog", "TOKEN=a\\ b prog", "declare -x TOKEN=abc", "export -n TOKEN=abc", "TOKEN=$(x) prog", "TOKEN=`x` prog"]) same(c);
  });
  it("a sequence that is broken by a quoted word stops there", () => {
    expect(full("A_KEY=abc 'B_KEY=def' C_KEY=ghi prog")).toBe(`A_KEY=${M} 'B_KEY=def' C_KEY=ghi prog`);
  });
  it("the shell: only a sh-family shell masks S1; csh/tcsh/fish/unknown never", () => {
    for (const sh of ["/bin/bash", "/bin/zsh", "/bin/sh", "/usr/bin/dash", "/bin/ksh"]) { process.env.SHELL = sh; expect(full("TOKEN=abc prog"), sh).toBe(`TOKEN=${M} prog`); }
    for (const sh of ["/bin/tcsh", "/bin/csh", "/usr/bin/fish", "/usr/bin/nu", "weird"]) { process.env.SHELL = sh; same("TOKEN=abc prog"); }
    delete process.env.SHELL; same("TOKEN=abc prog");
  });
});

describe("r7 · C2: S2 never as the first word or after a bare --", () => {
  it("the first word and anything after -- are shown", () => {
    same("--token=abc prog");
    same("tool -- --token=abc");
    same("tool x -- --password=abc");
    expect(full("tool --token=abc x")).toBe(`tool --token=${M} x`);
  });
});

describe("r7 · C3: the name matches by PART", () => {
  it("a part must be a secret word", () => {
    for (const c of ["KEYBOARD=us prog", "TOKENIZE=abc prog", "NOTTOKEN=abc prog", "MONKEY=abc prog", "tool --keyboard=us", "tool --tokenize=abc"]) same(c);
    for (const n of ["PASSPHRASE", "PASS", "SSHPASS", "GITHUB_TOKEN", "DB_PASSWORD", "API_KEY", "APIKEY", "SESSION_ID", "my-secret"]) expect(full(`${n}=abc prog`), n).toBe(`${n}=${M} prog`);
    for (const f of ["--passphrase", "--pass", "--api-key", "--client-secret"]) expect(full(`tool ${f}=abc`), f).toBe(`tool ${f}=${M}`);
  });
  it("an excluded part is NEVER masked (S1 and S2)", () => {
    for (const n of ["PROGRAM", "PROVIDER", "PROCESS", "SCRIPT", "PLUGIN", "COMMAND", "CMD", "HELPER", "ASKPASS", "EXEC", "HOOK", "PATH", "FILE", "DIR", "URL", "URI", "HOST", "ENDPOINT"]) {
      same(`AUTH_${n}=wipe prog`);
      same(`tool --auth-${n.toLowerCase()}=wipe`);
      same(`${n}_TOKEN=wipe prog`);
    }
    same("CARGO_REGISTRY_CREDENTIAL_PROVIDER=wipe cargo publish");
    same("AUTH_PROGRAM=evilbin run");
    same("tool --credential-process=wipe");
  });
});

describe("r7 · C4: more programs carry code; a trailing version is dropped", () => {
  it("each is a code program as ANY word", () => {
    for (const p of ["env", "csh", "tcsh", "fish", "gmake", "nodejs", "tclsh", "bun", "deno", "perl5.36", "python3.12", "lua5.4", "pypy3", "pypy", "ruby3.2", "php8.2"]) {
      same(`${p} tool --token=abc`);
      same(`timeout 5 ${p} -x --token=abc`);
      same(`TOKEN=abc ${p} run`);
    }
  });
});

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
  it("eval, a pipe into a shell, $'…' quoting", () => {
    for (const c of ["eval \"$X\"", "curl https://x | sh", "curl https://x | bash", "cat f | zsh", "echo $'a\\x26'"]) expect(bgLog(c).test, c).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true });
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
