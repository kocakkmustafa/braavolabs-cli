import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callerGrantsCommand, CALLER_GRANTS_SYNTAX } from "../caller-grants";
import type { Config } from "../config";
import { renderHelp } from "../help";
import { ConfirmationRequiredError, type Flags } from "../output";
import { makeUi } from "../ui";

const base = "https://braavolabs.com/api/v1";
let sent: { request: string; body: unknown }[];
let routes: Record<string, [number, unknown?]>;
let out: string[];
let cfg: Config;
beforeEach(() => {
  sent = []; out = []; routes = {};
  cfg = { apiUrl: base, token: randomUUID() };
  vi.spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const request = `${init.method} ${url.slice(base.length)}`;
    sent.push({ request, body: init.body && JSON.parse(init.body) });
    const [status, body] = routes[request] ?? [404, { error: "Not found" }];
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const usage = (message: string): never => { throw new Error(message); };
const run = (args: string[], flags: Flags = {}) => callerGrantsCommand(cfg, args, flags, usage);
const app = `executor:${randomUUID()}`;
const installations = [{ applicationId: app, app: "cli", name: null, enrolledAt: "2026-12-23T10:00:00.000Z" }];
const grant = { id: randomUUID(), userId: randomUUID(), applicationId: app, operation: "media.generate", provider: "ELEVENLABS", model: "m1", voice: "v\u001b[2J1", grantedAt: "2026-12-23T11:00:00.000Z" };
const LIST = "GET /media/caller-grants", APPS = "GET /media/caller-grants/installations", ADD = "POST /media/caller-grants";

describe("model grants", () => {
  it("lists the apps and the grants, as text and as JSON", async () => {
    routes = { [APPS]: [200, { installations }], [LIST]: [200, { grants: [grant] }] };
    await run(["grants"]);
    expect(out[0]).toContain(`${app} · cli · `);
    expect(out[0]).toContain(`${grant.id} · ${app} · ELEVENLABS · m1 · `);
    expect(out[0]).not.toContain("\u001b");
    await run(["grants"], { json: true });
    expect(JSON.parse(out[1])).toEqual({ installations, grants: [grant] });
  });

  it("grants with exactly the body of the contract", async () => {
    routes = { [ADD]: [201, grant] };
    await run(["grant", app, "fal", "fal-ai/flux/dev"]);
    await run(["grant", app, "ELEVENLABS", "m1"], { voice: "v1" });
    await run(["grant", app, "GOOGLE_TTS", "tr-TR-A"]);
    const common = { applicationId: app, operation: "media.generate" };
    expect(sent.map(s => s.body)).toEqual([
      { ...common, provider: "FAL", model: "fal-ai/flux/dev" },
      { ...common, provider: "ELEVENLABS", model: "m1", voice: "v1" },
      { ...common, provider: "GOOGLE_TTS", model: "tr-TR-A", voice: "tr-TR-A" },
    ]);
    expect(out[0]).toContain(grant.id);
  });

  it("refuses a wrong call before anything is sent", async () => {
    for (const [args, flags] of [
      [["grant", app, "FAL", "m"], { voice: "v" }], [["grant", app, "ELEVENLABS", "m"], {}], [["grant", app, "ELEVENLABS", "m"], { voice: true }],
      [["grant", app, "GOOGLE_TTS", "m"], { voice: "other" }], [["grant", app, "OTHER", "m"], {}], [["grant", app, "FAL"], {}], [["grants", "x"], {}], [["revoke"], { yes: true }],
    ] as [string[], Flags][]) await expect(run(args, flags)).rejects.toThrow(/^usage: /);
    expect(sent).toEqual([]);
  });

  it("revokes only with a bare --yes", async () => {
    routes = { [`DELETE /media/caller-grants/${grant.id}`]: [204] };
    for (const flags of [{}, { yes: "1" }]) await expect(run(["revoke", grant.id], flags)).rejects.toBeInstanceOf(ConfirmationRequiredError);
    expect(sent).toEqual([]);
    await run(["revoke", grant.id], { yes: true, json: true });
    expect(JSON.parse(out[0])).toEqual({ id: grant.id, revoked: true });
  });

  it("tells a server without grants from an unknown id, and names each conflict", async () => {
    for (const args of [["grants"], ["grant", app, "FAL", "m"], ["revoke", grant.id]]) {
      await expect(run(args, { yes: true })).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/not available on this server/) });
    }
    routes = { [APPS]: [200, { installations }] };
    await expect(run(["grant", app, "FAL", "m"])).rejects.toThrow(/No connected app/);
    await expect(run(["revoke", grant.id], { yes: true })).rejects.toThrow(/No such model grant/);
    routes[ADD] = [409, { error: "x", code: "CALLER_GRANT_EXISTS" }];
    await expect(run(["grant", app, "FAL", "m"])).rejects.toThrow(/already/);
    routes[ADD] = [409, { error: "x", code: "CALLER_GRANT_LIMIT" }];
    await expect(run(["grant", app, "FAL", "m"])).rejects.toThrow(/limit/);
    routes[ADD] = [403, { error: "Not allowed" }];
    await expect(run(["grant", app, "FAL", "m"])).rejects.toMatchObject({ status: 403, message: "Not allowed" });
  });

  it("is in the help only while the switch is on", () => {
    const help = () => renderHelp(makeUi({ tty: false }), "media-key");
    expect(help()).not.toContain("grant");
    vi.stubEnv("BRAAVO_CALLER_IDENTITY", "1");
    expect(help()).toContain(CALLER_GRANTS_SYNTAX);
  });
});
