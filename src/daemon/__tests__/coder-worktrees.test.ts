import { turnJournal } from "../turn-rewind";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { StreamEvent } from "../../core/providers";
import { projectInstructions, runCoder, undoSession } from "../coder";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "braavo-workers-")));
  dirs.push(base);
  const [main, a, b, checkpointDir] = ["main", "worker a", "worker b", "history"].map(p => join(base, p));
  mkdirSync(main);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: main, encoding: "utf8", env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" },
  });
  git("init", "-q");
  writeFileSync(join(main, "same.txt"), "original");
  git("add", "same.txt");
  git("commit", "-qm", "fixture");
  for (const root of [a, b]) git("worktree", "add", "-q", "--detach", root, "HEAD");
  return { main, a, b, checkpointDir };
}
function worker(root: string, checkpointDir: string, sessionId: string, approve: () => Promise<boolean>) {
  let first = true;
  return runCoder({ root, checkpointDir, sessionId, task: "change same.txt", approve,
    call: { ok: true, async *stream(): AsyncGenerator<StreamEvent> {
      if (first) {
        first = false;
        yield { type: "tool_call", call: { id: "1", name: "write_file",
          argumentsJson: JSON.stringify({ path: "same.txt", content: sessionId }) } };
        yield { type: "done", stopReason: "tool_use" };
      } else yield { type: "done", stopReason: "end_turn" };
    } },
  });
}
const read = (root: string) => readFileSync(join(root, "same.txt"), "utf8");

it("overlaps two agents on one commit and restores only the selected worktree", async () => {
  const { main, a, b, checkpointDir } = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let waiting = 0;
  const approve = async () => {
    if (++waiting === 2) release();
    await gate;
    return true;
  };
  const runs = await Promise.all([worker(a, checkpointDir, "alpha", approve), worker(b, checkpointDir, "beta", approve)]);
  expect(runs.map(r => r.changes.map(c => c.before))).toEqual([["original"], ["original"]]);
  expect([main, a, b].map(read)).toEqual(["original", "alpha", "beta"]);
  expect(undoSession(checkpointDir, "alpha")).toEqual(["same.txt"]);
  expect([main, a, b].map(read)).toEqual(["original", "original", "beta"]);
  expect(undoSession(checkpointDir, "beta")).toEqual(["same.txt"]);
  expect([main, a, b].map(read)).toEqual(["original", "original", "original"]);
});

it.each(["dangling", "hardlink", "approval swap"])("rejects a cross-worktree %s", async kind => {
  const { a, b, checkpointDir } = fixture();
  const file = join(a, "same.txt");
  const swap = () => {
    rmSync(file);
    if (kind === "hardlink") linkSync(join(b, "same.txt"), file);
    else symlinkSync(join(b, "new.txt"), file);
  };
  if (kind !== "approval swap") swap();
  const result = await worker(a, checkpointDir, "alpha", async () => {
    if (kind === "approval swap") swap();
    return true;
  });
  expect(read(b)).toBe("original");
  expect(existsSync(join(b, "new.txt"))).toBe(false);
  expect(result.changes).toEqual([]);
  expect(existsSync(join(checkpointDir, "alpha.jsonl"))).toBe(false);
});

it("does not undo into a peer moved to a previous checkout path", async () => {
  const { a, b, checkpointDir } = fixture();
  await worker(a, checkpointDir, "alpha", async () => true);
  renameSync(a, a + "-old");
  renameSync(b, a);
  writeFileSync(join(a, "same.txt"), "peer");
  expect(() => undoSession(checkpointDir, "alpha")).toThrow();
  expect(read(a)).toBe("peer");
});

it("does not overwrite a file that changed while approval was pending", async () => {
  const { a, checkpointDir } = fixture();
  const result = await worker(a, checkpointDir, "alpha", async () => {
    writeFileSync(join(a, "same.txt"), "another edit");
    return true;
  });
  expect(read(a)).toBe("another edit");
  expect(result.changes).toEqual([]);
});

it("keeps later edits and the recovery log on an undo conflict", async () => {
  const { a, checkpointDir } = fixture();
  await worker(a, checkpointDir, "alpha", async () => true);
  writeFileSync(join(a, "same.txt"), "manual");
  expect(() => undoSession(checkpointDir, "alpha")).toThrow();
  expect(read(a)).toBe("manual");
  expect(existsSync(join(checkpointDir, "alpha.jsonl"))).toBe(true);
});

it("skips linked project instructions from a sibling", () => {
  const { a, b } = fixture();
  symlinkSync(join(b, "same.txt"), join(a, "AGENTS.md"));
  linkSync(join(b, "same.txt"), join(a, "CLAUDE.md"));
  expect(projectInstructions(a)).not.toContain("original");
});

it("rewinds an earlier pending review without changing the other job's last checkpoint", () => {
  const { a, b, checkpointDir } = fixture();
  const change = { path: "same.txt", before: "original", after: "edited", diff: "" };
  const rewind = turnJournal(a, checkpointDir, "alpha").apply(change);
  turnJournal(b, checkpointDir, "beta").apply(change);
  rewind();
  expect([read(a), read(b)]).toEqual(["original", "edited"]);
  expect(readFileSync(join(checkpointDir, "last"), "utf8")).toBe("beta");
  expect(undoSession(checkpointDir)).toEqual(["same.txt"]);
  expect(read(b)).toBe("original");
});

it("binds a protected restore to the full preflight across human review", async () => {
  const { RestoreReview } = await import("../restore-review");
  const { a, b, checkpointDir } = fixture();
  const journal = turnJournal(a, checkpointDir, "protected");
  journal.apply({ path: "package.json", before: null, after: "new", diff: "" })("keep");
  let reply = "";
  try { undoSession(checkpointDir, "protected", a); }
  catch (error) {
    if (!(error instanceof RestoreReview)) throw error;
    reply = error.fingerprint;
  }
  expect(reply).toHaveLength(64);
  expect(() => undoSession(checkpointDir, "protected", b, reply)).toThrow();
  journal.apply({ path: "same.txt", before: "original", after: "changed", diff: "" })("keep");
  expect(() => undoSession(checkpointDir, "protected", a, reply)).toThrow();
  expect(readFileSync(join(a, "package.json"), "utf8")).toBe("new");
  expect(readFileSync(join(a, "same.txt"), "utf8")).toBe("changed");
});
