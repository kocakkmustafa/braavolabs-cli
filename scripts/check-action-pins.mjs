#!/usr/bin/env node
// BRA-548: every `uses:` in .github/workflows/*.yml and .github/actions/**/action.yml must be
// pinned to a full 40-hex commit SHA with a version comment (`owner/name[/path]@<sha> # <version>`).
// Local actions (./...) and docker://...@sha256:<digest> are exempt. Fail closed: finding no
// workflow file, or workflow files without a single `uses`, is an error. Zero dependencies (node built-ins only).
// BRA-551: also covers quoted values/keys, flow mappings and multi-line values; read errors
// other than ENOENT are thrown; the entry check compares real paths (symlink-safe).
// BRA-551 follow-up: every `uses` key on a line is evaluated (quoted text is skipped), YAML escapes in
// quoted keys and explicit `? uses` keys are resolved, CR / CRLF / LF line endings, and block scalar
// bodies (`run: |`, `>-`, ...) are not scanned (scanning resumes once the block ends).
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40} # \S.*$/;
const DOCKER_PINNED = /^docker:\/\/\S+@sha256:[0-9a-f]{64}(?: #.*)?$/;
const OPENS_QUOTE = /[{[,:?]/;
const ESCAPES = {
  0: "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\x85",
  _: "\xa0",
  L: "\u2028",
  P: "\u2029",
};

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

function trailingComment(value) {
  const tail = value.slice(stripComment(value).length);
  const c = /#\s*(\S.*)$/.exec(tail);
  return c ? ` # ${c[1]}` : "";
}

// Reads the quoted scalar starting at s[start]; returns { raw, end } (end is past the closing quote).
function readQuoted(s, start) {
  const q = s[start];
  for (let i = start + 1; i < s.length; ) {
    if (q === '"' && s[i] === "\\") i += 2;
    else if (s[i] === q) {
      if (q === "'" && s[i + 1] === "'") i += 2;
      else return { raw: s.slice(start + 1, i), end: i + 1 };
    } else i += 1;
  }
  return null;
}

// Resolves YAML escapes of a quoted key; null when it cannot be decoded.
function decodeQuoted(raw, q) {
  if (q === "'") return raw.replace(/''/g, "'");
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "\\") {
      out += raw[i];
      continue;
    }
    const n = raw[++i];
    const width = n === "x" ? 2 : n === "u" ? 4 : n === "U" ? 8 : 0;
    if (width) {
      const hex = raw.slice(i + 1, i + 1 + width);
      if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      try {
        out += String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return null;
      }
      i += width;
    } else if (n !== undefined && Object.hasOwn(ESCAPES, n)) out += ESCAPES[n];
    else return null;
  }
  return out;
}

const dashPrefix = (line) => /^\s*(?:-\s+)*/.exec(line)[0];

// A quote opens only at the start of a scalar or key: line/item start, after `{ [ ,` (plus spaces), or after
// `: ` / `? ` (a space is required; `x:'y` is a plain scalar).
// A quote in the middle of a plain scalar is plain text.
function opensQuote(line, k, startCol) {
  if (k <= startCol) return true;
  let p = k - 1;
  while (p >= startCol && /\s/.test(line[p])) p -= 1;
  if (p < startCol) return true;
  if (!OPENS_QUOTE.test(line[p])) return false;
  if (line[p] === "{" || line[p] === "[" || line[p] === ",") return true;
  // after `:` or `?` a quote opens only past a space, or right after a quoted key (`{"a":"b"}`)
  return p < k - 1 || (line[p] === ":" && /["']/.test(line[p - 1] ?? ""));
}

function stripComment(line) {
  const startCol = dashPrefix(line).length;
  for (let k = startCol; k < line.length; k++) {
    const c = line[k];
    if ((c === '"' || c === "'") && opensQuote(line, k, startCol)) {
      const qd = readQuoted(line, k);
      if (qd) k = qd.end - 1;
    } else if (c === "#" && /\s/.test(line[k - 1] ?? " ")) return line.slice(0, k);
  }
  return line;
}

// Tries to read a `uses` key at line[pos] (optional `? `, tags/anchors, plain or quoted).
// Returns { rest } (text after the colon), { explicit: true } (`? uses` without colon) or null.
function tryKey(line, pos) {
  const ex = /^\?(?:\s+|$)/.exec(line.slice(pos));
  let p = pos + (ex ? ex[0].length : 0);
  p += /^(?:[!&]\S*\s+)*/.exec(line.slice(p))[0].length;
  let end;
  const c = line[p];
  if (c === '"' || c === "'") {
    const qd = readQuoted(line, p);
    if (!qd || decodeQuoted(qd.raw, c) !== "uses") return null;
    end = qd.end;
  } else {
    if (!/^uses(?=[\s:]|$)/.test(line.slice(p))) return null;
    end = p + 4;
  }
  const after = line.slice(end);
  const colon = /^\s*:/.exec(after);
  if (colon) return { rest: after.slice(colon[0].length) };
  if (ex && /^\s*(?:#.*)?$/.test(after)) return { explicit: true };
  return null;
}

// Normalized `uses` value (`<ref>[ # <comment>]`) whose text after the colon is `rest`,
// continuing on lines after index i when the value is on following, more indented lines.
function valueOf(lines, i, rest, keyCol, flow) {
  rest = rest.trim();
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
    const quoted = readQuoted(rest, 0);
    if (!quoted) return rest;
    // A hash inside the quoted reference belongs to its value, never to a version comment.
    if (!quoted.raw.startsWith("./") && /\s#/.test(quoted.raw)) return rest;
    return quoted.raw + trailingComment(rest);
  }
  if (flow) {
    const end = rest.search(/[,}\]]/);
    if (end === -1) return rest;
    return rest.slice(0, end).trim() + trailingComment(rest);
  }
  return rest;
}

// All `uses` values on line i (quoted text is skipped, flow mappings may hold several keys).
function findUses(lines, i) {
  const line = lines[i];
  const keyCol = dashPrefix(line).length;
  const candidates = [{ pos: keyCol, flow: false }];
  for (let k = keyCol; k < line.length; k++) {
    const c = line[k];
    const before = k === 0 ? " " : line[k - 1];
    if ((c === '"' || c === "'") && opensQuote(line, k, keyCol)) {
      const qd = readQuoted(line, k);
      if (qd) k = qd.end - 1; // unmatched quote: plain text, keep scanning
    } else if (c === "#" && /\s/.test(before)) break;
    else if (c === "{" || c === "[" || c === ",") {
      candidates.push({ pos: k + 1 + /^\s*/.exec(line.slice(k + 1))[0].length, flow: true });
    }
  }
  const found = [];
  for (const { pos, flow } of candidates) {
    const key = tryKey(line, pos);
    if (!key) continue;
    if (!key.explicit) {
      found.push(valueOf(lines, i, key.rest, keyCol, flow));
      continue;
    }
    // Explicit key: the value sits on the next line as `: <value>` at the same indentation.
    let ref = "<explicit uses key without a value line>";
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === "" || t.startsWith("#")) continue;
      const indent = lines[j].length - lines[j].trimStart().length;
      if (indent === keyCol && /^:(?:\s|$)/.test(t)) ref = valueOf(lines, j, t.slice(1), indent, false);
      break;
    }
    found.push(ref);
  }
  return found;
}

// Column that the body of a block scalar (`key: |`, `- >-`, ...) must be indented beyond; -1 if the line is no header.
function blockScalarCol(line) {
  const prefix = dashPrefix(line);
  const rest = stripComment(line).trimEnd().slice(prefix.length);
  if (/^[|>][0-9+-]*$/.test(rest)) return Math.max(prefix.lastIndexOf("-"), 0);
  if (/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#][^#]*?)\s*:\s+[|>][0-9+-]*$/.test(rest)) return prefix.length;
  return -1;
}

function scanPins(root) {
  const files = listWorkflowFiles(root);
  const violations = [];
  let uses = 0;
  let workflowFiles = 0;
  let workflowUses = 0;
  for (const file of files) {
    const isWorkflow = dirname(file) === join(root, ".github", "workflows");
    if (isWorkflow) workflowFiles += 1;
    const lines = readFileSync(file, "utf8").split(/\r\n|\n|\r/);
    let blockCol = -1;
    lines.forEach((line, i) => {
      if (blockCol >= 0) {
        if (line.trim() === "" || line.length - line.trimStart().length > blockCol) return;
        blockCol = -1;
      }
      const found = findUses(lines, i);
      if (found.length === 0) {
        blockCol = blockScalarCol(line);
        return;
      }
      if (isWorkflow) workflowUses += found.length;
      for (const value of found) {
        const ref = value.trim();
        uses += 1;
        if (ref.startsWith("./") || DOCKER_PINNED.test(ref) || PINNED.test(ref)) continue;
        violations.push({ file: relative(root, file), line: i + 1, ref });
      }
    });
  }
  return { files: files.length, uses, violations, workflowFiles, workflowUses };
}

export function checkPins(root) {
  const { files, uses, violations } = scanPins(root);
  return { files, uses, violations };
}

function main() {
  const root = resolve(process.argv[2] ?? process.cwd());
  const { files, uses, violations, workflowFiles, workflowUses } = scanPins(root);
  if (workflowFiles === 0) {
    console.error("check-action-pins: no workflow files found (fail closed)");
    return 1;
  }
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: action is not pinned to a 40-hex SHA with a version comment: ${v.ref}`);
  }
  if (violations.length > 0) return 1;
  if (workflowUses === 0) {
    console.error(`check-action-pins: no uses: found in ${workflowFiles} workflow files (fail closed)`);
    return 1;
  }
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
