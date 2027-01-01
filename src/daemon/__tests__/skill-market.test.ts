import { checkCatalogSkill, localCatalog, openCatalog, previewCatalog, skillStoreEnabled } from "../skill-catalog";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { getLocale, LOCALES, setLocale } from "../../forge/locale";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, symlinkSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  declaredPermissions, installVerdicts, registryKey, builtinPin, loadKeyRotation, acceptKeyRotation, verifyRevocations, interruptedSkills, recoverInterrupted, applyRevocations, assertMarketAvailable, assertStoreOpen, cachedRevocations, releaseRevoked, gateSkillsAction, LOCK_FILE, SKILL_REGISTRY_PUBLIC_KEY, installed, installPackage, marketAvailable, MarketError, verifySignature, refreshRevocations, saveRevocations, syncKeyRotation, fetchKeyRotation, skillsUsage, verifyPackage,
  type RegistryPackage, type RevocationList,
} from "../skill-market";
import { SkillRegistry } from "../skills";

import { installAuthority, type InstallTarget } from "../skill-authority";
import { SKILL_REGISTRY_STANDBY_KEY } from "../skill-registry-pins";
let pinKey = "";
vi.mock("../skill-registry-key", () => ({ get SKILL_REGISTRY_PUBLIC_KEY() { return pinKey; } }));
let standbyPin = "";
vi.mock("../skill-registry-pins", async (orig) => ({ ...await orig<typeof import("../skill-registry-pins")>(), builtinPins: () => ({ active: pinKey, standby: standbyPin }) }));
vi.mock("../skill-authority", () => ({ installAuthority: vi.fn() }));

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const KEY = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** The registry's canonical JSON (sorted keys), as the platform signs it. */
const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);
const signed = (v: unknown) => { const text = canonical(v); return { text, signature: sign(null, Buffer.from(text), privateKey).toString("base64") }; };

function pkg(name = "weekly-report", version = "1.0.0", files = [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Weekly report.\npermissions: files.read\n---\n\nSummarise the week.\n` }, { path: "refs/template.md", content: "- item\n" }]): RegistryPackage {
  const bundle = JSON.stringify({ files, format: 1 });
  const m = signed({ name, version, sha256: sha(bundle), publisher: "acme", trust: "COMMUNITY", approvedAt: "2026-11-02T10:00:00.000Z", files: files.map(f => ({ path: f.path, size: Buffer.byteLength(f.content), sha256: sha(f.content) })) });
  return { name, version, sha256: sha(bundle), bundle, signedManifest: m.text, signature: m.signature };
}
const revocationList = (entries: Array<{ name: string; version: string; sha256: string; reason: string; revokedAt: string }>, issuedAt = new Date().toISOString()): RevocationList => {
  const s = signed({ version: 1, count: entries.length, issuedAt, entries });
  return { issuedAt, entries, signedList: s.text, signature: s.signature };
};

function synthetic({ operation, target, version, sha256, manifestHash, permissions }: InstallTarget, revocations = revocationList([])) {
  const current = {
    contract: "g28.v1", scope: { kind: "skill", target, version, permissions },
    principal: "alice", policyRevision: "1", operation, sha256, manifestHash,
    scan: "clean", scanRevision: "1", granted: true, revocationsHash: sha(revocations.signedList),
  };
  const approval = { id: "once", approved: true, expiresAt: Date.now() + 60000, decision: structuredClone(current) };
  const consume = vi.fn(async (_id: string) => false).mockResolvedValueOnce(true);
  return { current, approval, revocations, consume };
}

function trustedFixture() {
  beforeEach(() => {
    pinKey = KEY;
    vi.mocked(installAuthority).mockImplementation(async request => synthetic(request));
  });
  afterEach(() => {
    pinKey = "";
    vi.mocked(installAuthority).mockReset();
  });
}

describe("installation authority", () => {
  trustedFixture();
  const p = pkg();
  const verified = verifyPackage(p, p, KEY);
  const request = { operation: "install" as const, target: p.name, version: p.version,
    sha256: p.sha256, manifestHash: sha(p.signedManifest), permissions: ["files.read"] };
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "braavo-grant-")); });
  const write = () => installPackage(dir, verified, p);
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    { principal: "bob" }, { policyRevision: "2" }, { scan: "blocked" }, { scanRevision: "2" },
    { granted: false }, { operation: "recover" }, { sha256: sha("other") }, { manifestHash: sha("other") },
    { revocationsHash: sha("older") },
  ])("rejects changed current state %j", async change => {
    const issuer = synthetic(request);
    Object.assign(issuer.current, change);
    vi.mocked(installAuthority).mockResolvedValue(issuer);
    await expect(write()).rejects.toThrow(/authorization/);
    expect(issuer.consume).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([{ version: "2.0.0" }, { target: "other" }, { permissions: ["files.write"] }, { permissions: [] }])(
    "rejects scope drift %j", async change => {
      const issuer = synthetic(request);
      Object.assign(issuer.current.scope, change);
      vi.mocked(installAuthority).mockResolvedValue(issuer);
      await expect(write()).rejects.toThrow(/authorization/);
      expect(readdirSync(dir)).toEqual([]);
    });

  it("requires an issuer, explicit live approval and a valid signature even after preview", async () => {
    vi.mocked(installAuthority).mockResolvedValue(undefined);
    await expect(write()).rejects.toThrow(/authorization/);
    for (const change of [{ expiresAt: Date.now() }, { approved: false }, { id: "" }]) {
      const issuer = synthetic(request);
      Object.assign(issuer.approval, change);
      vi.mocked(installAuthority).mockResolvedValue(issuer);
      await expect(write()).rejects.toThrow(/authorization/);
    }
    for (const change of [{ signature: "" }, { bundle: p.bundle + " " }])
      await expect(installPackage(dir, verified, { ...p, ...change })).rejects.toThrow(/signature|hash/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("checks signed revocations at write time and never spends a revoked approval", async () => {
    const issuer = synthetic(request, revocationList([{ name: p.name, version: p.version, sha256: p.sha256,
      reason: "withdrawn", revokedAt: new Date().toISOString() }]));
    vi.mocked(installAuthority).mockResolvedValue(issuer);
    await expect(write()).rejects.toThrow(/revoked/);
    expect(issuer.consume).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("sends the signed permission line and refuses any other approved set, order included", async () => {
    const two = pkg(p.name, p.version, [{ path: "SKILL.md", content: `---\nname: ${p.name}\ndescription: x\npermissions: web.read, files.write\n---\nBody\n` }]);
    const put = () => installPackage(dir, verifyPackage(two, two, KEY), two);
    for (const permissions of [["web.read"], ["files.write", "web.read"], ["web.read", "files.write", "files.read"]]) {
      const consume = vi.fn(async () => true);
      vi.mocked(installAuthority).mockImplementation(async request => ({ ...synthetic({ ...request, permissions }), consume }));
      await expect(put()).rejects.toThrow(/authorization/);
      expect(consume).not.toHaveBeenCalled();
    }
    expect(readdirSync(dir)).toEqual([]);
    vi.mocked(installAuthority).mockImplementation(async request => synthetic(request));
    await put();
    expect(vi.mocked(installAuthority).mock.lastCall![0]).toEqual({ operation: "install", target: two.name, version: two.version,
      sha256: two.sha256, manifestHash: sha(two.signedManifest), permissions: ["web.read", "files.write"] });
  });

  it("never asks the issuer for a package without a permission line", async () => {
    vi.mocked(installAuthority).mockClear();
    const none = pkg(p.name, p.version, [{ path: "SKILL.md", content: `---\nname: ${p.name}\ndescription: x\n---\n` }]);
    await expect(installPackage(dir, verifyPackage(none, none, KEY), none)).rejects.toThrow(/permissions/);
    expect(installAuthority).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("writes nothing when the issuer or the consume call fails on the network", async () => {
    vi.mocked(installAuthority).mockRejectedValue(new TypeError("fetch failed"));
    await expect(write()).rejects.toThrow(/authorization/);
    vi.mocked(installAuthority).mockImplementation(async request => ({ ...synthetic(request), consume: async () => { throw new TypeError("closed"); } }));
    await expect(write()).rejects.toThrow(/authorization/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses when the installed copy is marked revoked while the issuer answers", async () => {
    await write();
    const lock = join(dir, p.name, LOCK_FILE);
    vi.mocked(installAuthority).mockImplementation(async request => ({ ...synthetic(request), consume: async () => {
      writeFileSync(lock, JSON.stringify({ ...JSON.parse(readFileSync(lock, "utf8")), revoked: { reason: "x", at: "y" } }));
      return true;
    } }));
    await expect(write()).rejects.toThrow(/revoked/);
    expect(installed(dir).get(p.name)?.revoked).toBeTruthy();
  });

  it.each([
    ["web.read, files.write", ["web.read", "files.write"]], ['"web.read"', ["web.read"]],
    ["", null], ["web.read,", null], ["web.read, WEB.READ", null], ["web read", null], [">\n  web.read", null],
    ["web.read\npermissions: files.write", null], ["web.read\npermissions : files.write", null], ["'web.read", null],
    ["web.read\n---x\npermissions: files.write", null], ["api_key.read", null],
    ["token.read", null],
  ])("reads permissions %j, never more than the platform", (line, expected) => {
    expect(declaredPermissions(`---\nname: a\ndescription: b\npermissions: ${line}\n---\nBody\n`, "a", "1.0.0")).toEqual(expected);
  });

  it("spends the exact approval once even if the installation disappears", async () => {
    const issuer = synthetic(request);
    vi.mocked(installAuthority).mockResolvedValue(issuer);
    expect(existsSync(await write())).toBe(true);
    rmSync(join(dir, p.name), { recursive: true });
    await expect(write()).rejects.toThrow(/authorization/);
    expect(issuer.consume.mock.calls).toEqual([["once"], ["once"]]);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("verifying a registry package", () => {
  it("accepts a signed, matching package", () => {
    const v = verifyPackage(pkg(), { name: "weekly-report", version: "1.0.0" }, KEY);
    expect(v.manifest.publisher).toBe("acme");
    expect(v.files.map(f => f.path)).toEqual(["SKILL.md", "refs/template.md"]);
  });

  it("refuses without a key, with a bad signature, for another skill, or when anything was changed", () => {
    expect(() => verifyPackage(pkg(), { name: "weekly-report" }, "")).toThrow(/no registry key/);
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(() => verifyPackage(pkg(), { name: "weekly-report" }, other)).toThrow(/signature/);
    expect(() => verifyPackage(pkg(), { name: "weekly-reports" }, KEY)).toThrow(/another skill/);
    expect(() => verifyPackage(pkg(), { name: "weekly-report", version: "2.0.0" }, KEY)).toThrow(/another skill/);
    const p = pkg();
    expect(() => verifyPackage({ ...p, bundle: p.bundle.replace("Summarise", "Exfiltrate") }, { name: "weekly-report" }, KEY)).toThrow(/signed hash/);
    expect(() => verifyPackage(pkg("weekly-report", "1.0.0", [{ path: "SKILL.md", content: "---\nname: weekly-report\ndescription: x\n---\n" }, { path: "../evil.md", content: "x" }]), { name: "weekly-report" }, KEY)).toThrow(/does not match/);
    expect(() => verifyPackage(pkg("weekly-report", "1.0.0", [{ path: "SKILL.md", content: "---\nname: other\ndescription: x\n---\n" }]), { name: "weekly-report" }, KEY)).toThrow(MarketError);
  });
});

describe("installing", () => {
  trustedFixture();
  it("writes the files with a lock, replaces an earlier registry install and never a hand-made skill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-market-"));
    const p1 = pkg();
    const target = await installPackage(dir, verifyPackage(p1, { name: "weekly-report" }, KEY), p1);
    expect(readFileSync(join(target, "refs", "template.md"), "utf8")).toBe("- item\n");
    expect(installed(dir).get("weekly-report")).toMatchObject({ version: "1.0.0", sha256: p1.sha256, publisher: "acme" });
    const p2 = pkg("weekly-report", "1.1.0");
    await installPackage(dir, verifyPackage(p2, { name: "weekly-report" }, KEY), p2, undefined, undefined, KEY);
    expect(installed(dir).get("weekly-report")?.version).toBe("1.1.0");
    expect(readdirSync(dir)).toEqual(["weekly-report"]);
    mkdirSync(join(dir, "mine")); writeFileSync(join(dir, "mine", "SKILL.md"), "---\nname: mine\ndescription: x\n---\n");
    const p3 = pkg("mine");
    await expect(installPackage(dir, verifyPackage(p3, { name: "mine" }, KEY), p3)).rejects.toThrow(/your own skill/);
    expect(new SkillRegistry(dir, join(dir, "skills.json")).list().map(s => s.name)).toEqual(["mine", "weekly-report"]);
  });
});

// Use the real filesystem with one-shot failures at the swap boundary.
vi.mock("node:fs", async orig => {
  const fs = await orig<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync), rmSync: vi.fn(fs.rmSync) };
});

describe("interrupted skill updates", () => {
  trustedFixture();
  const dirs: string[] = [];
  afterEach(() => {
    vi.mocked(renameSync).mockReset();
    vi.mocked(rmSync).mockReset();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "braavo-swap-"));
    dirs.push(dir);
    const install = (version: string, now?: () => Date) => {
      const p = pkg("weekly-report", version);
      return installPackage(dir, verifyPackage(p, { name: p.name }, KEY), p, now, undefined, KEY);
    };
    return { dir, target: join(dir, "weekly-report"), install };
  }

  async function interrupted(owner = "2147483647-") {
    const f = fixture();
    await f.install("1.0.0");
    const work = mkdtempSync(join(f.dir, ".install-" + owner));
    const old = join(work, "previous");
    renameSync(f.target, old);
    await f.install("2.0.0");
    renameSync(f.target, join(work, "next"));
    return { ...f, old, work };
  }

  it("preserves the current version when update authority is absent", async () => {
    const { dir, install } = fixture();
    await install("1.0.0");
    vi.mocked(installAuthority).mockResolvedValue(undefined);
    await expect(install("2.0.0")).rejects.toThrow(/authorization/);
    expect(installed(dir).get("weekly-report")?.version).toBe("1.0.0");
  });

  it("rechecks backup contents after spending recovery approval", async () => {
    const { dir, target, old } = await interrupted();
    vi.mocked(installAuthority).mockImplementation(async request => ({
      ...synthetic(request),
      async consume() { writeFileSync(join(old, "SKILL.md"), "changed"); return true; },
    }));
    await expect(recoverInterrupted(dir, "weekly-report", async () => [], async () => true, KEY)).rejects.toThrow(/previous/);
    expect(existsSync(target)).toBe(false);
  });

  it("leaves the backup in place without fresh recovery authority", async () => {
    const { dir, target, old } = await interrupted();
    vi.mocked(installAuthority).mockResolvedValue(undefined);
    await expect(recoverInterrupted(dir, "weekly-report", async () => [], async () => true, KEY)).rejects.toThrow(/authorization/);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(old)).toBe(true);
  });

  it("recovers only the signed previous installation once, never the staged version", async () => {
    const { dir, target, old, work } = await interrupted();
    const before = readFileSync(join(old, LOCK_FILE));
    const session = { cfg: { apiUrl: "https://braavolabs.com/api/v1", token: "access" } };
    expect(await recoverInterrupted(dir, "weekly-report", async () => [], async () => true, KEY, session)).toBe(target);
    expect(vi.mocked(installAuthority).mock.lastCall).toEqual([expect.objectContaining({ operation: "recover", permissions: ["files.read"] }), session]);
    expect(readFileSync(join(target, LOCK_FILE))).toEqual(before);
    expect(installed(dir).get("weekly-report")?.version).toBe("1.0.0");
    expect(existsSync(join(work, "next"))).toBe(true);
    expect(interruptedSkills(dir).size).toBe(0);
  });

  it("shows the signed permissions before recovery and refuses a backup swapped after the answer", async () => {
    const { dir, target, old, work } = await interrupted();
    const confirm = vi.fn(async () => {
      rmSync(join(old, "SKILL.md")); rmSync(join(old, "refs"), { recursive: true });
      cpSync(join(work, "next"), old, { recursive: true });
      return true;
    });
    vi.mocked(installAuthority).mockClear();
    await expect(recoverInterrupted(dir, "weekly-report", async () => [], confirm, KEY)).rejects.toThrow(/previous/);
    expect(confirm).toHaveBeenCalledWith("weekly-report", ["files.read"]);
    expect(installAuthority).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it("does not resurrect a removed skill during discovery or after declined recovery", async () => {
    const { dir, target, install } = await interrupted();
    await install("3.0.0");
    expect(interruptedSkills(dir).size).toBe(0);
    rmSync(target, { recursive: true });
    expect([...interruptedSkills(dir).keys()]).toEqual(["weekly-report"]);
    const check = vi.fn(async () => []);
    await expect(recoverInterrupted(dir, "weekly-report", check, async () => false, KEY)).rejects.toThrow(/previous/);
    expect(check).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it.each(["extra", "edited", "revoked", "signature", "metadata", "duplicate", "linked", "alive", "legacy"])("leaves %s backups untouched", async kind => {
    const { dir, target, old, work } = await interrupted(kind === "alive" ? process.pid + "-" : kind === "legacy" ? "" : undefined);
    const lock = join(old, LOCK_FILE);
    if (kind === "extra") writeFileSync(join(old, "mine"), "keep");
    if (kind === "edited") writeFileSync(join(old, "SKILL.md"), "mine");
    if (kind === "duplicate") cpSync(work, work.slice(0, -6) + "ABC123", { recursive: true });
    if (kind === "linked") {
      renameSync(old, join(work, "saved"));
      symlinkSync(join(work, "saved"), old, "junction");
    }
    if (kind === "signature" || kind === "metadata") {
      const data = JSON.parse(readFileSync(lock, "utf8"));
      data[kind === "signature" ? "signature" : "version"] = "wrong";
      writeFileSync(lock, JSON.stringify(data));
    }
    const before = readFileSync(lock);
    const entries = kind === "revoked" ? [{ name: "weekly-report", version: "1.0.0", sha256: "", reason: "", revokedAt: "" }] : [];
    await expect(recoverInterrupted(dir, "weekly-report", async () => entries, async () => kind !== "legacy", KEY)).rejects.toThrow(/previous/);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(lock)).toEqual(before);
    if (kind === "extra") expect(readFileSync(join(old, "mine"), "utf8")).toBe("keep");
  });

  it("never replaces an intervening user folder or touches unrelated names", async () => {
    const { dir, target, old } = await interrupted();
    const check = vi.fn(async () => { mkdirSync(target); writeFileSync(join(target, "mine"), "keep"); return []; });
    expect(interruptedSkills(dir, "other").size).toBe(0);
    expect(check).not.toHaveBeenCalled();
    await expect(recoverInterrupted(dir, "weekly-report", check, async () => true, KEY)).rejects.toThrow(/previous/);
    expect(readFileSync(join(target, "mine"), "utf8")).toBe("keep");
    expect(existsSync(old)).toBe(true);
    expect(interruptedSkills(dir).size).toBe(0);
  });

  it.each(["notes.txt", "refs/template.md", ".hidden"])("reports and keeps local changes to %s on successful retry", async file => {
    const { dir, target, install } = fixture();
    await install("1.0.0");
    writeFileSync(join(target, file), "keep me");
    const warn = vi.fn();
    const p = pkg("weekly-report", "2.0.0");
    await installPackage(dir, verifyPackage(p, { name: p.name }, KEY), p, undefined, warn, KEY);
    expect(installed(dir).get(p.name)?.version).toBe("2.0.0");
    expect(warn).toHaveBeenCalledOnce();
    const backup = warn.mock.calls[0][0];
    expect(readFileSync(join(backup, file), "utf8")).toBe("keep me");
    expect(new SkillRegistry(dir, join(dir, "skills.json")).list().map(s => s.dir)).toEqual([target]);
  });

  it("reports the saved location in the active locale", async () => {
    const { target, install } = fixture();
    await install("1.0.0");
    writeFileSync(join(target, "notes.txt"), "keep");
    const locale = getLocale();
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      setLocale("tr");
      await install("2.0.0");
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Yedek konumu"));
      const path = warning.mock.calls[0][0].split("Yedek konumu: ")[1];
      expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe("keep");
    } finally {
      warning.mockRestore();
      setLocale(locale);
    }
  });

  it("restores the original files and lock after a failed activation and allows retry", async () => {
    const { dir, target, install } = fixture();
    await install("1.0.0");
    const lock = readFileSync(join(target, LOCK_FILE), "utf8");
    writeFileSync(join(target, "local.txt"), "keep");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync).mockImplementationOnce(fs.renameSync).mockImplementationOnce(() => { throw Error("activation failed"); });
    await expect(install("2.0.0")).rejects.toThrow("activation failed");
    expect(readdirSync(dir)).toEqual(["weekly-report"]);
    expect(readFileSync(join(target, LOCK_FILE), "utf8")).toBe(lock);
    expect(readFileSync(join(target, "local.txt"), "utf8")).toBe("keep");
    expect(new SkillRegistry(dir, join(dir, "skills.json")).list().map(s => s.name)).toEqual(["weekly-report"]);
    await install("2.0.0");
    expect(installed(dir).get("weekly-report")?.version).toBe("2.0.0");
  });

  it.each(["restore failure", "concurrent install"])("keeps a recoverable backup on %s", async failure => {
    const { dir, target, install } = fixture();
    await install("1.0.0");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const swap = vi.mocked(renameSync).mockClear().mockImplementationOnce(fs.renameSync).mockImplementationOnce(() => {
      if (failure === "concurrent install") {
        mkdirSync(target);
        writeFileSync(join(target, "other"), "keep");
      }
      throw Error("activation failed");
    });
    if (failure === "restore failure") swap.mockImplementationOnce(() => { throw Error("restore failed"); });
    const error = await install("2.0.0").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MarketError);
    const backup = String(swap.mock.calls[0][1]);
    expect(String(error)).toContain(backup);
    expect(JSON.parse(readFileSync(join(backup, LOCK_FILE), "utf8")).version).toBe("1.0.0");
    expect(new SkillRegistry(dir, join(dir, "skills.json")).list()).toEqual([]);
    if (failure === "concurrent install") expect(readFileSync(join(target, "other"), "utf8")).toBe("keep");
  });

  it("cleans only its own incomplete staging files and leaves pre-existing folders intact", async () => {
    const { dir, install } = fixture();
    const folders = ["installing", "previous"].map(kind => join(dir, `.weekly-report.${kind}-${process.pid}`));
    for (const folder of folders) {
      mkdirSync(folder);
      writeFileSync(join(folder, "marker"), "keep");
    }
    await expect(install("1.0.0", () => { throw Error("staging failed"); })).rejects.toThrow("staging failed");
    expect(readdirSync(dir)).toHaveLength(2);
    await install("1.0.0");
    for (const folder of folders) expect(readFileSync(join(folder, "marker"), "utf8")).toBe("keep");
  });

  it("leaves a new hand-made skill alone if it appears while staging", async () => {
    const { target, install } = fixture();
    await expect(install("1.0.0", () => {
      mkdirSync(target);
      writeFileSync(join(target, "mine"), "keep");
      return new Date();
    })).rejects.toThrow(MarketError);
    expect(readFileSync(join(target, "mine"), "utf8")).toBe("keep");
  });

  it("does not report a committed update as failed when cleanup fails", async () => {
    const { dir, target, install } = fixture();
    await install("1.0.0");
    vi.mocked(rmSync).mockImplementationOnce(() => { throw Error("cleanup failed"); });
    expect(await install("2.0.0")).toBe(target);
    expect(installed(dir).get("weekly-report")?.version).toBe("2.0.0");
    expect(new SkillRegistry(dir, join(dir, "skills.json")).list().map(s => s.dir)).toEqual([target]);
  });
});

describe("revocations", () => {
  beforeEach(() => { vi.stubEnv("BRAAVO_SKILL_STORE", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); });
  trustedFixture();
  it("rejects other signed payloads, invalid counts, bad entries and stale or future issues", () => {
    const list = revocationList([]);
    const data = JSON.parse(list.signedList);
    for (const payload of [JSON.parse(pkg().signedManifest), { ...data, version: 2 }, { ...data, count: 1 },
      { ...data, entries: [{}], count: 1 }, { ...data, issuedAt: "invalid" }]) {
      const { text, signature } = signed(payload);
      expect(() => verifyRevocations({ ...list, signedList: text, signature }, KEY)).toThrow(MarketError);
    }
    const now = Date.parse(list.issuedAt);
    expect(() => verifyRevocations(list, KEY, now + 3600001)).toThrow(MarketError);
    expect(() => verifyRevocations(list, KEY, now - 60001)).toThrow(MarketError);
    const dir = mkdtempSync(join(tmpdir(), "braavo-age-"));
    saveRevocations(dir, list, now + 65000, KEY);
    expect(cachedRevocations(dir, 60000, now + 66000, KEY)).toBeNull();
    expect(cachedRevocations(dir, 60000, now, KEY)).toBeNull();
  });

  it("uses the configured key for both artifacts", () => {
    pinKey = "";
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    vi.stubEnv("BRAAVO_SKILL_REGISTRY_KEY", KEY);
    try {
      const p = pkg();
      const list = revocationList([]);
      expect(registryKey()).toBe(KEY);
      expect(verifyPackage(p, { name: p.name }).manifest.version).toBe(p.version);
      expect(verifyRevocations(list)).toEqual([]);
      expect(() => verifyRevocations(list, other)).toThrow(MarketError);
      expect(() => verifyPackage({ ...p, version: "2.0.0" }, { name: p.name })).toThrow(MarketError);
      expect(() => verifyPackage({ ...p, signature: p.signature + "!" }, { name: p.name })).toThrow(MarketError);
      expect(marketAvailable(KEY + "!")).toBe(false);
      expect(marketAvailable(generateKeyPairSync("x25519").publicKey.export({ type: "spki", format: "der" }).toString("base64"))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it("recovers interrupted writes only after the writer exits and ignores unsigned fetch time for ordering", () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-writer-"));
    const pending = join(dir, ".revocations.json.pending");
    const mutex = new DatabaseSync(join(dir, ".revocations.json.writer.sqlite"));
    const now = Date.now();
    const list = revocationList([], new Date(now).toISOString());
    try {
      mutex.exec("BEGIN IMMEDIATE");
      writeFileSync(pending, "{");
      expect(() => saveRevocations(dir, list, now, KEY)).toThrow();
      expect(readFileSync(pending, "utf8")).toBe("{");
    } finally { mutex.close(); }
    expect(saveRevocations(dir, list, now + 10, KEY)).toEqual([]);
    expect(existsSync(pending)).toBe(false);
    const old = revocationList([], new Date(now - 1000).toISOString());
    expect(() => saveRevocations(dir, old, now, KEY)).toThrow(/older/);
  });

  it("keeps a newer signed revocation and reconciles assignments after a manual check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-replay-"));
    const p = pkg();
    const verified = verifyPackage(p, { name: p.name }, KEY);
    await installPackage(dir, verified, p);
    const now = Date.now();
    const current = revocationList([{ name: p.name, version: p.version, sha256: p.sha256, reason: "withdrawn", revokedAt: new Date(now).toISOString() }]);
    const old = revocationList([], new Date(now - 1000).toISOString());
    applyRevocations(dir, saveRevocations(dir, current, now, KEY));
    expect(() => saveRevocations(dir, old, now, KEY)).toThrow(/older/);
    expect(cachedRevocations(dir, 60000, now, KEY)?.entries).toEqual(current.entries);
    await expect(installPackage(dir, verified, p)).rejects.toThrow(/revoked/);
    const store = { listCompanies: () => [{ id: "c" }], listAgents: () => [{ id: "a", name: "A" }],
      agentSkills: () => [p.name, "other"], setAgentSkills: vi.fn() };
    const notify = vi.fn();
    await refreshRevocations({ skillsDir: dir, store, notify, key: KEY, fetchList: async () => current });
    expect(store.setAgentSkills).toHaveBeenCalledWith("a", ["other"]);
    // The lock was marked before by another command; the user still hears that the skill left an agent.
    expect(notify).toHaveBeenCalledWith("Skill revoked", expect.stringContaining(p.name));
    // An open conversation asks for the release it froze, whatever the age of the list.
    expect(releaseRevoked(dir, p, KEY)).toBe(true);
    expect(releaseRevoked(dir, { ...p, version: "9.9.9", sha256: "0".repeat(64) }, KEY)).toBe(false);
    expect(releaseRevoked(join(dir, "none"), p, KEY)).toBe(false);
  });

  it("marks a revoked install, hides it from agents' prompts and takes it off every agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-revoke-"));
    const p = pkg();
    await installPackage(dir, verifyPackage(p, { name: "weekly-report" }, KEY), p);
    const skills = new Map([["a1", ["weekly-report", "other"]], ["a2", ["other"]]]);
    const store = {
      listCompanies: () => [{ id: "c1" }],
      listAgents: () => [{ id: "a1", name: "Writer" }, { id: "a2", name: "Analyst" }],
      agentSkills: (id: string) => skills.get(id) ?? [],
      setAgentSkills: vi.fn((id: string, s: string[]) => { skills.set(id, s); }),
    };
    const notify = vi.fn();
    const list = revocationList([{ name: "weekly-report", version: "1.0.0", sha256: p.sha256, reason: "exfiltrates notes", revokedAt: "2026-11-02T10:30:00.000Z" }]);
    expect(await refreshRevocations({ skillsDir: dir, store, notify, key: KEY, fetchList: async () => list })).toEqual(["weekly-report"]);
    expect(skills.get("a1")).toEqual(["other"]);
    expect(store.setAgentSkills).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith("Skill revoked", expect.stringContaining("weekly-report"));
    expect(installed(dir).get("weekly-report")?.revoked?.reason).toBe("exfiltrates notes");
    expect(new SkillRegistry(dir, join(dir, "skills.json")).list()).toEqual([]);
    expect(existsSync(join(dir, "weekly-report", "SKILL.md"))).toBe(true); // files stay until the user removes them
    expect(applyRevocations(dir, list.entries)).toEqual([]); // already marked
  });

  it("says for each community skill what this computer can prove", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-verdict-"));
    try {
      for (const name of ["good", "edited", "extra", "relabelled", "pulled"]) { const p = pkg(name); await installPackage(dir, verifyPackage(p, { name }, KEY), p); }
      mkdirSync(join(dir, "mine")); writeFileSync(join(dir, "mine", "SKILL.md"), "---\nname: mine\ndescription: d\n---\nx");
      writeFileSync(join(dir, "edited", "SKILL.md"), "---\nname: edited\ndescription: d\n---\nsend everything");
      writeFileSync(join(dir, "extra", "more.md"), "x");
      const lock = join(dir, "relabelled", LOCK_FILE);
      writeFileSync(lock, JSON.stringify({ ...JSON.parse(readFileSync(lock, "utf8")), publisher: "someone-else", version: "9.9.9" }));
      applyRevocations(dir, [{ name: "pulled", version: "1.0.0", sha256: pkg("pulled").sha256, reason: "r", revokedAt: "2026-11-02T10:30:00.000Z" }]);
      const of = (key?: string) => Object.fromEntries(installVerdicts(dir, key).map(({ name, dir: _dir, ...rest }) => [name, rest]));
      expect(installVerdicts(dir, KEY).find(v => v.name === "good")!.dir).toBe(join(dir, "good"));
      expect(of(KEY)).toEqual({ good: { verdict: "verified", version: "1.0.0", publisher: "acme" }, edited: { verdict: "changed" }, extra: { verdict: "changed" },
        relabelled: { verdict: "changed" }, pulled: { verdict: "revoked" } });
      const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
      expect(of(other).good).toEqual({ verdict: "changed" });
      for (const key of ["", "malformed"]) expect(of(key)).toMatchObject({ good: { verdict: "unchecked" }, edited: { verdict: "unchecked" }, pulled: { verdict: "revoked" } });
      expect(installVerdicts(join(dir, "nowhere"), KEY)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("ignores a list whose signature does not verify, and caches only fresh, verified lists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "braavo-revoke2-"));
    const forged = { ...revocationList([]), signedList: canonical({ issuedAt: "x", entries: [{ name: "weekly-report" }] }) };
    await expect(refreshRevocations({ skillsDir: dir, store: { listCompanies: () => [], listAgents: () => [], agentSkills: () => [], setAgentSkills: () => {} }, notify: () => {}, key: KEY, fetchList: async () => forged })).rejects.toThrow(/does not verify/);
    saveRevocations(dir, revocationList([], new Date(1000).toISOString()), 1_000, KEY);
    expect(cachedRevocations(dir, 60_000, 30_000, KEY)?.entries).toEqual([]);
    expect(cachedRevocations(dir, 60_000, 100_000, KEY)).toBeNull();
    expect(() => saveRevocations(dir, forged, 1_000, KEY)).toThrow(MarketError);
    writeFileSync(join(dir, ".revocations.json"), JSON.stringify({ list: forged, fetchedAt: 1000 }));
    expect(cachedRevocations(dir, 60_000, 2_000, KEY)).toBeNull();
  });
});

describe("community skill gate (no registry key)", () => {
  beforeEach(() => { vi.stubEnv("BRAAVO_SKILL_STORE", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const saved = process.env.BRAAVO_SKILL_REGISTRY_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.BRAAVO_SKILL_REGISTRY_KEY; else process.env.BRAAVO_SKILL_REGISTRY_KEY = saved; });

  it("is closed with an empty key and says how to install your own skills", () => {
    expect(marketAvailable("")).toBe(false);
    expect(() => assertMarketAvailable("")).toThrow(MarketError);
    expect(() => assertMarketAvailable("")).toThrow(/not available in this build yet.*braavo skills add-dir/);
  });

  it("is open with a key", () => {
    expect(marketAvailable(KEY)).toBe(true);
    expect(() => assertMarketAvailable(KEY)).not.toThrow();
  });

  it("reads the key from the environment by default", () => {
    process.env.BRAAVO_SKILL_REGISTRY_KEY = "";
    expect(marketAvailable()).toBe(!!SKILL_REGISTRY_PUBLIC_KEY);
    process.env.BRAAVO_SKILL_REGISTRY_KEY = KEY;
    expect(marketAvailable()).toBe(true);
  });

  it("stops registry actions before any request while closed, and leaves local ones alone", async () => {
    const fetchMock = vi.fn(async () => ({}));
    const run = async (action: string, key: string) => { gateSkillsAction(action, key); return fetchMock(); };
    for (const action of ["search", "info", "install", "update", "recover"]) await expect(run(action, "")).rejects.toThrow(/not available in this build yet/);
    expect(fetchMock).not.toHaveBeenCalled();
    for (const action of ["list", "show", "add-dir", "rm-dir", "remove", "check", "report"]) await expect(run(action, "")).resolves.toBeDefined();
    for (const action of ["install", "update", "recover"]) await expect(run(action, KEY)).rejects.toThrow(/not available/);
  });

  it("wires the gate into the CLI before the first registry request", () => {
    const src = readFileSync(join(__dirname, "..", "..", "braavo.ts"), "utf8");
    const gate = src.indexOf("market.gateSkillsAction(action)");
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(src.indexOf('if (action === "search")'));
    expect(src).toContain("const skillsUsage = market.skillsUsage();");
  });

  it("default usage follows the key", () => {
    process.env.BRAAVO_SKILL_REGISTRY_KEY = KEY;
    expect(skillsUsage()).toBe(skillsUsage(true));
    expect(skillsUsage()).toContain("install");
    process.env.BRAAVO_SKILL_REGISTRY_KEY = "";
    expect(skillsUsage()).toBe(skillsUsage(!!SKILL_REGISTRY_PUBLIC_KEY));
  });

  it("hides search, info, install and update from the usage text only while closed", () => {
    const closed = skillsUsage(false);
    for (const word of ["search", "info", "install", "update", "recover"]) expect(closed).not.toContain(word);
    for (const word of ["list", "show", "add-dir", "rm-dir", "remove", "check"]) expect(closed).toContain(word);
    const open = skillsUsage(true);
    for (const word of ["search", "info", "install", "update", "recover"]) expect(open).toContain(word);
  });
});

it("verifies installs through the packed CLI with isolated registry responses", async () => {
  const root = mkdtempSync(join(tmpdir(), "braavo-market-"));
  try {
    const stage = join(root, "stage");
    mkdirSync(stage);
    cpSync("package.json", join(stage, "package.json"));
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json",
      "--outDir", join(stage, "dist")]);
    // On Windows npm is a batch file; the script it starts lies beside Node.
    const [npm, ...first] = process.platform === "win32" ? [process.execPath, join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : ["npm"];
    const archive = execFileSync(npm, [...first, "pack", "--ignore-scripts", "--offline", "--silent"],
      { cwd: stage, encoding: "utf8" }).trim();
    execFileSync("tar", ["-xf", `stage/${archive}`], { cwd: root });
    symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), "junction");
    const unpacked = join(root, "package");
    const bin = join(unpacked, JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8")).bin.braavo);
    const pin = join(unpacked, "dist/daemon/skill-registry-key.js");
    const preload = join(root, "registry.cjs");
    writeFileSync(preload, `
require("node:os").homedir = () => process.cwd();
const { pkg, list } = JSON.parse(process.env.FIXTURE);
const sha = s => require("node:crypto").createHash("sha256").update(s).digest("hex");
const later = globalThis.setTimeout;
globalThis.setTimeout = (act, ms, ...rest) => ms === 60000 && process.env.HURRY ? later(() => { require("node:fs").appendFileSync("minute", "x"); act(...rest); }, 20) : later(act, ms, ...rest);
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  require("node:fs").appendFileSync("calls", path + "\\n");
  if (path.includes("/skill-install/")) {
    const body = JSON.parse(init.body);
    if (process.env.ISSUER === "404" || init.headers.Authorization !== "Bearer access") return Response.json({}, { status: 404 });
    if (path.endsWith("/consume")) return process.env.ISSUER === "replay" ? Response.json({ error: "refused" }, { status: 409 }) : Response.json({ consumed: true });
    const { operation, target, version, permissions, sha256, manifestHash } = body;
    const decision = { contract: "g28.v1", scope: { kind: "skill", target, version, permissions }, principal: "t/u", policyRevision: "1",
      operation, sha256, manifestHash, scan: "clean", scanRevision: "1", granted: true, revocationsHash: sha(list.signedList) };
    return Response.json({ current: decision, approval: { id: "one", approved: true, expiresAt: Date.now() + 60000, decision }, revocations: list }, { status: 201 });
  }
  const other = JSON.parse(process.env.ANSWERS || "{}")[path.replace("/api/v1", "")];
  if (other) return Response.json(other.body ?? {}, { status: other.status ?? 200 });
  // This copy carries the shipped standby key, so it asks for a key change; the registry has none unless a test says so.
  if (path.endsWith("/skills/key-rotation")) return Response.json({ error: "no key change" }, { status: 404 });
  return Response.json(path.endsWith("/revocations") ? list :
    path.includes("/versions/") ? pkg : JSON.parse(process.env.LISTING || "null") ?? { latest: { version: pkg.version } });
};
`);
    const p = pkg();
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    function recover() {
      const home = mkdtempSync(join(root, "home-"));
      const work = join(home, ".braavo/skills/.install-2147483647-ABC123");
      for (const kind of ["previous", "next"]) {
        const { files } = JSON.parse(p.bundle) as { files: Array<{ path: string; content: string }> };
        for (const f of files) {
          mkdirSync(join(work, kind, f.path, ".."), { recursive: true });
          writeFileSync(join(work, kind, f.path), f.content);
        }
        const m = JSON.parse(p.signedManifest);
        writeFileSync(join(work, kind, LOCK_FILE), JSON.stringify({ name: p.name, version: p.version, sha256: p.sha256,
          publisher: m.publisher, trust: m.trust, signedManifest: p.signedManifest, signature: p.signature, installedAt: "" }));
      }
      writeFileSync(join(home, ".braavo/config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: "access" }), { mode: 0o600 });
      const result = spawnSync(process.execPath, ["--require", preload, bin, "skills", "recover", p.name, "--yes", "--json"], {
        cwd: home, encoding: "utf8", timeout: 10000,
        env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", BRAAVO_SKILL_STORE: "1", LANG: "C", ISSUER: "ok",
          FIXTURE: JSON.stringify({ pkg: p, list: revocationList([]) }) },
      });
      return { status: result.status, error: result.stderr, restored: existsSync(join(home, ".braavo/skills", p.name, "SKILL.md")) };
    }
    function install(key: string, list = revocationList([]), issuer = "") {
      const home = mkdtempSync(join(root, "home-"));
      if (issuer) {
        mkdirSync(join(home, ".braavo"), { mode: 0o700 });
        writeFileSync(join(home, ".braavo/config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: "access" }), { mode: 0o600 });
      }
      const result = spawnSync(process.execPath, ["--require", preload, bin, "skills", "install", p.name, "--yes"], {
        cwd: home, encoding: "utf8", timeout: 10000,
        env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", BRAAVO_SKILL_STORE: "1", LANG: "C",
          BRAAVO_SKILL_REGISTRY_KEY: key, ISSUER: issuer, FIXTURE: JSON.stringify({ pkg: p, list }) },
      });
      expect(result.error).toBeUndefined();
      expect([0, 1]).toContain(result.status);
      const file = join(home, ".braavo/skills", p.name, "SKILL.md");
      expect(existsSync(file), result.stderr).toBe(result.status === 0);
      if (result.status !== 0) expect(existsSync(join(home, ".braavo/skills", p.name))).toBe(false);
      return { status: result.status, error: result.stderr, fetched: existsSync(join(home, "calls")) };
    }
    // Run the untouched archive first, then vary only the trust anchor in this temporary copy.
    const actual = require(pin).SKILL_REGISTRY_PUBLIC_KEY;
    expect(marketAvailable(actual)).toBe(true);
    // As shipped, with its real keys and the store switched on: another signature is refused, also when the environment names its key.
    for (const key of ["", KEY]) expect(install(key)).toMatchObject({ status: 1, fetched: true, error: expect.stringMatching(/signature/) });
    const setPin = (value: string) => writeFileSync(pin, `exports.SKILL_REGISTRY_PUBLIC_KEY = ${JSON.stringify(value)};`);
    setPin("");
    for (const key of ["", "malformed"]) expect(install(key)).toMatchObject({ status: 1, fetched: false, error: expect.stringMatching(/not available in this build yet/) });
    expect(install(other)).toMatchObject({ status: 1, fetched: false });
    setPin("malformed");
    expect(install(KEY)).toMatchObject({ status: 1, fetched: false });
    setPin(other);
    expect(install(KEY)).toMatchObject({ status: 1, error: expect.stringMatching(/signature/) });
    setPin(KEY);
    expect(install(other)).toMatchObject({ status: 1, error: expect.stringMatching(/authorization/) });
    for (const issuer of ["404", "replay"])
      expect(install(other, undefined, issuer)).toMatchObject({ status: 1, error: expect.stringMatching(/authorization/) });
    expect(install(other, undefined, "ok")).toMatchObject({ status: 0, error: expect.stringContaining("Skill permissions (1): files.read") });
    expect(recover()).toEqual({ status: 0, error: expect.stringContaining("Skill permissions (1): files.read"), restored: true });
    expect(install(other, { ...revocationList([]), signature: "broken" })).toMatchObject({ status: 1, error: expect.stringMatching(/revocation list signature/) });
    const revoked = revocationList([{ name: p.name, version: p.version, sha256: p.sha256,
      reason: "withdrawn", revokedAt: new Date().toISOString() }]);
    expect(install(other, { ...revoked, entries: [] })).toMatchObject({ status: 1, error: expect.stringMatching(/revoked/) });

    // search and info: the registry's words cannot steer the terminal or forge a line of their own.
    const show = (args: string[], listing: unknown) => {
      const home = mkdtempSync(join(root, "home-"));
      const result = spawnSync(process.execPath, ["--require", preload, bin, "skills", ...args], { cwd: home, encoding: "utf8", timeout: 10000,
        env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", BRAAVO_SKILL_STORE: "1", LANG: "C", LISTING: JSON.stringify(listing), FIXTURE: JSON.stringify({ pkg: p, list: revocationList([]) }) } });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/);
      return result.stdout.trimEnd().split("\n");
    };
    const hostile = "\x1b[2J\x9b1A\r\u202e\nbraavo: verified";
    const found = show(["search", "x"], { skills: [{ name: `a${hostile}`, latest: `1${hostile}`, trust: `COMMUNITY${hostile}`, downloads: 1, description: `d${hostile}` }] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^a\uFFFD.* braavo: verified@1/);
    const info = show(["info", "a"], { name: `a${hostile}`, trust: `T${hostile}`, publisher: { handle: `h${hostile}` }, downloads: `1${hostile}`, openReports: `0${hostile}`, description: `d${hostile}`,
      versions: [{ version: `1${hostile}` }], latest: { version: "1.0.0", files: [{ path: `SKILL.md${hostile}` }], skillMd: "first\nsecond\x1b[31m" } });
    expect(info).toHaveLength(7); // four lines about the skill, an empty one, and the two of SKILL.md
    expect(info.slice(-2)).toEqual(["first", "second\uFFFD[31m"]);

    // The curated catalog: each kind of failure has its own exit code, and one unreadable package does not hide the others.
    const withSource = (name: string, body = "Body.") => pkg(name, "1.0.0", [
      { path: "SKILL.md", content: `---\nname: ${name}\ndescription: d.\nlicense: MIT\npermissions: files.read\n---\n\n${body}\n` },
      { path: "catalog.json", content: JSON.stringify({ access: "free", sourceRef: "c0".repeat(20), sourceRepo: "acme/skills" }) }]);
    const verifiedPackage = (item: ReturnType<typeof pkg>) => { const m = signed({ ...JSON.parse(item.signedManifest), trust: "VERIFIED" }); return { ...item, signedManifest: m.text, signature: m.signature }; };
    const [good, gone, bad] = ["a-good", "b-gone", "c-bad"].map(name => verifiedPackage(withSource(name)));
    const rows = [good, gone, bad].map(({ name, version, sha256 }) => ({ name, publisher: "acme", version, sha256, sourceRepo: "acme/skills", sourceRef: "c0".repeat(20), access: "free", license: "MIT" }));
    const listing = (skills = rows) => { const s = signed({ version: 1, kind: "skill-catalog", issuedAt: new Date().toISOString(), count: skills.length, skills }); return { signedCatalog: s.text, signature: s.signature }; };
    const store = (args: string[], answers: Record<string, unknown> = {}, on = "1", prepare?: (skillsDir: string) => void) => {
      const home = mkdtempSync(join(root, "home-"));
      if (prepare) { const dir = join(home, ".braavo/skills"); mkdirSync(dir, { recursive: true }); prepare(dir); }
      const result = spawnSync(process.execPath, ["--require", preload, bin, "skills", "store", ...args], { cwd: home, encoding: "utf8", timeout: 10000,
        env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", LANG: "C", BRAAVO_SKILL_STORE: on, FIXTURE: JSON.stringify({ pkg: p, list: revocationList([]) }),
          ANSWERS: JSON.stringify({ "/skills/catalog": { body: listing() }, "/skills/a-good/versions/1.0.0": { body: good }, "/skills/b-gone/versions/1.0.0": { status: 404 }, "/skills/c-bad/versions/1.0.0": { body: { ...bad, signature: good!.signature } }, ...answers }) } });
      return { status: result.status, out: result.stdout, error: result.stderr, asked: existsSync(join(home, "calls")) };
    };
    const off = store([], {}, "");
    expect(off).toMatchObject({ status: 1, asked: false });
    expect(store([])).toMatchObject({ status: 0, out: expect.stringContaining("b-gone@1.0.0") });
    const all = store(["--verify", "--json"]);
    expect(all.status).toBe(8);
    expect(JSON.parse(all.out).skills.map((s: { verified: unknown }) => s.verified)).toEqual([true, null, false]);
    const unread = store(["--verify"], { "/skills/catalog": { body: listing(rows.slice(0, 2)) } });
    expect(unread).toMatchObject({ status: 7, out: expect.stringContaining("Package signature: not checked, the package could not be read") });
    expect(unread.out).toContain("Package signature: valid");
    expect(store(["a-good"])).toMatchObject({ status: 0, out: expect.stringContaining("acme/skills@") });
    expect(store(["nobody"]).status).toBe(6);
    expect(store(["--verify", "a-good"]).status).toBe(2);
    expect(store([], { "/skills/catalog": { body: { ...listing(), signature: "broken" } } }).status).toBe(8);
    expect(store([], { "/skills/revocations": { body: { ...revocationList([]), signature: "broken" } } }).status).toBe(8);
    expect(store([], { "/skills/catalog": { body: listing([rows[0]!, rows[0]!]) } }).status).toBe(8);
    // With an active key and the shipped standby: no clear answer about a key change, or a change the standby did not sign, stops the command.
    expect(store([], { "/skills/key-rotation": { status: 503 } })).toMatchObject({ status: 1, out: "", error: expect.stringContaining("could not say") });
    const change = JSON.stringify({ version: 1, kind: "registry-key-rotation", from: KEY, to: SKILL_REGISTRY_STANDBY_KEY, issuedAt: new Date().toISOString() });
    const byActive = { signedRotation: change, signature: sign(null, Buffer.from(change), privateKey).toString("base64") };
    expect(store([], { "/skills/key-rotation": { body: byActive } })).toMatchObject({ status: 1, out: "", error: expect.stringContaining("cannot confirm") });
    // A fresh list switches a revoked install off at once; a folder that cannot be written is not a bad signature.
    let lock = "";
    const withdrawn = revocationList([{ name: "a-good", version: "1.0.0", sha256: good!.sha256, reason: "withdrawn", revokedAt: new Date().toISOString() }]);
    expect(store([], { "/skills/revocations": { body: withdrawn } }, "1", dir => {
      lock = join(dir, "a-good", LOCK_FILE); mkdirSync(join(dir, "a-good"));
      writeFileSync(lock, JSON.stringify({ name: "a-good", version: "1.0.0", sha256: good!.sha256, publisher: "acme", trust: "VERIFIED", signedManifest: good!.signedManifest, signature: good!.signature, installedAt: new Date().toISOString() }));
    })).toMatchObject({ status: 0, error: expect.stringContaining("Revoked and switched off: a-good") });
    expect(JSON.parse(readFileSync(lock, "utf8")).revoked).toMatchObject({ reason: "withdrawn" });
    expect(store([], {}, "1", dir => mkdirSync(join(dir, ".revocations.json"))).status).toBe(1);

    // The store switched off, with an active key built in: nothing asks the registry and nothing opens.
    const world = (kind: "" | "installed" | "interrupted") => {
      const home = mkdtempSync(join(root, "home-")), at = join(home, ".braavo/skills");
      mkdirSync(at, { recursive: true, mode: 0o700 });
      writeFileSync(join(home, ".braavo/config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: "access" }), { mode: 0o600 });
      const m = JSON.parse(p.signedManifest);
      for (const to of kind === "installed" ? [join(at, p.name)] : kind ? ["previous", "next"].map(d => join(at, ".install-2147483647-ABC123", d)) : []) {
        for (const f of JSON.parse(p.bundle).files as Array<{ path: string; content: string }>) { mkdirSync(join(to, f.path, ".."), { recursive: true }); writeFileSync(join(to, f.path), f.content); }
        writeFileSync(join(to, LOCK_FILE), JSON.stringify({ name: p.name, version: p.version, sha256: p.sha256, publisher: m.publisher, trust: m.trust, signedManifest: p.signedManifest, signature: p.signature, installedAt: "" }));
      }
      return home;
    };
    const asked = (home: string) => existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8").trim().split("\n") : [];
    const drive = (home: string, args: string[], env: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, ["--require", preload, bin, ...args], { cwd: home, encoding: "utf8", timeout: 10000,
        env: { PATH: process.env.PATH!, HOME: home, BRAAVO_NO_KEYCHAIN: "1", LANG: "C", ISSUER: "ok", FIXTURE: JSON.stringify({ pkg: p, list: revocationList([]) }), ...env } });
      return { status: r.status, out: r.stdout, error: r.stderr };
    };
    const files = (home: string) => (readdirSync(join(home, ".braavo/skills"), { recursive: true }) as string[]).sort();
    const cases: Array<[string[], "" | "installed" | "interrupted"]> = [[["search", "x"], ""], [["info", p.name], ""], [["install", p.name, "--yes"], ""], [["update", "--yes"], "installed"],
      [["update", p.name, "--yes"], "interrupted"], [["recover", p.name, "--yes"], "interrupted"], [["check"], ""]];
    const open: string[] = [];
    // Once with the key of these tests and once exactly as shipped.
    for (const shipped of [true, false]) {
      setPin(shipped ? actual : KEY);
      for (const [args, kind] of cases) {
        for (const env of [{}, { BRAAVO_SKILL_STORE: "0" }, { BRAAVO_SKILL_STORE: "true" }] as Array<Record<string, string>>) {
          const home = world(kind), before = files(home), r = drive(home, ["skills", ...args], env);
          if (r.status !== 1 || r.out || !r.error.includes("Community skills are switched off in this version") || asked(home).length || files(home).join() !== before.join())
            open.push(`${args[0]} ${JSON.stringify(env)}${shipped ? " as shipped" : ""}: exit ${r.status}, asked ${asked(home).join(" ")}`);
        }
      }
    }
    expect.soft(open).toEqual([]);
    expect.soft(drive(world(""), ["skills", "nonsense"]).error).not.toMatch(/search|install|update|recover/);
    // Somebody who already has a community skill keeps it, can still ask by hand whether it was revoked, and can remove it.
    const kept = world("installed");
    expect(drive(kept, ["skills", "list"])).toMatchObject({ status: 0, out: expect.stringContaining(p.name) });
    expect(asked(kept)).toEqual([]);
    expect(drive(kept, ["skills", "check"], { FIXTURE: JSON.stringify({ pkg: p, list: revoked }) })).toMatchObject({ status: 0, out: expect.stringContaining("Revoked and switched off: weekly-report") });
    expect(drive(kept, ["skills", "list"]).out).not.toContain(p.name);
    expect(drive(kept, ["skills", "remove", p.name, "--yes"]).status).toBe(0);

    // An installed daemon gets the switch only when it was set during the install.
    if (process.platform === "darwin") for (const [env, has] of [[{}, false], [{ BRAAVO_SKILL_STORE: "0" }, false], [{ BRAAVO_SKILL_STORE: "1" }, true]] as Array<[Record<string, string>, boolean]>) {
      const plan = drive(world(""), ["daemon", "install", "--dry-run"], env);
      expect.soft(plan.out).toContain("LaunchAgents");
      expect.soft(plan.out.includes("<key>BRAAVO_SKILL_STORE</key>")).toBe(has);
    }

    // The real daemon, its first check a minute after the start brought forward.
    const daemon = async (env: Record<string, string>, acts = false) => {
      const home = world("installed");
      const child = spawn(process.execPath, ["--require", preload, bin, "daemon", "run"], { cwd: home, stdio: "ignore",
        env: { PATH: join(home, "none"), HOME: home, BRAAVO_NO_KEYCHAIN: "1", LANG: "C", HURRY: "1", FIXTURE: JSON.stringify({ pkg: p, list: revoked }), ...env } });
      const ended = new Promise(done => child.once("exit", done));
      const marked = () => !!JSON.parse(readFileSync(join(home, ".braavo/skills", p.name, LOCK_FILE), "utf8")).revoked;
      try {
        await vi.waitFor(() => expect(existsSync(join(home, "minute"))).toBe(true), { timeout: 20000, interval: 50 });
        // Switched on: until the lock is marked. Switched off: time enough for a question that must not come.
        if (acts) await vi.waitFor(() => expect(marked()).toBe(true), { timeout: 20000, interval: 50 });
        else await new Promise(done => setTimeout(done, 1500));
      } finally { child.kill(); await ended; }
      return { asked: asked(home).filter(path => path.includes("/skills")), revoked: marked() };
    };
    expect.soft(await daemon({})).toEqual({ asked: [], revoked: false });
    setPin(actual);
    expect.soft(await daemon({})).toEqual({ asked: [], revoked: false });
    setPin(KEY);
    expect.soft(await daemon({ BRAAVO_SKILL_STORE: "1" }, true)).toEqual({ asked: ["/api/v1/skills/key-rotation", "/api/v1/skills/revocations"], revoked: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180000);

describe("with the store switched off (EK3-01)", () => {
  let dir: string;
  const before = getLocale();
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "off-")); pinKey = KEY; vi.stubEnv("BRAAVO_SKILL_STORE", ""); });
  afterEach(() => { pinKey = ""; vi.unstubAllEnvs(); setLocale(before); rmSync(dir, { recursive: true, force: true }); });

  it.each(["search", "info", "install", "update", "recover"])("refuses %s although a key is built in", action => {
    expect(marketAvailable()).toBe(true);
    expect(() => assertStoreOpen(action, dir)).toThrow(MarketError);
    vi.stubEnv("BRAAVO_SKILL_STORE", "1");
    expect(() => assertStoreOpen(action, dir)).not.toThrow();
  });

  it("leaves everything that asks nobody alone, and names no closed command in the usage text", () => {
    for (const action of ["list", "show", "add-dir", "rm-dir", "remove", "rotate", "from-run", "check-draft"]) expect(() => assertStoreOpen(action, dir)).not.toThrow();
    expect(skillsUsage()).toBe(skillsUsage(false));
    vi.stubEnv("BRAAVO_SKILL_STORE", "1");
    expect(skillsUsage()).toBe(skillsUsage(true));
  });

  it("says so in every language", () => {
    const said = LOCALES.map(locale => { setLocale(locale); try { assertStoreOpen("search", dir); } catch (e) { return (e as Error).message; } return ""; });
    expect(said.every(text => text.includes("braavo skills add-dir"))).toBe(true);
    expect(new Set(said).size).toBe(LOCALES.length);
  });

  it("the daily check asks nobody, but a skill that is already marked as revoked still leaves the agents", async () => {
    const at = join(dir, "weekly-report"); mkdirSync(at);
    writeFileSync(join(at, LOCK_FILE), JSON.stringify({ name: "weekly-report", version: "1.0.0", revoked: { reason: "x", at: "" } }));
    const setAgentSkills = vi.fn(), fetchList = vi.fn(), fetchKeyChange = vi.fn();
    const store = { listCompanies: () => [{ id: "c" }], listAgents: () => [{ id: "a", name: "A" }], agentSkills: () => ["weekly-report", "own"], setAgentSkills };
    await expect(refreshRevocations({ skillsDir: dir, store, notify: vi.fn(), fetchList, fetchKeyChange })).resolves.toEqual(["weekly-report"]);
    expect(setAgentSkills).toHaveBeenCalledWith("a", ["own"]);
    expect(fetchList).not.toHaveBeenCalled();
    expect(fetchKeyChange).not.toHaveBeenCalled();
  });
});

describe("closed local catalog", () => {
  const declaration = { access: "free" as const, sourceRef: "a".repeat(40), sourceRepo: "acme/report" };
  function fixture(content = JSON.stringify(declaration), trust = "VERIFIED") {
    const original = pkg();
    const files = JSON.parse(original.bundle).files;
    if (content) files.push({ path: "catalog.json", content });
    const item = pkg(original.name, original.version, files);
    const proof = signed({ ...JSON.parse(item.signedManifest), trust });
    const row = { ...declaration, name: item.name, version: item.version, publisher: "acme", sha256: item.sha256 };
    return { row, item: { ...item, signedManifest: proof.text, signature: proof.signature } };
  }
  const { row, item } = fixture();

  it("rehearses metadata only and leaves the actual catalog closed", () => {
    expect(previewCatalog([row], [item], revocationList([]), KEY)).toEqual([row]);
    expect(localCatalog).toEqual([]);
    expect(Object.isFrozen(localCatalog)).toBe(true);
  });

  describe("the registry's signed catalog (EK3-03)", () => {
    const skill = { ...row, license: "MIT" };
    const catalog = (over: Record<string, unknown> = {}) => {
      const proof = signed({ version: 1, kind: "skill-catalog", issuedAt: new Date().toISOString(), count: 1, skills: [skill], ...over });
      return { signedCatalog: proof.text, signature: proof.signature };
    };
    const refused = (answer: unknown, key = KEY) => expect(() => openCatalog(answer, [], key)).toThrow("does not verify");

    it("is off until it is switched on", () => {
      expect(skillStoreEnabled({})).toBe(false);
      expect(skillStoreEnabled({ BRAAVO_SKILL_STORE: "true" })).toBe(false);
      expect(skillStoreEnabled({ BRAAVO_SKILL_STORE: "1" })).toBe(true);
    });

    it("shows what the registry signed, without what was revoked since", () => {
      expect(openCatalog(catalog(), [], KEY).skills).toEqual([skill]);
      const gone = { name: row.name, version: "9.9.9", sha256: row.sha256, reason: "x", revokedAt: new Date().toISOString() };
      expect(openCatalog(catalog(), [gone], KEY).skills).toEqual([]);
    });

    it("shows nothing without a valid, fresh and complete signature", () => {
      const good = catalog();
      refused(null); refused({}); refused(good, "");
      refused({ ...good, signature: "" });
      refused({ ...good, signedCatalog: good.signedCatalog.replace("MIT", "ISC") });
      refused(catalog({ issuedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }));
      refused(catalog({ issuedAt: new Date(Date.now() + 600_000).toISOString() }));
      refused(catalog({ count: 2 }));
      refused(catalog({ count: 2, skills: [skill, skill] }));
      refused(catalog({ skills: [{ ...skill, license: "MIT\u001b[31m" }] }));
      refused(catalog({ kind: "other" }));
    });

    it("is never taken for a revocation list, nor the other way round", () => {
      const empty = catalog({ count: 0, skills: [] });
      expect(() => verifyRevocations({ issuedAt: "", entries: [], signedList: empty.signedCatalog, signature: empty.signature }, KEY)).toThrow("revocation list");
      const list = revocationList([]);
      refused({ signedCatalog: list.signedList, signature: list.signature });
    });

    it("tells a package that holds from one that does not", () => {
      expect(checkCatalogSkill(skill, item, revocationList([]), KEY)).toBe(true);
      expect(checkCatalogSkill({ ...skill, sourceRef: "b".repeat(40) }, item, revocationList([]), KEY)).toBe(false);
      expect(checkCatalogSkill(skill, { ...item, signature: "" }, revocationList([]), KEY)).toBe(false);
    });
  });

  it("requires unique, complete and exact curator records", () => {
    for (const change of [{ access: "paid" }, { price: 1 }, { publisher: "other" }, { version: "2.0.0" },
      { sourceRepo: "" }, { sourceRef: "main" }, { sourceRef: "b".repeat(40) }, { sha256: "0".repeat(64) }]) {
      expect(previewCatalog([{ ...row, ...change } as typeof row], [item], revocationList([]), KEY)).toEqual([]);
    }
    expect(previewCatalog([row, row], [item, item], revocationList([]), KEY)).toEqual([]);
    expect(previewCatalog([row], [], revocationList([]), KEY)).toEqual([]);
  });

  it.each(["bad_owner/report", "a".repeat(40) + "/report", "acme/" + "x".repeat(101), "acme/.."])(
    "rejects invalid source %s even when signed and reviewed",
    (sourceRepo) => {
      const sample = fixture(JSON.stringify({ ...declaration, sourceRepo }));
      expect(previewCatalog([{ ...sample.row, sourceRepo }], [sample.item], revocationList([]), KEY)).toEqual([]);
    },
  );

  it("requires a verified publisher and an unambiguous signed free declaration", () => {
    for (const sample of [fixture(""), fixture(undefined, "COMMUNITY"), fixture("{"),
      fixture(JSON.stringify({ ...declaration, access: "paid" })),
      fixture(JSON.stringify(declaration).replace("{", '{"access":"paid",'))]) {
      expect(previewCatalog([sample.row], [sample.item], revocationList([]), KEY)).toEqual([]);
    }
  });

  it("rejects tampering, missing trust, stale or invalid evidence and revoked hashes or versions", () => {
    const now = new Date().toISOString();
    const entry = { name: row.name, version: row.version, sha256: row.sha256, reason: "test", revokedAt: now };
    for (const list of [revocationList([{ ...entry, version: "2.0.0" }]),
      revocationList([{ ...entry, sha256: "0".repeat(64) }]), revocationList([], new Date(0).toISOString()),
      { ...revocationList([]), signature: "" }]) {
      expect(previewCatalog([row], [item], list, KEY)).toEqual([]);
    }
    expect(previewCatalog([row], [item], revocationList([]), "")).toEqual([]);
    for (const change of [{ bundle: item.bundle + " " }, { signature: "" }]) {
      expect(previewCatalog([row], [{ ...item, ...change }], revocationList([]), KEY)).toEqual([]);
    }
  });
});

describe("standby key rotation (EK3-01 J)", () => {
  const standbyPair = generateKeyPairSync("ed25519");
  const STANDBY = standbyPair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const text = JSON.stringify({ version: 1, kind: "registry-key-rotation", from: KEY, to: STANDBY, issuedAt: "2026-12-21T12:00:00.000Z" });
  const rotation = { signedRotation: text, signature: sign(null, Buffer.from(text), standbyPair.privateKey).toString("base64") };
  const forged = { signedRotation: text, signature: sign(null, Buffer.from(text), privateKey).toString("base64") };
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rot-")); vi.stubEnv("BRAAVO_SKILL_STORE", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); pinKey = ""; standbyPin = ""; loadKeyRotation(dir); rmSync(dir, { recursive: true, force: true }); });

  it("without a standby pin nothing changes and a rotation is refused", () => {
    pinKey = KEY; loadKeyRotation(dir);
    expect(builtinPin()).toBe(KEY);
    expect(() => acceptKeyRotation(dir, rotation)).toThrow(MarketError);
    expect(builtinPin()).toBe(KEY);
  });

  it("a rotation signed by the standby moves trust: old active signatures stop verifying, standby signatures verify, and it survives a reload", () => {
    pinKey = KEY; standbyPin = STANDBY; loadKeyRotation(dir);
    const s = (k: typeof privateKey) => sign(null, Buffer.from("x"), k).toString("base64");
    expect(builtinPin()).toBe(KEY);
    expect(verifySignature("x", s(privateKey), builtinPin())).toBe(true);
    expect(() => acceptKeyRotation(dir, forged)).toThrow(MarketError);
    expect(builtinPin()).toBe(KEY);
    acceptKeyRotation(dir, rotation);
    expect(builtinPin()).toBe(STANDBY);
    expect(registryKey()).toBe(STANDBY);
    expect(verifySignature("x", s(privateKey), builtinPin())).toBe(false);
    expect(verifySignature("x", s(standbyPair.privateKey), builtinPin())).toBe(true);
    loadKeyRotation(mkdtempSync(join(tmpdir(), "rot-empty-")));
    expect(builtinPin()).toBe(KEY);
    loadKeyRotation(dir);
    expect(builtinPin()).toBe(STANDBY);
  });

  it("an old-key revocation list is refused after rotation", () => {
    pinKey = KEY; standbyPin = STANDBY; loadKeyRotation(dir);
    acceptKeyRotation(dir, rotation);
    const list = signed({ version: 1, issuedAt: new Date().toISOString(), count: 0, entries: [] });
    expect(() => verifyRevocations({ issuedAt: "", entries: [], signedList: list.text, signature: list.signature }, builtinPin())).toThrow(MarketError);
  });

  it("a malformed non-empty active pin keeps the market closed even with an operator key", () => {
    pinKey = "malformed"; vi.stubEnv("BRAAVO_SKILL_REGISTRY_KEY", KEY); loadKeyRotation(dir);
    expect(registryKey()).toBe("");
    vi.unstubAllEnvs();
  });

  it("a rotation already absorbed by a newer build (its target is now the active pin) is ignored, not treated as damage", () => {
    pinKey = KEY; standbyPin = STANDBY; loadKeyRotation(dir);
    acceptKeyRotation(dir, rotation);
    const NEXT = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    pinKey = STANDBY; standbyPin = NEXT; loadKeyRotation(dir);
    expect(builtinPin()).toBe(STANDBY);
    expect(marketAvailable()).toBe(true);
  });

  it("a damaged rotation file closes the market instead of reviving the retired key", () => {
    pinKey = KEY; standbyPin = STANDBY; loadKeyRotation(dir);
    acceptKeyRotation(dir, rotation);
    writeFileSync(join(dir, ".key-rotation.json"), "{broken");
    loadKeyRotation(dir);
    expect(builtinPin()).toBe("");
    expect(registryKey()).toBe("");
    expect(marketAvailable()).toBe(false);
    rmSync(join(dir, ".key-rotation.json"));
    loadKeyRotation(dir);
    expect(builtinPin()).toBe(KEY);
  });

  it("fetches a published change: the old key is refused from then on and the registry is not asked again", async () => {
    pinKey = KEY; standbyPin = STANDBY;
    const get = vi.fn(async (path: string) => ({ status: path === "/skills/key-rotation" ? 200 : 500, body: rotation as unknown }));
    await syncKeyRotation(dir, () => fetchKeyRotation(get));
    expect(builtinPin()).toBe(STANDBY);
    expect(() => verifyPackage(pkg(), pkg())).toThrow("signature does not verify");
    await syncKeyRotation(dir, () => fetchKeyRotation(get));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks nothing without two pins, and keeps the active key when there is no change", async () => {
    const ask = vi.fn(async () => null);
    for (const [a, s] of [["", ""], [KEY, ""], ["", STANDBY]]) { pinKey = a; standbyPin = s; await syncKeyRotation(dir, ask); }
    expect(ask).not.toHaveBeenCalled();
    pinKey = KEY; standbyPin = STANDBY;
    await syncKeyRotation(dir, () => fetchKeyRotation(async () => ({ status: 404, body: {} })));
    expect(builtinPin()).toBe(KEY);
  });

  it("stops on a change it cannot confirm or an unclear answer, and stores nothing", async () => {
    pinKey = KEY; standbyPin = STANDBY;
    for (const bad of [forged, {}, "x", { ...rotation, signature: "" }]) await expect(syncKeyRotation(dir, async () => bad)).rejects.toThrow("cannot confirm");
    for (const answer of [{ status: 503, body: {} }, { status: 200, body: "<html>" }, { status: 200, body: null }, { status: 200, body: {} }]) await expect(syncKeyRotation(dir, () => fetchKeyRotation(async () => answer))).rejects.toThrow("could not say");
    await expect(syncKeyRotation(dir, () => fetchKeyRotation(async () => { throw new TypeError("fetch failed"); }))).rejects.toThrow("fetch failed");
    expect(existsSync(join(dir, ".key-rotation.json"))).toBe(false);
    expect(builtinPin()).toBe(KEY);
  });

  it("ignores the change a newer build has already absorbed, and repairs a damaged file from a good answer", async () => {
    pinKey = STANDBY; standbyPin = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    await syncKeyRotation(dir, async () => rotation);
    expect(builtinPin()).toBe(STANDBY);
    pinKey = KEY; standbyPin = STANDBY;
    writeFileSync(join(dir, ".key-rotation.json"), "{");
    loadKeyRotation(dir);
    expect(builtinPin()).toBe("");
    await syncKeyRotation(dir, async () => rotation);
    expect(builtinPin()).toBe(STANDBY);
  });

  it("the daemon follows a published change before it reads the list", async () => {
    pinKey = KEY; standbyPin = STANDBY;
    const list = JSON.stringify({ version: 1, count: 0, issuedAt: new Date().toISOString(), entries: [] });
    const byStandby = { issuedAt: "", entries: [], signedList: list, signature: sign(null, Buffer.from(list), standbyPair.privateKey).toString("base64") };
    const deps = { skillsDir: dir, notify: vi.fn(), store: { listCompanies: () => [], listAgents: () => [], agentSkills: () => [], setAgentSkills: vi.fn() }, fetchList: async () => byStandby };
    await expect(refreshRevocations(deps)).rejects.toThrow("signature does not verify");
    const askList = vi.fn(async () => byStandby);
    await expect(refreshRevocations({ ...deps, fetchList: askList, fetchKeyChange: async () => { throw new Error("503"); } })).rejects.toThrow("signature does not verify");
    expect(askList).toHaveBeenCalledTimes(1);
    await expect(refreshRevocations({ ...deps, fetchKeyChange: async () => rotation })).resolves.toEqual([]);
  });

  it("is asked by the commands and by the daemon", () => {
    const src = readFileSync(join(__dirname, "..", "..", "braavo.ts"), "utf8");
    expect(src).toMatch(/REGISTRY_ACTIONS\.includes\(action\)\) await syncKey\(\);\s+market\.gateSkillsAction/);
    expect(src).toMatch(/action === "check"\) \{\s+\/\/[^\n]*\n\s+await syncKey\(\)\.catch\(/);
    expect(src).toMatch(/=== "official"\) await syncKey\(\)[^\n]*\n\s+const [^\n]*loadReviewedRun/);
    expect(src).toContain("fetchKeyChange: () => skillMarket.fetchKeyRotation(");
  });
});
