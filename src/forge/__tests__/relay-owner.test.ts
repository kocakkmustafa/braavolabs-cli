import { afterEach, expect, it, vi } from "vitest";
import { createRelayTransport } from "../relay-transport";
import { createOwnerSession } from "../relay-owner";

const apiUrl = "https://braavolabs.com/api/v1";
const handle = "ab".repeat(32);
const event = { type: "approval-request", actionId: "ap_1", kind: "edit", dialogText: "Review edit" } as const;
const password = async () => " test password ";
function setup(status = 202) {
  const cfg = { apiUrl, token: "token", refreshToken: "refresh" };
  const revoke = new AbortController();
  const pair = { ownerHandle: handle, relaySessionId: "relay", lifetime: revoke.signal };
  const calls: Array<[string, RequestInit]> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/commands")) return new Response(new ReadableStream());
    calls.push([url, init]);
    if (url.endsWith("/pairing-session")) return Response.json({ handle }, { status: 201 });
    return Response.json({}, { status });
  });
  const transport = createRelayTransport({ cfg, fetchImpl, owner: { enrolled: () => pair } });
  const stop = transport.subscribeCommands("relay", () => {});
  return { transport, cfg, revoke, pair, calls, stop };
}
afterEach(() => { vi.useRealTimers(); });
it("opens once and restricts the header to an original-pair approval mirror", async () => {
  const { transport, calls, stop } = setup();
  expect(await transport.openOwner(password)).toBe(true);
  expect(await transport.openOwner(password)).toBe(false);
  await transport.postEvent("relay", { type: "status", state: "running" });
  await transport.postEvent("relay", event);
  expect(calls).toHaveLength(3);
  expect(calls[0][0]).toBe(apiUrl + "/auth/pairing-session");
  expect(JSON.parse(String(calls[0][1].body))).toEqual({ side: "owner", password: await password() });
  expect(JSON.stringify(calls.slice(0, 2))).not.toContain(handle);
  const [url, init] = calls[2];
  expect(url).toBe(apiUrl + "/relay/sessions/relay/events");
  expect(JSON.parse(String(init.body))).toEqual(event);
  expect(init.headers).toEqual({ Authorization: "Bearer token", "Content-Type": "application/json", "X-Braavo-Pairing-Handle": handle });
  expect(calls[0][1].redirect).toBe("error");
  expect(init.redirect).toBe("error");
  await expect(transport.postEvent("relay", event)).rejects.toThrow("Owner mirror unavailable");
  expect(calls).toHaveLength(3);
  stop();
});
it.each([301, 401, 404, 429, 500, 200])("does not retry mirror status %i", async status => {
  const { transport, calls, stop } = setup(status);
  await transport.openOwner(password);
  for (let i = 0; i < 2; i++) await expect(transport.postEvent("relay", event)).rejects.toThrow("Owner mirror unavailable");
  expect(calls).toHaveLength(2);
  stop();
});
it.each(["session", "pair", "relay", "revoked", "token", "origin", "deadline"])("rejects %s mismatch", async change => {
  const { transport, calls, stop, revoke, pair, cfg } = setup();
  await transport.openOwner(password);
  if (change === "pair") pair.ownerHandle = "b".repeat(64);
  if (change === "relay") pair.relaySessionId = "new";
  if (change === "token") cfg.token = "other";
  if (change === "origin") cfg.apiUrl += "/other";
  if (change === "revoked") revoke.abort();
  if (change === "deadline") vi.setSystemTime(Date.now() + 300_000);
  await expect(transport.postEvent(change === "session" ? "wrong" : "relay", event)).rejects.toThrow("Owner mirror unavailable");
  expect(calls).toHaveLength(1);
  stop();
  vi.useRealTimers();
});
it("keeps ordinary relay without enrollment or opt-in", async () => {
  const cfg = { apiUrl, token: "token" };
  const request = vi.fn(async () => Response.json({}, { status: 202 }));
  const transport = createRelayTransport({ cfg, fetchImpl: request });
  const prompt = vi.fn(password);
  expect(await transport.openOwner(prompt)).toBe(false);
  expect(prompt).not.toHaveBeenCalled();
  await transport.postEvent("relay", event);
  expect(JSON.stringify(request.mock.calls)).not.toContain("Pairing-Handle");
});
it.each(["http://braavolabs.com/api/v1", apiUrl + "/..", "https://example.org/api/v1", "https://braavolabs.com:8888/api/v1"])("never asks for a password at %s", async url => {
  const prompt = vi.fn(password);
  const owner = createOwnerSession({ apiUrl: url, token: "token" }, vi.fn());
  owner.attach("relay");
  expect(await owner.open(prompt)).toBe(false);
  expect(prompt).not.toHaveBeenCalled();
});
it.each([{ handle: handle.toUpperCase() }, { handle, extra: true }, {}, null])("rejects malformed issuance", async data => {
  const request = vi.fn(async () => Response.json(data, { status: 201 }));
  const owner = createOwnerSession({ apiUrl, token: "token" }, request);
  owner.attach("relay");
  expect(await owner.open(password)).toBe(false);
  expect(owner.mirror).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});
it("discards issuance across a detach even on same-id reconnect", async () => {
  const owner = createOwnerSession({ apiUrl, token: "token" }, async () => {
    owner.attach("relay");
    return Response.json({ handle }, { status: 201 });
  });
  owner.attach("relay");
  expect(await owner.open(password)).toBe(false);
  expect(owner.mirror).toBeUndefined();
});
