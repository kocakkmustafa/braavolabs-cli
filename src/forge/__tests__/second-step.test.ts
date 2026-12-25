import "../../test-support/no-real-keychain";
/** GUV-01 and GUV-02 in the command line: the code at sign-in, and a session the server ended. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { inspect } from "node:util";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, ApiError, login, onSessionEnded, SessionEndedError, type FetchLike } from "../client";
import { captureConfigOwner, commitLoginIfCurrent, DEFAULT_API, loadConfig, saveConfig, saveConfigIfCurrent, type Config } from "../config";
import { catalogue, LOCALES, setLocale } from "../locale";
import { secondStepRows } from "../locale-second-step";
import { SignInStoppedError } from "../second-step";

const handle = randomUUID();
const creds = { email: "a@example.invalid", password: randomUUID() };
const cfg = (): Config => ({ apiUrl: DEFAULT_API });
const answer = (status: number, body: unknown) => ({ status, ok: status < 400, statusText: "", json: async () => body });
const question = answer(403, { error: "Enter the code", code: "SECOND_STEP_REQUIRED", details: { secondStepHandle: handle } });
const session = answer(200, { token: randomUUID(), refreshToken: randomUUID(), user: { email: creds.email }, tenant: { name: "A" } });
const refusal = (status: number, code: string) => answer(status, { error: "no", code });

/** Answers in order; an Error is a request without an answer. */
function server(...answers: Array<ReturnType<typeof answer> | Error>) {
  const calls: Array<{ path: string; body: any }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ path: new URL(url).pathname.replace("/api/v1", ""), body: init?.body ? JSON.parse(init.body) : undefined });
    const next = answers.shift();
    if (!next) throw new Error("one request too many");
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetchImpl };
}
function person(...codes: string[]) {
  const notices: string[] = [];
  return { notices, askCode: async (notice: string) => { notices.push(notice); return codes.shift() ?? ""; } };
}
afterEach(() => { setLocale("en"); onSessionEnded(undefined); });

describe("the code at sign-in", () => {
  it("a server without the second step: one request, nobody is asked", async () => {
    const { calls, fetchImpl } = server(session);
    const { askCode, notices } = person("123456");
    expect(await login(cfg(), creds, { fetchImpl, askCode })).toEqual(await session.json());
    expect(calls).toEqual([{ path: "/auth/login", body: creds }]);
    expect(notices).toEqual([]);
  });

  it("other refusals stay as they were", async () => {
    const { fetchImpl } = server(answer(401, { error: "Invalid credentials" }));
    await expect(login(cfg(), creds, { fetchImpl })).rejects.toMatchObject({ name: "ApiError", status: 401, message: "Invalid credentials" });
    const closed = server(answer(403, { error: "This account is closed", code: "ACCOUNT_CLOSED" }));
    await expect(login(cfg(), creds, { fetchImpl: closed.fetchImpl })).rejects.toMatchObject({ status: 403, message: "This account is closed" });
  });

  it("sends no bearer with the password or the code, also when an old session is still there", async () => {
    const sent: Array<Record<string, string>> = [];
    const answers = [question, session];
    const fetchImpl: FetchLike = async (_url, init) => { sent.push({ ...(init?.headers as Record<string, string>) }); return answers.shift()!; };
    const old = randomUUID();
    await login({ ...cfg(), token: old, refreshToken: randomUUID() }, creds, { fetchImpl, askCode: person("123456").askCode });
    expect(sent).toHaveLength(2);
    for (const headers of sent) {
      expect(Object.keys(headers).map(name => name.toLowerCase())).not.toContain("authorization");
      expect(JSON.stringify(headers)).not.toContain(old);
    }
  });

  it("sends the handle and the code and returns the session", async () => {
    const { calls, fetchImpl } = server(question, session);
    const { askCode, notices } = person(" 123 456 ");
    expect(await login(cfg(), creds, { fetchImpl, askCode })).toEqual(await session.json());
    expect(calls[1]).toEqual({ path: "/auth/second-step", body: { handle, code: "123 456" } });
    expect(notices).toEqual(["Enter the 6-digit code from your authenticator app, or a recovery code."]);
  });

  it("wrong, too many, no connection, server busy: the question stays, with the reason", async () => {
    const { calls, fetchImpl } = server(question, refusal(400, "SECOND_STEP_WRONG"), refusal(429, "SECOND_STEP_TOO_MANY"), refusal(429, "RATE_LIMITED"),
      new TypeError("fetch failed"), refusal(503, ""), session);
    const { askCode, notices } = person("1", "2", "3", "4", "", "5", "aaaa-bbbb");
    await login(cfg(), creds, { fetchImpl, askCode });
    expect(calls.map(call => call.path).filter(path => path === "/auth/login")).toHaveLength(1);
    expect(notices.slice(1)).toEqual([
      "This code is not right or was already used. Enter a new one.",
      "Too many tries. Wait a while, or enter a recovery code now.",
      "Too many tries. Wait a while, then enter the code again.",
      "No connection to the server. Enter the code again.",
      "No connection to the server. Enter the code again.", // asked once more after an empty line
      "The server cannot check the code right now. Enter it again in a moment.",
    ]);
  });

  it("an expired sign-in goes back to the start", async () => {
    const { fetchImpl, calls } = server(question, refusal(400, "SECOND_STEP_EXPIRED"));
    await expect(login(cfg(), creds, { fetchImpl, askCode: person("123456", "123456").askCode })).rejects.toThrow("This sign-in has run out. Start again: braavo login");
    expect(calls).toHaveLength(2);
  });

  it("nothing typed ends the sign-in, and without a terminal it ends at once", async () => {
    const empty = server(question);
    await expect(login(cfg(), creds, { fetchImpl: empty.fetchImpl, askCode: person("", "").askCode })).rejects.toBeInstanceOf(SignInStoppedError);
    const asked = vi.fn(async () => undefined);
    await expect(login(cfg(), creds, { fetchImpl: server(question).fetchImpl, askCode: asked })).rejects.toBeInstanceOf(SignInStoppedError);
    expect(asked).toHaveBeenCalledOnce();
    const script = server(question);
    await expect(login(cfg(), creds, { fetchImpl: script.fetchImpl })).rejects.toThrow("Run braavo login in a terminal");
    expect([...empty.calls, ...script.calls].map(call => call.path)).toEqual(["/auth/login", "/auth/login"]);
  });

  it("a closed account after the right code is told so", async () => {
    const { fetchImpl } = server(question, answer(403, { error: "This account is closed", code: "ACCOUNT_CLOSED" }));
    await expect(login(cfg(), creds, { fetchImpl, askCode: person("123456").askCode })).rejects.toMatchObject({ status: 403, message: "This account is closed" });
  });

  it("neither the handle nor the code is in an error or in the config", async () => {
    const code = randomUUID();
    const owner = cfg();
    for (const last of [refusal(400, "SECOND_STEP_EXPIRED"), answer(403, { error: "closed", code: "ACCOUNT_CLOSED" })]) {
      const error = await login(owner, creds, { fetchImpl: server(question, last).fetchImpl, askCode: person(code).askCode }).catch(e => e);
      const seen = inspect(error, { depth: 9, showHidden: true });
      expect(seen).not.toContain(handle);
      expect(seen).not.toContain(code);
    }
    expect(owner).toEqual(cfg());
  });

  it("every text is there in every language", () => {
    for (const row of secondStepRows) {
      expect(row).toHaveLength(LOCALES.length);
      for (const locale of LOCALES) expect(catalogue[locale][row[0]], `${locale}: ${row[0]}`).toBeTruthy();
    }
    expect(catalogue.ko["Code: "]).toBe("코드: ");
    expect(catalogue.id["Code: "]).toBe("Kode: ");
  });
});

describe("a session the server ended", () => {
  const signedIn = (): Config => ({ ...cfg(), token: randomUUID(), refreshToken: randomUUID() });
  const over = answer(401, { error: "Invalid or expired token" });

  it("one plain sentence, one try to renew, the listener once", async () => {
    const owner = signedIn();
    const told = vi.fn(); onSessionEnded(told);
    const { calls, fetchImpl } = server(over, over, over, over);
    const run = () => apiFetch("/runs", { cfg: owner, fetchImpl, save: () => {} });
    await expect(run()).rejects.toBeInstanceOf(SessionEndedError);
    await expect(run()).rejects.toThrow("You are signed out");
    expect(calls.map(call => call.path)).toEqual(["/runs", "/auth/refresh", "/runs"]);
    expect(told).toHaveBeenCalledExactlyOnceWith(owner);
  });

  it("a caller that reads the answer itself gets the same sentence", async () => {
    const { fetchImpl } = server(over, over);
    expect(await apiFetch("/runs", { cfg: signedIn(), fetchImpl, save: () => {}, raw: true }))
      .toMatchObject({ status: 401, body: { error: expect.stringContaining("You are signed out") } });
  });

  it("a server that is only busy ends nothing: the next call renews", async () => {
    const owner = signedIn();
    const { calls, fetchImpl } = server(over, answer(503, {}), over, answer(200, { token: randomUUID(), refreshToken: randomUUID() }), answer(200, { fine: true }));
    const run = () => apiFetch("/runs", { cfg: owner, fetchImpl, save: () => {} });
    await expect(run()).rejects.not.toBeInstanceOf(SessionEndedError);
    expect(await run()).toEqual({ fine: true });
    expect(calls).toHaveLength(5);
  });

  it("a refusal after a good renewal keeps the server's own words", async () => {
    const { fetchImpl } = server(over, answer(200, { token: randomUUID(), refreshToken: randomUUID() }), answer(401, { error: "Provider refused the key" }));
    const error = await apiFetch("/runs", { cfg: signedIn(), fetchImpl, save: () => {} }).catch(e => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(SessionEndedError);
    expect(error.message).toBe("Provider refused the key");
  });
});

describe("two programs on one computer", () => {
  let directory = "";
  afterEach(() => { vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });
  const over = answer(401, { error: "Invalid or expired token" });
  function daemon() {
    directory = mkdtempSync(join(tmpdir(), "braavo-second-step-"));
    const path = join(directory, "config.json");
    saveConfig({ ...cfg(), token: randomUUID(), refreshToken: randomUUID() }, path);
    return { path, running: loadConfig(path) };
  }

  it("the other one renewed at the same moment: its pair is taken, nobody is told anything", async () => {
    const { path, running } = daemon();
    const other = loadConfig(path);
    const told = vi.fn(); onSessionEnded(told);
    const { calls, fetchImpl } = server(over, over, answer(200, { fine: true }));
    const renewed = { ...other, token: randomUUID(), refreshToken: randomUUID() };
    setTimeout(() => { const before = { ...other }; Object.assign(other, renewed); saveConfigIfCurrent(other, before, path); }, 400);
    expect(await apiFetch("/runs", { cfg: running, fetchImpl, save: () => {} })).toEqual({ fine: true });
    expect(calls).toHaveLength(3);
    expect(running).toMatchObject({ token: renewed.token, refreshToken: renewed.refreshToken });
    expect(told).not.toHaveBeenCalled();
  });

  it("the other one was slower than the wait: its pair is taken at the next request", async () => {
    const { path, running } = daemon();
    const other = loadConfig(path);
    const { calls, fetchImpl } = server(over, over, over, answer(200, { fine: true }));
    const run = () => apiFetch("/runs", { cfg: running, fetchImpl, save: () => {} });
    await expect(run()).rejects.toBeInstanceOf(SessionEndedError);
    const before = { ...other };
    Object.assign(other, { token: randomUUID(), refreshToken: randomUUID() });
    saveConfigIfCurrent(other, before, path);
    expect(await run()).toEqual({ fine: true });
    expect(calls.map(call => call.path)).toEqual(["/runs", "/auth/refresh", "/runs", "/runs"]);
    expect(running.token).toBe(other.token);
  });

  it("another sign-in is never taken over", async () => {
    const { path, running } = daemon();
    const before = { ...running };
    setTimeout(() => saveConfig({ ...cfg(), token: randomUUID(), refreshToken: randomUUID() }, path), 100);
    const { fetchImpl } = server(over, over);
    await expect(apiFetch("/runs", { cfg: running, fetchImpl, save: () => {} })).rejects.not.toBeInstanceOf(SessionEndedError);
    expect(running).toEqual(before);
  });

  it("a refusal from something in between ends nothing, a closed account says so", async () => {
    const { running } = daemon();
    const { calls, fetchImpl } = server(over, answer(404, {}), over, answer(403, { error: "This account is closed", code: "ACCOUNT_CLOSED" }));
    const run = () => apiFetch("/runs", { cfg: running, fetchImpl, save: () => {} });
    await expect(run()).rejects.toMatchObject({ status: 401, message: "Invalid or expired token" });
    await expect(run()).rejects.toMatchObject({ status: 403, message: "This account is closed" });
    expect(calls).toHaveLength(4);
  });

  it("a closed account is not asked again at every request", async () => {
    const { running } = daemon();
    const { calls, fetchImpl } = server(over, answer(403, { error: "This account is closed", code: "ACCOUNT_CLOSED" }), over, over);
    const run = () => apiFetch("/runs", { cfg: running, fetchImpl, save: () => {} });
    for (let i = 0; i < 3; i++) await expect(run()).rejects.toMatchObject({ status: 403, message: "This account is closed" });
    expect(calls.map(call => call.path)).toEqual(["/runs", "/auth/refresh", "/runs", "/runs"]);
  });
});

describe("another account after a new sign-in", () => {
  let directory = "";
  afterEach(() => rmSync(directory, { recursive: true, force: true }));
  const token = (tenantId: string) => `x.${Buffer.from(JSON.stringify({ tenantId, userId: "u" })).toString("base64url")}.${randomUUID()}`;

  it.each([["the same", "A", "company-A"], ["another", "B", undefined]])("%s workspace", (_name, tenant, company) => {
    directory = mkdtempSync(join(tmpdir(), "braavo-second-step-"));
    const path = join(directory, "config.json");
    saveConfig({ ...cfg(), token: token("A"), refreshToken: randomUUID(), defaultCompany: "company-A" }, path);
    const owner = loadConfig(path);
    expect(commitLoginIfCurrent(owner, { token: token(tenant), refreshToken: randomUUID() }, captureConfigOwner(owner, path), path)).toBe(true);
    expect(owner.defaultCompany).toBe(company);
    expect(JSON.parse(readFileSync(path, "utf8")).defaultCompany).toBe(company);
  });
});
