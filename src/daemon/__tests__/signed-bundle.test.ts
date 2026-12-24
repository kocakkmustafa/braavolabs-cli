import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { signedBundleRows } from "../../forge/locale-signed-bundle";
import { appliedLines, openSignedBundle, readJsonFile, requestLines, signedBundlesEnabled, writeBundle } from "../signed-bundle";
import { MarketError, verifyPackage, verifyRevocations } from "../skill-market";
import { openCatalog } from "../skill-catalog";

const pair = generateKeyPairSync("ed25519"), stranger = generateKeyPairSync("ed25519");
const KEY = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const manifest = {
  schemaVersion: "2", name: "Example", description: null, version: "1.0.0", syntheticDataRef: null,
  agents: [{ handle: "agent-1", name: "Reporter", role: "writer", model: "local", maxTokens: 256, toolNames: ["memory_search"] }], pipelines: [],
  connectorRequests: [{ provider: "demo", scopes: ["items.read"] }], skillRequests: [{ name: "weekly", version: "1.2.0", permissions: ["files.read"] }], pluginRequests: [],
};
const seal = (over: object = {}, key: KeyObject = pair.privateKey) => {
  const signedBundle = JSON.stringify({ version: 1, kind: "micro-app-bundle", issuedAt: new Date().toISOString(), manifest, ...over });
  return { signedBundle, signature: sign(null, Buffer.from(signedBundle), key).toString("base64") };
};
const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "signed-bundle-")); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

it("opens a package that the registry signed and shows everything it asks for", () => {
  const opened = openSignedBundle(seal(), KEY);
  expect(opened).toMatchObject({ name: "Example", version: "1.0.0" });
  expect(requestLines(opened.report)).toEqual([
    "The package asks for:", "  Skill weekly@1.2.0: files.read", "  Connection demo: items.read", "  Agent agent-1: memory_search",
  ]);
});

it("refuses every package that is not exactly what the registry signed", () => {
  const good = seal();
  const bad: Array<[string, unknown, string?]> = [
    ["changed text", { ...good, signedBundle: good.signedBundle.replace("items.read", "items.write") }],
    ["another signer", seal({}, stranger.privateKey)],
    ["another key in this build", good, stranger.publicKey.export({ type: "spki", format: "der" }).toString("base64")],
    ["no key in this build", good, ""],
    ["another kind", seal({ kind: "skill-catalog" })],
    ["a date in the future", seal({ issuedAt: new Date(Date.now() + 3_600_000).toISOString() })],
    ["the old format", seal({ manifest: { ...manifest, schemaVersion: "1", skillRequests: undefined, pluginRequests: undefined } })],
    ["an unknown field", seal({ manifest: { ...manifest, authorized: true } })],
    ["the bare manifest", manifest], ["nothing", null], ["an extra field", { ...good, trusted: true }],
  ];
  for (const [what, value, key = KEY] of bad) expect(() => openSignedBundle(value, key), what).toThrow(MarketError);
});

it("is never read as something else that the same key signs", () => {
  const { signedBundle: text, signature } = seal();
  expect(() => verifyPackage({ name: "Example", version: "1.0.0", sha256: "", bundle: "", signedManifest: text, signature } as never, { name: "Example" }, KEY)).toThrow(MarketError);
  expect(() => verifyRevocations({ issuedAt: new Date().toISOString(), entries: [], signedList: text, signature } as never, KEY)).toThrow();
  expect(() => openCatalog({ signedCatalog: text, signature }, [], KEY)).toThrow(MarketError);
});

it("reads small regular files only and never writes over one", () => {
  const dir = temp(), file = join(dir, "package.json"), link = join(dir, "link.json");
  const bundle = seal();
  writeBundle(file, bundle);
  expect(openSignedBundle(readJsonFile(file), KEY).name).toBe("Example");
  expect(() => writeBundle(file, seal())).toThrow();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(bundle);
  if (process.platform !== "win32") { symlinkSync(file, link); expect(() => readJsonFile(link)).toThrow(); expect(() => writeBundle(link, bundle)).toThrow(); }
  expect(() => readJsonFile(dir)).toThrow();
  writeFileSync(join(dir, "big.json"), " ".repeat(1024 * 1024 + 1));
  expect(() => readJsonFile(join(dir, "big.json"))).toThrow();
  expect(existsSync(join(dir, "none"))).toBe(false);
});

it("says what is left to do after an apply, without control characters", () => {
  expect(appliedLines({ companyId: "c1", slug: "x", status: "DRAFT", skills: [{ name: "weekly", version: "1.2.0" }], unboundConnectors: [{ provider: "demo\u001b[2J", scopes: ["items.read"] }] })).toEqual([
    "Created as draft company c1. Every step waits for your approval, and its jobs stay off until you turn them on.",
    "Still to install: weekly@1.2.0", "Not connected: demo�[2J (items.read)",
  ]);
  expect(() => appliedLines({ companyId: "c1", status: "ACTIVE", skills: [], unboundConnectors: [] })).toThrow();
});

it("is off by default, and every text keeps its placeholders in 14 languages", () => {
  expect(signedBundlesEnabled({})).toBe(false);
  expect(signedBundlesEnabled({ BRAAVO_SIGNED_BUNDLES: "true" })).toBe(false);
  expect(signedBundlesEnabled({ BRAAVO_SIGNED_BUNDLES: "1" })).toBe(true);
  for (const row of signedBundleRows) {
    expect(row).toHaveLength(14);
    for (const text of row) expect(text.match(/\{\d\}/g)?.sort() ?? [], row[0]).toEqual(row[0].match(/\{\d\}/g)?.sort() ?? []);
  }
});
