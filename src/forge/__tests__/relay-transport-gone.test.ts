import { describe, expect, it, vi } from "vitest";
import type { Config } from "../config";
import { createRelayTransport } from "../relay-transport";

const baseCfg = (): Config => ({ apiUrl: "https://braavolabs.com/api/v1", token: "tok" });
const resp = (status: number, body: unknown) => ({
  status,
  ok: status >= 200 && status < 300,
  statusText: `status ${status}`,
  json: async () => body,
});
const bodyOf = (chunks: string[]) => {
  const enc = new TextEncoder();
  let i = 0;
  return {
    getReader: () => ({
      async read() {
        return i < chunks.length ? { done: false, value: enc.encode(chunks[i++]) } : { done: true, value: undefined };
      },
    }),
  };
};
const frame = (seq: number, type = "steer") =>
  `id: ${seq}\ndata: ${JSON.stringify({ type, message: "m", sessionId: "sess_1", seq, ts: "now" })}\n\n`;

describe("subscribeCommands tells the bridge when the SERVER ended the stream (BRA-095)", () => {
  it("404 when opening the stream → onGone('404'), and the stream is not retried", async () => {
    const fetchImpl = vi.fn(async () => resp(404, { error: "Session not found" }));
    const onGone = vi.fn();
    createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_gone", () => {}, { onGone });
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("404"));
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("401/403 → onGone('auth') (keep the session, the bridge re-subscribes later)", async () => {
    for (const status of [401, 403]) {
      const fetchImpl = vi.fn(async () => resp(status, { error: "no" }));
      const onGone = vi.fn();
      createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, { onGone });
      await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("auth"));
    }
  });

  it("other refusals (400/409) → onGone('transient'); auth-protocol errors → 'auth'; a changed local session stays a silent stop", async () => {
    for (const [status, why] of [
      [400, "transient"],
      [409, "transient"],
    ] as const) {
      const fetchImpl = vi.fn(async () => resp(status, { error: "no" }));
      const onGone = vi.fn();
      createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, { onGone });
      await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith(why));
    }
    const { AuthenticationProtocolError, SessionChangedError } = await import("../client");
    for (const [error, why] of [
      [new AuthenticationProtocolError(401, "bad refresh"), "auth"],
      [new SessionChangedError(), null],
    ] as const) {
      const fetchImpl = vi.fn(async () => {
        throw error;
      });
      const onGone = vi.fn();
      createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, { onGone });
      await new Promise((r) => setTimeout(r, 30));
      if (why) expect(onGone).toHaveBeenCalledWith(why);
      else expect(onGone).not.toHaveBeenCalled();
    }
  });

  it("the `done` marker → onGone('done')", async () => {
    const fetchImpl = vi.fn(async () => ({ ...resp(200, {}), body: bodyOf(["event: done\ndata: {}\n\n"]) }));
    const onGone = vi.fn();
    createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, { onGone });
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("done"));
  });

  it("other failures keep retrying and never report gone", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => resp(503, {}));
      const onGone = vi.fn();
      const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, {
        onGone,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
      expect(onGone).not.toHaveBeenCalled();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the caller's own unsubscribe is never reported as gone", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async (_u: string, init: any) => ({
        ...resp(200, {}),
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) =>
                init.signal.addEventListener("abort", () => resolve({ done: true }), { once: true }),
              ),
          }),
        },
      }));
      const onGone = vi.fn();
      const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, {
        onGone,
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      stop();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onGone).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("subscribeCommands resume cursor (a resumed session must not replay handled commands)", () => {
  it("afterSeq is sent as lastEventId on the first request", async () => {
    const fetchImpl = vi.fn(async () => ({ ...resp(200, {}), body: bodyOf([]) }));
    const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands("sess_1", () => {}, {
      afterSeq: 7,
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe(
      "https://braavolabs.com/api/v1/relay/sessions/sess_1/commands?lastEventId=7",
    );
    stop();
  });

  it("no afterSeq: no cursor; a replayed frame at or below the cursor is ignored", async () => {
    const fetchImpl = vi.fn(async () => ({ ...resp(200, {}), body: bodyOf([frame(3), frame(8), frame(9)]) }));
    const got: unknown[] = [];
    const seqs: number[] = [];
    const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands(
      "sess_1",
      (raw) => got.push(raw),
      { afterSeq: 8, onSeq: (s) => seqs.push(s) },
    );
    await vi.waitFor(() => expect(seqs).toEqual([9]));
    expect(got).toHaveLength(1);
    stop();
  });

  it("onSeq runs BEFORE the command handler (at-most-once across a crash)", async () => {
    const order: string[] = [];
    const fetchImpl = vi.fn(async () => ({ ...resp(200, {}), body: bodyOf([frame(1)]) }));
    const stop = createRelayTransport({ cfg: baseCfg(), fetchImpl }).subscribeCommands(
      "sess_1",
      () => order.push("cmd"),
      { onSeq: () => order.push("seq") },
    );
    await vi.waitFor(() => expect(order).toEqual(["seq", "cmd"]));
    stop();
  });
});
