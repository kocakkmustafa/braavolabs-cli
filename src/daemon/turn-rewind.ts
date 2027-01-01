import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { outside, realPath } from "./real-place";
import type { FileChange } from "./coder";

const conflict = () => new Error("File or checkpoint changed. Stopped without continuing the turn.");

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || realPath(path) !== path)) throw conflict();
  return stat;
}

function privateText(path: string) {
  const stat = regular(path);
  if (!stat) return null;
  if (stat.size > 256) throw conflict();
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// The shared last pointer is a convenience for sequential jobs. Never expose
// a truncated ID to another process or use it to authorize session rewind.
function publishLast(path: string, id: string) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, id, { mode: 0o600, flag: "wx" });
  try { renameSync(temp, path); }
  catch (error) { unlinkSync(temp); throw error; }
}

/** Check the exact bytes again after each interactive decision. No directory
 * creation inside the project, link traversal, lossy UTF-8 or binary rollback. */
export function currentText(path: string) {
  if (realPath(dirname(path)) !== dirname(path)) throw conflict();
  const stat = regular(path);
  if (!stat) return null;
  if (stat.size > 1_000_000) throw conflict();
  const bytes = readFileSync(path);
  const text = bytes.toString("utf8");
  if (text.includes("\0") || !bytes.equals(Buffer.from(text))) throw conflict();
  return text;
}

export function replace(path: string, expected: string | null, next: string | null) {
  if (currentText(path) !== expected) throw conflict();
  if (next === null) { unlinkSync(path); return; }
  if (expected === null) { writeFileSync(path, next, { flag: "wx" }); return; }
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const actual = regular(path);
    if (!actual || stat.ino !== actual.ino || stat.dev !== actual.dev || stat.size !== Buffer.byteLength(expected)
      || !readFileSync(fd).equals(Buffer.from(expected))) throw conflict();
    const bytes = Buffer.from(next);
    let offset = 0;
    while (offset < bytes.length) {
      const count = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw conflict();
      offset += count;
    }
    ftruncateSync(fd, bytes.length);
  } finally { closeSync(fd); }
}

export function rootIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realPath(path) !== path) throw conflict();
  return stat.dev + "/" + stat.ino;
}

/** Windows has no bits for others: Node shows 0o666 for every file there, and the access list of the person's own folder decides. */
export const openToOthers = (mode: number | bigint) => process.platform !== "win32" && (Number(mode) & 0o077) !== 0;

export function textDigest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function pinDirectory(path: string) {
  const first = rootIdentity(path);
  return () => {
    if (rootIdentity(path) !== first) throw conflict();
  };
}

/** A single write per reviewed turn keeps file and conversation rewind paired.
 * Retain the normal session log for accepted writes and crash recovery. */
export function turnJournal(root: string, dir: string, id: string) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw conflict();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = realPath(dir);
  if (!outside(root, folder) || relative(root, folder) === ".." || !lstatSync(dir).isDirectory()) throw conflict();
  const file = join(folder, id + ".jsonl");
  const last = join(folder, "last");
  const checkRoot = pinDirectory(root);
  const checkFolder = pinDirectory(folder);
  let size = 0;
  let digest = createHash("sha256");
  let identity: ReturnType<typeof regular>;
  const checkLog = () => {
    checkRoot();
    checkFolder();
    if (realPath(dir) !== folder) throw conflict();
    const stat = regular(file);
    if (!size) { if (stat) throw conflict(); return; }
    if (!stat || stat.size !== size || stat.dev !== identity?.dev || stat.ino !== identity?.ino ||
        createHash("sha256").update(readFileSync(file)).digest("hex") !== digest.copy().digest("hex")) throw conflict();
  };
  checkLog();
  const apply = (change: FileChange) => {
    const { path, before, after } = change;
    checkLog();
    if (isAbsolute(path) || path.split(sep).some(p => !p || p === ".." || p === "." || p.toLowerCase() === ".git")) throw conflict();
    const target = join(root, path);
    if (currentText(target) !== before || after.includes("\0") || Buffer.from(after).toString() !== after) throw conflict();
    const previous = privateText(last);
    if (previous !== null && !/^[a-zA-Z0-9_-]{1,80}$/.test(previous)) throw conflict();
    const line = JSON.stringify({ root, path, before, identity: rootIdentity(root), writtenHash: textDigest(after) }) + "\n";
    const prior = size;
    const priorDigest = digest.copy();
    writeFileSync(file, line, { flag: size ? "a" : "wx", mode: 0o600 });
    digest.update(line);
    size += Buffer.byteLength(line);
    identity = regular(file);
    publishLast(last, id);
    const pop = () => {
      checkLog();

      if (prior === 0) unlinkSync(file);
      else {
        const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
        try { ftruncateSync(fd, prior); } finally { closeSync(fd); }
      }
      size = prior;
      digest = priorDigest;
      if (privateText(last) !== id) return;
      if (previous === null) unlinkSync(last);
      else publishLast(last, previous);
    };
    try { replace(target, before, after); }
    catch (error) {
      // Discard an unused snapshot only if the original bytes are still present.
      if (currentText(target) === before) pop();
      throw error;
    }
    const written = regular(target)!;
    return (decision: "keep" | "rewind" = "rewind") => {
      checkLog();
      const now = regular(target);
      if (!now || now.dev !== written.dev || now.ino !== written.ino || now.ctimeMs !== written.ctimeMs) throw conflict();
      if (decision === "keep") {
        if (currentText(target) !== after) throw conflict();
        return;
      }
      replace(target, after, before);
      pop();
    };
  };
  return { apply, checkRoot };
}

/** Keep is an explicit empty line. A typo must not advance the dialogue. */
export async function readTurnDecision(ask: () => Promise<string>): Promise<"keep" | "rewind"> {
  for (;;) {
    const answer = await ask();
    if (answer === "") return "keep";
    if (answer.trim() === "rewind") return "rewind";
  }
}
