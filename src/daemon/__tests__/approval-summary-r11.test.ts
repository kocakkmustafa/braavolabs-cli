import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals } from "../relay-approval";
import { TurnLog, renderApprovalSummary, showText } from "../approval-summary";
import { redact, redactSessionEventInput } from "../../forge/relay-protocol";

// BRA-236 round 11 (N1–N4). N1: `< > { } ,` end a word. N2: words and last path parts are compared in lower case (macOS file systems ignore case); the single-letter flag
// sets (`-d`, `-b`, `-f`) stay case-SENSITIVE on the raw text (`ssh -F file`, `docker -D` are not background jobs). N3: the first word after `|` / `|&` (own or last path part) in a set of
// shells, and the word `eval`, mean "unknown". N4: a file path on the card is shown as it is (no `·` pieces). Fixtures: background-inputs-r11.json (the r10 confirmation's lists;
// `e` from a rule-by-rule reference written apart from the production code; `k` = bg / falsealarm / clean / escape = the KNOWN-ESCAPE table), background-harmless.json (45 harmless commands).

type Input = string | string[];
interface Row { i: Input; e: "unknown" | "clean"; k: "bg" | "falsealarm" | "clean" | "escape" }
const load = <T,>(f: string): T => JSON.parse(readFileSync(join(__dirname, "fixtures", f), "utf8")) as T;
const rows = load<Row[]>("background-inputs-r11.json");
const harmless = load<string[]>("background-harmless.json");

const verdictOf = (command: Input): ReturnType<TurnLog["summaryFor"]>["test"] => {
  const log = new TurnLog();
  log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", rawInput: { command } });
  log.observe({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
  log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
  log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
  return log.summaryFor({ kind: "execute", toolCallId: "req", rawInput: { command: "ls" } }).test;
};
const isUnknown = (c: Input): void => { expect(verdictOf(c), JSON.stringify(c)).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true }); };
const isClean = (c: Input): void => { expect(verdictOf(c), JSON.stringify(c)).toMatchObject({ state: "ran", run: { status: "passed" }, stale: false }); };

describe("r11 · N1/N2/N3 table (every input, one test each)", () => {
  it("the table holds the reviewer's lists", () => {
    expect(rows.length).toBeGreaterThanOrEqual(60);
    expect(rows.filter(r => r.k === "escape").length).toBeGreaterThanOrEqual(15);
  });
  it.each(rows.filter(r => r.e === "unknown").map((r, n) => [n, r] as const))("unknown #%i", (_n, r) => { isUnknown(r.i); });
  it.each(rows.filter(r => r.e === "clean" && r.k !== "escape").map((r, n) => [n, r] as const))("clean #%i", (_n, r) => { isClean(r.i); });
  // KNOWN-ESCAPE table (r11, N5): real background jobs no rule here sees. Today's result is "not a background job"; a change of behaviour fails here and the entry moves.
  it.each(rows.filter(r => r.k === "escape").map((r, n) => [n, r] as const))("known escape #%i is still not seen (BRA-236 known limit)", (_n, r) => { isClean(r.i); });
});

describe("r11 · N1: a redirection, a brace or a comma ends the word", () => {
  it("the order's examples", () => {
    for (const c of ["nohup>/dev/null sleep 9", "docker run -d>log img", "sudo -b>log x", "launchctl load<x y.plist", "{nohup,sleep} 9", "nohup</dev/null sleep 9", "Start-Job{x}"]) isUnknown(c);
  });
  it("`nohup 2>/dev/null x` stays unknown (it was before)", () => { isUnknown("nohup 2>/dev/null x"); });
});

describe("r11 · N2: lower case words, case-sensitive single-letter flags", () => {
  it("program names in any case", () => {
    for (const c of ["NOHUP x", "/usr/bin/NoHup x", "Docker run -d img", "SUDO -b x", "Pm2 start a", "Service x start", "TMUX new -d x", "Ssh -f h x", "DOCKER run --DETACH img", "Docker START c", "SYSTEMCTL Start x"]) isUnknown(c);
  });
  it("a single-letter flag is read as typed: `-F`, `-D`, `-B` are other flags", () => {
    for (const c of ["ssh -F cfg h x", "ssh -F dosya h ls", "docker -D ps", "sudo -B x", "tmux -D ls", "docker run -D img"]) isClean(c);
  });
});

describe("r11 · N3: a pipe into a shell (own name or last path part, any case) and `eval`", () => {
  it("a pipe into one of the shells", () => {
    for (const c of ["x | /bin/sh", "x | dash", "x | ksh", "x |& /usr/bin/zsh", "x | PWSH", "x | mksh", "x | ash", "x | fish", "x | csh", "x | tcsh", "x | powershell", "echo YQ== | base64 -d | /bin/sh", "base64 -d <<< YQ== | ksh"]) isUnknown(c);
  });
  it("`eval` is a word of the set (builds a command from text); its price is a false alarm", () => {
    isUnknown("echo YQ== | base64 -d | eval");
    isUnknown("eval \"$(echo YQ== | base64 -d)\"");
    isUnknown("eval \"$(ssh-agent)\"");
  });
  it("not shells: env, grep, wc, tee, head", () => { for (const c of ["x | grep sh", "ls | wc -l", "echo a | tee b", "cat f | head"]) isClean(c); });
});

describe("r11 · the harmless list", () => {
  it("at most 6 of the 45 harmless commands are \"unknown\" (r10: 3)", () => {
    expect(harmless.length).toBe(45);
    const unknown = harmless.filter(c => { const t = verdictOf(c); return t.state === "ran" && t.run.status === "unknown"; });
    expect(unknown.length, JSON.stringify(unknown)).toBeLessThanOrEqual(6);
  });
});

describe("r11 · N4: a file path is shown as it is", () => {
  const token = ["Ab9", "Xy7"].join("").repeat(7); // 42 characters, built from parts
  const path = `../${token}/x.ts`;
  const toolCall = { kind: "edit", toolCallId: "p", title: "t", locations: [{ path }], content: [{ type: "diff", path, oldText: "a\n", newText: "b\n" }] };
  it("(a) the local card shows a path with `..` and a 32+ character part raw, no middle dot", () => {
    const card = renderApprovalSummary(new TurnLog().summaryFor(toolCall));
    expect(card).toContain(`"${path}"`);
    expect(card).not.toContain("·");
    const named = renderApprovalSummary(new TurnLog().summaryFor({ ...toolCall, content: [{ type: "diff", path: `../../cfg/${token}.env`, oldText: "a\n", newText: "b\n" }], locations: [{ path: `../../cfg/${token}.env` }] }));
    expect(named).not.toContain("·");
    expect(named).toContain(token);
  });
  it("(b) the bridge event is the main filter's output and the whole part cannot be read in it", () => {
    const store = new DaemonStore(":memory:");
    try {
      const workdir = mkdtempSync(join(tmpdir(), "braavo-r11-"));
      const co = store.createCompany({ name: "Acme" });
      const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
      store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
      const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
      const sent: string[] = [];
      const bridge = { getSessionId: () => "sess-1234567890", emitApprovalRequest: async (_a: string, _k: string, text: string) => { sent.push(text); }, emitAudit: async (text: string) => { sent.push(text); } };
      void new RelayApprovals(center, bridge as never);
      void center.ask(store.getAgent(created.id)!, null, { id: "c1", title: "t", tool: "edit", paths: [path], summary: new TurnLog().summaryFor(toolCall) });
      expect(sent.length).toBe(1);
      const out = (redactSessionEventInput({ type: "audit", summary: sent[0] }) as { summary: string }).summary;
      expect(out).toBe(redact(sent[0]));
      expect(out.replace(/·/g, "")).not.toContain(token);
      expect(out).not.toContain(token.slice(0, 32));
    } finally { store.close(); }
  });
  it("the local card keeps the command and other text as before", () => { expect(showText("a·b")).toBe("a·b"); });
});
