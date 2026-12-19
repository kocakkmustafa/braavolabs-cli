import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { DaemonStore, MIGRATIONS } from "../store";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "schema-"));
  roots.push(dir);
  const path = join(dir, "data.db");
  const store = new DaemonStore(path);
  store.createCompany({ name: "private fixture" });
  store.close();
  return path;
}
function edit(path: string, sql: string) {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}
const previous = `DROP TABLE task_dispatch; ALTER TABLE memory_origin DROP COLUMN content_sha;
  ALTER TABLE approval DROP COLUMN summary;
  DELETE FROM schema_migrations WHERE version > 14;`;

it("upgrades v14 once and reports only version numbers", () => {
  const path = fixture();
  edit(path, previous);
  const store = new DaemonStore(path);
  try {
    expect(store.migrationReport).toEqual({ from: 14, to: 17, applied: [15, 16, 17] });
    expect(store.db.prepare("SELECT name FROM company").get()?.name).toBe("private fixture");
  } finally { store.close(); }
  const again = new DaemonStore(path);
  try { expect(again.migrationReport).toEqual({ from: 17, to: 17, applied: [] }); }
  finally { again.close(); }
});

it.each(["INSERT INTO schema_migrations VALUES(18,'future')", "DELETE FROM schema_migrations WHERE version=5",
  "DROP TABLE schema_migrations", "DROP TABLE schema_migrations; CREATE VIEW schema_migrations AS SELECT 1 AS version", "ALTER TABLE approval DROP COLUMN summary", "DROP TABLE daemon_state"])(
  "rejects incompatible history or structure before changing journal mode: %s", sql => {
    const path = fixture();
    edit(path, "PRAGMA journal_mode=DELETE;" + sql);
    expect(() => new DaemonStore(path)).toThrow(/schema/i);
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
      expect(db.prepare("SELECT name FROM company").get()?.name).toBe("private fixture");
    } finally { db.close(); }
  });

it("rolls back the full batch and releases the database on failure", () => {
  const path = fixture();
  edit(path, previous);
  let calls = 0;
  expect(() => new DaemonStore(path, () => {
    if (++calls === 2) throw new Error("private fixture");
    return "time";
  })).toThrow(/schema/i);
  const db = new DatabaseSync(path);
  try {
    expect(db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v).toBe(14);
    expect(db.prepare("PRAGMA table_info(approval)").all().map(r => r.name)).not.toContain("summary");
  } finally { db.close(); }
  new DaemonStore(path).close();
});

it.each(MIGRATIONS.map((_, i) => i + 1))("opens historical schema v%i from append-only DDL", version => {
  const path = fixture();
  rmSync(path);
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (let i = 0; i < version; i++) {
      db.exec(MIGRATIONS[i]);
      db.prepare("INSERT INTO schema_migrations VALUES (?, 'old')").run(i + 1);
    }
  } finally { db.close(); }
  const store = new DaemonStore(path);
  try {
    expect(store.migrationReport.from).toBe(version);
    expect(store.schemaVersion()).toBe(MIGRATIONS.length);
  } finally { store.close(); }
});
