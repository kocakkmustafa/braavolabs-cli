import { expect, it, vi } from "vitest";
import { type BridgedChildLike, makeChildRef, makeSpawnBridgeHandlers } from "../spawn";

function fixture(enabled = true) {
  const ref = makeChildRef();
  const audit = vi.fn();
  let finish!: (err?: Error) => void;
  let session = "original";
  const stdin = {
    write: vi.fn((_line: string, cb: typeof finish) => {
      finish = cb;
    }),
  };
  ref.current = { stdin, kill: vi.fn() } as unknown as BridgedChildLike;
  const handlers = makeSpawnBridgeHandlers(ref, undefined, audit, {}, enabled ? () => session : undefined);
  handlers.onSteer("private");
  return {
    handlers,
    audit,
    finish,
    replace: () => {
      session = "replacement";
    },
  };
}

it("only confirms a completed pipe write once without echoing input or promising execution", () => {
  const { audit, finish } = fixture();
  expect(audit).not.toHaveBeenCalled();
  finish();
  finish();
  expect(audit.mock.calls).toEqual([["Queued on session input. Execution is not confirmed."]]);
});

it("never confirms a late callback after Stop", async () => {
  const { handlers, audit, finish } = fixture();
  await handlers.onKill();
  audit.mockClear();
  finish();
  expect(audit).not.toHaveBeenCalled();
});

it("does not send feedback to a replacement session or when disabled", () => {
  const old = fixture();
  old.replace();
  old.finish();
  expect(old.audit).not.toHaveBeenCalled();
  const off = fixture(false);
  off.finish();
  expect(off.audit).not.toHaveBeenCalled();
});
