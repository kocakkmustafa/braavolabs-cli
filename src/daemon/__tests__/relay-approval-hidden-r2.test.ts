import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals, type ApprovalRelayBridge } from "../relay-approval";
import type { ApprovalSummary } from "../approval-summary";
import { SHORT_TMP } from "../../test-support/platform";

// BRA-339 r2: the two real gaps of the second review (what is decided on is the WHOLE card text, and the client rule, not only the server mirror)
// plus a test for each of the three escaped mutations that stay on the safe side (marker count/place, no wrong Allow button).

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

class FakeBridge implements ApprovalRelayBridge {
  requests: Array<{ actionId: string; kind: string; text: string }> = [];
  audits: string[] = [];
  getSessionId() { return "sess-1234567890"; }
  async emitApprovalRequest(actionId: string, kind: string, text: string) { this.requests.push({ actionId, kind, text }); }
  async emitAudit(text: string) { this.audits.push(text); }
}

function setup(agentName = "Codex") {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(SHORT_TMP, "b339r"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: agentName, role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store);
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  const ask = (req: { id: string; title: string; tool: string; paths: string[]; summary?: ApprovalSummary }) => center.ask(agent, null, req);
  const pendingId = () => store.listApprovals(co.id)[0].id;
  return { store, bridge, relay, ask, pendingId };
}

const NO_APPLIED = { files: 0, added: 0, removed: 0, paths: [] as string[], more: 0 };
const MARKER_ANY = /\[(\d+ )?characters hidden; see it on your computer\]$/;
const MARKER_NO_COUNT = "[characters hidden; see it on your computer]";
const rep = (n: number, c: string) => c.repeat(n);

/** The request is NOT shown as a card; the phone gets the audit line with a marker; a phone approve is refused; a phone reject works. */
async function expectPhoneApproveClosed(t: ReturnType<typeof setup>, req: Parameters<ReturnType<typeof setup>["ask"]>[0], marker?: string | RegExp) {
  const answer = t.ask(req);
  const id = t.pendingId();
  expect(t.bridge.requests, "no card with an Allow button").toHaveLength(0);
  expect(t.bridge.audits).toHaveLength(1);
  if (typeof marker === "string") expect(t.bridge.audits[0].endsWith(` ${marker}`)).toBe(true);
  else expect(t.bridge.audits[0]).toMatch(marker ?? MARKER_ANY);
  expect(await t.relay.remote(id, "allow")).toBe("local-only");
  expect(t.store.getApproval(id)!.status).toBe("pending");
  expect(await t.relay.remote(id, "reject")).toBe("settled");
  expect(await answer).toMatchObject({ decision: "reject" });
}

describe("r2 U1(a): what hides is anywhere in the card text, not only in the title and paths", () => {
  it("only the agent's name is long (title and paths clean, a kind a phone could approve): no card, audit line with a marker without a number, approve refused, reject works", async () => {
    await expectPhoneApproveClosed(setup(rep(40, "A")), { id: "t", title: "Fetch it", tool: "fetch", paths: [] }, MARKER_NO_COUNT);
  });
  it("only the summary has a long command token (a fetch with a clean title): no card, marker with the count, approve refused, reject works", async () => {
    const summary: ApprovalSummary = { request: { kind: "command", command: "cat " + rep(40, "k") }, applied: NO_APPLIED, test: { state: "none" } };
    await expectPhoneApproveClosed(setup(), { id: "t", title: "Fetch it", tool: "fetch", paths: [], summary }, /\[\d+ characters hidden; see it on your computer\]$/);
  });
  // (The card writes a file path of the summary at most 31 characters long with a visible `…`, and it does not write the applied paths at all, so only the command can hide something there.)
  it("control: the same requests with a short agent name and a short summary are shown as a card and approvable, text as before", async () => {
    const t = setup();
    const summary: ApprovalSummary = { request: { kind: "command", command: "cat ok" }, applied: NO_APPLIED, test: { state: "none" } };
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [], summary });
    expect(t.bridge.requests).toHaveLength(1);
    expect(t.bridge.audits).toHaveLength(0);
    expect(await t.relay.remote(t.pendingId(), "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow" });
  });
});

describe("r2 U1(b): a 32-character part with + / = in it is hidden by the bridge's own rule (the server mirror does not catch it)", () => {
  const withSigns = (n: number) => "aa+bb/cc=" + rep(n - 9, "d"); // 9 characters with + / =, then letters: n in all
  it("32 characters: no card, marker with 32, approve refused, reject works", async () => {
    await expectPhoneApproveClosed(setup(), { id: "t", title: withSigns(32) + " ok", tool: "fetch", paths: [] }, "[32 characters hidden; see it on your computer]");
  });
  it("31 characters: not hidden, a card, approvable", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: withSigns(31) + " ok", tool: "fetch", paths: [] });
    expect(t.bridge.requests).toHaveLength(1);
    expect(await t.relay.remote(t.pendingId(), "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow" });
  });
});

describe("r2 U2: the escaped mutations that stayed on the safe side", () => {
  it("(m9) a request whose phone text cannot be built at all: nothing is shown as a card, the phone approve is refused, reject works", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [Symbol("unreadable") as unknown as string] }); // joining a symbol throws while the text is built
    const id = t.pendingId();
    expect(t.bridge.requests, "no wrong Allow button").toHaveLength(0);
    expect(await t.relay.remote(id, "allow")).toBe("local-only");
    expect(await t.relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject" });
  });
  it("(m13) hidden only in the card form (agent name), a destructive kind: the audit line still carries a marker", async () => {
    const t = setup(rep(40, "B"));
    const answer = t.ask({ id: "t", title: "Delete the build folder", tool: "delete", paths: ["build"] });
    expect(t.bridge.audits).toHaveLength(1);
    expect(t.bridge.audits[0].endsWith(` ${MARKER_NO_COUNT}`)).toBe(true);
    await t.relay.remote(t.pendingId(), "reject"); await answer;
  });
  it("(m16) a path of exactly 500 characters (clipped upstream) with no long run: hidden, marker without a number; 499 is not hidden", async () => {
    const path = (n: number) => rep(Math.floor(n / 3), "ab ").concat(rep(n % 3, "a")); // no run of 3+; length n
    const hidden = setup();
    expect(path(500)).toHaveLength(500);
    await expectPhoneApproveClosed(hidden, { id: "t", title: "Read", tool: "read", paths: [path(500)] }, MARKER_NO_COUNT);
    const shown = setup();
    expect(path(499)).toHaveLength(499);
    const answer = shown.ask({ id: "t", title: "Read", tool: "read", paths: [path(499)] });
    expect(shown.bridge.requests).toHaveLength(1); // not hidden: still a card
    expect(await shown.relay.remote(shown.pendingId(), "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow" });
  });
});
