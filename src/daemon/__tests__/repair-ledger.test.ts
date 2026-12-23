import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, linkSync, readdirSync, truncateSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { repairLedger } from "../repair-ledger";
import type { CompanyBudget, RepairSpendPolicy } from "../repair-spend";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "pr-spend-"))); dirs.push(path); return path; };
const customer: RepairSpendPolicy = { route: "customer" };
const FILE = "repair-spend-v1.sqlite";
/** Lets a plain node child load the repo's extensionless TypeScript imports. */
const RESOLVE = "data:text/javascript," + encodeURIComponent(`import { registerHooks } from "node:module";
registerHooks({ resolve: (s, c, next) => { try { return next(s, c); } catch (e) { if (s.startsWith(".")) return next(s + ".ts", c); throw e; } } });`);

it("lets open sessions of different pull requests share the company month and never overspend it", () => {
  const dir = temp(), root = temp();
  const month: CompanyBudget = { companyId: "c1", month: "2026-12", limitMicroUsd: 250, spentMicroUsd: 0 };
  const one = repairLedger(dir, root, "org/one#1"), two = repairLedger(dir, root, "org/one#2");
  expect(one.turn(customer, 100, month, true).ok).toBe(true);
  expect(two.turn(customer, 100, month, true).ok).toBe(true);
  expect(one.turn(customer, 100, month, true)).toMatchObject({ ok: false, reason: "budget_used", spent: 100 });
  expect(two.turn(customer, 100, { ...month, companyId: "c2" }, true).ok).toBe(true);
});

it("a decision without charge records nothing, a refused turn is not charged", () => {
  const ledger = repairLedger(temp(), temp(), "org/one#1");
  ledger.turn(customer, 100, null, false);
  ledger.turn({ ...customer, budgetMicroUsd: 50 }, 100, null, true);
  expect(ledger.turn(customer, 10, null, false)).toMatchObject({ ok: true, budget: 50, spent: 0 });
});

it("settles overrun and unknown cost on both counters, and never refunds", () => {
  const dir = temp(), root = temp();
  const month: CompanyBudget = { companyId: "c1", month: "2026-12", limitMicroUsd: 1000, spentMicroUsd: 0 };
  const one = repairLedger(dir, root, "org/one#1"), two = repairLedger(dir, root, "org/one#2");
  one.turn(customer, 100, month, true);
  one.settle(-50, month);
  one.settle(850, month);
  expect(two.turn(customer, 51, month, false)).toMatchObject({ ok: false, reason: "budget_used" });
  expect(two.turn(customer, 50, month, false)).toMatchObject({ ok: true });
  one.settle(null, month);
  expect(two.turn(customer, 1, month, false)).toMatchObject({ ok: false, reason: "price_unknown" });
});

it("a raise applies only to the budget the user saw", () => {
  const ledger = repairLedger(temp(), temp(), "org/one#1");
  ledger.turn({ ...customer, budgetMicroUsd: 100 }, 1, null, false);
  expect(ledger.raise(90, 200)).toBe(false);
  expect(ledger.raise(100, 100)).toBe(false);
  expect(ledger.raise(100, 200)).toBe(true);
  expect(ledger.turn(customer, 1, null, false).budget).toBe(200);
});

it("stores no repository or company name and keeps the file private", () => {
  const dir = temp();
  repairLedger(dir, temp(), "secretorg/one#1").turn(customer, 1, { companyId: "secretcompany", month: "2026-12", limitMicroUsd: null, spentMicroUsd: 0 }, true);
  const bytes = readFileSync(join(dir, FILE)).toString("latin1");
  expect(bytes).not.toContain("secretorg");
  expect(bytes).not.toContain("secretcompany");
  expect(statSync(join(dir, FILE)).mode & 0o077).toBe(0);
});

it("refuses a folder inside the checkout, also through a link", () => {
  const root = temp(), out = temp();
  expect(() => repairLedger(join(root, "spend"), root, "org/one#1")).toThrow("outside the checkout");
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(out, "link"));
  expect(() => repairLedger(join(out, "link"), root, "org/one#1")).toThrow("outside the checkout");
});

it("refuses a linked or replaced counter file instead of starting from zero", () => {
  const linked = temp(), other = temp();
  writeFileSync(join(other, "x"), "");
  symlinkSync(join(other, "x"), join(linked, FILE));
  expect(() => repairLedger(linked, temp(), "org/one#1")).toThrow("Unsafe repair spend");
  const hard = temp();
  linkSync(join(other, "x"), join(hard, FILE));
  expect(() => repairLedger(hard, temp(), "org/one#1")).toThrow("Unsafe repair spend");
  const dir = temp();
  const ledger = repairLedger(dir, temp(), "org/one#1");
  ledger.turn(customer, 1, null, true);
  renameSync(join(dir, FILE), join(dir, "old"));
  writeFileSync(join(dir, FILE), "");
  expect(() => ledger.turn(customer, 1, null, true)).toThrow("Repair spend changed");
});

it("refuses a deleted, swapped or emptied counter in a later session", () => {
  const root = temp();
  const used = () => { const dir = temp(); repairLedger(dir, root, "org/one#1").turn(customer, 1, null, true); return dir; };
  const open = (dir: string) => () => repairLedger(dir, root, "org/one#1").turn(customer, 1, null, true);
  const kept = used();
  expect(open(kept)).not.toThrow();
  expect(readdirSync(kept).sort()).toEqual(["repair-spend-v1.identity", FILE]);
  expect(readFileSync(join(kept, "repair-spend-v1.identity"), "utf8")).toBe(String(statSync(join(kept, FILE)).ino));
  const deleted = used();
  rmSync(join(deleted, FILE));
  expect(open(deleted)).toThrow("Repair spend changed");
  const swapped = used();
  renameSync(join(swapped, FILE), join(swapped, "old"));
  writeFileSync(join(swapped, FILE), "", { mode: 0o600 });
  expect(open(swapped)).toThrow("Repair spend changed");
  const emptied = used();
  truncateSync(join(emptied, FILE));
  expect(open(emptied)).toThrow("Repair spend changed");
});

it.skipIf(process.platform === "win32")("refuses a folder or counter others may write", () => {
  const dir = temp(), root = temp();
  repairLedger(dir, root, "org/one#1");
  chmodSync(join(dir, FILE), 0o666);
  expect(() => repairLedger(dir, root, "org/one#1")).toThrow("Unsafe repair spend");
  chmodSync(join(dir, FILE), 0o600);
  chmodSync(dir, 0o777);
  expect(() => repairLedger(dir, root, "org/one#1")).toThrow("Unsafe repair spend");
});

it("separate processes never spend the same remaining budget", async () => {
  const dir = temp(), root = temp();
  repairLedger(dir, root, "org/one#1").turn(customer, 1, null, false);
  const script = `import { repairLedger } from ${JSON.stringify(join(__dirname, "../repair-ledger.ts"))};
    const l = repairLedger(${JSON.stringify(dir)}, ${JSON.stringify(root)}, "org/one#" + process.argv[1]);
    let n = 0; for (let i = 0; i < 40; i++) if (l.turn({ route: "customer" }, 1, { companyId: "c", month: "2026-12", limitMicroUsd: 50, spentMicroUsd: 0 }, true).ok) n++;
    console.log(n);`;
  const runs = await Promise.all([1, 2, 3].map(n => promisify(execFile)(process.execPath, ["--import", RESOLVE, "--input-type=module-typescript", "-e", script, String(n)])));
  expect(runs.reduce((sum, r) => sum + Number(r.stdout), 0)).toBe(50);
}, 30_000);

it("enforces every monthly limit with its own counter and takes off only what was reported and counted here", () => {
  const dir = temp(), root = temp();
  const ledger = repairLedger(dir, root, "org/one#1");
  const month = (tenant: number, reported = 0, companyId = "c1"): CompanyBudget => ({ companyId, month: "2026-12", limitMicroUsd: null, spentMicroUsd: 0,
    others: [{ key: "tenant:t1", limitMicroUsd: 300, spentMicroUsd: tenant, reportedMicroUsd: reported }] });
  expect(ledger.turn(customer, 100, month(0), true).ok).toBe(true);
  expect(ledger.turn(customer, 100, month(0, 0, "c2"), true).ok).toBe(true); // another company, the same tenant
  expect(ledger.turn(customer, 101, month(0), false)).toMatchObject({ ok: false, reason: "budget_used" });
  // 150 of the 200 are in the platform's 150 already: 150 + 50 are used.
  expect(ledger.turn(customer, 100, month(150, 150), false).ok).toBe(true);
  expect(ledger.turn(customer, 101, month(150, 150), false).ok).toBe(false);
  // More reported than counted here never lowers the platform's own sum.
  expect(ledger.turn(customer, 100, month(201, 900), false).ok).toBe(false);
  ledger.settle(null, month(0));
  expect(ledger.turn(customer, 1, month(0), false)).toMatchObject({ ok: false, reason: "price_unknown" });
});
