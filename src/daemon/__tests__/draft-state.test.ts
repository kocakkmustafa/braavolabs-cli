import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { draftInput, draftState } from "../draft-state";
import { runCoder } from "../coder";
import { DraftSlot } from "../review-draft";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "local-review-"));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const config = join(base, "config");
  const root = join(base, "project");
  mkdirSync(root);
  const open = (project = root, name = "work") => {
    const state = draftState(config, project, name);
    cleanup.push(state.close);
    return state;
  };
  return { base, root, config, open };
}

it("linearizes replacement, late completion and cancellation across connections", () => {
  const { open, config, root, base } = fixture();
  const a = open(), b = open();
  const old = a.begin("PLAN");
  const next = b.begin("PLAN");
  const text = "secret draft\r\n";
  expect(a.finish("PLAN", old, text)).toBe(false);
  expect(a.cancel("PLAN", old)).toBe(false);
  expect(a.cancel("SPEC", next)).toBe(false);
  expect(b.finish("PLAN", next, text)).toBe(true);
  expect(a.finish("PLAN", next, "different")).toBe(false);
  expect(a.match("PLAN", next, text)).toMatchObject({ phase: "ready", authorized: false });
  expect(() => a.match("PLAN", old, text)).toThrow();
  expect(() => a.match("PLAN", next, text.trim())).toThrow();
  expect(() => open(root, "other").match("PLAN", next, text)).toThrow();
  const other = join(base, "other");
  mkdirSync(other);
  expect(() => open(other).match("PLAN", next, text)).toThrow();
  expect(readFileSync(join(config, "local-drafts-v1.sqlite")).includes("secret draft")).toBe(false);
  const pending = a.begin("SPEC");
  expect(() => b.match("PLAN", next, text)).toThrow();
  expect(b.cancel("SPEC", pending)).toBe(true);
  expect(a.finish("SPEC", pending, text)).toBe(false);
  expect(open().read()).toMatchObject({ phase: "cancelled", digest: null });
});

it("blocks the next tool after another connection cancels during inference", async () => {
  const { open, root, config } = fixture();
  const a = open(), b = open();
  const slot = new DraftSlot(a.begin);
  let turns = 0;
  const tools: string[] = [];
  await expect(runCoder({ root, task: "plan", sessionId: "one", checkpointDir: config, plan: true,
    draft: { kind: "PLAN", slot, checkPending: () => {
      if (a.read().phase !== "pending") throw new Error("cancelled");
    } }, onEvent: ev => { if (ev.type === "tool") tools.push(ev.name); },
    call: { ok: true, async *stream() {
      turns++;
      b.cancel("PLAN", b.read().revision);
      yield { type: "tool_call", call: { id: "x", name: "list_files", argumentsJson: "{}" } };
    } } })).rejects.toThrow("cancelled");
  expect(turns).toBe(1);
  expect(tools).toEqual([]);
  expect(slot.current()).toBeUndefined();
});

it("rejects linked state and invalid or oversized UTF-8 input", async () => {
  const { config, base, open } = fixture();
  mkdirSync(config);
  const other = join(base, "external");
  writeFileSync(other, "unchanged");
  symlinkSync(other, join(config, "local-drafts-v1.sqlite"));
  expect(() => open()).toThrow();
  expect(readFileSync(other, "utf8")).toBe("unchanged");
  for (const chunk of [Buffer.from([255]), Buffer.alloc(1_000_001), Buffer.from(" ")]) {
    await expect(draftInput((async function* () { yield chunk; })())).rejects.toThrow();
  }
});
