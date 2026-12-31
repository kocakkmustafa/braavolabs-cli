import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../../daemon/store";
import { ChatService } from "../../daemon/chat";
import { Daemon } from "../../daemon/server";
import { DaemonClient, daemonFetch, DaemonRequestError, parseFrame, parseModelFlag, type ChatStreamEvent } from "../daemon-client";

const TOKEN = "k".repeat(43);
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const sse = (...texts: string[]) => new Response([
  ...texts.map(t => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`),
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });

async function boot() {
  const store = new DaemonStore(":memory:");
  const chat = new ChatService(store, { keys: { get: () => undefined }, keyProviders: () => [], fetchImpl: (async () => sse("Merhaba", " dünya")) as never });
  const daemon = new Daemon({ store, token: TOKEN, version: "test", chat });
  const port = await daemon.listen(0);
  cleanup.push(() => store.close(), () => daemon.close());
  return new DaemonClient({ port, token: TOKEN });
}

describe("daemon chat client", () => {
  it("creates a conversation and streams a turn from a real daemon", async () => {
    const client = await boot();
    const { conversation } = await client.json<{ conversation: { id: string } }>("POST", "/conversations", { provider: "OLLAMA", model: "qwen3:8b" });
    const events: ChatStreamEvent[] = [];
    await client.turn(conversation.id, "selam", e => events.push(e));
    expect(events.filter(e => e.type === "delta").map(e => (e as { text: string }).text).join("")).toBe("Merhaba dünya");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    const shown = await client.json<{ messages: Array<{ role: string }> }>("GET", `/conversations/${conversation.id}`);
    expect(shown.messages.map(m => m.role)).toEqual(["user", "assistant"]);
  });

  it("surfaces daemon errors with their code and rejects a wrong token", async () => {
    const client = await boot();
    const { conversation } = await client.json<{ conversation: { id: string } }>("POST", "/conversations", { provider: "ANTHROPIC", model: "claude-sonnet-5-5" });
    await expect(client.turn(conversation.id, "hi", () => {})).rejects.toMatchObject({ status: 400, code: "missing-key" });
    const wrong = new DaemonClient({ port: (client as any).endpoint.port, token: "x".repeat(43) });
    await expect(wrong.json("GET", "/conversations")).rejects.toBeInstanceOf(DaemonRequestError);
  });

  it("waits for work without the limit of the built-in fetch, and says how a call ended", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.url === "/v1/tasks/slow/run") setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"outcome":"done"}'); }, 300);
      else if (req.url === "/v1/goals/cut/run") { res.writeHead(200); res.write("half"); setTimeout(() => res.destroy(), 20); }
      else if (req.url === "/v1/conversations/c/messages") { res.writeHead(200); res.write('event: delta\ndata: {"text":"a"}\n\n'); }
      else if (req.url === "/v1/routines/none/run") { res.writeHead(204); res.end(); }
      else if (req.url !== "/v1/goals/never/again") { res.writeHead(200); res.end("{}"); }
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    cleanup.push(() => { server.closeAllConnections(); server.close(); });
    const { port } = server.address() as { port: number };
    const builtin = vi.spyOn(globalThis, "fetch"); // its 300 s without an answer cannot be set, so work must not go over it
    cleanup.push(() => builtin.mockRestore());
    const client = new DaemonClient({ port, token: TOKEN });
    expect(await client.json("POST", "/tasks/slow/run")).toEqual({ outcome: "done" });
    expect(await client.json("POST", "/routines/none/run")).toBeUndefined();
    await expect(client.json("POST", "/goals/cut/run")).rejects.toMatchObject({ name: "TypeError", message: "terminated" });
    const reading = new AbortController(), heard: ChatStreamEvent[] = [];
    await expect(client.turn("c", "hi", e => { heard.push(e); reading.abort(); }, reading.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(heard).toEqual([{ type: "delta", text: "a" }]);

    const at = `http://127.0.0.1:${port}/v1/goals/never/again`;
    const waiting = new AbortController(), before = new AbortController();
    const never = daemonFetch(at, { method: "POST", signal: waiting.signal });
    setTimeout(() => waiting.abort(), 30);
    await expect(never).rejects.toMatchObject({ name: "AbortError" });
    before.abort();
    await expect(daemonFetch(at, { method: "POST", signal: before.signal })).rejects.toMatchObject({ name: "AbortError" });
    await expect(daemonFetch("http://127.0.0.1:1/v1/tasks/t/run", { method: "POST" })).rejects.toMatchObject({ name: "TypeError", message: "fetch failed", cause: { code: "ECONNREFUSED" } });
    expect(builtin).not.toHaveBeenCalled();

    // Everything else is answered at once and stays with the built-in one.
    await client.json("GET", "/tasks/slow");
    await client.json("PATCH", "/tasks/slow", { status: "CANCELLED" });
    expect(builtin).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(["POST /v1/tasks/slow/run", "POST /v1/routines/none/run", "POST /v1/goals/cut/run", "POST /v1/conversations/c/messages", "POST /v1/goals/never/again", "GET /v1/tasks/slow", "PATCH /v1/tasks/slow"]);
  });

  it("parses frames and PROVIDER/model flags with slashes in the model", () => {
    expect(parseFrame('event: delta\ndata: {"text":"a"}')).toEqual({ type: "delta", text: "a" });
    expect(parseFrame("event: delta")).toBeNull();
    expect(parseModelFlag("groq/openai/gpt-oss-20b")).toEqual({ provider: "GROQ", model: "openai/gpt-oss-20b" });
    expect(parseModelFlag("ollama")).toBeUndefined();
  });
});
