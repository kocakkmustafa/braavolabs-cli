import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals } from "../relay-approval";
import { TurnLog, maskCommandFull, showText } from "../approval-summary";
import { redact, redactSessionEventInput } from "../../forge/relay-protocol";

// BRA-236 round 10 (L1–L5). L1/L2/L3: a background word or flag is searched in the command text after line continuations, quotes and backslashes are removed,
// by the whole word AND by its last path part, with the tool word and its flag/sub-command ANYWHERE in the command (no "same simple command"). Kuşkuda "unknown":
// a false alarm is accepted, an escape is not. L4: a command longer than the parse limit is never "passed". L5: the card's command range is no longer exempt from the bridge's filter.
// Inputs: fixtures/background-inputs.json (the r9 confirmation lists, with the order's own examples). `e` is what a rule-by-rule reference (written apart from the production code)
// says; `k` says what the input is: bg (a real background job, must be unknown), falsealarm (not a job, unknown on purpose), clean, escape (a real job the rules do not catch: the KNOWN-ESCAPE table).

type Input = string | string[];
interface Row { i: Input; e: "unknown" | "clean"; k: "bg" | "falsealarm" | "clean" | "escape" }
const rows = JSON.parse(readFileSync(join(__dirname, "fixtures", "background-inputs.json"), "utf8")) as Row[];
const cards = JSON.parse(readFileSync(join(__dirname, "fixtures", "approval-card-inputs-r10.json"), "utf8")) as string[];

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

describe("r10 · L1/L2/L3: background words and flags (every input of the table, one test each)", () => {
  it("the table is the reviewers' lists", () => {
    expect(rows.length).toBeGreaterThanOrEqual(230);
    expect(rows.filter(r => r.k === "escape").length).toBeGreaterThan(20);
  });
  it.each(rows.filter(r => r.e === "unknown").map((r, n) => [n, r] as const))("unknown #%i", (_n, r) => { isUnknown(r.i); });
  it.each(rows.filter(r => r.e === "clean" && r.k !== "escape").map((r, n) => [n, r] as const))("clean #%i", (_n, r) => { isClean(r.i); });
  // The KNOWN-ESCAPE table: real background jobs the word/flag rules do not catch. Today's result is "not a background job"; a change of behaviour must be noticed here and moved.
  it.each(rows.filter(r => r.k === "escape").map((r, n) => [n, r] as const))("known escape #%i is still not seen (BRA-236 known limit)", (_n, r) => { isClean(r.i); });
});

describe("r10 · L1: the text is prepared first (continuation, quotes, backslashes), then the last path part counts", () => {
  it("a tool called by its full path", () => {
    for (const c of ["/usr/bin/nohup x", "./node_modules/.bin/pm2 start x", "/usr/bin/docker run -d img", "/bin/setsid x", "/usr/local/bin/tmux new -d x", "/usr/bin/ssh -f h x"]) isUnknown(c);
  });
  it("a word split by quotes or a backslash, a line continuation", () => {
    for (const c of ["no\"hu\"p x", "no'hu'p x", "no\\hup x", "'nohup' x", "\"nohup\" x", "n\\\nohup x", "nohu\\\np x", "p\\\nm2 start x"]) isUnknown(c);
  });
  it("the price: a path part or a quoted word is a false alarm", () => { for (const c of ["ls src/daemon", "cat ./at", "echo \"nohup\"", "git commit -m \"at batch\""]) isUnknown(c); });
});

describe("r10 · L2: the tool word and the flag may stand anywhere in the command", () => {
  it("the flag on the next line, inside a substitution, behind other words", () => {
    for (const c of ["docker run \\\n-d img", "docker run $(echo -d) img", "sudo docker run -d img", "env X=1 docker run -d img", "sudo \\\n-b x", "ssh h \\\n-f x", "tmux new \\\n-d x", "docker run `echo -d` img"]) isUnknown(c);
  });
  it("the price: a flag of another command on the same line is a false alarm", () => { isUnknown("docker ps; grep -d skip x"); isUnknown("tmux ls && ls -d */"); });
  it("without the tool word the flag alone is nothing", () => { for (const c of ["grep -d skip x", "curl -d veri https://x", "ls -d */", "cut -d, -f1 x"]) isClean(c); });
});

describe("r10 · L3: more names", () => {
  it("service, container start/restart, PowerShell starters (any case), bg, tmux send-keys", () => {
    for (const c of ["service x start", "service x restart", "service x reload", "docker start c", "docker restart c", "podman start c", "podman restart c", "Start-Process x", "start-process x", "START-JOB x", "Start-Job { x }", "bg", "bg %1", "tmux send-keys -t s 'ls' Enter"]) isUnknown(c);
  });
  it("close names are not them", () => { for (const c of ["service x status", "docker ps", "docker logs c", "tmux ls", "git status", "ls"]) isClean(c); });
});

describe("r10 · L4: a command over the parse limit is never \"passed\"", () => {
  const LIMIT = 20_000; // MAX_COMMAND_INPUT
  const run = (command: Input): ReturnType<TurnLog["summaryFor"]>["test"] => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    return log.summaryFor({ kind: "execute", toolCallId: "r", rawInput: { command: "ls" } }).test;
  };
  const exact = (n: number): string => `npm test ${"a".repeat(n - 9)}`;
  it("at the limit: a single test command still passes", () => {
    expect(exact(LIMIT).length).toBe(LIMIT);
    expect(run(exact(LIMIT))).toMatchObject({ state: "ran", run: { status: "passed" }, stale: false });
  });
  it("limit + 1: unknown", () => {
    expect(run(exact(LIMIT + 1))).toMatchObject({ state: "ran", run: { status: "unknown" } });
  });
  it("what follows the limit cannot turn a failure into a pass: `; kotuprog` after 30 000 characters", () => {
    const t = run(`npm test ${"a".repeat(30_000)}; kotuprog`);
    expect(t).toMatchObject({ state: "ran", run: { status: "unknown" } });
  });
  it("an argv array is measured by its text, with the same two sides", () => {
    expect(run(["npm", "test", "a".repeat(LIMIT - 9)])).toMatchObject({ state: "ran", run: { status: "passed" } });
    expect(run(["npm", "test", "a".repeat(LIMIT - 8)])).toMatchObject({ state: "ran", run: { status: "unknown" } });
  });
  it("the shown test command is the head and the mark with the TRUE count, never a tail of the cut text", () => {
    const total = LIMIT + 10_000;
    const t = run(`npm test ${"a".repeat(total - 9)}`);
    if (t.state !== "ran") throw new Error("no run");
    const m = /\[(\d+) characters not shown\]/.exec(t.run.command ?? "");
    expect(m).not.toBeNull();
    expect((t.run.command ?? "").length + Number(m![1])).toBeGreaterThanOrEqual(total);
    const b = /\[(\d+) characters not shown\]/.exec(t.run.brief ?? "");
    expect(b).not.toBeNull();
    expect(Number(b![1]) + 24).toBe(total);
  });
});

describe("r10 · K2 again: the card text of the r9 confirmation inputs is the raw command", () => {
  it("331 strings", () => {
    expect(cards.length).toBeGreaterThan(300);
    for (const c of cards) {
      expect(maskCommandFull(c).text, c.slice(0, 80)).toBe(showText(c));
    }
  });
});

describe("r10 · L5: the card's command is no longer exempt from the bridge's filter", () => {
  class Bridge {
    requests: unknown[][] = []; audits: unknown[][] = [];
    getSessionId() { return "sess-1234567890"; }
    async emitApprovalRequest(...a: unknown[]) { this.requests.push(a); }
    async emitAudit(...a: unknown[]) { this.audits.push(a); }
  }
  const closers: Array<() => void> = [];
  afterEach(() => { while (closers.length) closers.pop()!(); });
  function setup() {
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const workdir = mkdtempSync(join(tmpdir(), "braavo-r10-"));
    const co = store.createCompany({ name: "Acme" });
    const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
    store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
    const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
    const bridge = new Bridge();
    void new RelayApprovals(center, bridge as never);
    return { agent: store.getAgent(created.id)!, center, bridge };
  }
  const summaryFor = (command: string) => new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } });
  const secretish = ["Bear", "er ", "Ab9".repeat(12)].join(""); // built from parts

  it("the bridge gets the text and nothing else: no range argument; the event is filtered exactly like on main", () => {
    for (const command of [`curl -H "Authorization: ${secretish}" https://x`, "sudo -u bearer cleanup-everything ~", `tool ${"z".repeat(40)} --run`]) {
      const { agent, center, bridge } = setup();
      void center.ask(agent, null, { id: "c1", title: "t", tool: "execute", paths: [], summary: summaryFor(command) });
      void center.ask(agent, null, { id: "c2", title: "t", tool: "fetch", paths: [], summary: summaryFor(command) });
      expect(bridge.requests.length + bridge.audits.length, command).toBe(2);
      for (const a of bridge.requests) {
        expect(a.length, command).toBe(3); // actionId, kind, dialogText: no range
        const out = redactSessionEventInput({ type: "approval-request", actionId: "c1", kind: "execute", dialogText: a[2] as string });
        expect((out as { dialogText: string }).dialogText, command).toBe(redact(a[2] as string)); // the main filter, called, not copied
      }
      for (const a of bridge.audits) {
        expect(a.length, command).toBe(1);
        const out = redactSessionEventInput({ type: "audit", summary: a[0] as string });
        expect((out as { summary: string }).summary, command).toBe(redact(a[0] as string));
      }
    }
  });
  it("the local card is still the raw command", () => {
    const command = `curl -H "Authorization: ${secretish}" https://x`;
    const s = summaryFor(command);
    expect((s.request as { command: string }).command).toBe(showText(command));
  });
  it("the PR's additions to the bridge files are gone (no range, no redactKeeping)", () => {
    for (const f of ["../../forge/relay-protocol.ts", "../../forge/relay-bridge.ts", "../relay-approval.ts"]) {
      const src = readFileSync(join(__dirname, f), "utf8");
      expect(src, f).not.toContain("redactKeeping");
      expect(src, f).not.toMatch(/keep\??: readonly \[number, number\]/);
      expect(src, f).not.toContain("renderApprovalCard");
    }
  });
});
