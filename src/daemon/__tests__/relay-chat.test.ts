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
