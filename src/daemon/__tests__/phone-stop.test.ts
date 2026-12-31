import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { ChatService } from "../chat";
import { CompanyMemory } from "../memory";
import { Daemon } from "../server";
import { phoneCompany } from "../company";
import { RelayChat } from "../relay-chat";
import { runRoutine, type RunnerDeps } from "../runner";
import { RunRegistry, stopEverything } from "../runs";
import { DEFAULT_POLICY, type PinnedTransport } from "../browse";
import { RelayBridge, type RelayTransport } from "../../forge/relay-bridge";
import { phoneStopRows } from "../../forge/locale-phone-stop";

// MOB-07: Stop on the phone reaches the routine that /run started from the same chat, and says what happened.

const stores: DaemonStore[] = []; const dirs: string[] = [];
afterEach(() => { while (stores.length) stores.pop()!.close(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const sse = (text: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
/** A model call that never answers and errors only when its request is aborted (like fetch does). */
const hang = (init?: { signal?: AbortSignal }) => new Response(new ReadableStream({
  start(c) { init?.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); },
}), { status: 200 });
const until = (cond: () => boolean) => vi.waitFor(() => { if (!cond()) throw new Error("not yet"); }, { timeout: 4_000, interval: 10 });

interface Options {
  model?: (init?: { signal?: AbortSignal }) => Response;
  preflight?: unknown;
  transport?: PinnedTransport;
  /** A routine that does not listen to Stop and ends with this. */
  deaf?: Promise<{ outcome: string; note?: string }>;
  stopWaitMs?: number;
}

/** The way of `braavo daemon`: relay command → RelayBridge → RelayChat → companyCommand → Daemon.runNow → runRoutine. */
async function phone(o: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "phone-stop-")); dirs.push(root);
  const store = new DaemonStore(":memory:"); stores.push(store);
  const co = store.createCompany({ name: "Acme" });
  const ag = store.createAgent({ companyId: co.id, name: "Analyst", role: "analyst", systemPrompt: "x", provider: "GROQ", model: "openai/gpt-oss-20b" });
  const routine = (name: string) => store.createRoutine({
    companyId: co.id, agentId: ag.id, name, prompt: "Go.", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user",
    nextFireAt: new Date(Date.now() + 86_400_000).toISOString(), ...(o.preflight ? { preflight: o.preflight } : {}),
  });
  const rt = routine("Morning brief");
  const fetchImpl = vi.fn(async (_u: unknown, init?: { signal?: AbortSignal }) => (o.model ?? hang)(init));
  const keys = { get: () => "x" };
  const deps: RunnerDeps = {
    keys, fetchImpl: fetchImpl as never, runs: new RunRegistry(() => store.stoppedAt() !== null),
    monitorRoot: join(root, "m"), memoryRoot: join(root, "mem"),
    rss: { policy: DEFAULT_POLICY, browse: { transport: o.transport, lookup: async () => ["93.184.216.34"] } },
  };
  const daemon = new Daemon({ store, runRoutine: (id: string, info: { signal?: AbortSignal }) => o.deaf ?? runRoutine(store, id, deps, info.signal) } as never);
  const chat = new ChatService(store, { keys, keyProviders: () => [], fetchImpl: fetchImpl as never });
  const relay = new RelayChat(chat, store, {
    defaultModel: async () => ({ provider: "GROQ", model: "openai/gpt-oss-20b" }), flushMs: 5, stopWaitMs: o.stopWaitMs,
    company: phoneCompany(store, { run: (id, stop) => daemon.runNow(id, stop), canUse: () => true, memoryRoot: root }),
  });
  const events: Array<[string, string]> = [];
  let deliver!: (raw: unknown) => void;
  const transport: RelayTransport = {
    register: async () => ({ sessionId: "s1" }),
    postEvent: async (_id, ev: any) => { if (ev.type !== "output") events.push([ev.type, ev.state ?? ev.summary]); },
    subscribeCommands: (_id, onCmd) => { deliver = onCmd; return () => {}; },
  };
  const bridge = new RelayBridge(transport, relay.handlers());
  relay.attach(bridge);
  await bridge.start({ surface: "cli", label: "Braavo chat · test" });
  events.length = 0;
  const steer = (message: string) => deliver({ type: "steer", message });
  const stop = () => deliver({ type: "kill" });
  const turns = () => events.filter(e => e[0] === "agent-turn").map(e => e[1]);
  const last = () => events.at(-1)?.[1];
  const modelSignal = (call: number) => fetchImpl.mock.calls[call]![1]!.signal!;
  return { root, co, ag, deps, store, daemon, relay, routine, rt, fetchImpl, modelSignal, events, steer, stop, turns, last };
}

describe("Stop on the phone after /run (MOB-07)", () => {
  it("shows running from the start and stops the routine while it runs", async () => {
    const p = await phone();
    p.steer(`/run ${p.rt.id}`);
    await until(() => p.fetchImpl.mock.calls.length === 1 && p.events.length === 1);
    expect(p.events).toEqual([["status", "running"]]);
    p.stop();
    await until(() => p.last() === "idle");
    expect(p.turns()).toEqual(["Stopped: Morning brief"]);
    expect(p.modelSignal(0).aborted).toBe(true);
  });

  it("stops a routine when Stop arrives right behind /run", async () => {
    const p = await phone();
    p.steer(`/run ${p.rt.id}`); p.stop();
    await until(() => p.last() === "idle");
    expect(p.turns()).toEqual(["Stopped: Morning brief"]);
  });

  it("says not stopped when the routine had already finished", async () => {
    const p = await phone({ model: () => sse("All quiet.") });
    p.steer(`/run ${p.rt.id}`);
    await until(() => p.last() === "idle");
    const before = p.turns().length;
    p.stop();
    await until(() => p.turns().length === before + 1 && p.last() === "idle");
    expect(p.turns().at(-1)).toBe("Not stopped: nothing started from this chat is running.");
  });

  it("says not stopped, with the result, when the routine finishes in spite of the Stop", async () => {
    let end!: (r: { outcome: string; note?: string }) => void;
    const p = await phone({ deaf: new Promise(r => { end = r; }) });
    p.steer(`/run ${p.rt.id}`);
    await until(() => p.last() === "running");
    p.stop(); end({ outcome: "ran", note: "saved" });
    await until(() => p.last() === "idle");
    expect(p.turns()).toEqual(["Not stopped: the routine had already ended.\n\nMorning brief: ran · saved"]);
  });

  it("says not known when the routine does not end in time, stays running, and gives the result later", async () => {
    let end!: (r: { outcome: string }) => void;
    const p = await phone({ deaf: new Promise(r => { end = r; }), stopWaitMs: 30 });
    p.steer(`/run ${p.rt.id}`);
    await until(() => p.last() === "running");
    p.stop();
    await until(() => p.turns().length === 1);
    expect(p.turns()[0]).toMatch(/^Not known yet whether it stopped/);
    expect(p.events.some(e => e[1] === "idle")).toBe(false);
    p.stop(); // asked again, answered again
    await until(() => p.turns().length === 2);
    end({ outcome: "stopped" });
    await until(() => p.last() === "idle");
    expect(p.turns()[2]).toBe("Stopped: Morning brief");
  });

  it("never stops a routine that was not started from this chat", async () => {
    const p = await phone();
    void p.daemon.runNow(p.routine("Nightly").id);
    await until(() => p.fetchImpl.mock.calls.length === 1);
    p.stop();
    await until(() => p.last() === "idle");
    expect(p.turns()).toEqual(["Not stopped: nothing started from this chat is running."]);
    p.steer(`/run ${p.rt.id}`);
    await until(() => p.fetchImpl.mock.calls.length === 2);
    p.stop();
    await until(() => p.turns().length === 2);
    expect(p.modelSignal(1).aborted).toBe(true);
    expect(p.modelSignal(0).aborted).toBe(false);
  });

  it("a finished chat turn beside a routine leaves the status running, and Stop ends both", async () => {
    let calls = 0;
    const p = await phone({ model: init => (++calls === 2 ? sse("Hello.") : hang(init)) });
    p.steer(`/run ${p.rt.id}`);
    await until(() => calls === 1);
    p.steer("hi");
    await until(() => p.turns().includes("Hello."));
    await new Promise(r => setTimeout(r, 30));
    expect(p.events.some(e => e[1] === "idle")).toBe(false);
    p.steer("and again");
    await until(() => calls === 3);
    p.stop();
    await until(() => p.last() === "idle");
    expect(p.turns()).toContain("Stopped: Morning brief");
    expect(p.modelSignal(2).aborted).toBe(true);
  });

  it("says what is true after the relay registered again", async () => {
    const p = await phone();
    p.relay.registered();
    await until(() => p.last() === "idle");
    p.steer(`/run ${p.rt.id}`);
    await until(() => p.fetchImpl.mock.calls.length === 1);
    p.events.length = 0;
    p.relay.registered();
    await until(() => p.last() === "running");
    p.stop();
    await until(() => p.last() === "idle");
  });
});

it("a memory consolidation cut between two agents is not called simply stopped: the saved half is said and recorded", async () => {
  let calls = 0;
  const p = await phone({ preflight: { type: "consolidate" }, model: init => (++calls === 1 ? sse("Short.") : hang(init)) });
  const second = p.store.createAgent({ companyId: p.co.id, name: "Writer", role: "writer", systemPrompt: "x", provider: "GROQ", model: "openai/gpt-oss-20b" });
  const memory = new CompanyMemory(join(p.root, "company"), p.store, { git: false });
  p.deps.memory = memory;
  const journal = Array.from({ length: 20 }, (_, i) => `## Entry ${i}\n\nDid thing ${i}.`).join("\n\n");
  for (const agent of [p.ag, second]) memory.write(p.co.id, memory.agentPaths(agent).notes, journal, "test", "agent");
  p.steer(`/run ${p.rt.id}`);
  await until(() => calls === 2);
  p.stop();
  await until(() => p.last() === "idle");
  expect(p.turns()).toHaveLength(1);
  expect(p.turns()[0]).toMatch(/^Stopped before the end: Morning brief\. What was already done is saved\.\n\nMorning brief: consolidated · 1 journals/);
  expect(p.store.executions(p.rt.id).map(e => e.outcome)).toEqual(["consolidated"]);
});

it("the Stop for the whole computer names the saved half of a consolidation, and the rest stays due", async () => {
  let calls = 0;
  const p = await phone({ preflight: { type: "consolidate" }, model: init => (++calls === 2 ? hang(init) : sse("Short.")) });
  const second = p.store.createAgent({ companyId: p.co.id, name: "Writer", role: "writer", systemPrompt: "x", provider: "GROQ", model: "openai/gpt-oss-20b" });
  const memory = new CompanyMemory(join(p.root, "company"), p.store, { git: false });
  p.deps.memory = memory;
  const journal = Array.from({ length: 20 }, (_, i) => `## Entry ${i}\n\nDid thing ${i}.`).join("\n\n");
  for (const agent of [p.ag, second]) memory.write(p.co.id, memory.agentPaths(agent).notes, journal, "test", "agent");
  const due = new Date(Date.now() - 1_000).toISOString();
  p.store.db.prepare("UPDATE routine SET next_fire_at = ? WHERE id = ?").run(due, p.rt.id);

  const tick = p.daemon.tick();
  await until(() => calls === 2);
  stopEverything({ store: p.store, runs: p.deps.runs! }, "local");
  await tick;
  expect(p.store.executions(p.rt.id)).toMatchObject([{ outcome: "consolidated", note: expect.stringMatching(/^1 journals, 8 entries archived, 1 summarised, stopped before the end$/) }]);
  expect(p.store.getRoutine(p.rt.id)!.next_fire_at).toBe(due);

  p.store.clearStopped();
  await p.daemon.tick();
  expect(p.store.executions(p.rt.id)[0]).toMatchObject({ outcome: "consolidated", note: "1 journals, 8 entries archived, 1 summarised" }); // only the journal the Stop had left
  expect(Date.parse(p.store.getRoutine(p.rt.id)!.next_fire_at!)).toBeGreaterThan(Date.now());
  expect(p.store.executions(p.rt.id)).toHaveLength(2);
});

it("a consolidation that saved nothing before the Stop for the whole computer is called stopped and leaves no record", async () => {
  const p = await phone({ preflight: { type: "consolidate" } });
  const memory = p.deps.memory = new CompanyMemory(join(p.root, "company"), p.store, { git: false });
  memory.write(p.co.id, memory.agentPaths(p.ag).notes, Array.from({ length: 20 }, (_, i) => `## Entry ${i}\n\nDid thing ${i}.`).join("\n\n"), "test", "agent");
  const run = p.daemon.runNow(p.rt.id);
  await until(() => p.fetchImpl.mock.calls.length === 1);
  stopEverything({ store: p.store, runs: p.deps.runs! }, "local");
  expect(await run).toMatchObject({ outcome: "stopped" });
  expect(p.store.executions(p.rt.id)).toEqual([]);
});

describe("Stop while a routine still reads its pages", () => {
  const cut: PinnedTransport = (req: any) => new Promise((_, reject) => { req.signal.addEventListener("abort", () => reject(new Error("aborted"))); });

  for (const type of ["rss", "web"]) {
    it(`${type}: cuts the fetch, reads no further address and leaves no trace`, async () => {
      const transport = vi.fn(cut);
      const p = await phone({ preflight: { type, urls: ["https://a.example/x", "https://b.example/x"] }, transport });
      p.steer(`/run ${p.rt.id}`);
      await until(() => transport.mock.calls.length === 1);
      p.stop();
      await until(() => p.last() === "idle");
      expect(p.turns()).toEqual(["Stopped: Morning brief"]);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(p.fetchImpl).not.toHaveBeenCalled();
      expect(existsSync(join(p.root, "mem"))).toBe(false);
      expect(existsSync(join(p.root, "m", p.rt.id.replace(/[^A-Za-z0-9_-]/g, ""), "rss-seen.json"))).toBe(false);
    });
  }

  it("web: during the second look the page snapshot goes back, so the change is reported next time", async () => {
    let html = "<p>Plan $10</p>"; let hold = false; let calls = 0;
    const transport: PinnedTransport = (req: any) => {
      calls++;
      return hold && calls === 3 ? cut(req) : Promise.resolve({ status: 200, headers: { "content-type": "text/html" }, body: html });
    };
    const p = await phone({ preflight: { type: "web", urls: ["https://a.example/x"] }, transport, model: () => sse("Price changed.") });
    expect((await p.daemon.runNow(p.rt.id)).outcome).toBe("no-change");
    html = "<p>Plan $20</p>"; hold = true;
    p.steer(`/run ${p.rt.id}`);
    await until(() => calls === 3);
    p.stop();
    await until(() => p.last() === "idle");
    expect(p.turns()).toEqual(["Stopped: Morning brief"]);
    hold = false;
    expect((await p.daemon.runNow(p.rt.id)).outcome).toBe("changed");
    expect(readFileSync(join(p.root, "mem", p.store.getRoutine(p.rt.id)!.company_id, "findings", "analyst.md"), "utf8")).toContain("Price changed.");
  });
});

it("the answers are complete and different in all 14 languages", () => {
  for (const row of phoneStopRows) {
    expect(row).toHaveLength(14);
    expect(new Set(row).size).toBe(14);
    expect(row.every(text => text.includes("{0}") === row[0]!.includes("{0}"))).toBe(true);
  }
});
