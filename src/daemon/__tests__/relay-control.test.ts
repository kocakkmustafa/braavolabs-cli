import { expect, it, vi } from "vitest";
import { RelayChat } from "../relay-chat";
import type { ChatService } from "../chat";
import type { DaemonStore } from "../store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const choice = { provider: "OLLAMA", model: "synthetic" };
function fixture() {
  const lookup = deferred<typeof choice>();
  const answer = deferred<void>();
  const chat = {
    create: vi.fn(() => ({ id: "first" })), send: vi.fn(() => answer.promise),
    abort: vi.fn(), isBusy: () => false, update: vi.fn(),
  };
  const store = { latestConversation: () => undefined, getConversation: () => ({ id: "first" }) };
  const bridge = { setStatus: vi.fn(async (_state: string) => {}), emitOutput: async () => {},
    emitAgentTurn: vi.fn(async (_text: string) => {}), emitAudit: vi.fn(async (_text: string) => {}) };
  const relay = new RelayChat(chat as unknown as ChatService, store as unknown as DaemonStore,
    { company: async () => "paused", defaultModel: () => lookup.promise });
  relay.attach(bridge);
  return { lookup, answer, chat, relay, bridge };
}

it("Stop during model lookup prevents a later send and releases the turn", async () => {
  const { lookup, answer, chat, relay } = fixture();
  const first = relay.onSteer("private");
  await relay.handlers().onKill();
  lookup.resolve(choice);
  answer.resolve();
  await first;
  expect(chat.create).not.toHaveBeenCalled();
  expect(chat.send).not.toHaveBeenCalled();
  await relay.onSteer("next");
  expect(chat.send).toHaveBeenCalledTimes(1);
});

it("reserves one turn before discovery and keeps Stop bound across /new and /model", async () => {
  const { lookup, answer, chat, relay, bridge } = fixture();
  const first = relay.onSteer("first");
  const duplicate = relay.onSteer("second");
  lookup.resolve(choice);
  await vi.waitFor(() => expect(chat.send).toHaveBeenCalled());
  try {
    await relay.onSteer("/model OLLAMA/other");
    await relay.onSteer("/new");
    await relay.onSteer("/pause task");
    await relay.handlers().onKill();
    expect(chat.abort).toHaveBeenCalledWith("first");
    expect(chat.update).not.toHaveBeenCalled();
    expect(chat.send).toHaveBeenCalledTimes(1);
    expect(bridge.setStatus).not.toHaveBeenCalledWith("idle");
    expect(bridge.emitAgentTurn.mock.calls.flat().join(" ")).not.toContain("second");
  } finally {
    answer.resolve();
    await Promise.all([first, duplicate]);
  }
});

it("releases the turn before the idle acknowledgement arrives", async () => {
  const { lookup, answer, chat, relay, bridge } = fixture();
  const idle = deferred<void>();
  bridge.setStatus.mockImplementation(async state => { if (state === "idle") await idle.promise; });
  lookup.resolve(choice);
  answer.resolve();
  const first = relay.onSteer("first");
  await vi.waitFor(() => expect(bridge.setStatus).toHaveBeenCalledWith("idle"));
  const next = relay.onSteer("next");
  idle.resolve();
  await Promise.all([first, next]);
  expect(chat.send).toHaveBeenCalledTimes(2);
});

it("labels aborted partial answers as stopped", async () => {
  const { lookup, chat, relay, bridge } = fixture();
  lookup.resolve(choice);
  chat.send.mockImplementation(async (...args: unknown[]) => {
    const emit = args[2] as (event: unknown) => void;
    emit({ type: "delta", text: "partial" });
    emit({ type: "done", stopReason: "aborted" });
  });
  await relay.onSteer("first");
  expect(bridge.emitAgentTurn).toHaveBeenCalledWith("Reply stopped.\n\npartial");
});
