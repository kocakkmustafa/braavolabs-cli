import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../../forge/config";
import { installAuthority, type InstallTarget } from "../skill-authority";

const target: InstallTarget = {
  operation: "install", target: "weekly-report", version: "1.0.0",
  sha256: "a".repeat(64), manifestHash: "b".repeat(64), permissions: ["files.read"],
};
const API = "https://braavolabs.com/api/v1";
const current = { contract: "g28.v1", principal: "tenant/user" };
const issued = {
  current, approval: { id: "one", approved: true, expiresAt: 1, decision: current },
  revocations: { issuedAt: "2026-12-22T00:00:00.000Z", entries: [], signedList: "signed", signature: "sig" },
};

/** Answers in order; an Error is thrown as a network failure. */
function session(replies: Array<[number, unknown] | Error>, cfg: Partial<Config> = {}) {
  const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => {
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    if (reply instanceof Error) throw reply;
    return Response.json(reply[1], { status: reply[0] });
  });
  return { cfg: { apiUrl: API, token: "access", ...cfg } as Config, fetchImpl, save: vi.fn() };
}
const sent = (s: ReturnType<typeof session>, i: number) => JSON.parse(String(s.fetchImpl.mock.calls[i][1]?.body));

describe("platform install issuer", () => {
  it("asks for the exact target, then spends the issued id with the same decision and list", async () => {
    const s = session([[201, issued], [200, { consumed: true }]]);
    const issuer = await installAuthority(target, s);
    expect(issuer).toMatchObject(issued);
    expect(await issuer!.consume("one")).toBe(true);
    expect(s.fetchImpl.mock.calls.map(c => c[0])).toEqual([`${API}/skill-install/v1/decisions`, `${API}/skill-install/v1/consume`]);
    for (const [, init] of s.fetchImpl.mock.calls) {
      expect(init).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: "Bearer access" } });
    }
    expect(sent(s, 0)).toEqual(target);
    expect(sent(s, 1)).toEqual({ id: "one", decision: current, signedList: "signed" });
  });

  it.each([
    ["no store or flag off", 404, { error: "Not Found" }], ["refused", 409, { error: "refused" }], ["signed out", 401, {}],
    ["rate limited", 429, {}], ["server error", 500, {}], ["wrong success status", 200, issued],
    ["no body", 201, null], ["missing approval", 201, { current, revocations: issued.revocations }],
    ["missing list", 201, { ...issued, revocations: { issuedAt: "x", entries: [] } }],
  ])("grants nothing on %s", async (_name, status, body) => {
    const s = session([[status, body]]);
    expect(await installAuthority(target, s)).toBeUndefined();
    expect(s.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["replay", 409, { error: "refused" }], ["not found", 404, {}], ["false", 200, { consumed: false }], ["string", 200, { consumed: "true" }],
    ["extra field", 200, { consumed: true, note: "x" }], ["other success", 201, { consumed: true }], ["empty", 200, null],
  ])("does not count a consume answer of %s", async (_name, status, body) => {
    const issuer = await installAuthority(target, session([[201, issued], [status, body]]));
    expect(await issuer!.consume("one")).toBe(false);
  });

  it("propagates network failures without retrying", async () => {
    const down = session([new TypeError("fetch failed")]);
    await expect(installAuthority(target, down)).rejects.toThrow("fetch failed");
    expect(down.fetchImpl).toHaveBeenCalledTimes(1);
    const lost = session([[201, issued], new TypeError("socket closed")]);
    const issuer = await installAuthority(target, lost);
    await expect(issuer!.consume("one")).rejects.toThrow("socket closed");
    expect(lost.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    "http://braavolabs.com/api/v1", "http://localhost:4000/api/v1", "https://braavolabs.com.evil.test/api/v1",
    "https://self-hosted.test/api/v1", "https://braavolabs.com:8443/api/v1", "https://user@braavolabs.com/api/v1", "nonsense",
  ])("sends nothing to %s, even with a custom host opted in", async apiUrl => {
    const s = session([], { apiUrl, allowCustomHost: true });
    expect(await installAuthority(target, s)).toBeUndefined();
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it("does not spend the approval after another process changed the stored session", async () => {
    vi.stubEnv("BRAAVO_NO_KEYCHAIN", "1");
    const dir = mkdtempSync(join(tmpdir(), "braavo-owner-"));
    try {
      const file = join(dir, "config.json");
      writeFileSync(file, JSON.stringify({ apiUrl: API, token: "access" }), { mode: 0o600 });
      const s = { ...session([[201, issued]]), cfg: loadConfig(file) };
      const issuer = await installAuthority(target, s);
      writeFileSync(file, JSON.stringify({ apiUrl: API, token: "other" }), { mode: 0o600 });
      await expect(issuer!.consume("one")).rejects.toThrow(/Session changed/);
      await expect(installAuthority(target, s)).rejects.toThrow(/Session changed/);
      expect(s.fetchImpl).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("sends nothing without a session or a token", async () => {
    expect(await installAuthority(target)).toBeUndefined();
    const s = session([], { token: undefined });
    expect(await installAuthority(target, s)).toBeUndefined();
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });
});
