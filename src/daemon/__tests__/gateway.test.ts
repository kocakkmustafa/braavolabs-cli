// EK1-06: models for other tools on this computer. Synthetic provider and platform; real loopback listeners, no other network.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalAddress } from "../gateway";
import type { Confirmation } from "../gateway-confirm";
import { PersonCheck } from "../gateway-person";
import { openLocalAddress } from "../gateway-setup";
import { accessFile, AccessStore, endAllAccess } from "../gateway-store";
import { apiExecutorRequest, executorKeyStore } from "../executor-key-store";
import { RunRegistry, stopEverything } from "../runs";
import { Daemon } from "../server";
import { DaemonStore } from "../store";
import { memorySecrets } from "../../test-support/memory-secrets";
import { executorStub, tenantId, token as stubToken, userId } from "./executor-stub";
import { expectMode } from "../../test-support/platform";

const NAME = "llama-3.3-70b-versatile"; const MODEL = `GROQ/${NAME}`;
const claims = (tenantId: string, userId = "u1") => `x.${Buffer.from(JSON.stringify({ tenantId, userId })).toString("base64url")}.${randomUUID()}`;
const sse = (...chunks: unknown[]) => [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
const piece = (content: string, finish_reason: string | null = null) => ({ choices: [{ delta: { content }, finish_reason }] });
/** Longer than what is held back so that the pieces say nothing about the key. */
const LONG = "x".repeat(300);
const USED = { choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } };
const whole = () => new Response(sse(piece("hel"), piece("lo", "stop"), USED), { status: 200 });
/** An answer that starts and then stays open until its request is ended. */
const open = (init: RequestInit) => new Response(new ReadableStream({ start(c) {
  c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(piece(`begin${LONG}`))}\n\n`));
  init.signal!.addEventListener("abort", () => c.error(new Error("aborted")));
} }), { status: 200 });

let dir: string; let store: DaemonStore; let runs: RunRegistry; let companyId: string; let address: LocalAddress | undefined;
let cfg: { apiUrl: string; token?: string }; let secret: string;
let provider: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
let platform: Record<string, () => { status: number; body?: unknown }>; let asked: string[];
let confirm: ReturnType<typeof vi.fn<(reason: string, signal?: AbortSignal) => Promise<Confirmation>>>;
let changed: string[];

const start = async (env: NodeJS.ProcessEnv = { BRAAVO_LOCAL_ADDRESS: "1" }, more: object = {}) => address = await openLocalAddress({
  store, runs, dir, keys: { get: () => secret }, usageFor: () => undefined, link: () => ({ platformCompanyId: "cmp_1", apiUrl: cfg.apiUrl, owner: "t1:u1" }),
  log: () => undefined, onChange: id => changed.push(id), env, load: () => ({ ...cfg }) as never, port: 0, confirm, backend: memorySecrets().backend, providerFetch: provider as never,
  fetchImpl: async (url: string, init?: { method?: string }) => {
    const path = new URL(url).pathname.replace("/api/v1", "").replace(/holds\/.*\//, "holds/ID/"); asked.push(path);
    const { status, body } = (platform[path] ?? (() => ({ status: 404, body: { error: "Not found" } })))();
    void init; return new Response(JSON.stringify(body ?? {}), { status, headers: { "content-type": "application/json" } });
  }, ...more,
});
const give = async (more: object = {}) => address!.give({ name: "Editor", models: [MODEL], limitUsd: 5, ...more });
const post = (token: string, body: object = {}, path = "/v1/chat/completions", headers: Record<string, string> = {}) => fetch(address!.address + path, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers },
  body: JSON.stringify({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "a private sentence" }], ...body }),
});
const raw = (headers: Record<string, string>, path = "/v1/models") => new Promise<number>((resolve, reject) => {
  const req = httpRequest({ host: "127.0.0.1", port: new URL(address!.address!).port, path, headers }, res => { res.resume(); resolve(res.statusCode!); });
  req.on("error", reject); req.end();
});
const soon = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "local-address-")); store = new DaemonStore(":memory:"); runs = new RunRegistry(() => store.stoppedAt() !== null);
  companyId = store.createCompany({ name: "Acme" }).id; store.priceOverrides = { [MODEL]: { inputPerM: 1000, outputPerM: 1000 } };
  cfg = { apiUrl: "https://braavolabs.com/api/v1", token: claims("t1") }; secret = randomUUID(); asked = []; changed = [];
  provider = vi.fn(async () => whole()); confirm = vi.fn(async () => "yes" as const);
  platform = { "/users/me": () => ({ status: 200, body: { role: "MEMBER" } }) };
});
afterEach(async () => { await address?.close(); address = undefined; store.close(); rmSync(dir, { recursive: true, force: true }); });

describe("the switch", () => {
  it("off: no port, no file, and the daemon does not know the routes", async () => {
    expect(await start({})).toBeUndefined();
    expect(await start({ BRAAVO_LOCAL_ADDRESS: "true" })).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
    const token = randomUUID(); const daemon = new Daemon({ store, token, version: "t" }); const port = await daemon.listen();
    for (const method of ["GET", "POST", "DELETE"]) {
      expect((await fetch(`http://127.0.0.1:${port}/v1/local-access`, { method, headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
    }
    await daemon.close();
  });

  it("a port in use closes nothing else and is never replaced by another port", async () => {
    await start(); const first = address!; const lines: string[] = [];
    const port = Number(new URL(first.address!).port);
    const second = await openLocalAddress({ store, runs, dir: mkdtempSync(join(dir, "x")), keys: { get: () => secret }, usageFor: () => undefined, link: () => null,
      log: line => lines.push(line), env: { BRAAVO_LOCAL_ADDRESS: "1" }, load: () => cfg as never, port });
    expect(second).toBeUndefined(); expect(lines[0]).toContain(String(port));
  });
});

describe("who may use it", () => {
  it("answers in the OpenAI format, whole and as a stream", async () => {
    await start(); const { token } = await give();
    const body = await (await post(token)).json() as object;
    expect(body).toMatchObject({ object: "chat.completion", model: MODEL, choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } });
    const text = await (await post(token, { stream: true, stream_options: { include_usage: true }, model: NAME })).text();
    const lines = text.trim().split("\n\n"); expect(lines.at(-1)).toBe("data: [DONE]");
    const chunks = lines.slice(0, -1).map(l => JSON.parse(l.slice(6)));
    expect(chunks.map(c => c.choices[0]?.delta?.content ?? c.choices[0]?.finish_reason ?? c.usage.total_tokens)).toEqual(["", "hello", "stop", 24]);
    expect((provider.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe(`Bearer ${secret}`);
  });

  it("answers in the Anthropic format too, with x-api-key", async () => {
    await start(); const { token } = await give();
    const send = (stream: boolean) => fetch(`${address!.address}/v1/messages`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 10, stream, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }) });
    expect(await (await send(false)).json()).toMatchObject({ type: "message", role: "assistant", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 4 } });
    const events = [...(await (await send(true)).text()).matchAll(/^event: (.*)$/gm)].map(m => m[1]);
    expect(events).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  });

  it("refuses a web page and another host, also with a good token", async () => {
    await start(); const { token } = await give(); const port = new URL(address!.address!).port;
    const good = { authorization: `Bearer ${token}`, host: `127.0.0.1:${port}` };
    expect(await raw(good)).toBe(200);
    expect(await raw({ ...good, host: `localhost:${port}` })).toBe(200);
    expect(await raw({ ...good, origin: "https://example.com" })).toBe(403);
    expect(await raw({ ...good, origin: "null" })).toBe(403);
    expect(await raw({ ...good, "sec-fetch-site": "same-origin" })).toBe(403);
    for (const host of ["example.com", `example.com:${port}`, "127.0.0.1", "127.0.0.1:1", `127.0.0.1.example.com:${port}`]) expect(await raw({ ...good, host })).toBe(403);
    // A form of a page can send text/plain without asking first.
    expect((await post(token, {}, "/v1/chat/completions", { "Content-Type": "text/plain" })).status).toBe(400);
    expect(provider).not.toHaveBeenCalled();
  });

  it("wants its own token: not none, not a guess, not the daemon's", async () => {
    await start(); const daemonToken = randomUUID(); const { token } = await give();
    const daemon = new Daemon({ store, token: daemonToken, version: "t", localAddress: address }); const port = await daemon.listen();
    for (const t of ["", randomUUID(), daemonToken, `${token}x`]) expect((await post(t)).status).toBe(401);
    // And the tool's token opens nothing of the daemon: no approvals, files, employees, connections.
    for (const path of ["health", "companies", "approvals", "local-access", "conversations", "stop"]) {
      expect((await fetch(`http://127.0.0.1:${port}/v1/${path}`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    }
    for (const path of ["/v1/companies", "/v1/approvals", "/v1/local-access", "/v1/chat/completions/x", "/"]) {
      expect((await fetch(address!.address + path, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404);
    }
    expect(provider).not.toHaveBeenCalled(); await daemon.close();
  });

  it("refuses a model that was not given, and shows only the given ones", async () => {
    store.priceOverrides["GROQ/other"] = { inputPerM: 1, outputPerM: 1 };
    await start(); const { token } = await give();
    for (const model of ["GROQ/other", "ANTHROPIC/claude-sonnet-5-5", "other", ""]) expect([400, 404]).toContain((await post(token, { model })).status);
    expect((await (await fetch(`${address!.address}/v1/models`, { headers: { Authorization: `Bearer ${token}` } })).json() as { data: Array<{ id: string }> }).data.map(m => m.id)).toEqual([MODEL]);
    expect(provider).not.toHaveBeenCalled();
  });

  it("refuses an expired access", async () => {
    await start(); const { token, access } = await give({ days: 1 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(access.expiresAt) + 1 });
    try { expect((await post(token)).status).toBe(401); expect(address!.list()[0].state).toBe("expired"); }
    finally { vi.useRealTimers(); }
    expect((await post(token)).status).toBe(200);
  });

  it("refuses what it cannot carry instead of dropping it", async () => {
    await start(); const { token } = await give();
    const image = [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }];
    for (const body of [{ n: 2 }, { stop: ["x"] }, { response_format: { type: "json_object" } }, { messages: image }, { messages: [] }, { temperature: 9 }, { tool_choice: "required" }]) {
      expect((await post(token, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(provider).not.toHaveBeenCalled();
    const tools = [{ type: "function", function: { name: "look", description: "d", parameters: { type: "object", properties: {} } } }];
    expect((await post(token, { tools, tool_choice: "auto", temperature: 0.5 })).status).toBe(200);
    expect(JSON.parse(provider.mock.calls[0][1].body as string)).toMatchObject({ temperature: 0.5, tool_choice: "auto", max_tokens: 10, tools: [{ function: { name: "look" } }] });
  });
});

describe("giving", () => {
  it("needs the person's yes from the system; nothing else gives a token", async () => {
    await start();
    for (const said of ["no", "unavailable"] as const) { confirm.mockResolvedValueOnce(said); await expect(give()).rejects.toThrow(); }
    expect(address!.list()).toEqual([]);
    let answer!: (v: Confirmation) => void; confirm.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const first = give(); await soon(() => expect(confirm).toHaveBeenCalledTimes(3));
    await expect(give({ name: "Second" })).rejects.toMatchObject({ code: "ASKING" });
    answer("yes"); const { token, access } = await first;
    expect(confirm.mock.calls[2][0]).toContain("Editor"); expect(confirm.mock.calls[2][0]).toContain(MODEL); expect(confirm.mock.calls[2][0]).toContain("$5.00");
    expect(JSON.stringify(address!.list())).not.toContain(token); expect(access).toMatchObject({ limitUsd: 5, spentUsd: 0, state: "live" });
  });

  it("gives nothing when the asker left at the last look at the rights", async () => {
    const gone = new AbortController(); let looks = 0; await start(undefined, { });
    const may = PersonCheck.prototype.may; const spy = vi.spyOn(PersonCheck.prototype, "may").mockImplementation(async function (this: PersonCheck, ask) { const said = await may.call(this, ask); if (++looks === 2) gone.abort(); return said; });
    try { await expect(address!.give({ name: "Editor", models: [MODEL] }, gone.signal)).rejects.toMatchObject({ code: "NOT_CONFIRMED" }); expect(address!.list()).toEqual([]); } finally { spy.mockRestore(); }
  });

  it("a sign-out counts while the address is switched off", async () => {
    const token = randomUUID(); const endAccess = vi.fn(async () => 2); const daemon = new Daemon({ store, token, version: "t", endAccess }); const port = await daemon.listen();
    const end = (query: string) => fetch(`http://127.0.0.1:${port}/v1/local-access${query}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
    expect((await end("")).status).toBe(404); expect(endAccess).not.toHaveBeenCalled();
    expect(await (await end("?why=signed-out")).json()).toEqual({ ended: 2 }); await daemon.close();
  });

  it("a closed address is not a switched-off one: it says so, and everything can still be taken back", async () => {
    const token = randomUUID(); const endAccess = vi.fn(async (_why: string) => 1); const daemon = new Daemon({ store, token, version: "t", endAccess, localAddressClosed: true }); const port = await daemon.listen();
    const ask = async (method: string, path = "") => {
      const r = await fetch(`http://127.0.0.1:${port}/v1/local-access${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      return { status: r.status, body: await r.json() };
    };
    for (const [method, path] of [["GET", ""], ["POST", ""], ["GET", "/la_1"], ["DELETE", "/la_1"]]) expect(await ask(method, path)).toMatchObject({ status: 503, body: { code: "CLOSED" } });
    expect(endAccess).not.toHaveBeenCalled();
    expect(await ask("DELETE")).toEqual({ status: 200, body: { ended: 1 } }); await ask("DELETE", "?why=signed-out");
    expect(endAccess.mock.calls).toEqual([["taken-back"], ["signed-out"]]); await daemon.close();
  });

  it("closing takes the question away: the daemon does not wait for its answer, and a late yes gives nothing", async () => {
    await start(); const token = randomUUID(); const daemon = new Daemon({ store, token, version: "t", localAddress: address }); const port = await daemon.listen();
    let answer!: (v: Confirmation) => void; confirm.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const asked = fetch(`http://127.0.0.1:${port}/v1/local-access`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Editor", models: [MODEL] }) });
    await soon(() => expect(confirm).toHaveBeenCalledTimes(1)); const stop = confirm.mock.calls[0][1]!;
    await address!.close(); expect(stop.aborted).toBe(true); expect((await asked).status).toBe(403); await daemon.close();
    await expect(give({ name: "Late" })).rejects.toMatchObject({ code: "NOT_CONFIRMED" });
    answer("yes"); address = undefined; await new Promise(resolve => setImmediate(resolve));
    const file = new AccessStore(accessFile(dir)); expect(file.list()).toEqual([]); file.close();
  });

  it("a Stop of the workspace is told apart from the Stop of this computer", async () => {
    platform["/governance/scope-stop"] = () => ({ status: 200, body: { latches: [{ id: "l", scope: "tenant", targetId: "t1", engagedBy: "u", engagedAt: "2026-12-25T00:00:00Z" }] } });
    await start(); await expect(give()).rejects.toMatchObject({ code: "WORK_STOPPED" });
    store.setStopped("x"); await expect(give()).rejects.toMatchObject({ code: "STOPPED" });
  });

  it("gives nothing when the asker left, the account changed or work was stopped during the question", async () => {
    await start(); const gone = new AbortController();
    confirm.mockImplementationOnce(async () => { gone.abort(); return "yes"; });
    await expect(address!.give({ name: "A", models: [MODEL] }, gone.signal)).rejects.toMatchObject({ code: "NOT_CONFIRMED" });
    confirm.mockImplementationOnce(async () => { cfg.token = claims("t2"); return "yes"; });
    await expect(give()).rejects.toThrow(); cfg.token = claims("t1");
    confirm.mockImplementationOnce(async () => { store.setStopped("x"); return "yes"; });
    await expect(give()).rejects.toMatchObject({ code: "CHANGED" }); store.clearStopped();
    expect(address!.list()).toEqual([]);
  });

  it("refuses names that hide text, unpriced models, a wrong limit or duration, and a second access of the same name", async () => {
    await start(); store.priceOverrides["OLLAMA/x:cloud"] = undefined as never;
    for (const wrong of [{ name: "" }, { name: "a‮b" }, { name: "x".repeat(61) }, { models: [] }, { models: ["GROQ/unpriced"] }, { models: ["OLLAMA/x:cloud"] }, { models: ["CUSTOM/x"] },
      { limitUsd: 0 }, { limitUsd: "5" }, { limitUsd: Infinity }, { days: 0 }, { days: 91 }, { days: 1.5 }, { companyId: "nope" }]) {
      await expect(give(wrong), JSON.stringify(wrong)).rejects.toMatchObject({ status: 400 });
    }
    expect(confirm).not.toHaveBeenCalled();
    await give(); await expect(give({ name: "editor" })).rejects.toMatchObject({ code: "NAME_USED" });
  });

  it("keeps only a digest, in a file of the owner, and no text of a call", async () => {
    await start(); const { token, access } = await give(); await (await post(token)).json();
    expect(address!.calls(access.id)).toMatchObject([{ model: MODEL, usd: 0.024, state: "done", inputTokens: 20, outputTokens: 4 }]);
    expectMode(accessFile(dir), 0o600);
    const bytes = readdirSync(dir).map(f => readFileSync(join(dir, f)).toString("latin1")).join("");
    expect(bytes).toContain("Editor");
    for (const hidden of [token, token.slice(13), secret, "private sentence", "hello"]) expect(bytes).not.toContain(hidden);
    expect(JSON.stringify(store.recentActivity(companyId, 20))).not.toContain(token);
  });
});

it("the pieces of an answer say nothing about the provider key: a right guess looks like a wrong one", async () => {
  await start(); const { token } = await give();
  const pieces = async (guess: string) => {
    provider.mockImplementation(async () => new Response(sse(piece(guess), piece("\n"), piece(LONG), piece("end", "stop"), USED), { status: 200 }));
    return [...(await (await post(token, { stream: true })).text()).matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map(m => (JSON.parse(`"${m[1]}"`) as string).length);
  };
  const right = await pieces(secret.slice(0, 12)); const wrong = await pieces(`${secret.slice(0, 11)}#`);
  expect(right).toEqual(wrong); expect(right.length).toBeGreaterThan(2);
  provider.mockImplementation(async () => new Response(sse(piece(LONG + secret.slice(0, 20)), piece(secret.slice(20) + LONG, "stop"), USED), { status: 200 }));
  const text = await (await post(token, { stream: true })).text(); expect(text).toContain("[redacted]"); expect(text).not.toContain(secret.slice(0, 20));
});

it("an id cannot carry personal data past the masking", async () => {
  await start(); const { token } = await give();
  const messages = (id: string) => [{ role: "user", content: "x" }, { role: "assistant", tool_calls: [{ id, type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: id, content: "y" }];
  expect((await post(token, { messages: messages("a.person@example.com") })).status).toBe(400); expect(provider).not.toHaveBeenCalled();
  expect((await post(token, { messages: messages("functions.f:0") })).status).toBe(200);
});

describe("the end of an access", () => {
  const running = async () => {
    provider.mockImplementation(async (_url, init) => open(init));
    const given = await give(); const res = await post(given.token, { stream: true });
    const reader = res.body!.getReader(); let text = "";
    while (!text.includes("begin")) text += new TextDecoder().decode((await reader.read()).value);
    const rest = async () => { for (;;) { const { done, value } = await reader.read(); if (done) return text; text += new TextDecoder().decode(value); } };
    return { ...given, rest };
  };

  it("taking back works at once, also in the middle of an answer", async () => {
    await start(); const { access, token, rest } = await running();
    expect(address!.end("taken-back", access.id)).toBe(1);
    expect((provider.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true); // now, not at the next look at the file
    const text = await rest(); expect(text).toContain("invalid_api_key"); expect(text).not.toContain("[DONE]");
    expect(await raw({ authorization: `Bearer ${token}` })).toBe(401);
    expect((await post(token)).status).toBe(401); expect(provider).toHaveBeenCalledTimes(1);
    expect(address!.end("taken-back", access.id)).toBe(0);
  });

  it("signing out in another process ends a running answer and every access for good", async () => {
    await start(); const { token, rest } = await running();
    expect(endAllAccess(dir, "signed-out")).toBe(1);
    expect(await rest()).not.toContain("[DONE]");
    expect((await post(token)).status).toBe(401);
    expect(address!.list()[0]).toMatchObject({ state: "ended", endedWhy: "signed-out" });
  });

  it("removing the computer on the platform ends it, also when this service runs no steps", async () => {
    const stub = await executorStub(); const { backend } = memorySecrets();
    try {
      const own = await executorKeyStore({ apiUrl: stub.url, actor: { tenantId, userId }, request: apiExecutorRequest({ apiUrl: stub.url, token: stubToken } as never), backend }).enroll();
      cfg = { apiUrl: stub.url, token: claims(tenantId, userId) }; let computers = [{ computerId: own.computerId }];
      platform["/executor/v1/computers"] = () => ({ status: 200, body: { computers } });
      await start(undefined, { backend }); const { token, access } = await give(); expect((await post(token)).status).toBe(200);
      computers = [];
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16_000 });
      try { expect((await post(token)).status).toBe(401); } finally { vi.useRealTimers(); }
      expect(address!.list().find(a => a.id === access.id)).toMatchObject({ endedWhy: "computer-removed" });
    } finally { await stub.close(); }
  });

  it("a sign-in as somebody else ends only what other accounts gave, without a daemon", () => {
    const file = new AccessStore(accessFile(dir));
    for (const owner of ["t1:u1", "t1:u2"]) file.create({ name: owner, companyId, models: [MODEL], limitMicros: 1, expiresAt: "2999-01-01T00:00:00.000Z", account: { apiUrl: "a", owner } });
    expect(endAllAccess(dir, "signed-out", { apiUrl: "a", owner: "t1:u2" })).toBe(1);
    expect(file.list().filter(a => a.endedAt === null).map(a => a.name)).toEqual(["t1:u2"]);
    expect(endAllAccess(dir, "signed-out", null)).toBe(1); file.close();
  });

  it("closing starts nothing new, also for a request whose body is still arriving", async () => {
    // The provider's side ends a moment after it was told to.
    provider.mockImplementation(async (_url, init) => new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(piece(LONG))}\n\n`)); init.signal!.addEventListener("abort", () => setTimeout(() => c.error(new Error("aborted")), 400));
    } }), { status: 200 }));
    await start(); const { token } = await give(); const first = post(token, { stream: true }).then(r => r.text());
    await soon(() => expect(provider).toHaveBeenCalledTimes(1));
    const body = JSON.stringify({ model: MODEL, max_tokens: 10, messages: [{ role: "user", content: "late" }] });
    const late = new Promise<number>(resolve => {
      const req = httpRequest({ host: "127.0.0.1", port: new URL(address!.address!).port, path: "/v1/chat/completions", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": body.length, Authorization: `Bearer ${token}` } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on("error", () => resolve(0)); req.write(body.slice(0, 10)); setTimeout(() => req.end(body.slice(10)), 200);
    });
    await new Promise(resolve => setTimeout(resolve, 100)); const closed = address!.close(); address = undefined;
    expect(await late).toBe(403); await first; await closed;
    expect(provider).toHaveBeenCalledTimes(1); expect(store.costEvents(companyId)).toHaveLength(1);
  });

  it("another account, or none, ends it for good, even when the first one comes back", async () => {
    await start(); const { token } = await give(); const before = cfg.token;
    cfg.token = claims("t1", "u2"); expect((await post(token)).status).toBe(401);
    cfg.token = before; expect((await post(token)).status).toBe(401);
    const again = await give({ name: "Again" }); cfg.token = undefined; address!.sweep(); cfg.token = before;
    expect((await post(again.token)).status).toBe(401); expect(provider).not.toHaveBeenCalled();
  });

  it("a token of an earlier account ends only what that account gave", async () => {
    await start(); const old = await give(); cfg.token = claims("t1", "u2"); const own = await give({ name: "Own" });
    expect((await post(old.token)).status).toBe(401);
    expect(address!.list().map(a => [a.name, a.state]).sort()).toEqual([["Editor", "ended"], ["Own", "live"]]);
    expect((await post(own.token)).status).toBe(200);
  });

  it("a sign-in that cannot be read for a moment is no sign-out", async () => {
    let locked = false;
    await start(undefined, { load: () => { if (locked) throw new Error("locked"); return { ...cfg }; } }); const { token } = await give();
    locked = true; address!.sweep();
    expect((await post(token)).status).toBe(503); expect(address!.list()[0].state).toBe("live"); expect(provider).not.toHaveBeenCalled();
    locked = false; expect((await post(token)).status).toBe(200);
  });

  it("Stop on this computer cuts a running answer and holds the next one until resume", async () => {
    await start(); const { token, rest } = await running();
    stopEverything({ store, runs }, "local");
    const text = await rest(); expect(text).toContain("access_denied"); expect(text).not.toContain("[DONE]");
    provider.mockImplementation(async () => whole());
    expect((await post(token)).status).toBe(403); expect(provider).toHaveBeenCalledTimes(1);
    store.clearStopped(); expect((await post(token)).status).toBe(200);
  });

  it("a tool that leaves ends its call", async () => {
    provider.mockImplementation(async (_url, init) => open(init));
    await start(); const { token, access } = await give(); const leave = new AbortController();
    const res = await fetch(`${address!.address}/v1/chat/completions`, { method: "POST", signal: leave.signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 10, stream: true, messages: [{ role: "user", content: "x" }] }) });
    await res.body!.getReader().read(); leave.abort();
    await soon(() => expect(address!.calls(access.id)[0].state).toBe("cut"));
    expect(runs.size).toBe(0);
  });
});

describe("the person behind it", () => {
  it.each([
    ["role", { "/users/me": () => ({ status: 200, body: { role: "VIEWER" } }) }, 403],
    ["seat", { "/billing/seats": () => ({ status: 200, body: { canStart: false } }) }, 403],
    ["team stop", { "/governance/scope-stop": () => ({ status: 200, body: { latches: [{ id: "l", scope: "tenant", targetId: "t1", engagedBy: "u", engagedAt: "2026-12-25T00:00:00Z" }] } }) }, 403],
    ["company stop", { "/governance/scope-stop": () => ({ status: 200, body: { latches: [{ id: "l", scope: "company", targetId: "cmp_1", engagedBy: "u", engagedAt: "2026-12-25T00:00:00Z" }] } }) }, 403],
    ["unreadable stop", { "/governance/scope-stop": () => ({ status: 200, body: { latches: [{}] } }) }, 503],
    ["seats that do not answer", { "/billing/seats": () => ({ status: 500 }) }, 503],
    ["no platform", { "/users/me": () => { throw new Error("offline"); } }, 503],
  ])("%s: nothing is sent", async (_name, change, status) => {
    await start(); const token = (await give()).token;
    await address!.close(); platform = { ...platform, ...change } as typeof platform; await start();
    expect((await post(token)).status).toBe(status); expect(provider).not.toHaveBeenCalled();
    expect(address!.list()[0].state).toBe("live"); // refused now, not ended
  });

  it("a stop of another company does not count", async () => {
    platform["/governance/scope-stop"] = () => ({ status: 200, body: { latches: [{ id: "l", scope: "company", targetId: "cmp_2", engagedBy: "u", engagedAt: "2026-12-25T00:00:00Z" }] } });
    await start(); expect((await post((await give()).token)).status).toBe(200);
  });
});

describe("money", () => {
  // About 1.4 USD at worst for a small call (1.4 thousand tokens at 0.001), 0.024 USD in fact.
  it("refuses what no longer fits before anything is sent, and counts the real cost afterwards", async () => {
    await start(); const { token, access } = await give({ limitUsd: 1.5 });
    expect((await post(token, { max_tokens: 1000 })).status).toBe(429); expect(provider).not.toHaveBeenCalled(); expect(asked).not.toContain("/spend/session-holds");
    expect((await post(token)).status).toBe(200);
    expect(address!.list()[0]).toMatchObject({ spentUsd: 0.024, calls: 1 });
    expect(store.costEvents(companyId)).toMatchObject([{ input_tokens: 20, output_tokens: 4, usd: 0.024 }]);
    expect(address!.calls(access.id)).toHaveLength(1);
  });

  it("two at the same moment at the edge of the limit: only one leaves", async () => {
    await start(); const { token } = await give({ limitUsd: 2 });
    let go!: () => void; const wait = new Promise<void>(resolve => { go = resolve; }); provider.mockImplementation(async () => { await wait; return whole(); });
    const answered: number[] = []; const both = [post(token), post(token)].map(async call => { answered.push((await call).status); });
    // Both are decided while the first is still open: a call that comes after it was settled at its smaller real cost rightly fits.
    await soon(() => expect(answered.length + provider.mock.calls.length).toBe(2)); go(); await Promise.all(both);
    expect(answered).toEqual([429, 200]); expect(provider).toHaveBeenCalledTimes(1);
  });

  it("two processes at the edge: the file itself lets only one in", () => {
    const [a, b] = [new AccessStore(accessFile(dir)), new AccessStore(accessFile(dir))];
    const { access } = a.create({ name: "x", companyId, models: [MODEL], limitMicros: 100, expiresAt: "2999-01-01T00:00:00.000Z", account: { apiUrl: "a", owner: "b" } });
    expect([a.book(access.id, "GROQ", NAME, 60), b.book(access.id, "GROQ", NAME, 60)].filter(Boolean)).toHaveLength(1);
    a.end("taken-back"); expect(b.book(access.id, "GROQ", NAME, 1)).toBeUndefined(); a.close(); b.close();
  });

  it("a cut call keeps its worst case, for the tool and for the company, once each", async () => {
    provider.mockImplementation(async (_url, init) => open(init));
    await start(); const { token, access } = await give(); const res = await post(token, { stream: true }); address!.end("taken-back", access.id); await res.text();
    await soon(() => expect(store.costEvents(companyId)).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 50));
    const [spent] = store.costEvents(companyId); expect(spent.usd).toBeGreaterThan(1); expect(store.costEvents(companyId)).toHaveLength(1);
    expect(address!.list()[0].spentUsd).toBeCloseTo(spent.usd, 5);
  });

  it("warns about the budget after a cut call too", async () => {
    provider.mockImplementation(async (_url, init) => open(init)); const notify = vi.fn();
    await start(undefined, { notify }); const { token, access } = await give(); store.setCompanyBudget(companyId, 1.5);
    const res = await post(token, { stream: true }); address!.end("taken-back", access.id); await res.text();
    await soon(() => expect(store.costEvents(companyId)).toHaveLength(1)); expect(store.costEvents(companyId)[0].usd).toBeGreaterThan(1.2);
    await soon(() => expect(store.recentActivity(companyId, 20).map(a => a.verb).join()).toMatch(/budget/));
  });

  it("a failure before the start leaves no place taken", async () => {
    let locked = false; await start(undefined, { link: () => { if (locked) throw new Error("locked"); return null; } });
    const { token } = await give(); locked = true;
    for (let i = 0; i < 9; i++) expect((await post(token)).status).toBe(503);
    locked = false; expect(runs.size).toBe(0); expect((await post(token)).status).toBe(200);
  });

  it("a crash keeps the worst case of what was open", async () => {
    const before = new AccessStore(accessFile(dir));
    const { access } = before.create({ name: "x", companyId, models: [MODEL], limitMicros: 100, expiresAt: "2999-01-01T00:00:00.000Z", account: { apiUrl: "a", owner: "b" } });
    before.book(access.id, "GROQ", NAME, 60); before.close();
    await start(); expect(address!.calls(access.id)).toMatchObject([{ state: "cut", usd: 0.00006 }]);
  });

  it("a refusal of the provider costs nothing and shows no text of it", async () => {
    provider.mockImplementation(async () => new Response(`leak ${secret}`, { status: 401 }));
    await start(); const { token } = await give(); const res = await post(token); const text = await res.text();
    expect(res.status).toBe(502); expect(text).not.toContain("leak"); expect(text).not.toContain(secret);
    expect(address!.list()[0]).toMatchObject({ spentUsd: 0, calls: 0 }); expect(store.costEvents(companyId)).toEqual([]);
  });

  it("holds the company's budget next to the tool's limit", async () => {
    store.setCompanyBudget(companyId, 1); await start(); const { token } = await give();
    expect((await post(token)).status).toBe(429); expect(provider).not.toHaveBeenCalled(); expect(address!.list()[0].spentUsd).toBe(0);
  });

  it("asks the platform for every call without its own switch, and sends nothing when it says no", async () => {
    platform["/spend/session-holds"] = () => ({ status: 200, body: { status: "refused", reason: "budget" } });
    await start(); const { token } = await give(); const res = await post(token);
    expect(res.status).toBe(429); expect((await res.json() as { error: { message: string } }).error.message).toContain("budget on the platform"); expect(provider).not.toHaveBeenCalled();
    platform["/spend/session-holds"] = () => ({ status: 201, body: { status: "reserved" } }); asked = [];
    expect((await post(token)).status).toBe(200); expect(asked).toContain("/spend/session-holds/ID/settle");
  });

  it("a local model costs nothing and is still logged, stopped and limited to its model", async () => {
    await start(); const { token, access } = await give({ models: ["OLLAMA/llama3"], limitUsd: 0.01 });
    expect((await post(token, { model: "OLLAMA/llama3" })).status).toBe(200);
    expect(address!.calls(access.id)).toMatchObject([{ model: "OLLAMA/llama3", usd: 0, state: "done" }]);
    // Its cost row must not take the place of a paid call that ended in the same moment.
    const row = vi.spyOn(store, "recordCost"); await post(token, { model: "OLLAMA/llama3" }); expect(row.mock.calls[0][0]).toMatchObject({ standIn: true });
    // A demanded tool whose arguments were cut is no whole answer, although a free call proves no end.
    const asks = { model: "OLLAMA/llama3", tools: [{ type: "function", function: { name: "look" } }], tool_choice: { type: "function", function: { name: "look" } } };
    const tool = (json: string) => provider.mockImplementation(async () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: json } }] } }] })}\n\n`, { status: 200 }));
    tool('{"a":'); expect((await post(token, asks)).status).toBe(502);
    tool('{"a":1}'); expect((await post(token, asks)).status).toBe(200);
    // Empty arguments are whole for a tool that takes none, and cut for one that does.
    tool(""); expect((await post(token, asks)).status).toBe(200);
    const takes = [{ type: "function", function: { name: "look", parameters: { type: "object", properties: { a: { type: "string" } } } } }];
    expect((await post(token, { ...asks, tools: takes })).status).toBe(502);
    const refers = [{ type: "function", function: { name: "look", parameters: { type: "object", $ref: "#/x" } } }];
    expect((await post(token, { ...asks, tools: refers })).status).toBe(502);
  });

  it("a price the person set for a local model counts before the call, like any other", async () => {
    store.priceOverrides["OLLAMA/llama3"] = { inputPerM: 1000, outputPerM: 1000 };
    await start(); const small = await give({ models: ["OLLAMA/llama3"], limitUsd: 1 });
    expect((await post(small.token, { model: "OLLAMA/llama3" })).status).toBe(429); expect(provider).not.toHaveBeenCalled();
    const { token, access } = await give({ name: "B", models: ["OLLAMA/llama3"], limitUsd: 2 });
    expect((await post(token, { model: "OLLAMA/llama3" })).status).toBe(200);
    const spent = () => address!.list().find(a => a.id === access.id)!.spentUsd; expect(spent()).toBe(0.024);
    provider.mockImplementation(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); });
    expect((await post(token, { model: "OLLAMA/llama3" })).status).toBe(502); expect(spent()).toBe(0.024); // it never left
    provider.mockImplementation(async () => new Response(sse(piece("hello", "stop")), { status: 200 })); // a server that does not count
    expect((await post(token, { model: "OLLAMA/llama3" })).status).toBe(200); expect(spent()).toBeGreaterThan(1);
    expect(store.costEvents(companyId)[0].usd! + store.costEvents(companyId)[1].usd!).toBeCloseTo(spent(), 5);
  });

  it("a stream without an end is not given as a whole answer", async () => {
    provider.mockImplementation(async () => new Response(`data: ${JSON.stringify(piece(`half${LONG}`))}\n\n`, { status: 200 }));
    await start(); const { token } = await give(); expect((await post(token)).status).toBe(502);
    const text = await (await post(token, { stream: true })).text(); expect(text).toContain("half"); expect(text).not.toContain("[DONE]");
    // With a named tool the shared client does not ask for the proof itself.
    const tools = [{ type: "function", function: { name: "look" } }];
    expect((await post(token, { tools, tool_choice: { type: "function", function: { name: "look" } } })).status).toBe(502);
  });
});

it("ends nothing and makes no file when there is none", () => {
  expect(endAllAccess(dir, "signed-out")).toBe(0); expect(existsSync(accessFile(dir))).toBe(false);
});
