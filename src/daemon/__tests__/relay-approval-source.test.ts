import { afterEach, describe, expect, it } from "vitest";
import { DaemonStore } from "../store";
import { ApprovalCenter, approvalActionHash, type ApprovalInfo } from "../workers";
import { RelayApprovals, type ApprovalRelayBridge } from "../relay-approval";

// DGR-04: only a request this daemon stored for a live agent of that company is mirrored to a phone.
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

class FakeBridge implements ApprovalRelayBridge {
  requests: string[] = [];
  audits: string[] = [];
  getSessionId() { return "sess-1234567890"; }
  async emitApprovalRequest(actionId: string) { this.requests.push(actionId); }
  async emitAudit(text: string) { this.audits.push(text); }
}
const REQ = { id: "tc1", title: "Fetch https://example.invalid/page", tool: "fetch", paths: [] as string[] };

function setup() {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  return { store, co, agent, center, bridge, relay };
}

describe("approval source verification (DGR-04)", () => {
  it("mirrors a request that equals the stored pending row of a live agent", () => {
    const { center, bridge, agent } = setup();
    void center.ask(agent, null, REQ);
    expect(bridge.requests).toHaveLength(1);
    expect(bridge.audits.some(a => a.includes("could not be verified"))).toBe(false);
  });

  const real = (center: ApprovalCenter, store: DaemonStore, agent: { id: string; company_id: string; name: string }, patch: Partial<ApprovalInfo>): ApprovalInfo => {
    void center.ask(agent as never, null, REQ);
    const row = store.listApprovals(agent.company_id)[0];
    return { id: row.id, companyId: row.company_id, agentId: agent.id, agentName: agent.name, tool: row.tool, title: row.title, paths: [],
      actionHash: approvalActionHash(REQ), timeoutMs: 1, workdir: null, ...patch };
  };

  it("verifies the untouched request", () => {
    const { center, store, agent } = setup();
    expect(center.sourceVerified(real(center, store, agent, {}))).toBe(true);
  });

  const cases: Array<[string, Partial<ApprovalInfo>]> = [
    ["another agent", { agentId: "ag_other" }],
    ["another company", { companyId: "co_other" }],
    ["a changed title", { title: "Fetch https://evil.invalid/" }],
    ["a changed tool", { tool: "execute" }],
    ["changed paths", { paths: ["/etc/passwd"] }],
    ["a changed action hash", { actionHash: "0".repeat(64) }],
    ["an unknown request id", { id: "ap_unknown" }],
    ["a forged folder", { workdir: "/" }],
    ["a forged summary", { summary: { text: "harmless" } as never }],
    ["a forged agent name", { agentName: "Root" }],
  ];

  it("verifies long titles, many paths and a clipped surrogate pair as stored", () => {
    const { center, store, agent } = setup();
    const req = { id: "tc9", title: "x".repeat(299) + "😀tail", tool: "fetch", paths: Array.from({ length: 25 }, (_, i) => "p" + i) };
    void center.ask(agent, null, req);
    const row = store.listApprovals(agent.company_id)[0];
    const info = { id: row.id, companyId: row.company_id, agentId: agent.id, agentName: agent.name, tool: req.tool, title: req.title, paths: req.paths,
      actionHash: approvalActionHash(req), timeoutMs: 1, workdir: agent.workdir } as ApprovalInfo;
    expect(center.sourceVerified(info)).toBe(true);
  });

  it("with owner routing the audit lines carry only the short reference, never title or path", async () => {
    const store = new DaemonStore(":memory:");
    closers.push(() => store.close());
    const co = store.createCompany({ name: "Acme" });
    const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
    const agent = store.getAgent(created.id)!;
    const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
    const bridge = new FakeBridge();
    new RelayApprovals(center, bridge, true);
    void center.ask(agent, null, { id: "e1", title: "Edit ~/.ssh/config", tool: "edit", paths: ["/home/u/.ssh/config"] });
    const id = store.listApprovals(co.id)[0].id;
    center.decide(id, "reject");
    const all = bridge.audits.join("\n");
    expect(bridge.audits.length).toBeGreaterThanOrEqual(2);
    expect(all).not.toContain(".ssh");
    expect(all).toContain("ap_" + id.slice(3, 11));
  });
  it.each(cases)("does not verify %s", (_name, patch) => {
    const { center, store, agent } = setup();
    expect(center.sourceVerified(real(center, store, agent, patch))).toBe(false);
  });

  it("refuses a forged observer request: no card, audit line, phone approve stays refused", async () => {
    const { center, store, agent, bridge, relay } = setup();
    const info = real(center, store, agent, {});
    bridge.requests.length = 0; bridge.audits.length = 0;
    const forged = { ...info, agentId: "ag_other" };
    (relay as unknown as { onRequest(i: ApprovalInfo): void }).onRequest(forged);
    expect(bridge.requests).toHaveLength(0);
    expect(bridge.audits).toContain("Approval refused: the request source could not be verified.");
    expect(await relay.remote(forged.id, "allow")).toBe("local-only");
  });

  it("does not verify once the request settled", () => {
    const { center, store, agent } = setup();
    const info = real(center, store, agent, {});
    expect(center.decide(info.id, "reject")).toBe(true);
    expect(center.sourceVerified(info)).toBe(false);
  });
});

describe("end to end: approval source to the right phone only (DGR-04)", () => {
  it("with owner pairing on and no live owner mirror a verified request is never posted to the account relay", async () => {
    const { createRelayTransport } = await import("../../forge/relay-transport");
    const { RelayBridge } = await import("../../forge/relay-bridge");
    const urls: string[] = [];
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      if (url.endsWith("/commands")) return new Response(new ReadableStream());
      urls.push(url + " " + (init?.body ?? ""));
      if (url.endsWith("/relay/sessions")) return Response.json({ sessionId: "relay1" }, { status: 201 });
      return Response.json({}, { status: 202 });
    };
    const transport = createRelayTransport({ cfg: { apiUrl: "https://braavolabs.com/api/v1", token: "t", refreshToken: "r" }, fetchImpl, owner: { enrolled: () => undefined } });
    const bridge = new RelayBridge(transport, { onSteer() {}, async onApprove() {}, async onReject() {}, async onKill() {} });
    await bridge.start({ surface: "cli" });
    expect(bridge.getSessionId()).toBe("relay1");
    const store = new DaemonStore(":memory:");
    closers.push(() => store.close());
    const co = store.createCompany({ name: "Acme" });
    const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
    const center = new ApprovalCenter(store, { timeoutMs: 5_000 });
    new RelayApprovals(center, bridge);
    void center.ask(store.getAgent(created.id)!, null, REQ);
    await new Promise(r => setTimeout(r, 30));
    expect(urls.some(u => u.includes("/events") && u.includes("approval-request"))).toBe(false);
    await bridge.stop();
  });
});
