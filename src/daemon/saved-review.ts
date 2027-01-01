import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { outside, realPath } from "./real-place";
import { reviewRestore } from "./restore-review";
import { insideRoot, type FileChange } from "./coder";
import { currentText, openToOthers, pinDirectory, rootIdentity, textDigest } from "./turn-rewind";

const conflict = (): never => { throw new Error("Review history or files changed. Reopen and inspect the session."); };
const message = z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string() });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const history = z.strictObject({
  revision: z.uuid(), messages: z.array(message),
  edits: z.array(z.strictObject({ path: z.string(), before: z.string().nullable(), after: hash, fileId: z.string(), boundary: z.int().nonnegative() })),
});
const record = z.strictObject({
  binding: hash, model: hash, active: history,
  pending: z.strictObject({ path: z.string(), from: hash.nullable(), to: hash.nullable(), fromId: z.string().nullable(), toId: z.string().nullable(), next: history }).nullable(),
});
type State = z.infer<typeof record>;
const digest = (s: string | null) => s === null ? null : textDigest(s);

function fileId(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.birthtimeNs].join("/") : null;
}

function sync(path: string) {
  if (process.platform === "win32") return; // a folder cannot be opened for sync there
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Stage outside the checkout. Refuse cross-device writes instead of copying
// non-atomically. Creation uses a no-clobber link.
function swap(temp: string, path: string, before: string | null, after: string | null, check: () => void,
  prepare: (toId: string | null) => void) {
  const parent = dirname(path);
  const pin = pinDirectory(parent);
  const original = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (original) accessSync(path, constants.W_OK);
  const guard = () => {
    check();
    pin();
    const now = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (now?.ino !== original?.ino || now?.dev !== original?.dev || now?.ctimeNs !== original?.ctimeNs ||
        currentText(path) !== before) conflict();
  };
  guard();
  if (after === null) { prepare(null); guard(); unlinkSync(path); }
  else {
    const fd = openSync(temp, "wx", 0o600);
    const created = fstatSync(fd, { bigint: true });
    const ownsTemp = () => {
      const stat = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
      return stat?.dev === created.dev && stat.ino === created.ino;
    };
    try {
      writeFileSync(fd, after);
      if (original) fchmodSync(fd, Number(original.mode & 0o777n));
      fsyncSync(fd);
      if (!ownsTemp() || currentText(temp) !== after) conflict();
      prepare(fileId(temp) ?? conflict());
      guard();
      if (original) renameSync(temp, path);
      else linkSync(temp, path);
    } finally {
      try { if (ownsTemp()) unlinkSync(temp); } finally { closeSync(fd); }
    }
    sync(dirname(temp));
  }
  sync(parent);
}

// A separate process-owned mutex releases on exit. The durable database
// commits the intent before changing bytes and the dialogue after the swap.
export function savedReview(config: string, project: string, id: string, create: boolean, model?: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || (create && !model)) conflict();
  const root = realPath(project);
  const checkRoot = pinDirectory(root);
  const folder = join(config, "reviews");
  const beside = (a: string, b: string) => outside(a, b) && relative(a, b) !== "..";
  if (!beside(root, folder) || !beside(config, root)) conflict();
  if (lstatSync(config, { throwIfNoEntry: false }) && !lstatSync(config).isDirectory()) conflict();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const dir = realPath(folder);
  if (!beside(root, dir) || !beside(realPath(config), root) || !lstatSync(folder).isDirectory()) conflict();
  if (openToOthers(lstatSync(dir).mode)) conflict();
  const pin = pinDirectory(dir);
  const scope = textDigest(id);
  const binding = textDigest(JSON.stringify([scope, root, rootIdentity(root)]));
  function file(name: string) {
    const path = join(dir, name);
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    const identity = () => {
      const s = lstatSync(path, { bigint: true });
      if (!s.isFile() || s.nlink !== 1n || realPath(path) !== path || openToOthers(s.mode)) conflict();
      return s.dev + "/" + s.ino;
    };
    const first = identity();
    return { path, check() { if (identity() !== first) conflict(); } };
  }
  const lock = file("writer.sqlite");
  const mutex = new DatabaseSync(lock.path);
  let db: DatabaseSync | undefined;
  const close = () => { try { db?.close(); } finally { mutex.close(); } };
  try {
    mutex.exec("BEGIN IMMEDIATE");
    const storage = file("history.sqlite");
    const sql = db = new DatabaseSync(storage.path);
    sql.exec(`PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS reviews(scope TEXT PRIMARY KEY, data TEXT NOT NULL, checksum TEXT NOT NULL) STRICT`);
    const load = () => {
      checkRoot(); pin(); lock.check(); storage.check();
      if (realPath(project) !== root || realPath(folder) !== dir) conflict();
      return sql.prepare("SELECT data,checksum FROM reviews WHERE scope=?").get(scope) as
        { data: string; checksum: string } | undefined;
    };
    if (create) {
      const data = JSON.stringify({ binding, model: textDigest(model!), active: { revision: randomUUID(), messages: [], edits: [] }, pending: null });
      sql.prepare("INSERT INTO reviews VALUES (?,?,?)").run(scope, data, textDigest(data));
    }
    let stored = load() ?? conflict();
    if (textDigest(stored.data) !== stored.checksum) conflict();
    let state: State = record.parse(JSON.parse(stored.data));
    if (state.binding !== binding || (model !== undefined && state.model !== textDigest(model))) conflict();
    const guard = () => {
      const current = load();
      if (current?.data !== stored.data || current.checksum !== stored.checksum) conflict();
    };
    const save = (next: State) => {
      guard();
      const data = JSON.stringify(next);
      // Always leave room for both sides of the next rewind, even after
      // later turns have appended more dialogue to a nearly full session.
      if (Buffer.byteLength(data) > 32_000_000 ||
          Buffer.byteLength(JSON.stringify(next.pending?.next ?? next.active)) > 15_000_000) conflict();
      const checksum = textDigest(data);
      if (sql.prepare("UPDATE reviews SET data=?,checksum=? WHERE scope=? AND data=? AND checksum=?")
        .run(data, checksum, scope, stored.data, stored.checksum).changes !== 1) conflict();
      stored = { data, checksum };
      state = next;
    };
    const target = (path: string) => {
      const abs = insideRoot(root, path);
      if (!path || relative(root, abs) !== path) conflict();
      return abs;
    };
    const check = (active = state.active) => {
      guard();
      const heads = new Map<string, typeof active.edits[number]>();
      for (const edit of active.edits) {
        if (edit.boundary > active.messages.length ||
            (heads.has(edit.path) && heads.get(edit.path)?.after !== digest(edit.before))) conflict();
        heads.set(edit.path, edit);
      }
      for (const [path, edit] of heads) {
        const abs = target(path);
        if (fileId(abs) !== edit.fileId || digest(currentText(abs)) !== edit.after) conflict();
      }
    };
    const stage = (revision: string) => join(dir, ".braavo-review-" + revision);
    const settle = () => {
      const p = state.pending;
      if (!p) return check();
      guard();
      const path = join(root, p.path);
      if (relative(root, path) !== p.path || realPath(dirname(path)) !== dirname(path)) conflict();
      const temp = stage(p.next.revision);
      const leftover = lstatSync(temp, { throwIfNoEntry: false, bigint: true });
      if (leftover) {
        // A killed create can leave the private staging name linked to the
        // published file. Remove only our private alias, never the target.
        const file = lstatSync(path, { throwIfNoEntry: false, bigint: true });
        if (fileId(temp) !== p.toId) conflict();
        if (p.from === null && leftover.isFile() && leftover.nlink === 2n &&
            file?.dev === leftover.dev && file.ino === leftover.ino) unlinkSync(temp);
        else if (leftover.nlink === 1n && digest(currentText(temp)) === p.to) unlinkSync(temp);
        else conflict();
      }
      const actual = digest(currentText(target(p.path)));
      if (actual !== p.to && actual !== p.from) conflict();
      if (fileId(path) !== (actual === p.to ? p.toId : p.fromId)) conflict();
      const active = actual === p.to ? p.next : state.active;
      check(active);
      save({ ...state, active, pending: null });
    };
    settle();
    const change = (path: string, before: string | null, after: string | null, next: State["active"]) => {
      check();
      if (after === before || (after !== null && (after.includes("\0") || Buffer.byteLength(after) > 1_000_000 ||
          Buffer.from(after).toString() !== after))) conflict();
      const abs = target(path);
      if (currentText(abs) !== before || lstatSync(dirname(abs)).dev !== lstatSync(dir).dev ||
          lstatSync(stage(next.revision), { throwIfNoEntry: false })) conflict();
      const fromId = fileId(abs);
      swap(stage(next.revision), abs, before, after, () => check(), toId => {
        const updated = structuredClone(next);
        const head = [...updated.edits].reverse().find(edit => edit.path === path);
        if (head) head.fileId = toId ?? conflict();
        save({ ...state, pending: { path, from: digest(before), to: digest(after), fromId, toId, next: updated } });
      });
      settle();
      if (state.active.revision !== next.revision) conflict();
    };
    const rewind = (revision: string, live: boolean, reply?: string) => {
      const { edits, messages } = state.active;
      const edit = edits.at(-1) ?? conflict();
      if (revision !== state.active.revision) conflict();
      const current = currentText(target(edit.path));
      if (digest(current) !== edit.after) conflict();
      // A live turn already has a human decision on this exact diff.
      if (!live) reviewRestore(root, revision, [{ path: edit.path, current, before: edit.before }], reply);
      change(edit.path, current, edit.before, {
        revision: randomUUID(), edits: edits.slice(0, -1), messages: messages.slice(0, edit.boundary),
      });
    };
    return {
      close, check, rewind: (revision: string, reply?: string) => rewind(revision, false, reply),
      view() { check(); return structuredClone({ revision: state.active.revision, messages: state.active.messages, edits: state.active.edits.length }); },
      append(role: "user" | "assistant", content: string) {
        check();
        if (!content) return;
        const active = state.active;
        save({ ...state, active: { ...active, revision: randomUUID(), messages: [...active.messages, { role, content }] } });
      },
      apply(edit: FileChange, text: string) {
        const { edits, messages } = state.active;
        const revision = randomUUID();
        change(edit.path, edit.before, edit.after, { revision,
          edits: [...edits, { path: edit.path, before: edit.before, after: textDigest(edit.after), fileId: "", boundary: messages.length }],
          messages: text ? [...messages, { role: "assistant", content: text }] : messages,
        });
        return (decision: "keep" | "rewind") => decision === "keep" ? check() : rewind(revision, true);
      },
    };
  } catch (error) { close(); throw error; }
}
