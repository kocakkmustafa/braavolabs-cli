import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseRepo } from "./github";

/**
 * The few git calls of `braavo repair`, all in the checkout the user named.
 * Nothing here pushes, commits, switches a branch or touches another worktree.
 * The only change is a merge of the base branch INTO the pull request's own
 * checkout, never committed, and started only from a clean tree.
 */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "rerere.enabled=false", "-c", "submodule.recurse=false"];

/** A repository named by the environment would not be the one the command runs in. */
const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k) || k === "GIT_SSH_COMMAND" || k === "GIT_SSH")),
  GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });

export function git(cwd: string, args: string[], signal?: AbortSignal): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => execFile("git", [...SAFE, ...args],
    { cwd, signal, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: gitEnv() },
    (error, stdout) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (error && typeof code !== "number") reject(error);
      else resolve({ code: error ? code as number : 0, out: stdout });
    }));
}
const must = async (cwd: string, args: string[], signal?: AbortSignal) => {
  const { code, out } = await git(cwd, args, signal);
  if (code !== 0) throw new Error(`git ${args[0]} failed`);
  return out;
};
const lines = (out: string, by = "\n") => out.split(by).filter(Boolean);

/** The repository a remote address names on github.com, or null. */
export function remoteRepo(address: string): string | null {
  const m = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])(.+)$/i.exec(address.trim());
  return m ? parseRepo(m[1]) : null;
}

export interface Checkout {
  root: string;
  head: string;
  branch: string | null;
  clean: boolean;
  /** Remote name → repository on github.com. */
  remotes: Map<string, string>;
}

/** Null when `dir` is not in a git checkout with a commit. */
export async function checkout(dir: string, signal?: AbortSignal): Promise<Checkout | null> {
  try {
    const root = realpathSync((await must(dir, ["rev-parse", "--show-toplevel"], signal)).trim());
    const head = (await must(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
    const branch = (await git(root, ["symbolic-ref", "--short", "-q", "HEAD"], signal)).out.trim() || null;
    const remotes = new Map<string, string>();
    for (const line of lines(await must(root, ["remote", "-v"], signal))) {
      const [name, address, kind] = line.split(/\s+/);
      const repo = kind === "(fetch)" ? remoteRepo(address ?? "") : null;
      if (repo) remotes.set(name, repo);
    }
    // An operation in progress (merge, rebase, pick) is somebody's unfinished work even when no file differs.
    let busy = false;
    for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"])
      busy ||= (await git(root, ["rev-parse", "-q", "--verify", ref], signal)).code === 0;
    return { root, head, branch, remotes, clean: !busy && !(await must(root, ["status", "--porcelain", "--untracked-files=all"], signal)).trim() };
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/** A merge this command left open, with all that is needed to undo exactly it. */
export interface OpenMerge {
  sha: string;
  files: string[];
  print: string;
  /** Files in conflict without a marker (deleted on one side, binary), as the merge left them. */
  bare: Map<string, string>;
}
export type MergeStart =
  | { state: "conflict"; merge: OpenMerge }
  /** The merge works here: nothing to repair, and the checkout is as it was. */
  | { state: "clean" }
  /** Files git ignores here stand where the base branch has its own: a merge would overwrite them. */
  | { state: "in_the_way"; files: string[] }
  | { state: "unavailable" }
  /** The merge could not be undone by this command. */
  | { state: "open" };

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** What stands at a path: its raw bytes and mode, or where a link points. */
function standing(root: string, file: string): string {
  const path = join(root, file);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return `link:${readlinkSync(path)}`;
    if (!stat.isFile()) return "other";
    return `file:${stat.mode}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  } catch (error) {
    if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return "absent";
    throw error;
  }
}

const unmerged = async (root: string) => [...new Set(lines(await must(root, ["diff", "--name-only", "--diff-filter=U", "-z"]), "\0"))];
const merging = async (root: string) => (await git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).out.trim() || null;

/** What the merge left in the checkout; anything a person or the agent changes gives another value. */
async function fingerprint(root: string): Promise<string> {
  const hash = createHash("sha256").update(await must(root, ["status", "--porcelain=v2", "--untracked-files=all", "-z"]));
  // The bytes themselves: git's own diff says nothing about a binary file in conflict.
  const touched = new Set([...lines(await must(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]), "\0"), ...await unmerged(root),
    ...lines(await must(root, ["ls-files", "--others", "--exclude-standard", "-z"]), "\0")]);
  for (const file of [...touched].sort()) hash.update(JSON.stringify([file, standing(root, file)]));
  return hash.digest("hex");
}

/** Runs to its end: in its own process group a Ctrl-C at the terminal cannot stop git in the middle of a write. */
const write = (cwd: string, args: string[]) => new Promise<number>((resolve, reject) => {
  const child = spawn("git", [...SAFE, ...args], { cwd, env: gitEnv(), stdio: "ignore", detached: true });
  child.once("error", reject);
  child.once("close", code => resolve(code ?? 1));
});

/** Undo the open merge of `sha`. True only when the checkout is as it was. */
async function undo(root: string, head: string, sha: string): Promise<boolean> {
  if (await merging(root) === sha) await write(root, ["merge", "--abort"]);
  const now = await checkout(root);
  return now?.clean === true && now.head === head;
}

/** Merge the exact base commit into this checkout without a commit. The caller checked that the tree is clean. */
export async function startMerge(at: Checkout, base: { repo: string; ref: string; sha: string }, signal: AbortSignal): Promise<MergeStart> {
  const { root, head } = at;
  const { sha } = base;
  const has = async () => (await git(root, ["cat-file", "-e", `${sha}^{commit}`], signal)).code === 0;
  if (!await has()) {
    const remote = [...at.remotes].find(([, repo]) => repo.toLowerCase() === base.repo.toLowerCase())?.[0];
    if (!remote || base.ref.startsWith("-") || remote.startsWith("-")) return { state: "unavailable" };
    await git(root, ["fetch", "--no-tags", "--no-recurse-submodules", remote, `refs/heads/${base.ref}`], signal);
    if (!await has()) return { state: "unavailable" };
  }
  // The tree is clean, so whatever stands where the base branch adds a file is ignored by git, and git would overwrite it.
  const added = lines(await must(root, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", head, sha], signal), "\0");
  const files = added.filter(file => {
    try { lstatSync(join(root, file)); return true; }
    catch (error) { return codeOf(error) !== "ENOENT"; }
  });
  if (files.length) return { state: "in_the_way", files };
  signal.throwIfAborted();
  const code = await write(root, ["merge", "--no-commit", "--no-ff", "--no-edit", "--no-squash", "--no-autostash", sha]);
  try {
    const conflicts = await unmerged(root);
    if (conflicts.length && await merging(root) === sha) {
      const bare = new Map<string, string>();
      for (const file of conflicts) if (!marked(root, file)) bare.set(file, standing(root, file));
      return { state: "conflict", merge: { sha, files: conflicts, bare, print: await fingerprint(root) } };
    }
  } catch { return { state: await undo(root, head, sha) ? "unavailable" : "open" }; }
  if (!await undo(root, head, sha)) return { state: "open" };
  return { state: code === 0 ? "clean" : "unavailable" };
}

/** Undo the merge only while the checkout is exactly as the merge left it. False: something changed, so it stays. */
export async function abandonMerge(at: Pick<Checkout, "root" | "head">, merge: OpenMerge): Promise<boolean> {
  if (await merging(at.root) !== merge.sha || await fingerprint(at.root) !== merge.print) return false;
  return undo(at.root, at.head, merge.sha);
}

/** Null: there is no such file to read. */
function marked(root: string, file: string): boolean | null {
  try { return /^(?:<{7}|>{7}|\|{7})(?: |\r?$)/m.test(readFileSync(join(root, file), "utf8")); }
  catch { return null; }
}

/** Files of the conflict that still hold a marker, are gone, or never had a marker and are as the merge left them. */
export function unresolved(root: string, merge: OpenMerge): string[] {
  return merge.files.filter(file => marked(root, file) !== false || merge.bare.get(file) === standing(root, file));
}
