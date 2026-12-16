import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { ApprovalCenter, type ApprovalInfo } from "../workers";
import { RelayApprovals, approvalRef } from "../relay-approval";
import { hiddenOf, markerText } from "../approval-hidden";
import { maskCommandFull, TurnLog, type ApprovalSummary } from "../approval-summary";

// Synthetic values only. Capture the bridge arguments BEFORE transport redaction.
const sample = "toy7";
const stores: DaemonStore[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (stores.length) stores.pop()!.close();
});

function request(title: string, options: { tool?: string; paths?: string[]; agentName?: string; summary?: ApprovalSummary } = {}) {
  const store = new DaemonStore(":memory:");
  stores.push(store);
  const company = store.createCompany({ name: "Test" });
  const agent = store.createAgent({ companyId: company.id, name: options.agentName ?? "Helper", role: "test", provider: "ACP", model: "test", engine: "codex" });
  const center = new ApprovalCenter(store, { timeoutMs: 10_000 });
  let info!: ApprovalInfo;
  center.observe({ onRequest: request => { info = request; } });
  const cards: string[] = [], audits: string[] = [];
  const relay = new RelayApprovals(center, {
    getSessionId: () => "session",
    async emitApprovalRequest(_id, _kind, text) { cards.push(text); },
    async emitAudit(text) { audits.push(text); },
  });
  const answer = center.ask(agent, null, { id: "call", title, paths: options.paths ?? [], tool: options.tool ?? "fetch", summary: options.summary });
  return { answer, cards, audits, center, info, relay, store };
}

async function expectPrivate(r: ReturnType<typeof request>) {
  const { info, relay, answer, cards, audits } = r;
  expect(cards).toEqual([]);
  expect(hiddenOf(info).hidden).toBe(true);
  expect(audits).toHaveLength(1);
  expect(audits[0]).toContain(approvalRef(info.id));
  expect(audits[0]).toContain(markerText(null));
  expect(audits[0]).not.toContain(sample);
  expect(await relay.remote(info.id, "allow")).toBe("local-only");
  expect(r.center.isPending(info.id)).toBe(true);
  expect(await relay.remote(info.id, "reject")).toBe("settled");
  expect(await answer).toMatchObject({ decision: "reject" });
  expect(audits.at(-1)).toContain("Rejected (phone)");
  expect(audits.at(-1)).toContain(markerText(null));
  expect(audits.join(" ")).not.toContain(sample);
}

describe("BRA-337 phone approval privacy", () => {
  it.each([
    "APP_TOKEN=", "export client_secret = ", "https://example.test/?api_key=", "password: ",
    "cmd --api-key ", "cmd --access-token=", "cmd '--password' ", "cmd --secret ",
    "Authorization: Basic ", "Proxy-Authorization: ", "X-API-Key: ", "Cookie: a=", "Bearer ",
    "to\u200bken=", "cmd --pass\\u0009", "pa\\u200bssword=",
    "SERVICE_KEY=", "cmd -u user:", "cmd --proxy-user=user:", "cmd --oauth2-bearer=",
  ])("keeps a short value after %s off the phone", async prefix => {
    await expectPrivate(request(prefix + sample));
  });

  it("withholds the whole local-only command and leaves the original intact", async () => {
    const title = "run --token " + sample + " && next";
    const r = request(title, { tool: "execute" });
    await expectPrivate(r);
    expect(r.audits.join(" ")).not.toContain("&& next");
    expect(r.store.getApproval(r.info.id)?.title).toBe(title);
    expect(maskCommandFull(title).text).toBe(title);
  });

  it("also checks paths, tool names, agent names and both command summaries", async () => {
    const command = "cmd --password " + sample;
    const summary: ApprovalSummary = {
      request: { kind: "command", command },
      applied: { files: 0, added: 0, removed: 0, paths: [], more: 0 },
      test: { state: "none" },
    };
    await expectPrivate(request("run", { paths: ["?token=" + sample] }));
    await expectPrivate(request("run", { tool: "secret=" + sample }));
    await expectPrivate(request("run", { agentName: "api_key=" + sample }));
    await expectPrivate(request("run", { summary }));
    await expectPrivate(request("run", { summary: { ...summary, request: null, test: {
      state: "ran", run: { status: "passed", runner: "vitest", command }, stale: false,
    } } }));
  });

  it("checks a changed title again before a phone decision and its receipt", async () => {
    const r = request("Fetch notes");
    expect(r.cards).toHaveLength(1);
    r.info.title = "Authorization: Bearer " + sample;
    expect(await r.relay.remote(r.info.id, "allow")).toBe("local-only");
    expect(await r.relay.remote(r.info.id, "reject")).toBe("settled");
    expect(await r.answer).toMatchObject({ decision: "reject" });
    expect(r.audits.join(" ")).not.toContain(sample);
  });

  it("keeps the title private when only the command explains what the value means", async () => {
    const r = request("Fetch " + sample, { summary: {
      request: { kind: "command", command: "cmd --token " + sample },
      applied: { files: 0, added: 0, removed: 0, paths: [], more: 0 },
      test: { state: "none" },
    } });
    await expectPrivate(r);
  });

  it.each(["request", "test"])("examines the original %s command before clipping away a password option", async kind => {
    const log = new TurnLog();
    const command = (kind === "request" ? "cmd " : "pytest ") + "abc ".repeat(20)
      + "--password=" + sample + (kind === "request" ? " --mode verbose" : " -q");
    if (kind === "test") log.observe({
      sessionUpdate: "tool_call", toolCallId: "tests", kind: "execute", rawInput: { command }, status: "completed",
    });
    const summary = log.summaryFor(kind === "request"
      ? { kind: "execute", toolCallId: "run", rawInput: { command } }
      : { kind: "fetch", toolCallId: "next" });
    const serialized = JSON.stringify(summary);
    expect(serialized).toContain(sample);
    expect(serialized).not.toContain("--password");
    expect(Object.keys(summary)).toEqual(["request", "applied", "test"]);
    await expectPrivate(request("Run", { tool: kind === "request" ? "execute" : "fetch", summary }));
    expect(JSON.stringify(summary)).toBe(serialized);
  });

  it("keeps URL passwords out of phone requests and decision messages", async () => {
    await expectPrivate(request("Fetch https://user:" + sample + "@example.test/index"));
  });

  it.each([["title", 300], ["path", 500], ["tool", 40]] as const)(
    "recognises URL credentials before ACP clips the %s at %i", async (field, limit) => {
      const partial = " https://user:" + sample;
      const raw = "x ".repeat((limit - partial.length) / 2) + partial + "@example.test";
      const tc = {
        kind: field === "tool" ? raw : "fetch",
        title: field === "title" ? raw : "Fetch",
        locations: field === "path" ? [{ path: raw }] : [],
      };
      const summary = new TurnLog().summaryFor(tc);
      expect(raw.slice(0, limit).endsWith(sample)).toBe(true);
      expect(JSON.stringify(summary)).not.toContain(sample);
      await expectPrivate(request(tc.title.slice(0, 300), {
        tool: tc.kind.slice(0, 40), paths: tc.locations.map(l => l.path.slice(0, 500)), summary,
      }));
    },
  );

  it.each(["local", "expiry"])("keeps the title out of a %s receipt", async how => {
    vi.useFakeTimers();
    const r = request("TOKEN=" + sample);
    if (how === "local") r.center.decide(r.info.id, "allow");
    else vi.advanceTimersByTime(10_000);
    await r.answer;
    const line = r.audits.at(-1);
    expect(line).toContain(how === "local" ? "Approved (this computer)" : "Expired and rejected automatically");
    expect(line).toContain(approvalRef(r.info.id));
    expect(line).toContain(markerText(null));
    expect(line).not.toContain(sample);
  });

  it("keeps a harmless discussion of options and unrelated assignments approvable", async () => {
    const title = "Fetch password guide --format text COLOR=blue";
    const r = request(title);
    expect(r.cards[0]).toContain(title);
    expect(await r.relay.remote(r.info.id, "allow")).toBe("settled");
    expect(await r.answer).toMatchObject({ decision: "allow" });
    expect(r.audits).toEqual(["Approved (phone): " + title]);
  });
});
