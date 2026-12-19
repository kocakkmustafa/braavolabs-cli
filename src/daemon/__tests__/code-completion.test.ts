import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codeSession } from "../code-session";
import { completionKey } from "../code-completion";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "completion-"));
  dirs.push(base);
  const project = join(base, "project");
  mkdirSync(project);
  const identity = { account: "a", device: "b", run: "c", attempt: "d" };
  const spent = new Set<string>();
  const receipt = "receipt1";
  const authority = {
    current: () => identity,
    lookup: vi.fn(async (key: string): Promise<unknown> => ({ kind: "coding.completed.v1", key, receipt })),
    consumeOnce: vi.fn(async (key: string, token: string): Promise<unknown> => {
      const attempt = JSON.stringify([identity.account, identity.run, identity.attempt]);
      if (key !== completionKey(authority) || token !== receipt || spent.has(attempt)) return;
      spent.add(attempt);
      return { kind: "coding.delivered.v1", key, receipt };
    }),
  };
  const open = (resume = true, id = "local") => codeSession(join(base, "sessions"), project,
    id, "private task", "model", resume, authority);
  const first = open(false);
  return { first, open, identity, authority, spent };
}

it("closes before lookup, resumes once and deduplicates the same attempt across clients", async () => {
  const { first, open, authority, identity, spent } = fixture();
  first.turn();
  first.finish(false);
  expect(authority.lookup).not.toHaveBeenCalled();
  const resumed = open();
  const result = resumed.finish(true);
  expect(() => open()).toThrow();
  expect(() => resumed.finish(true)).toThrow();
  expect(await result).toBe("delivered");
  expect(await open(false, "other").finish(true)).toBe("unknown");
  identity.device = "replacement";
  expect(await open(false, "third").finish(true)).toBe("unknown");
  expect(spent.size).toBe(1);
  expect(JSON.stringify(authority.lookup.mock.calls)).not.toContain("private");
});

it.each(["account", "device", "run", "attempt"] as const)("pins %s across restart and lookup", async field => {
  const { first, open, identity, authority } = fixture();
  first.finish(false);
  const original = identity[field];
  identity[field] = "changed";
  expect(() => open()).toThrow();
  identity[field] = original;
  authority.lookup.mockImplementationOnce(async key => {
    identity[field] = "changed";
    return { kind: "coding.completed.v1", key, receipt: "receipt1" };
  });
  expect(await open().finish(true)).toBe("unknown");
  expect(authority.consumeOnce).not.toHaveBeenCalled();
});

it.each([null, "completed", { kind: "approval.delivered.v1" }, { key: "other" },
  { receipt: "" }, { status: "pending" }])("rejects ambiguous or unrelated proof %j", async invalid => {
  const { first, authority } = fixture();
  authority.lookup.mockImplementationOnce(async key => typeof invalid === "object" && invalid ?
    { kind: "coding.completed.v1", key, receipt: "receipt1", ...invalid } : invalid);
  expect(await first.finish(true)).toBe("unknown");
  expect(authority.consumeOnce).not.toHaveBeenCalled();
});

it("never retries a lost acknowledgement after restart", async () => {
  const { first, open, authority } = fixture();
  authority.consumeOnce.mockRejectedValueOnce(new Error("reply lost"));
  expect(await first.finish(true)).toBe("unknown");
  expect(() => open()).toThrow();
  expect(authority.consumeOnce).toHaveBeenCalledTimes(1);
});

it("does not treat an approval acknowledgement as completion delivery", async () => {
  const { first, authority } = fixture();
  authority.consumeOnce.mockImplementationOnce(async (key, receipt) => ({ kind: "approval.delivered.v1", key, receipt }));
  expect(await first.finish(true)).toBe("unknown");
});

it("rejects a receipt accessor without evaluating it", async () => {
  const { first, authority } = fixture();
  const read = vi.fn(() => "receipt1");
  authority.lookup.mockImplementationOnce(async key =>
    Object.defineProperty({ kind: "coding.completed.v1", key }, "receipt", { enumerable: true, get: read }));
  expect(await first.finish(true)).toBe("unknown");
  expect(read).not.toHaveBeenCalled();
  expect(authority.consumeOnce).not.toHaveBeenCalled();
});
