#!/usr/bin/env node
// BRA-548: every `uses:` in .github/workflows/*.yml and .github/actions/**/action.yml must be
// pinned to a full 40-hex commit SHA with a version comment (`owner/name[/path]@<sha> # <version>`).
// Local actions (./...) and docker://...@sha256:<digest> are exempt. Fail closed: finding no
// workflow file is an error. Zero dependencies (node built-ins only).
// BRA-551: also covers quoted values/keys, flow mappings and multi-line values; read errors
// other than ENOENT are thrown; the entry check compares real paths (symlink-safe).
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Block form (`uses: x`, `- uses: x`, quoted key) and flow form (`{ uses: x, ... }`).
const USES_BLOCK = /^(\s*(?:-\s+)?)(["']?)uses\2\s*:(.*)$/;
const USES_FLOW = /[{,]\s*(["']?)uses\1\s*:(.*)$/;
const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40} # \S.*$/;
const DOCKER_PINNED = /^docker:\/\/\S+@sha256:[0-9a-f]{64}(?: #.*)?$/;

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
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

function trailingComment(tail) {
  const c = /#\s*(\S.*)$/.exec(tail);
  return c ? ` # ${c[1]}` : "";
}

// Returns the normalized `uses` value (`<ref>[ # <comment>]`) for line i, or null if none.
function parseUses(lines, i) {
  const line = lines[i];
  let flow = false;
  let rest;
  let keyCol = 0;
  let m = USES_BLOCK.exec(line);
  if (m) {
    rest = m[3];
    keyCol = m[1].length;
  } else {
    m = USES_FLOW.exec(line);
    if (!m) return null;
    flow = true;
    rest = m[2];
  }
  rest = rest.trim();
  // Value on following, more indented lines (plain, `>` or `|` scalars).
  if (!flow && (rest === "" || /^[>|][+-]?\d*(?:\s+#.*)?$/.test(rest))) {
    const parts = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() === "") continue;
      if (l.length - l.trimStart().length <= keyCol) break;
      if (l.trim().startsWith("#")) continue;
      parts.push(l.trim());
    }
    rest = parts.join(" ");
  }
  const q = rest[0];
  if (q === '"' || q === "'") {
    const end = rest.indexOf(q, 1);
    if (end > 0) return rest.slice(1, end) + trailingComment(rest.slice(end + 1));
  }
  if (flow) {
    const end = rest.search(/[,}]/);
    if (end === -1) return rest;
    return rest.slice(0, end).trim() + trailingComment(rest.slice(rest.lastIndexOf("}") + 1));
  }
  return rest;
}

export function checkPins(root) {
  const files = listWorkflowFiles(root);
  const violations = [];
  let uses = 0;
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      const found = parseUses(lines, i);
      if (found === null) return;
      const ref = found.trim();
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

export function isEntrypoint(argv1 = process.argv[1], self = fileURLToPath(import.meta.url), real = realpathSync) {
  if (!argv1) return false;
  try {
    return real(argv1) === real(self);
  } catch {
    return resolve(argv1) === self;
  }
}

if (isEntrypoint()) {
  process.exitCode = main();
}
