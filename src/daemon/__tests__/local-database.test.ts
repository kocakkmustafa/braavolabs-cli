/** DGR-02: what this version would do with a local database, and the table that says so. Invented data only. */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DaemonStore, inspectDatabase, MIGRATIONS } from "../store";
import { checkLocalDatabase, humanDoctorCheck, runDoctor } from "../../forge/doctor";
import { catalogue, LOCALES, setLocale } from "../../forge/locale";
import { CONFIG_DIR } from "../../forge/config";
import { localDataRows } from "../../forge/locale-local-data";

vi.mock("../../forge/config", async importOriginal => {
  const actual = await importOriginal<typeof import("../../forge/config")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "braavo-local-database-"));
  return { ...actual, CONFIG_DIR: dir, CONFIG_PATH: join(dir, "config.json") };
});

const path = join(CONFIG_DIR, "braavo.db");
const clear = () => { for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { recursive: true, force: true }); };
beforeEach(clear);
afterEach(() => setLocale("en"));
afterAll(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));

function edit(sql: string) {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}
function madeAt(version: number) {
  edit("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (let i = 0; i < version; i++) edit(`${MIGRATIONS[i]};\nINSERT INTO schema_migrations VALUES (${i + 1}, 'old')`);
}
const versions = () => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get()?.n; } finally { db.close(); }
};

it("reports no database without creating one", async () => {
  expect(inspectDatabase(path)).toEqual({ state: "none" });
  expect((await checkLocalDatabase()).status).toBe("ok");
  expect(existsSync(path)).toBe(false);
});

it("treats an empty file like no database and leaves it empty", () => {
  writeFileSync(path, "");
  expect(inspectDatabase(path)).toEqual({ state: "none" });
  expect(statSync(path).size).toBe(0);
});

it("reports the upgrade a published 1.1.0 database gets, without doing it", async () => {
  madeAt(11);
  const before = readFileSync(path);
  expect(inspectDatabase(path)).toEqual({ state: "upgrade", from: 11 });
  const check = await checkLocalDatabase();
  expect(check.status).toBe("warn");
  expect(check.detail).toContain(`schema 11; the next daemon start upgrades it to ${MIGRATIONS.length}`);
  expect(check.detail).toContain(path);
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(versions()).toBe(11);
});

it("reads a current database, also while the daemon holds it open", () => {
  const store = new DaemonStore(path);
  try { expect(inspectDatabase(path)).toEqual({ state: "current", from: MIGRATIONS.length }); }
  finally { store.close(); }
  expect(inspectDatabase(path)).toEqual({ state: "current", from: MIGRATIONS.length });
});

it("leaves the files of a daemon that ended without closing them as they are", () => {
  const store = new DaemonStore(path);
  store.createCompany({ name: "invented company" });
  const left = [path, `${path}-wal`].map(file => [file, readFileSync(file)] as const);
  store.close();
  for (const [file, bytes] of left) writeFileSync(file, bytes);
  expect(inspectDatabase(path)).toEqual({ state: "current", from: MIGRATIONS.length });
  for (const [file, bytes] of left) expect(readFileSync(file).equals(bytes)).toBe(true);
});

it.each([
  ["newer", () => { new DaemonStore(path).close(); edit(`INSERT INTO schema_migrations VALUES (${MIGRATIONS.length + 1}, 'later')`); }],
  ["unrecognised", () => { new DaemonStore(path).close(); edit("DROP TABLE daemon_state"); }],
  ["unrecognised", () => edit("CREATE TABLE other (id TEXT)")],
  ["unrecognised", () => { new DaemonStore(path).close(); edit("DELETE FROM schema_migrations WHERE version = 5"); }],
  // The tables of schema 16 under a history with a step left out.
  ["unrecognised", () => { madeAt(16); edit("UPDATE schema_migrations SET version = 17 WHERE version = 16"); }],
  ["unrecognised", () => writeFileSync(path, "not a database, ".repeat(100))],
] as const)("names a %s file plainly, as the store refuses it", async (state, make) => {
  make();
  const before = readFileSync(path);
  expect(inspectDatabase(path)).toEqual({ state });
  const check = await checkLocalDatabase();
  expect(check.status).toBe("fail");
  expect(check.detail).toContain(path);
  expect(check.detail).toContain("Keep the file");
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(() => new DaemonStore(path)).toThrow();
});

it("warns, without refusing, when the file cannot be opened", async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(path);
  expect(inspectDatabase(path)).toMatchObject({ state: "unreadable" });
  expect((await checkLocalDatabase()).status).toBe("warn");
});

it("is part of doctor and speaks every language", async () => {
  madeAt(11);
  const checks = await runDoctor({ apiUrl: "https://braavolabs.com/api/v1" }, (async () => ({ ok: true, status: 200 })) as never);
  const check = checks.find(item => item.name === "local database")!;
  expect(check.status).toBe("warn");
  setLocale("tr");
  expect(humanDoctorCheck(check).name).toBe("yerel veritabanı");
  expect(humanDoctorCheck(check).detail).toContain(path);
  for (const row of localDataRows) {
    expect(row).toHaveLength(LOCALES.length);
    const places = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort().join();
    for (const locale of LOCALES) expect(places(catalogue[locale][row[0]]!)).toBe(places(row[0]));
  }
});

/** The real `daemon` case of braavo.ts, up to the point where it would start a process. */
async function daemonStart() {
  const source = ts.createSourceFile("braavo.ts", readFileSync(join(process.cwd(), "src", "braavo.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  let found: ts.CaseClause | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression) && node.expression.text === "daemon") found = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  const code = ts.transpileModule(`async function actual(){${found!.statements.map(node => node.getText(source)).join("\n")}}\nactual;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const die = vi.fn((message: string) => { throw new Error(`died: ${message}`); });
  const actual = runInNewContext(code, {
    daemonPaths: () => ({ dir: CONFIG_DIR, db: path }), require: () => ({ version: "0.0.0" }), positionals: ["start"],
    runningDaemon: () => null, flags: {}, die, checkLocalDatabase, humanDoctorCheck,
  }) as () => Promise<void>;
  await actual().catch(() => undefined); // an accepted database goes on to imports this context does not have
  return die;
}

it("stops `daemon start` on a refused database and says why", async () => {
  new DaemonStore(path).close();
  edit(`INSERT INTO schema_migrations VALUES (${MIGRATIONS.length + 1}, 'later')`);
  expect(await daemonStart()).toHaveBeenCalledWith(expect.stringContaining("written by a newer version"));
});

it("lets `daemon start` go on with a database it can upgrade", async () => {
  madeAt(11);
  expect(await daemonStart()).not.toHaveBeenCalled();
});

// The steps of the published 1.1.0 package: a database it made opened with these (tried 2027-01-01).
it("keeps the published schema steps as they were released", () => {
  expect(createHash("sha256").update(JSON.stringify(MIGRATIONS.slice(0, 11))).digest("hex")).toBe("324989768a3a9e300a6672fc01a69b9e694b7e72bad7418668151afbf34d99b3");
});

it("has a line in docs/compatibility.md for every schema step", () => {
  const text = readFileSync(join(process.cwd(), "docs", "compatibility.md"), "utf8");
  const steps = [...text.matchAll(/^\| (\d+) \| \S.*\|$/gm)].map(match => Number(match[1]));
  expect(steps).toEqual(MIGRATIONS.map((_, i) => i + 1));
  expect(text).toContain(`| Next release | ${MIGRATIONS.length} |`);
});
