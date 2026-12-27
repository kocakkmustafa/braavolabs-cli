import { z } from "zod";
import { permissionReport } from "../permission-contract";
import { installAuthority, type InstallAuthority, type InstallTarget, type IssuerSession } from "./skill-authority";
import { DatabaseSync } from "node:sqlite";
import { t } from "../forge/locale";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isSkillName, parseSkillFile } from "./skills";

/**
 * Community skills (registry client). A package from the registry is installed only when:
 *
 *   1. the registry's ed25519 signature over its manifest verifies with the key this CLI
 *      ships with (SKILL_REGISTRY_PUBLIC_KEY),
 *   2. the manifest names the package and version that were asked for,
 *   3. the bundle hashes to the manifest's SHA-256, and every file matches the manifest's
 *      path, size and hash,
 *   4. signed revocations, current scan, grant and single-use approval all pass.
 *
 * Installed packages live next to the user's own skills (~/.braavo/skills/<name>/) with a
 * `.braavo-skill.json` lock. A revoked package's lock is marked `revoked`; SkillRegistry
 * then skips it (no network when a prompt is built), and the daemon drops it from agents.
 * Files are removed only when the user says so (`braavo skills remove`).
 */

import { SKILL_REGISTRY_PUBLIC_KEY } from "./skill-registry-key";
import { absorbed, builtinPins, effectivePin, loadRotation, pinsComplete, rotationFileInvalid, saveRotation, spkiKey, verifyRotation, verifySignature, type KeyRotation } from "./skill-registry-pins";
export { SKILL_REGISTRY_PUBLIC_KEY, verifySignature };

// A verified standby rotation (EK3-01 J) loaded from the skills folder; null means the active pin is in force.
let rotation: KeyRotation | null = null;
// A rotation file that exists but does not verify closes the market: never fall back to the retired key.
let rotationBroken = false;
/** Load the stored key rotation for this skills folder (call before using the market). Invalid or absent: active pin. */
export function loadKeyRotation(skillsDir: string): void {
  rotation = loadRotation(skillsDir, builtinPins());
  rotationBroken = !rotation && rotationFileInvalid(skillsDir, builtinPins());
}
/** Verify and store a rotation, then use it. Throws MarketError when it does not verify. */
export function acceptKeyRotation(skillsDir: string, next: KeyRotation): void {
  try { saveRotation(skillsDir, next, builtinPins()); } catch (e) { throw new MarketError((e as Error).message); }
  loadKeyRotation(skillsDir);
  if (rotationBroken || builtinPin() !== builtinPins().standby) throw new MarketError("the key rotation was stored but is not in force; check the skills folder");
}
/**
 * Ask the registry whether its key changed, before anything it signed is used (EK3-01). `fetchChange`
 * returns the published statement, or null when the registry has none. No request in a build
 * without both pins, or once the change is in force. A statement this build cannot follow stops the
 * command: the registry signs with a key that is unknown here.
 */
export async function syncKeyRotation(skillsDir: string, fetchChange: () => Promise<unknown>): Promise<void> {
  loadKeyRotation(skillsDir);
  const pins = builtinPins();
  if (rotation || !pinsComplete(pins)) return;
  const answer = await fetchChange();
  if (answer === null) return;
  const next = z.object({ signedRotation: z.string().max(4096), signature: z.string().max(200) }).safeParse(answer);
  if (next.success && absorbed(next.data, pins)) return;
  if (!next.success || !verifyRotation(next.data, pins)) throw new MarketError(t("The registry changed its key in a way this version cannot confirm. Update braavo and try again."));
  acceptKeyRotation(skillsDir, next.data);
}
/** The published key change over `get` (path to status and body); null when the registry has none. */
export async function fetchKeyRotation(get: (path: string) => Promise<{ status: number; body: unknown }>): Promise<unknown> {
  const { status, body } = await get("/skills/key-rotation");
  if (status === 404) return null;
  // A 200 without any statement comes from something in between, such as the sign-in page of a network.
  if (status !== 200 || !body || typeof body !== "object" || !("signedRotation" in body)) throw new KeyAnswerUnclear(t("The registry could not say whether its key changed. Try again later."));
  return body;
}
/** This build's trusted pin now: the standby after a verified rotation, else the active pin; "" while unpinned. */
export const builtinPin = (): string => rotationBroken ? "" : effectivePin(builtinPins(), rotation);
// An explicit operator key is for unpinned builds only. Never learn trust from a response.
export const registryKey = () => rotationBroken ? "" : builtinPin() || (builtinPins().active ? "" : (process.env.BRAAVO_SKILL_REGISTRY_KEY ?? "").trim());

const registryPublicKey = spkiKey;

/** Community skills can be used only when a registry key is present (this build's, or BRAAVO_SKILL_REGISTRY_KEY in a build without an active pin). */
export const marketAvailable = (key = registryKey()): boolean => !!registryPublicKey(key);
/** Call before any registry network request; throws a clear MarketError while the key is empty. */
export function assertMarketAvailable(key = registryKey()): void {
  if (!marketAvailable(key)) throw new MarketError("community skills are not available in this build yet (no registry key); install your own skills with `braavo skills add-dir <path>`");
}
/** `braavo skills` actions that talk to the registry. */
export const REGISTRY_ACTIONS = ["store", "search", "info", "install", "update", "recover"];
/** Everything about community skills is off until BRAAVO_SKILL_STORE=1; a built-in key alone opens nothing (EK3-01). */
export const skillStoreEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_SKILL_STORE === "1";
/**
 * Call before any request, also the one about a changed key: throws while the store is off. `check` stays
 * for whoever already has a community skill, so that a revocation can still reach it.
 */
export function assertStoreOpen(action: string, skillsDir: string): void {
  if (skillStoreEnabled()) return;
  if (REGISTRY_ACTIONS.includes(action) || (action === "check" && !installed(skillsDir).size)) {
    throw new MarketError(t("Community skills are switched off in this version. Your own skills still work: {0}", "braavo skills add-dir <path>"));
  }
}
/** Gate for a `braavo skills <action>`; throws before any request for registry actions while the key is empty. */
export function gateSkillsAction(action: string, key = registryKey()): void {
  if (REGISTRY_ACTIONS.includes(action)) assertMarketAvailable(key);
  if (["install", "update", "recover"].includes(action)) assertMarketAvailable(builtinPin());
}
/** Usage line for `braavo skills`; the registry commands appear only while the store is on and a key is there. */
export function skillsUsage(open = skillStoreEnabled() && marketAvailable()): string {
  return open
    ? "usage: braavo skills [list] | show <name> | add-dir <path> | rm-dir <path> | from-run <runId> --name <name> --out <new-folder> | check-draft <folder> | search <words> | info <name> | install <name>[@version] [--yes] | update [<name>] [--yes] | recover <name> [--yes] | remove <name> --yes | report <name> --reason <text> [--high] [--version <v>] | check [--json]"
    : "usage: braavo skills [list] | show <name> | add-dir <path> | rm-dir <path> | from-run <runId> --name <name> --out <new-folder> | check-draft <folder> | remove <name> --yes | report <name> --reason <text> [--high] [--version <v>] | check [--json]";
}

export const LOCK_FILE = ".braavo-skill.json";
const REVOCATIONS_FILE = ".revocations.json";
export const REVOCATIONS_MAX_AGE_MS = 24 * 60 * 60_000;

export class MarketError extends Error {}
/** The registry gave no clear answer about its key: a failed request, not a refused key. */
export class KeyAnswerUnclear extends MarketError {}

/** Text from the registry on its way to a terminal: no control characters and no reversed reading order; line breaks stay. */
export const registryText = (text: unknown): string => String(text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "\uFFFD");
/** The same on one line, so a name or description cannot add a line of its own. */
export const registryLine = (text: unknown): string => registryText(text).replace(/\s+/g, " ");

export interface ManifestFile { path: string; size: number; sha256: string }
export interface Manifest { name: string; version: string; sha256: string; publisher: string; trust: string; approvedAt: string; files: ManifestFile[] }
export interface RegistryPackage { name: string; version: string; sha256: string; bundle: string; signedManifest: string; signature: string }
export interface Lock { name: string; version: string; sha256: string; publisher: string; trust: string; signedManifest: string; signature: string; installedAt: string; revoked?: { reason: string; at: string } }
export interface Revocation { name: string; version: string; sha256: string; reason: string; revokedAt: string }
export interface RevocationList { issuedAt: string; entries: Revocation[]; signedList: string; signature: string }

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const safePath = (p: string) => !!p && !p.startsWith("/") && !p.includes("\\") && p.split("/").every(s => s && s !== "." && s !== ".." && !s.startsWith("."));

/** All four checks; returns the manifest and the files to write. Throws MarketError with the reason. */
export function verifyPackage(pkg: RegistryPackage, want: { name: string; version?: string }, key = registryKey()): { manifest: Manifest; files: Array<{ path: string; content: string }> } {
  if (!key) throw new MarketError("this build has no registry key yet; community skills cannot be installed");
  if (!verifySignature(pkg.signedManifest, pkg.signature, key)) throw new MarketError("the registry signature does not verify");
  const manifest = JSON.parse(pkg.signedManifest) as Manifest;
  if (manifest.name !== pkg.name || manifest.version !== pkg.version || manifest.name !== want.name || (want.version && manifest.version !== want.version)) throw new MarketError("the signed manifest is for another skill or version");
  if (sha256(pkg.bundle) !== manifest.sha256 || pkg.sha256 !== manifest.sha256) throw new MarketError("the package does not match its signed hash");
  let bundle: { format?: number; files?: Array<{ path: string; content: string }> };
  try { bundle = JSON.parse(pkg.bundle); } catch { throw new MarketError("the package is not a skill bundle"); }
  const files = bundle.files ?? [];
  if (bundle.format !== 1 || files.length !== manifest.files.length) throw new MarketError("the package files do not match the manifest");
  const paths = new Set<string>();
  files.forEach((f, i) => {
    const m = manifest.files[i];
    if (typeof f.content !== "string" || paths.has(f.path) || f.path !== m.path || !safePath(f.path) || Buffer.byteLength(f.content) !== m.size || sha256(f.content) !== m.sha256) throw new MarketError(`file ${f.path} does not match the manifest`);
    paths.add(f.path);
  });
  const skill = files.find(f => f.path === "SKILL.md");
  if (!skill || parseSkillFile(skill.content)?.meta.name !== manifest.name) throw new MarketError("SKILL.md does not name this skill");
  return { manifest, files };
}

export function readLock(dir: string): Lock | null {
  try { return JSON.parse(readFileSync(join(dir, LOCK_FILE), "utf8")) as Lock; } catch { return null; }
}

// Only discard a backup if every entry belongs to the signed install.
function pristine(dir: string, name: string, key: string, expectedLock?: Lock): boolean {
  try {
    if (!lstatSync(join(dir, LOCK_FILE)).isFile()) return false;
    const lock = readLock(dir);
    if (!lock || (expectedLock && JSON.stringify(lock) !== JSON.stringify(expectedLock)) || !verifySignature(lock.signedManifest, lock.signature, key)) return false;
    const manifest = JSON.parse(lock.signedManifest) as Manifest;
    if (manifest.name !== name || lock.name !== name || lock.version !== manifest.version ||
        lock.sha256 !== manifest.sha256 || lock.publisher !== manifest.publisher || lock.trust !== manifest.trust ||
        !manifest.files.some(f => f.path === "SKILL.md")) return false;
    const expectedFiles = new Map(manifest.files.map(f => [f.path, f]));
    const folders = new Set<string>();
    for (const path of expectedFiles.keys()) {
      for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) folders.add(path.slice(0, i));
    }
    const pending = [""];
    while (pending.length) {
      const prefix = pending.pop()!;
      for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
        const path = prefix + entry.name;
        if (path === LOCK_FILE) continue;
        if (entry.isDirectory() && folders.has(path)) {
          pending.push(path + "/");
          continue;
        }
        const expected = expectedFiles.get(path);
        if (!entry.isFile() || !expected || lstatSync(join(dir, path)).size !== expected.size) return false;
        const bytes = readFileSync(join(dir, path));
        if (createHash("sha256").update(bytes).digest("hex") !== expected.sha256) return false;
        if (path === "SKILL.md" && parseSkillFile(bytes.toString("utf8"))?.meta.name !== name) return false;
        expectedFiles.delete(path);
      }
    }
    return expectedFiles.size === 0;
  } catch { return false; }
}

const identity = z.string().min(1).max(256).refine(v => !/\s/.test(v));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// Validate the issuer's single skill through the same v2 request rules as
// preview. Only the schema is reused, never a review file or preview verdict.
const scope = z.strictObject({
  kind: z.literal("skill"), target: identity, version: identity,
  permissions: z.array(identity).min(1).max(50),
}).refine(row => {
  try {
    permissionReport(JSON.stringify({
      schemaVersion: "2", name: row.target, version: row.version, description: null,
      syntheticDataRef: null, agents: [], pipelines: [], connectorRequests: [], pluginRequests: [],
      skillRequests: [{ name: row.target, version: row.version, permissions: row.permissions }],
    }));
    return true;
  } catch { return false; }
});
const decision = z.strictObject({
  contract: z.literal("g28.v1"), scope, principal: identity, policyRevision: identity,
  operation: z.enum(["install", "update", "recover"]), sha256: digest, manifestHash: digest,
  scan: z.literal("clean"), scanRevision: identity, granted: z.literal(true),
  revocationsHash: digest,
});
const approval = z.strictObject({
  id: identity, approved: z.literal(true), expiresAt: z.int(), decision,
});

/**
 * The permission source of a registry skill: the one `permissions:` line of the
 * signed SKILL.md front matter, in declared order. Never accepts more than the
 * platform issuer (skill-install/contract.ts, declaredPermissions). Our identifier
 * rules (permission-contract.ts) and quote handling are stricter for a few names.
 * Null when the line is missing, repeated or invalid, or our own reader disagrees.
 */
export function declaredPermissions(skillMd: string, name: string, version: string): string[] | null {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd)?.[1] ?? "";
  const lines = block.split(/\r?\n/).filter(l => /^permissions\s*:/.test(l));
  if (lines.length !== 1 || !lines[0].startsWith("permissions:")) return null;
  const value = lines[0].slice("permissions:".length).trim().replace(/^["']|["']$/g, "").trim();
  if (value !== parseSkillFile(skillMd)?.meta.permissions?.trim()) return null;
  const parsed = scope.safeParse({ kind: "skill", target: name, version, permissions: value.split(",").map(p => p.trim()) });
  return parsed.success ? parsed.data.permissions : null;
}

/** The declared permissions, or a MarketError; call before asking the user or the issuer. */
export function requirePermissions(skillMd: string, name: string, version: string): string[] {
  const permissions = declaredPermissions(skillMd, name, version);
  if (!permissions) throw new MarketError("this skill cannot be authorized: SKILL.md has no valid permissions line, or a name in it is not allowed");
  return permissions;
}

async function authorize(operation: InstallTarget["operation"], lock: RegistryPackage | Lock, skillMd: string, session?: IssuerSession) {
  const denied = (cause?: unknown) => new MarketError("Missing current skill installation authorization", { cause });
  const permissions = requirePermissions(skillMd, lock.name, lock.version);
  const target = { operation, target: lock.name, version: lock.version, sha256: lock.sha256,
    manifestHash: sha256(lock.signedManifest) };
  let issuer: InstallAuthority | undefined;
  try { issuer = await installAuthority({ ...target, permissions: [...permissions] }, session); } catch (error) { throw denied(error); }
  if (!issuer) throw denied();
  const current = decision.safeParse(issuer.current);
  const proof = approval.safeParse(issuer.approval);
  if (!current.success || !proof.success) throw denied();
  const d = current.data;
  if (d.scope.kind !== "skill" || d.scope.target !== target.target || d.scope.version !== target.version ||
      JSON.stringify(d.scope.permissions) !== JSON.stringify(permissions) ||
      d.operation !== operation || d.sha256 !== target.sha256 || d.manifestHash !== target.manifestHash ||
      d.revocationsHash !== sha256(issuer.revocations.signedList) ||
      JSON.stringify(d) !== JSON.stringify(proof.data.decision)) throw denied();
  const entries = verifyRevocations(issuer.revocations, builtinPin());
  if (isRevoked(entries, lock)) throw new MarketError("revoked skill");
  if (proof.data.expiresAt <= Date.now()) throw denied();
  let spent = false;
  try { spent = await issuer.consume(proof.data.id); } catch (error) { throw denied(error); }
  if (spent !== true) throw denied();
}

/**
 * Write a verified package to <skillsDir>/<name>, replacing an earlier registry install of
 * it; a skill the user wrote by hand (no lock) is never overwritten.
 */
export async function installPackage(skillsDir: string, verified: { manifest: Manifest; files: Array<{ path: string; content: string }> }, pkg: RegistryPackage, now = () => new Date(),
  onBackup = (path: string) => console.error(t("Previous skill may contain local changes. Backup kept at {0}", path)),
  key = registryKey(), session?: IssuerSession): Promise<string> {
  pkg = { ...pkg };
  const { manifest, files } = verifyPackage(pkg, verified.manifest, builtinPin());
  if (!isSkillName(manifest.name)) throw new MarketError("invalid skill name");
  const target = join(skillsDir, manifest.name);
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true });
  const initial = stat(target);
  const refuseRevoked = () => {
    const prior = initial?.isDirectory() && readLock(target);
    if (prior && prior.revoked && (prior.version === manifest.version || prior.sha256 === manifest.sha256)) {
      throw new MarketError("cannot reinstall a revoked skill version");
    }
  };
  refuseRevoked();
  if (initial && (!initial.isDirectory() || readLock(target)?.name !== manifest.name)) {
    throw new MarketError(`${target} is your own skill; rename it or remove it first`);
  }

  await authorize(initial ? "update" : "install", pkg, files.find(f => f.path === "SKILL.md")!.content, session);
  // The daemon may have marked the installed copy revoked in place while the issuer answered.
  refuseRevoked();
  // Keep both versions below a private directory. Discovery only scans direct children.
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(skillsDir, `.install-${process.pid}-`));
  const stage = join(work, "next");
  const old = join(work, "previous");
  let displaced = false;
  try {
    for (const f of files) {
      const path = join(stage, ...f.path.split("/"));
      mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(path, f.content, { mode: 0o600, flag: "wx" });
    }
    const lock: Lock = { name: manifest.name, version: manifest.version, sha256: manifest.sha256, publisher: manifest.publisher, trust: manifest.trust, signedManifest: pkg.signedManifest, signature: pkg.signature, installedAt: now().toISOString() };
    writeFileSync(join(stage, LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });

    const current = stat(target);
    if (current?.dev !== initial?.dev || current?.ino !== initial?.ino || current?.ctimeNs !== initial?.ctimeNs) {
      throw new MarketError(`Skill directory changed during installation: ${target}`);
    }
    if (initial) {
      renameSync(target, old);
      displaced = true;
      const moved = stat(old);
      if (moved?.dev !== initial.dev || moved.ino !== initial.ino || readLock(old)?.name !== manifest.name) {
        throw new MarketError(`Skill directory changed during installation: ${target}`);
      }
    }
    if (stat(target)) throw new MarketError(`Skill directory already exists: ${target}`);
    renameSync(stage, target);
    if (displaced && !pristine(old, manifest.name, key)) {
      // Activation committed. A failed notification must never trigger rollback.
      try { onBackup(old); } catch { /* best effort */ }
    } else {
      displaced = false;
    }
    return target;
  } catch (error) {
    if (displaced) {
      try {
        if (stat(target)) throw new MarketError(`Skill directory already exists: ${target}`);
        renameSync(old, target);
        displaced = false;
      } catch (restoreError) {
        throw new MarketError(`Install failed. Previous skill preserved at ${old}`, {
          cause: new AggregateError([error, restoreError]),
        });
      }
    }
    throw error;
  } finally {
    // Never delete an unrestored backup or turn a committed swap into a reported failure.
    try { rmSync(displaced ? stage : work, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Only an interrupted swap has both directories. Retained backups after a
 * successful upgrade have no next directory and must never resurrect a removal. */
const recoveryBlocked = (path: string) => new MarketError(t("Cannot safely restore the previous skill. Backup: {0}", path));
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export function interruptedSkills(root: string, only?: string) {
  const candidates = new Map<string, { work: string; pid: number; ambiguous: boolean }>();
  if (!stat(root)?.isDirectory()) return candidates;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = /^\.install-(?:([1-9]\d*)-)?[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const work = join(root, entry.name);
    const next = join(work, "next");
    const old = join(work, "previous");
    if (!stat(old) || !stat(next)?.isDirectory() || !stat(join(next, LOCK_FILE))?.isFile()) continue;
    const name = readLock(next)?.name;
    if (!isSkillName(name) || (only && name !== only) || stat(join(root, name))) continue;
    candidates.set(name, { work, pid: Number(match[1] ?? 0), ambiguous: candidates.has(name) });
  }
  return candidates;
}

/** The lock and SKILL.md text of an unmodified signed install, else null. */
function signedSkill(dir: string, name: string, key: string): { lock: Lock; skillMd: string } | null {
  const lock = readLock(dir);
  if (!lock || !pristine(dir, name, key, lock)) return null;
  try {
    const skillMd = readFileSync(join(dir, "SKILL.md"), "utf8");
    const file = (JSON.parse(lock.signedManifest) as Manifest).files.find(f => f.path === "SKILL.md");
    return file && sha256(skillMd) === file.sha256 ? { lock, skillMd } : null;
  } catch { return null; }
}

// A user may have reinstalled and deliberately removed this skill since a crash.
// Only recover one explicitly selected backup; never activate it from a bulk update.
export async function recoverInterrupted(
  root: string, name: string, revocations: () => Promise<Revocation[]>,
  confirm: (name: string, permissions: string[]) => Promise<boolean>, key = registryKey(), session?: IssuerSession,
): Promise<string> {
  const candidate = isSkillName(name) && interruptedSkills(root, name).get(name);
  if (!candidate) throw new MarketError(t("No such skill: {0}", name));
  const { work, pid } = candidate;
  const old = join(work, "previous");
  const next = join(work, "next");
  const target = join(root, name);
  if (candidate.ambiguous) throw recoveryBlocked(old);
  if (pid) {
    let exited = false;
    try { process.kill(pid, 0); }
    catch (err) { exited = (err as NodeJS.ErrnoException).code === "ESRCH"; }
    if (!exited) throw recoveryBlocked(old);
  }
  const before = stat(old);
  const reviewed = before?.isDirectory() ? signedSkill(old, name, key) : null;
  if (!before || !reviewed || !await confirm(name, requirePermissions(reviewed.skillMd, name, reviewed.lock.version))) throw recoveryBlocked(old);
  const entries = await revocations();
  const current = interruptedSkills(root, name).get(name);
  const lock = readLock(old);
  const moved = stat(old);
  // The user agreed to one exact signed version; a swapped backup needs a new confirmation.
  if (!lock || lock.signedManifest !== reviewed.lock.signedManifest || key !== builtinPin() || current?.work !== work || current.ambiguous || !moved?.isDirectory() || moved.dev !== before.dev || moved.ino !== before.ino ||
      !pristine(old, name, key, lock) || !pristine(next, name, key)) throw recoveryBlocked(old);
  if (lock.name !== name || lock.revoked || isRevoked(entries, lock) || stat(target)) throw recoveryBlocked(old);
  await authorize("recover", lock, reviewed.skillMd, session);
  const final = stat(old);
  if (!final?.isDirectory() || final.dev !== before.dev || final.ino !== before.ino ||
      !pristine(old, name, key, lock) || stat(target)) throw recoveryBlocked(old);
  try { renameSync(old, target); } catch { throw recoveryBlocked(old); }
  return target;
}

/** Registry installs under skillsDir: name → lock. */
export function installed(skillsDir: string): Map<string, Lock> {
  const out = new Map<string, Lock>();
  let entries: string[] = [];
  try { entries = readdirSync(skillsDir); } catch { return out; }
  for (const e of entries) {
    if (e.startsWith(".")) continue;
    const lock = readLock(join(skillsDir, e));
    if (lock?.name === e) out.set(e, lock);
  }
  return out;
}

export type InstallVerdict = "verified" | "changed" | "revoked" | "unchecked";
export interface InstallState { name: string; dir: string; verdict: InstallVerdict; version?: string; publisher?: string }
/**
 * What this computer can say about each community skill (ENT-03), for the list in the app: signed by the
 * registry and unchanged, changed since, revoked, or not checkable without a registry key. The version
 * and publisher are named only when the signature covers them. `dir` says which folder is meant: another
 * folder may use the same name in its SKILL.md.
 */
export function installVerdicts(skillsDir: string, key = registryKey()): InstallState[] {
  return [...installed(skillsDir)].map(([name, lock]) => {
    const dir = join(skillsDir, name);
    if (lock.revoked) return { name, dir, verdict: "revoked" as const };
    if (!marketAvailable(key)) return { name, dir, verdict: "unchecked" as const };
    const found = signedSkill(dir, name, key);
    return found ? { name, dir, verdict: "verified" as const, version: found.lock.version, publisher: found.lock.publisher } : { name, dir, verdict: "changed" as const };
  });
}

// ── revocations ─────────────────────────────────────────────────────────────

const timestamp = (value: unknown) => {
  if (typeof value !== "string") return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
};

export function verifyRevocations(list: RevocationList, key = registryKey(), now = Date.now(), maxAgeMs = 60 * 60_000): Revocation[] {
  if (!verifySignature(list.signedList, list.signature, key)) throw new MarketError("the revocation list signature does not verify");
  const data = JSON.parse(list.signedList);
  const issued = timestamp(data?.issuedAt);
  if (data?.version !== 1 || !Array.isArray(data.entries) || data.count !== data.entries.length ||
      !Number.isFinite(issued) || issued > now + 60_000 || now - issued > maxAgeMs ||
      !data.entries.every((r: Revocation) => isSkillName(r?.name) && typeof r.version === "string" && r.version.length > 0 &&
        typeof r.sha256 === "string" && /^[a-f0-9]{64}$/.test(r.sha256) && typeof r.reason === "string" && Number.isFinite(timestamp(r.revokedAt)))) {
    throw new MarketError("invalid or stale signed revocation list");
  }
  return data.entries;
}

/** The cached list when it is fresh enough and still verifies; else null. */
export function cachedRevocations(skillsDir: string, maxAgeMs = REVOCATIONS_MAX_AGE_MS, now = Date.now(), key = registryKey()): { entries: Revocation[]; fetchedAt: number } | null {
  try {
    const raw = JSON.parse(readFileSync(join(skillsDir, REVOCATIONS_FILE), "utf8")) as { list: RevocationList; fetchedAt: number };
    if (!Number.isSafeInteger(raw.fetchedAt) || raw.fetchedAt > now || now - raw.fetchedAt > maxAgeMs) return null;
    return { entries: verifyRevocations(raw.list, key, now, maxAgeMs), fetchedAt: raw.fetchedAt };
  } catch { return null; }
}

/** Serialize the comparison and atomic replacement across CLI and daemon writers. */
export function saveRevocations(skillsDir: string, list: RevocationList, now = Date.now(), key = registryKey()): Revocation[] {
  const entries = verifyRevocations(list, key, now);
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const target = join(skillsDir, REVOCATIONS_FILE);
  const pending = target + ".pending";
  // SQLite releases this local writer lock on process exit, even after a crash.
  const mutex = new DatabaseSync(target + ".writer.sqlite");
  try {
    mutex.exec("BEGIN IMMEDIATE");
    // Compare signed issuance only. A competing writer may have fetched after our clock sample.
    let previous: RevocationList | undefined;
    try {
      previous = JSON.parse(readFileSync(target, "utf8"))?.list;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (previous && previous.signedList !== list.signedList && verifySignature(previous.signedList, previous.signature, key)) {
      const last = JSON.parse(previous.signedList);
      if (last?.version === 1 && timestamp(last.issuedAt) >= timestamp(JSON.parse(list.signedList).issuedAt)) {
        throw new MarketError("refusing an older or conflicting revocation list");
      }
    }
    // Only the lock holder may discard a partial write left by an interrupted process.
    rmSync(pending, { force: true });
    writeFileSync(pending, JSON.stringify({ list, fetchedAt: now }), { mode: 0o600, flag: "wx" });
    renameSync(pending, target);
    return entries;
  } finally {
    mutex.close();
  }
}

export const isRevoked = (entries: Revocation[], lock: { name: string; version: string; sha256: string }) =>
  entries.some(r => r.name === lock.name && (r.version === lock.version || r.sha256 === lock.sha256));

/** For texts that hold a release: is it on the last verified list, however old that is? A revocation is never taken back. */
export function releaseRevoked(skillsDir: string, release: { name: string; version: string; sha256: string }, key?: string): boolean {
  return isRevoked(cachedRevocations(skillsDir, Infinity, Date.now(), key)?.entries ?? [], release);
}

/** Mark revoked installs (their lock gets `revoked`); returns the names newly revoked. */
export function applyRevocations(skillsDir: string, entries: Revocation[], now = () => new Date()): string[] {
  const hit: string[] = [];
  for (const [name, lock] of installed(skillsDir)) {
    if (lock.revoked || !isRevoked(entries, lock)) continue;
    const reason = entries.find(r => r.name === lock.name && (r.version === lock.version || r.sha256 === lock.sha256))!.reason;
    writeFileSync(join(skillsDir, name, LOCK_FILE), `${JSON.stringify({ ...lock, revoked: { reason, at: now().toISOString() } }, null, 2)}\n`, { mode: 0o600 });
    hit.push(name);
  }
  return hit;
}

export interface RevocationDeps {
  skillsDir: string;
  fetchList(): Promise<RevocationList>;
  store: { listCompanies(): Array<{ id: string }>; listAgents(companyId: string): Array<{ id: string; name: string }>; agentSkills(agentId: string): string[]; setAgentSkills(agentId: string, skills: string[]): void };
  notify(title: string, body: string): void;
  /** The published key change, or null; asked before the list, which the new key signs. */
  fetchKeyChange?(): Promise<unknown>;
  key?: string;
}

/**
 * The daemon's daily check: fetch and verify the signed list, mark revoked installs, take
 * them off every agent and tell the user. A list that does not verify changes nothing.
 * With the store off nobody is asked; what is already marked as revoked still leaves the agents.
 */
export async function refreshRevocations(d: RevocationDeps): Promise<string[]> {
  // A rotation applied while the daemon runs takes effect at once; a published one is fetched.
  // An unclear answer about the key must not hold back a revocation the trusted key has signed.
  loadKeyRotation(d.skillsDir);
  const on = skillStoreEnabled();
  if (on && d.fetchKeyChange) await syncKeyRotation(d.skillsDir, d.fetchKeyChange).catch(() => undefined);
  const key = d.key ?? registryKey();
  if (!marketAvailable(key)) return [];
  const revoked = on ? applyRevocations(d.skillsDir, saveRevocations(d.skillsDir, await d.fetchList(), Date.now(), key)) : [];
  // A manual check may already have marked a lock, or a prior store update may have failed.
  const disabled = new Set([...installed(d.skillsDir)].filter(([, lock]) => lock.revoked).map(([name]) => name));
  if (!disabled.size) return revoked;
  // Another command may have marked the lock before: the user still hears it when it leaves an agent.
  const off = new Set(revoked);
  for (const company of d.store.listCompanies()) {
    for (const agent of d.store.listAgents(company.id)) {
      const skills = d.store.agentSkills(agent.id);
      const gone = skills.filter(s => disabled.has(s));
      if (!gone.length) continue;
      d.store.setAgentSkills(agent.id, skills.filter(s => !disabled.has(s)));
      gone.forEach(s => off.add(s));
    }
  }
  if (!off.size) return [];
  try { d.notify("Skill revoked", `${[...off].join(", ")}: switched off and removed from your agents. Delete with braavo skills remove.`); } catch { /* best effort */ }
  return [...off];
}
