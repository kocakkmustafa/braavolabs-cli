import { describe, expect, it, vi } from "vitest";
import { createRelayTransport } from "../relay-transport";
import type { Config } from "../config";

const baseCfg = (): Config => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok" });
const resp = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, statusText: `status ${status}`, json: async () => body });
const bodyOf = (chunks: string[]) => {
  const enc = new TextEncoder();
  let i = 0;
  return { getReader: () => ({ async read() { return i < chunks.length ? { done: false, value: enc.encode(chunks[i++]) } : { done: true, value: undefined }; } }) };
};
const settle = () => new Promise(r => setTimeout(r, 20));

describe("subscribeCommands tells the bridge when the SERVER ended the stream (BRA-095)", () => {
  it("404 when opening the stream → onGone('404'), and the stream is not retried", async () => {
    const fetchImpl = vi.fn(async () => resp(404, { error: "Session not found" }));
    const onGone = vi.fn();
    createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_gone", () => {}, onGone);
    await settle();
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onGone).toHaveBeenCalledWith("404");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("the `done` marker → onGone('done')", async () => {
    const fetchImpl = vi.fn(async () => ({ ...resp(200, {}), body: bodyOf(["event: done\ndata: {}\n\n"]) }));
    const onGone = vi.fn();
    createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, onGone);
    await settle();
    expect(onGone).toHaveBeenCalledWith("done");
  });

  it("other failures keep retrying and never report gone", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => resp(503, {}));
      const onGone = vi.fn();
      const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, onGone);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
      expect(onGone).not.toHaveBeenCalled();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the caller's own unsubscribe is never reported as gone", async () => {
    const fetchImpl = vi.fn(async (_u: string, init: any) => ({
      ...resp(200, {}),
      body: { getReader: () => ({ read: () => new Promise(resolve => init.signal.addEventListener("abort", () => resolve({ done: true }), { once: true })) }) },
    }));
    const onGone = vi.fn();
    const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, onGone);
    await settle();
    stop();
    await settle();
    expect(onGone).not.toHaveBeenCalled();
  });
});
