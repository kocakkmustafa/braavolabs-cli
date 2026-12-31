import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { realPath } from "./real-place";
import { insideRoot, type FileChange } from "./coder";
import { currentText, pinDirectory, rootIdentity, textDigest } from "./turn-rewind";

import { completionKey, notifyCompletion, type CompletionAuthority } from "./code-completion";

const refuse = (): never => { throw new Error("Local coding session unavailable. Check its state, task, model and directory."); };

function snapshot(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1_000_000n) return refuse();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) refuse();
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    if (readSync(fd, bytes) !== Number(stat.size)) refuse();
    const text = bytes.subarray(0, -1).toString("utf8");
    if (!Buffer.from(text).equals(bytes.subarray(0, -1))) refuse();
    return { identity: stat.dev + "/" + stat.ino, text };
  } finally { closeSync(fd); }
}

export class SessionLocked extends Error {
  constructor(readonly status: "present" | "missing" | "unknown") { super("Local session locked"); }
}

// Diagnostic only. PIDs can be reused or namespaced. Neither a missing
// process nor the age of the marker can authorize removing it.
function diagnose(path: string, binding: string): SessionLocked {
  try {
    const before = snapshot(path);
    if (!before) return new SessionLocked("unknown");
    const { version, nonce, pid, scope } = JSON.parse(before.text);
    if (version !== 1 || typeof nonce !== "string" || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff ||
        scope !== textDigest(JSON.stringify([nonce, hostname(), pid, binding]))) return new SessionLocked("unknown");
    let status: "present" | "missing" = "present";
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return new SessionLocked("unknown");
      status = "missing";
    }
    const after = snapshot(path);
    if (after?.identity === before.identity && after.text === before.text) return new SessionLocked(status);
  } catch { /* Old, changing or unreadable markers remain locked. */ }
  return new SessionLocked("unknown");
}

// Only controlled exits release the exclusive marker. A killed writer may have
// edited files without recording them, so never steal or time out its lock.
export function codeSession(folder: string, project: string, id: string, task: string, model: string, resume: boolean,
  authority?: CompletionAuthority) {
  const key = authority && completionKey(authority);
  const root = realPath(project);
  const checkRoot = pinDirectory(root);
  const outside = (a: string, b: string) => {
    const rel = relative(a, b);
    return rel === ".." || rel.startsWith(".." + sep);
  };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !outside(root, folder) || !outside(folder, root)) refuse();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const base = realPath(folder);
  if (!outside(root, base) || !outside(base, root) || !lstatSync(folder).isDirectory()) refuse();
  const dir = join(base, "code-" + textDigest(id));
  if (!resume) mkdirSync(dir, { mode: 0o700 });
  const checkDir = pinDirectory(dir);
  const busy = join(dir, "busy");
  const state = join(dir, "state");
  const binding = textDigest(JSON.stringify([id, root, rootIdentity(root), task, model, ...(key ? [key] : [])]));
  const nonce = randomUUID();
  const owner = JSON.stringify({ version: 1, nonce, pid: process.pid,
    scope: textDigest(JSON.stringify([nonce, hostname(), process.pid, binding])) });
  try { writeFileSync(busy, owner, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw diagnose(busy, binding);
    throw error;
  }
  const owned = () => {
    checkDir();
    if (realPath(folder) !== base) refuse();
    if (snapshot(busy)?.text !== owner) refuse();
  };
  const release = () => { owned(); unlinkSync(busy); };
  let original: ReturnType<typeof snapshot>;
  const files = new Map<string, string>();
  let used = 0;
  const check = () => {
    owned();
    const current = snapshot(state);
    if (current?.identity !== original?.identity || current?.text !== original?.text) refuse();
    checkRoot();
    if (realPath(project) !== root) refuse();
    for (const [path, hash] of files) {
      const text = currentText(insideRoot(root, path));
      if (text === null || textDigest(text) !== hash) refuse();
    }
  };
  try {
    original = snapshot(state);
    if (resume !== Boolean(original)) refuse();
    if (original) {
      const saved = JSON.parse(original.text);
      if (saved.binding !== binding || saved.done !== false || !Number.isInteger(saved.used) ||
          saved.used < 0 || saved.used >= 25 || !Array.isArray(saved.files)) refuse();
      used = saved.used;
      for (const pair of saved.files) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
            typeof pair[1] !== "string" || !/^[a-f0-9]{64}$/.test(pair[1]) || files.has(pair[0])) refuse();
        files.set(pair[0], pair[1]);
      }
    }
    check();
  } catch { release(); refuse(); }
  return {
    remaining: 25 - used,
    check,
    turn() { check(); if (++used > 25) refuse(); },
    record(change: FileChange) { files.set(change.path, textDigest(change.after)); },
    finish(done: boolean) {
      check();
      const temp = join(dir, "next");
      writeFileSync(temp, JSON.stringify({ binding, used, done, files: [...files] }), { mode: 0o600, flag: "wx", flush: true });
      check();
      renameSync(temp, state);
      release();
      if (done === true && authority && key) return notifyCompletion(authority, key);
    },
  };
}
