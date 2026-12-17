import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCoder, type CoderOptions } from "../coder";
import type { LocalReport } from "../run-evidence";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "local-proof-"));
  dirs.push(base);
  const root = join(base, "project");
  mkdirSync(root);
  const reports: LocalReport[] = [];
  const options: CoderOptions = {
    root, checkpointDir: join(base, "history"), sessionId: "private", task: "private",
    sandbox: { platform: "linux", has: () => true },
    eventHooks: { sessionStart: [], sessionEnd: ["private"], preTool: [], postTool: [] },
    eventRunner: async () => true, onEvidence: report => reports.push(report),
    call: { ok: true, async *stream({ messages }) {
      if (messages.length === 1) {
        for (const content of ["private one", "private two"]) {
          yield { type: "tool_call", call: { id: content, name: "write_file",
            argumentsJson: JSON.stringify({ path: "private.txt", content }) } };
        }
        yield { type: "done", stopReason: "tool_use" };
      } else {
        yield { type: "text", text: "private claim: all tests passed" };
        yield { type: "done", stopReason: "end_turn" };
      }
    } },
  };
  return { options, reports };
}

it("counts final files once and reports the observed hook without trusting model text", async () => {
  const { options, reports } = fixture();
  await runCoder(options);
  expect(reports).toEqual([expect.objectContaining({ run: "completed", verification: "unverified",
    files: [{ file: 1, state: "created" }], checks: [{ kind: "sessionEnd", result: "passed", revision: 2 }] })]);
  expect(JSON.stringify(reports)).not.toMatch(/private|project|tests passed/);
});

it("separates declined commands and failed checks from retained edits", async () => {
  const { options, reports } = fixture();
  options.eventRunner = async () => false;
  options.shell = { approve: async () => false };
  const original = options.call;
  options.call = { ok: true, async *stream(request, signal) {
    if (request.messages.length === 1) yield { type: "tool_call", call: { id: "shell", name: "run_command", argumentsJson: '{"command":"private"}' } };
    yield* original.stream(request, signal);
  } };
  await runCoder(options);
  expect(reports[0]).toMatchObject({ run: "partial", checks: [
    { kind: "command", result: "not_run" }, { kind: "sessionEnd", result: "failed" },
  ] });
  expect(JSON.stringify(reports)).not.toContain("private");
});

it("reports a refused start even when the runner throws", async () => {
  const { options, reports } = fixture();
  options.eventHooks!.sessionStart.push("private");
  options.eventRunner = async () => { throw new Error("private"); };
  await expect(runCoder(options)).rejects.toThrow();
  expect(reports[0]).toMatchObject({ run: "failed", files: [], checks: [{ kind: "sessionStart", result: "unknown" }] });
  expect(JSON.stringify(reports)).not.toContain("private");
});

it("does not infer checks from a model claim or call a replaced file an agent edit", async () => {
  const { options, reports } = fixture();
  options.eventHooks = undefined;
  options.onEvent = ev => { if (ev.type === "done") writeFileSync(join(options.root, "private.txt"), "manual"); };
  await runCoder(options);
  expect(reports[0]).toMatchObject({ run: "partial", files: [{ file: 1, state: "unverified" }], checks: [] });
});

it.each(["empty", "limit"])("requires a final non-tool answer, not earlier narration (%s)", async mode => {
  const { options, reports } = fixture();
  options.maxTurns = mode === "limit" ? 1 : 2;
  options.call = { ok: true, async *stream({ messages }) {
    if (messages.length === 1) {
      yield { type: "text", text: "private" };
      yield { type: "tool_call", call: { id: "1", name: "list_files", argumentsJson: "{}" } };
    }
    yield { type: "done", stopReason: "end_turn" };
  } };
  await runCoder(options);
  expect(reports[0].run).toBe("failed");
});

it("reports removal by someone else as unverified", async () => {
  const { options, reports } = fixture();
  options.onEvent = ev => { if (ev.type === "done") rmSync(join(options.root, "private.txt")); };
  await runCoder(options);
  expect(reports[0]).toMatchObject({ run: "partial", files: [{ state: "unverified" }] });
});

it("reports failure without a path for an unavailable worktree", async () => {
  const { options, reports } = fixture();
  options.root = join(options.root, "private");
  await expect(runCoder(options)).rejects.toThrow();
  expect(reports[0]).toMatchObject({ run: "failed", checks: [], files: [] });
  expect(JSON.stringify(reports)).not.toContain("private");
});

it("distinguishes a check before edits from checks on the final revision", async () => {
  const { options, reports } = fixture();
  options.eventHooks!.sessionEnd = [];
  options.eventHooks!.sessionStart = ["private"];
  await runCoder(options);
  expect(reports[0]).toMatchObject({ lastCheck: "before_final_edit", revision: 2,
    checks: [{ kind: "sessionStart", result: "passed", revision: 0 }] });
});

it("counts a retained revision separately from a later rewind", async () => {
  const { options, reports } = fixture();
  options.eventHooks = undefined;
  options.reviewTurn = async () => "rewind";
  options.maxTurns = 1;
  await runCoder(options);
  expect(reports[0]).toMatchObject({ files: [{ file: 1, state: "unchanged" }], lastCheck: "none_observed", revision: 2 });
});

it("stops the entire tool batch when an approval is interrupted without hooks", async () => {
  const { options, reports } = fixture();
  options.eventHooks = undefined;
  const controller = new AbortController();
  options.signal = controller.signal;
  let attempts = 0;
  options.approve = async () => {
    if (++attempts === 1) { controller.abort(); return false; }
    return true;
  };
  await expect(runCoder(options)).rejects.toThrow();
  expect(attempts).toBe(1);
  expect(reports[0]).toMatchObject({ run: "failed", files: [] });
});
