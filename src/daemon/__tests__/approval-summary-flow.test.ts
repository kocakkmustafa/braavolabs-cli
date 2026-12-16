import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { runWorkerTurn, type PermissionRequest } from "../acp";
import { ApprovalCenter, approvalActionHash } from "../workers";
import { RelayApprovals, type ApprovalRelayBridge } from "../relay-approval";
import type { ApprovalSummary } from "../approval-summary";
import { setLocale } from "../../forge/locale";

// BRA-236 phase 1, end to end: a scripted coding agent edits, runs the tests, then asks to edit again; the question carries
// the summary, the card shows it, the stored row keeps it, and the decision hash does not depend on it.
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); setLocale("en"); });

const diff = (path: string, oldText: string | null, newText: string) => ({ type: "diff", path, oldText, newText });

/** An agent that sends `script` (session/update messages), then asks `ask`, then ends the turn. */
function scriptedAgent(script: object[], ask: object) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: undefined, exitCode: null as number | null, kill: () => true });
  const send = (m: object) => child.stdout.write(`${JSON.stringify(m)}\n`);
  let buf = "";
  child.stdin.on("data", (c: Buffer) => {
    buf += c.toString(); let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
      else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s" } });
      else if (m.method === "session/prompt") {
        for (const u of script) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: u } });
        send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s", toolCall: ask, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
        setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }), 80);
      }
    }
  });
  return child;
}

const SCRIPT = [
  { sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit src/a.ts", kind: "edit", status: "pending", content: [diff("src/a.ts", "a\n", "a\nb\nc\n")] },
  { sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed" },
  { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run tests", kind: "execute", status: "pending", rawInput: { command: "pnpm vitest run" } },
  { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Tests  2 failed | 41 passed (43)\nDIFF-OR-OUTPUT-TEXT" } }] },
  { sessionUpdate: "tool_call", toolCallId: "e2", title: "Edit src/b.ts", kind: "edit", status: "pending", content: [diff("src/b.ts", "x\ny\n", "x\nY\nz\n")] },
  { sessionUpdate: "tool_call_update", toolCallId: "e2", status: "completed" },
];
const ASK = { toolCallId: "e3", title: "Edit src/c.ts", kind: "edit", locations: [{ path: "src/c.ts" }], content: [diff("src/c.ts", null, "n1\nn2\n")] };

async function turnRequest(script = SCRIPT, ask: object = ASK, capture?: (command: unknown) => void): Promise<PermissionRequest> {
  const dir = mkdtempSync(join(tmpdir(), "braavo-sum-"));
  let seen: PermissionRequest | undefined;
  await runWorkerTurn({ command: "x", args: [], cwd: dir, prompt: "p", policy: "ask", onEvent: () => {}, ask: async (req, command) => { capture?.(command); seen = req; return { decision: "allow", by: "user" }; }, spawnImpl: () => scriptedAgent(script, ask) as never });
  return seen!;
}

class FakeBridge implements ApprovalRelayBridge {
  requests: Array<{ actionId: string; kind: string; text: string }> = []; audits: string[] = [];
  getSessionId() { return "sess-1234567890"; }
  async emitApprovalRequest(actionId: string, kind: string, text: string) { this.requests.push({ actionId, kind, text }); }
  async emitAudit(text: string) { this.audits.push(text); }
}

function setup() {
  const store = new DaemonStore(":memory:"); closers.push(() => store.close());
  const workdir = mkdtempSync(join(tmpdir(), "braavo-sum-wd-"));
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  return { store, co, agent, center, bridge, relay };
}

describe("approval summary, end to end (BRA-236 phase 1)", () => {
  it.each([
    { command: "x".repeat(500) + " middle-program " + "y".repeat(500) },
    { command: ["some program", "", "x".repeat(500), "middle-program", "y".repeat(500)] },
  ])("keeps the full command separate from the summary and observer payload", async ({ command }) => {
    let captured: unknown;
    const req = await turnRequest([], { toolCallId: "cmd", title: "short title", kind: "execute", rawInput: { command } }, c => { captured = c; });
    expect(captured).toEqual(command);
    expect(JSON.stringify(req)).not.toContain("middle-program");
    const { store, co, agent, center, bridge } = setup();
    const seen: unknown[] = [];
    center.observe({ onRequest: info => seen.push(info), onSettled: info => seen.push(info) });
    const answer = center.ask(agent, null, req, command);
    const [row] = store.listApprovals(co.id);
    expect(center.pendingCommand(row.id)).toEqual(command);
    center.cancelAll();
    await answer;
    expect(center.pendingCommand(row.id)).toBeUndefined();
    expect(JSON.stringify([seen, bridge.requests, bridge.audits, row])).not.toContain("middle-program");
  });

  it.each([["run", 3], [], null, 17, ""].map(command => ({ command })))("never invents a command from malformed input %j", async ({ command }) => {
    let captured: unknown;
    await turnRequest([], { toolCallId: "cmd", title: "irrelevant", kind: "execute", rawInput: { command } }, c => { captured = c; });
    expect(captured).toBeUndefined();
  });

  it("does not retain an inspectable command if recording the request fails", () => {
    const { store, co, agent, center } = setup();
    const request = { id: "no-log", title: "title", tool: "execute", paths: [] };
    vi.spyOn(store, "activity").mockImplementationOnce(() => { throw new Error("activity unavailable"); });
    expect(() => center.ask(agent, null, request, "private command")).toThrow("activity unavailable");
    const [row] = store.listApprovals(co.id);
    expect(center.pendingCommand(row.id)).toBeUndefined();
    expect(center.isPending(row.id)).toBe(false);
    expect(row.status).toBe("expired");
  });

  it("the permission question carries this request's counts, the edits already applied and the last test run", async () => {
    const req = await turnRequest();
    expect(req.summary).toBeDefined();
    expect(req.summary!.request).toEqual({ kind: "files", files: [{ path: "src/c.ts", added: 2, removed: 0, created: true }], more: 0 });
    expect(req.summary!.applied).toMatchObject({ files: 2, added: 2 + 2, removed: 0 + 1, paths: ["src/a.ts", "src/b.ts"] });
    // e1 +2, e2: x,y → x,Y,z = +2 −1; the test ran BEFORE the second edit, so it is stale
    expect(req.summary!.test).toMatchObject({ state: "ran", run: { status: "failed", runner: "vitest", passed: 41, failed: 2 }, stale: true });
    expect(JSON.stringify(req.summary)).not.toContain("DIFF-OR-OUTPUT-TEXT");
  });

  it("an agent that sends no diff and no tool history: no preview, no test seen, nothing invented", async () => {
    const req = await turnRequest([], { toolCallId: "e1", title: "Edit src/a.ts", kind: "edit", locations: [{ path: "src/a.ts" }] });
    expect(req.summary).toEqual({ request: { kind: "no-preview" }, applied: { files: 0, added: 0, removed: 0, paths: [], more: 0 }, test: { state: "none" } });
  });

  it("the decision hash does not depend on the summary (the summary is the agent's word, the hash is the action)", async () => {
    const req = await turnRequest();
    const { summary, ...bare } = req;
    expect(summary).toBeDefined();
    expect(approvalActionHash(req)).toBe(approvalActionHash(bare));
    expect(approvalActionHash({ ...req, summary: { ...summary!, applied: { ...summary!.applied, files: 99 } } })).toBe(approvalActionHash(req));
  });

  it("the center keeps the summary on the row and in the observer's info; the card and the 'approve on your computer' line carry it", async () => {
    const { store, co, agent, center, bridge } = setup();
    const summary: ApprovalSummary = {
      request: { kind: "files", files: [{ path: "src/a.ts", added: 12, removed: 3, created: false }], more: 0 },
      applied: { files: 2, added: 30, removed: 8, paths: ["src/a.ts", "src/b.ts"], more: 0 },
      test: { state: "ran", run: { status: "failed", runner: "vitest", passed: 41, failed: 2 }, stale: true },
    };
    // a harmless kind reaches the phone as a card (fetch names no path) …
    void center.ask(agent, null, { id: "c1", title: "GET https://example.com", tool: "fetch", paths: [], summary });
    expect(bridge.requests[0].text).toContain("Codex asks to use fetch");
    expect(bridge.requests[0].text).toContain("\"src/a.ts\" (+12 −3)");
    expect(bridge.requests[0].text).toContain("As reported by the agent.");
    expect(bridge.requests[0].text.length).toBeLessThan(1_200);
    // … an edit is "approve on your computer": that audit line carries it too
    void center.ask(agent, null, { id: "c2", title: "Edit src/a.ts", tool: "edit", paths: ["src/a.ts"], summary });
    expect(bridge.audits.at(-1)).toContain("Approve on your computer");
    expect(bridge.audits.at(-1)).toContain("files changed: 2 (+30 −8)");
    const row = store.listApprovals(co.id).find(a => a.title === "Edit src/a.ts")!;
    expect(JSON.parse(row.summary!)).toEqual(summary);
    center.cancelAll();
  });

  it("no summary (an older request, or a worker engine that sent nothing): the card and the stored row are exactly as before", () => {
    const { store, co, agent, center, bridge } = setup();
    void center.ask(agent, null, { id: "c1", title: "GET https://example.com", tool: "fetch", paths: [] });
    expect(bridge.requests[0].text).toBe("Codex asks to use fetch: GET https://example.com. It is rejected automatically in 1 min.");
    expect(store.listApprovals(co.id)[0].summary).toBeNull();
    center.cancelAll();
  });

  it("a broken summary never stops the question from being asked", () => {
    const { center, agent, bridge } = setup();
    void center.ask(agent, null, { id: "c1", title: "GET https://example.com", tool: "fetch", paths: [], summary: { request: 5, applied: null, test: "x" } as never });
    expect(bridge.requests).toHaveLength(1);
    center.cancelAll();
  });
});
