import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiFetch } from "../../forge/client";
import type { Config } from "../../forge/config";
import { prepareCall, type CallOutcome, type UsageSink } from "../provider";
import { accountOf, UsageOutbox, usageReportsEnabled } from "../usage-outbox";
import { expectMode } from "../../test-support/platform";

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
const TOKEN = jwt({ tenantId: "tenant", userId: "owner" });

/** Strict stand-in for POST /api/v1/spend/usage-reports: the member form of client-usage-report.v1, nothing more. */
class Stub {
  readonly bodies: string[] = []; readonly stored = new Map<string, string>();
  /** Forced answers, first come first served; "drop" stores the report and then breaks the connection. */
  readonly next: Array<{ status: number; body?: unknown } | "drop"> = [];
  server!: Server; apiUrl = "";
  async start() {
    this.server = createServer(async (req, res) => {
      let text = ""; for await (const c of req) text += c;
      const answer = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.method !== "POST" || req.url !== "/api/v1/spend/usage-reports") return answer(404, { error: "Not found" });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return answer(401, { error: "Unauthorized" });
      this.bodies.push(text);
      const b = JSON.parse(text);
      const tokens = (v: unknown) => v === null || (Number.isSafeInteger(v) && (v as number) >= 0);
      const valid = Object.keys(b).sort().join() === "callId,inputTokens,model,outputTokens,provider,reportedAt,route,scope,version" &&
        b.version === "client-usage-report.v1" && b.route === "tenant-key" && /^[a-f0-9]{32}\.[a-f0-9-]{36}$/.test(b.callId) &&
        tokens(b.inputTokens) && tokens(b.outputTokens) && (b.inputTokens === null) === (b.outputTokens === null) &&
        !Number.isNaN(Date.parse(b.reportedAt)) && JSON.stringify(b.scope) === JSON.stringify({ companyId: "cmp_platform" });
      if (!valid) return answer(400, { error: "Invalid" });
      const forced = this.next.shift();
      if (forced && forced !== "drop") return answer(forced.status, forced.body ?? {});
      const before = this.stored.get(b.callId);
      if (before !== undefined && before !== text) return answer(409, { status: "conflict" });
      this.stored.set(b.callId, text);
      if (forced === "drop") return void res.destroy();
      answer(before === undefined ? 201 : 200, { status: before === undefined ? "recorded" : "duplicate", costMicros: b.inputTokens === null ? null : "700" });
    });
    this.server.listen(0, "127.0.0.1"); await once(this.server, "listening");
    this.apiUrl = `http://127.0.0.1:${(this.server.address() as { port: number }).port}/api/v1`;
  }
}

let stub: Stub; let dir: string; let file: string; let clock: Date; let outbox: UsageOutbox; let cfg: Config;
const open = () => new UsageOutbox(file, () => clock);
const session = (config = cfg) => {
  const account = accountOf(config);
  return account && { ...account, send: (body: unknown) => apiFetch("/spend/usage-reports", { cfg: config, method: "POST", body, raw: true }) };
};
const flush = (box = outbox, config = cfg) => box.flush(() => session(config));
const link = (box = outbox, platformCompanyId = "cmp_platform") => box.setLink("co_1", { platformCompanyId, apiUrl: cfg.apiUrl, owner: "tenant:owner" });
const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };
const done = (outcome: CallOutcome = { kind: "usage", inputTokens: 10, outputTokens: 5 }, box = outbox) => box.forCompany("co_1").begin({ provider: "GROQ", model: "m" })!(outcome);
const status = () => outbox.status("co_1");

beforeEach(async () => {
  stub = new Stub(); await stub.start();
  dir = mkdtempSync(join(tmpdir(), "usage-")); file = join(dir, "usage-reports.db");
  clock = new Date("2026-12-22T10:00:00.000Z");
  cfg = { apiUrl: stub.apiUrl, token: TOKEN, allowCustomHost: true } as Config;
  outbox = open();
});
afterEach(() => { try { outbox.close(); } catch { /* closed by the test */ } stub.server.close(); rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

it("is off unless the flag is exactly 1", () => {
  expect([undefined, "", "0", "true"].map(v => usageReportsEnabled({ BRAAVO_USAGE_REPORTS: v }))).toEqual([false, false, false, false]);
  expect(usageReportsEnabled({ BRAAVO_USAGE_REPORTS: "1" })).toBe(true);
});

it("reports a call once, owner-only on disk, and counts it only after the server confirmed it", async () => {
  link(); done();
  expectMode(file, 0o600);
  expect(status()).toMatchObject({ reported: 0, notReported: 1 });
  expect(await flush()).toBe(1);
  expect(status()).toMatchObject({ reported: 1, notReported: 0, list: [] });
  expect(await flush()).toBe(0);
  expect(stub.bodies).toHaveLength(1);
  expect(JSON.parse(stub.bodies[0])).toMatchObject({ provider: "GROQ", model: "m", inputTokens: 10, outputTokens: 5 });
});

it("keeps the call id before the call, so a crash leaves an unknown-usage report", async () => {
  link(); outbox.forCompany("co_1").begin({ provider: "GROQ", model: "m" });
  expect(status().list).toMatchObject([{ reason: "call running" }]);
  const { callId } = status().list[0];
  expect(await flush()).toBe(0);
  outbox.close(); outbox = open();
  expect(await flush()).toBe(1);
  expect(JSON.parse(stub.bodies[0])).toMatchObject({ callId, inputTokens: null, outputTokens: null });
});

it("sends the identical body again after a lost answer, also across a restart", async () => {
  link(); done(); stub.next.push("drop");
  expect(await flush()).toBe(0);
  expect(status()).toMatchObject({ reported: 0, notReported: 1 });
  expect(await flush()).toBe(0); // not before its time
  expect(stub.bodies).toHaveLength(1);
  outbox.close(); later(60_000); outbox = open();
  expect(await flush()).toBe(1);
  expect(stub.bodies[1]).toBe(stub.bodies[0]);
  expect(stub.stored.size).toBe(1);
});

it.each([429, 500, 503, 408, 403])("sends again later after %i and stops the pass", async code => {
  link(); done(); later(1); done(); stub.next.push({ status: code });
  expect(await flush()).toBe(0);
  expect(stub.bodies).toHaveLength(1);
  expect(status()).toMatchObject({ reported: 0, notReported: 2, refused: 0 });
  later(60_000);
  expect(await flush()).toBe(2);
  expect(stub.bodies.filter(b => b === stub.bodies[0])).toHaveLength(2);
});

it("a server whose spend cap is off loses no report: it waits and is sent once the cap is on", async () => {
  link(); done(); stub.next.push({ status: 404, body: null });
  expect(await flush()).toBe(0);
  expect(status()).toMatchObject({ reported: 0, notReported: 1, refused: 0 });
  later(60_000);
  expect(await flush()).toBe(1);
  expect(stub.bodies[1]).toBe(stub.bodies[0]);
});

it.each([400, 404, 409])("never sends again by itself after %i", async code => {
  link(); done(); stub.next.push({ status: code, body: { status: code === 404 ? "unknown-scope" : "conflict" } });
  expect(await flush()).toBe(0);
  later(30 * 86_400_000);
  expect(await flush()).toBe(0);
  expect(stub.bodies).toHaveLength(1);
  expect(status()).toMatchObject({ reported: 0, notReported: 1, refused: 1, list: [{ reason: `http ${code}` }] });
  // Only a 404 can be put right by the user.
  expect(outbox.retry("co_1")).toBe(code === 404 ? 1 : 0);
  expect(await flush()).toBe(code === 404 ? 1 : 0);
});

it.each([[200, {}], [201, { status: "duplicate", costMicros: null }], [201, { status: "recorded" }], [201, { status: "recorded", costMicros: 7 }],
  [201, { status: "recorded", costMicros: "-7" }], [204, null], [302, {}]])("does not take %i %j for a confirmation", async (code, body) => {
  link(); done(); stub.next.push({ status: code as number, body });
  expect(await flush()).toBe(0);
  expect(status()).toMatchObject({ reported: 0, notReported: 1 });
});

it("sends nothing without a link, without a sign-in, or signed in as someone else or elsewhere", async () => {
  done();
  expect(await flush()).toBe(0);
  expect(status().list[0].reason).toBe("no platform company linked");
  link();
  for (const other of [{ ...cfg, token: undefined }, { ...cfg, token: "opaque" }, { ...cfg, token: jwt({ tenantId: "tenant", userId: "other" }) }, { ...cfg, apiUrl: `${cfg.apiUrl}/x` }]) {
    expect(await flush(outbox, other as Config)).toBe(0);
  }
  expect(stub.bodies).toHaveLength(0);
  expect(await flush()).toBe(1);
});

it("never moves reports to another platform company once one is stored", async () => {
  link(outbox, "wrong"); done();
  expect(link()).toBe(true);
  expect(await flush()).toBe(1);
  expect(link()).toBe(true);
  expect(link(outbox, "other")).toBe(false);
});

it.each([404, 429, 401, 403])("puts a wrong link right after %i: same call id, new company", async code => {
  // The stub answers 400 to a foreign company, so the wrong link is played by a session of its own.
  link(outbox, "wrong"); done();
  const sent: Array<{ callId: string; scope: { companyId: string } }> = [];
  await outbox.flush(() => ({ ...accountOf(cfg)!, send: async b => { sent.push(b as never); return { status: code, body: {} }; } }));
  expect(sent).toMatchObject([{ scope: { companyId: "wrong" } }]);
  expect(link()).toBe(true);
  outbox.retry("co_1");
  expect(await flush()).toBe(1);
  expect(JSON.parse(stub.bodies[0])).toMatchObject({ callId: sent[0].callId, scope: { companyId: "cmp_platform" } });
});

it.each<[string, () => Promise<{ status: number; body: unknown }>]>([
  ["no answer", async () => { throw new Error("reset"); }], ["500", async () => ({ status: 500, body: {} })],
  ["409", async () => ({ status: 409, body: {} })], ["an unreadable 201", async () => ({ status: 201, body: null })],
])("keeps the link after %s, also when a later try is turned away", async (_name, send) => {
  link(); done();
  await outbox.flush(() => ({ ...accountOf(cfg)!, send }));
  expect(link(outbox, "other")).toBe(false);
  later(60_000); stub.next.push({ status: 404 }); await flush();
  expect(link(outbox, "other")).toBe(false);
});

it("keeps the link while a report is on its way, and after a crash in that moment", async () => {
  link(); done();
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const pass = outbox.flush(() => ({ ...accountOf(cfg)!, send: async () => { await gate; return { status: 429, body: {} }; } }));
  expect(link(outbox, "other")).toBe(false);
  const second = open(); // what a new daemon finds on disk
  expect(link(second, "other")).toBe(false);
  second.close(); release(); await pass;
  expect(link(outbox, "other")).toBe(true);
});

it.each<[string, string, string[]]>([
  ["another platform company", "tenant:owner", ["cmp_new"]], ["another account", "tenant:other", []],
])("sends nothing under the old link when a company is linked to %s while an earlier send waits", async (_name, owner, expected) => {
  const other = { platformCompanyId: "cmp_other", apiUrl: cfg.apiUrl, owner: "tenant:owner" };
  outbox.setLink("co_2", other); link(outbox, "cmp_old");
  done(); // co_1: its body gets frozen for cmp_old by a first try that is turned away
  await outbox.flush(() => ({ ...accountOf(cfg)!, send: async () => ({ status: 429, body: {} }) }));
  // co_2 has a new call, sent first; co_1 is due again behind it.
  outbox.forCompany("co_2").begin({ provider: "GROQ", model: "m" })!({ kind: "usage", inputTokens: 1, outputTokens: 1 });
  later(60_000);
  const sent: string[] = [];
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const pass = outbox.flush(() => ({ ...accountOf(cfg)!, send: async b => {
    sent.push((b as { scope: { companyId: string } }).scope.companyId);
    if (sent.length === 1) await gate;
    return { status: 201, body: { status: "recorded", costMicros: null } };
  } }));
  expect(sent).toEqual(["cmp_other"]);
  expect(outbox.setLink("co_1", { platformCompanyId: "cmp_new", apiUrl: cfg.apiUrl, owner })).toBe(true);
  release(); await pass;
  expect(sent).toEqual(["cmp_other", ...expected]);
  expect(status()).toMatchObject({ reported: expected.length, notReported: 1 - expected.length });
});

it("ends the pass when the account changes or signs out between two reports", async () => {
  link(); done(); done(); done();
  for (const next of [null, session({ ...cfg, token: jwt({ tenantId: "tenant", userId: "other" }) } as Config), session({ ...cfg, apiUrl: `${cfg.apiUrl}/x` } as Config)]) {
    const before = stub.bodies.length;
    let reads = 0;
    expect(await outbox.flush(() => reads++ < 2 ? session() : next)).toBe(1); // once for the pass, once per report
    expect(stub.bodies).toHaveLength(before + 1);
  }
});

it("does not let a report that is always turned away hold up the others", async () => {
  link(); done(); later(1); done(); stub.next.push({ status: 429 });
  expect(await flush()).toBe(0);
  later(60_000); // both are due; the untried one goes first
  expect(await flush()).toBe(2);
  expect(stub.bodies[1]).not.toBe(stub.bodies[0]);
});

it.each(["ECONNREFUSED", "ENOTFOUND"])("can still move the link when the server was never reached (%s)", async code => {
  link(outbox, "wrong"); done();
  await outbox.flush(() => ({ ...accountOf(cfg)!, send: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); } }));
  expect(link()).toBe(true);
  expect(await flush()).toBe(1);
});

it("resends the stored body itself, not one built again", async () => {
  link(); done(); stub.next.push({ status: 503 }); await flush();
  // As if a newer version built bodies differently: what was sent once stays what is sent.
  const db = (outbox as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
  db.prepare("UPDATE report SET finished_at = ?").run("2026-12-22T09:00:00.000Z");
  later(60_000);
  expect(await flush()).toBe(1);
  expect(stub.bodies[1]).toBe(stub.bodies[0]);
});

it("runs one pass at a time", async () => {
  link(); done();
  await Promise.all([flush(), flush()]);
  expect(stub.bodies).toHaveLength(1);
});

it("does not report a call that was not billed", async () => {
  link(); done({ kind: "no-charge" });
  expect(await flush()).toBe(0);
  expect(status()).toMatchObject({ reported: 0, notReported: 0, noCharge: 1 });
});

it.each([[0, 0], [-1, 5], [1.5, 5], [2_000_000_000, 5], [NaN, 5]])("reports unreadable usage %d/%d as unknown", async (inputTokens, outputTokens) => {
  link(); done({ kind: "usage", inputTokens, outputTokens });
  expect(await flush()).toBe(1);
  expect(JSON.parse(stub.bodies[0])).toMatchObject({ inputTokens: null, outputTokens: null });
});

it("shows a call it could not write down, and writes it when it can", () => {
  link();
  const db = (outbox as unknown as { db: { prepare(sql: string): unknown } }).db;
  const real = db.prepare.bind(db);
  const broken = vi.spyOn(db, "prepare").mockImplementation(sql => { if (sql.startsWith("INSERT")) throw new Error("disk full"); return real(sql); });
  expect(outbox.forCompany("co_1").begin({ provider: "GROQ", model: "m" })).toBeUndefined();
  expect(status()).toMatchObject({ reported: 0, notReported: 1 });
  expect(outbox.evidence("co_1", "2026-12-01T00:00:00.000Z", [])).toBeNull();
  broken.mockRestore(); done();
  outbox.close(); outbox = open();
  expect(status().list.map(r => r.reason)).toContain("not recorded");
});

// ─── evidence for a goal review ───────────────────────────────────────────

const SINCE = "2026-12-01T00:00:00.000Z";
const cost = (input_tokens = 10, output_tokens = 5, model = "m", at = clock.toISOString()) => ({ provider: "GROQ", model, input_tokens, output_tokens, at });

it("states what was reported only when every metered call has its report", async () => {
  expect(outbox.evidence("co_1", SINCE, [])).toBeNull(); // no link
  link(); done(); done({ kind: "unknown" });
  expect(outbox.evidence("co_1", SINCE, [cost()])).toBeNull(); // still waiting
  await flush();
  const all = [cost(), cost(4096, 4096), cost(0, 0)];
  expect(outbox.evidence("co_1", SINCE, all)).toMatchObject({ companyId: "cmp_platform", source: expect.stringMatching(/^[a-f0-9]{32}$/),
    reported: { calls: 2, costMicros: "700", unknownCostCalls: 1 } });
  expect(outbox.evidence("co_1", SINCE, [...all, cost()])).toBeNull(); // one more call than reports
  expect(outbox.evidence("co_1", SINCE, [cost(11)])).not.toBeNull(); // the unknown one can stand for an estimate
  expect(outbox.evidence("co_1", SINCE, [cost(11), cost(12)])).toBeNull();
  expect(outbox.evidence("co_1", SINCE, [cost(10, 5, "other")])).toBeNull();
});

it("lets a call refused unbilled explain only a worst-case estimate", async () => {
  link(); done({ kind: "no-charge" });
  expect(outbox.evidence("co_1", SINCE, [cost()])).toBeNull(); // real counts: a billed call without a report
  expect(outbox.evidence("co_1", SINCE, [cost(50, 4096)])).not.toBeNull();
  expect(outbox.evidence("co_1", SINCE, [cost(50, 4096), cost(50, 4096)])).toBeNull();
  expect(outbox.evidence("co_1", SINCE, [cost(50, 4096, "other")])).toBeNull();
});

it("does not let a call stand for spend from another time", async () => {
  // Spend from before reports were on, then a chat that failed without a cost row of its own.
  const old = [cost(10_000, 500), cost(10_000, 4096)];
  later(3_600_000);
  link(); done({ kind: "unknown" }); done({ kind: "no-charge" }); done(); await flush();
  expect(outbox.evidence("co_1", SINCE, [])).not.toBeNull();
  for (const c of [...old, cost(10, 5, "m", old[0].at)]) expect(outbox.evidence("co_1", SINCE, [c])).toBeNull();
});

it("lets a refused report block its own month only", async () => {
  clock = new Date("2026-12-31T23:30:00.000Z"); // also in the last hour, which still counts for matching
  link(); done(); stub.next.push({ status: 409 }); await flush();
  expect(outbox.evidence("co_1", SINCE, [])).toBeNull();
  expect(outbox.evidence("co_1", "2027-01-01T00:00:00.000Z", [])).toMatchObject({ reported: { calls: 0 } });
});

it("does not let last month's reports stand for this month's calls", async () => {
  link(); done(); await flush();
  expect(outbox.evidence("co_1", "2027-01-01T00:00:00.000Z", [cost()])).toBeNull();
});

// ─── the provider call itself ─────────────────────────────────────────────

const sse = (...events: object[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200 });
const text = { choices: [{ delta: { content: "secret reply" }, finish_reason: "stop" }] };
const usage = (prompt_tokens: number, completion_tokens: number) => ({ choices: [], usage: { prompt_tokens, completion_tokens } });
async function call(fetchImpl: typeof fetch, sink: UsageSink, provider = "GROQ") {
  const c = prepareCall({ provider, model: "m" }, { keys: { get: () => "sk-key-value" }, fetchImpl, usage: sink });
  if (!c.ok) throw new Error(c.message);
  let out = "";
  for await (const ev of c.stream({ messages: [{ role: "user", content: "secret prompt" }] }, new AbortController().signal)) if (ev.type === "text") out += ev.text;
  return out;
}

it("reports the usage of a finished call with no prompt, reply or key anywhere", async () => {
  link();
  const fetchImpl = vi.fn(async () => {
    expect(status().list).toMatchObject([{ reason: "call running" }]); // written down before the request leaves
    return sse(text, usage(12, 3));
  });
  expect(await call(fetchImpl as never, outbox.forCompany("co_1"))).toBe("secret reply");
  expect(await flush()).toBe(1);
  expect(JSON.parse(stub.bodies[0])).toMatchObject({ inputTokens: 12, outputTokens: 3 });
  outbox.close();
  for (const s of [stub.bodies[0], readFileSync(file, "latin1")]) expect(s).not.toMatch(/secret|sk-key/);
  outbox = open();
});

const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text)}\n\n`)); c.error(new Error("cut")); } }), { status: 200 });
const refused = (code: string) => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); };
it.each<[string, () => Response, string]>([
  ["no usage", () => sse(text), "unknown"], ["zero output", () => sse(text, usage(12, 0)), "unknown"], ["a cut stream", cut, "unknown"],
  ["500", () => new Response("", { status: 500 }), "unknown"], ["408", () => new Response("", { status: 408 }), "unknown"], ["a reset", () => refused("ECONNRESET"), "unknown"],
  ["401", () => new Response("", { status: 401 }), "no-charge"], ["429", () => new Response("", { status: 429 }), "no-charge"], ["no connection", () => refused("ECONNREFUSED"), "no-charge"],
])("ends %s as %s", async (_name, answer, kind) => {
  const outcomes: CallOutcome[] = [];
  const fetchImpl = vi.fn(async () => answer());
  await call(fetchImpl as never, { begin: () => o => { outcomes.push(o); } }).catch(() => undefined);
  expect(outcomes).toEqual([{ kind }]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

// Some OpenAI-compatible providers send running counts, and an ordinary chat still ends normally when the stream just stops.
const part = { choices: [{ delta: { content: "hi" } }], usage: { prompt_tokens: 9, completion_tokens: 2 } };
const finalCounts = { usage: usage(9, 7).usage };
const raw = (...lines: Array<object | string>) => new Response(lines.map(l => `data: ${typeof l === "string" ? l : JSON.stringify(l)}\n\n`).join(""), { status: 200 });
const known: CallOutcome = { kind: "usage", inputTokens: 9, outputTokens: 7 };
it.each<[string, Array<object | string>, CallOutcome]>([
  ["running counts, then nothing", [part], { kind: "unknown" }],
  ["running counts, a finish marker, then nothing", [part, text], { kind: "unknown" }],
  ["running counts, then an unreadable chunk and [DONE]", [part, "{broken", "[DONE]"], { kind: "unknown" }],
  ["running counts, more output and [DONE]", [part, text, "[DONE]"], { kind: "unknown" }],
  ["running counts, an error and [DONE]", [part, { error: { message: "overloaded" } }, "[DONE]"], { kind: "unknown" }],
  ["counts with an error marker", [part, { choices: [{ delta: {}, finish_reason: "error" }], ...finalCounts }, "[DONE]"], { kind: "unknown" }],
  ["running counts, an empty end and [DONE]", [{ ...part, ...finalCounts }, { choices: [{ delta: { role: "assistant", content: "" }, finish_reason: "stop" }] }, "[DONE]"], known],
  ["counts after the finish marker, without [DONE]", [part, text, usage(9, 7)], known],
  ["counts with the finish marker, without [DONE]", [part, { ...text, ...finalCounts }], known],
  ["running counts, then [DONE]", [part, { ...part, ...finalCounts }, "[DONE]"], known],
])("reads %s correctly", async (_name, lines, outcome) => {
  const outcomes: CallOutcome[] = [];
  expect(await call((async () => raw(...lines)) as never, { begin: () => o => { outcomes.push(o); } })).toContain("hi");
  expect(outcomes).toEqual([outcome]);
});

// The mirrored stream code ends normally when the SDK's stream just stops, so only `message_stop` proves the counts.
const begun = [{ type: "message_start", message: { usage: { input_tokens: 9, output_tokens: 1 } } }, { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } }];
const ended = [{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }];
it.each<[string, object[], CallOutcome]>([
  ["finished", [...begun, ...ended, { type: "message_stop" }], { kind: "usage", inputTokens: 9, outputTokens: 7 }],
  ["cut before its final counts", begun, { kind: "unknown" }], ["cut before message_stop", [...begun, ...ended], { kind: "unknown" }],
])("ends an Anthropic stream %s correctly", async (_name, events, outcome) => {
  const outcomes: CallOutcome[] = [];
  const client = { messages: { async *stream() { yield* events; } } };
  const c = prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys: { get: () => "sk-key-value" }, anthropicClient: async () => client as never, usage: { begin: () => o => { outcomes.push(o); } } });
  if (!c.ok) throw new Error(c.message);
  for await (const _ of c.stream({ messages: [{ role: "user", content: "x" }] }, new AbortController().signal)) { /* read to the end */ }
  expect(outcomes).toEqual([outcome]);
});

it.each([[true, 1], [false, 3]])("with reports %s sends an Anthropic request %i time(s) on 500", async (metered, times) => {
  const fetchImpl = vi.fn(async () => new Response("{}", { status: 500, headers: { "retry-after-ms": "1" } }));
  vi.stubGlobal("fetch", fetchImpl);
  try {
    const outcomes: CallOutcome[] = [];
    const c = prepareCall({ provider: "ANTHROPIC", model: "claude-x" }, { keys: { get: () => "sk-key-value" }, ...(metered ? { usage: { begin: () => (o: CallOutcome) => { outcomes.push(o); } } } : {}) });
    if (!c.ok) throw new Error(c.message);
    await expect((async () => { for await (const _ of c.stream({ messages: [{ role: "user", content: "x" }] }, new AbortController().signal)) { /* read */ } })()).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(times);
    expect(outcomes).toEqual(metered ? [{ kind: "unknown" }] : []);
  } finally { vi.unstubAllGlobals(); }
});

it("never lets a broken report stop, change or repeat the call", async () => {
  const boom = () => { throw new Error("outbox"); };
  for (const sink of [{ begin: boom }, { begin: () => boom }, { begin: () => undefined }]) {
    const fetchImpl = vi.fn(async () => sse(text, usage(1, 1)));
    expect(await call(fetchImpl as never, sink)).toBe("secret reply");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  }
});

it("does not meter a local model", async () => {
  const begin = vi.fn();
  await call((async () => sse(text, usage(1, 1))) as never, { begin }, "OLLAMA");
  expect(begin).not.toHaveBeenCalled();
});
