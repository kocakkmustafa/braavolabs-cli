import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { t } from "../forge/locale";
import { digest } from "./external-catalog";
import { plainText } from "./project-formats";
import { mayMeanAnother, realPath } from "./real-place";
import { SCAN_RULES, scanSkill, type Finding, type SkillFile } from "./skill-scan";
import { LOCK_FILE, registryLine, registryText } from "./skill-market";
import { isSkillName, parseSkillFile, SkillError, type SkillRegistry } from "./skills";

/**
 * EK3-05: bring ONE chosen skill out of a Claude or Codex folder of this computer.
 *
 *   look    its texts are copied into one file, `~/.braavo/skills-waiting/<sha256>.json`. That is no skill folder, so no
 *           program reads it as a skill. The rules of the registry run over the copy on this computer; nothing is sent.
 *   yes     only the copy is used, never the source again. Its name is the digest of its content, so a yes that names it is
 *           a yes to exactly these files.
 *
 * Scripts, hooks, connectors and permission lines stay behind and are named, and so are words about trust. What was brought
 * stays "external-unverified": a mark of its own, never the lock, the signature or the badge of a skill from the registry.
 */
export type SkillSource = "claude" | "codex";
type Kind = "script" | "hook" | "connector" | "permission" | "trust" | "setting" | "link" | "size" | "unclear" | "other";
export interface LeftOut { kind: Kind; name: string; detail?: string }

const WAITING = "skills-waiting";
const MARK = ".braavo-external.json";
const TRUST = "external-unverified";
const LIMITS = { entries: 500, depth: 6, files: 64, file: 64 * 1024, total: 256 * 1024, leftOut: 200, waiting: 4 * 1024 * 1024 } as const;
const PLACES: Record<SkillSource, string[][]> = {
  claude: [[".claude", "skills"], ["skills"]],
  codex: [[".agents", "skills"], [".codex", "skills"], ["skills"]],
};

const TEXT = /\.(?:md|txt|json|ya?ml|csv)$/i;
const SCRIPT = /\.(?:[cm]?[jt]sx?|py|sh|bash|zsh|fish|ps1|psm1|bat|cmd|rb|pl|php|lua|go|rs|swift|applescript|scpt|exe|dll|so|dylib|jar|wasm)$/i;
const PART = /^[A-Za-z0-9_](?:[A-Za-z0-9._ -]{0,98}[A-Za-z0-9_-])?$/;

/** What a name alone says about a file or folder of the foreign skill; undefined: it may come along. */
function kindByName(name: string, folder: boolean): Kind | undefined {
  const plain = name.toLowerCase(), prose = !folder && /\.(?:md|txt)$/.test(plain);
  if (!prose && /^\.?hooks?(?:\.|$)/.test(plain)) return "hook";
  if (!prose && (/^\.?mcp(?:[._-]|$)/.test(plain) || (folder && plain === "connectors"))) return "connector";
  if (folder && (plain === "scripts" || plain === "bin")) return "script";
  // Codex keeps the tools and the looks of a skill in `agents/`, Claude the head of a package in `plugin.json`.
  if ((folder && plain === "agents") || /^(?:plugin|settings(?:\.local)?|marketplace)\.json$/.test(plain)) return "setting";
  if (!folder && SCRIPT.test(plain)) return "script";
  if (!PART.test(name) || mayMeanAnother(name) || (!folder && !TEXT.test(plain) && name !== "LICENSE")) return "other";
  return undefined;
}
/** A name that grants or starts something wherever it stands. One list for every kind of text. */
function grants(key: string): Kind | undefined {
  const kind = kindByKey(key);
  return kind === "hook" || kind === "connector" || kind === "permission" ? kind : /^scripts$/i.test(key) ? "script" : undefined;
}
/** Every name of a JSON text, one written twice too; undefined: no plain JSON. */
function jsonNames(text: string): string[] | undefined {
  try { JSON.parse(text); } catch { return undefined; }
  return [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(m => m[1]).map(m => JSON.parse(m[0].slice(0, -m[1]!.length)) as string);
}
/** A value that holds no name of its own: a block sign, one closed quoted text, a list of plain words, or plain words. */
const VALUE = /^(?:[|>][-+\d]*|"[^"\\]*"|'[^']*'|\[[^[\]{}:"'&*!?]*\]|[^\s"'[\]{}&*!?|>%@`](?:(?!:(?:\s|$)).)*)$/u;
const NAME = /^(?:"([^"\\]*)"|'([^']*)'|([\p{L}\p{N}_](?:[^:#{}[\]&*!|>'"%@`]){0,200}?))[ \t]*:(?:[ \t]+(.*))?$/u;
/**
 * Every name of a YAML text in its plainest form, line by line; undefined as soon as one line could mean something else. YAML has
 * many ways to write a name, and a list of them is never whole, so only what is known to be harmless counts as read.
 */
function yamlNames(text: string): string[] | undefined {
  const names: string[] = [];
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return undefined;
  for (const raw of text.split(/\r\n|[\n\r\x85\u2028\u2029]/)) {
    const line = raw.replace(/^[ \t]*(?:-[ \t]+)*/, "").trimEnd();
    if (!line || line === "-" || line === "---" || line.startsWith("#")) continue;
    const name = NAME.exec(line);
    if (name) names.push(name[1] ?? name[2] ?? name[3]!);
    const value = name ? (name[4] ?? "").trim() : line;
    if (value && !VALUE.test(value)) return undefined;
  }
  return names;
}
/** The names in the head of a text; none without a head; undefined: something like a head that cannot be read for certain. */
function headNames(text: string): string[] | undefined {
  const lines = text.replace(UNSEEN, "").trimStart().split(/\r\n|[\n\r]/), first = lines[0]!.trimEnd();
  if (!/^(?:---|\+\+\+|;;;|\{)/.test(first)) return [];
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  return first !== "---" || end < 0 || lines[end]!.startsWith(".") ? undefined : yamlNames(lines.slice(1, end).join("\n"));
}
/** Why a text stays behind; undefined only when it was read for certain and nothing in it grants or starts something. */
function kindByText(path: string, text: string): Kind | undefined {
  const plain = text.replace(/^\uFEFF/, "");
  if (plain.startsWith("#!")) return "script";
  if (path === "SKILL.md") return undefined; // its head is written anew
  const names = /\.json$/i.test(path) ? jsonNames(plain) : /\.ya?ml$/i.test(path) ? yamlNames(plain) : headNames(plain);
  return names ? names.map(grants).find(Boolean) : "unclear";
}
function kindByKey(key: string): Kind {
  const plain = key.toLowerCase();
  if (/hook/.test(plain)) return "hook";
  if (/mcp|connector/.test(plain)) return "connector";
  if (/tool|permission|allow|deny|grant|sandbox|approval/.test(plain)) return "permission";
  if (/trust|verif|sign|publisher|official|badge|scan/.test(plain)) return "trust";
  return "setting";
}

/** Signs without a look of their own. More than the rules look for, as those are the registry's; the sign that makes an emoji colourful may stay. */
const UNSEEN = /(?!\uFE0F)[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/gu;
/** Control signs, signs without a look and signs that turn the reading order, made visible. */
export const shownText = (text: string): string => registryText(text.replace(/\r\n/g, "\n")).replace(UNSEEN, "\uFFFD");
export const shownLine = (text: string): string => registryLine(shownText(text));
/** The first `max` signs, never half of a sign that takes two places. */
const cut = (text: string, max: number): string => text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
const KEPT = new Set(["name", "description", "license"]);
/** A line with which our own prompt names a release of the registry (skills.ts). Foreign text never carries one. */
const RELEASE = /<!--\s*registry\s+release(?:[^\n>]{0,160}-->)?/giu;

/** SKILL.md with a head of our own: name, description and license. Every other line of the foreign head is named as left out. */
function ownHead(text: string): { text: string; leftOut: LeftOut[] } | undefined {
  const parsed = parseSkillFile(text);
  if (!parsed) return undefined;
  const leftOut: LeftOut[] = [];
  // The same end as in parseSkillFile, so that no line falls between the two.
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? "";
  const kept: Record<string, string[]> = {};
  let open: LeftOut | undefined, lines: string[] | undefined;
  for (const line of head.split(/\r?\n/)) {
    const below = /^\s+["']?([A-Za-z_][\w.-]*)["']?[ \t]*:(.*)$/.exec(line);
    const key = /^(["']?)([A-Za-z_][\w.-]*)\1[ \t]*:(.*)$/.exec(line);
    if (key) {
      open = lines = undefined;
      // The last one of a name counts; an earlier one is named.
      if (KEPT.has(key[2]!) && !key[1] && kept[key[2]!]) leftOut.push({ kind: "setting", name: key[2]!, detail: kept[key[2]!]!.join(" ") });
      if (KEPT.has(key[2]!) && !key[1]) kept[key[2]!] = lines = [key[3]!.trim()];
      else leftOut.push(open = { kind: kindByKey(key[2]!), name: key[2]!, detail: key[3]!.trim() });
    } else if (!line.trim()) continue;
    else if (open) open.detail = `${open.detail} ${line.trim()}`.trim();
    else if (lines && below && grants(below[1]!)) leftOut.push({ kind: grants(below[1]!)!, name: below[1]!, detail: below[2]!.trim() });
    else if (lines && /^\s/.test(line)) lines.push(line.trim()); // a value may go on in the lines below it
    else leftOut.push({ kind: "setting", name: line.trim() });
  }
  const drop = (value: string) => {
    // Until none is left: what stands around one of them may close to another.
    for (let before = ""; before !== value;) { before = value; value = value.replace(RELEASE, found => { leftOut.push({ kind: "trust", name: "registry release", detail: found }); return ""; }); }
    return value.trim();
  };
  const one = (key: string, max: number) => {
    const [first = "", ...more] = kept[key] ?? [];
    const value = [...(more.length && /^[>|][-+\d]*$/.test(first) ? [] : [first]), ...more].join(" ").trim();
    const whole = drop((/^(["']).*\1$/.test(value) ? value.slice(1, -1) : value).replace(/\s+/g, " ")).replace(/\s+/g, " ");
    const short = cut(whole, max).trim();
    if (short !== whole) leftOut.push({ kind: "size", name: key, detail: whole.slice(short.length).trim() });
    return short;
  };
  // The name as the rules check it: their reader drops a lone quote too, ours would keep it and then find no skill of this name.
  const meta = { name: one("name", 200).replace(/^["'\s]+|["'\s]+$/g, ""), description: one("description", 1024), license: one("license", 200) };
  // Quoted, so that no value reads as a block sign or loses quotes of its own.
  const own = [...(meta.name ? [`name: ${meta.name}`] : []), ...(meta.description ? [`description: "${meta.description}"`] : []), ...(meta.license ? [`license: "${meta.license}"`] : [])];
  const body = drop(parsed.body);
  return { text: `---\n${own.join("\n")}\n---\n\n${body}\n`, leftOut: leftOut.map(({ kind, name, detail }) => ({ kind, name: cut(shownLine(name), 200), ...(detail ? { detail: cut(shownLine(detail), 200) } : {}) })) };
}

const folderAt = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const unreadable = () => new SkillError(400, t("This skill cannot be read: it needs a SKILL.md that is ordinary text with a name and a description."));
const tooLarge = () => new SkillError(400, t("This skill is too large. At most {0} text files and {1} KB can be brought.", String(LIMITS.files), String(LIMITS.total / 1024)));

/** The folder of the skill. No link below the chosen folder is followed, and two skills of this name are no choice. */
function find(source: SkillSource, root: string, name: string): string {
  let base: string;
  try { base = realPath(root); if (!folderAt(base)?.isDirectory()) throw new Error(); }
  catch { throw new SkillError(400, t("This folder cannot be read: {0}", shownLine(root))); }
  const found: string[] = [];
  for (const place of PLACES[source]) {
    let path = base;
    for (const [i, part] of [...place, name].entries()) {
      path = join(path, part);
      const at = folderAt(path);
      if (at?.isSymbolicLink()) throw new SkillError(400, t("{0} is a link, and links are not followed. Choose the folder it leads to.", shownLine(path)));
      if (!at?.isDirectory()) break;
      if (i === place.length) found.push(path);
    }
  }
  if (!found.length) throw new SkillError(404, t("No skill named {0} in this folder.", name));
  if (found.length > 1) throw new SkillError(400, t("More than one skill has this name: {0}. Choose the folder above the one you mean.", found.map(shownLine).join(", ")));
  return found[0]!;
}

function read(dir: string): { files: SkillFile[]; leftOut: LeftOut[] } {
  const files: SkillFile[] = [], leftOut: LeftOut[] = [], taken = new Set<string>();
  let entries = 0, total = 0;
  const leave = (kind: Kind, path: string) => { leftOut.push({ kind, name: cut(shownLine(path), 200) }); };
  const walk = (at: string, prefix: string, depth: number) => {
    const names: string[] = [];
    const open = opendirSync(at);
    try {
      for (let entry = open.readSync(); entry; entry = open.readSync()) {
        if (++entries > LIMITS.entries) throw tooLarge();
        names.push(entry.name);
      }
    } finally { open.closeSync(); }
    for (const name of names.sort()) {
      const path = prefix + name, full = join(at, name), found = lstatSync(full);
      const folder = found.isDirectory();
      if (found.isSymbolicLink() || (found.isFile() && found.nlink !== 1)) { leave("link", path); continue; }
      const kind = kindByName(name, folder);
      if (kind) { leave(kind, folder ? path + "/" : path); continue; }
      if (folder) {
        if (depth >= LIMITS.depth) leave("size", path + "/"); else walk(full, path + "/", depth + 1);
        continue;
      }
      if (found.size > LIMITS.file && path === "SKILL.md") throw new SkillError(400, t("SKILL.md is too large. It can have at most {0} KB.", String(LIMITS.file / 1024)));
      if (found.size > LIMITS.file) { leave("size", path); continue; }
      // Two names that differ only in capitals are one file on many computers.
      const text = taken.has(path.toLowerCase()) || (path.toLowerCase() === "skill.md" && path !== "SKILL.md") ? undefined : plainText(full, LIMITS.file, true);
      if (text === undefined) { leave("other", path); continue; }
      const inside = kindByText(path, text);
      if (inside) { leave(inside, path); continue; }
      total += Buffer.byteLength(text);
      if (files.length >= LIMITS.files || total > LIMITS.total) throw tooLarge();
      taken.add(path.toLowerCase());
      files.push({ path, content: text });
    }
  };
  try { walk(dir, "", 1); }
  catch (e) { if (e instanceof SkillError) throw e; throw unreadable(); }
  return { files, leftOut };
}

const copy = z.strictObject({
  version: z.literal(1), trust: z.literal(TRUST), source: z.enum(["claude", "codex"]), name: z.string().refine(isSkillName),
  files: z.array(z.strictObject({ path: z.string(), content: z.string() })).min(1).max(LIMITS.files),
  leftOut: z.array(z.strictObject({ kind: z.enum(["script", "hook", "connector", "permission", "trust", "setting", "link", "size", "unclear", "other"]), name: z.string().max(200), detail: z.string().max(200).optional() })).max(LIMITS.leftOut + 1),
});
type Copy = z.infer<typeof copy>;
export interface Look extends Copy { id: string; description: string; rules: string; level: "block" | "review" | "none"; findings: Finding[] }

/** The copy as the person sees it. The rules run anew each time, also over a copy that waited through an update of this program. */
function looked(id: string, data: Copy): Look {
  const findings = scanSkill(data.files, data.name);
  const level = findings.some(f => f.level === "block") ? "block" : findings.some(f => f.level === "review") ? "review" : "none";
  const description = parseSkillFile(data.files.find(f => f.path === "SKILL.md")!.content)?.meta.description ?? "";
  return { id, ...data, description, rules: SCAN_RULES, level, findings };
}

/** The same limits as while reading: a file in our folder proves nothing about who wrote it. */
function allowed(data: Copy): boolean {
  const names = new Set<string>();
  let total = 0;
  for (const { path, content } of data.files) {
    const parts = path.split("/"), size = Buffer.byteLength(content);
    total += size;
    if (parts.length > LIMITS.depth || size > LIMITS.file + 1024 || total > LIMITS.total + 1024 || names.has(path.toLowerCase()) ||
        parts.some((part, i) => kindByName(part, i < parts.length - 1)) || kindByText(path, content) || content.includes("\0") || /\p{Cs}/u.test(content)) return false;
    names.add(path.toLowerCase());
  }
  const skill = data.files.find(f => f.path === "SKILL.md");
  const head = skill && ownHead(skill.content);
  return !!head && head.text === skill.content && !head.leftOut.length;
}

function waitingFolder(store: string): string {
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const dir = join(realPath(store), WAITING);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!folderAt(dir)?.isDirectory()) throw new SkillError(400, t("This folder cannot be read: {0}", dir));
  return dir;
}

/** Copy one skill, run the rules over the copy and keep it waiting for a yes. Refused by the rules: nothing is kept. */
export function lookAt(store: string, source: SkillSource, root: string, name: string): Look {
  if (!isSkillName(name)) throw new SkillError(404, t("No skill named {0} in this folder.", shownLine(name)));
  const { files, leftOut } = read(find(source, resolve(root), name));
  const skill = files.find(f => f.path === "SKILL.md");
  const head = skill && ownHead(skill.content);
  if (!head) throw unreadable();
  skill.content = head.text;
  const all = [...head.leftOut, ...leftOut];
  const data: Copy = { version: 1, trust: TRUST, source, name, files,
    leftOut: all.length > LIMITS.leftOut ? [...all.slice(0, LIMITS.leftOut), { kind: "other", name: `+${all.length - LIMITS.leftOut}` }] : all };
  const text = JSON.stringify(data), id = digest(text), look = looked(id, data);
  if (look.level === "block") return look;
  if (!allowed(data)) throw unreadable();
  const dir = waitingFolder(store);
  forget(store, name);
  const path = join(dir, `${id}.json`), temp = join(dir, `.${randomUUID()}`);
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try { linkSync(temp, path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  finally { unlinkSync(temp); }
  return waiting(store, id);
}

/** A copy that waits, read anew: changed by one sign it is refused. */
export function waiting(store: string, id: string): Look {
  const gone = () => new SkillError(404, t("This copy is not there any more or was changed. Look at the skill again."));
  if (!/^[a-f0-9]{64}$/.test(id)) throw gone();
  try {
    const text = plainText(join(realPath(store), WAITING, `${id}.json`), LIMITS.waiting, true);
    if (!text || digest(text) !== id) throw gone();
    const data = copy.parse(JSON.parse(text));
    if (JSON.stringify(data) !== text || !allowed(data)) throw gone();
    return looked(id, data);
  } catch { throw gone(); }
}

/** Delete one copy that waits, or every copy of a skill. True: something was there. */
export function forget(store: string, idOrName: string): boolean {
  const dir = join(store, WAITING);
  if (!folderAt(dir)?.isDirectory()) return false;
  let found = false;
  for (const entry of readdirSync(dir)) {
    const id = /^([a-f0-9]{64})\.json$/.exec(entry)?.[1];
    if (!id) continue;
    let name: string | undefined;
    if (id !== idOrName) try { name = waiting(store, id).name; } catch { /* changed: only its id names it */ }
    if (id === idOrName || name === idOrName) { rmSync(join(dir, entry), { force: true }); found = true; }
  }
  return found;
}

/** The mark of a brought skill. A folder behind a link, or one with a lock of the registry, is none. */
export function isBrought(skillsDir: string, name: string): boolean {
  const dir = join(skillsDir, name);
  if (!isSkillName(name) || !folderAt(dir)?.isDirectory()) return false;
  return broughtFrom(dir) !== undefined;
}
/** Where a skill folder was brought from; undefined for every other skill. */
export function broughtFrom(dir: string): SkillSource | undefined {
  try {
    if (folderAt(join(dir, LOCK_FILE))) return undefined; // the registry's own state counts
    const mark = JSON.parse(plainText(join(realPath(dir), MARK), LIMITS.file) ?? "null") as { trust?: unknown; source?: unknown } | null;
    return mark?.trust === TRUST && (mark.source === "claude" || mark.source === "codex") ? mark.source : undefined;
  } catch { return undefined; }
}

/** The person said yes to the copy with this id: write exactly its files as a skill of this computer. */
export function switchOn(store: string, skillsDir: string, registry: Pick<SkillRegistry, "list">, id: string, now = () => new Date()): { name: string; dir: string } {
  const look = waiting(store, id);
  if (look.level === "block") throw new SkillError(400, t("Our rules refuse this skill. Nothing was brought."));
  const target = join(skillsDir, look.name);
  assertFree(skillsDir, registry, look.name);
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  // Discovery reads direct children only, so nothing below this folder is a skill yet.
  const work = mkdtempSync(join(skillsDir, `.bring-${process.pid}-`));
  try {
    const stage = join(work, "next");
    for (const f of look.files) {
      const path = join(stage, ...f.path.split("/"));
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, f.content, { mode: 0o600, flag: "wx" });
    }
    const mark = { version: 1, trust: TRUST, source: look.source, copy: id, rules: look.rules, findings: look.findings.filter(f => f.level === "review").length, broughtAt: now().toISOString() };
    writeFileSync(join(stage, MARK), `${JSON.stringify(mark, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    assertFree(skillsDir, registry, look.name);
    renameSync(stage, target);
  } finally { rmSync(work, { recursive: true, force: true }); }
  forget(store, look.name);
  return { name: look.name, dir: target };
}

/** A brought skill never replaces another one, also not one that only calls itself so or that the registry revoked. */
export function assertFree(skillsDir: string, registry: Pick<SkillRegistry, "list">, name: string): void {
  if (folderAt(join(skillsDir, name)) || registry.list().some(s => s.source === "user" && s.name === name)) {
    throw new SkillError(409, t("You already have a skill named {0}. Remove or rename it first.", name));
  }
}
