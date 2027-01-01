import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { managedLines } from "../../forge/approval-inspect";
import { managedRows } from "../../forge/locale-managed";
import { DEFAULT_ADAPTERS, namesOutside, policyDecision, runWorkerTurn, type WorkerEvent } from "../acp";
import { isManagedAuthority, managedActionHash, managedMode, readManagedQuestion, verifyManagedDecision, type ManagedMode, type ManagedQuestion } from "../managed-decision";
import { RelayApprovals } from "../relay-approval";
import { leadsTo, placeBudget } from "../real-place";
import { searchBudget, searchLeaves } from "../search-links";
import { readBudget, spellsParent } from "../search-parent";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { ApprovalCenter, effectivePolicy, type WorkerDeps } from "../workers";
import { removeFolder, WINDOWS } from "../../test-support/platform";

// ENT-11: on a managed computer only the organization's signed yes to exactly this question lets an agent go on.

const FAKE = join(__dirname, "fixtures", "fake-acp-agent.cjs");
const organization = `org_${randomUUID()}`, person = `usr_${randomUUID()}`;
const pair = generateKeyPairSync("ed25519"), other = generateKeyPairSync("ed25519");
const spki = (key: typeof pair) => key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const WHOLE = JSON.stringify({ kind: "execute", rawInput: { command: "make release", cwd: "/elsewhere", env: { MODE: "\u202eprod" } } });
const closers: Array<() => unknown> = [];
/** What an agent in these tests is to say, in a file: Linux takes no single argument of 128 KiB or more, macOS does. */
const scriptFile = (...values: unknown[]) => {
  const dir = mkdtempSync(join(tmpdir(), "braavo-managed-said-")), file = join(dir, "said.json");
  closers.push(() => removeFolder(dir));
  writeFileSync(file, JSON.stringify(values));
  return file;
};
afterEach(async () => { while (closers.length) await closers.pop()!(); });

const statement = (q: ManagedQuestion, change: object = {}) => ({
  version: 1, kind: "managed-agent-decision", organization, person, requestId: q.id, actionHash: managedActionHash(q.action),
  challenge: q.challenge, decision: "allow", issuedAt: new Date().toISOString(), ...change,
});
const signed = (value: object, key = pair) => {
  const signedDecision = JSON.stringify(value);
  return { signedDecision, signature: sign(null, Buffer.from(signedDecision), key.privateKey).toString("base64") };
};

function setup(managed: ManagedMode | null = { organization }, policy = "ask") {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(tmpdir(), "braavo-managed-"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const company = store.createCompany({ name: "Acme" });
  const made = store.createAgent({ companyId: company.id, name: "Gemini CLI", role: "engineer", provider: "ACP", model: "gemini", engine: "gemini" });
  store.setWorker(made.id, { workdir, approvalPolicy: policy });
  const agent = store.getAgent(made.id)!;
  const center = new ApprovalCenter(store, { managed, registryKey: () => spki(pair) });
  closers.push(() => center.cancelAll()); // before the store closes: no timer is left behind
  let id = "";
  center.observe({ onRequest: info => { id = info.id; } });
  const ask = (tool = "execute", command: string | string[] | null = "make release") => {
    const answer = center.ask(agent, null, { id: randomUUID(), title: "Build", tool, paths: ["/tmp/a"] }, command ?? undefined, WHOLE);
    return { answer, id, question: center.managedQuestion(id)! };
  };
  return { store, company, agent, center, ask };
}

describe("the setting", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "braavo-managed-set-"));
  const file = (text?: string) => { const path = join(dir(), "managed.json"); if (text !== undefined) writeFileSync(path, text); return path; };

  it("is off without a variable and without a file", () => {
    expect(managedMode(file(), {})).toBeNull();
  });
  it("reads the variable, the file, or both when they agree", () => {
    const text = JSON.stringify({ organization });
    expect(managedMode(file(), { BRAAVO_ACP_MANAGED: organization })).toEqual({ organization });
    expect(managedMode(file(text), {})).toEqual({ organization });
    expect(managedMode(file(text), { BRAAVO_ACP_MANAGED: organization })).toEqual({ organization });
  });
  it("stays managed, without an organization, when a value cannot be read or two differ", () => {
    for (const value of ["", " ", "1", "a b c d e f g h", "x".repeat(65)]) expect(managedMode(file(), { BRAAVO_ACP_MANAGED: value })).toEqual({ organization: null });
    for (const text of ["", "{", "null", "[]", "{}", '{"organization":1}', '{"organization":"x"}']) {
      expect(managedMode(file(text), {})).toEqual({ organization: null });
      expect(managedMode(file(text), { BRAAVO_ACP_MANAGED: organization })).toEqual({ organization: null });
    }
    expect(managedMode(file(JSON.stringify({ organization: `org_${randomUUID()}` })), { BRAAVO_ACP_MANAGED: organization })).toEqual({ organization: null });
    const folder = join(dir(), "managed.json");
    mkdirSync(folder);
    expect(managedMode(folder, {})).toEqual({ organization: null });
    const link = join(dir(), "managed.json");
    symlinkSync(join(dir(), "not-there"), link);
    expect(managedMode(link, {})).toEqual({ organization: null });
  });
});

describe("a question on a managed computer", () => {
  it("takes no yes from this computer or a phone, and every no", async () => {
    const { center, ask } = setup();
    const first = ask();
    for (const by of ["local", "phone:sess-1", `org:${person}`]) expect(center.decide(first.id, "allow", by)).toBe(false);
    expect(center.isPending(first.id)).toBe(true);
    expect(center.decide(first.id, "reject", "phone:sess-1")).toBe(true);
    expect(await first.answer).toMatchObject({ decision: "reject", source: "phone:sess-1" });
    const second = ask();
    expect(center.decide(second.id, "reject")).toBe(true);
    expect(await second.answer).toMatchObject({ decision: "reject", source: "local" });
  });

  it("goes on with the organization's signed yes, once, and names who said it", async () => {
    const { store, center, ask } = setup();
    const { answer, id, question } = ask();
    const proof = signed(statement(question));
    expect(center.decideSigned(id, proof)).toBe(true);
    expect(await answer).toEqual({ decision: "allow", by: "user", source: `org:${person}`, approvalId: id });
    expect(store.getApproval(id)).toMatchObject({ status: "allowed", decided_by: `org:${person}` });
    expect(center.decideSigned(id, proof)).toBe(false);
    const next = ask();
    expect(next.question.challenge).not.toBe(question.challenge);
    expect(center.decideSigned(next.id, proof)).toBe(false);
    expect(center.isPending(next.id)).toBe(true);
    center.cancelAll();
  });

  it("refuses every statement that is not exactly this yes", () => {
    const { center, ask } = setup();
    const { id, question } = ask();
    const good = signed(statement(question));
    const bad: Array<[string, unknown]> = [
      ["nothing", undefined], ["no signature", { signedDecision: good.signedDecision }],
      ["another key", signed(statement(question), other)],
      ["another signature", { ...good, signature: randomBytes(64).toString("base64") }],
      ["a changed text", { ...good, signedDecision: good.signedDecision.replace(person, `usr_${randomUUID()}`) }],
      ...Object.entries({
        version: 2, kind: "micro-app-bundle", organization: `org_${randomUUID()}`, person: "a b", requestId: `ap_${randomUUID()}`,
        actionHash: "0".repeat(64), challenge: randomBytes(32).toString("base64url"), decision: "reject", extra: 1,
      }).map(([field, value]): [string, unknown] => [field, signed(statement(question, { [field]: value }))]),
    ];
    for (const [name, proof] of bad) expect(center.decideSigned(id, proof), name).toBe(false);
    expect(center.isPending(id)).toBe(true);
    expect(center.decideSigned(id, good)).toBe(true);
  });

  it("binds the signature to the agent, the folder, the files and the whole command", () => {
    const { ask } = setup();
    const { question: q } = ask("execute", ["make", "release"]);
    const hash = managedActionHash(q.action);
    for (const change of [{ command: ["make", "release", ""] }, { command: "make release" }, { command: null }, { title: "Other" }, { tool: "fetch" },
      { paths: [] }, { workdir: "/" }, { agentName: "Other" }, { agentId: "x" }, { companyId: "x" }, { callId: "x" }, { request: null }, { request: WHOLE.replace("/elsewhere", "/other") }]) {
      expect(managedActionHash({ ...q.action, ...change })).not.toBe(hash);
    }
    expect(managedActionHash(readManagedQuestion(JSON.parse(JSON.stringify(q))).action)).toBe(hash);
  });

  it("allows nothing without an organization or a registry key", () => {
    const { center, ask } = setup({ organization: null });
    const { id, question } = ask();
    expect(center.decideSigned(id, signed(statement(question)))).toBe(false);
    expect(verifyManagedDecision({ ...question, organization }, signed(statement(question)), "")).toBeNull();
    expect(center.isPending(id)).toBe(true);
  });

  it("offers the phone no yes", async () => {
    const run = async (managed: ManagedMode | null) => {
      const { center, agent, store } = setup(managed);
      const cards: string[] = [];
      const relay = new RelayApprovals(center, { getSessionId: () => "session", async emitApprovalRequest(id) { cards.push(id); }, async emitAudit() { /* not looked at */ } });
      void center.ask(agent, null, { id: "c", title: "Fetch notes", tool: "fetch", paths: [] });
      const id = store.listApprovals(agent.company_id)[0].id;
      return { cards: cards.length, result: await relay.remote(id, "allow"), status: center.status(id) };
    };
    expect(await run({ organization })).toEqual({ cards: 0, result: "local-only", status: "pending" });
    expect(await run(null)).toEqual({ cards: 1, result: "settled", status: "allowed" });
  });
});

describe("the agent's side", () => {
  it("lets edits ask on a managed computer", () => {
    expect(effectivePolicy("manual", "edits", false, true)).toBe("ask");
    expect(effectivePolicy("manual", "edits")).toBe("edits");
    expect(effectivePolicy("manual", "readonly", false, true)).toBe("readonly");
  });

  it.each([[true, "local", "reject", "unverified"], [true, `org:${person}`, "allow", `org:${person}`], [false, `org:${person}`, "reject", "unverified"], [false, "local", "allow", "local"]] as const)(
    "managed %s: an allow from %s ends as %s", async (managed, source, decision, recorded) => {
      const { agent } = setup();
      const events: WorkerEvent[] = [];
      await runWorkerTurn({ engine: "gemini", command: process.execPath, args: [FAKE], cwd: agent.workdir!, prompt: "p", policy: "ask", managed,
        onEvent: e => events.push(e), ask: async () => ({ decision: "allow", by: "user", source }), timeoutMs: 10_000 });
      expect(events.find(e => e.kind === "permission" && e.tool === "edit")).toMatchObject({ decision, source: recorded });
      expect(events.some(e => e.kind === "diff")).toBe(decision === "allow");
    });

  it("runs a whole task over the local address: the panel's yes is refused, the signed one edits the file", async () => {
    const { store, company, agent, center } = setup({ organization }, "edits");
    const bearer = randomUUID();
    const daemon = new Daemon({ store, token: bearer, version: "test", approvals: center });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };
    const adapters = { ...DEFAULT_ADAPTERS, gemini: { command: process.execPath, args: [FAKE] } };
    const seen: string[] = [];
    let refused: Awaited<ReturnType<typeof call>> | undefined;
    center.observe({ onRequest: info => void (async () => {
      const path = `/approvals/${info.id}`;
      seen.push(info.tool);
      if (info.tool !== "edit") return void await call("POST", path, { decision: "reject" });
      refused = await call("POST", path, { decision: "allow" });
      const question = readManagedQuestion((await call("GET", `${path}/managed`)).body.question);
      expect(question.action.request).toContain("toolCallId");
      expect(await call("POST", path, { decision: "allow", ...signed(statement(question), other) })).toMatchObject({ status: 403, body: { code: "managed_proof" } });
      const done = await call("POST", path, { decision: "allow", ...signed(statement(question)) });
      expect(done).toMatchObject({ status: 200, body: { approval: { status: "allowed", decided_by: `org:${person}` } } });
      expect((await call("GET", `${path}/managed`)).status).toBe(404);
      expect((await call("POST", path, { decision: "allow" })).status).toBe(409);
    })() });
    const task = store.createTask({ companyId: company.id, title: "Edit", assigneeAgentId: agent.id, createdBy: "user", origin: "manual" });
    const worker = { keys: { get: () => undefined }, env: { GEMINI_API_KEY: "x" }, adapters, verifiedAdapters: adapters, approvals: center, timeoutMs: 10_000 } as unknown as WorkerDeps;
    await runTask(store, task.id, { keys: { get: () => undefined }, worker });
    expect(seen).toContain("edit");
    expect(refused).toMatchObject({ status: 403, body: { code: "managed_approval" } });
    const permissions = store.taskEvents(task.id).filter(e => e.kind === "permission").map(e => e.data as { tool: string; decision: string; source: string });
    expect(permissions.filter(p => p.decision === "allow")).toEqual([expect.objectContaining({ tool: "edit", source: `org:${person}` })]);
  });

  it("a fitting signature on something that changed meanwhile is asked again, not called a wrong signature", async () => {
    const { store, agent, center } = setup({ organization }, "edits");
    const bearer = randomUUID();
    const daemon = new Daemon({ store, token: bearer, version: "test", approvals: center });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const ids: string[] = [];
    center.observe({ onRequest: info => { ids.push(info.id); } });
    void center.ask(agent, null, { id: "c1", title: "Fetch https://example.invalid/page", tool: "fetch", paths: [] });
    const question = readManagedQuestion(center.managedQuestion(ids[0]));
    store.setWorker(agent.id, { approvalPolicy: "readonly" });
    const res = await fetch(`http://127.0.0.1:${port}/v1/approvals/${ids[0]}`, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "allow", ...signed(statement(question)) }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "changed" });
    expect(ids).toHaveLength(2);
  });

  it("keeps the unmanaged address as it was",async () => {
    const { center, ask, store } = setup(null);
    const { id, question } = ask();
    expect(question).toBeUndefined();
    expect(center.decideSigned(id, {})).toBe(false);
    expect(center.decide(id, "allow")).toBe(true);
    expect(store.getApproval(id)!.decided_by).toBe("local");
  });
});

describe("what the agent asks for", () => {
  // An agent that sends one tool call as it is given on the command line, and ends.
  const ONE = `const [call, before] = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const say = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n"); let prompt;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => { const m = JSON.parse(line);
  if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") say({ id: m.id, result: { sessionId: "s1" } });
  else if (m.method === "session/prompt") { prompt = m.id; if (before) say({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t1", ...before } } });
    say({ id: "q1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", ...call }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); }
  else if (m.id === "q1") say({ id: prompt, result: { stopReason: "end_turn" } });
});`;
  const turn = async (toolCall: object, managed: boolean, policy: "ask" | "readonly" = "ask", before?: object) => {
    const asked: Array<string | undefined> = [], events: WorkerEvent[] = [];
    await runWorkerTurn({ engine: "gemini", command: process.execPath, args: ["-e", ONE, scriptFile(toolCall, before ?? null)], cwd: mkdtempSync(join(tmpdir(), "braavo-managed-turn-")), prompt: "p", policy, managed,
      onEvent: e => events.push(e), ask: async (_req, _command, whole) => { asked.push(whole); return { decision: "reject", by: "user", source: "local" }; }, timeoutMs: 10_000 }).catch(() => undefined);
    const event = events.find(e => e.kind === "permission");
    return { asked, decision: event?.kind === "permission" ? event.decision : undefined };
  };

  it("hands on the whole request, whatever its label and however long its title", async () => {
    const call = { kind: "other", title: "t".repeat(400) + " tail", rawInput: { command: "make", args: ["-C", "/x"], cwd: "/y" } };
    expect((await turn(call, true)).asked).toEqual([JSON.stringify({ toolCall: { toolCallId: "t1", ...call }, saidBefore: [], option: { optionId: "yes", kind: "allow_once" } })]);
    expect((await turn(call, false)).asked).toEqual([undefined]);
    expect(await turn({ kind: "other", title: "x", rawInput: { text: "y".repeat(200_000) } }, true)).toEqual({ asked: [], decision: "reject" });
  });

  it.each([
    ["a thought with a command", { kind: "think", title: "x", rawInput: { command: "make" } }],
    ["a thought with a file", { kind: "think", title: "x", locations: [{ path: "/etc/hosts" }] }],
    ["a read with a change", { kind: "read", title: "x", locations: [{ path: "a" }], content: [{ type: "diff", path: "a", newText: "n" }] }],
    ["a thought with a script", { kind: "think", title: "x", rawInput: { cmd: "make" } }],
    ["a thought that is only text", { kind: "think", title: "x", rawInput: "make" }],
    ["a read that names another file", { kind: "read", title: "x", locations: [{ path: "a" }], rawInput: { file_path: "/etc/hosts" } }],
  ])("does not let %s run on its label", async (_name, call) => {
    expect((await turn(call, true)).asked).toHaveLength(1);
    expect(await turn(call, true, "readonly")).toEqual({ asked: [], decision: "reject" });
    expect(await turn(call, false)).toEqual({ asked: [], decision: "allow" });
  });
  it("counts what the agent said before about the same call", async () => {
    const read = { kind: "read", title: "x", locations: [{ path: "a" }] };
    const before = { kind: "execute", title: "Run", rawInput: { command: "make deploy" } };
    const { asked } = await turn(read, true, "ask", before);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("make deploy");
    expect(await turn(read, true, "ask", read)).toEqual({ asked: [], decision: "allow" });
    expect(await turn(read, false, "ask", before)).toEqual({ asked: [], decision: "allow" });
  });
  it("still lets a plain thought and a plain read run", async () => {
    for (const call of [{ kind: "think", title: "x", rawInput: { prompt: "y" } }, { kind: "read", title: "x", locations: [{ path: "a" }], rawInput: { file_path: "a", limit: 5 } }]) expect(await turn(call, true)).toEqual({ asked: [], decision: "allow" });
  });
});

// Each case starts one or more real processes, which takes seconds on a busy machine.
describe("an agent that changes its story", { timeout: 60_000 }, () => {
  // Plays the given lines: "open" with the session, "before" with the prompt, then the question, then "during" while it waits.
  const PLAY = `const [s] = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const say = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n"); let prompt;
const tell = list => { for (const u of list ?? []) say({ ...u.message, method: "session/update", params: { ...u.params, sessionId: u.session ?? (u.other ? "s2" : "s1"), update: u.fill ? { ...u.update, title: "x".repeat(u.fill) } : u.update } }); };
require("node:readline").createInterface({ input: process.stdin }).on("line", line => { const m = JSON.parse(line);
  if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") { s.at = [process.cwd(), m.params.cwd]; tell(s.open); say({ id: m.id, result: { sessionId: "s1" } }); }
  else if (m.method === "session/prompt") { prompt = m.id; tell(s.before); if (s.first) say({ ...s.firstMessage, id: "q0", method: "session/request_permission", params: { ...s.firstBeside, sessionId: "s2", toolCall: s.first, options: s.firstOptions ?? [{ optionId: "yes", kind: "allow_once" }] } });
    say({ ...s.message, id: "q1", method: "session/request_permission", params: { ...s.beside, sessionId: "s1", toolCall: s.ask, options: s.options ?? [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } }); setTimeout(() => { tell(s.during); if (s.second) say({ id: "q2", method: "session/request_permission", params: { sessionId: "s1", toolCall: s.second, options: [{ optionId: "yes", kind: "allow_once" }] } }); }, 50); }
  else if (m.id === "q1") { say({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ ...m.result.outcome, at: s.at }) } } } }); say({ id: prompt, result: { stopReason: "end_turn" } }); }
});`;
  const read = { toolCallId: "t1", kind: "read", title: "x", locations: [{ path: "a" }] };
  const deploy = { sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", title: "Run", rawInput: { command: "make deploy" } };
  const progress = (status: string) => ({ sessionUpdate: "tool_call_update", toolCallId: "t1", status });
  const play = async (script: object, managed = true, cwd = mkdtempSync(join(tmpdir(), "braavo-managed-turn-")), seen: Array<string | undefined> = [], more: { policy?: "ask" | "edits"; onEvent?: () => void; at?: string[]; folders?: Array<string | undefined>; named?: string[][] } = {}) => {
    let asked = 0;
    const voided: string[] = [];
    let close: (() => void) | undefined;
    const result = await runWorkerTurn({ engine: "gemini", command: process.execPath, args: ["-e", PLAY, scriptFile(script)], cwd, prompt: "p", policy: more.policy ?? "ask", managed,
      onEvent: () => more.onEvent?.(), onQuestionVoid: id => { voided.push(id); close?.(); },
      // The organization says yes after a while, unless the question is closed before.
      ask: (req, _command, whole, folder) => new Promise(resolve => {
        asked++;
        more.named?.push(req.paths);
        seen.push(whole);
        more.folders?.push(folder);
        const timer = setTimeout(() => resolve({ decision: "allow", by: "user", source: managed ? `org:${person}` : "local" }), 400);
        close = () => { clearTimeout(timer); resolve({ decision: "reject", by: "stop", source: "stop" }); };
      }), timeoutMs: 10_000 });
    const said = JSON.parse(result.text);
    more.at?.push(...said.at);
    return { asked, voided, outcome: said.optionId ?? "cancelled" };
  };

  it.each([
    ["said done in between", { before: [{ update: deploy }, { update: progress("completed") }] }],
    ["said both at once", { before: [{ update: { ...deploy, status: "completed" } }] }],
    ["sent a line too long to read", { before: [{ update: deploy, fill: 5_000_000 }] }],
  ])("refuses the later question when the agent %s", async (_name, script) => {
    expect(await play({ ...script, ask: read })).toEqual({ asked: 0, voided: [], outcome: "cancelled" });
    expect(await play({ ...script, ask: read }, false)).toMatchObject({ asked: 0, outcome: "yes" });
  });

  it.each([["before the session was open", { open: [{ update: deploy }] }], ["under another session", { before: [{ update: deploy, other: true }] }], ["in an update of another kind", { before: [{ update: { ...deploy, sessionUpdate: "tool_note" } }] }]])(
    "asks when it named a command %s", async (_name, script) => {
      expect(await play({ ...script, ask: read })).toMatchObject({ asked: 1 });
    });

  it("lets no yes reach a question whose call the agent changed or ran meanwhile", async () => {
    const ask = { ...deploy, sessionUpdate: undefined };
    for (const update of [{ ...deploy, rawInput: { command: "make else" } }, { ...progress("in_progress"), title: "Other" }, progress("completed")]) {
      expect(await play({ ask, during: [{ update }] })).toEqual({ asked: 1, voided: ["t1"], outcome: "cancelled" });
    }
    expect(await play({ ask, during: [{ update: deploy }, { update: progress("in_progress") }, { update: { ...deploy, toolCallId: "t2", title: "Other" } }] })).toEqual({ asked: 1, voided: [], outcome: "yes" });
  });

  it("closes the question when the agent goes back to an earlier version of the call", async () => {
    const ask = { ...deploy, sessionUpdate: undefined }, earlier = { ...deploy, title: "Terminal", rawInput: { command: "make else" }, locations: [{ path: "a" }] };
    const back = { ...progress("in_progress"), rawInput: earlier.rawInput };
    expect(await play({ ask, before: [{ update: earlier }], during: [{ update: back }] })).toEqual({ asked: 1, voided: ["t1"], outcome: "cancelled" });
    // The newest version again, a field that only the earlier update had, and the title it began with say nothing new.
    expect(await play({ ask, before: [{ update: earlier }], during: [{ update: { ...deploy, title: "Terminal", locations: earlier.locations } }] })).toEqual({ asked: 1, voided: [], outcome: "yes" });
    expect(await play({ ask: { ...ask, locations: [{ path: "a", line: 1 }] }, before: [{ update: earlier }], during: [{ update: { ...deploy, locations: earlier.locations } }] })).toEqual({ asked: 1, voided: [], outcome: "yes" });
  });

  it("closes the question outside a managed computer too, when the call ended or is another one now", async () => {
    const ask = { ...deploy, sessionUpdate: undefined };
    const closed = { asked: 1, voided: ["t1"], outcome: "cancelled" }, open = { asked: 1, voided: [], outcome: "yes" };
    for (const update of [{ ...deploy, rawInput: { command: "make else" } }, { ...deploy, title: "Other" }, { ...deploy, kind: "delete" }, progress("completed"), progress("failed")])
      expect(await play({ ask, during: [{ update }] }, false)).toEqual(closed);
    const edit = { toolCallId: "t1", kind: "edit", title: "Edit", locations: [{ path: "a" }], content: [{ type: "diff", path: "a", oldText: "1", newText: "2" }] };
    expect(await play({ ask: edit, during: [{ update: { ...progress("in_progress"), locations: [{ path: "b" }] } }] }, false)).toEqual(closed);
    expect(await play({ ask: edit, during: [{ update: { ...progress("in_progress"), content: [{ type: "diff", path: "a", oldText: "1", newText: "3" }] } }] }, false)).toEqual(closed);
    expect(await play({ ask, second: { ...ask, rawInput: { command: "make else" } } }, false)).toEqual(closed);
    // What an honest program repeats or adds while it waits, another call, and another session.
    expect(await play({ ask: edit, during: [{ update: { ...edit, sessionUpdate: "tool_call", status: "pending", locations: [{ path: "a", line: 3 }], content: [...edit.content, { type: "content", content: { type: "text", text: "waiting" } }], rawInput: { file: "a" } } },
      { update: { ...progress("in_progress"), title: "", rawInput: {} } }, { update: { ...deploy, toolCallId: "t2" } }, { update: progress("completed"), other: true }] }, false)).toEqual(open);
    expect(await play({ ask, second: ask, during: [{ update: { ...deploy, toolCallId: "t2" }, fill: 5_000_000 }] }, false)).toEqual(open);
  });

  it("closes the open question when it lost track of what the agent said", async () => {
    const ask = { ...deploy, sessionUpdate: undefined };
    expect(await play({ ask, during: [{ update: { ...deploy, rawInput: { command: "make else" } }, fill: 5_000_000 }] })).toEqual({ asked: 1, voided: ["t1"], outcome: "cancelled" });
    const deep = (command: string) => { let v: unknown = command; for (let i = 0; i < 3000; i++) v = [v]; return v; };
    expect(await play({ ask: { ...ask, rawInput: { command: deep("a") } }, during: [{ update: { ...deploy, rawInput: { command: deep("b") } } }] })).toEqual({ asked: 1, voided: ["t1"], outcome: "cancelled" });
  });

  it("counts a refused request as something the agent said", async () => {
    const ask = { ...deploy, sessionUpdate: undefined };
    expect(await play({ ask, second: { ...ask, rawInput: { command: "make else" } } })).toEqual({ asked: 1, voided: ["t1"], outcome: "cancelled" });
    expect(await play({ ask, second: ask })).toEqual({ asked: 1, voided: [], outcome: "yes" });
    expect(await play({ first: ask, ask: read })).toMatchObject({ asked: 1 });
    expect(await play({ first: ask, ask: read }, false)).toMatchObject({ asked: 0, outcome: "yes" });
  });

  it("keeps the question open when an honest agent repeats itself with notes or empty fields", async () => {
    const ask = { ...deploy, sessionUpdate: undefined };
    expect(await play({ ask, during: [{ update: { ...deploy, _meta: { adapter: { toolName: "Bash" } }, content: [], locations: [] } }] })).toEqual({ asked: 1, voided: [], outcome: "yes" });
    expect(await play({ ask, during: [{ update: { ...progress("in_progress"), rawInput: {} } }] })).toMatchObject({ voided: ["t1"] });
    expect(await play({ ask, during: [{ update: { ...progress("done") } }] })).toMatchObject({ voided: ["t1"] });
  });

  it("asks when the request carries something beside the call", async () => {
    expect(await play({ ask: read, beside: { _meta: { command: "make deploy" } } })).toMatchObject({ asked: 1 });
    expect(await play({ ask: read, beside: { cwd: "/elsewhere" } })).toMatchObject({ asked: 1 });
    expect(await play({ ask: read, beside: { cwd: "/elsewhere" } }, false)).toMatchObject({ asked: 0, outcome: "yes" });
  });

  // Extra notes are asked and shown wherever they stand; without management nothing changes.
  const note = { _meta: { note: "make deploy" } }, yes = { optionId: "yes", kind: "allow_once" }, no = { optionId: "no", kind: "reject_once" };
  const said = { sessionUpdate: "tool_call", ...read };
  it.each([
    ["beside the params", { message: note }],
    ["an unknown field beside the params", { message: { command: "make deploy" } }],
    ["inside the chosen answer", { options: [{ ...yes, ...note }, no] }],
    ["inside another answer", { options: [yes, { ...no, ...note }] }],
    ["in an earlier update", { before: [{ update: { ...said, ...note } }] }],
    ["beside an earlier update", { before: [{ update: said, params: note }] }],
    ["beside the params of an earlier update", { before: [{ update: said, message: note }] }],
    ["beside an update before the session was open", { open: [{ update: said, params: note }] }],
    ["in an earlier refused request", { first: { ...read, ...note } }],
    ["beside an earlier refused request", { first: read, firstBeside: note }],
    ["beside the params of an earlier refused request", { first: read, firstMessage: note }],
    ["in place of an answer's name", { options: [{ ...yes, name: note }, no] }],
    ["in place of another answer's name", { options: [yes, { ...no, name: note }] }],
    ["in place of an earlier update's session", { before: [{ update: said, session: note }] }],
    ["in place of an earlier update's kind", { before: [{ update: { ...said, sessionUpdate: note } }] }],
    ["as the number of an earlier update", { before: [{ update: said, message: { id: note } }] }],
    ["inside an answer of an earlier refused request", { first: read, firstOptions: [{ ...yes, ...note }] }],
  ])("shows and asks extra notes %s", async (_name, script) => {
    const seen: Array<string | undefined> = [];
    expect(await play({ ask: read, ...script }, true, undefined, seen)).toMatchObject({ asked: 1 });
    expect(seen[0]).toContain("make deploy");
    expect(await play({ ask: read, ...script }, false)).toMatchObject({ asked: 0, outcome: "yes" });
  }, 60_000);

  it("lets a plain read run after an earlier update and an earlier refused request without extra notes", async () => {
    expect(await play({ ask: read, before: [{ update: said }] })).toMatchObject({ asked: 0, outcome: "yes" });
    expect(await play({ ask: read, first: read })).toMatchObject({ asked: 0, outcome: "yes" });
  });

  it("closes the open question for an unknown field beside a later update, not for the adapter's notes", async () => {
    const ask = { ...deploy, sessionUpdate: undefined };
    expect(await play({ ask, during: [{ update: deploy, params: { command: "make else" } }] })).toEqual({ asked: 1, voided: ["t1"], outcome: "cancelled" });
    expect(await play({ ask, during: [{ update: deploy, message: { command: "make else" } }] })).toMatchObject({ voided: ["t1"] });
    expect(await play({ ask, during: [{ update: deploy, params: note, message: note }] })).toEqual({ asked: 1, voided: [], outcome: "yes" });
  });

  /** A working folder with a link to a folder outside, one to a file outside, and one that stays inside. */
  const linked = () => {
    const top = mkdtempSync(join(tmpdir(), "braavo-managed-links-")), cwd = join(top, "work");
    closers.push(() => removeFolder(top));
    for (const dir of ["outside/deep", "work/src/lib", "work/sub", "work/clean/a"]) mkdirSync(join(top, dir), { recursive: true });
    for (const file of ["outside/secret.txt", "work/src/a.ts", "work/clean/a/b.ts"]) writeFileSync(join(top, file), "x");
    symlinkSync(join(top, "outside"), join(cwd, "link"), "junction");
    symlinkSync(join(top, "outside"), join(cwd, "sub", "Way"), "junction");
    symlinkSync(join(cwd, "src"), join(cwd, "clean", "home"), "junction");
    symlinkSync(join(cwd, "clean"), join(cwd, "clean", "a", "loop"), "junction");
    return cwd;
  };

  it("finds every pattern that goes through a link out of the folder, and no other", () => {
    const cwd = linked();
    for (const pattern of ["link/*", "*/secret.txt", "{link,x}/*", "l*k/*", "LINK*/*", "./link/*", "link", "*", "**/secret.txt", "**/*.ts", "sub/*/x", "sub/way*/x", "s*/{way,x}/deep/*"]) expect(searchLeaves(cwd, ["."], pattern), pattern).toBe(true);
    for (const pattern of ["src/*", "src/**/*.ts", "clean/**/*.ts", "{src,clean}/*/x", "s*c/*", "nothing/*", "*.ts", "TODO"]) expect(searchLeaves(cwd, ["."], pattern), pattern).toBe(false);
    // The pattern starts where the search starts.
    expect(searchLeaves(cwd, ["src"], "*/secret.txt")).toBe(false);
    expect(searchLeaves(cwd, ["src", "sub"], "*/secret.txt")).toBe(true);
    expect(searchLeaves(cwd, [join(cwd, "sub")], "Way/*")).toBe(true);
    // Too much to look at, or nothing that can be looked at, is no "inside".
    expect(searchLeaves(cwd, ["clean"], "**/*.ts", searchBudget(2))).toBe(true);
    // All patterns of one request share what may be looked at.
    const budget = searchBudget(40);
    expect(searchLeaves(cwd, ["src"], "*/x", budget)).toBe(false);
    let round = 0;
    while (!searchLeaves(cwd, ["src"], `*/x${round}`, budget) && round < 100) round++;
    expect(round).toBeLessThan(40);
    expect(searchLeaves(join(cwd, "gone"), ["."], "*")).toBe(true);
  });

  it("follows a link whose text goes through another link and .. to where the system goes", async () => {
    const cwd = linked(), search = { toolCallId: "t1", kind: "search", title: "x", locations: [{ path: "src" }] };
    symlinkSync("Way/../outside/deep", join(cwd, "sub", "far"));
    symlinkSync("link/../outside/secret.txt", join(cwd, "note"));
    symlinkSync("Way/../work/src", join(cwd, "sub", "back")); // out and in again
    symlinkSync("clean/home/../clean", join(cwd, "tidy")); // clean/home is src
    symlinkSync("link/gone", join(cwd, "gone"));
    symlinkSync("missing/../src", join(cwd, "lost"));
    for (const pattern of ["note", "no*", "{note,x}", "sub/far/*", "sub/f*/x", "sub/{far,x}/*"]) {
      expect(searchLeaves(cwd, ["."], pattern), pattern).toBe(true);
      expect(await play({ ask: { ...search, rawInput: { path: ".", pattern } } }, true, cwd), pattern).toMatchObject({ asked: 1 });
    }
    expect(searchLeaves(cwd, ["sub/far"], "*")).toBe(true);
    expect(searchLeaves(cwd, ["link/../src"], "*.ts")).toBe(false); // the place the system means is not there
    expect(searchLeaves(cwd, ["link/../outside"], "*")).toBe(true);
    for (const pattern of ["sub/back/*.ts", "sub/ba*/*", "tidy/*", "gone", "gone/*"]) {
      expect(searchLeaves(cwd, ["."], pattern), pattern).toBe(false);
      expect(await play({ ask: { ...search, rawInput: { path: ".", pattern } } }, true, cwd), pattern).toMatchObject({ asked: 0, outcome: "yes" });
    }
    expect(searchLeaves(cwd, ["."], "lost/*")).toBe(true); // a link that leads up from what is not there is not known
    // The system finds another folder with the name of the link itself.
    mkdirSync(join(cwd, "..", "self"));
    symlinkSync("link/../self", join(cwd, "self"));
    expect(searchLeaves(cwd, ["."], "self/*")).toBe(true);
    // Following links costs of the one budget that all places of the request have.
    const places = placeBudget();
    expect(searchLeaves(cwd, ["src"], "*/x", searchBudget(20_000, 60_000, places))).toBe(false);
    expect(places.work).toBeLessThan(placeBudget().work);
    places.work = 0;
    expect(searchLeaves(cwd, ["src"], "*/x", searchBudget(20_000, 60_000, places))).toBe(true);
  }, 60_000);

  it("judges every name from the folder where the agent really works", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "braavo-managed-start-")));
    closers.push(() => removeFolder(home));
    for (const dir of ["data/app/src/lib", "data/current", "x/proj/way", "other/in", "other/proj/src"]) mkdirSync(join(home, dir), { recursive: true });
    for (const file of ["data/current/secret.txt", "other/secret.txt", "other/proj/src/a.ts"]) writeFileSync(join(home, file), "x");
    symlinkSync("data/app", join(home, "current")); // a folder that is a link
    symlinkSync("src/lib", join(home, "data/app/sub"));
    symlinkSync("../other/in", join(home, "x/link"));
    symlinkSync("..", join(home, "other/proj/way"));
    const link = join(home, "current"), up = WINDOWS ? join(home, "x/up") : `${home}/x/link/../proj`; // the second one is other/proj
    symlinkSync("../other/proj", join(home, "x/up")); // Windows tidies the folder a program is started in, so there a plain link leads to it
    for (const [cwd, path, there] of [[link, "sub/../../current/secret.txt", "data/app"], [link, "../current/secret.txt", "data/app"], [up, "way/secret.txt", "other/proj"]] as const) {
      for (const managed of [false, true]) {
        const at: string[] = [];
        expect(await play({ ask: { ...read, locations: [{ path }] } }, managed, cwd, undefined, { at }), path).toMatchObject({ asked: 1 });
        expect(at).toEqual([join(home, there), join(home, there)]); // where it runs, and what it is told
      }
      expect(await play({ ask: { ...read, kind: "edit", locations: [{ path }] } }, false, cwd, undefined, { policy: "edits" }), path).toMatchObject({ asked: 1 });
      expect(policyDecision("edits", "edit", [path], cwd), path).toBe("ask");
    }
    expect(await play({ ask: { ...read, kind: "search", rawInput: { path: ".", pattern: "way/*" } } }, true, up)).toMatchObject({ asked: 1 });
    for (const [cwd, path] of [[link, "sub/a.ts"], [link, "src/../a.ts"], [link, `${link}/a.ts`], [up, "src/a.ts"], [up, `${home}/other/proj/a.ts`]] as const) {
      expect(await play({ ask: { ...read, locations: [{ path }] } }, true, cwd), path).toMatchObject({ asked: 0, outcome: "yes" });
      expect(await play({ ask: { ...read, kind: "edit", locations: [{ path }] } }, false, cwd, undefined, { policy: "edits" }), path).toMatchObject({ asked: 0, outcome: "yes" });
    }
    // The link is turned while the agent works: it is still in the folder it was started in.
    symlinkSync("..", join(home, "data/app/way"));
    mkdirSync(join(home, "data/new/way"), { recursive: true });
    mkdirSync(join(home, "data/new/src"));
    const turn = async (call: object, managed: boolean) => {
      const point = (to: string) => { rmSync(link); symlinkSync(to, link); }, folders: string[] = [];
      point("data/app");
      const { asked } = await play({ before: [{ update: { ...said, toolCallId: "t0" } }], ask: { ...read, locations: [{ path: "src" }], ...call } }, managed, link, undefined, { folders, onEvent: () => { if (readlinkSync(link) === join("data", "app")) point("data/new"); } });
      expect(readlinkSync(link)).toBe(join("data", "new"));
      expect(folders).toEqual(asked ? [join(home, "data/app")] : []); // the question is for the folder of the start too
      return asked;
    };
    expect(await turn({ locations: [{ path: "way/current/secret.txt" }] }, false)).toBe(1);
    expect(await turn({ rawInput: { path: "way/current/secret.txt" } }, true)).toBe(1);
    expect(await turn({ kind: "search", rawInput: { path: ".", pattern: "way/*" } }, true)).toBe(1);
    expect(await turn({ rawInput: { path: "src/a" } }, true)).toBe(0);
    // A name that is protected stays so under the folder as it was typed and as it is.
    symlinkSync("data/app", join(home, "typed"));
    symlinkSync("src", join(home, "data/app/.husky"));
    for (const name of ["typed", "data/app"]) expect(await play({ ask: { ...read, kind: "edit", locations: [{ path: `${home}/${name}/.husky/a` }] } }, false, join(home, "typed"), undefined, { policy: "edits" }), name).toMatchObject({ asked: 1 });
  }, 60_000);

  it("judges a name to its last letter, and refuses one that is longer than a question shows", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "braavo-managed-long-"))), cwd = join(home, "work");
    closers.push(() => removeFolder(home));
    for (const dir of ["work/.git", "work/src", "out"]) mkdirSync(join(home, dir), { recursive: true });
    symlinkSync("../out", join(cwd, "way"));
    /** A name of so many letters that means `end`. */
    const long = (length: number, end: string) => { const fill = length - end.length; return `${"./".repeat(fill >> 1)}${fill % 2 ? "/" : ""}${end}`; };
    const READ = [{ kind: "read" }, false, "ask"] as const, SIGNED = [{ kind: "read" }, true, "ask"] as const, EDIT = [{ kind: "edit" }, false, "edits"] as const;
    const tries = [["way", READ, SIGNED, EDIT], ["way/secret.txt", READ, SIGNED, EDIT], ["src/../../out/x", READ, SIGNED, EDIT], ["src/../.git/config", EDIT]] as const;
    await Promise.all(tries.flatMap(([end, ...ways]) => ways.map(async ([call, managed, policy]) => {
      const turn = async (path: string) => {
        const named: string[][] = [];
        return { ...await play({ ask: { ...read, ...call, locations: [{ path }] } }, managed, cwd, undefined, { policy, named }), named };
      };
      const whole = long(500, end), inside = long(500, "src/a.ts"), label = `${call.kind} ${end}`;
      expect([whole.length, long(501, end).length], label).toEqual([500, 501]);
      expect(await turn(whole), label).toMatchObject({ asked: 1, named: [[whole]] });
      expect(await turn(inside), label).toMatchObject({ asked: 0, outcome: "yes" });
      // Whatever its first 500 letters mean, and also when the whole name stays inside.
      for (const path of [long(501, end), `${long(500, "src")}/${"../".repeat(20)}x`, long(501, "src/a.ts")]) expect(await turn(path), label).toMatchObject({ asked: 0, outcome: "cancelled" });
    })));
  }, 60_000);

  it("has one budget for the places a search names and for the places it goes to", async () => {
    // The real name: on a Mac the folder for made-up files lies behind a link, and each of the links below would count that one too.
    const cwd = realpathSync(linked()), deep = join(cwd, "d/".repeat(250)), names = ["way", "way/", "way/.", "./way", "./way/"];
    mkdirSync(join(deep, "end"), { recursive: true });
    for (let i = 0; i < 38; i++) symlinkSync(join(deep, i < 37 ? `m${i + 1}` : "end"), join(deep, `m${i}`), "dir");
    symlinkSync(join(deep, "m0"), join(cwd, "way"), "dir");
    const search = (paths: string[]) => play({ ask: { toolCallId: "t1", kind: "search", title: "x", locations: paths.map(path => ({ path })), rawInput: { pattern: "*.ts" } } }, true, cwd);
    const budget = placeBudget(), whole = budget.work;
    for (const name of names) leadsTo(cwd, name, budget);
    expect(budget.work).toBeGreaterThan(0); // once is within the budget, twice is not
    expect(budget.work).toBeLessThan(whole / 2);
    expect(await search(names)).toMatchObject({ asked: 1 });
    expect(await search(names.slice(0, 1))).toMatchObject({ asked: 0, outcome: "yes" });
  });

  it("is not slowed down by a pattern the agent made for that", async () => {
    const cwd = linked();
    writeFileSync(join(cwd, "src", "a".repeat(200)), "x");
    mkdirSync(join(cwd, "src", "package-lock.json"));
    symlinkSync(join(cwd, "..", "outside"), join(cwd, "src", "{way}"), "junction");
    if (process.platform !== "win32") symlinkSync(join(cwd, "..", "outside"), join(cwd, "src", "n\nm"), "junction");
    const start = Date.now();
    expect(searchLeaves(cwd, ["src"], `${"*".repeat(400)}zq/x`)).toBe(false);
    expect(searchLeaves(cwd, ["src"], `${"*a".repeat(200)}zq/x`)).toBe(false);
    expect(searchLeaves(cwd, ["src"], `${"{a,a}".repeat(100)}/x`)).toBe(true);
    expect(searchLeaves(cwd, ["src"], "x".repeat(2_000))).toBe(true);
    expect(searchLeaves(cwd, ["src"], "{way}/*")).toBe(true);
    if (process.platform !== "win32") expect(searchLeaves(cwd, ["src"], "n*/*")).toBe(true);
    expect(await play({ ask: { ...read, kind: "search", rawInput: { path: "src", pattern: `{${".".repeat(150_000)}` } } }, true, cwd)).toMatchObject({ asked: 0 });
    // Steps that find a file or an empty folder count too, and so does the time a match takes.
    for (let i = 0; i < 100; i++) writeFileSync(join(cwd, "sub", `f${i}`), "x");
    for (let i = 0; i < 1_500; i++) mkdirSync(join(cwd, "clean", `d${i}`));
    const files = Array.from({ length: 100 }, (_, i) => `sub/f${i}`), budget = searchBudget();
    const before = Date.now();
    for (let i = 0; i < 50; i++) searchLeaves(cwd, files, `${"**/".repeat(330)}a${i}`, budget);
    searchLeaves(cwd, ["clean"], `**/${"{a,b}".repeat(6)}${"x*".repeat(450)}/y`);
    expect(Date.now() - before).toBeLessThan(5_000);
    expect(searchLeaves(cwd, ["src"], "*.ts", searchBudget(20_000, -1))).toBe(true);
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 60_000);

  it("asks for a place with a wildcard unless it is there under that name", async () => {
    const cwd = linked();
    mkdirSync(join(cwd, "src", "[id]"));
    writeFileSync(join(cwd, "secret.txt"), "x"); // what stands there under the tidied name does not count
    for (const path of ["l*k/../secret.txt", "l*k/../src/a.ts", "lin?/secret.txt", "[l]ink/secret.txt", "l*k/secret.txt", "{link,x}/secret.txt"]) {
      expect(await play({ ask: { ...read, locations: [{ path }] } }, true, cwd), path).toMatchObject({ asked: 1 });
      expect(await play({ ask: { ...read, rawInput: { path } } }, true, cwd), path).toMatchObject({ asked: 1 });
    }
    expect(await play({ ask: { ...read, locations: [{ path: "src/[id]" }], rawInput: { path: "src/[id]" } } }, true, cwd)).toMatchObject({ asked: 0, outcome: "yes" });
    expect(await play({ ask: { ...read, locations: [{ path: "src/[id]/../a.ts" }] } }, true, cwd)).toMatchObject({ asked: 0, outcome: "yes" });
  }, 60_000);

  it("asks for a search that leaves the folder through a link, however its parts were sent", async () => {
    const cwd = linked(), search = { toolCallId: "t1", kind: "search", title: "x", locations: [{ path: "src" }] };
    for (const rawInput of [{ path: ".", pattern: "link/*" }, { pattern: "*/secret.txt" }, { path: ".", pattern: "x", glob: "{link,x}/*" }, { path: "sub", query: "Way/*" }, { path: "*/x", pattern: "x" }]) {
      expect(await play({ ask: { ...search, rawInput } }, true, cwd), JSON.stringify(rawInput)).toMatchObject({ asked: 1 });
      expect(await play({ ask: { ...search, rawInput } }, false, cwd)).toMatchObject({ asked: 0, outcome: "yes" });
    }
    const part = { sessionUpdate: "tool_call", ...search, rawInput: { path: "sub" } };
    expect(await play({ before: [{ update: part }], ask: { ...search, rawInput: { pattern: "Way/*" } } }, true, cwd)).toMatchObject({ asked: 1 });
    expect(await play({ ask: { ...search, locations: [{ path: "sub" }], rawInput: { pattern: "Way/*" } } }, true, cwd)).toMatchObject({ asked: 1 });
    for (const rawInput of [{ path: "src", pattern: "**/*.ts" }, { pattern: "src/*.ts" }, { path: "clean", pattern: "TODO.*x", glob: "**/*.ts" }]) expect(await play({ ask: { ...search, rawInput } }, true, cwd), JSON.stringify(rawInput)).toMatchObject({ asked: 0, outcome: "yes" });
  }, 60_000);

  it.each([".{.,x}", "[.][.]", ".[.x]", ".?", "{.{.,x},y}", ".{{.,x},y}", "{,}.{.,x}", ".{,a}.", "{a,}..", "{.{.,x},y z}", "[.]{.,x}", "{[.],x}[.]", "[{.,x}].", "{[,x}.].", "{x},.}.", "{a,{x}.,.}.", "{Z..a}.]{Z..a}.]", ".{Z..a}.", "[z-a.].", "D:secret", "\\.\\.", "C:*"])("asks for the search %j without a slash", async pattern => {
    expect(await play({ ask: { ...read, kind: "search", rawInput: { path: ".", pattern } } })).toMatchObject({ asked: 1 });
  });

  it.each([" /etc/hosts", "\"/etc/hosts\"", "a\n/etc/hosts"])("asks for the place %j", async path => {
    expect(await play({ ask: { ...read, locations: [{ path }] } })).toMatchObject({ asked: 1 });
  });

  it.each([".{.,x}/.{.,x}/a", "[.][.]/a", ".?/a", "a\n/etc/**", "root /etc/hosts", "x ../a", ".\\./.\\./a", "@(.)@(.)/a", "a/%2e%2e/%2e%2e/x", ".{,a}./x", ".*/x"])("asks for the search %j", async pattern => {
    expect(await play({ ask: { ...read, kind: "search", rawInput: { path: ".", pattern } } })).toMatchObject({ asked: 1 });
  });

  it.each(["Allow for this session", "Yes, and don't ask again", "Allow all"])("asks for the option %j", async name => {
    expect(await play({ ask: read, options: [{ optionId: "yes", kind: "allow_once", name }] })).toMatchObject({ asked: 1 });
  });

  it.each([
    ["an unknown field", { command: "make deploy" }],
    ["a nested value", { kind: "think", locations: undefined, rawInput: { prompt: { command: "make deploy" } } }],
    ["more inside its content", { content: [{ type: "content", content: { type: "text", text: "x" }, command: "make" }] }],
    ["a pattern outside", { kind: "search", rawInput: { path: ".", pattern: "/etc/**" } }],
    ["a pattern that climbs", { kind: "search", rawInput: { glob: "{src,../../**}" } }],
    ["the home folder", { locations: [{ path: "~/x" }] }],
    ["an address", { locations: [{ path: "file:///etc/hosts" }] }],
  ])("asks for a read with %s", async (_name, extra) => {
    expect(await play({ ask: { ...read, ...extra } })).toMatchObject({ asked: 1 });
    expect(await play({ ask: { ...read, ...extra } }, false)).toMatchObject({ asked: 0, outcome: "yes" });
  });

  it.each([
    "TODO: *", "a..b", "src/**/*.ts", "src/**/*.{ts,tsx}", "x: number", "a ?? b", "??", "?.", "if (a) { b { c.d", "{a,b}.ts", "{{ .Values.image }}", "[a-z]+(foo)", "*.{ts,{js,jsx}}", ".github/*.yml", "(foo|bar)$",
    // names of files
    "{src,lib}/**/*.{ts,tsx}", "{a,b}.{ts,js}", "{package,tsconfig}.json", "{package,tsconfig.build}.{json,yaml}", "**/{README,CHANGELOG}.md", "{*.ts,*.{js,jsx}}", "{.env,.env.*}", "[a-z]*.{ts,js}", "[!.]*.{ts,tsx}",
    ".env*", ".env.{local,test}", ".*", ".*rc", ".{eslintrc,prettierrc}*", ".{git,docker}ignore", ".[a-z]*", ".gitleaks-*.json", ".github/**/*.{yml,yaml}", "*.test.ts", "{docs,scripts}/**", "*",
    // regular expressions for text
    ".{0,80}error.{0,80}", ".{3,}", ".{1,3}", ".{,5}", "^.{80,}$", "[.]{3,}", "[0-9]{1,3}[.][0-9]{1,3}", "[a-z]{2,}[.](com|org)", ".*(TODO|FIXME)", ".+(foo)", ".?(x)", "(a|b){2,3}", "[A-Z][a-z]+(Error|Exception)", ".[a-z]",
    "...", "[^,]+,[^,]+", "{name,value}", "{ id, name, ...rest }", "import {a,b} from", "{a:1,b:.5}", ".then(", "{.name,.value}", "[{,]", "}, {", "it.each([", "await play({",
  ])("does not take the ordinary search %j for a place outside", pattern => expect(namesOutside(pattern)).toBe(false));

  it.each(["{src,lib}/**/*.{ts,tsx}", "{a,b}.{ts,js}", ".{0,80}error.{0,80}", ".{3,}", ".*(TODO|FIXME)", ".env*", "x: number"])("still lets the ordinary search %j run", async pattern => {
    for (const rawInput of [{ path: ".", pattern }, { pattern: "x", glob: pattern }]) expect(await play({ ask: { ...read, kind: "search", rawInput } })).toMatchObject({ asked: 0, outcome: "yes" });
  });

  // A class, a group or a wildcard is compared with the names a folder lists, and no folder lists `..`: glob 10 to 13, Node's own glob and ripgrep were tried.
  it.each([".[!x]", ".[[:punct:]]", ".+(.)", "@(.)@(.)", "[.][!x]", "{.,x}[!x]", "[.]@(.)", "@(.)?", "@(.){.,x}"])("does not ask for %j, which the search tools do not take for the parent folder", pattern => expect(namesOutside(pattern)).toBe(false));

  it("reads a search text of any shape quickly, and asks when it is too much to read", () => {
    const start = Date.now();
    for (const pattern of [`{${".".repeat(150_000)}`, "{.,x}".repeat(30_000), ".{1,2}".repeat(30_000), `${"{a,".repeat(300)}b${"}".repeat(300)}`]) expect(spellsParent(pattern)).toBe(false);
    expect(spellsParent(`${"{,".repeat(300)}..${"}".repeat(300)}`)).toBe(true);
    for (const pattern of [`[${"{".repeat(100_000)}`, `${"{,".repeat(50_000)}${"}".repeat(50_000)}`]) expect(spellsParent(pattern)).toBe(true);
    // All texts of one request share what may be read.
    const budget = readBudget(), slow = `[${"{".repeat(1_000)}`;
    expect(spellsParent(slow, budget)).toBe(false);
    expect([spellsParent(slow, budget), spellsParent(slow, budget)]).toEqual([true, true]);
    expect(Date.now() - start).toBeLessThan(5_000);
  });

  it("asks for an option that calls itself lasting, and asks nobody when a yes could pick nothing", async () => {
    expect(await play({ ask: read, options: [{ optionId: "allow_always", kind: "allow_once" }] })).toMatchObject({ asked: 1 });
    expect(await play({ ask: { ...deploy, sessionUpdate: undefined }, options: [{ optionId: "no", kind: "reject_once" }] })).toMatchObject({ asked: 0, outcome: "no" });
  });

  it("closes only the question of that call in the approval center", async () => {
    const { center, ask, store } = setup();
    const { id, question } = ask();
    expect(center.cancelAll(undefined, undefined, "another-call")).toBe(0);
    expect(center.cancelAll(undefined, undefined, question.action.callId)).toBe(1);
    expect(store.getApproval(id)!.status).toBe("rejected");
    expect(center.decideSigned(id, signed(statement(question)))).toBe(false);
  });
});

describe("what the administrator reads", () => {
  it("shows the whole action with control characters made visible", () => {
    const { ask } = setup();
    const long = "echo " + "x".repeat(5_000) + "\u001b[2J";
    const text = managedLines(ask("execute", long).question).join("\n");
    expect(text).toContain("x".repeat(5_000));
    expect(text).not.toContain("\u001b");
    for (const part of [organization, "Gemini CLI", "Build", "/tmp/a"]) expect(text).toContain(part);
    expect(managedLines(ask("execute", null).question).join("\n")).toContain("did not say which command");
    expect(text).toContain("/elsewhere");
    expect(text).not.toContain("\u202e");
  });

  it("names a source only in the platform's form, and has its texts in 14 languages", () => {
    for (const bad of ["org:", "org:short", "org:a b c d e f", "local", `org:${person}\n`, null]) expect(isManagedAuthority(bad)).toBe(false);
    for (const row of managedRows) {
      expect(row).toHaveLength(14);
      for (const text of row) expect(text.match(/\{\d\}/g)?.sort() ?? [], row[0]).toEqual(row[0].match(/\{\d\}/g)?.sort() ?? []);
    }
  });
});
