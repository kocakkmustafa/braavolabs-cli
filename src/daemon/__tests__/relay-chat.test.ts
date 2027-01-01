import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { ChatService } from "../chat";
import { RelayChat, type RelayChatBridge } from "../relay-chat";
import { RelayBridge, type CommandMemory, type RelayTransport } from "../../forge/relay-bridge";

const stores: DaemonStore[] = [];
afterEach(() => { while (stores.length) stores.pop()!.close(); });

const sse = (...texts: string[]) => new Response([
  ...texts.map((t, i) => `data: ${JSON.stringify({ choices: [{ delta: { content: t }, ...(i === texts.length - 1 ? { finish_reason: "stop" } : {}) }] })}\n\n`),
  "data: [DONE]\n\n",
].join(""), { status: 200 });

function setup(fetchImpl: (...a: any[]) => Promise<Response>, defaultModel: { provider: string; model: string } | null = { provider: "OLLAMA", model: "qwen3:8b" }) {
  const store = new DaemonStore(":memory:"); stores.push(store);
  const chat = new ChatService(store, { keys: { get: () => undefined }, keyProviders: () => [], fetchImpl: fetchImpl as never });
  const frames: Array<[string, string?]> = [];
  const bridge: RelayChatBridge = {
    emitOutput: async t => { frames.push(["output", t]); },
    emitAgentTurn: async s => { frames.push(["agent-turn", s]); },
    setStatus: async s => { frames.push(["status", s]); },
  };
  const relay = new RelayChat(chat, store, { defaultModel: async () => defaultModel ?? undefined, flushMs: 5 });
  relay.attach(bridge);
  return { store, chat, relay, frames };
}

describe("relay chat (phone ↔ daemon)", () => {
  it("answers a steer as one turn: running, streamed output, final agent-turn, idle", async () => {
    const { chat, relay, frames } = setup(async () => sse("Hel", "lo ", "phone."));
    await relay.onSteer("Hi from my phone");
    expect(frames[0]).toEqual(["status", "running"]);
    expect(frames.filter(f => f[0] === "output").map(f => f[1]).join("")).toBe("Hello phone.");
    expect(frames.slice(-2)).toEqual([["agent-turn", "Hello phone."], ["status", "idle"]]);
    const [cv] = chat.list();
    expect(cv).toMatchObject({ source: "relay", provider: "OLLAMA", model: "qwen3:8b", messageCount: 2 });
  });

  it("continues the same conversation, starts a new one on /new and switches model on /model", async () => {
    const fetchImpl = vi.fn(async () => sse("ok"));
    const { chat, relay, store } = setup(fetchImpl);
    await relay.onSteer("one");
    await relay.onSteer("two");
    expect(chat.list()).toHaveLength(1);
    await relay.onSteer("/model GROQ/openai/gpt-oss-20b");
    expect(chat.list()[0]).toMatchObject({ provider: "GROQ", model: "openai/gpt-oss-20b" });
    await relay.onSteer("/new");
    await relay.onSteer("/model LMSTUDIO/google/gemma-3-4b-it");
    await relay.onSteer("three");
    expect(chat.list()).toHaveLength(2);
    expect(chat.list()[0]).toMatchObject({ provider: "LMSTUDIO", model: "google/gemma-3-4b-it" });
    // A restarted daemon picks the latest relay conversation back up.
    expect(new RelayChat(chat, store, { defaultModel: async () => undefined })["current"]).toBe(chat.list()[0].id);
  });

  it("reports setup-required and provider errors as agent-turn text starting with error:", async () => {
    const none = setup(async () => sse("x"), null);
    await none.relay.onSteer("hello");
    expect(none.frames.find(f => f[0] === "agent-turn")?.[1]).toMatch(/^error: setup required/);

    const missingKey = setup(async () => sse("x"), { provider: "ANTHROPIC", model: "claude-sonnet-5-5" });
    await missingKey.relay.onSteer("hello");
    expect(missingKey.frames.find(f => f[0] === "agent-turn")?.[1]).toBe("error: no anthropic key; run: braavo keys add anthropic");
  });

  it("works through the real RelayBridge with commands from the relay and keeps frames in order", async () => {
    const posted: any[] = [];
    let deliver!: (raw: unknown) => void;
    const transport: RelayTransport = {
      register: async () => ({ sessionId: "s1" }),
      // Slow, out-of-order-prone network: later posts would overtake earlier ones without the queue.
      postEvent: async (_id, ev) => { await new Promise(r => setTimeout(r, Math.random() * 5)); posted.push(ev); },
      subscribeCommands: (_id, onCmd) => { deliver = onCmd; return () => {}; },
    };
    const { relay } = setup(async () => sse("a", "b", "c", "d"));
    const bridge = new RelayBridge(transport, relay.handlers());
    relay.attach(bridge);
    await bridge.start({ surface: "cli", label: "Braavo chat · test" });
    deliver({ type: "steer", message: "go" });
    await vi.waitFor(() => expect(posted.at(-1)).toEqual({ type: "status", state: "idle" }));
    const text = posted.filter(e => e.type === "output").map(e => Buffer.from(e.textB64, "base64").toString("utf8")).join("");
    expect(text).toBe("abcd");
    expect(posted[0]).toEqual({ type: "status", state: "running" });
    expect(posted.at(-2)).toEqual({ type: "agent-turn", summary: "abcd" });
  });
});

describe("company commands from the phone", () => {
  it("shows the panel, pauses an agent and runs a routine through the relay chat", async () => {
    const { hire, companyCommand } = await import("../company");
    const { store, relay, frames, chat } = setup(async () => sse("x"));
    const co = store.createCompany({ name: "YULA Lab" });
    hire(store, co.id, { templates: ["ceo", "market-analyst"], urls: { "market-analyst/watch-competitors": ["https://rival.example"] } }, { keys: new Set(), local: { OLLAMA: ["qwen3:8b"] } });
    const run = vi.fn(async () => ({ outcome: "no-change", note: "1 pages · /tmp/x.md" }));
    (relay as any).options.company = (c: string, a: string) => companyCommand(store, c, a, { run, canUse: p => chat.canUse(p), memoryRoot: "/nonexistent" }, undefined);

    await relay.onSteer("/company");
    const panelText = frames.filter(f => f[0] === "agent-turn").at(-1)![1]!;
    expect(panelText).toContain("YULA Lab · 2 agents");
    expect(panelText).toContain("• General Manager — OLLAMA/qwen3:8b · medium · idle");
    expect(panelText).toContain("  • Market Analyst — OLLAMA/qwen3:8b · low · idle");
    await relay.onSteer("/pause market-analyst");
    expect(frames.filter(f => f[0] === "agent-turn").at(-1)![1]).toBe("Market Analyst: paused");
    await relay.onSteer("/run Watch competitors");
    expect(frames.filter(f => f[0] === "agent-turn").at(-1)![1]).toBe("Watch competitors: no-change · 1 pages");
    await relay.onSteer("/findings");
    expect(frames.filter(f => f[0] === "agent-turn").at(-1)![1]).toBe("No findings yet.");
    expect(chat.list()).toEqual([]); // commands never open a model conversation
  });
});

describe("receipts of the daemon chat (MOB-07, BRAAVO_RELAY_RECEIPTS=1)", () => {
  const hanging = async (_u: string, init: any) => new Response(new ReadableStream({
    start(c) { init.signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError"))); },
  }), { status: 200 });
  async function live(fetchImpl: (...a: any[]) => Promise<Response>, o: { receipts?: boolean; model?: null; memory?: CommandMemory; resume?: boolean } = {}) {
    const posted: any[] = [];
    let deliver!: (raw: unknown) => void;
    const transport: RelayTransport = {
      register: async () => ({ sessionId: "s1" }),
      postEvent: async (_id, ev) => { posted.push(ev); },
      subscribeCommands: (_id, onCmd) => { deliver = onCmd; return () => {}; },
    };
    const receipts = o.receipts ?? true;
    const s = setup(fetchImpl, o.model === null ? null : undefined);
    const relay = new RelayChat(s.chat, s.store, { defaultModel: async () => o.model === null ? undefined : { provider: "OLLAMA", model: "qwen3:8b" }, flushMs: 5, receipts });
    const bridge = new RelayBridge(transport, relay.handlers(), { receipts, memory: o.memory });
    relay.attach(bridge);
    await bridge.start({ surface: "cli", label: "Braavo chat · test" }, o.resume ? { resumeSessionId: "s1" } : undefined);
    const told = () => posted.filter(e => e.type === "command-receipt").map(e => [e.commandId, e.outcome]);
    return { ...s, relay, bridge, posted, told, deliver: (raw: unknown) => deliver(raw), until: (ok: () => void) => vi.waitFor(ok, { timeout: 3000, interval: 5 }) };
  }

  it("a message is 'written' once it is kept, a second one meanwhile is 'busy', and the turn is named and closed", async () => {
    const l = await live(hanging);
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001" });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "written"]]));
    const turn = l.posted.find(e => e.type === "turn").turnId;
    expect(turn).toMatch(/^chat-/);
    l.deliver({ type: "steer", message: "more", commandId: "cmd_00000002" });
    l.deliver({ type: "steer", message: "for an old turn", commandId: "cmd_00000003", turnId: "chat-old" });
    await l.until(() => expect(l.told().slice(1).sort()).toEqual([["cmd_00000002", "refused_busy"], ["cmd_00000003", "refused_stale_turn"]]));
    l.deliver({ type: "kill", commandId: "cmd_00000004" });
    await l.until(() => expect(l.told().at(-1)).toEqual(["cmd_00000004", "signalled"]));
    await l.until(() => expect(l.posted.filter(e => e.type === "turn").at(-1)).toEqual({ type: "turn", turnId: null }));
    expect(l.chat.list()[0]).toMatchObject({ messageCount: 1 });
    // Nothing runs any more: a Stop does not claim to have stopped anything.
    l.deliver({ type: "kill", commandId: "cmd_00000005" });
    await l.until(() => expect(l.told().at(-1)).toEqual(["cmd_00000005", "refused_not_running"]));
  });

  it("the same message sent twice is done once and answered twice", async () => {
    const fetchImpl = vi.fn(async () => sse("ok"));
    const l = await live(fetchImpl);
    for (let i = 0; i < 2; i++) l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001" });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "written"], ["cmd_00000001", "written"]]));
    await l.until(() => expect(l.posted.at(-1)).toEqual({ type: "status", state: "idle" }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("a message that cannot be noted for a restart is not carried out; a Stop is", async () => {
    const fetchImpl = vi.fn(hanging);
    let full = false;
    const l = await live(fetchImpl, { memory: { load: () => [], put: () => !full } });
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001" });
    await l.until(() => expect(l.told()).toHaveLength(1));
    full = true;
    l.deliver({ type: "kill", commandId: "cmd_00000002" });
    await l.until(() => expect(l.posted.at(-1)).toEqual({ type: "status", state: "idle" }));
    l.deliver({ type: "steer", message: "more", commandId: "cmd_00000003" });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "written"], ["cmd_00000002", "signalled"], ["cmd_00000003", "refused_not_taken"]]));
    expect(l.chat.list()[0]).toMatchObject({ messageCount: 1 });
  });

  it("a store that fails before the message is kept: certainly not taken, and never silent", async () => {
    const fetchImpl = vi.fn(async () => sse("x"));
    const l = await live(fetchImpl);
    const create = vi.spyOn(l.chat, "create").mockImplementation(() => { throw new Error("disk I/O error"); });
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001" });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "refused_not_taken"]]));
    create.mockRestore();
    vi.spyOn(l.store, "addMessage").mockImplementation(() => { throw new Error("disk I/O error"); });
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000002" });
    await l.until(() => expect(l.told()[1]).toEqual(["cmd_00000002", "refused_not_taken"]));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a store that fails right after the message is kept: it is in the conversation, so it counts as written", async () => {
    const l = await live(vi.fn(async () => sse("x")));
    const title = vi.spyOn(l.store, "updateConversation").mockImplementation(() => { throw new Error("database is locked"); });
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001" });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "written"]]));
    // The turn goes on without its title.
    await l.until(() => expect(l.posted).toContainEqual({ type: "agent-turn", summary: "x" }));
    title.mockRestore();
    // Half kept is not kept: without its conversation row the message is not there either.
    const { id } = l.chat.list()[0]!;
    l.store.db.exec("CREATE TRIGGER no_touch BEFORE UPDATE ON conversation BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    l.deliver({ type: "steer", message: "lost", commandId: "cmd_00000002" });
    await l.until(() => expect(l.told()[1]).toEqual(["cmd_00000002", "refused_not_taken"]));
    expect(l.store.messages(id).map(m => m.content)).not.toContain("lost");
  });

  it("no model: the message was not taken, and the receipt says so", async () => {
    const l = await live(async () => sse("x"), { model: null });
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001" });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "refused_program"]]));
  });

  it("after a restart a message without a known end is 'not confirmed' and is not run again; an answered one repeats its answer", async () => {
    const known = new Map<string, any>([["steer cmd_00000001", null], ["steer cmd_00000002", { outcome: "written" }], ["kill cmd_00000003", null]]);
    const memory: CommandMemory = { load: () => [...known], put: (k, r) => { known.set(k, r); return true; } };
    const fetchImpl = vi.fn(async () => sse("ok"));
    const l = await live(fetchImpl, { memory, resume: true });
    await l.until(() => expect(l.told()).toEqual([["cmd_00000001", "write_failed"]]));
    for (const id of ["cmd_00000001", "cmd_00000002"]) l.deliver({ type: "steer", message: "go", commandId: id });
    await l.until(() => expect(l.told().slice(1)).toEqual([["cmd_00000001", "write_failed"], ["cmd_00000002", "written"]]));
    // A Stop is never swallowed because an earlier run may have taken it.
    l.deliver({ type: "kill", commandId: "cmd_00000003" });
    await l.until(() => expect(l.told().at(-1)).toEqual(["cmd_00000003", "refused_not_running"]));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(known.get("steer cmd_00000001")).toEqual({ outcome: "write_failed" });
  });

  it("switch off: no receipt, no turn event, and the ids do nothing", async () => {
    const l = await live(async () => sse("ok"), { receipts: false });
    l.deliver({ type: "steer", message: "go", commandId: "cmd_00000001", turnId: "chat-old" });
    await l.until(() => expect(l.posted.at(-1)).toEqual({ type: "status", state: "idle" }));
    expect(l.posted.some(e => e.type === "turn" || e.type === "command-receipt")).toBe(false);
    expect(l.posted.at(-2)).toEqual({ type: "agent-turn", summary: "ok" });
  });
});

describe("coding jobs from the phone (KOD-02, BRAAVO_PHONE_CODE=1)", () => {
  type Started = { project: string; task: string; out: (text: string) => void; signal: AbortSignal; end: (text: string) => void };
  function phone(fetchImpl: (...a: any[]) => Promise<Response> = async () => sse("x")) {
    const s = setup(fetchImpl); const started: Started[] = [];
    (s.relay as any).options.code = { projects: () => "• shop · up to $2.00 per job",
      start: (project: string, task: string, out: Started["out"], signal: AbortSignal) => new Promise<string>(end => {
        started.push({ project, task, out, signal, end }); signal.addEventListener("abort", () => end(`Stopped: ${project}`));
      }) };
    const output = () => s.frames.filter(f => f[0] === "output").map(f => f[1]).join("");
    return { ...s, started, output };
  }
  const soon = (ok: () => void) => vi.waitFor(ok, { timeout: 3000, interval: 5 });

  it("switched off, /code is a message like any other", async () => {
    const asked: string[] = [];
    const { relay, frames, chat } = setup(async (_url, init) => { asked.push(String(init.body)); return sse("ok"); });
    await relay.onSteer("/code shop fix it");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("/code shop fix it");
    expect(frames.at(-2)).toEqual(["agent-turn", "ok"]);
    expect(chat.list()).toHaveLength(1);
  });

  it("lists the projects, and hands name and task over as they are written", async () => {
    const { relay, frames, started, chat } = phone();
    await relay.onSteer("/code");
    expect(frames).toEqual([["status", "running"], ["agent-turn", "• shop · up to $2.00 per job"], ["status", "idle"]]);
    for (const message of ["/code shop first line\n\n  --yes second", "/code shop"]) void relay.onSteer(message);
    await soon(() => expect(started.map(s => [s.project, s.task])).toEqual([["shop", "first line\n\n  --yes second"], ["shop", ""]]));
    started.forEach(s => s.end("done"));
    await relay.onSteer("/codeshop x");
    expect(started).toHaveLength(2);
    expect(chat.list()).toHaveLength(1);
  });

  it("is running until the job ends, shows what it says in whole lines and ends with its summary", async () => {
    const { relay, frames, started, output } = phone();
    const job = relay.onSteer("/code shop fix it");
    await soon(() => expect(started).toHaveLength(1));
    expect(frames).toEqual([["status", "running"]]);
    started[0].out("one\ntw");
    await soon(() => expect(output()).toBe("\n[shop]\none\n"));
    started[0].out("o");
    await new Promise(r => setTimeout(r, 30));
    expect(output()).toBe("\n[shop]\none\n");
    started[0].end("Finished: shop"); await job;
    expect(output()).toBe("\n[shop]\none\ntwo");
    expect(frames.slice(-2)).toEqual([["agent-turn", "Finished: shop"], ["status", "idle"]]);
  });

  it("names the project again when another one spoke, and a stop from the phone ends them all", async () => {
    const { relay, frames, started, output } = phone();
    const jobs = [relay.onSteer("/code shop a"), relay.onSteer("/code site b")];
    await soon(() => expect(started).toHaveLength(2));
    started[0].out("1\n"); await soon(() => expect(output()).toContain("1\n"));
    started[1].out("2\n"); await soon(() => expect(output()).toContain("2\n"));
    started[0].out("3\n"); await soon(() => expect(output()).toBe("\n[shop]\n1\n\n[site]\n2\n\n[shop]\n3\n"));
    await relay.handlers().onKill!(); await Promise.all(jobs);
    expect(started.every(s => s.signal.aborted)).toBe(true);
    expect(frames.filter(f => f[0] === "agent-turn").map(f => f[1])).toEqual(["Stopped: shop", "Stopped: site"]);
    expect(frames.at(-1)).toEqual(["status", "idle"]);
  });

  it("does not mix what a job says with an answer of the chat", async () => {
    let write!: (text: string) => void; let close!: () => void;
    const { relay, started, output, frames } = phone(async () => new Response(new ReadableStream({ start(c) {
      const send = (text: string) => c.enqueue(new TextEncoder().encode(text));
      write = text => send(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
      close = () => { send("data: [DONE]\n\n"); c.close(); };
    } }), { status: 200 }));
    const job = relay.onSteer("/code shop a");
    await soon(() => expect(started).toHaveLength(1));
    started[0].out("first\n"); await soon(() => expect(output()).toBe("\n[shop]\nfirst\n"));
    const answer = relay.onSteer("hello");
    await soon(() => expect(write).toBeTypeOf("function"));
    write("Hel"); await soon(() => expect(output()).toBe("\n[shop]\nfirst\nHel"));
    started[0].out("from the job\n"); await new Promise(r => setTimeout(r, 30));
    await relay.onSteer("/code");
    expect(frames.at(-1)).toEqual(["agent-turn", "• shop · up to $2.00 per job"]);
    write("lo."); close(); await answer;
    await soon(() => expect(output()).toBe("\n[shop]\nfirst\nHello.\n[shop]\nfrom the job\n"));
    expect(frames.filter(f => f[0] === "status").at(-1)).toEqual(["status", "running"]);
    started[0].end("Finished: shop"); await job;
    expect(frames.at(-1)).toEqual(["status", "idle"]);
  });

  const answering = () => {
    let close!: () => void;
    const s = phone(async () => new Response(new ReadableStream({ start(c) { close = () => { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close(); }; } }), { status: 200 }));
    return { ...s, close: () => close(), busy: () => soon(() => expect(close).toBeTypeOf("function")) };
  };

  it("a job that ends while the chat answers says what was held back after that answer, and then its summary", async () => {
    const { relay, frames, started, close, busy } = answering();
    const job = relay.onSteer("/code shop a");
    await soon(() => expect(started).toHaveLength(1));
    const answer = relay.onSteer("hello"); await busy();
    started[0].out("last words"); started[0].end("Finished: shop");
    await new Promise(r => setTimeout(r, 30));
    expect(frames.filter(f => f[0] !== "status")).toEqual([]);
    close(); await answer; await job;
    expect(frames.filter(f => f[0] !== "status")).toEqual([["agent-turn", "(empty answer)"], ["output", "\n[shop]\nlast words"], ["agent-turn", "Finished: shop"]]);
    expect(frames.at(-1)).toEqual(["status", "idle"]);
  });

  it("the end of the program waits until the phone heard how the jobs ended, also in the middle of an answer", async () => {
    const { relay, frames, started, close, busy } = answering();
    void relay.onSteer("/code shop a");
    await soon(() => expect(started).toHaveLength(1));
    const answer = relay.onSteer("hello"); await busy();
    started[0].out("last words");
    await relay.endCode(async () => { started[0].end("Stopped: shop"); });
    expect(frames.filter(f => f[0] !== "status")).toEqual([["output", "\n[shop]\nlast words"], ["agent-turn", "Stopped: shop"]]);
    close(); await answer;
    // A job that had ended before and waited for the answer is let go as well.
    const held = answering(); void held.relay.onSteer("/code shop a");
    await soon(() => expect(held.started).toHaveLength(1));
    const other = held.relay.onSteer("hello"); await held.busy();
    held.started[0].out("x"); held.started[0].end("Finished: shop"); await new Promise(r => setTimeout(r, 20));
    await held.relay.endCode(async () => {});
    expect(held.frames.at(-1)).toEqual(["agent-turn", "Finished: shop"]);
    held.close(); await other;
  });

  it("the end of the program does not wait for a relay that takes nothing, nor at all without a job", async () => {
    const { relay, started } = phone();
    (relay as any).options.lastWordsMs = 50;
    relay.attach({ emitOutput: () => new Promise(() => {}), emitAgentTurn: () => new Promise(() => {}), setStatus: () => new Promise(() => {}) });
    void relay.onSteer("/code shop a");
    await soon(() => expect(started).toHaveLength(1));
    await relay.endCode(async () => { started[0].end("Stopped: shop"); });
    const none = phone(); (none.relay as any).options.lastWordsMs = 60_000;
    await none.relay.endCode(async () => {});
  });

  it("answers /code while the chat answers a message, and that answer goes on", async () => {
    let close!: () => void;
    const { relay, frames } = phone(async () => new Response(new ReadableStream({ start(c) { close = () => { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close(); }; } }), { status: 200 }));
    const answer = relay.onSteer("hello");
    await soon(() => expect(close).toBeTypeOf("function"));
    await relay.onSteer("/code");
    expect(frames).toEqual([["status", "running"], ["agent-turn", "• shop · up to $2.00 per job"]]);
    close(); await answer;
    expect(frames.at(-1)).toEqual(["status", "idle"]);
  });

  it("keeps a bounded part of what it has to hold back, and does not wait for the end of an endless line", async () => {
    const { relay, started, output } = phone();
    const job = relay.onSteer("/code shop a");
    await soon(() => expect(started).toHaveLength(1));
    started[0].out("x".repeat(4_001));
    await soon(() => expect(output()).toBe(`\n[shop]\n${"x".repeat(4_001)}`));
    started[0].out(`old${"y".repeat(19_999)}\n`);
    await soon(() => expect(output().slice(4_009)).toBe(`${"y".repeat(19_999)}\n`));
    started[0].end("Finished: shop"); await job;
  });

  it("the same message delivered twice starts one job", async () => {
    const { relay, started } = phone(); let deliver!: (raw: unknown, seq?: number) => void; const told: string[] = [];
    const bridge = new RelayBridge({
      register: async () => ({ sessionId: "s1" }), postEvent: async (_id, ev: any) => { if (ev.type === "command-receipt") told.push(ev.outcome); },
      subscribeCommands: (_id, onCmd) => { deliver = onCmd as never; return () => {}; },
    }, relay.handlers(), { receipts: true });
    relay.attach(bridge);
    await bridge.start({ surface: "cli", label: "Braavo chat · test" });
    for (let i = 0; i < 2; i++) deliver({ type: "steer", message: "/code shop fix it", commandId: "cmd_00000001" });
    await soon(() => expect(told).toEqual(["written", "written"]));
    expect(started).toHaveLength(1);
    started[0].end("Finished: shop");
  });
});
