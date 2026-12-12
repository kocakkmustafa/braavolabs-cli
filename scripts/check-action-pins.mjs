#!/usr/bin/env node
// BRA-548: every `uses:` in .github/workflows/*.yml and .github/actions/**/action.yml must be
// pinned to a full 40-hex commit SHA with a version comment (`owner/name[/path]@<sha> # <version>`).
// Local actions (./...) and docker://...@sha256:<digest> are exempt. Fail closed: finding no
// workflow file is an error. Zero dependencies (node built-ins only).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USES_LINE = /^\s*(?:-\s+)?uses:\s*(\S.*)$/;
const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40} # \S.*$/;
const DOCKER_PINNED = /^docker:\/\/\S+@sha256:[0-9a-f]{64}(?: #.*)?$/;

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
}

export function listWorkflowFiles(root) {
  const all = [];
  walk(join(root, ".github", "workflows"), all);
  walk(join(root, ".github", "actions"), all);
  return all.filter((p) => {
    const rel = relative(join(root, ".github"), p).split(/[\\/]/);
    if (rel[0] === "workflows") return rel.length === 2 && /\.ya?ml$/.test(rel[1]);
    return /^action\.ya?ml$/.test(rel[rel.length - 1]);
  });
}

export function checkPins(root) {
  const files = listWorkflowFiles(root);
  const violations = [];
  let uses = 0;
  for (const file of files) {
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        const m = USES_LINE.exec(line);
        if (!m) return;
        const ref = m[1].trim();
        uses += 1;
        if (ref.startsWith("./") || DOCKER_PINNED.test(ref) || PINNED.test(ref)) return;
        violations.push({ file: relative(root, file), line: i + 1, ref });
      });
  }
  return { files: files.length, uses, violations };
}

function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const { files, uses, violations } = checkPins(root);
  if (files === 0) {
    console.error("check-action-pins: no workflow files found (fail closed)");
    return 1;
  }
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: action is not pinned to a 40-hex SHA with a version comment: ${v.ref}`);
  }
  if (violations.length > 0) return 1;
  console.log(`check-action-pins: ok (${files} files, ${uses} uses: lines)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
