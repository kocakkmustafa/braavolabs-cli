import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseRepo } from "./github";

/**
 * The few git calls of `braavo repair`, all in the checkout the user named.
 * Nothing here pushes, commits, switches a branch or touches another worktree.
 * The only change is a merge of the base branch INTO the pull request's own
 * checkout, never committed, and started only from a clean tree.
 */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "rerere.enabled=false", "-c", "submodule.recurse=false"];

export function git(cwd: string, args: string[], signal?: AbortSignal): Promise<{ code: number; out: string }> {
  // A repository named by the environment would not be the one in `cwd`.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k) || k === "GIT_SSH_COMMAND" || k === "GIT_SSH"));
  return new Promise((resolve, reject) => execFile("git", [...SAFE, ...args],
    { cwd, signal, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } },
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
    return { root, head, branch, remotes, clean: !busy && !(await must(root, ["status", "--porcelain"], signal)).trim() };
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

export type MergeStart =
  | { state: "conflict"; files: string[]; print: string }
  /** The merge works here: nothing to repair, and the checkout is as it was. */
  | { state: "clean" }
  | { state: "unavailable" };

/** What the merge left in the checkout; anything a person or the agent changes gives another value. */
async function fingerprint(root: string): Promise<string> {
  return createHash("sha256").update(await must(root, ["status", "--porcelain=v2", "-z"])).update("\0")
    .update(await must(root, ["diff", "--binary", "--no-ext-diff", "--no-textconv"])).digest("hex");
}
const unmerged = async (root: string) => lines(await must(root, ["diff", "--name-only", "--diff-filter=U", "-z"]), "\0");

/** Merge the exact base commit into this checkout without a commit. The caller checked that the tree is clean. */
export async function startMerge(at: Checkout, base: { repo: string; ref: string; sha: string }, signal: AbortSignal): Promise<MergeStart> {
  const { root } = at;
  const has = async () => (await git(root, ["cat-file", "-e", `${base.sha}^{commit}`], signal)).code === 0;
  if (!await has()) {
    const remote = [...at.remotes].find(([, repo]) => repo.toLowerCase() === base.repo.toLowerCase())?.[0];
    if (!remote || base.ref.startsWith("-") || remote.startsWith("-")) return { state: "unavailable" };
    await git(root, ["fetch", "--no-tags", "--no-recurse-submodules", remote, `refs/heads/${base.ref}`], signal);
    if (!await has()) return { state: "unavailable" };
  }
  // Not cancelled half way: git finishes or undoes its own write.
  const merged = await git(root, ["merge", "--no-commit", "--no-ff", "--no-edit", base.sha]);
  const files = await unmerged(root);
  if (files.length) return { state: "conflict", files, print: await fingerprint(root) };
  await git(root, ["merge", "--abort"]);
  return { state: merged.code === 0 ? "clean" : "unavailable" };
}

/** Undo the merge only while the checkout is exactly as the merge left it. False: something changed, so it stays. */
export async function abandonMerge(root: string, print: string): Promise<boolean> {
  if (await fingerprint(root) !== print) return false;
  return (await git(root, ["merge", "--abort"])).code === 0;
}

/** Files of the conflict that still hold a marker or cannot be read as a file (deleted on one side). */
export function unresolved(root: string, files: string[]): string[] {
  return files.filter(file => {
    try { return /^(?:<{7}|>{7}|\|{7})(?: |$)/m.test(readFileSync(join(root, file), "utf8")); }
    catch { return true; }
  });
}
