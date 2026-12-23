import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executorKeyStore } from "../../daemon/executor-key-store";
import { memorySecrets } from "../../test-support/memory-secrets";
import { callerIdentityEnabled } from "../caller-proof";
import { apiFetch, mediaGenerate, type RequestOpts } from "../client";
import { UntrustedHostError, type Config } from "../config";
import { setSecretBackend } from "../secret-store";

const apiUrl = "https://braavolabs.com/api/v1";
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Sent = { method: string; path: string; headers: Record<string, string>; body?: string; init: any };
type Account = { tenantId: string; userId: string };

let secrets: ReturnType<typeof memorySecrets>;
let sent: Sent[];
let sessions: Map<string, Account>;
let answer: (r: Sent) => Response | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  secrets = memorySecrets();
  setSecretBackend(secrets.backend);
  sent = [];
  sessions = new Map();
  answer = () => undefined;
  vi.stubEnv("BRAAVO_CALLER_IDENTITY", "1");
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const r: Sent = { method: init.method, path: url.slice(apiUrl.length), headers: init.headers, body: init.body, init };
    sent.push(r);
    const own = answer(r);
    if (own) return own;
    if (r.path === "/users/me") {
      const who = sessions.get(r.headers.Authorization.slice("Bearer ".length));
      return who ? json(200, { id: who.userId, tenant: { id: who.tenantId } }) : json(401, {});
    }
    return json(200, { ok: true });
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const newAccount = (): Account => ({ tenantId: randomUUID(), userId: randomUUID() });
function signIn(who: Account): Config {
  const token = randomUUID();
  sessions.set(token, who);
  return { apiUrl, token, refreshToken: randomUUID() };
}
async function enrolled(who: Account) {
  let publicKey = "";
  const store = executorKeyStore({ apiUrl, actor: who, request: async (method, _path, body: any) => {
    if (method === "DELETE") return { status: 200, body: {} };
    publicKey = body.publicKey;
    return { status: 201, body: { computerId: body.computerId, keyId: body.keyId } };
  } });
  const { computerId, keyId } = await store.enroll();
  secrets.log.length = 0;
  return { store, computerId, keyId, publicKey };
}
const send = (cfg: Config, path: string, o: Partial<RequestOpts> = {}) => apiFetch(path, { cfg, save: () => undefined, ...o });
const proofOf = (r: Sent) => r.headers["x-braavo-caller"];
const paths = () => sent.map(r => `${r.method} ${r.path}`);
const reads = () => secrets.log.filter(e => e.op === "get").length;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Checks a header against the text of the contract, written out here by hand. */
function check(header: string, who: Account, key: { computerId: string; keyId: string; publicKey: string }, operation: string, canonicalBody: string) {
  const [version, kind, computerId, keyId, requestId, issuedAt, signature, ...more] = header.split(".");
  expect([version, kind, computerId, keyId, more]).toEqual(["1", "executor", key.computerId, key.keyId, []]);
  expect(requestId).toMatch(UUID4);
  expect(Math.abs(Date.now() - Number(issuedAt))).toBeLessThan(5_000);
  expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
  const text = `["braavo.caller",1,"ES256","${operation}","${who.tenantId}","${who.userId}","executor","${computerId}","${keyId}","${requestId}",${issuedAt},"${sha(canonicalBody)}"]`;
  const point = Buffer.from(key.publicKey, "hex");
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
  expect(verify("sha256", Buffer.from(text), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
  return requestId;
}

describe("caller proof", () => {
  it("is on only for the literal 1", () => {
    expect([undefined, "", "true", "0", "1 "].map(v => callerIdentityEnabled({ BRAAVO_CALLER_IDENTITY: v }))).toEqual([false, false, false, false, false]);
    expect(callerIdentityEnabled({ BRAAVO_CALLER_IDENTITY: "1" })).toBe(true);
  });

  it("changes nothing while it is off and reads no credential store", async () => {
    vi.stubEnv("BRAAVO_CALLER_IDENTITY", "true");
    const who = newAccount();
    await enrolled(who);
    const cfg = signIn(who);
    await send(cfg, "/pipelines/p/run", { method: "POST", body: { input: 1 } });
    const { signal, ...init } = sent[0].init;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(JSON.stringify(init)).toBe(JSON.stringify({ method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` }, body: '{"input":1}', redirect: "manual" }));
    expect(paths()).toEqual(["POST /pipelines/p/run"]);
    expect(secrets.log).toEqual([]);

    answer = () => json(403, { error: "Caller identity required", code: "CALLER_IDENTITY_REQUIRED" });
    await expect(send(cfg, "/x", { method: "POST" })).rejects.toThrow(/^Caller identity required$/);
    expect((await send(cfg, "/x", { method: "POST", raw: true })).body).toEqual({ error: "Caller identity required", code: "CALLER_IDENTITY_REQUIRED" });
  });

  it("signs the exact text of the contract over the body that is sent", async () => {
    const who = newAccount(), key = await enrolled(who), cfg = signIn(who);
    await mediaGenerate(cfg, { prompt: "é  \n", n: 1.0, b: [{ z: 1e-7, a: 1e21 }], skip: undefined, B: null, at: new Date(0) }, { save: () => undefined });
    await send(cfg, "/pipelines/abc/run?x=1&y=%20", { method: "POST", body: {} });
    await send(cfg, "/things/1", { method: "DELETE" });
    await send(cfg, "/things/1", { method: "PUT", body: { b: 1, a: 2 } });
    await send(cfg, "/things/1", { method: "PATCH", body: null });
    const calls = sent.filter(r => r.path !== "/users/me");
    const ids = [
      check(proofOf(calls[0]), who, key, "media.generate", '{"B":null,"at":"1970-01-01T00:00:00.000Z","b":[{"a":1e+21,"z":1e-7}],"n":1,"prompt":"é  \\n"}'),
      check(proofOf(calls[1]), who, key, "POST /pipelines/abc/run?x=1&y=%20", "{}"),
      check(proofOf(calls[2]), who, key, "DELETE /things/1", "null"),
      check(proofOf(calls[3]), who, key, "PUT /things/1", '{"a":2,"b":1}'),
      check(proofOf(calls[4]), who, key, "PATCH /things/1", "null"),
    ];
    expect(new Set(ids).size).toBe(5);
    expect(paths().filter(p => p === "GET /users/me")).toHaveLength(1);
    expect(reads()).toBe(1);
  });

  it("asks for the account once for requests at the same time", async () => {
    const who = newAccount(), key = await enrolled(who), cfg = signIn(who);
    await Promise.all([1, 2, 3].map(n => send(cfg, "/n", { method: "POST", body: n })));
    const calls = sent.filter(r => r.path === "/n");
    expect(new Set(calls.map(r => check(proofOf(r), who, key, "POST /n", r.body!))).size).toBe(3);
    expect(paths().filter(p => p === "GET /users/me")).toHaveLength(1);
    expect(reads()).toBe(1);
  });

  it("signs the retry after a renewed login again, with a new request id", async () => {
    const who = newAccount(), key = await enrolled(who), cfg = signIn(who);
    await send(cfg, "/first", { method: "POST" });
    const old = cfg.token!, renewed = randomUUID();
    answer = r => {
      if (r.path === "/auth/refresh") { sessions.set(renewed, who); sessions.delete(old); return json(200, { token: renewed }); }
      return r.headers.Authorization === `Bearer ${old}` ? json(401, {}) : undefined;
    };
    await send(cfg, "/second", { method: "POST", body: { a: 1 } });
    await send(cfg, "/third", { method: "POST" });
    const [a, b] = sent.filter(r => r.path === "/second");
    expect(b.headers.Authorization).toBe(`Bearer ${renewed}`);
    expect(check(proofOf(a), who, key, "POST /second", '{"a":1}')).not.toBe(check(proofOf(b), who, key, "POST /second", '{"a":1}'));
    expect(proofOf(sent.find(r => r.path === "/auth/refresh")!)).toBeUndefined();
    // the renewed login is the same session: nothing is asked or read again
    expect(paths().filter(p => p === "GET /users/me")).toHaveLength(1);
    expect(reads()).toBe(1);
  });

  it("never signs with another account's key after a switch", async () => {
    const one = newAccount(), two = newAccount(), three = newAccount();
    const key1 = await enrolled(one), key2 = await enrolled(two);
    const cfg = signIn(one);
    await send(cfg, "/a", { method: "POST" });
    cfg.token = signIn(two).token;
    await send(cfg, "/b", { method: "POST" });
    cfg.token = signIn(three).token; // not enrolled
    await send(cfg, "/c", { method: "POST" });
    const by = (path: string) => proofOf(sent.find(r => r.path === path)!);
    check(by("/a"), one, key1, "POST /a", "null");
    check(by("/b"), two, key2, "POST /b", "null");
    expect(by("/c")).toBeUndefined();
  });

  it("does not sign reads, sign-in, pairing, executor or anonymous requests", async () => {
    const who = newAccount();
    await enrolled(who);
    const cfg = signIn(who);
    await send(cfg, "/runs");
    for (const path of ["/auth/logout", "/device-pairing/start", "/executor/v1/enroll"]) await send(cfg, path, { method: "POST", body: {} });
    await send(cfg, "/anonymous", { method: "POST", auth: false });
    expect(sent.map(proofOf)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(paths()).not.toContain("GET /users/me");
    expect(secrets.log).toEqual([]);
  });

  it("signs and sends nothing before the host gate", async () => {
    const who = newAccount();
    await enrolled(who);
    const cfg = { ...signIn(who), apiUrl: "https://other.example/api/v1" };
    await expect(send(cfg, "/x", { method: "POST" })).rejects.toBeInstanceOf(UntrustedHostError);
    expect(sent).toEqual([]);
    expect(secrets.log).toEqual([]);
  });

  it("sends without the header when there is no usable key, and looks again only after a minute", async () => {
    const who = newAccount(), cfg = signIn(who);
    await send(cfg, "/a", { method: "POST" });
    await send(cfg, "/b", { method: "POST" });
    expect(reads()).toBe(1);

    const broken = memorySecrets({ broken: true });
    setSecretBackend(broken.backend);
    const cfg2 = signIn(newAccount());
    await expect(send(cfg2, "/c", { method: "POST" })).resolves.toEqual({ ok: true });
    await send(cfg2, "/d", { method: "POST" });
    expect(broken.log).toHaveLength(1);

    answer = r => r.path === "/users/me" ? json(500, {}) : undefined;
    const cfg3 = signIn(newAccount());
    await expect(send(cfg3, "/e", { method: "POST" })).resolves.toEqual({ ok: true });
    await send(cfg3, "/f", { method: "POST" });
    expect(sent.filter(r => proofOf(r))).toEqual([]);
    expect(paths().filter(p => p === "GET /users/me")).toHaveLength(3);

    answer = () => undefined;
    const reads2 = broken.log.length;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await send(cfg3, "/g", { method: "POST" });
      expect(paths().filter(p => p === "GET /users/me")).toHaveLength(4);
      await send(cfg2, "/h", { method: "POST" });
      expect(broken.log.length).toBeGreaterThan(reads2);
    } finally { clock.mockRestore(); }
  });

  it("signs the right path when the API address ends in a slash", async () => {
    const who = newAccount();
    await enrolled(who);
    await send({ ...signIn(who), apiUrl: `${apiUrl}/` }, "/slash", { method: "POST" });
    expect(paths()).toContain("POST /slash");
    expect(paths().some(p => p.includes("//"))).toBe(false);
    // Renewing the login too, or the session would end with its first token.
    const cfg = { ...signIn(who), apiUrl: `${apiUrl}/` }, renewed = randomUUID();
    answer = r => {
      if (r.path === "/auth/refresh") { sessions.set(renewed, who); return json(200, { token: renewed }); }
      return r.headers.Authorization === `Bearer ${cfg.token}` && cfg.token !== renewed ? json(401, {}) : undefined;
    };
    await expect(send(cfg, "/again", { method: "POST" })).resolves.toEqual({ ok: true });
    expect(cfg.token).toBe(renewed);
  });

  it("stops signing after a local revoke and starts after a local enroll", async () => {
    const who = newAccount(), cfg = signIn(who);
    await send(cfg, "/before", { method: "POST" });
    const { store } = await enrolled(who);
    await send(cfg, "/enrolled", { method: "POST" });
    await store.revoke();
    await send(cfg, "/revoked", { method: "POST" });
    expect(sent.filter(r => r.path !== "/users/me").map(r => !!proofOf(r))).toEqual([false, true, false]);
    expect(paths().filter(p => p === "GET /users/me")).toHaveLength(1);
  });

  it("looks again right after a refusal, for a computer that was connected in another window", async () => {
    const who = newAccount(), cfg = signIn(who);
    await enrolled(who);
    const there = secrets.backend;
    setSecretBackend(memorySecrets().backend); // not there yet
    answer = r => r.path === "/x" && !proofOf(r) ? json(403, { error: "no", code: "CALLER_IDENTITY_REQUIRED" }) : undefined;
    await expect(send(cfg, "/x", { method: "POST" })).rejects.toMatchObject({ status: 403 });
    setSecretBackend(there); // this process hears nothing of the other window
    await expect(send(cfg, "/x", { method: "POST" })).resolves.toEqual({ ok: true });
  });

  it("explains a refusal of this computer and does not repeat the request", async () => {
    const cfg = signIn(newAccount());
    for (const [code, command] of [["CALLER_IDENTITY_REQUIRED", /braavo executor enroll --yes/], ["MEDIA_ACCESS_DENIED", /braavo media-key grants/]] as const) {
      answer = r => r.path === "/x" ? json(403, { error: "no", code }) : undefined;
      sent.length = 0;
      await expect(send(cfg, "/x", { method: "POST" })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(command) });
      expect(paths().filter(p => p === "POST /x")).toHaveLength(1);
      const raw = await send(cfg, "/x", { method: "POST", raw: true });
      expect(raw.body).toEqual({ code, error: expect.stringMatching(command), message: expect.stringMatching(command) });
    }
    answer = r => r.path === "/x" ? json(403, { error: "no" }) : undefined;
    await expect(send(cfg, "/x", { method: "POST" })).rejects.toThrow(/^no$/);
  });
});
