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
/** What grants or starts something, found anywhere in a text. The names a skill can carry are known; the ways to write them are not. */
const GRANTS: ReadonlyArray<[Kind, RegExp]> = [["hook", /hook/], ["connector", /mcp|connector/], ["permission", /tool|permission|allow|deny|grant|sandbox|approval/], ["script", /scripts/]];
/** The names that say nothing else, also in ordinary words about a skill: written as one name, never two words of a sentence. */
const GRANTING_NAMES = /allowed[-_]?tools|permission[-_]?mode|bypass[-_]?permission|mcp[-_]?servers|approval[-_]?policy|sandbox[-_]?mode|(?:pre|post)[-_]?tool[-_]?use/;
/** One way to write a text: no signs without a look, no written-out signs, no capitals, no accents. Only for searching. */
function folded(text: string): string {
  const sign = (code: number) => code <= 0x10ffff ? String.fromCodePoint(code) : " ";
  return text.replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8}))/g, (_, x, u, U) => sign(parseInt(x ?? u ?? U, 16)))
    .replace(/\\\s+|\\/g, "").replace(UNSEEN, "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}
function grants(text: string): Kind | undefined {
  const plain = folded(text);
  return GRANTS.find(([, words]) => words.test(plain))?.[0];
}
/** A text that begins like ordinary words: a heading, or a line without a name and its colon. Anything else may be settings. */
const WORDS = /^(?:[#*(©]|[\p{L}\p{N}](?:[^:=]|:\/\/)*$)/u;
/**
 * Why a side file stays behind. Settings, and every text that does not begin like ordinary words, stay behind as soon as a
 * granting word stands anywhere in them, whatever is around it. Ordinary words stay behind for a name that says nothing else.
 */
function kindByText(path: string, text: string): Kind | undefined {
  const plain = text.replace(UNSEEN, "").trimStart();
  if (plain.startsWith("#!")) return "script";
  if (path === "SKILL.md") return undefined; // its head is written anew
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f-\x84\x86-\x9f]/.test(text)) return "unclear";
  // A license that begins with a word is ordinary words, also when its first line is a name and a value.
  const settings = /\.(?:json|ya?ml)$/i.test(path) || (!(/(?:^|\/)LICENSE(?:\.(?:md|txt))?$/i.test(path) && /^[\p{L}\p{N}]/u.test(plain)) && plain !== "" && !WORDS.test(plain.split(/[\n\r\f\x85\u2028\u2029]/, 1)[0]!.trimEnd()));
  const kind = grants(text);
  if (kind && (settings || GRANTING_NAMES.test(folded(text)))) return kind;
  if (/\.json$/i.test(path)) try { JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return "unclear"; }
  // Words kept as numbers (binary) or under a shortened tag cannot be searched.
  return settings && (/^%/m.test(text) || (/(?:^|[\s,[{:?-])!/.test(text) && /binary|%|!</i.test(text))) ? "unclear" : undefined;
}
function kindByKey(key: string): Kind {
  return grants(key) ?? (/trust|verif|sign|publisher|official|badge|scan/i.test(key) ? "trust" : "setting");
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
  // A line below another one that grants something, and how far in it stands: what stands below it goes with it.
  let granting: { entry: LeftOut; at: number; list: boolean } | undefined;
  for (const line of head.split(/\r\n|[\n\r\x85\u2028\u2029]/)) {
    const at = line.search(/\S/), below = /^\s+["']?([A-Za-z_][\w.-]*)["']?[ \t]*:(.*)$/.exec(line);
    const key = /^(["']?)([A-Za-z_][\w.-]*)\1[ \t]*:(.*)$/.exec(line);
    if (!line.trim()) continue;
    if (granting && !((at > granting.at || (at === granting.at && granting.list && /^\s*-\s/.test(line))) && !(below && grants(below[1]!)))) granting = undefined;
    if (key) {
      open = lines = undefined;
      // The last one of a name counts; an earlier one is named.
      if (KEPT.has(key[2]!) && !key[1] && kept[key[2]!]) leftOut.push({ kind: "setting", name: key[2]!, detail: kept[key[2]!]!.join(" ") });
      if (KEPT.has(key[2]!) && !key[1]) kept[key[2]!] = lines = [key[3]!.trim()];
      else leftOut.push(open = { kind: kindByKey(key[2]!), name: key[2]!, detail: key[3]!.trim() });
    } else if (granting) granting.entry.detail = `${granting.entry.detail ?? ""} ${line.trim()}`.trim();
    // A line that grants something is named on its own, never as the end of another one.
    else if (lines ? below && grants(below[1]!) : grants(line)) {
      const entry: LeftOut = { kind: grants(lines ? below![1]! : line)!, name: below?.[1] ?? line.trim(), ...(below ? { detail: below[2]!.trim() } : {}) };
      leftOut.push(entry);
      granting = { entry, at, list: below?.[2]!.trim() === "" };
    } else if (open) open.detail = `${open.detail} ${line.trim()}`.trim();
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
  return { text: `---\n${own.join("\n")}\n---\n\n${body}\n`, leftOut: leftOut.flatMap(named) };
}
/** One thing that stays behind, as it is shown: what does not fit into one entry goes on in the next, so that nothing ends unsaid. */
function named({ kind, name, detail }: LeftOut): LeftOut[] {
  const parts = (text: string): string[] => {
    const all: string[] = [];
    for (let at = 0; at < text.length; at += all.at(-1)!.length) all.push(cut(text.slice(at, at + 200), 200) || text[at]!);
    return all;
  };
  const names = parts(shownLine(name)), details = parts(shownLine(detail ?? ""));
  // A word may stand across two parts.
  const more = (all: string[]) => all.slice(1).map((part, i) => [grants(all[i]!.slice(-20) + part) ?? kind, part] as const);
  return [{ kind, name: names[0] ?? "", ...(details[0] ? { detail: details[0] } : {}) },
    ...more(names).map(([kind, name]) => ({ kind, name })), ...more(details).map(([kind, detail]) => ({ kind, name: names[0]!, detail }))];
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
  // Not all can be shown: what grants something first.
  if (all.length > LIMITS.leftOut) all.sort((a, b) => Number(GRANTS.some(([kind]) => kind === b.kind)) - Number(GRANTS.some(([kind]) => kind === a.kind)));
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
