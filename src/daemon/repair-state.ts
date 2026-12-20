import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pinDirectory } from "./turn-rewind";

export function pullKey(pull: string) {
  const match = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})#([1-9][0-9]*)$/i.exec(pull);
  if (!match || [".", ".."].includes(match[2]) || !Number.isSafeInteger(Number(match[3]))) {
    throw new Error("Invalid repair scope");
  }
  return pull.toLowerCase();
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function create(path: string) {
  try { closeSync(openSync(path, "wx", 0o600)); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; return false; }
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync(path) !== path) throw new Error("Unsafe repair state");
  return stat.dev + "/" + stat.ino;
}

// One writer per private checkpoint directory. A separate SQLite transaction
// holds only the mutex, so process exit releases it without refunding committed
// attempts. The budget database never holds a transaction across an await.
export function repairStore(folder: string, root: string, pull: string) {
  const scope = digest(pullKey(pull));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const dir = realpathSync(folder);
  const rel = relative(root, dir);
  if (rel !== ".." && !rel.startsWith(".." + sep)) throw new Error("Repair state must be outside the checkout");
  const checkDir = pinDirectory(dir);
  const lockPath = join(dir, "repair-lock.sqlite");
  const path = join(dir, "repair-v1.sqlite");
  const marker = join(dir, "repair-v1.identity");
  return () => {
    checkDir();
    const first = create(lockPath);
    const lockId = identity(lockPath);
    const lock = new DatabaseSync(lockPath);
    let db: DatabaseSync | undefined;
    const close = () => { try { db?.close(); } finally { lock.close(); } };
    try {
      try { lock.exec("BEGIN IMMEDIATE"); }
      catch (e) {
        if ((e as { errcode?: number }).errcode === 5) { close(); return; }
        throw e;
      }
      const fresh = first && create(path);
      if (first !== fresh) throw new Error("Incomplete repair state");
      const dataId = identity(path);
      const expected = lockId + ":" + dataId;
      const pin = () => {
        checkDir();
        identity(marker);
        if (identity(lockPath) !== lockId || identity(path) !== dataId ||
            lstatSync(path).size === 0 || readFileSync(marker, "utf8") !== expected)
          throw new Error("Repair state changed");
      };
      if (!fresh) pin();
      db = new DatabaseSync(path);
      const state = db;
      state.exec("PRAGMA synchronous=FULL");
      if (fresh) {
        state.exec(`BEGIN IMMEDIATE;
        CREATE TABLE limits (
          scope TEXT PRIMARY KEY, rounds INTEGER NOT NULL, turns INTEGER NOT NULL,
          used INTEGER NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND 100)
        ) STRICT;
        CREATE TABLE attempts (
          scope TEXT NOT NULL, head TEXT NOT NULL, event TEXT NOT NULL,
          PRIMARY KEY(scope,head), UNIQUE(scope,event)
        ) STRICT;
        COMMIT;`);
        writeFileSync(marker, expected, { flag: "wx", mode: 0o600 });
      }
      pin();
      state.exec(`CREATE TABLE IF NOT EXISTS spend (
        scope TEXT PRIMARY KEY, budget INTEGER, micro INTEGER NOT NULL DEFAULT 0 CHECK(micro>=0)
      ) STRICT`);
      return {
        close, pin,
        /** Customer budget only ever narrows; spent is never refunded. */
        spend(budget: number | null) {
          state.prepare(`INSERT INTO spend(scope, budget) VALUES (?, ?)
            ON CONFLICT(scope) DO UPDATE SET budget=CASE WHEN excluded.budget IS NULL THEN budget
              WHEN budget IS NULL THEN excluded.budget ELSE min(budget, excluded.budget) END`).run(scope, budget);
          const row = state.prepare("SELECT budget, micro FROM spend WHERE scope=?").get(scope) as { budget: number | null; micro: number };
          return { budget: row.budget, spent: row.micro };
        },
        /** Atomic: add the hold only while it fits the budget (null budget: always). */
        hold(amount: number, budget: number | null) {
          return state.prepare("UPDATE spend SET micro=micro+$a WHERE scope=$s AND ($b IS NULL OR micro+$a<=$b)")
            .run({ a: amount, s: scope, b: budget }).changes === 1;
        },
        /** Actual cost above the hold is added; a cheaper turn is not refunded. */
        overrun(amount: number) {
          if (amount > 0) state.prepare("UPDATE spend SET micro=micro+? WHERE scope=?").run(amount, scope);
        },
        counts() {
          return state.prepare(`SELECT used, (SELECT count(*) FROM attempts WHERE scope=?) AS attempts
            FROM limits WHERE scope=?`).get(scope, scope) as { used: number; attempts: number } | undefined;
        },
        load(rounds: number, turns: number) {
          state.prepare(`INSERT INTO limits(scope, rounds, turns) VALUES (?, ?, ?)
            ON CONFLICT(scope) DO UPDATE SET rounds=min(rounds,excluded.rounds), turns=min(turns,excluded.turns)`)
            .run(scope, rounds, turns);
          return state.prepare(`SELECT rounds, turns, used,
            (SELECT count(*) FROM attempts WHERE scope=?) AS attempts FROM limits WHERE scope=?`)
            .get(scope, scope) as { rounds: number; turns: number; used: number; attempts: number };
        },
        claim(head: string, event?: string) {
          return state.prepare("INSERT INTO attempts VALUES (?,?,?) ON CONFLICT DO NOTHING")
            .run(scope, digest(head), digest(event === undefined ? "head:" + head : "event:" + event)).changes === 1;
        },
        debit() {
          if (state.prepare("UPDATE limits SET used=used+1 WHERE scope=? AND used<turns").run(scope).changes !== 1)
            throw new Error("Repair turn unavailable");
        },
      };
    } catch (e) { close(); throw e; }
  };
}
