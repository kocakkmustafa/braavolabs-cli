import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals, type ApprovalRelayBridge } from "../relay-approval";
import { redact } from "../../forge/relay-protocol";
import { t as tr } from "../../forge/locale";
import { approvalRows } from "../../forge/locale-approval";

// BRA-350: the five low findings left by BRA-339 (phone approval lines).

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

class FakeBridge implements ApprovalRelayBridge {
  requests: Array<{ actionId: string; kind: string; text: string }> = [];
  audits: string[] = [];
  getSessionId() { return "sess-1234567890"; }
  async emitApprovalRequest(actionId: string, kind: string, text: string) { this.requests.push({ actionId, kind, text }); }
  async emitAudit(text: string) { this.audits.push(text); }
}

function setup(timeoutMs = 400) {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync("/tmp/b350");
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store, { timeoutMs });
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  const ask = (req: { id: string; title: string; tool: string; paths: string[] }) => center.ask(agent, null, req);
  const pendingId = () => store.listApprovals(co.id)[0].id;
  return { store, bridge, relay, center, ask, pendingId };
}

const UNSHOWN = "Approve on your computer: the request could not be shown";
const ZW = ["​", "‌", "‍", "⁠", "﻿"];
const MARK = /\[\d+ characters hidden; see it on your computer\]$/;

describe("BRA-350 L1/L5: a request whose text cannot be built", () => {
  it("the phone gets exactly one fixed line, no card, the phone approve is refused (request stays pending), reject still works", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [Symbol("unreadable") as unknown as string] });
    const id = t.pendingId();
    expect(t.bridge.requests, "no card").toHaveLength(0);
    expect(t.bridge.audits).toEqual([UNSHOWN]);
    expect(tr(UNSHOWN)).toBe(UNSHOWN);
    expect(await t.relay.remote(id, "allow")).toBe("local-only");
    expect(t.store.getApproval(id)!.status).toBe("pending");
    expect(t.bridge.audits.some(a => a.startsWith("Approval refused: approve this on your computer"))).toBe(true);
    expect(await t.relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject" });
  });
  it("the fixed line exists in all 14 languages and survives the bridge filter unchanged", () => {
    const row = approvalRows.find(r => r[0] === UNSHOWN);
    expect(row).toBeDefined();
    expect(row).toHaveLength(14);
    for (const s of row!) { expect(redact(s)).toBe(s); expect(s.length).toBeLessThanOrEqual(200); }
  });
});

describe("BRA-350 L2: a phone reject never crashes on an unreadable request", () => {
  const shapes: Array<[string, (req: any) => void]> = [
    ["title missing", r => { delete r.title; }],
    ["title null", r => { r.title = null; }],
    ["paths missing", r => { delete r.paths; }],
    ["a path a symbol", r => { r.paths = [Symbol("x")]; }],
  ];
  for (const [name, mutate] of shapes) {
    it(`reject settles (${name})`, async () => {
      const t = setup();
      const req: any = { id: "t", title: "Fetch it", tool: "fetch", paths: [] };
      mutate(req);
      let answer: Promise<any>;
      try { answer = t.ask(req); } catch { return; } // refused before it was ever mirrored: nothing to reject
      await expect(t.relay.remote(t.pendingId(), "reject")).resolves.toBe("settled");
      expect(await answer).toMatchObject({ decision: "reject" });
    });
  }
  it("reject settles when the mirrored request turns unreadable after it was shown (title getter throws at decision time)", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
    const id = t.pendingId();
    const info = (t.relay as any).mirrored.get(id).info;
    Object.defineProperty(info, "title", { get() { throw new Error("unreadable"); } });
    await expect(t.relay.remote(id, "reject")).resolves.toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject" });
  });
  it("a reject whose approval is already gone is told to the phone, not thrown", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
    const id = t.pendingId();
    const info = (t.relay as any).mirrored.get(id).info;
    Object.defineProperty(info, "title", { get() { throw new Error("unreadable"); } });
    t.center.decide(id, "allow", "local");
    await answer;
    await expect(t.relay.remote(id, "reject")).resolves.toBe("unknown");
  });
});

describe("BRA-350 L3: a long part split by zero-width characters", () => {
  for (const z of ZW) {
    it(`U+${z.charCodeAt(0).toString(16).toUpperCase()} does not let a 40-character part through: hidden, no card, marker with the count`, async () => {
      const t = setup();
      const answer = t.ask({ id: "t", title: "Fetch https://x.test/" + "a".repeat(20) + z + "b".repeat(20), tool: "fetch", paths: [] });
      const id = t.pendingId();
      expect(t.bridge.requests).toHaveLength(0);
      expect(t.bridge.audits[0]).toMatch(MARK);
      expect(await t.relay.remote(id, "allow")).toBe("local-only");
      await t.relay.remote(id, "reject"); await answer;
    });
  }
  it("the bridge filter itself removes them before matching (a split secret is redacted)", () => {
    expect(redact("k " + "a".repeat(20) + "​" + "b".repeat(20) + " k")).toBe("k «redacted» k");
    expect(redact("short ​ text")).toBe("short  text");
  });
  it("a short text with a zero-width character is not hidden: still a card", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch a​b", tool: "fetch", paths: [] });
    expect(t.bridge.requests).toHaveLength(1);
    expect(await t.relay.remote(t.pendingId(), "allow")).toBe("settled");
    await answer;
  });
});

describe("BRA-350 L4: lines after a decision carry the hidden marker", () => {
  const longTitle = "Fetch https://example.com/" + "q".repeat(40);
  it("a phone reject line of a hidden request ends with the marker", async () => {
    const t = setup();
    const a = t.ask({ id: "t", title: longTitle, tool: "fetch", paths: [] });
    await t.relay.remote(t.pendingId(), "reject"); await a;
    expect(t.bridge.audits.at(-1)).toMatch(/^Rejected \(phone\): .*\[\d+ characters hidden; see it on your computer\]$/);
  });
  it("a local approve line and an expiry line of a hidden request end with the marker", async () => {
    const t = setup();
    const a = t.ask({ id: "t", title: longTitle, tool: "fetch", paths: [] });
    t.center.decide(t.pendingId(), "allow", "local"); await a;
    expect(t.bridge.audits.at(-1)).toMatch(/^Approved \(this computer\): .*\[\d+ characters hidden; see it on your computer\]$/);
    const t2 = setup(50);
    await t2.ask({ id: "t", title: longTitle, tool: "fetch", paths: [] });
    expect(t2.bridge.audits.at(-1)).toMatch(/^Expired and rejected automatically: .*\[\d+ characters hidden; see it on your computer\]$/);
  });
  it("a request that hides nothing: the line after the decision is exactly as before", async () => {
    const t = setup();
    const a = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
    await t.relay.remote(t.pendingId(), "reject"); await a;
    expect(t.bridge.audits.at(-1)).toBe("Rejected (phone): Fetch it");
  });
});
