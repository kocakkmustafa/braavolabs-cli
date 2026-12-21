import { afterEach, expect, test, vi } from "vitest";
import { webhookSession } from "../webhooks";

const url = "https://example.invalid/private-token";
const target = "wh_0123456789abcdef_0123456789abcdef";
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
const calls: Array<[string, unknown]> = [];
let role = "ADMIN";
let binding: string | null = target;
function transport() {
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const body = init.body && JSON.parse(String(init.body));
    calls.push([path, body]);
    const data = path.endsWith("/me")
      ? { role }
      : path.endsWith("/external-connections")
        ? [
            { id: "one", enabled: true, platform: "GENERIC", label: url },
            { id: "two", enabled: false, platform: "ZAPIER" },
          ]
        : path.endsWith("/workflows")
          ? binding
            ? [{ id: binding, active: true }]
            : []
          : path.endsWith("/webhook")
            ? { connectionId: "one", targetId: (binding = body.webhookUrl ? target : null) }
            : { ok: true, detail: url };
    return Response.json(data);
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
  role = "ADMIN";
  binding = target;
  calls.length = 0;
});

test("authenticated registration, selection, execution and revocation isolate the destination", async () => {
  transport();
  const api = webhookSession(cfg);
  expect(await api.connections()).toEqual([{ id: "one", platform: "GENERIC" }]);
  expect(await api.bind("one", url)).toBe(target);
  expect(await api.target("one")).toBe(target);
  await api.trigger("one", target);
  expect(calls.at(-1)).toEqual([
    cfg.apiUrl + "/external-connections/one/control",
    { type: "TRIGGER", targetId: target },
  ]);
  expect(calls.filter((c) => JSON.stringify(c).includes(url))).toEqual([
    [cfg.apiUrl + "/external-connections/one/webhook", { webhookUrl: url }],
  ]);
  expect(await api.bind("one", null)).toBeNull();
  await expect(api.trigger("one", target)).rejects.toThrow();
});

test("refuse untrusted workflows, disabled connections and insufficient privileges", async () => {
  transport();
  const api = webhookSession(cfg);
  binding = url;
  await expect(api.trigger("one", target)).rejects.toThrow("Invalid webhook target");
  await expect(api.bind("two", url)).rejects.toThrow("Unavailable");
  role = "MEMBER";
  await expect(api.bind("one", url)).rejects.toThrow("Administrator");
  expect(calls.every(([, body]) => !body)).toBe(true);
});

test("discard reflected errors", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new Error(url);
  });
  await expect(webhookSession(cfg).connections()).rejects.toThrow(
    /^Webhook request failed. Check state before retrying\.$/,
  );
});

test("CLI binds confirmation to a safe selection and never echoes a URL argument", async () => {
  const { runWebhook } = await import("../webhooks");
  transport();
  await expect(runWebhook(cfg, ["trigger", "one", url], { yes: true })).rejects.toThrow(/^Use connect webhook [^:]+$/);
  await expect(runWebhook(cfg, ["trigger", "one", target], {})).rejects.toThrow(target);
  expect(calls).toHaveLength(0);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await runWebhook(cfg, ["trigger", "one", target], { yes: true, json: true });
    expect(calls.at(-1)?.[1]).toEqual({ type: "TRIGGER", targetId: target });
    expect(JSON.stringify(output.mock.calls)).not.toContain(url);
  } finally {
    output.mockRestore();
  }
});

test("reject a changed disk session before registration", async () => {
  const config = await import("../config");
  const owner = vi.spyOn(config, "isConfigOwnerCurrent").mockReturnValue(false);
  transport();
  try {
    await expect(webhookSession(cfg).bind("one", url)).rejects.toThrow("Session changed");
    expect(calls).toHaveLength(0);
  } finally {
    owner.mockRestore();
  }
});
