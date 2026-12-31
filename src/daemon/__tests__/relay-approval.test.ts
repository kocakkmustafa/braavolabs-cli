import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ApprovalCenter, approvalActionHash, type ApprovalInfo, type WorkerDeps } from "../workers";
import { RelayApprovals, approvalRef, looksLikeWorkerApproval, remoteClass, type ApprovalRelayBridge } from "../relay-approval";
import { RelayChat, type RelayChatBridge } from "../relay-chat";
import { runTask } from "../tasks";
import { DEFAULT_ADAPTERS } from "../acp";
import { makeChildRef, makeSpawnBridgeHandlers } from "../../forge/spawn";
import { setLocale } from "../../forge/locale";
import { RelayBridge as RealRelayBridge } from "../../forge/relay-bridge";

// BRA-228: phone approve/reject for CLI employees. Every negative case is "the action does not run".

const FAKE = join(__dirname, "fixtures", "fake-acp-agent.cjs");
const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); setLocale("en"); });

class FakeBridge implements ApprovalRelayBridge {
  sid: string | null = "sess-1234567890";
  requests: Array<{ actionId: string; kind: string; text: string }> = [];
  audits: string[] = [];
  failing = false;
  getSessionId() { return this.sid; }
  async emitApprovalRequest(actionId: string, kind: string, text: string) { if (this.failing) throw new Error("relay down"); this.requests.push({ actionId, kind, text }); }
  async emitAudit(text: string) { if (this.failing) throw new Error("relay down"); this.audits.push(text); }
}

const READ = { id: "tc1", title: "Fetch https://example.invalid/page", tool: "fetch", paths: [] as string[] }; // the only kind a phone can approve with one tap (a read inside the folder is allowed without asking)

function setup() {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(tmpdir(), "braavo-phone-"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store);
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  const ask = (req: { id: string; title: string; tool: string; paths: string[] } = READ) => center.ask(agent, null, req);
  const lastId = () => bridge.requests.at(-1)!.actionId;
  const pendingId = () => store.listApprovals(co.id)[0].id;
  return { store, co, agent, workdir, center, bridge, relay, ask, lastId, pendingId };
}

describe("phone approvals for CLI employees (BRA-228)", () => {
  it("mirrors the request to the phone and a phone approve lets the waiting action run exactly once, with a receipt", async () => {
    const { store, center, bridge, relay, ask, lastId } = setup();
    const req = { id: "tc1", title: "GET https://example.com/doc", tool: "fetch", paths: [] as string[] };
    const answer = ask(req);
    expect(bridge.requests).toHaveLength(1);
    expect(bridge.requests[0]).toMatchObject({ kind: "fetch", text: expect.stringContaining("GET https://example.com/doc") });
    expect(bridge.requests[0].text).toContain("Codex asks to use fetch");
    const id = lastId();
    expect(await relay.remote(id, "allow")).toBe("settled");
    expect(await answer).toEqual({ decision: "allow", by: "user", source: "phone:sess-123", approvalId: id });
    const row = store.getApproval(id)!;
    expect(row).toMatchObject({ status: "allowed", decided_by: "phone:sess-123" });
    expect(row.decided_at).toBeTruthy();
    expect(row.action_hash).toBe(approvalActionHash(req));
    expect(store.recentActivity(row.company_id, 20).some(a => a.verb === "approval-decided" && a.summary.includes("GET https://example.com/doc → allowed (phone:sess-123)"))).toBe(true);
    expect(bridge.audits).toContain("Approved (phone): GET https://example.com/doc");
    expect(center.isPending(id)).toBe(false);
    expect(relay.mirroredCount).toBe(0);
  });

  it("a phone reject stops the action and says so on the phone", async () => {
    const { store, bridge, relay, ask, lastId } = setup();
    const answer = ask();
    const id = lastId();
    expect(await relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject", by: "user" });
    expect(store.getApproval(id)).toMatchObject({ status: "rejected", decided_by: "phone:sess-123" });
    expect(bridge.audits).toContain("Rejected (phone): Fetch https://example.invalid/page");
  });

  it("negative: a replayed or second decision is refused and cannot flip the first", async () => {
    const { store, bridge, relay, ask, lastId } = setup();
    const answer = ask();
    const id = lastId();
    expect(await relay.remote(id, "allow")).toBe("settled");
    expect(await relay.remote(id, "allow")).not.toBe("settled");
    expect(await relay.remote(id, "reject")).not.toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow", by: "user" });
    expect(store.getApproval(id)!.status).toBe("allowed");
    expect(bridge.audits.filter(a => a.startsWith("Approval refused"))).toHaveLength(2);
  });

  it("negative: an unknown or made-up id is refused and tells the phone", async () => {
    const { center, store, bridge, relay, ask } = setup();
    const answer = ask();
    expect(await relay.remote("ap_00000000-0000-0000-0000-000000000000", "allow")).toBe("unknown");
    expect(await relay.remote("ap_x", "reject")).toBe("unknown");
    expect(bridge.audits.filter(a => a === "Approval refused: unknown or old request.")).toHaveLength(2);
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(store.listApprovals(store.listCompanies()[0].id).map(a => a.status)).toEqual(["expired"]);
  });

  it("negative: a decision from another relay session is refused (session-bound) and the request goes on waiting", async () => {
    const { center, store, bridge, relay, ask, lastId } = setup();
    const answer = ask();
    const id = lastId();
    bridge.sid = "sess-other-0000"; // the relay forgot our session and registered a new one
    expect(await relay.remote(id, "allow")).toBe("unknown");
    expect(store.getApproval(id)!.status).toBe("pending");
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(store.getApproval(id)).toMatchObject({ status: "expired", decided_by: "end" });
  });

  it("negative: a request made while the relay was down was never shown on the phone and cannot be approved from it", async () => {
    const { center, bridge, relay, ask, pendingId } = setup();
    bridge.sid = null;
    const answer = ask();
    expect(bridge.requests).toHaveLength(0);
    bridge.sid = "sess-1234567890"; // relay comes back
    expect(await relay.remote(pendingId(), "allow")).toBe("unknown");
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
  });

  it("negative: the end of the process is no yes, the phone is told, and a late approve changes nothing", async () => {
    const { center, store, bridge, relay, ask, lastId } = setup();
    const answer = ask();
    const id = lastId();
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(bridge.audits).toContain("The computer ended the question; nobody decided: Fetch https://example.invalid/page");
    expect(await relay.remote(id, "allow")).not.toBe("settled");
    expect(store.getApproval(id)).toMatchObject({ status: "expired", decided_by: "end" });
  });

  it("negative: after a daemon restart an old approve (relay command replay) cannot approve anything", async () => {
    const { store, bridge, ask, lastId } = setup();
    void ask();
    const id = lastId();
    const restarted = new ApprovalCenter(store); // closes what was pending
    const relay2 = new RelayApprovals(restarted, bridge);
    expect(await relay2.remote(id, "allow")).toBe("unknown");
    expect(store.getApproval(id)).toMatchObject({ status: "expired", decided_by: "restart" });
  });

  it("negative: a relay that fails never decides anything; the local answer still works and an unanswered request is no yes", async () => {
    const { store, bridge, center, ask, pendingId, co } = setup();
    bridge.failing = true;
    const answer = ask();
    const id = pendingId();
    center.cancelAll(); // nobody answered: a Stop here, no yes
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    const second = ask({ id: "tc2", title: "ls", tool: "execute", paths: [] });
    const id2 = store.listApprovals(co.id)[0].id;
    expect(id2).not.toBe(id);
    expect(center.decide(id2, "allow")).toBe(true);
    expect(await second).toMatchObject({ decision: "allow", by: "user" });
    expect(store.getApproval(id2)).toMatchObject({ status: "allowed", decided_by: "local" });
  });

  describe("a message that did not get through", () => {
    /** The real bridge over a wire that fails with the given statuses first (0: no answer). */
    async function wired(failures: number[], owner = false) {
      vi.useFakeTimers();
      closers.push(() => vi.useRealTimers());
      const s = setup();
      const posted: any[] = []; const tried: any[] = []; let sessions = 0;
      const bridge = new RealRelayBridge({
        register: async () => ({ sessionId: `sess-${++sessions}` }),
        postEvent: async (sessionId, ev) => {
          tried.push(ev);
          const status = failures.shift();
          if (status !== undefined) throw Object.assign(new Error("not taken"), status ? { status } : {});
          posted.push({ sessionId, ...ev });
        },
        subscribeCommands: () => () => {},
      }, { onSteer() {}, async onApprove() {}, async onReject() {}, async onKill() {} }, { recover: true, onRegistered: () => relay.registered() });
      const center = new ApprovalCenter(s.store);
      const relay = new RelayApprovals(center, bridge, owner);
      await bridge.start({ surface: "cli" });
      const ask = (req = READ, command?: string) => { const answer = center.ask(s.agent, null, req, command); return { answer, id: s.store.listApprovals(s.co.id, "pending")[0].id }; };
      return { ...s, center, relay, bridge, posted, tried, ask, pass: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
    }

    it("the question goes out again as the same question, and only until it is through", async () => {
      const w = await wired([0, 503]);
      const { answer, id } = w.ask();
      await w.pass(4_900);
      expect(w.tried).toHaveLength(1);
      await w.pass(200); // after 5 s, then after 10 s more
      expect(w.tried).toHaveLength(2);
      await w.pass(10_000);
      expect(w.posted).toHaveLength(1);
      expect(w.posted[0]).toMatchObject({ type: "approval-request", actionId: id });
      expect(w.tried).toEqual([w.tried[0], w.tried[0], w.tried[0]]); // unchanged, under the same id
      await w.pass(3_600_000);
      expect(w.tried).toHaveLength(3);
      expect(w.store.listApprovals(w.co.id)).toHaveLength(1);
      expect(await w.relay.remote(id, "allow")).toBe("settled");
      expect(await answer).toMatchObject({ decision: "allow", by: "user" });
    });

    it("the line that sends the person to the computer and the command review go out again too", async () => {
      const w = await wired([0, 0]);
      w.ask({ id: "e1", title: "Edit notes.md", tool: "edit", paths: ["notes.md"] });
      w.ask({ id: "x1", title: "Run it", tool: "execute", paths: [] }, "rm -rf build");
      await w.pass(6_000);
      expect(w.posted.map(e => e.type).sort()).toEqual(["approval-request", "audit"]);
      expect(w.posted.find(e => e.type === "approval-request")).toMatchObject({ kind: "command-review.v1" });
      expect(w.tried).toHaveLength(4);
    });

    it("negative: nothing goes out again after the answer, for a refused message, or into another session", async () => {
      const answered = await wired([0]);
      const { id } = answered.ask();
      expect(answered.center.decide(id, "reject")).toBe(true);
      await answered.pass(600_000);
      expect(answered.tried.filter(e => e.type === "approval-request")).toHaveLength(1);

      const refused = await wired([400]);
      refused.ask();
      await refused.pass(600_000);
      expect(refused.tried).toHaveLength(1);

      const moved = await wired([404]); // the relay forgot the session: the new one is shown the question once, by itself
      moved.ask();
      await moved.pass(600_000);
      expect(moved.tried).toHaveLength(2);
      expect(moved.posted.map(e => e.sessionId)).toEqual(["sess-2"]);
    });

    it("negative: the card for the proven phone is never repeated, and the wait grows to five minutes at most", async () => {
      const owner = await wired(Array(50).fill(0), true);
      owner.ask();
      await owner.pass(3_600_000);
      expect(owner.tried).toHaveLength(1);

      const down = await wired(Array(500).fill(0));
      down.ask();
      await down.pass(3_600_000);
      expect(down.tried.length).toBeGreaterThan(14);
      expect(down.tried.length).toBeLessThan(20);
    });
  });

  it("binds the receipt hash to the exact request (tool call, title, paths)", () => {
    const base = { id: "t1", title: "Edit a", tool: "edit", paths: ["a.ts"] };
    expect(approvalActionHash(base)).toBe(approvalActionHash({ ...base }));
    for (const other of [{ ...base, id: "t2" }, { ...base, title: "Edit b" }, { ...base, tool: "delete" }, { ...base, paths: ["b.ts"] }]) expect(approvalActionHash(other)).not.toBe(approvalActionHash(base));
  });
});

describe("destructive class: no one-tap approval from the phone (Orchestration md.19)", () => {
  it("classifies by an allow-list: only a read/search INSIDE the folder and a path-less fetch are remote; every edit (new file or not) is local-only", () => {
    const { workdir } = setup();
    const at = (tool: string, paths: string[], wd: string | null = workdir) => remoteClass({ tool, paths, workdir: wd } as never);
    expect(at("fetch", [])).toEqual({ remote: true });
    for (const tool of ["read", "search"]) {
      expect(at(tool, ["notes.md"])).toEqual({ remote: true });
      expect(at(tool, ["notes.md", "docs/new.md"])).toEqual({ remote: true });
      expect(at(tool, [])).toMatchObject({ remote: false }); // no reported path: cannot be shown to stay inside
      expect(at(tool, ["notes.md"], null)).toMatchObject({ remote: false });
      expect(at(tool, ["/etc/hosts"])).toMatchObject({ remote: false });
      expect(at(tool, [join(homedir(), ".ssh", "synthetic-file")])).toMatchObject({ remote: false });
      expect(at(tool, ["../outside.md"])).toMatchObject({ remote: false });
      expect(at(tool, ["notes.md", "/etc/hosts"])).toMatchObject({ remote: false }); // one path outside is enough
      expect(at(tool, [`${workdir}/../elsewhere`])).toMatchObject({ remote: false });
    }
    expect(at("fetch", ["/etc/hosts"])).toMatchObject({ remote: false }); // a fetch that names a local path
    expect(at("edit", ["brand-new.md"])).toMatchObject({ remote: false, why: "kind edit" }); // a NEW file is local-only too
    expect(at("edit", ["docs/also-new.md"])).toMatchObject({ remote: false });
    expect(at("edit", ["notes.md"])).toMatchObject({ remote: false });
    expect(at("edit", ["../outside.md"])).toMatchObject({ remote: false });
    expect(at("edit", [".git/config"])).toMatchObject({ remote: false });
    expect(at("edit", [])).toMatchObject({ remote: false });
    expect(at("edit", ["x.md"], null)).toMatchObject({ remote: false });
    for (const tool of ["delete", "move", "execute", "other", "switch_mode", "", "rm", "Delete", "unknown-kind"]) expect(at(tool, ["x.md"])).toMatchObject({ remote: false });
  });

  for (const [tool, title, paths] of [
    ["delete", "Delete build/", ["build"]],
    ["execute", "rm -rf build", []],
    ["move", "Move a.ts over b.ts", ["a.ts"]],
    ["edit", "Edit notes.md", ["notes.md"]],
    ["edit", "Create brand-new.md", ["brand-new.md"]], // a file that does not exist yet: still local-only (no execution-time O_EXCL in the CLI)
    ["other", "Run migration", []],
    ["read", "Read /etc/hosts", ["/etc/hosts"]], // outside the folder (Y1: a phone tap must not hand out files outside it)
    ["read", "Read an SSH key", ["/home/u/.ssh/synthetic-file"]], // a fixed short path (BRA-339: a home directory path of 32+ characters is "hidden" and gets a marker; covered in relay-approval-hidden.test.ts)
    ["search", "Search outside", ["../elsewhere"]],
    ["read", "Read with no path", []],
    ["fetch", "Fetch a local file", ["/etc/hosts"]],
  ] as Array<[string, string, string[]]>) {
    it(`negative: a ${tool} request is not shown as a card, the phone is told to approve it on the computer, a phone approve is refused visibly, and nothing runs`, async () => {
      const { center, store, bridge, relay, ask, pendingId } = setup();
      const answer = ask({ id: "tcd", title, tool, paths });
      const id = pendingId();
      expect(bridge.requests).toHaveLength(0);
      expect(bridge.audits).toEqual([`Approve on your computer: ${title}${paths.length ? ` · ${paths.join(", ")}` : ""} (${tool}). Run: braavo company approve ${id.slice(0, 11)}`]);
      expect(await relay.remote(id, "allow")).toBe("local-only");
      expect(bridge.audits.at(-1)).toBe(`Approval refused: approve this on your computer (braavo company approve ${id.slice(0, 11)}).`);
      expect(store.getApproval(id)!.status).toBe("pending");
      center.end(); // nobody answered while this process lived
      expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    });
  }

  it("the local user can still approve the destructive request, and the receipt says it was local", async () => {
    const { store, center, bridge, ask, pendingId } = setup();
    const answer = ask({ id: "tcd", title: "rm -rf build", tool: "execute", paths: [] });
    const id = pendingId();
    expect(center.decide(id, "allow")).toBe(true);
    expect(await answer).toMatchObject({ decision: "allow", by: "user" });
    expect(store.getApproval(id)).toMatchObject({ status: "allowed", decided_by: "local" });
    expect(bridge.audits.at(-1)).toBe("Approved (this computer): rm -rf build");
  });

  it("a phone REJECT of a destructive request is allowed (the safe direction)", async () => {
    const { store, relay, ask, pendingId } = setup();
    const answer = ask({ id: "tcd", title: "rm -rf build", tool: "execute", paths: [] });
    const id = pendingId();
    expect(await relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject", by: "user" });
    expect(store.getApproval(id)!.status).toBe("rejected");
  });

  it("negative: phone APPROVE of an edit that creates a new file does not run it and is a visible refusal; the file is never written", async () => {
    const { center, store, workdir, relay, bridge, ask, pendingId } = setup();
    const answer = ask({ id: "tce", title: "Create fresh.md", tool: "edit", paths: ["fresh.md"] });
    const id = pendingId();
    expect(bridge.requests).toHaveLength(0); // not shown as a card
    expect(await relay.remote(id, "allow")).toBe("local-only");
    expect(bridge.audits.at(-1)).toBe(`Approval refused: approve this on your computer (braavo company approve ${id.slice(0, 11)}).`);
    expect(store.getApproval(id)!.status).toBe("pending");
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(existsSync(join(workdir, "fresh.md"))).toBe(false);
  });

  it("negative: a read that was inside the folder when asked but is a symlink out of it when the phone approves is refused", async () => {
    const { center, store, workdir, relay, bridge, ask, lastId } = setup();
    const answer = ask({ id: "tcs", title: "Read later.md", tool: "read", paths: ["later.md"] });
    const id = lastId();
    expect(bridge.requests).toHaveLength(1); // inside the folder: a card
    symlinkSync(mkdtempSync(join(tmpdir(), "braavo-outside-")), join(workdir, "later.md")); // swapped for a link out of the folder
    expect(await relay.remote(id, "allow")).toBe("local-only");
    expect(store.getApproval(id)!.status).toBe("pending");
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
  });

  it("a phone REJECT of a read outside the folder is allowed", async () => {
    const { store, relay, ask, pendingId } = setup();
    const answer = ask({ id: "tcr", title: "Read /etc/hosts", tool: "read", paths: ["/etc/hosts"] });
    const id = pendingId();
    expect(await relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject", by: "user" });
    expect(store.getApproval(id)!.status).toBe("rejected");
  });

  it("a phone REJECT of an edit that creates a new file is allowed", async () => {
    const { relay, ask, pendingId } = setup();
    const answer = ask({ id: "tce", title: "Create docs/new.md", tool: "edit", paths: ["docs/new.md"] });
    expect(await relay.remote(pendingId(), "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject", by: "user" });
  });

  it("without --relay there is no phone channel: a daemon whose relay was never started refuses a phone approve visibly", async () => {
    // `braavo daemon run` without --relay never builds RelayChat/RelayApprovals. If a RelayChat exists without approvals attached, the phone still gets a refusal.
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const audits: string[] = [];
    const bridge: RelayChatBridge = { emitOutput: async () => {}, emitAgentTurn: async () => {}, setStatus: async () => {}, emitAudit: async s => { audits.push(s); } };
    const chat = new RelayChat({} as never, store, { defaultModel: async () => undefined });
    chat.attach(bridge);
    await chat.handlers().onApprove("ap_anything");
    await chat.handlers().onReject("ap_anything");
    expect(audits).toEqual(["Approval refused: unknown or old request.", "Approval refused: unknown or old request."]);
  });

  it("a request made on a daemon that is not on the relay is never mirrored", async () => {
    const { center, store, bridge, ask } = setup();
    bridge.sid = null; // not registered on the relay
    const answer = ask({ id: "tcd", title: "rm -rf build", tool: "execute", paths: [] });
    expect(bridge.audits).toEqual([]);
    expect(bridge.requests).toEqual([]);
    center.end(); // nobody answered while this process lived
    expect(await answer).toMatchObject({ decision: "reject", by: "stop" });
    expect(store.listApprovals(store.listCompanies()[0].id)[0].status).toBe("expired");
  });
});

describe("hand-offs", () => {
  it("RelayChat routes the phone's approve/reject to the mirrored approval", async () => {
    const { store, bridge, relay, ask, lastId } = setup();
    const chat = new RelayChat({} as never, store, { defaultModel: async () => undefined });
    chat.attachApprovals(relay);
    const answer = ask();
    await chat.handlers().onReject(lastId());
    expect(await answer).toMatchObject({ decision: "reject", by: "user" });
    const answer2 = ask({ id: "tc9", title: "GET https://example.com", tool: "fetch", paths: [] });
    await chat.handlers().onApprove(lastId());
    expect(await answer2).toMatchObject({ decision: "allow", by: "user" });
    expect(bridge.audits.some(a => a.startsWith("Approved (phone)"))).toBe(true);
  });

  it("spawn --bridge has no gate: the phone's approve is ignored and the phone is told (no child is touched)", async () => {
    const told: string[] = [];
    const ref = makeChildRef();
    const handlers = makeSpawnBridgeHandlers(ref, () => undefined, text => told.push(text));
    await handlers.onApprove("act_1");
    await handlers.onReject("act_2");
    expect(told).toEqual([
      "Companion command approve ignored: braavo spawn has no local approval gate (actionId act_1).",
      "Companion command reject ignored: braavo spawn has no local approval gate (actionId act_2).",
    ]);
  });

  it("the phone line is localised", () => {
    setLocale("tr");
    const bridge = new FakeBridge();
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const relay = new RelayApprovals(new ApprovalCenter(store), bridge);
    void relay.remote("ap_zzz", "allow");
    expect(bridge.audits.at(-1)).toBe("Onay geçersiz: bilinmeyen ya da eski istek.");
  });
});

describe("end to end over ACP: only the right answer lets the employee act", () => {
  function e2e(policy: string) {
    const store = new DaemonStore(":memory:"); closers.push(() => store.close());
    const workdir = mkdtempSync(join(tmpdir(), "braavo-phone-"));
    writeFileSync(join(workdir, "notes.md"), "old\n");
    const co = store.createCompany({ name: "Acme" });
    const worker = store.createAgent({ companyId: co.id, name: "Gemini CLI", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini" });
    store.setWorker(worker.id, { workdir, approvalPolicy: policy });
    const bridge = new FakeBridge();
    const center = new ApprovalCenter(store);
    const relay = new RelayApprovals(center, bridge);
    const deps: WorkerDeps = { keys: { get: () => undefined }, env: { GEMINI_API_KEY: "x", OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "x" }, adapters: { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [FAKE] } }, verifiedAdapters: { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [FAKE] } }, approvals: center, timeoutMs: 10_000 };
    const task = store.createTask({ companyId: co.id, title: "Update the notes", assigneeAgentId: worker.id, createdBy: "user" });
    return { store, bridge, center, relay, deps, task };
  }

  it("the destructive edit/command and a read outside the folder are refused from the phone, the user approves the edit locally, the phone approves a path-less fetch", async () => {
    process.env.GEMINI_CLI_FAKE_ACP_SCENARIO = "fetch"; // the fake agent also asks for a fetch at the end
    const { store, bridge, center, relay, deps, task } = e2e("ask");
    const results: Record<string, string> = {};
    center.observe({
      onRequest: info => {
        setTimeout(async () => {
          if (info.tool === "edit") { results.editPhone = await relay.remote(info.id, "allow"); center.decide(info.id, "allow"); } // refused on the phone, approved at the desk
          else if (info.tool === "execute") { results.executePhone = await relay.remote(info.id, "allow"); center.decide(info.id, "reject"); } // refused; at the desk the answer is no
          else if (info.tool === "read") { results.readPhone = await relay.remote(info.id, "allow"); center.decide(info.id, "reject"); } // /etc/hosts: outside the folder, refused; at the desk the answer is no
          else if (info.tool === "fetch") results.fetchPhone = await relay.remote(info.id, "allow");
        }, 10);
      },
    });
    await runTask(store, task.id, { keys: { get: () => undefined }, worker: deps });
    expect(results).toEqual({ editPhone: "local-only", executePhone: "local-only", readPhone: "local-only", fetchPhone: "settled" });
    const perms = store.taskEvents(task.id).filter(e => e.kind === "permission").map(e => e.data as { tool: string; decision: string; by: string });
    expect(perms).toEqual([
      expect.objectContaining({ tool: "edit", decision: "allow", by: "user" }),
      expect.objectContaining({ tool: "execute", decision: "reject", by: "user" }),
      expect.objectContaining({ tool: "read", decision: "reject", by: "user" }),
      expect.objectContaining({ tool: "fetch", decision: "allow", by: "user" }),
    ]);
    const rows = store.listApprovals(store.listCompanies()[0].id).reverse();
    expect(rows.map(r => [r.tool, r.status, r.decided_by?.split(":")[0]])).toEqual([["edit", "allowed", "local"], ["execute", "rejected", "local"], ["read", "rejected", "local"], ["fetch", "allowed", "phone"]]);
    expect(bridge.audits.filter(a => a.startsWith("Approval refused: approve this on your computer"))).toHaveLength(3);
  });

  it("readonly policy: nothing is asked, so a phone approve has nothing to approve and the edit is refused by policy", async () => {
    const { store, bridge, relay, deps, task } = e2e("readonly");
    await runTask(store, task.id, { keys: { get: () => undefined }, worker: deps });
    expect(bridge.requests).toHaveLength(0);
    expect(await relay.remote("ap_anything", "allow")).toBe("unknown");
    const perms = store.taskEvents(task.id).filter(e => e.kind === "permission").map(e => e.data as { tool: string; decision: string; by: string });
    expect(perms.find(p => p.tool === "edit")).toMatchObject({ decision: "reject", by: "policy" });
  });

  it("a request type is passed through ACP unchanged (the classifier sees the agent's own kind)", () => {
    const info: Pick<ApprovalInfo, "tool" | "paths" | "workdir"> = { tool: "execute", paths: [], workdir: "/w" };
    expect(remoteClass(info).remote).toBe(false);
  });
});

// Codex P2 (relay-approval.ts:77): the real bridge redacts any 32+ char token in an audit line, so a full approval id
// (`ap_<uuid>`, 39 chars) reached the phone as «redacted». The phone is given a short reference instead.
describe("the id on the phone survives the real bridge's redaction (Codex P2)", () => {
  async function realBridge() {
    const posted: Array<{ type: string; summary?: string }> = [];
    const transport = {
      register: async () => ({ sessionId: "sess-1234567890" }),
      postEvent: async (_s: string, ev: { type: string; summary?: string }) => { posted.push(ev); },
      subscribeCommands: () => () => undefined,
    };
    const bridge = new RealRelayBridge(transport as never, { onSteer() {}, async onApprove() {}, async onReject() {}, async onKill() {} });
    await bridge.start({ surface: "cli" });
    return { bridge, posted };
  }
  const audits = (posted: Array<{ type: string; summary?: string }>) => posted.filter(e => e.type === "audit").map(e => e.summary!);
  const settle = () => new Promise(r => setTimeout(r, 20));
  const EDIT = { id: "tc7", title: "Edit notes.md", tool: "edit", paths: ["notes.md"] };

  it("a local-only request reaches the phone with a usable, unredacted reference that resolves to exactly that approval", async () => {
    const { store, co, center, ask, pendingId } = setup();
    const { bridge, posted } = await realBridge();
    new RelayApprovals(center, bridge as never);
    const waiting = ask(EDIT);
    await settle();
    const line = audits(posted).find(s => s.startsWith("Approve on your computer"))!;
    expect(line).toBeDefined();
    expect(line).not.toContain("redacted");
    const ref = /braavo company approve (\S+)/.exec(line)![1];
    const full = pendingId();
    expect(ref).not.toBe(full);
    expect(full.startsWith(ref)).toBe(true);
    expect(store.resolveApprovalRef(ref)?.id).toBe(full);
    center.decide(full, "reject");
    await waiting;
    void co;
  });

  it("the refusal line given to a phone tap-approve carries the same unredacted reference", async () => {
    const { center, ask, pendingId } = setup();
    const { bridge, posted } = await realBridge();
    const relay = new RelayApprovals(center, bridge as never);
    const waiting = ask(EDIT);
    const full = pendingId();
    expect(await relay.remote(full, "allow")).toBe("local-only");
    await settle();
    const refusal = audits(posted).find(s => s.startsWith("Approval refused: approve this on your computer"))!;
    expect(refusal).not.toContain("redacted");
    expect(full.startsWith(/approve (\S+)\)/.exec(refusal)![1])).toBe(true);
    center.decide(full, "reject");
    await waiting;
  });

  it("free-text secret redaction is NOT weakened: a long token inside the title is still redacted", async () => {
    const { center, ask, pendingId } = setup();
    const { bridge, posted } = await realBridge();
    new RelayApprovals(center, bridge as never);
    const longToken = "Z".repeat(40);
    const waiting = ask({ id: "tc9", title: `Edit ${longToken}.md`, tool: "edit", paths: [] });
    await settle();
    const all = audits(posted).join("\n");
    expect(all).not.toContain(longToken);
    expect(all).toContain("redacted");
    center.decide(pendingId(), "reject");
    await waiting;
  });

  it("negative (review D1): the phone cannot decide a request by sending the SHORT reference as the id: unknown, the request keeps waiting, the full id still works", async () => {
    const { center, bridge, relay, ask, pendingId } = setup();
    const answer = ask(); // a path-less fetch: the one class a phone may approve
    const full = pendingId();
    const short = approvalRef(full);
    expect(short).toBe(full.slice(0, 11));
    expect(await relay.remote(short, "allow")).toBe("unknown");
    expect(await relay.remote(short, "reject")).toBe("unknown");
    expect(bridge.audits.filter(a => a === "Approval refused: unknown or old request.")).toHaveLength(2);
    expect(center.isPending(full)).toBe(true); // nothing was decided
    expect(await relay.remote(full, "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow", by: "user" });
  });

  it("review D3: the hint for `braavo approve ap_…` recognises the full id AND the short phone reference, and nothing else", () => {
    const full = `ap_${"0123abcd"}-4567-89ab-cdef-0123456789ab`;
    for (const ok of [full, full.slice(0, 11), full.slice(0, 20), full.toUpperCase().replace("AP_", "ap_")]) expect(looksLikeWorkerApproval(ok)).toBe(true);
    for (const no of ["", "ap_", "ap_0123abc", "ap_0123abcg", "ap_0123abcd extra", "xp_0123abcd", `${full}0`, "approval_0123abcd", "ap_0123abcd\n"]) expect(looksLikeWorkerApproval(no)).toBe(false);
  });

  it("a reference resolves only a PENDING approval, only by a long enough unique prefix; anything else is refused", () => {
    const { store, co, agent } = setup();
    const mk = () => store.createApproval({ companyId: co.id, agentId: agent.id, taskId: null, title: "t", tool: "edit", paths: [] });
    const a = mk();
    expect(store.resolveApprovalRef(a)?.id).toBe(a); // the full id still works
    expect(store.resolveApprovalRef(a.slice(0, 11))?.id).toBe(a); // ap_ + 8
    expect(store.resolveApprovalRef(a.slice(0, 10))).toBeUndefined(); // too short
    expect(store.resolveApprovalRef("ap_")).toBeUndefined();
    expect(store.resolveApprovalRef("")).toBeUndefined();
    expect(store.resolveApprovalRef("ap_%%%%%%%%")).toBeUndefined(); // no LIKE wildcards
    expect(store.resolveApprovalRef("ap_________")).toBeUndefined();
    store.decideApproval(a, "rejected", "test");
    expect(store.resolveApprovalRef(a.slice(0, 11))).toBeUndefined(); // already decided: a prefix never reaches it
    // two pending approvals that share the first 8 characters: the short form is ambiguous, so it is refused
    const b = mk();
    const twin = `${b.slice(0, 11)}-ffff-ffff-ffff-ffffffffffff`;
    (store as unknown as { db: { prepare(s: string): { run(...p: unknown[]): unknown } } }).db
      .prepare("INSERT INTO approval(id, company_id, agent_id, task_id, title, tool, paths, status, created_at, action_hash) VALUES (?, ?, ?, NULL, 't3', 'edit', '[]', 'pending', 'x', NULL)").run(twin, co.id, agent.id);
    expect(store.resolveApprovalRef(b.slice(0, 11))).toBeUndefined();
    expect(store.resolveApprovalRef(b)?.id).toBe(b); // the full id is never ambiguous
  });
});
