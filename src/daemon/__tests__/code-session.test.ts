import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codeSession } from "../code-session";
import { runCoder } from "../coder";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "code-session-")));
  dirs.push(base);
  const root = join(base, "project");
  const folder = join(base, "checkpoints");
  mkdirSync(root);
  const open = (resume = true, model = "OLLAMA/test") => codeSession(folder, root, "sample", "private task", model, resume);
  const first = open(false);
  return { root, folder, first, open, dir: join(folder, readdirSync(folder)[0]) };
}

it("continues retained edits after a stream failure with a fresh approval gate", async () => {
  const { first, open, dir, root, folder } = fixture();
  const args = { root, checkpointDir: folder, task: "private task", sessionId: "segment1", approve: async () => true,
    call: { ok: true as const, async *stream() {
      yield { type: "tool_call" as const, call: { id: "a", name: "write_file",
        argumentsJson: JSON.stringify({ path: "a.txt", content: "private file" }) } };
    } } };
  let turn = 0;
  await expect(runCoder({ ...args, localSession: first, call: { ok: true, async *stream() {
    if (turn++) throw new Error("broken");
    yield* args.call.stream();
  } } })).rejects.toThrow("broken");
  first.finish(false);
  expect(readFileSync(join(dir, "state"), "utf8")).not.toContain("private");
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("private file");
  expect(() => open(true, "OLLAMA/other")).toThrow();
  const second = open();
  expect(second.remaining).toBe(23);
  let asked = false;
  await runCoder({ ...args, sessionId: "segment2", maxTurns: 1, localSession: second,
    call: { ok: true, async *stream() {
      yield { type: "tool_call", call: { id: "b", name: "write_file", argumentsJson: '{"path":"a.txt","content":"other"}' } };
    } }, approve: async () => { asked = true; return false; } });
  expect(asked).toBe(true);
  second.finish(false);
  writeFileSync(join(root, "a.txt"), "external");
  expect(() => open()).toThrow();
});

it("refuses concurrent starts, exhausted turns and finished sessions", () => {
  const { first, open } = fixture();
  expect(() => open(false)).toThrow();
  expect(() => open()).toThrow();
  for (let i = 0; i < 25; i++) first.turn();
  first.finish(false);
  expect(() => open()).toThrow();
  const other = fixture();
  other.first.finish(true);
  expect(() => other.open()).toThrow();
});

it.each(["busy", "state"])("does not overwrite a replaced %s file", name => {
  const { first, open, dir } = fixture();
  first.finish(false);
  const next = open();
  writeFileSync(join(dir, name), "foreign");
  expect(() => next.turn()).toThrow();
  expect(() => next.finish(true)).toThrow();
  expect(readFileSync(join(dir, name), "utf8")).toBe("foreign");
});

it("rejects linked state", () => {
  const { first, open, dir } = fixture();
  first.finish(false);
  rmSync(join(dir, "state"));
  symlinkSync(join(dir, "busy"), join(dir, "state"));
  expect(() => open()).toThrow();
});

it("leaves old, malformed and differently scoped writer markers untouched", () => {
  const { open, dir } = fixture();
  const busy = join(dir, "busy");
  const owner = readFileSync(busy, "utf8");
  const unknown = expect.objectContaining({ status: "unknown" });
  expect(() => open(true, "OLLAMA/other")).toThrow(unknown);
  expect(readFileSync(busy, "utf8")).toBe(owner);
  for (const marker of [JSON.parse(owner).nonce, "", '{"pid":0}', JSON.stringify({ ...JSON.parse(owner), pid: -1 })]) {
    writeFileSync(busy, marker);
    expect(() => open()).toThrow(unknown);
    expect(readFileSync(busy, "utf8")).toBe(marker);
  }
});
