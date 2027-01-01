import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { realPath } from "./real-place";
import { parseRepo } from "./github";
import { startProgram } from "../forge/program";

/**
 * The few git calls of `braavo repair`, all in the checkout the user named.
 * Nothing here pushes, commits, switches a branch or touches another worktree.
 * The only change is a merge of the base branch INTO the pull request's own
 * checkout, never committed, and started only from a clean tree.
 */
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "rerere.enabled=false", "-c", "submodule.recurse=false"];

/** git starts no merge without a name, though this one is never committed: the name is written nowhere. */
const NOBODY = ["-c", "user.name=braavo", "-c", "user.email=braavo@example.invalid"];

/** A repository named by the environment would not be the one the command runs in. */
const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/.test(k) || k === "GIT_SSH_COMMAND" || k === "GIT_SSH")),
  GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });

/**
 * With a signal it can be stopped: by that, by a Ctrl-C at the terminal or after two minutes.
 * Without one it runs to its end, in its own process group: a Ctrl-C must not cut a merge, its undo
 * or the look at what they left. A code of -1 says something killed it.
 * `encoding` "latin1" hands on every byte as it is.
 */
export function git(cwd: string, args: string[], signal?: AbortSignal, encoding: BufferEncoding = "utf8"): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = startProgram("git", [...SAFE, ...args], { cwd, env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      ...(signal ? { signal, timeout: 120_000 } : { detached: true }) });
    const out: Buffer[] = [];
    let size = 0;
    child.stdout!.on("data", (chunk: Buffer) => {
      if ((size += chunk.length) <= 64 * 1024 * 1024) out.push(chunk);
      else { child.kill(); reject(new Error(`git ${args[0]} said too much`)); }
    });
    child.once("error", reject);
    child.once("close", code => {
      if (signal && code === null) reject(signal.reason ?? new Error(`git ${args[0]} was stopped`));
      else resolve({ code: code ?? -1, out: Buffer.concat(out).toString(encoding) });
    });
  });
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
    const root = realPath((await must(dir, ["rev-parse", "--show-toplevel"], signal)).trim());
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
  /** Files whose attributes ask for markers shorter than the usual seven signs. */
  short: Map<string, number>;
}
export type MergeStart =
  | { state: "conflict"; merge: OpenMerge }
  /** The merge works here: nothing to repair, and the checkout is as it was. */
  | { state: "clean" }
  /** Files git ignores here stand where the base branch has its own: a merge would overwrite them. */
  | { state: "in_the_way"; files: string[] }
  | { state: "unavailable" }
  /** The checkout is not as it was and was left alone: the merge could not be undone, or somebody works here. */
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

/**
 * Nothing stands at a path, nor a file where one of its folders would go. Windows gives one answer (ENOENT) for both, so the folders
 * are looked at as well.
 */
export function isFree(root: string, file: string, stat = { at: lstatSync as (path: string) => unknown, folder: (path: string) => statSync(path).isDirectory() }): boolean {
  try { stat.at(join(root, file)); return false; }
  catch (error) { if (codeOf(error) !== "ENOENT") return false; }
  for (let up = dirname(file); up !== "."; up = dirname(up)) {
    try { return stat.folder(join(root, up)); }
    catch (error) { if (codeOf(error) !== "ENOENT") return false; }
  }
  return true;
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

const asBefore = (now: Checkout | null, head: string) => now?.clean === true && now.head === head;

/** Undo the open merge of `sha`. True only when the checkout is as it was. */
async function undo(root: string, head: string, sha: string): Promise<boolean> {
  try {
    if (await merging(root) === sha) await git(root, ["merge", "--abort"]);
    return asBefore(await checkout(root), head);
  } catch { return false; }
}

async function shortMarkers(root: string, files: string[]): Promise<Map<string, number>> {
  const said = (await must(root, ["check-attr", "-z", "conflict-marker-size", "--", ...files])).split("\0");
  const found = new Map<string, number>();
  for (let i = 0; i + 2 < said.length; i += 3) {
    const size = Number.parseInt(said[i + 2], 10);
    if (size > 0 && size < 7) found.set(said[i], size);
  }
  return found;
}

/** Merge the exact base commit into this checkout without a commit. Starts only from a clean tree at `at.head`. */
export async function startMerge(at: Checkout, base: { repo: string; ref: string; sha: string }, signal: AbortSignal): Promise<MergeStart> {
  const { root, head } = at;
  const { sha } = base;
  const has = async () => (await git(root, ["cat-file", "-e", `${sha}^{commit}`], signal)).code === 0;
  if (!await has()) {
    const remote = [...at.remotes].find(([, repo]) => repo.toLowerCase() === base.repo.toLowerCase())?.[0];
    if (!remote || base.ref.startsWith("-") || remote.startsWith("-")) return { state: "unavailable" };
    try { await git(root, ["fetch", "--no-tags", "--no-recurse-submodules", remote, `refs/heads/${base.ref}`], signal); }
    catch (error) { if (signal.aborted) throw error; return { state: "unavailable" }; }
    if (!await has()) return { state: "unavailable" };
  }
  // The tree is clean, so whatever stands where the base branch adds a file is ignored by git, and git would overwrite it.
  const added = lines(await must(root, ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", head, sha], signal), "\0");
  // A file the pull request took out and the base branch did not touch stays out: the merge does not write it.
  const common = await git(root, ["merge-base", "--all", head, sha], signal);
  // No common commit, for example in a shallow clone: git would refuse this merge.
  if (common.code !== 0) return { state: "unavailable" };
  const bases = lines(common.out);
  const written = bases.length === 1 ? new Set(lines(await must(root, ["diff", "--name-only", "--no-renames", "-z", bases[0], sha], signal), "\0")) : null;
  const files = added.filter(file => {
    if (written && !written.has(file)) return false;
    return !isFree(root, file);
  });
  if (files.length) return { state: "in_the_way", files };
  // A fetch can take long, and somebody may have begun something here meanwhile.
  if (!asBefore(await checkout(root, signal), head)) return { state: "open" };
  signal.throwIfAborted();
  // Without directory renames: they would write a file of the base branch to a path nobody looked at above.
  const { code } = await git(root, [...NOBODY, "-c", "merge.directoryRenames=false", "merge", "--no-commit", "--no-ff", "--no-edit", "--no-squash", "--no-autostash", sha]);
  // Any other code: git refused or was killed. What stands here may then be a person's own merge, so it is not touched.
  if (code !== 0 && code !== 1) return { state: asBefore(await checkout(root), head) ? "unavailable" : "open" };
  try {
    const conflicts = await unmerged(root);
    if (code === 1 && conflicts.length && await merging(root) === sha) {
      const short = await shortMarkers(root, conflicts);
      const bare = new Map<string, string>();
      for (const file of conflicts) if (!marked(root, file, short.get(file))) bare.set(file, standing(root, file));
      return { state: "conflict", merge: { sha, files: conflicts, bare, short, print: await fingerprint(root) } };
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
function marked(root: string, file: string, size = 7): boolean | null {
  try { return new RegExp(`^(?:<{${size},}|>{${size},}|\\|{${size},})(?: |\\r?$)`, "m").test(readFileSync(join(root, file), "utf8")); }
  catch { return null; }
}

/** Files of the conflict that still hold a marker, are gone, or never had a marker and are as the merge left them. */
export function unresolved(root: string, merge: OpenMerge): string[] {
  return merge.files.filter(file => marked(root, file, merge.short.get(file)) !== false || merge.bare.get(file) === standing(root, file));
}
