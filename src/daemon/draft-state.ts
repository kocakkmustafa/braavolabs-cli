import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { realPath } from "./real-place";
import { pinDirectory, rootIdentity, textDigest } from "./turn-rewind";
import type { DraftKind } from "./review-draft";

const refuse = (): never => { throw new Error("Local draft unavailable or superseded."); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Row = { kind: DraftKind; revision: string; phase: "pending" | "ready" | "cancelled"; digest: string | null };

export async function draftInput(input: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    if ((size += chunk.length) > 1_000_000) refuse();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || !text.trim()) refuse();
  return text;
}

// No text, decisions or remote identifiers. A local match is never a receipt.
// Each transition is one committed statement. Never hold a lock over inference.
export function draftState(config: string, project: string, name: string) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) refuse();
  const root = realPath(project);
  const scope = textDigest(JSON.stringify([root, name]));
  const identity = rootIdentity(root);
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const dir = realPath(config);
  const outside = (a: string, b: string) => relative(a, b).startsWith(".." + sep) || relative(a, b) === "..";
  if (!outside(root, dir) || !outside(dir, root) || !lstatSync(config).isDirectory()) refuse();
  const pin = pinDirectory(dir);
  const path = join(dir, "local-drafts-v1.sqlite");
  try { closeSync(openSync(path, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const check = () => {
    pin();
    if (realPath(config) !== dir || realPath(project) !== root || rootIdentity(root) !== identity) refuse();
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || realPath(path) !== path || (stat.mode & 0o077n)) refuse();
    return stat.dev + "/" + stat.ino;
  };
  const original = check();
  const db = new DatabaseSync(path);
  const guard = () => { if (check() !== original) refuse(); };
  try {
    guard();
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS drafts(
        scope TEXT PRIMARY KEY, identity TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('PLAN','SPEC')),
        revision TEXT NOT NULL UNIQUE, phase TEXT NOT NULL CHECK(phase IN ('pending','ready','cancelled')),
        digest TEXT, CHECK((phase='ready') = (digest IS NOT NULL))
      ) STRICT;`);
  } catch (error) { db.close(); throw error; }
  const read = () => {
    guard();
    const row = db.prepare("SELECT kind,revision,phase,digest FROM drafts WHERE scope=? AND identity=?")
      .get(scope, identity) as Row | undefined;
    if (!row || !uuid.test(row.revision) || !["PLAN", "SPEC"].includes(row.kind) ||
        !["pending", "ready", "cancelled"].includes(row.phase) ||
        (row.phase === "ready" ? !/^[a-f0-9]{64}$/.test(row.digest ?? "") : row.digest !== null)) return refuse();
    return { ...row, localOnly: true, authorized: false };
  };
  return {
    close: () => db.close(),
    read,
    begin(kind: DraftKind) {
      guard();
      const revision = randomUUID();
      db.prepare(`INSERT INTO drafts VALUES (?,?,?,?,'pending',NULL)
        ON CONFLICT(scope) DO UPDATE SET identity=excluded.identity, kind=excluded.kind,
          revision=excluded.revision, phase='pending', digest=NULL`).run(scope, identity, kind, revision);
      return revision;
    },
    finish(kind: DraftKind, revision: string, text: string) {
      guard();
      if (!text.trim() || Buffer.byteLength(text) > 1_000_000 || Buffer.from(text).toString("utf8") !== text) refuse();
      return db.prepare(`UPDATE drafts SET phase='ready', digest=? WHERE scope=? AND identity=?
        AND kind=? AND revision=? AND phase='pending'`).run(textDigest(text), scope, identity, kind, revision).changes === 1;
    },
    cancel(kind: DraftKind, revision: string) {
      guard();
      return db.prepare(`UPDATE drafts SET phase='cancelled', digest=NULL WHERE scope=? AND identity=?
        AND kind=? AND revision=? AND phase IN ('pending','ready')`).run(scope, identity, kind, revision).changes === 1;
    },
    match(kind: DraftKind, revision: string, text: string) {
      const row = read();
      if (row.phase !== "ready" || row.kind !== kind || row.revision !== revision ||
          Buffer.from(text).toString("utf8") !== text || row.digest !== textDigest(text)) refuse();
      return row;
    },
  };
}
