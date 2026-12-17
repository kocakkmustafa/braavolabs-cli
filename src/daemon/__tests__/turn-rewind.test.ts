import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCoder, undoSession, type CoderOptions } from "../coder";
import type { ChatMessage } from "../../core/providers";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup(edits: string[]) {
  const base = mkdtempSync(join(tmpdir(), "rewind-"));
  dirs.push(base);
  const root = join(base, "project");
  mkdirSync(root);
  const file = join(root, "note.txt");
  const checkpointDir = join(base, "checkpoints");
  const history: ChatMessage[][] = [];
  const options: CoderOptions = {
    root, checkpointDir, sessionId: "trial", task: "edit", approve: async () => true,
    sandbox: { platform: "darwin" },
    call: { ok: true, async *stream({ messages }) {
      history.push(structuredClone(messages));
      const content = edits.shift();
      if (content === undefined) { yield { type: "done", stopReason: "end_turn" }; return; }
      yield { type: "text", text: "discussion " + content };
      yield { type: "tool_call", call: { id: "write-" + content, name: "write_file", argumentsJson: JSON.stringify({ path: "note.txt", content }) } };
    } },
    reviewTurn: async () => "rewind",
  };
  return { options, file, history, checkpointDir };
}

it("rewinds the latest edit and its messages while retaining the earlier checkpoint", async () => {
  const { options, file, history, checkpointDir } = setup(["kept", "discarded"]);
  writeFileSync(file, "original");
  options.reviewTurn = async () => readFileSync(file, "utf8") === "kept" ? "keep" : "rewind";
  const result = await runCoder(options);
  expect(readFileSync(file, "utf8")).toBe("kept");
  expect(result.changes).toHaveLength(1);
  expect(result.text).toBe("discussion kept");
  expect(history[2]).toEqual(history[1]);
  expect(readFileSync(join(checkpointDir, "trial.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  expect(undoSession(checkpointDir)).toEqual(["note.txt"]);
  expect(readFileSync(file, "utf8")).toBe("original");
});

it("removes a newly created file and restores the previous undo pointer", async () => {
  const { options, file, history, checkpointDir } = setup(["new"]);
  mkdirSync(checkpointDir);
  writeFileSync(join(checkpointDir, "last"), "older");
  const result = await runCoder(options);
  expect(result.changes).toEqual([]);
  expect(history[1]).toEqual(history[0]);
  expect(existsSync(file)).toBe(false);
  expect(readFileSync(join(checkpointDir, "last"), "utf8")).toBe("older");
  expect(existsSync(join(checkpointDir, "trial.jsonl"))).toBe(false);
});

it("stops without overwriting a concurrent edit or continuing on conflicting history", async () => {
  const { options, file, history } = setup(["new"]);
  options.reviewTurn = async () => { writeFileSync(file, "other"); return "rewind"; };
  await expect(runCoder(options)).rejects.toThrow(/changed/);
  expect(readFileSync(file, "utf8")).toBe("other");
  expect(history).toHaveLength(1);
});

it("does not follow an alias or overwrite edits made during approval", async () => {
  const { options, file } = setup(["new"]);
  const target = join(options.root, "other");
  writeFileSync(target, "original");
  options.approve = async () => { symlinkSync(target, file); return true; };
  await expect(runCoder(options)).rejects.toThrow(/changed/);
  expect(readFileSync(target, "utf8")).toBe("original");
});

it("refuses shell or hooks before the first model call", async () => {
  for (const extra of [{ shell: {} }, { hooks: { preWrite: ["echo test"], postWrite: [] } }]) {
    const { options } = setup(["new"]);
    options.sandbox = { platform: "linux", has: () => false };
    const stream = vi.spyOn(options.call, "stream");
    await expect(runCoder({ ...options, ...extra })).rejects.toThrow(/shell/i);
    expect(stream).not.toHaveBeenCalled();
  }
});

it("does not let a second invalid tool call skip review of the first change", async () => {
  const { options, file } = setup([]);
  options.maxTurns = 1;
  options.call.stream = async function* () {
    for (const path of ["note.txt", "../outside"]) {
      yield { type: "tool_call", call: { name: "write_file", id: path, argumentsJson: JSON.stringify({ path, content: "edit" }) } };
    }
  };
  const review = vi.fn(async () => "rewind" as const);
  await runCoder({ ...options, reviewTurn: review });
  expect(review).toHaveBeenCalledOnce();
  expect(existsSync(file)).toBe(false);
});

it("rejects same-size edits to the undo log before touching the target", async () => {
  const { options, file, checkpointDir } = setup(["first", "second"]);
  writeFileSync(file, "initial");
  const log = join(checkpointDir, "trial.jsonl");
  options.reviewTurn = async () => {
    if (readFileSync(file, "utf8") === "first") return "keep";
    writeFileSync(log, readFileSync(log, "utf8").replace("initial", "changed"));
    return "rewind";
  };
  await expect(runCoder(options)).rejects.toThrow(/changed/);
  expect(readFileSync(file, "utf8")).toBe("second");
  expect(readFileSync(log, "utf8")).toContain("changed");
});

it.each(["root", "checkpointDir"] as const)("pins the %s directory across approval", async field => {
  const { options, file, checkpointDir } = setup(["new"]);
  options.approve = async () => {
    renameSync(options[field], options[field] + "-old");
    mkdirSync(options[field]);
    return true;
  };
  await expect(runCoder(options)).rejects.toThrow(/changed/);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(checkpointDir, "last"))).toBe(false);
});

it("rejects a replaced root after keep before requesting the next model response", async () => {
  const { options, history } = setup(["new"]);
  options.reviewTurn = async () => {
    renameSync(options.root, options.root + "-old");
    mkdirSync(options.root);
    return "keep";
  };
  await expect(runCoder(options)).rejects.toThrow(/changed/);
  expect(history).toHaveLength(1);
});

it.each(["file", "checkpoint"])("does not continue with stale dialogue after a %s change during keep", async target => {
  const { options, file, history, checkpointDir } = setup(["proposed"]);
  options.reviewTurn = async () => {
    writeFileSync(target === "file" ? file : join(checkpointDir, "trial.jsonl"), "external");
    return "keep";
  };
  await expect(runCoder(options)).rejects.toThrow(/changed/);
  expect(history).toHaveLength(1);
  expect(readFileSync(file, "utf8")).toBe(target === "file" ? "external" : "proposed");
});

it("asks again on typos and whitespace before keeping or rewinding", async () => {
  const { readTurnDecision } = await import("../turn-rewind");
  const ask = vi.fn().mockResolvedValueOnce("rewid").mockResolvedValueOnce(" ").mockResolvedValueOnce("rewind").mockResolvedValueOnce("");
  expect(await readTurnDecision(ask)).toBe("rewind");
  expect(ask).toHaveBeenCalledTimes(3);
  expect(await readTurnDecision(ask)).toBe("keep");
});
