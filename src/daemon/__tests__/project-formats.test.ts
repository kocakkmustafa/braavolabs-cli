import { afterEach, expect, it } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectProject } from "../project-formats";

const dirs: string[] = [];
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "braavo-project-"));
  dirs.push(parent);
  const root = join(parent, "project");
  mkdirSync(root);
  return { root, parent };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const skill = "---\nname: lint\ndescription: private\n---\nNever execute this.";
it("reads only project Markdown and valid skill metadata without running adjacent scripts", () => {
  const { root, parent } = fixture();
  writeFileSync(join(parent, "AGENTS.md"), "outside");
  writeFileSync(join(root, "AGENTS.md"), "hello");
  writeFileSync(join(root, "CLAUDE.md"), "private");
  for (const folder of [".agents", ".claude", ".braavo", ".codex"]) {
    const dir = join(root, folder, "skills", "My_Tool");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), skill);
    writeFileSync(join(dir, "install.sh"), `#!/bin/sh\ntouch "${root}/executed"\n`, { mode: 0o755 });
  }
  const result = inspectProject(root);
  expect(result.instructions).toEqual([{ file: "AGENTS.md", characters: 5 }, { file: "CLAUDE.md", characters: 7 }]);
  expect(result.skills).toHaveLength(4);
  expect(result.skills.every(s => s.name === "lint")).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/outside|private|Never execute|install.sh/);
  expect(existsSync(join(root, "executed"))).toBe(false);
});

it("skips linked files, linked ancestors, hard links, revocations and malformed text", () => {
  const { root, parent } = fixture();
  const external = join(parent, "outside");
  mkdirSync(join(external, "skills", "lint"), { recursive: true });
  const file = join(external, "skills", "lint", "SKILL.md");
  writeFileSync(file, skill);
  symlinkSync(external, join(root, ".agents"), "junction");
  linkSync(file, join(root, "AGENTS.md"));
  writeFileSync(join(root, "CLAUDE.md"), Buffer.from([255]));
  const base = join(root, ".claude", "skills");
  for (const name of ["linked", "oversize", "revoked", "bad"]) mkdirSync(join(base, name), { recursive: true });
  symlinkSync(file, join(base, "linked", "SKILL.md"));
  writeFileSync(join(base, "oversize", "SKILL.md"), skill + "x".repeat(300000));
  writeFileSync(join(base, "bad", "SKILL.md"), "no header");
  writeFileSync(join(base, "revoked", "SKILL.md"), skill);
  writeFileSync(join(base, "revoked", ".braavo-skill.json"), '{"revoked":true}');
  expect(inspectProject(root)).toMatchObject({ instructions: [], skills: [] });
});
