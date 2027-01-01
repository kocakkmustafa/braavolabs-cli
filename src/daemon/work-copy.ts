import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { finalName, outside, realPath } from "./real-place";
import { checkout, git } from "./repair-git";

/**
 * KOD-06, OFF unless BRAAVO_WORK_COPIES=1: a coding session in a work copy of its own. A copy is a
 * git worktree of the last commit at `<copies>/<id>/<project>`, on no branch, with a record beside it.
 *
 * A copy is removed only when nothing in it would be lost: no changed, new or ignored file, no commit
 * that is on no branch, tag or remote, no merge or rebase in progress, no session still at work. What
 * cannot be read counts as something to lose. A person cannot ask to remove it anyway. Only a copy no session ever
 * ran in may go while git shows it as changed, and only when each such file is byte for byte what git writes.
 * See docs/work-copies.md.
 */
export class WorkCopyRefused extends Error {
  constructor(readonly reason: "no_checkout" | "submodules" | "inside" | "not_in_commit" | "failed") { super(`Work copy refused: ${reason}`); }
}

interface Saved {
  version: 1;
  /** Name of the copy's own folder: the project's. */
  name: string;
  /** The folder the session was started for. */
  project: string;
  base: string;
  session: string;
  started: string;
  /** The process at work in it; 0 once the session has ended. */
  pid: number;
  host: string;
  /** git's own folder for this worktree; missing while the copy is being made. */
  gitDir?: string;
}
export interface WorkCopy extends Saved { id: string; root: string }

export interface Unsaved { files: number; ignored: number; commits: number; /** A merge, rebase, pick or bisect is not finished. */ open: boolean }
export type CopyState =
  | { state: "saved" | "in_use" | "unknown" | "gone" }
  | ({ state: "unsaved" } & Unsaved);

const ID = /^[a-f0-9]{8}$/;
const DAY_MS = 86_400_000;
const BEGUN = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

const must = async (cwd: string, args: string[]) => {
  const { code, out } = await git(cwd, args);
  if (code !== 0) throw new Error(`git ${args[0]} failed`);
  return out;
};
const placeOrNull = (path: string) => { try { return realPath(path); } catch { return null; } };
const parts = (out: string, by = "\0") => out.split(by).filter(Boolean);

function save(folder: string, copy: WorkCopy) {
  const { id: _id, root: _root, ...saved } = copy;
  writeFileSync(join(folder, copy.id, "copy.json"), JSON.stringify(saved), { mode: 0o600 });
}

/**
 * Make a copy of the last commit of the project `dir` lies in. `root` is where the session works: the
 * same place inside the copy as `dir` has in the project. What git could not finish and left behind stays on the list.
 */
export async function createWorkCopy(copies: string, dir: string, session: string, base?: string): Promise<{ copy: WorkCopy; root: string; uncommitted: boolean }> {
  const at = await checkout(dir);
  if (!at) throw new WorkCopyRefused("no_checkout");
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  const folder = realPath(copies);
  if (!outside(at.root, folder)) throw new WorkCopyRefused("inside");
  const from = base ?? at.head;
  // git never removes a worktree with submodules by itself, and the copy would hold them empty.
  if ((await must(at.root, ["ls-tree", "-r", from])).split("\n").some(line => line.startsWith("160000 "))) throw new WorkCopyRefused("submodules");
  const id = randomBytes(4).toString("hex");
  const name = basename(at.root) || "project";
  mkdirSync(join(folder, id), { mode: 0o700 });
  const copy: WorkCopy = { version: 1, id, name, root: join(folder, id, name), project: realPath(dir), base: from, session,
    started: new Date().toISOString(), pid: process.pid, host: hostname() };
  save(folder, copy);
  // Not stopped by Ctrl-C: a copy cut in the middle could not be told from one with work in it.
  const made = await git(at.root, ["worktree", "add", "--detach", copy.root, from]).catch(() => ({ code: -1 }));
  if (made.code === 0) {
    copy.gitDir = (await must(copy.root, ["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
    save(folder, copy);
    // Asked of git: the name it has for the project can be another one than the folder was given by.
    const root = resolve(copy.root, (await must(copy.project, ["rev-parse", "--show-prefix"])).replace(/\r?\n$/, ""));
    // A link in the commit can lead out of the copy from any part of the way, not only from the last.
    if (placeOrNull(root) === root && lstatSync(root).isDirectory()) return { copy, root, uncommitted: !at.clean };
    await discardWorkCopy(copies, copy);
    throw new WorkCopyRefused("not_in_commit");
  }
  if (!existsSync(copy.root)) forget(folder, id);
  throw new WorkCopyRefused("failed");
}

function read(folder: string, id: string): WorkCopy | null {
  try {
    const saved = JSON.parse(readFileSync(join(folder, id, "copy.json"), "utf8")) as Saved;
    const texts = [saved.name, saved.project, saved.base, saved.session, saved.started, saved.host, saved.gitDir ?? ""];
    if (saved.version !== 1 || texts.some(v => typeof v !== "string") || !Number.isSafeInteger(saved.pid) || saved.pid < 0 ||
        !saved.name || basename(saved.name) !== saved.name || saved.name === ".." || saved.name === "." || !/^[a-f0-9]{40,64}$/.test(saved.base)) return null;
    return { ...saved, id, root: join(folder, id, saved.name) };
  } catch { return null; }
}

/** All copies with a readable record, oldest first. */
export function workCopies(copies: string): WorkCopy[] {
  if (!existsSync(copies)) return [];
  const folder = realPath(copies);
  return readdirSync(folder).filter(id => ID.test(id)).map(id => read(folder, id)).filter(copy => copy !== null)
    .sort((a, b) => a.started.localeCompare(b.started));
}

/**
 * The process that made the copy still runs, or nobody here can say. A number used again only keeps a copy longer.
 * Another computer name is another computer on a shared home, or this one renamed: a day after the start
 * the session counts as ended.
 */
function atWork(copy: WorkCopy): boolean {
  if (copy.pid === 0) return false;
  if (copy.host !== hostname()) return !(Date.now() - Date.parse(copy.started) > DAY_MS);
  try { process.kill(copy.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Commits this copy ever stood on that no branch, tag or remote holds; its start is not its own work. */
async function looseCommits(copy: WorkCopy, gitDir: string): Promise<number> {
  const here = ["--git-dir", gitDir];
  const cwd = gitDir;
  const stood = new Set([(await must(cwd, [...here, "rev-parse", "--verify", "HEAD^{commit}"])).trim(),
    ...parts(await must(cwd, [...here, "log", "-g", "--format=%H", "HEAD", "--"]), "\n"),
    ...parts(await must(cwd, [...here, "for-each-ref", "--format=%(objectname)", "refs/worktree", "refs/bisect"]), "\n")]);
  stood.delete(copy.base);
  const all = [...stood];
  let loose = 0;
  for (let i = 0; i < all.length; i += 200) {
    loose += Number(await must(cwd, [...here, "rev-list", "--count", ...all.slice(i, i + 200), "--not", copy.base, "--branches", "--tags", "--remotes"]));
  }
  return loose;
}

/** What would be lost with this copy. Reads only. `own`: asked by the session that made it. */
export async function inspectWorkCopy(copy: WorkCopy, own = false): Promise<CopyState> {
  try {
    if (!own && atWork(copy)) return { state: "in_use" };
    const { gitDir, root } = copy;
    const there = lstatSync(root, { throwIfNoEntry: false });
    // Killed while git was making it: nobody can say how far that came.
    if (!gitDir) return { state: there ? "unknown" : "gone" };
    if (!there) {
      if (!existsSync(gitDir)) return { state: "gone" };
      if (finalName(resolve(readFileSync(join(gitDir, "gitdir"), "utf8").trim())) !== finalName(join(root, ".git"))) return { state: "unknown" };
      const commits = await looseCommits(copy, gitDir);
      return commits ? { state: "unsaved", files: 0, ignored: 0, commits, open: false } : { state: "gone" };
    }
    // Without its own .git the folder would be read as part of whatever checkout lies around it.
    const said = async (what: string) => realpathSync.native((await must(root, ["rev-parse", what])).replace(/\r?\n$/, ""));
    if (!there.isDirectory() || await said("--show-toplevel") !== realpathSync.native(root) || await said("--absolute-git-dir") !== realpathSync.native(gitDir)) return { state: "unknown" };
    const changed = parts(await must(root, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]));
    const ignored = changed.filter(entry => entry.startsWith("!!")).length;
    // A person can tell git not to look at a file: status then says nothing about it.
    const unseen = parts(await must(root, ["ls-files", "-v", "-z"]))
      .filter(entry => /^[a-z]/.test(entry) || (entry.startsWith("S") && lstatSync(join(root, entry.slice(2)), { throwIfNoEntry: false }))).length;
    const found: Unsaved = { files: changed.length - ignored + unseen, ignored, commits: await looseCommits(copy, gitDir), open: BEGUN.some(name => existsSync(join(gitDir, name))) };
    return found.files || found.ignored || found.commits || found.open ? { state: "unsaved", ...found } : { state: "saved" };
  } catch { return { state: "unknown" }; }
}

/** The record and the folder around the copy; that folder goes only when it is empty. */
function forget(folder: string, id: string) {
  rmSync(join(folder, id, "copy.json"), { force: true });
  try { rmdirSync(join(folder, id)); } catch { /* something else lies there: it stays */ }
}

/**
 * Is every change git shows one it made itself while writing the copy, for example through a line-end setting
 * of the project? Then each such file holds exactly what git writes for the commit, with the same mode.
 */
async function asGitWroteIt(copy: WorkCopy, platform: NodeJS.Platform): Promise<boolean> {
  const found = await inspectWorkCopy(copy, true);
  if (found.state !== "unsaved" || found.ignored || found.commits || found.open) return false;
  try {
    const { root, base } = copy;
    if ((await must(root, ["rev-parse", "HEAD"])).trim() !== base) return false;
    const changed = parts(await must(root, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]));
    // A file git was told not to look at is counted above and not listed here.
    if (changed.length !== found.files) return false;
    for (const entry of changed) {
      // Only a file that differs from the index, and the index from nothing.
      if (!entry.startsWith(" M ")) return false;
      const path = entry.slice(3);
      const file = lstatSync(join(root, path));
      const mode = (await must(root, ["ls-tree", base, "--", `:(literal)${path}`])).slice(0, 6);
      // A link has a mode of its own in the commit, so it never passes.
      // Windows keeps no mark for a program, and git compares none there: only the commit says it.
      const own = platform === "win32" && file.isFile() ? ["100755", "100644"] : [file.mode & 0o100 ? "100755" : "100644"];
      if (!own.includes(mode)) return false;
      const written = await git(root, ["cat-file", "--filters", `${base}:${path}`], undefined, "latin1");
      if (written.code !== 0 || written.out !== readFileSync(join(root, path), "latin1")) return false;
    }
    return true;
  } catch { return false; }
}

async function remove(copies: string, copy: WorkCopy, own: boolean, force = false): Promise<CopyState | { state: "removed" }> {
  const found = await inspectWorkCopy(copy, own);
  if (!force && found.state !== "saved" && found.state !== "gone") return found;
  if (copy.gitDir && existsSync(copy.gitDir)) {
    // Without force git looks once more by itself and refuses when a file changed since.
    // Not from its own folder in the repository: git removes that one too, and Windows removes no folder a program stands in.
    const repository = join(copy.gitDir, "..", "..");
    const { code } = await git(repository, ["--git-dir", repository, "worktree", "remove", ...(force ? ["--force"] : []), copy.root]).catch(() => ({ code: -1 }));
    if (code !== 0) return { state: "unknown" };
  }
  if (existsSync(copy.root)) return { state: "unknown" };
  forget(realPath(copies), copy.id);
  return { state: "removed" };
}

/** The end of the session that made the copy: removed when nothing in it would be lost, else kept. */
export async function settleWorkCopy(copies: string, copy: WorkCopy) {
  const end = await remove(copies, copy, true);
  if (end.state !== "removed") save(realPath(copies), { ...copy, pid: 0 });
  return end;
}

/** The end of a copy no session ever ran in: what git changed while making it is not work to keep. */
export async function discardWorkCopy(copies: string, copy: WorkCopy, platform: NodeJS.Platform = process.platform) {
  if (await asGitWroteIt(copy, platform) && (await remove(copies, copy, true, true)).state === "removed") return { state: "removed" as const };
  return settleWorkCopy(copies, copy);
}

/** Asked for by a person. Null: there is no such copy. */
export async function removeWorkCopy(copies: string, id: string): Promise<CopyState | { state: "removed" } | null> {
  const copy = ID.test(id) ? workCopies(copies).find(c => c.id === id) : undefined;
  return copy ? remove(copies, copy, false) : null;
}
