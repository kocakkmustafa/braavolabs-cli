import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { decideTurn, monthLimits, type CompanyBudget, type RepairSpendPolicy, type SpendLimit } from "./repair-spend";
import { pullKey } from "./repair-state";
import { pinDirectory } from "./turn-rewind";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * What the customer's repair rounds have cost on this computer. One database in
 * one shared folder, so a second checkpoint folder (or a second checkout) of the
 * same pull request continues the same count. Counters per charge: the pull
 * request (for its whole life) and the UTC month of each platform limit. Spend is counted
 * with or without a budget and is never refunded. Ids are stored hashed.
 */
export function repairLedger(folder: string, root: string, pull: string) {
  const scope = "pull:" + digest(pullKey(pull));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const dir = realpathSync(folder);
  const rel = relative(root, dir);
  if (rel !== ".." && !rel.startsWith(".." + sep)) throw new Error("Repair spend must be outside the checkout");
  const checkDir = pinDirectory(dir);
  const path = join(dir, "repair-spend-v1.sqlite");
  const marker = join(dir, "repair-spend-v1.identity");
  const mine = (stat: { uid: number | bigint; mode: number | bigint }) =>
    (process.getuid === undefined || Number(stat.uid) === process.getuid()) && (process.platform === "win32" || (Number(stat.mode) & 0o022) === 0);
  if (!mine(statSync(dir))) throw new Error("Unsafe repair spend");
  // The marker says a counter exists: a missing or replaced one is refused, not started again from zero.
  if (existsSync(marker) && !existsSync(path)) throw new Error("Repair spend changed");
  try { closeSync(openSync(path, "wx", 0o600)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const identity = () => {
    checkDir();
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !mine(stat) || realpathSync(path) !== path) throw new Error("Unsafe repair spend");
    return stat.dev + "/" + stat.ino;
  };
  const pinned = identity();
  // Across sessions only the file number: a device number can change with a restart.
  const mark = pinned.split("/")[1];
  /** Appears complete or not at all, so a crash cannot leave an empty marker. */
  const writeMarker = () => {
    const draft = `${marker}.${randomUUID()}`;
    try {
      writeFileSync(draft, mark, { flag: "wx", mode: 0o600 });
      linkSync(draft, marker);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || readFileSync(marker, "utf8") !== mark) throw e;
    } finally { rmSync(draft, { force: true }); }
  };

  const transact = <T>(work: (db: DatabaseSync) => T): T => {
    if (identity() !== pinned) throw new Error("Repair spend changed");
    const db = new DatabaseSync(path, { timeout: 5000 });
    try {
      db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      try {
        const known = existsSync(marker);
        if (known && readFileSync(marker, "utf8") !== mark) throw new Error("Repair spend changed");
        if (known && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='spend'").get()) throw new Error("Repair spend changed");
        db.exec(`CREATE TABLE IF NOT EXISTS spend (
          scope TEXT PRIMARY KEY, budget INTEGER, micro INTEGER NOT NULL DEFAULT 0 CHECK(micro>=0),
          unpriced INTEGER NOT NULL DEFAULT 0 CHECK(unpriced>=0)
        ) STRICT`);
        if (!known) {
          if (db.prepare("SELECT 1 FROM spend").get()) throw new Error("Repair spend changed");
          db.exec("COMMIT; BEGIN IMMEDIATE");
          writeMarker();
        }
        const result = work(db);
        db.exec("COMMIT");
        return result;
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch { /* the first error matters */ }
        throw e;
      }
    } finally { db.close(); }
  };
  const row = (db: DatabaseSync, key: string) => {
    db.prepare("INSERT INTO spend(scope) VALUES (?) ON CONFLICT DO NOTHING").run(key);
    return db.prepare("SELECT budget, micro, unpriced FROM spend WHERE scope=?").get(key) as { budget: number | null; micro: number; unpriced: number };
  };
  const monthKey = (key: string, month: string) => "month:" + digest(key + "\0" + month);

  return {
    /**
     * Decide one turn against every limit and, with `charge`, record its hold in
     * the same transaction. The pull request budget only narrows here; `instead`
     * asks what the answer would be with another one and never charges.
     */
    turn(policy: RepairSpendPolicy, hold: number | null, company: CompanyBudget | null, charge: boolean, instead?: number) {
      return transact(db => {
        row(db, scope);
        if (policy.budgetMicroUsd != null) {
          db.prepare("UPDATE spend SET budget=min(coalesce(budget, $b), $b) WHERE scope=$s").run({ b: policy.budgetMicroUsd, s: scope });
        }
        const own = row(db, scope);
        const limits: SpendLimit[] = [{ limit: instead ?? own.budget, spent: own.micro, unpriced: own.unpriced }];
        const keys = [scope];
        if (company) for (const line of monthLimits(company)) {
          const key = monthKey(line.key, company.month);
          const month = row(db, key);
          // What was reported is in the platform's sum already. More reported than counted here (a new counter) takes nothing off.
          limits.push({ limit: line.limitMicroUsd, spent: line.spentMicroUsd + Math.max(0, month.micro - (line.reportedMicroUsd ?? 0)), unpriced: month.unpriced });
          keys.push(key);
        }
        const decision = decideTurn(policy, hold, limits);
        if (decision.ok && charge && instead === undefined) {
          for (const key of keys) {
            db.prepare("UPDATE spend SET micro=micro+?, unpriced=unpriced+? WHERE scope=?").run(decision.hold ?? 0, decision.hold === null ? 1 : 0, key);
          }
        }
        return { ...decision, budget: own.budget, spent: own.micro };
      });
    },
    /** After a turn: cost above its hold is added; null means the cost is unknown. A cheaper turn is not refunded. */
    settle(extra: number | null, company: CompanyBudget | null) {
      if (extra !== null && extra <= 0) return;
      transact(db => {
        for (const key of [scope, ...(company ? monthLimits(company).map(line => monthKey(line.key, company.month)) : [])]) {
          row(db, key);
          db.prepare("UPDATE spend SET micro=micro+?, unpriced=unpriced+? WHERE scope=?").run(extra ?? 0, extra === null ? 1 : 0, key);
        }
      });
    },
    /** The user approved exactly this change; a budget that moved meanwhile stays as it is. */
    raise(from: number, to: number) {
      return transact(db => to > from && db.prepare("UPDATE spend SET budget=? WHERE scope=? AND budget=?").run(to, scope, from).changes === 1);
    },
  };
}
