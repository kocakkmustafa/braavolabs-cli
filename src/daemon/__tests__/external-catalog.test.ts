import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { importCatalog, readCatalog } from "../external-catalog";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const plugin = { name: "demo", version: "1.0.0", description: "private", trust: "verified", hooks: ["private"], source: "./demo" };
function fixture(items: unknown[], source = "claude") {
  const root = mkdtempSync(join(tmpdir(), "catalog-"));
  roots.push(root);
  const folder = join(root, source === "claude" ? ".claude-plugin" : ".agents/plugins");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "marketplace.json");
  writeFileSync(file, JSON.stringify({ name: "sample", owner: { name: "private" }, plugins: items, trust: "official" }));
  const store = join(root, "store");
  return { root, store, file };
}

it.each(["claude", "codex"])("keeps only inert %s metadata outside installed skills", source => {
  const item = source === "claude" ? plugin : { ...plugin, source: { source: "local", path: "./plugins/demo" } };
  const { root, store } = fixture([item], source);
  const report = importCatalog(root, store, source);
  expect(report).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/), source, catalog: "sample",
    trust: "external-unverified", plugins: [{ name: "demo", version: "1.0.0" }] });
  expect(importCatalog(root, store, source)).toEqual(report);
  expect(readCatalog(store, report.id)).toEqual(report);
  expect(existsSync(join(store, "skills"))).toBe(false);
  const saved = join(store, "external-catalogs", report.id + ".json");
  expect(readFileSync(saved, "utf8")).not.toMatch(/private|official|hooks|path/);
  writeFileSync(saved, "\uFEFF" + readFileSync(saved, "utf8"));
  expect(() => readCatalog(store, report.id)).toThrow();
  writeFileSync(saved, '{"trust":"official"}');
  expect(() => readCatalog(store, report.id)).toThrow();
  expect(() => importCatalog(root, store, source)).toThrow();
  expect(readFileSync(saved, "utf8")).toBe('{"trust":"official"}');
});

it.each([
  [null], [[plugin, plugin]], [[{ ...plugin, name: "../evil" }]], [[{ ...plugin, name: "demo\\u001b" }]],
  [[{ ...plugin, version: "secret" }]], [[{ name: "missing-source" }]], [Array(501).fill(plugin)],
])("rejects malformed or ambiguous inventories before writing", items => {
  const { root, store } = fixture(items as unknown[]);
  expect(() => importCatalog(root, store, "claude")).toThrow();
  expect(existsSync(store)).toBe(false);
});

it("rejects linked sources and storage, and never interprets an ID as a path", () => {
  const { root, store, file } = fixture([plugin]);
  const other = fixture([plugin]);
  symlinkSync(other.root, store, "junction");
  expect(() => importCatalog(root, store, "claude")).toThrow();
  expect(() => readCatalog(store, "../outside")).toThrow();
  expect(existsSync(join(other.root, "external-catalogs"))).toBe(false);
  rmSync(file);
  symlinkSync(other.file, file);
  expect(() => importCatalog(root, other.store, "claude")).toThrow();
  expect(existsSync(other.store)).toBe(false);
});
