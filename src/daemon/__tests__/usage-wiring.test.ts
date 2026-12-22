import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ChatService } from "../chat";
import { newGoalId, runGoal } from "../ledger";
import { CompanyMemory } from "../memory";
import type { CallOutcome } from "../provider";
import { runRoutine } from "../runner";
import { DaemonStore } from "../store";

// Every place that calls a provider for a company must reach the meter, once per request.
const stores: DaemonStore[] = [];
afterEach(() => { while (stores.length) stores.pop()!.close(); });

const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });
const used: CallOutcome = { kind: "usage", inputTokens: 20, outputTokens: 5 };
const keys = { get: () => "gsk_test_0123456789abcdef" };

function setup() {
  const store = new DaemonStore(":memory:"); stores.push(store);
  store.priceOverrides = { "GROQ/m": { inputPerM: 1, outputPerM: 1 } };
  const co = store.createCompany({ name: "Acme", monthlyBudgetUsd: 10 });
  const agent = store.createAgent({ companyId: co.id, name: "GM", role: "ceo", provider: "GROQ", model: "m", budgetUsdMonthly: 5 });
  const outcomes: CallOutcome[] = [];
  return { store, co, agent, outcomes, usage: { begin: () => (o: CallOutcome) => { outcomes.push(o); } } };
}

it("meters every manager call of a goal", async () => {
  const { store, co, agent, outcomes, usage } = setup();
  const goal = store.createGoal({ id: newGoalId(), companyId: co.id, managerAgentId: agent.id, title: "Launch", body: "x" });
  const fetchImpl = vi.fn()
    .mockResolvedValueOnce(sse(JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "GM", instruction: "Draft" }] })))
    .mockResolvedValueOnce(sse(JSON.stringify({ done: true, progressing: true, next: "finish", reason: "ok" })))
    .mockResolvedValueOnce(sse("Drafted."));
  const result = await runGoal(store, goal.id, { keys, fetchImpl: fetchImpl as never, usage,
    runTask: async id => { store.updateTask(id, { status: "DONE", result: "ok" }); return { outcome: "done" }; } });
  expect(result).toEqual({ status: "WAITING", note: "independent verification required" });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(outcomes).toEqual([used, used, used]);
});

it("meters a routine", async () => {
  const { store, co, agent, outcomes, usage } = setup();
  const routine = store.createRoutine({ companyId: co.id, agentId: agent.id, name: "Scan", prompt: "Look.", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user", nextFireAt: new Date().toISOString() });
  expect((await runRoutine(store, routine.id, { keys, fetchImpl: (async () => sse("Fine.")) as never, usage })).outcome).toBe("ran");
  expect(outcomes).toEqual([used]);
});

it("meters a company chat with its compaction calls, for that company", async () => {
  const { store, co, agent, outcomes, usage } = setup();
  const memory = new CompanyMemory(mkdtempSync(join(tmpdir(), "braavo-wiring-")), store, { git: false });
  const fetchImpl = vi.fn(async () => sse("Fine."));
  const usageFor = vi.fn(() => usage);
  const chat = new ChatService(store, { keys, keyProviders: () => ["groq"], fetchImpl: fetchImpl as never, memory, usageFor, compactAtTokens: 400 });
  const cv = chat.create({ agentId: agent.id });
  for (let i = 0; i < 12; i++) store.addMessage(cv.id, i % 2 ? "assistant" : "user", `old ${i} ${"w".repeat(300)}`);
  await chat.send(cv.id, "And now?", () => {});
  expect(fetchImpl).toHaveBeenCalledTimes(3); // memory flush, summary, answer
  expect(outcomes).toEqual([used, used, used]);
  expect(new Set(usageFor.mock.calls.flat())).toEqual(new Set([co.id]));
});

it("has every reason of an unreported call in every language", () => {
  const source = ["../../forge/locale.ts", "../../forge/locale-extra.ts"].map(f => readFileSync(join(__dirname, f), "utf8"));
  for (const reason of ["call running", "waiting to be sent", "no platform company linked", "not recorded", "no answer"])
    for (const s of source) expect(s).toContain(`\n["${reason}",`);
  expect(readFileSync(join(__dirname, "../../braavo.ts"), "utf8")).toContain("${t(r.reason)}");
});

it("the daemon passes the meter to every company call and reads the session per report", () => {
  // The daemon command has no test entry of its own, so its wiring is pinned as text.
  const source = readFileSync(join(__dirname, "../../braavo.ts"), "utf8");
  for (const wiring of ["new ChatService(store, { runs, usageFor,", "usageFor(store.getGoal(goalId)?.company_id)", "usageFor(store.getRoutine(routineId)?.company_id)", "reports.flush(session)"])
    expect(source).toContain(wiring);
  expect(source.match(/runTask\(store, taskId, \{ keys, usage: usageFor\(/g)).toHaveLength(2);
  expect(source.match(/ runTask\(store,/g)).toHaveLength(2);
});
