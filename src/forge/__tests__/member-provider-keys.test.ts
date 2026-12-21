import { afterEach, expect, it, vi } from "vitest";
import { MEMBER_PROVIDER_KEYS_ENABLED, MemberKeyCliError, memberProviderKeysEnabled, runMemberKey } from "../member-provider-keys";
import { ConfirmationRequiredError } from "../output";

const SECRET = "synthetic-member-value-0123456789";
const cfg = () => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok" }) as never;
const reply = (status: number, json?: unknown) => new Response(status === 204 ? null : JSON.stringify(json ?? {}), { status });

function server(mode: "ok" | "nonmember" | "off" | number = "ok") {
  const log: { method: string; path: string; body: any }[] = [];
  const have = new Set<string>();
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const path = new URL(url).pathname.replace("/api/v1", "");
    log.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined });
    if (typeof mode === "number") return reply(mode, { error: "server says " + SECRET });
    if (mode === "off") return reply(404, { error: "Not found" });
    if (mode === "nonmember") return reply(404, { error: "Member credential unavailable" });
    const m = path.match(/^\/member-provider-keys\/([^/]+)(?:\/([A-Z]+))?$/)!;
    if (init.method === "GET") return reply(200, { providers: [...have] });
    if (init.method === "PUT") have.add(m[2]); else have.delete(m[2]);
    return reply(204);
  });
  return { fetchImpl: fetchImpl as never, log, spy: fetchImpl };
}
const run = (args: string[], flags: Record<string, string | boolean>, s: ReturnType<typeof server>, key = SECRET, enabled = true) =>
  runMemberKey(cfg(), args, flags, { readKey: async () => key, fetchImpl: s.fetchImpl, enabled: () => enabled });

let out: string[] = [];
const spies = () => (["log", "info", "warn", "error", "debug"] as const).map(k => vi.spyOn(console, k).mockImplementation((...a) => { out.push(a.join(" ")); }));
afterEach(() => { vi.restoreAllMocks(); out = []; });

it("ships OFF: command refuses and sends nothing", async () => {
  expect(MEMBER_PROVIDER_KEYS_ENABLED).toBe(false);
  expect(memberProviderKeysEnabled({})).toBe(false);
  expect(memberProviderKeysEnabled({ BRAAVO_MEMBER_PROVIDER_KEYS: "1" })).toBe(true);
  const s = server();
  await expect(run(["list"], { team: "t1" }, s, SECRET, false)).rejects.toBeInstanceOf(MemberKeyCliError);
  expect(s.spy).not.toHaveBeenCalled();
});

it("registers, replaces, lists and deletes the caller's own key; the key goes only in the PUT body and is never printed", async () => {
  spies();
  const s = server();
  await run(["set"], { team: "t1", provider: "openai", yes: true }, s);
  await run(["set"], { team: "t1", provider: "OPENAI", yes: true }, s);
  await run(["list"], { team: "t1", json: true }, s);
  await run(["delete"], { team: "t1", provider: "OPENAI", yes: true }, s);
  await run(["list"], { team: "t1" }, s);
  const puts = s.log.filter(l => l.method === "PUT");
  expect(puts).toHaveLength(2);
  expect(puts.every(p => p.path === "/member-provider-keys/t1/OPENAI" && Object.keys(p.body).join() === "apiKey")).toBe(true);
  expect(s.log.filter(l => l.method !== "PUT").every(l => l.body === undefined)).toBe(true);
  expect(out.join("\n")).not.toContain(SECRET);
  expect(out.join("\n")).toContain('"providers": [\n    "OPENAI"');
});

it("refuses without --yes (and never reads or sends the key), and refuses a key given as a flag", async () => {
  const s = server();
  const read = vi.fn(async () => SECRET);
  await expect(runMemberKey(cfg(), ["set"], { team: "t1", provider: "GROQ" }, { readKey: read, fetchImpl: s.fetchImpl, enabled: () => true })).rejects.toBeInstanceOf(ConfirmationRequiredError);
  await expect(run(["delete"], { team: "t1", provider: "GROQ" }, s)).rejects.toBeInstanceOf(ConfirmationRequiredError);
  expect(read).not.toHaveBeenCalled();
  await expect(run(["set"], { team: "t1", provider: "GROQ", key: SECRET, yes: true }, s)).rejects.toThrow(/Never pass a key as a flag/);
  await expect(run(["set"], { team: "t1", provider: "GROQ", key: SECRET, yes: true }, s)).rejects.not.toThrow(SECRET);
  expect(s.spy).not.toHaveBeenCalled();
});

it("validates usage and key shape locally before any request", async () => {
  const s = server();
  for (const [args, flags] of [[[], {}], [["set"], { provider: "OPENAI", yes: true }], [["set"], { team: "t1", yes: true }],
    [["set"], { team: "t1", provider: "NOPE", yes: true }], [["set"], { team: "..", provider: "OPENAI", yes: true }], [["set"], { team: "../x", provider: "OPENAI", yes: true }],
    [["list", "extra"], { team: "t1" }]] as [string[], Record<string, string | boolean>][])
    await expect(run(args, flags, s)).rejects.toMatchObject({ kind: "usage" });
  await expect(run(["set"], { team: "t1", provider: "OPENAI", yes: true }, s, "has space")).rejects.toMatchObject({ kind: "usage" });
  expect(s.spy).not.toHaveBeenCalled();
});

it("gives a clear error for non-members and never echoes server text or the key", async () => {
  const nm = await run(["set"], { team: "t1", provider: "OPENAI", yes: true }, server("nonmember")).catch(e => e);
  expect(nm).toMatchObject({ kind: "not_found" });
  expect(nm.message).toMatch(/not a member of this team/);
  expect((await run(["list"], { team: "t1" }, server("off")).catch(e => e)).message).toMatch(/not available on this server/);
  for (const [status, kind] of [[401, "auth"], [429, "api"], [400, "usage"], [500, "api"]] as const) {
    const e = await run(["set"], { team: "t1", provider: "OPENAI", yes: true }, server(status)).catch(x => x);
    expect(e).toMatchObject({ kind });
    expect(e.message + JSON.stringify(e)).not.toContain(SECRET);
  }
});
