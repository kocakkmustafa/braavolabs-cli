import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { realPath } from "./real-place";
import { insideRoot } from "./coder";
import { accountRun, compareAccounts } from "./run-accounting";
import { rootIdentity, textDigest } from "./turn-rewind";

type Effect = { base: string | null; final: string; current: boolean };
const refuse = (): never => { throw new Error("Invalid comparison"); };
const separate = (a: string, b: string) => {
  const rel = relative(a, b);
  return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
};

function readText(path: string, max: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max || realPath(path) !== path) refuse();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) refuse();
    const bytes = readFileSync(fd);
    const text = bytes.toString("utf8");
    if (bytes.length !== stat.size || !Buffer.from(text).equals(bytes) || text.includes("\0")) refuse();
    return text;
  } finally { closeSync(fd); }
}

function journal(path: string) {
  const text = readText(path, 8_000_000);
  if (!text.endsWith("\n")) refuse();
  return text;
}

function matches(root: string, path: string, hash: string) {
  const target = insideRoot(root, path);
  if (!lstatSync(target, { throwIfNoEntry: false })) return false;
  return textDigest(readText(target, 1_000_000)) === hash;
}

function inspect(folder: string, id: string, root: string) {
  const identity = rootIdentity(root);
  const log = join(folder, id + ".jsonl");
  const text = journal(log);
  const lines = text.slice(0, -1).split("\n");
  if (lines.length > 1000) refuse();
  const files = new Map<string, Effect>();
  for (const line of lines) {
    const { root: recorded, identity: original, path, before, writtenHash } = JSON.parse(line);
    if (recorded !== root || original !== identity || typeof path !== "string" ||
        typeof writtenHash !== "string" || !/^[a-f0-9]{64}$/.test(writtenHash) ||
        (before !== null && typeof before !== "string") ||
        relative(root, insideRoot(root, path)) !== path || isAbsolute(path)) refuse();
    const base = before === null ? null : textDigest(before);
    const prior = files.get(path);
    if (prior && prior.final !== base) refuse();
    files.set(path, { base: prior ? prior.base : base, final: writtenHash, current: false });
  }
  const counts = { created: 0, modified: 0, unchanged: 0, unverified: 0, costMicroUsd: null };
  for (const [path, effect] of files) {
    effect.current = matches(root, path, effect.final);
    if (!effect.current) counts.unverified++;
    else if (effect.base === effect.final) counts.unchanged++;
    else if (effect.base === null) counts.created++;
    else counts.modified++;
  }
  return { files, counts, check() {
    if (rootIdentity(root) !== identity || journal(log) !== text) refuse();
    for (const [path, effect] of files) {
      if (effect.current && !matches(root, path, effect.final)) refuse();
    }
  } };
}

// Compare recorded text effects only. Neither a cost receipt nor a task/model
// binding exists in the local undo journal. Never publish paths, bytes or hashes.
// Optional `accounting` carries the two run-account.v1 records (task, model and settled
// cost per call); `proven` only when both equal the platform's stored reports. Without it
// the result is unchanged and cost stays unverified.
export function compareRuns(dir: string, a: string, leftDir: string, b: string, rightDir: string,
    accounting?: { left: unknown; right: unknown; proven?: boolean }) {
  if (![a, b].every(id => /^[a-zA-Z0-9_-]{1,80}$/.test(id)) || a === b || !leftDir.trim() || !rightDir.trim()) refuse();
  const folder = realPath(dir);
  const left = realPath(leftDir);
  const right = realPath(rightDir);
  if (!lstatSync(dir).isDirectory() || !separate(left, right) || !separate(right, left) ||
      !separate(left, folder) || !separate(right, folder) || !separate(folder, left) || !separate(folder, right) || rootIdentity(left) === rootIdentity(right)) refuse();
  const first = inspect(folder, a, left);
  const second = inspect(folder, b, right);
  const shared = { same: 0, different: 0, differentBase: 0, unverified: 0 };
  for (const [path, x] of first.files) {
    const y = second.files.get(path);
    if (!y) continue;
    if (!x.current || !y.current) shared.unverified++;
    else if (x.base !== y.base) shared.differentBase++;
    else if (x.final === y.final) shared.same++;
    else shared.different++;
  }
  first.check();
  second.check();
  const base = { scope: "checkpointed_text", verification: "unverified", left: first.counts, right: second.counts, shared } as const;
  if (!accounting) return base;
  return { ...base, accounting: compareAccounts(accountRun(accounting.left, a), accountRun(accounting.right, b), accounting.proven === true) };
}
