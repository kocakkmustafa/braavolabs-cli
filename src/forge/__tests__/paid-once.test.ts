import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ApiError, apiFetch, cascade, mediaGenerate, startCompare } from "../client";
import type { Config } from "../config";
import { setLocale } from "../locale";
import { paidOnceSettings } from "../paid-once";
import { refusalWords } from "../request-words";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const { dir, pauseMs } = paidOnceSettings;
const cfg = (): Config => ({ apiUrl: "https://braavolabs.com/api/v1", token: "t" });
const answer = (status: number, body: unknown, replayed = false) =>
  new Response(JSON.stringify(body), { status, headers: replayed ? { "Idempotency-Replayed": "true" } : {} });
const lost = () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }));
const net = vi.fn();
const once = () => net.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("once"));
const ask = (prompt: string) => cascade(cfg(), { prompt }, { fetchImpl: net });
/** What commands left behind: the id is in the name. */
const waiting = () => readdirSync(dir);
/** The number of a process that has certainly ended. */
const endedPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

beforeEach(() => { net.mockReset(); rmSync(dir, { recursive: true, force: true }); });
afterEach(() => { paidOnceSettings.dir = dir; paidOnceSettings.pauseMs = pauseMs; setLocale("en"); });

describe("one command is paid once", () => {
  it("every request that costs money carries an id, others carry none", async () => {
    net.mockImplementation(async () => answer(200, { id: "s1", status: "PENDING" }));
    await startCompare(cfg(), { companyId: "c", query: "q" }, { fetchImpl: net });
    await startCompare(cfg(), { companyId: "c", query: "q", selections: [] }, { fetchImpl: net });
    await ask("q");
    await mediaGenerate(cfg(), { kind: "image" }, { fetchImpl: net });
    await apiFetch("/pipelines/p/run", { method: "POST", body: { input: {} }, cfg: cfg(), fetchImpl: net, paid: true });
    for (const id of once()) expect(id).toMatch(UUID);
    expect(new Set(once()).size).toBe(5);
    expect(waiting()).toEqual([]);
    net.mockClear();
    await apiFetch("/runs", { cfg: cfg(), fetchImpl: net });
    expect(once()).toEqual([null]);
  });

  it("the answer was lost: the next command with the same content asks for the same work, other content does not", async () => {
    net.mockImplementationOnce(lost).mockImplementation(async () => answer(200, { answer: "42" }));
    await expect(ask("a")).rejects.toThrow("fetch failed");
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]).toMatch(/_0$/);
    expect(statSync(join(dir, waiting()[0]!)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    await ask("b");
    await ask("a");
    expect(waiting()).toEqual([]);
    await ask("a");
    const [first, other, again, next] = once();
    expect(again).toBe(first);
    expect(new Set([first, other, next]).size).toBe(3);
  });

  it("the program was ended in the middle: the next command takes its id; one that still runs keeps its own", async () => {
    let name = "";
    net.mockImplementation(async () => { name ||= waiting()[0]!; return answer(200, {}); });
    await ask("a");
    const [hash, id] = name.split("_");
    writeFileSync(join(dir, `${hash}_${id}_${endedPid()}`), "");
    await ask("a");
    writeFileSync(join(dir, `${hash}_${id}_${process.pid}`), "");
    await ask("a");
    expect(once()[1]).toBe(id);
    expect(once()[2]).not.toBe(id);
  });

  it("two commands at one moment are two", async () => {
    net.mockImplementation(async () => { await new Promise(done => setTimeout(done, 20)); return answer(200, {}); });
    await Promise.all([ask("a"), ask("a")]);
    expect(new Set(once()).size).toBe(2);
  });

  it("after a lost answer a refusal from before the work keeps the id, the first answer gives it up", async () => {
    net.mockImplementationOnce(lost).mockResolvedValueOnce(answer(429, { error: "Too many requests" }))
      .mockResolvedValueOnce(new Response("<html>", { status: 502 })).mockResolvedValueOnce(answer(422, { error: "No" }, true))
      .mockImplementation(async () => answer(200, {}));
    for (let i = 0; i < 4; i++) await expect(ask("a")).rejects.toThrow();
    await ask("a");
    const ids = once();
    expect(new Set(ids.slice(0, 4)).size).toBe(1);
    expect(ids[4]).not.toBe(ids[0]);
  });

  it("a press that never arrived: the refusal the server wrote down for the next one ends the id, so a yes to the cost is a new request", async () => {
    const asked = new Response(JSON.stringify({ error: "Approve the cost", code: "cost-consent-required" }), { status: 409, headers: { "Idempotency-Replayed": "false" } });
    net.mockImplementationOnce(lost).mockResolvedValueOnce(asked).mockImplementation(async () => answer(200, {}));
    await expect(ask("unsent")).rejects.toThrow();
    await expect(ask("unsent")).rejects.toMatchObject({ status: 409 });
    await ask("unsent");
    const [first, again, next] = once();
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it.each([408, 499])("a proxy that gave up waiting (%i) is no answer", async status => {
    net.mockResolvedValueOnce(answer(status, {})).mockImplementation(async () => answer(200, {}));
    await expect(ask("unsent")).rejects.toThrow();
    await ask("unsent");
    expect(new Set(once()).size).toBe(1);
  });

  it("a plain refusal ends the command", async () => {
    net.mockResolvedValueOnce(answer(402, { error: "Refused" })).mockImplementation(async () => answer(200, {}));
    expect((await mediaGenerate(cfg(), { n: 1 }, { fetchImpl: net })).status).toBe(402);
    await mediaGenerate(cfg(), { n: 1 }, { fetchImpl: net });
    expect(new Set(once()).size).toBe(2);
  });

  it("still running: asked again with the same id until the answer is there", async () => {
    paidOnceSettings.pauseMs = 1;
    net.mockResolvedValueOnce(answer(409, { error: "Still running", code: "REQUEST_RUNNING" })).mockResolvedValueOnce(answer(200, { result: 1 }));
    expect(await mediaGenerate(cfg(), { n: 1 }, { fetchImpl: net })).toMatchObject({ status: 200, body: { result: 1 } });
    expect(once()).toHaveLength(2);
    expect(new Set(once()).size).toBe(1);
  });

  it("the yes to a cost limit is not the content: the start repeated without it is the same start", async () => {
    const start = (body: object) => apiFetch("/pipelines/p/run", { method: "POST", body, cfg: cfg(), fetchImpl: net, paid: true });
    net.mockImplementationOnce(lost).mockImplementation(async () => answer(200, { id: "run" }));
    await expect(start({ input: {}, costConsent: { quoteId: "q" } })).rejects.toThrow();
    await start({ input: {} });
    expect(new Set(once()).size).toBe(1);
    expect(JSON.parse(net.mock.calls[0]![1].body)).toHaveProperty("costConsent");
  });

  it("after a quarter of an hour, or without a place to write, the command is a new one", async () => {
    net.mockImplementationOnce(lost).mockImplementation(async () => answer(200, {}));
    await expect(ask("a")).rejects.toThrow();
    const old = Date.now() / 1000 - 16 * 60;
    utimesSync(join(dir, waiting()[0]!), old, old);
    await ask("a");
    expect(once()[1]).not.toBe(once()[0]);
    expect(waiting()).toEqual([]);

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "file"), "");
    paidOnceSettings.dir = join(dir, "file", "below");
    await expect(ask("c")).resolves.toEqual({});
  });

  it("done and no longer held: said in the person's language, and the next command is a new one", async () => {
    net.mockImplementationOnce(lost).mockResolvedValueOnce(answer(409, { error: "x", code: "REQUEST_RESULT_GONE" }));
    await expect(ask("a")).rejects.toThrow();
    const error = await ask("a").catch((e: unknown) => e) as ApiError;
    setLocale("tr");
    expect(refusalWords(error)).toMatch(/^Bu istek daha önce bir kez gönderildi/);
    expect(waiting()).toEqual([]);
  });
});
