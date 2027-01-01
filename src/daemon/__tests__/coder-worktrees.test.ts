import { turnJournal } from "../turn-rewind";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamEvent } from "../../core/providers";
import { projectInstructions, runCoder, undoSession } from "../coder";
import { finalName } from "../real-place";
import { createWorkCopy, discardWorkCopy, inspectWorkCopy, removeWorkCopy, settleWorkCopy, workCopies, type WorkCopy } from "../work-copy";
import { removeFolder } from "../../test-support/platform";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeFolder(dir); });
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

describe("copies the product makes", () => {
  const DEAD = 0x7ffffffe; // above every pid limit: no such process
  function project() {
    const f = fixture();
    const copies = join(f.main, "..", "copies");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env.PATH, HOME: join(f.main, ".."), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
    /** As the system names them: git and the folder they were made in can have another name for the same place. */
    const trees = () => git(f.main, "worktree", "list", "--porcelain").split("\n").filter(l => l.startsWith("worktree ")).map(l => finalName(resolve(l.slice(9))));
    /** As after a session that was killed: its process is gone, its record is not closed. */
    const orphan = (copy: WorkCopy) => {
      const file = join(copies, copy.id, "copy.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), pid: DEAD }));
    };
    return { ...f, copies, git, trees, orphan };
  }

  it("two sessions at once see and change only their own copy", async () => {
    const { main, copies, checkpointDir, trees } = project();
    const [one, two] = await Promise.all([createWorkCopy(copies, main, "alpha"), createWorkCopy(copies, main, "beta")]);
    let release!: () => void; let waiting = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const seen: string[] = [];
    const session = (root: string, id: string) => {
      const calls = [{ name: "write_file", args: { path: `only-${id}.txt`, content: id } }, { name: "write_file", args: { path: "same.txt", content: id } }, { name: "list_files", args: {} }];
      return runCoder({ root, checkpointDir, sessionId: id, task: "work", approve: async change => {
        if (change.path === "same.txt") { if (++waiting === 2) release(); await gate; }
        return true;
      }, call: { ok: true, async *stream(request): AsyncGenerator<StreamEvent> {
        const next = calls.shift();
        if (!next) { seen.push(`${id}: ${JSON.stringify(request.messages.at(-1))}`); yield { type: "done", stopReason: "end_turn" }; return; }
        yield { type: "tool_call", call: { id: next.name, name: next.name, argumentsJson: JSON.stringify(next.args) } };
        yield { type: "done", stopReason: "tool_use" };
      } } });
    };
    await Promise.all([session(one.root, "alpha"), session(two.root, "beta")]);
    expect([main, one.root, two.root].map(read)).toEqual(["original", "alpha", "beta"]);
    expect(existsSync(join(main, "only-alpha.txt"))).toBe(false);
    const [a, b] = seen.sort();
    expect(a).toContain("only-alpha.txt"); expect(a).not.toContain("beta");
    expect(b).toContain("only-beta.txt"); expect(b).not.toContain("alpha");
    expect(await settleWorkCopy(copies, one.copy)).toMatchObject({ state: "unsaved", files: 2, ignored: 0, commits: 0 });
    expect(undoSession(checkpointDir, "alpha", one.root).sort()).toEqual(["only-alpha.txt", "same.txt"]);
    expect(await removeWorkCopy(copies, one.copy.id)).toEqual({ state: "removed" });
    expect(trees()).not.toContain(finalName(one.copy.root));
    expect(read(two.root)).toBe("beta");
  });

  it("makes several copies of one commit at the same moment", async () => {
    const { main, copies, git, trees } = project();
    const made = await Promise.all(Array.from({ length: 5 }, (_, i) => createWorkCopy(copies, main, `s${i}`)));
    expect(new Set(made.map(m => git(m.root, "rev-parse", "HEAD")))).toEqual(new Set([git(main, "rev-parse", "HEAD")]));
    expect(trees()).toEqual(expect.arrayContaining(made.map(m => finalName(m.copy.root))));
    expect(git(main, "branch", "--list")).toBe(git(main, "branch", "--show-current").replace(/^/, "* "));
    expect(await Promise.all(made.map(m => settleWorkCopy(copies, m.copy)))).toEqual(made.map(() => ({ state: "removed" })));
    expect(readdirSync(copies)).toEqual([]);
    expect(trees()).toHaveLength(3); // the project and the two of the fixture
  });

  it("works in the same folder of the copy, and says what the copy does not hold", async () => {
    const { main, copies, git } = project();
    mkdirSync(join(main, "app")); writeFileSync(join(main, "app", "a.txt"), "a");
    await expect(createWorkCopy(copies, join(main, "app"), "s")).rejects.toMatchObject({ reason: "not_in_commit" });
    expect(readdirSync(copies)).toEqual([]);
    git(main, "add", "."); git(main, "commit", "-qm", "app"); writeFileSync(join(main, "same.txt"), "mine");
    const made = await createWorkCopy(copies, join(main, "app"), "s");
    expect(made).toMatchObject({ root: join(made.copy.root, "app"), uncommitted: true });
    expect([read(made.copy.root), read(main)]).toEqual(["original", "mine"]);
  });

  /** A committed line end that the project's setting does not agree with: git shows every fresh copy as changed. */
  function lineEnds(f: ReturnType<typeof project>) {
    writeFileSync(join(f.main, "crlf.txt"), "a\r\nb\r\n"); f.git(f.main, "add", "crlf.txt"); f.git(f.main, "commit", "-qm", "crlf");
    writeFileSync(join(f.main, ".gitattributes"), "* text eol=lf\n"); f.git(f.main, "add", ".gitattributes"); f.git(f.main, "commit", "-qm", "attributes");
    return f;
  }

  it("leaves no copy of a refused folder where a line-end setting makes a fresh copy look changed", async () => {
    const { main, copies, trees } = lineEnds(project());
    mkdirSync(join(main, "app"));
    await expect(createWorkCopy(copies, join(main, "app"), "s")).rejects.toMatchObject({ reason: "not_in_commit" });
    expect(readdirSync(copies)).toEqual([]);
    expect(trees()).toHaveLength(3);
  });

  it("discards a copy in which only git changed something", async () => {
    const { main, copies, git, trees } = lineEnds(project());
    const { copy, root } = await createWorkCopy(copies, main, "s");
    expect(git(root, "status", "--porcelain")).toContain("crlf.txt"); // else this shows nothing
    expect(await discardWorkCopy(copies, copy)).toEqual({ state: "removed" });
    expect(readdirSync(copies)).toEqual([]);
    expect(trees()).not.toContain(finalName(root));
  });

  it("on Windows discards a copy in which git changed a committed program, and keeps one a person changed", async () => {
    const { main, copies, git } = lineEnds(project());
    git(main, "config", "core.fileMode", "false"); git(main, "update-index", "--cacheinfo", `100755,${git(main, "rev-parse", "HEAD:crlf.txt")},crlf.txt`); git(main, "commit", "-qm", "program");
    /** Windows keeps no mark for a program: there this changes nothing. */
    const fresh = async () => { const made = await createWorkCopy(copies, main, "s"); chmodSync(join(made.root, "crlf.txt"), 0o644); return made; };
    const { copy, root } = await fresh();
    expect(git(root, "ls-files", "-s", "crlf.txt")).toMatch(/^100755 /);
    expect(git(root, "status", "--porcelain")).toContain("crlf.txt"); // else this shows nothing
    expect(await discardWorkCopy(copies, copy, "win32")).toEqual({ state: "removed" });
    expect(readdirSync(copies)).toEqual([]);
    const mine = await fresh();
    writeFileSync(join(mine.root, "crlf.txt"), "a\r\nb\r\nwork\r\n");
    expect(await discardWorkCopy(copies, mine.copy, "win32")).toMatchObject({ state: "unsaved", files: 1 });
    const other = await fresh();
    expect(await discardWorkCopy(copies, other.copy, "linux")).toMatchObject({ state: "unsaved", files: 1 }); // elsewhere the mark is part of the file
  });

  it("does not discard a copy in which a person changed bytes that are no text", async () => {
    const { main, copies, git } = lineEnds(project());
    writeFileSync(join(main, "bytes.bin"), Buffer.from([0xfe])); git(main, "add", "bytes.bin"); git(main, "commit", "-qm", "bytes");
    const { copy, root } = await createWorkCopy(copies, main, "s");
    writeFileSync(join(root, "bytes.bin"), Buffer.from([0xff]));
    expect(await discardWorkCopy(copies, copy)).toMatchObject({ state: "unsaved" });
    expect(readFileSync(join(root, "bytes.bin"))).toEqual(Buffer.from([0xff]));
  });

  it.each(["another folder", "the project itself"])("starts nothing where the commit leads the way to %s", async where => {
    const { main, copies, git, trees } = project();
    const target = where === "another folder" ? join(main, "..", "elsewhere") : join(main, "real");
    mkdirSync(join(target, "x"), { recursive: true }); writeFileSync(join(target, "x", "a.txt"), "mine");
    symlinkSync(target, join(main, "app")); git(main, "add", "."); git(main, "commit", "-qm", "link");
    rmSync(join(main, "app")); mkdirSync(join(main, "app", "x"), { recursive: true });
    await expect(createWorkCopy(copies, join(main, "app", "x"), "s")).rejects.toMatchObject({ reason: "not_in_commit" });
    await expect(createWorkCopy(copies, join(main, "app"), "s")).rejects.toMatchObject({ reason: "not_in_commit" });
    expect(readFileSync(join(target, "x", "a.txt"), "utf8")).toBe("mine");
    expect(readdirSync(copies)).toEqual([]);
    expect(trees()).toHaveLength(3);
  });

  it("frees a copy of a renamed computer after a day, not before", async () => {
    const { main, copies } = project();
    const { copy } = await createWorkCopy(copies, main, "s");
    const record = (hours: number) => writeFileSync(join(copies, copy.id, "copy.json"),
      JSON.stringify({ ...copy, pid: DEAD, host: "old-name", started: new Date(Date.now() - hours * 3_600_000).toISOString() }));
    record(23); expect(await removeWorkCopy(copies, copy.id)).toEqual({ state: "in_use" });
    record(25); expect(await removeWorkCopy(copies, copy.id)).toEqual({ state: "removed" });
  });

  // Windows allows no line break in a name.
  it.skipIf(process.platform === "win32")("removes the copy of a project with a line break in its name", async () => {
    const { main, copies } = project();
    const odd = join(main, "..", "two\nlines"); renameSync(main, odd);
    const { copy } = await createWorkCopy(copies, odd, "s");
    expect(await settleWorkCopy(copies, copy)).toEqual({ state: "removed" });
  });

  const kept: [string, (root: string, git: (...args: string[]) => string) => void, object][] = [
    ["a changed file", root => writeFileSync(join(root, "same.txt"), "work"), { files: 1 }],
    ["a new file", root => writeFileSync(join(root, "new.txt"), "work"), { files: 1 }],
    ["a deleted file", root => rmSync(join(root, "same.txt")), { files: 1 }],
    ["a file git ignores", root => { writeFileSync(join(root, ".gitignore"), "*.local\n.gitignore\n"); writeFileSync(join(root, "a.local"), "work"); }, { ignored: 2 }],
    ["a repository of its own inside", (root, git) => { mkdirSync(join(root, "inner")); git("init", "-q", join(root, "inner")); }, { files: 1 }],
    ["a change only in the index", (root, git) => { writeFileSync(join(root, "same.txt"), "work"); git("add", "same.txt"); writeFileSync(join(root, "same.txt"), "original"); }, { files: 1 }],
    ["a change git was told not to look at", (root, git) => { git("update-index", "--assume-unchanged", "same.txt"); writeFileSync(join(root, "same.txt"), "work"); }, { files: 1 }],
    ["a change in a file left out of the checkout", (root, git) => { git("update-index", "--skip-worktree", "same.txt"); writeFileSync(join(root, "same.txt"), "work"); }, { files: 1 }],
    ["a commit on no branch", (_, git) => { git("commit", "-q", "--allow-empty", "-m", "work"); }, { commits: 1 }],
    ["a commit it no longer stands on", (_, git) => { git("commit", "-q", "--allow-empty", "-m", "work"); git("reset", "-q", "--hard", "HEAD~1"); }, { commits: 1 }],
    ["a bisect in progress", (_, git) => { git("bisect", "start"); }, { open: true }],
  ];
  it.each(kept)("never removes a copy with %s", async (_name, change, found) => {
    const { main, copies, git, trees } = project();
    const { copy, root } = await createWorkCopy(copies, main, "s");
    change(root, (...args) => git(root, ...args));
    const files = readdirSync(root);
    expect(await settleWorkCopy(copies, copy)).toMatchObject({ state: "unsaved", ...found });
    expect(await removeWorkCopy(copies, copy.id)).toMatchObject({ state: "unsaved", ...found });
    expect(readdirSync(root)).toEqual(files);
    expect(trees()).toContain(finalName(root));
  });

  const made: typeof kept = [
    ...kept,
    ["other line ends a person wrote", root => writeFileSync(join(root, "crlf.txt"), "a\nb\n"), { files: 1 }],
    ["a line a person added to such a file", root => writeFileSync(join(root, "crlf.txt"), "a\r\nb\r\nwork\r\n"), { files: 1 }],
    ["a change that is staged", (root, git) => { writeFileSync(join(root, "same.txt"), "work"); git("add", "same.txt"); }, { files: 2 }],
    ["a file made a program", root => chmodSync(join(root, "same.txt"), 0o755), { files: 2 }],
    ["a file git was told not to look at", (root, git) => { git("update-index", "--assume-unchanged", "same.txt"); writeFileSync(join(root, "same.txt"), "work"); }, { files: 2 }],
    ["the old content put back over a commit on a branch", (root, git) => { git("switch", "-qc", "taken"); writeFileSync(join(root, "same.txt"), "work"); git("commit", "-qm", "w", "same.txt"); writeFileSync(join(root, "same.txt"), "original"); }, { files: 2 }],
  ];
  // Windows keeps no mark for a program: such a change does not exist there.
  const possible = made.filter(([name]) => process.platform !== "win32" || name !== "a file made a program");
  it.each(possible)("does not discard a copy with %s", async (_name, change) => {
    const { main, copies, git, trees } = lineEnds(project());
    const { copy, root } = await createWorkCopy(copies, main, "s");
    change(root, (...args) => git(root, ...args));
    const files = readdirSync(root);
    expect(await discardWorkCopy(copies, copy)).not.toEqual({ state: "removed" });
    expect(readdirSync(root)).toEqual(files);
    expect(trees()).toContain(finalName(root));
    expect(workCopies(copies)).toHaveLength(1);
  });

  it("removes a copy once its work is on a branch, and leaves the branch", async () => {
    const { main, copies, git } = project();
    const { copy, root } = await createWorkCopy(copies, main, "s");
    writeFileSync(join(root, "same.txt"), "work");
    git(root, "switch", "-qc", "taken"); git(root, "commit", "-qam", "work");
    expect(await settleWorkCopy(copies, copy)).toEqual({ state: "removed" });
    expect(git(main, "show", "taken:same.txt")).toBe("work");
    expect(read(main)).toBe("original");
  });

  it("leaves a copy alone while its session runs, and frees it after a killed one", async () => {
    const { main, copies, orphan } = project();
    const { copy, root } = await createWorkCopy(copies, main, "s");
    expect(workCopies(copies)).toEqual([copy]);
    expect(await removeWorkCopy(copies, copy.id)).toEqual({ state: "in_use" });
    expect(existsSync(root)).toBe(true);
    orphan(copy);
    expect(await inspectWorkCopy(workCopies(copies)[0])).toEqual({ state: "saved" });
    expect(await removeWorkCopy(copies, copy.id)).toEqual({ state: "removed" });
    expect(await removeWorkCopy(copies, copy.id)).toBeNull();
  });

  it("keeps what it cannot read", async () => {
    const { main, copies, git, orphan } = project();
    const lost = await createWorkCopy(copies, main, "s"); // its link to the project is gone, and a checkout lies around it
    const half = await createWorkCopy(copies, main, "s"); // the program ended while git was still at it
    git(copies, "init", "-q"); writeFileSync(join(copies, ".gitignore"), "*\n");
    rmSync(join(lost.root, ".git")); writeFileSync(join(lost.root, "same.txt"), "work"); orphan(lost.copy);
    const file = join(copies, half.copy.id, "copy.json");
    const { gitDir: _gone, ...record } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...record, pid: DEAD }));
    for (const { copy, root } of [lost, half]) {
      expect(await removeWorkCopy(copies, copy.id)).toEqual({ state: "unknown" });
      expect(existsSync(join(root, "same.txt"))).toBe(true);
    }
    rmSync(half.root, { recursive: true });
    expect(await removeWorkCopy(copies, half.copy.id)).toEqual({ state: "removed" });
  });

  it("clears the entry of a folder a person deleted, but not its commits", async () => {
    const { main, copies, git, orphan, trees } = project();
    const { copy, root } = await createWorkCopy(copies, main, "s");
    git(root, "commit", "-q", "--allow-empty", "-m", "work");
    const work = git(root, "rev-parse", "HEAD");
    rmSync(root, { recursive: true }); orphan(copy);
    expect(await removeWorkCopy(copies, copy.id)).toMatchObject({ state: "unsaved", commits: 1 });
    git(main, "branch", "found", work);
    expect(await removeWorkCopy(copies, copy.id)).toEqual({ state: "removed" });
    expect(trees()).not.toContain(finalName(root));
  });

  it("does not follow a record to a folder that is not a copy", async () => {
    const { main, copies, orphan } = project();
    const { copy } = await createWorkCopy(copies, main, "s"); orphan(copy);
    const file = join(copies, copy.id, "copy.json");
    const record = JSON.parse(readFileSync(file, "utf8"));
    for (const name of ["..", "../../main", main]) {
      writeFileSync(file, JSON.stringify({ ...record, name }));
      expect(workCopies(copies)).toEqual([]);
      expect(await removeWorkCopy(copies, copy.id)).toBeNull();
    }
    for (const id of ["..", "../main", ""]) expect(await removeWorkCopy(copies, id)).toBeNull();
  });

  it("starts nothing where a copy would not be whole", async () => {
    const { main, copies, git } = project();
    const empty = join(main, "..", "empty"); mkdirSync(empty);
    await expect(createWorkCopy(copies, empty, "s")).rejects.toMatchObject({ reason: "no_checkout" });
    git(empty, "init", "-q");
    await expect(createWorkCopy(copies, empty, "s")).rejects.toMatchObject({ reason: "no_checkout" });
    await expect(createWorkCopy(join(main, "copies"), main, "s")).rejects.toMatchObject({ reason: "inside" });
    await expect(createWorkCopy(copies, main, "s", "0".repeat(40))).rejects.toThrow();
    git(main, "update-index", "--add", "--cacheinfo", `160000,${git(main, "rev-parse", "HEAD")},part`); git(main, "commit", "-qm", "part");
    await expect(createWorkCopy(copies, main, "s")).rejects.toMatchObject({ reason: "submodules" });
    expect(workCopies(copies)).toEqual([]);
  });
});
