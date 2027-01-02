import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "./real-place";
import { isSkillName, parseSkillFile } from "./skills";

const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 128;

// The selected root is canonical. Callers supply fixed names or single directory
// entries. Reject links at every level, including the final file.
function directory(root: string, parts: string[]): string | undefined {
  let path = root;
  try {
    for (const part of parts) {
      if (!/^[.a-zA-Z0-9_-]+$/.test(part) || part === "." || part === "..") return;
      path = join(path, part);
      if (!lstatSync(path).isDirectory()) return;
    }
    return path;
  } catch { return; }
}

export function projectText(root: string, folders: string[], file: string, preserveBOM = false): string | undefined {
  const dir = directory(root, folders);
  if (!dir || !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(file)) return;
  return plainText(join(dir, file), MAX_BYTES, preserveBOM);
}

/** The text of one ordinary file whose real place is this path: no link on the way, no second name, no more than `max` bytes. */
export function plainText(path: string, max: number, preserveBOM = false): string | undefined {
  let fd: number | undefined;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > max) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size > max || realPath(path) !== path) return;
    const current = lstatSync(path);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) return;
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size || bytes.subarray(0, used).includes(0)) return;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBOM }).decode(bytes.subarray(0, used));
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Inventory only. Never register directories or return prompt bodies, hooks or scripts. */
export function inspectProject(project: string) {
  const root = realPath(project);
  const instructions: { file: string; characters: number }[] = [];
  const skills: { file: string; name: string }[] = [];
  let limited = false;
  for (const file of ["AGENTS.md", "CLAUDE.md"]) {
    const text = projectText(root, [], file);
    if (text !== undefined) instructions.push({ file, characters: [...text].length });
  }
  for (const tool of [".agents", ".claude", ".codex", ".braavo"]) {
    const base = [tool, "skills"];
    const path = directory(root, base);
    if (!path) continue;
    try {
      const dir = opendirSync(path);
      try {
        for (let index = 0; ; index++) {
          const entry = dir.readSync();
          if (!entry) break;
          if (index >= MAX_ENTRIES) { limited = true; break; }
          if (!entry.isDirectory() || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(entry.name)) continue;
          const folders = [...base, entry.name];
          // Registry-managed skills require separate verification, including revocation.
          if (lstatSync(join(path, entry.name, ".braavo-skill.json"), { throwIfNoEntry: false })) continue;
          const text = projectText(root, folders, "SKILL.md");
          const name = text && parseSkillFile(text)?.meta.name;
          if (isSkillName(name)) skills.push({ file: [...folders, "SKILL.md"].join("/"), name });
        }
      } finally { dir.closeSync(); }
    } catch { limited = true; }
  }
  return { instructions, skills: skills.sort((a, b) => a.file.localeCompare(b.file)), limited };
}
