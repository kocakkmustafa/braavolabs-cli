import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Hide } from "./acp";

/**
 * Skills (plan 5.3, local part): folders with a `SKILL.md` — the format Claude Code and
 * the Agent Skills spec use — that the user gives an agent.
 *
 *   ~/.braavo/skills/<name>/SKILL.md          user skills
 *   <project>/.braavo/skills/<name>/SKILL.md  project skills (projects registered in ~/.braavo/skills.json)
 *   <project>/.claude/skills/<name>/SKILL.md  read as project skills too, so existing skills just work
 *
 * SKILL.md starts with YAML front matter (`name`, `description`; other keys are kept but
 * unused) followed by Markdown instructions. An agent with a skill gets the skill's
 * instructions in its system prompt (conversations freeze them with the memory snapshot).
 * Nothing in a skill folder is executed: scripts next to SKILL.md are listed, never run.
 * On a name clash the project skill wins over the user skill, as in Claude Code.
 * A community skill the registry revoked (its `.braavo-skill.json` lock is marked
 * `revoked`, skill-market.ts) is skipped everywhere: no listing, no prompt.
 */

export const SKILL_BODY_MAX = 12_000;
const SKILLS_PROMPT_MAX = 24_000;
const MAX_SKILLS = 500;

export interface Skill {
  name: string;
  description: string;
  source: "user" | "project";
  /** Folder holding SKILL.md. */
  dir: string;
  /** Other files in the folder (names only), e.g. scripts or references the instructions mention. */
  files: string[];
}

export interface SkillWithBody extends Skill { body: string; truncated: boolean }

export class SkillError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Minimal front matter reader: top-level `key: value` lines, quotes stripped, `>`/`|` blocks joined. */
export function parseSkillFile(text: string): { meta: Record<string, string>; body: string } | null {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(value.startsWith(">") ? " " : "\n");
    } else if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    meta[kv[1]] = value;
  }
  return { meta, body: m[2].trim() };
}

/** An update or removal can race both discovery and the later read of an assigned skill. */
function readSkill(dir: string, maxChars?: number) {
  const file = join(dir, "SKILL.md");
  let text: string;
  try {
    if (!statSync(file).isFile() || isRevokedInstall(dir)) return null;
    text = readFileSync(file, "utf8");
  } catch { return null; }
  return parseSkillFile(text.slice(0, maxChars));
}

export interface SkillsConfig { projects: string[] }

export class SkillRegistry {
  constructor(readonly userDir: string, private readonly configFile: string,
    /** Did the registry revoke this release? (skill-market.ts) */
    private readonly revoked: (release: Release) => boolean = () => false) {}

  config(): SkillsConfig {
    try {
      const raw = JSON.parse(readFileSync(this.configFile, "utf8")) as { projects?: unknown };
      return { projects: Array.isArray(raw.projects) ? raw.projects.filter((p): p is string => typeof p === "string") : [] };
    } catch { return { projects: [] }; }
  }

  /** Register a project folder (absolute path); its .braavo/skills and .claude/skills are read. */
  addProject(path: string): SkillsConfig {
    const abs = resolve(path);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new SkillError(400, `not a folder: ${abs}`);
    const cfg = this.config();
    if (!cfg.projects.includes(abs)) cfg.projects.push(abs);
    this.save(cfg);
    return cfg;
  }

  removeProject(path: string): SkillsConfig {
    const abs = resolve(path);
    const cfg = { projects: this.config().projects.filter(p => p !== abs) };
    this.save(cfg);
    return cfg;
  }

  private save(cfg: SkillsConfig): void {
    mkdirSync(dirname(this.configFile), { recursive: true, mode: 0o700 });
    writeFileSync(this.configFile, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  }

  /** Every readable skill; `extraProjects` adds folders for one call (e.g. the CLI's working directory). */
  list(extraProjects: string[] = []): Skill[] {
    const found = new Map<string, Skill>();
    const scan = (root: string, source: Skill["source"]) => {
      if (!existsSync(root)) return;
      let entries: string[];
      try { entries = readdirSync(root); } catch { return; }
      for (const entry of entries.sort()) {
        if (found.size >= MAX_SKILLS) return;
        // installPackage stages updates and keeps the previous version next to the active skill.
        if (/^\.[a-z0-9-]+\.(?:installing|previous)-\d+$/.test(entry)) continue;
        const dir = join(root, entry);
        const parsed = readSkill(dir, 200_000);
        const name = parsed?.meta.name ?? "";
        if (!parsed || !NAME.test(name)) continue;
        // A project skill replaces a user skill of the same name; the first project wins among projects.
        if (found.has(name) && !(source === "project" && found.get(name)!.source === "user")) continue;
        let files: string[] = [];
        try { files = readdirSync(dir).filter(f => f !== "SKILL.md" && !f.startsWith(".")).slice(0, 50); } catch { /* unreadable */ }
        found.set(name, { name, description: (parsed.meta.description ?? "").slice(0, 1024), source, dir, files });
      }
    };
    scan(this.userDir, "user");
    for (const project of [...new Set([...this.config().projects, ...extraProjects.map(p => resolve(p))])]) {
      scan(join(project, ".braavo", "skills"), "project");
      scan(join(project, ".claude", "skills"), "project");
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string, extraProjects: string[] = []): SkillWithBody | null {
    const skill = this.list(extraProjects).find(s => s.name === name);
    if (!skill) return null;
    const parsed = readSkill(skill.dir);
    if (parsed?.meta.name !== name) return null;
    const { body } = parsed;
    return { ...skill, body: body.slice(0, SKILL_BODY_MAX), truncated: body.length > SKILL_BODY_MAX };
  }

  /**
   * The skill text a conversation froze at its start. It stays as it is, unless the registry revoked a release
   * whose text is in it: then the conversation gets the text of the agent's skills as they are now.
   */
  frozenPrompt(snapshot: string, names: string[]): string {
    const used = [...snapshot.matchAll(RELEASE_LINE)].map(([, name, version, sha256]) => ({ name, version, sha256 }));
    return used.some(this.revoked) ? this.promptFor(names) : snapshot;
  }

  /**
   * The instructions of the given skills for a system prompt, in order, capped as a whole.
   * Skills that disappeared from disk are skipped (the assignment stays until changed).
   */
  promptFor(names: string[], hide: Hide = value => value): string {
    if (!names.length) return "";
    const all = new Map(this.list().map(s => [s.name, s]));
    const parts: string[] = [];
    let used = 0;
    for (const name of names) {
      const skill = all.get(name);
      if (!skill) continue;
      const parsed = readSkill(skill.dir);
      if (parsed?.meta.name !== name) continue;
      const body = hide(parsed.body).slice(0, SKILL_BODY_MAX), description = hide(parsed.meta.description ?? "").slice(0, 1024);
      const part = `### Skill: ${skill.name}\n${releaseLine(skill.dir)}${description ? `${description}\n\n` : ""}${body}`;
      if (used + part.length > SKILLS_PROMPT_MAX) break;
      parts.push(part); used += part.length;
    }
    return parts.join("\n\n");
  }
}

interface Release { name: string; version: string; sha256: string }
const RELEASE_LINE = /^<!-- registry release ([a-z0-9][a-z0-9-]{0,63})@(\S{1,64}) ([a-f0-9]{64}) -->$/gm;
/** Names the registry release a text comes from; nothing for the user's own skills. */
function releaseLine(dir: string): string {
  try {
    const { name, version, sha256 } = JSON.parse(readFileSync(join(dir, ".braavo-skill.json"), "utf8")) as Release;
    const line = `<!-- registry release ${name}@${version} ${sha256} -->`;
    return new RegExp(RELEASE_LINE.source).test(line) ? `${line}\n` : "";
  } catch { return ""; }
}

/** A registry install whose lock the revocation check marked; never loaded. */
function isRevokedInstall(dir: string): boolean {
  try { return !!(JSON.parse(readFileSync(join(dir, ".braavo-skill.json"), "utf8")) as { revoked?: unknown }).revoked; } catch { return false; }
}

export const isSkillName = (v: unknown): v is string => typeof v === "string" && NAME.test(v);
