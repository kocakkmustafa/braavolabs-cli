// KOD-10: the sign-in behind the reservations. The config lives in a temporary folder, the keychain in memory.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../../forge/config";

const fixture = vi.hoisted(() => ({ path: "" }));
vi.mock("../../forge/config", async importOriginal => {
  const actual = await importOriginal<typeof import("../../forge/config")>();
  return { ...actual, saveConfigIfCurrent: (next: Config, owner: Config) => actual.saveConfigIfCurrent(next, owner, fixture.path) };
});
import { loadConfig, saveConfig } from "../../forge/config";
import { codeHolds, holdRequest } from "../spend-holds";

let directory = "";
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "spend-holds-")); fixture.path = join(directory, "config.json"); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const load = () => loadConfig(fixture.path);
/** An unsigned pass for one account; `n` tells renewals apart. */
const pass = (tenantId: string, n: number) => `x.${Buffer.from(JSON.stringify({ tenantId, userId: "u", n })).toString("base64url")}.y`;
const save = (tenantId: string, n: number, more: Partial<Config> = {}) =>
  saveConfig({ ...load(), apiUrl: "https://braavolabs.com/api/v1", token: pass(tenantId, n), refreshToken: `r${n}`, ...more } as Config, fixture.path);
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const size = { provider: "GROQ", model: "m", inputBytes: 10, messageCount: 1, maxOutputTokens: 10 };
const signal = () => new AbortController().signal;

it("calls side by side renew an expired sign-in once, and all of them go on", async () => {
  save("t1", 1);
  let renewed = 0;
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    if (url.endsWith("/auth/refresh")) {
      // A renewal works once per pair, as on the platform.
      if (JSON.parse(init!.body!).refreshToken !== "r1" || renewed++) return answer(401, {});
      return answer(200, { token: pass("t1", 2), refreshToken: "r2" });
    }
    return init!.headers!.Authorization === `Bearer ${pass("t1", 2)}` ? answer(201, { status: "reserved" }) : answer(401, {});
  };
  const results = await Promise.all([1, 2, 3].map(() => holdRequest(load, fetchImpl as never)!("/spend/session-holds", {}, signal())));
  expect(results.map(r => r.status)).toEqual([201, 201, 201]);
  expect([renewed, load().refreshToken]).toEqual([1, "r2"]);
});

it("uses the sign-in another process has just renewed", async () => {
  save("t1", 1);
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
    if (url.endsWith("/auth/refresh")) { save("t1", 2); return answer(401, {}); }
    return init!.headers!.Authorization === `Bearer ${pass("t1", 2)}` ? answer(200, { status: "settled" }) : answer(401, {});
  };
  const request = holdRequest(load, fetchImpl as never)!;
  const status = () => request("/x", {}, signal()).then(r => r.status, () => 0);
  // The close is tried twice; the second try at the latest goes out with the new pass.
  expect([await status(), await status()]).toContain(200);
});

it("keeps the company of the start for the whole run, and sends nothing of a call to another account", async () => {
  save("t1", 1, { defaultCompany: "cmp_a" });
  const sent: Array<{ path: string; companyId?: string }> = [];
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    const body = JSON.parse(init!.body!);
    sent.push({ path: url.split("/session-holds")[1] ? "close" : "reserve", companyId: (body.hold ?? body).companyId });
    return answer(url.endsWith("/settle") ? 200 : 201, { status: url.endsWith("/settle") ? "settled" : "reserved" });
  };
  const gate = codeHolds("s", load, { env: { BRAAVO_SPEND_HOLDS: "1" }, fetchImpl: fetchImpl as never })!;
  save("t1", 1, { defaultCompany: "cmp_b" });
  const end = (await gate.reserve(size, undefined, signal()))!;
  await end({ kind: "usage", inputTokens: 1, outputTokens: 1 });
  expect(sent).toEqual([{ path: "reserve", companyId: "cmp_a" }, { path: "close", companyId: "cmp_a" }]);
  const late = (await gate.reserve(size, undefined, signal()))!;
  save("t2", 1);
  await late({ kind: "usage", inputTokens: 1, outputTokens: 1 });
  expect(sent).toHaveLength(3);
  // The company was chosen under the first account; the second one is not asked with it.
  await gate.reserve(size, undefined, signal());
  expect(sent[3]).toEqual({ path: "reserve", companyId: undefined });
});
