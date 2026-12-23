// KOD-10 / KOD-11: paid client calls are reserved before they leave. Synthetic provider and platform, no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectStream } from "../../core/stream";
import { spendHoldRows } from "../../forge/locale-spend-holds";
import { ChatService, type ChatEvent } from "../chat";
import { runGoal } from "../ledger";
import { prepareCall, refusedUnbilled, SpendHoldRefused, type CallGate } from "../provider";
import { SessionSpend } from "../review-spend";
import { runRoutine } from "../runner";
import { codeHolds, daemonHolds, platformHolds, type HoldRequest } from "../spend-holds";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";
import { UsageOutbox } from "../usage-outbox";

const MODEL = "llama-3.3-70b-versatile";
const keys = { get: () => "sk-test" };
const reply = (text = "done") => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`, { status: 200 });
const cut = () => new Response(new ReadableStream({ start(c) {
  c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "par" } }] })}\n\n`));
  c.error(new Error("socket hang up"));
} }), { status: 200 });
const signal = () => new AbortController().signal;

/** A platform that keeps what it was asked. */
function platform(answer: (attempt: number) => { status: number; body: unknown } | Error = () => ({ status: 201, body: { status: "reserved", maximumMicros: "1" } })) {
  const sent: Array<{ path: string; body: any }> = [];
  const request: HoldRequest = async (path, body) => {
    sent.push({ path: path.replace(/holds\/.*\//, "holds/ID/"), body });
    if (path !== "/spend/session-holds") return { status: 200, body: { status: "settled" } };
    const a = answer(sent.filter(s => s.path === "/spend/session-holds").length);
    if (a instanceof Error) throw a;
    return a;
  };
  return { sent, gate: platformHolds("s1", () => ({ request, companyId: "cmp_1" })), paths: () => sent.map(s => s.path.replace("/spend/session-holds", "") || "reserve") };
}
const call = (gate: CallGate | undefined, fetchImpl: () => Promise<Response>, usage?: ReturnType<UsageOutbox["forCompany"]>, target = { provider: "GROQ", model: MODEL }) => {
  const prepared = prepareCall(target, { keys, gate, usage, fetchImpl: fetchImpl as never });
  if (!prepared.ok) throw new Error(prepared.message);
  return (s = signal()) => collectStream(prepared.stream({ system: "sys", messages: [{ role: "user", content: "héllo" }] }, s));
};

describe("the platform's reservation", () => {
  it("is made before the request leaves, by size only, and settled with the real counts", async () => {
    const p = platform(); const order: string[] = [];
    const send = vi.fn(async () => { order.push(...p.paths()); return reply(); });
    await call(p.gate, send)();
    expect(order).toEqual(["reserve"]);
    expect(p.paths()).toEqual(["reserve", "/ID/settle"]);
    const { hold, ...counts } = p.sent[1].body;
    expect(counts).toEqual({ inputTokens: 20, outputTokens: 4 });
    expect(hold).toEqual(p.sent[0].body);
    expect(hold).toEqual({ version: "session-hold.v1", callId: expect.stringMatching(/^hold\.[a-f0-9-]{36}$/), sessionId: "s1", companyId: "cmp_1",
      provider: "GROQ", model: MODEL, inputBytes: expect.any(Number), messageCount: 2, maxOutputTokens: 4096 });
    expect(hold.inputBytes).toBeGreaterThan(Buffer.byteLength("sys" + "héllo"));
    expect(JSON.stringify(p.sent)).not.toMatch(/llo|sk-test/);
  });

  it("shares the usage report's call id", async () => {
    const outbox = new UsageOutbox(":memory:"); const p = platform();
    try {
      await call(p.gate, async () => reply(), outbox.forCompany("co"))();
      expect(outbox.status("co").list[0].callId).toBe(p.sent[0].body.callId);
    } finally { outbox.close(); }
  });

  it.each([
    ["cancels it for a refusal that was not billed", async () => new Response("{}", { status: 429 }), ["reserve", "/ID/cancel"]],
    ["leaves it open when the cost is unknown", async () => cut(), ["reserve"]],
    ["leaves it open for a 5xx", async () => new Response("{}", { status: 500 }), ["reserve"]],
  ] as const)("%s", async (_name, send, paths) => {
    const p = platform();
    await expect(call(p.gate, send as never)()).rejects.toThrow();
    expect(p.paths()).toEqual(paths);
  });

  it.each([
    [{ status: 200, body: { status: "refused", reason: "budget" } }, "budget on the platform"],
    [{ status: 200, body: { status: "refused", reason: "halted" } }, "budget on the platform"],
    [{ status: 200, body: { status: "refused", reason: "unpriced" } }, "cannot work out"],
    [{ status: 200, body: { status: "refused", reason: "budget-unreadable" } }, "cannot work out"],
    [{ status: 200, body: { status: "refused", reason: "unknown-cost" } }, "until an administrator states the cost"],
    [{ status: 200, body: { status: "refused", reason: "quota" } }, "Too many calls"],
    [{ status: 200, body: { status: "refused", reason: "open-limit" } }, "Too many calls"],
    [{ status: 200, body: { status: "refused", reason: "company-needed" } }, "which company"],
    [{ status: 404, body: { status: "unknown-scope" } }, "which company"],
    [{ status: 200, body: { status: "refused", reason: "constructor" } }, "did not confirm"],
    [{ status: 200, body: null }, "did not confirm"],
    [{ status: 401, body: {} }, "did not confirm"],
    [{ status: 409, body: { status: "conflict" } }, "did not confirm"],
  ])("%o: the call is not sent", async (answer, text) => {
    const p = platform(() => answer); const send = vi.fn(async () => reply());
    const error = await call(p.gate, send)().catch(e => e);
    expect(error).toBeInstanceOf(SpendHoldRefused);
    expect(error.message).toContain(text);
    expect(refusedUnbilled(error)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(p.paths()).toEqual(["reserve"]);
  });

  it("asks once more under the same id when no answer came; still none: not sent, and taken back", async () => {
    const lost = platform(n => (n === 1 ? new Error("reset") : { status: 201, body: { status: "reserved" } }));
    await call(lost.gate, async () => reply())();
    expect(lost.paths()).toEqual(["reserve", "reserve", "/ID/settle"]);
    expect(lost.sent[1].body).toEqual(lost.sent[0].body);
    const down = platform(() => ({ status: 503, body: null })); const send = vi.fn(async () => reply());
    await expect(call(down.gate, send)()).rejects.toThrow("did not confirm");
    expect(send).not.toHaveBeenCalled();
    expect(down.paths()).toEqual(["reserve", "reserve", "/ID/cancel"]);
  });

  it.each([401, 403, 409, 429])("takes back a reservation whose answer was lost, also when the second answer is %d", async status => {
    const p = platform(n => (n === 1 ? new Error("reset") : { status, body: {} })); const send = vi.fn(async () => reply());
    await expect(call(p.gate, send)()).rejects.toThrow("did not confirm");
    expect(send).not.toHaveBeenCalled();
    expect(p.paths()).toEqual(["reserve", "reserve", "/ID/cancel"]);
  });

  it("asks a second time to close when the first was turned away or came before the reservation", async () => {
    const statuses = [429, 200, 404, 200]; const paths: string[] = []; const stop = new AbortController();
    let onReserve = async () => ({ status: 201, body: { status: "reserved" } });
    const gate = platformHolds("s1", () => ({ request: async path => {
      paths.push(path.replace(/.*session-holds/, "").replace(/\/.*\//, "/") || "reserve");
      return path === "/spend/session-holds" ? onReserve() : { status: statuses.shift()!, body: {} };
    } }));
    await call(gate, async () => reply())();
    onReserve = async () => { stop.abort(); throw new Error("aborted"); };
    await expect(call(gate, async () => reply())(stop.signal)).rejects.toThrow("Stopped before");
    expect(paths).toEqual(["reserve", "/settle", "/settle", "reserve", "/cancel", "/cancel"]);
  });

  it("does not send a call stopped during the reservation, and takes the reservation back", async () => {
    const stop = new AbortController(); const send = vi.fn(async () => reply());
    const p = platform(() => { stop.abort(); return { status: 201, body: { status: "reserved" } }; });
    await expect(call(p.gate, send)(stop.signal)).rejects.toThrow("Stopped before");
    expect(send).not.toHaveBeenCalled();
    expect(p.paths()).toEqual(["reserve", "/ID/cancel"]);
  });

  it.each([[{ status: 404, body: { error: "Not found" } }], [{ status: 200, body: { status: "not-required" } }]])("%o: the call goes on without one", async answer => {
    const p = platform(() => answer);
    expect((await call(p.gate, async () => reply())()).text).toBe("done");
    expect(p.paths()).toEqual(["reserve"]);
  });

  it("never asks for a local model, but does for a cloud model behind a local runtime", async () => {
    const p = platform();
    await call(p.gate, async () => reply(), undefined, { provider: "OLLAMA", model: "llama3" })();
    expect(p.sent).toEqual([]);
    await call(p.gate, async () => reply(), undefined, { provider: "OLLAMA", model: "kimi:cloud" })();
    expect(p.paths()).toEqual(["reserve", "/ID/settle"]);
  });

  it("is off without BRAAVO_SPEND_HOLDS=1, and absent when signed out", async () => {
    const cfg = { apiUrl: "https://braavolabs.com/api/v1" } as never;
    expect(codeHolds("s", () => cfg, { env: {} })).toBeUndefined();
    expect(codeHolds("s", () => cfg, { env: { BRAAVO_SPEND_HOLDS: "true" } })).toBeUndefined();
    expect(daemonHolds(() => cfg, () => null, { env: {} })("co")).toBeUndefined();
    const send = vi.fn(async () => reply()); const fetchImpl = vi.fn(); const on = { env: { BRAAVO_SPEND_HOLDS: "1" }, fetchImpl };
    for (const gate of [codeHolds("s", () => cfg, on), daemonHolds(() => cfg, () => null, on)("co")]) {
      expect(gate).toBeDefined();
      await call(gate, send)();
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("a `braavo code` session budget", () => {
  it("books nothing for a call that was held back or refused unbilled, the worst case for a cut one", async () => {
    const spend = new SessionSpend(5, { [`GROQ/${MODEL}`]: { inputPerM: 1, outputPerM: 1 } });
    const run = async (gate: CallGate | undefined, send: () => Promise<Response>) => {
      const prepared = prepareCall({ provider: "GROQ", model: MODEL }, { keys, gate, fetchImpl: send as never });
      if (!prepared.ok) throw new Error(prepared.message);
      const metered = spend.meter(prepared, "coder", { provider: "GROQ", model: MODEL }, 4096);
      return collectStream(metered.stream({ messages: [{ role: "user", content: "x" }] }, signal())).catch(e => e);
    };
    expect(await run(platform(() => ({ status: 200, body: { status: "refused", reason: "budget" } })).gate, async () => reply())).toBeInstanceOf(SpendHoldRefused);
    await run(undefined, async () => new Response("{}", { status: 401 }));
    expect(spend.spentUsd).toBe(0);
    expect(spend.unpricedCalls).toBe(0);
    await run(undefined, async () => cut());
    expect(spend.spentUsd).toBeGreaterThan(4096 / 1e6);
  });
});

describe("the daemon", () => {
  const GOAL = "gl_12345678-1234-4123-8123-123456789abc";
  let store: DaemonStore; let companyId: string; let manager: string; let worker: string;
  beforeEach(() => {
    store = new DaemonStore(":memory:");
    store.priceOverrides = { [`GROQ/${MODEL}`]: { inputPerM: 1, outputPerM: 1 } };
    companyId = store.createCompany({ name: "Example" }).id;
    const agent = (name: string) => store.createAgent({ companyId, name, role: "ceo", provider: "GROQ", model: MODEL }).id;
    manager = agent("manager"); worker = agent("worker");
  });
  afterEach(() => store.close());
  const budget = (usd: number) => store.db.prepare("UPDATE company SET monthly_budget_usd = ? WHERE id = ?").run(usd, companyId);
  const task = (origin?: string) => store.createTask({ companyId, createdBy: manager, assigneeAgentId: worker, title: "Write", ...(origin ? { origin } : {}) }).id;
  const dispatched = (id: string) => store.db.prepare("SELECT 1 FROM task_dispatch WHERE task_id = ?").get(id) !== undefined;
  const refusing = () => platform(() => ({ status: 200, body: { status: "refused", reason: "budget" } })).gate;
  const routine = () => store.createRoutine({ companyId, agentId: worker, name: "Daily", prompt: "Say hi", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user", preflight: { type: "none" }, nextFireAt: "2030-01-01T00:00:00.000Z" }).id;

  it("KOD-11: a routine that runs now takes the room a goal step would have used", async () => {
    let release = () => {}; const open = new Promise<void>(resolve => { release = resolve; });
    const slow = vi.fn(async () => { await open; return reply(); });
    const step = () => runTask(store, task("goal"), { keys, checkGoal: () => undefined, fetchImpl: (async () => reply()) as never });
    budget(0.0095); // one worst case is about 0.0054 USD
    const running = runRoutine(store, routine(), { keys, fetchImpl: slow as never });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    expect(await step()).toMatchObject({ outcome: "stopped_budget", note: expect.stringContaining("cannot cover") });
    release(); expect((await running).outcome).toBe("ran");
    expect((await step()).outcome).toBe("done");
  });

  it("KOD-11: two goal calls side by side never both take the last room", async () => {
    budget(0.0095);
    const send = vi.fn(async () => { await new Promise(r => setTimeout(r, 20)); return reply(); });
    const outcomes = await Promise.all([task("goal"), task("goal")].map(id => runTask(store, id, { keys, checkGoal: () => undefined, fetchImpl: send as never })));
    expect(outcomes.map(o => o.outcome).sort()).toEqual(["done", "stopped_budget"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("without the switch a routine is never refused for running calls; with it the budget is held", async () => {
    budget(0.0095); store.callHolds.add(companyId, manager, 0.005);
    const send = vi.fn(async () => reply());
    expect((await runRoutine(store, routine(), { keys, fetchImpl: send as never })).outcome).toBe("ran");
    const p = platform();
    expect(await runRoutine(store, routine(), { keys, gate: p.gate, fetchImpl: send as never })).toMatchObject({ outcome: "skipped-budget", note: expect.stringContaining("monthly budget") });
    expect(p.sent).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("with the switch a cut routine, task or chat call is booked once at its worst case; without it nothing changes", async () => {
    const send = (async () => cut()) as never; const booked = () => new Promise(resolve => setImmediate(resolve));
    const chat = async (gate?: CallGate) => {
      const service = new ChatService(store, { keys, keyProviders: () => ["groq"], gateFor: () => gate, fetchImpl: send });
      await service.send(store.createConversation({ companyId, agentId: worker, provider: "GROQ", model: MODEL }), "hello", () => {});
    };
    const paid = () => store.costEvents(companyId).filter(c => c.output_tokens > 0);
    for (const run of [(gate?: CallGate) => runRoutine(store, routine(), { keys, gate, fetchImpl: send }),
      (gate?: CallGate) => runTask(store, task(), { keys, gate, fetchImpl: send }), chat]) {
      const before = paid().length;
      await run(); await booked();
      expect(paid()).toHaveLength(before);
      await run(platform().gate); await booked();
      expect(paid()).toHaveLength(before + 1);
      expect(paid()[before]).toMatchObject({ agent_id: worker, output_tokens: expect.any(Number) });
      expect(paid()[before].input_tokens).toBeGreaterThan(1_024);
      expect(store.callHolds.open(companyId)).toEqual({ usd: 0, unpriced: 0 });
    }
  });

  it("the cost row of a finished call never hides a cut call of the same agent", async () => {
    const cutCall = vi.fn();
    const first = store.callHolds.add(companyId, worker, 1); const second = store.callHolds.add(companyId, worker, 2);
    first(true, cutCall); second(true);
    store.recordCost({ companyId, agentId: worker, provider: "GROQ", model: MODEL, inputTokens: 1, outputTokens: 1 });
    expect(store.callHolds.open(companyId).usd).toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(cutCall).toHaveBeenCalledTimes(1);
  });

  it("waiting for budget does not use up the goal's turns", async () => {
    store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Check", body: "" });
    const turns = () => JSON.parse(store.getGoal(GOAL)!.ledger!).turns;
    const plan = JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "worker", instruction: "Do it" }] });
    await runGoal(store, GOAL, { keys, gate: refusing(), runTask: async () => ({ outcome: "done" }) });
    expect(turns()).toBe(0);
    const step = (id: string, checkGoal: (inputBytes?: number) => void) => runTask(store, id, { keys, gate: refusing(), checkGoal });
    for (let i = 0; i < 3; i++) {
      expect(await runGoal(store, GOAL, { keys, fetchImpl: (async () => reply(plan)) as never, runTask: step })).toMatchObject({ status: "WAITING" });
      expect(turns()).toBe(1); // the plan
    }
  });

  it("a held-back goal step is parked as a budget stop with nothing spent and no dispatch record", async () => {
    const id = task("goal"); const send = vi.fn();
    expect((await runTask(store, id, { keys, gate: refusing(), checkGoal: () => undefined, fetchImpl: send })).outcome).toBe("stopped_budget");
    expect(store.getTask(id)).toMatchObject({ status: "CANCELLED", note: expect.stringMatching(/^stopped by budget: /), locked_by_run_id: null });
    expect([dispatched(id), store.costEvents(companyId), store.callHolds.open(companyId)]).toEqual([false, [], { usd: 0, unpriced: 0 }]);
    expect(send).not.toHaveBeenCalled();
  });

  it("a held-back plain task fails with the reason and can be opened again", async () => {
    const id = task();
    expect(await runTask(store, id, { keys, gate: refusing() })).toMatchObject({ outcome: "failed", note: expect.stringContaining("budget on the platform") });
    expect(dispatched(id)).toBe(false);
    store.updateTask(id, { status: "OPEN", note: null });
    expect((await runTask(store, id, { keys, gate: platform().gate, fetchImpl: (async () => reply()) as never })).outcome).toBe("done");
    expect(dispatched(id)).toBe(true);
  });

  it("a held-back manager call leaves the goal waiting, not failed, and it goes on later", async () => {
    store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Check", body: "" });
    expect(await runGoal(store, GOAL, { keys, runTask: async () => ({ outcome: "done" }), gate: refusing() })).toMatchObject({ status: "WAITING", note: expect.stringContaining("budget on the platform") });
    expect(store.costEvents(companyId)).toEqual([]);
    const p = platform();
    const answers = [JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "worker", instruction: "Do it" }] }), "Work",
      '{"done":true,"progressing":true,"next":"finish","reason":"ok"}', "Summary"];
    const fetchImpl = (async () => reply(answers.shift())) as never;
    const result = await runGoal(store, GOAL, { keys, gate: p.gate, fetchImpl, runTask: (id, checkGoal) => runTask(store, id, { keys, gate: p.gate, checkGoal, fetchImpl }) });
    expect(result).toEqual({ status: "WAITING", note: "independent verification required" });
    expect(p.paths()).toEqual(Array(4).fill(["reserve", "/ID/settle"]).flat());
    expect(store.costEvents(companyId)).toHaveLength(4);
  });

  it("its own ended call never blocks the next step of the same goal", async () => {
    store.createGoal({ id: GOAL, companyId, managerAgentId: manager, title: "Check", body: "" });
    budget(0.0095); // room for one worst case, not for two
    const answers = [JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "manager", instruction: "Do it" }] }), "Work",
      '{"done":true,"progressing":true,"next":"finish","reason":"ok"}', "Summary"];
    const fetchImpl = (async () => reply(answers.shift())) as never;
    expect(await runGoal(store, GOAL, { keys, fetchImpl, runTask: (id, checkGoal) => runTask(store, id, { keys, checkGoal, fetchImpl }) }))
      .toEqual({ status: "WAITING", note: "independent verification required" });
  });

  it("a held-back chat turn ends with a budget error and books nothing", async () => {
    const chat = new ChatService(store, { keys, keyProviders: () => ["groq"], gateFor: () => refusing() });
    const id = store.createConversation({ companyId, agentId: worker, provider: "GROQ", model: MODEL });
    const events: ChatEvent[] = [];
    await chat.send(id, "hello", e => events.push(e));
    expect(events.find(e => e.type === "error")).toMatchObject({ code: "budget", error: expect.stringContaining("budget on the platform") });
    expect(store.costEvents(companyId)).toEqual([]);
  });

  it("names the platform company only for the account the local company is linked with", async () => {
    const claims = (tenantId: string) => `x.${Buffer.from(JSON.stringify({ tenantId, userId: "u" })).toString("base64url")}.y`;
    const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: claims("t1") };
    const seen: unknown[] = [];
    const fetchImpl = async (_url: string, init?: { body?: string }) => { seen.push(JSON.parse(init!.body!).companyId); return new Response(JSON.stringify({ status: "not-required" }), { status: 200, headers: { "content-type": "application/json" } }); };
    const gates = daemonHolds(() => cfg as never, () => ({ platformCompanyId: "cmp_1", apiUrl: cfg.apiUrl, owner: "t1:u" }), { env: { BRAAVO_SPEND_HOLDS: "1" }, fetchImpl });
    await call(gates("co"), async () => reply())();
    cfg.token = claims("t2");
    await call(gates("co"), async () => reply())();
    await call(gates(null), async () => reply())();
    expect(seen).toEqual(["cmp_1", undefined, undefined]);
  });
});

it("has every text in every language", () => {
  for (const row of spendHoldRows) {
    expect(row).toHaveLength(14);
    expect(new Set(row).size).toBe(14);
    expect(row.every(cell => cell.trim())).toBe(true);
    if (row[0].includes("braavo use")) expect(row.every(cell => cell.includes("braavo use") && cell.includes("braavo company usage link"))).toBe(true);
  }
});
