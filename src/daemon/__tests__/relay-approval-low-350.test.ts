import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals, remoteClass, type ApprovalRelayBridge } from "../relay-approval";
import { redact } from "../../forge/relay-protocol";
import { t as tr, setLocale } from "../../forge/locale";
import { hiddenOf } from "../approval-hidden";
import { approvalRows } from "../../forge/locale-approval";
import { SHORT_TMP } from "../../test-support/platform";

// BRA-350: the five low findings left by BRA-339 (phone approval lines).

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); setLocale("en"); });

class FakeBridge implements ApprovalRelayBridge {
  requests: Array<{ actionId: string; kind: string; text: string }> = [];
  audits: string[] = [];
  onSession: () => void = () => {};
  getSessionId() { this.onSession(); return "sess-1234567890"; }
  async emitApprovalRequest(actionId: string, kind: string, text: string) { this.requests.push({ actionId, kind, text }); }
  async emitAudit(text: string) { this.audits.push(text); }
}

function setup() {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(SHORT_TMP, "b350"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store);
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  const ask = (req: { id: string; title: string; tool: string; paths: string[] }) => center.ask(agent, null, req);
  const pendingId = () => store.listApprovals(co.id)[0].id;
  const mirroredInfo = (id: string) => (relay as any).mirrored.get(id).info;
  return { store, bridge, relay, center, ask, pendingId, mirroredInfo, workdir };
}

const UNSHOWN = "Approve on your computer: the request could not be shown";
// One representative of each invisible class: soft hyphen, mongolian vowel separator, zero-width space/non-joiner/joiner, LRM, word joiner,
// invisible operators, bidi isolate / override, byte order mark, variation selector, tag character.
const INVISIBLE = ["⁨", "⁩", "­", "᠎", "​", "‌", "‍", "‎", "⁠", "⁡", "⁦", "‮", "﻿", "️", "\u{E0041}"];
const MARK = /\[\d+ characters hidden; see it on your computer\]$/;
const hex = (s: string) => "U+" + s.codePointAt(0)!.toString(16).toUpperCase();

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
  it("a kind a phone COULD approve (fetch, no path) whose text cannot be built: same fixed line, no card, approve refused, reject works", async () => {
    const t = setup();
    expect(remoteClass({ tool: "fetch", paths: [], workdir: t.workdir })).toEqual({ remote: true });
    // The path list is readable (empty) when the kind is classified and unreadable when the relay builds the phone text.
    let armed = false; let reads = 0;
    t.bridge.onSession = () => { armed = true; };
    const paths = new Proxy([] as string[], { get(target, prop) {
      if (prop === "length" && armed) { if (reads++ >= 1) throw new Error("unreadable"); return 0; }
      return Reflect.get(target, prop);
    } });
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths });
    const id = t.pendingId();
    expect(t.bridge.requests, "no card").toHaveLength(0);
    expect(t.bridge.audits).toEqual([UNSHOWN]);
    expect(await t.relay.remote(id, "allow")).toBe("local-only");
    expect(t.store.getApproval(id)!.status).toBe("pending");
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

describe("BRA-350 L2: a phone reject never crashes on a request that turns unreadable after it was registered", () => {
  // `ask` itself refuses a missing title or paths at registration; these shapes are what the mirrored request can become afterwards.
  const shapes: Array<[string, (info: any) => void]> = [
    ["title undefined", i => { i.title = undefined; }],
    ["title null", i => { i.title = null; }],
    ["paths undefined", i => { i.paths = undefined; }],
    ["a path a symbol", i => { i.paths = [Symbol("x")]; }],
    ["title getter throws", i => { Object.defineProperty(i, "title", { get() { throw new Error("unreadable"); } }); }],
    ["agent name getter throws", i => { Object.defineProperty(i, "agentName", { get() { throw new Error("unreadable"); } }); }],
  ];
  for (const [name, mutate] of shapes) {
    it(`reject settles (${name})`, async () => {
      const t = setup();
      const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
      const id = t.pendingId();
      mutate(t.mirroredInfo(id));
      await expect(t.relay.remote(id, "reject")).resolves.toBe("settled");
      expect(await answer).toMatchObject({ decision: "reject" });
    });
  }
  it("a reject whose approval is already gone is told to the phone, not thrown", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
    const id = t.pendingId();
    Object.defineProperty(t.mirroredInfo(id), "title", { get() { throw new Error("unreadable"); } });
    t.center.decide(id, "allow", "local");
    await answer;
    await expect(t.relay.remote(id, "reject")).resolves.toBe("unknown");
  });
});

describe("BRA-350 L3: invisible characters", () => {
  for (const z of INVISIBLE) {
    it(`${hex(z)} does not let a 40-character part through: hidden, no card, marker with the count`, async () => {
      const t = setup();
      const answer = t.ask({ id: "t", title: "Fetch https://x.test/" + "a".repeat(20) + z + "b".repeat(20), tool: "fetch", paths: [] });
      const id = t.pendingId();
      expect(t.bridge.requests).toHaveLength(0);
      expect(t.bridge.audits[0]).toMatch(MARK);
      expect(await t.relay.remote(id, "allow")).toBe("local-only");
      await t.relay.remote(id, "reject"); await answer;
    });
    it(`${hex(z)} is removed by the bridge filter before matching`, () => {
      expect(redact("k " + "a".repeat(20) + z + "b".repeat(20) + " k")).toBe("k «redacted» k");
      expect(redact("short " + z + "text")).toBe("short " + z + "text"); // nothing to redact: the text is not touched
    });
    it(`${hex(z)} in a SHORT text: the filter removes something the user cannot see, so it is hidden and cannot be approved from the phone (reject works)`, async () => {
      const t = setup();
      const answer = t.ask({ id: "t", title: "Fetch a" + z + "b", tool: "fetch", paths: [] });
      const id = t.pendingId();
      expect(t.bridge.requests, "no card").toHaveLength(0);
      expect(t.bridge.audits[0]).toMatch(MARK);
      expect(await t.relay.remote(id, "allow")).toBe("local-only");
      expect(await t.relay.remote(id, "reject")).toBe("settled");
      expect(await answer).toMatchObject({ decision: "reject" });
    });
  }
  const FSI = "⁨", PDI = "⁩";
  const FROM_THE_REQUEST = [
    "Fetch a" + FSI + "b",
    "Fetch x" + PDI + PDI + "y",
    "Fetch https://good.test/" + FSI + "א /evil.example" + PDI + " ok", // an RTL letter reorders what is seen
    "Fetch an unclosed" + FSI + " isolate",
  ];
  for (const title of FROM_THE_REQUEST) {
    it(`isolate marks that come from the request are hidden (${JSON.stringify(title)}): no card, phone approve refused, reject works`, async () => {
      for (const loc of ["en", "ar"] as const) {
        setLocale(loc);
        const t = setup();
        const answer = t.ask({ id: "t", title, tool: "fetch", paths: [] });
        const id = t.pendingId();
        expect(t.bridge.requests, "no card").toHaveLength(0);
        expect(t.bridge.audits[0]).toMatch(/\]$/);
        expect(await t.relay.remote(id, "allow")).toBe("local-only");
        expect(await t.relay.remote(id, "reject")).toBe("settled");
        expect(await answer).toMatchObject({ decision: "reject" });
      }
    });
  }
  it("isolate marks in a path or in the agent's report of the change are hidden too", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
    const id = t.pendingId();
    expect(t.bridge.requests).toHaveLength(1); // plain: a card
    const info = { ...t.mirroredInfo(id) };
    expect(hiddenOf(info).hidden).toBe(false);
    await t.relay.remote(id, "reject"); await answer;
    expect(hiddenOf({ ...info, paths: ["a" + FSI + "b"] }).hidden).toBe(true);
    expect(hiddenOf({ ...info, agentName: "A" + PDI + "B" }).hidden).toBe(true);
  });
  it("the Arabic locale's own isolate marks do not make a plain request hidden: a card, approvable", async () => {
    setLocale("ar");
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch ab", tool: "fetch", paths: [] });
    expect(t.bridge.requests).toHaveLength(1);
    expect(t.bridge.requests[0].text).toContain(FSI); // the locale did wrap the arguments
    expect(await t.relay.remote(t.pendingId(), "allow")).toBe("settled");
    await answer;
  });
  it("text without any invisible character is unchanged: still a card, approvable", async () => {
    const t = setup();
    const answer = t.ask({ id: "t", title: "Fetch ab", tool: "fetch", paths: [] });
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
  it("a local approve line and the line of an ended question of a hidden request end with the marker", async () => {
    const t = setup();
    const a = t.ask({ id: "t", title: longTitle, tool: "fetch", paths: [] });
    t.center.decide(t.pendingId(), "allow", "local"); await a;
    expect(t.bridge.audits.at(-1)).toMatch(/^Approved \(this computer\): .*\[\d+ characters hidden; see it on your computer\]$/);
    const t2 = setup();
    const ended = t2.ask({ id: "t", title: longTitle, tool: "fetch", paths: [] });
    t2.center.end(); await ended;
    expect(t2.bridge.audits.at(-1)).toMatch(/^The computer ended the question; nobody decided: .*\[\d+ characters hidden; see it on your computer\]$/);
  });
  it("a request that hides nothing: the line after the decision is exactly as before", async () => {
    const t = setup();
    const a = t.ask({ id: "t", title: "Fetch it", tool: "fetch", paths: [] });
    await t.relay.remote(t.pendingId(), "reject"); await a;
    expect(t.bridge.audits.at(-1)).toBe("Rejected (phone): Fetch it");
  });
});
