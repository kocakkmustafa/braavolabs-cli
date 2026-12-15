import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as gate from "./check-action-pins.mjs";
import { checkPins } from "./check-action-pins.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-action-pins.mjs");
const SHA = "11d5960a326750d5838078e36cf38b85af677262";

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "pins-"));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}
const wf = (...uses) => `jobs:\n  a:\n    steps:\n${uses.map((u) => `      - uses: ${u}\n`).join("")}`;

test("pinned with version comment passes", () => {
  const r = checkPins(repo({ ".github/workflows/ci.yml": wf(`actions/checkout@${SHA} # v4.4.0`) }));
  assert.deepEqual(r.violations, []);
  assert.equal(r.uses, 1);
});

test("tag instead of SHA fails with file:line", () => {
  const r = checkPins(repo({ ".github/workflows/ci.yml": wf(`actions/checkout@${SHA} # v4`, "actions/setup-node@v4") }));
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].file, join(".github", "workflows", "ci.yml"));
  assert.equal(r.violations[0].line, 5);
});

test("SHA without version comment fails", () => {
  const r = checkPins(repo({ ".github/workflows/ci.yml": wf(`actions/checkout@${SHA}`) }));
  assert.equal(r.violations.length, 1);
});

test("short or uppercase SHA fails", () => {
  const r = checkPins(
    repo({ ".github/workflows/ci.yml": wf("actions/checkout@11d5960 # v4", `actions/checkout@${SHA.toUpperCase()} # v4`) }),
  );
  assert.equal(r.violations.length, 2);
});

test("local actions and docker digests are exempt; docker tag is not", () => {
  const d = `docker://alpine@sha256:${"a".repeat(64)}`;
  const r = checkPins(repo({ ".github/workflows/ci.yml": wf("./.github/actions/x", d, "docker://alpine:3.20") }));
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].ref, "docker://alpine:3.20");
});

test("composite action.yml under .github/actions is scanned; commented uses ignored", () => {
  const r = checkPins(
    repo({
      ".github/workflows/ci.yml": `# uses: actions/checkout@v4\n${wf(`actions/checkout@${SHA} # v4`)}`,
      ".github/actions/foo/action.yml": wf("actions/cache@v4"),
    }),
  );
  assert.equal(r.files, 2);
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0].file, /actions[\\/]foo[\\/]action\.yml$/);
});

test("empty or missing workflow directory exits 1 (fail closed)", () => {
  const empty = repo({ ".github/workflows/.keep": "" });
  const none = repo({ "README.md": "x" });
  for (const root of [empty, none]) {
    const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no workflow files/);
  }
});

test("CLI exit codes: 0 when pinned, 1 with file:line when not", () => {
  const ok = spawnSync(process.execPath, [SCRIPT, repo({ ".github/workflows/ci.yml": wf(`actions/checkout@${SHA} # v4`) })], {
    encoding: "utf8",
  });
  assert.equal(ok.status, 0);
  const bad = spawnSync(process.execPath, [SCRIPT, repo({ ".github/workflows/ci.yml": wf("actions/checkout@v4") })], {
    encoding: "utf8",
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /ci\.yml:4:/);
});

// BRA-551: edge cases of the gate itself.
const raw = (text) => repo({ ".github/workflows/ci.yml": `jobs:\n  a:\n    steps:\n${text}` });

test("quoted uses values are checked (double and single quotes)", () => {
  const bad = checkPins(raw(`      - uses: "actions/checkout@v4"\n      - uses: 'actions/setup-node@v4'\n`));
  assert.equal(bad.uses, 2);
  assert.equal(bad.violations.length, 2);
  const ok = checkPins(raw(`      - uses: "actions/checkout@${SHA}" # v4\n      - uses: 'actions/setup-node@${SHA}' # v4\n`));
  assert.equal(ok.uses, 2);
  assert.deepEqual(ok.violations, []);
});

test("quoted uses key is checked", () => {
  const r = checkPins(raw(`      - "uses": actions/checkout@v4\n      - 'uses': actions/cache@v4\n`));
  assert.equal(r.uses, 2);
  assert.equal(r.violations.length, 2);
});

test("flow mapping uses is checked", () => {
  const bad = checkPins(raw(`      - { uses: actions/checkout@v4, with: { fetch-depth: 0 } }\n      - { name: x, uses: "actions/cache@v4" }\n`));
  assert.equal(bad.uses, 2);
  assert.equal(bad.violations.length, 2);
  const ok = checkPins(raw(`      - { uses: actions/checkout@${SHA} } # v4\n`));
  assert.equal(ok.uses, 1);
  assert.deepEqual(ok.violations, []);
});

test("multi-line uses values (next line, folded and literal scalars) are checked", () => {
  const bad = checkPins(raw(`      - uses:\n          actions/checkout@v4\n      - uses: >-\n          actions/cache@v4\n      - uses: |\n          actions/setup-node@v4\n`));
  assert.equal(bad.uses, 3);
  assert.equal(bad.violations.length, 3);
  const ok = checkPins(raw(`      - uses:\n          actions/checkout@${SHA} # v4\n`));
  assert.equal(ok.uses, 1);
  assert.deepEqual(ok.violations, []);
});

test("CRLF line endings are handled for plain and multi-line uses", () => {
  const ok = checkPins(raw(`      - uses: actions/checkout@${SHA} # v4\r\n      - uses:\r\n          actions/cache@${SHA} # v4\r\n`));
  assert.equal(ok.uses, 2);
  assert.deepEqual(ok.violations, []);
  const bad = checkPins(raw(`      - uses: actions/checkout@v4\r\n      - uses:\r\n          actions/cache@v4\r\n`));
  assert.equal(bad.uses, 2);
  assert.equal(bad.violations.length, 2);
});

test("an unreadable (non-ENOENT) workflow directory throws instead of passing silently", () => {
  const root = repo({ ".github/workflows": "not a directory" });
  assert.throws(() => checkPins(root), (e) => e.code === "ENOTDIR");
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /no workflow files/);
});

test("running through a symlink still runs the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "pins-link-"));
  const link = join(dir, "check-link.mjs");
  symlinkSync(SCRIPT, link);
  const bad = spawnSync(process.execPath, [link, repo({ ".github/workflows/ci.yml": wf("actions/checkout@v4") })], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /ci\.yml:4:/);
  const ok = spawnSync(process.execPath, [link, repo({ ".github/workflows/ci.yml": wf(`actions/checkout@${SHA} # v4`) })], { encoding: "utf8" });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /check-action-pins: ok/);
});

test("entrypoint check falls back to plain path comparison when realpath fails", () => {
  const failing = () => {
    throw new Error("EACCES");
  };
  assert.equal(gate.isEntrypoint("/x/gate.mjs", "/x/gate.mjs", failing), true);
  assert.equal(gate.isEntrypoint("/x/other.mjs", "/x/gate.mjs", failing), false);
  assert.equal(gate.isEntrypoint(undefined, "/x/gate.mjs", failing), false);
});

test("CRLF line endings are handled (block, flow and multi-line forms)", () => {
  const text = `jobs:\r\n  a:\r\n    steps:\r\n      - uses: actions/checkout@v4\r\n      - { uses: actions/cache@v4 }\r\n      - uses:\r\n          actions/setup-node@v4\r\n      - uses: actions/upload-artifact@${SHA} # v4\r\n`;
  const r = checkPins(repo({ ".github/workflows/ci.yml": text }));
  assert.equal(r.uses, 4);
  assert.equal(r.violations.length, 3);
  assert.deepEqual(r.violations.map((v) => v.ref), ["actions/checkout@v4", "actions/cache@v4", "actions/setup-node@v4"]);
});

// BRA-551 follow-up: remaining gate gaps.
test("every uses key on a line is evaluated; quoted fake uses text is not a key", () => {
  const bad = checkPins(raw(`      - { name: "x, uses: actions/fake@${SHA} # v1", uses: actions/checkout@v4 }\n`));
  assert.equal(bad.uses, 1);
  assert.deepEqual(bad.violations.map((v) => v.ref), ["actions/checkout@v4"]);
  const ok = checkPins(raw(`      - { name: "x, uses: actions/fake@v1", uses: actions/checkout@${SHA} # v4 }\n`));
  assert.equal(ok.uses, 1);
  assert.deepEqual(ok.violations, []);
  const two = checkPins(raw(`      - { uses: actions/a@v1, uses: actions/b@v2 }\n`));
  assert.equal(two.uses, 2);
  assert.equal(two.violations.length, 2);
});

test("escaped and explicit uses keys are resolved and checked", () => {
  const bad = checkPins(
    raw(
      `      - "u\\x73es": actions/checkout@v4\n      - "\\u0075ses": actions/cache@v4\n      - ? uses\n        : actions/setup-node@v4\n      - ? "uses"\n        : actions/upload-artifact@v4\n      - { ? uses : actions/download-artifact@v4 }\n`,
    ),
  );
  assert.equal(bad.uses, 5);
  assert.equal(bad.violations.length, 5);
  const ok = checkPins(raw(`      - "u\\x73es": actions/checkout@${SHA} # v4\n      - ? uses\n        : actions/cache@${SHA} # v4\n`));
  assert.equal(ok.uses, 2);
  assert.deepEqual(ok.violations, []);
});

test("explicit uses key without a value line fails closed", () => {
  const r = checkPins(raw(`      - ? uses\n      - name: x\n`));
  assert.equal(r.violations.length, 1);
});

test("CR-only line endings are handled", () => {
  const text = `jobs:\r  a:\r    steps:\r      - uses: actions/checkout@v4\r      - { uses: actions/cache@v4 }\r      - uses: actions/upload-artifact@${SHA} # v4\r`;
  const r = checkPins(repo({ ".github/workflows/ci.yml": text }));
  assert.equal(r.uses, 3);
  assert.deepEqual(r.violations.map((v) => [v.line, v.ref]), [[4, "actions/checkout@v4"], [5, "actions/cache@v4"]]);
});

test("workflow files present but zero uses exits non-zero (fail closed)", () => {
  const root = repo({ ".github/workflows/ci.yml": `jobs:\n  a:\n    steps:\n      - run: echo hi\n` });
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no uses/);
});

test("flow mapping with quoted uses key is checked", () => {
  const bad = checkPins(raw(`      - { "uses": actions/checkout@v4 }\n      - { 'uses': actions/cache@v4, name: x }\n`));
  assert.equal(bad.uses, 2);
  assert.equal(bad.violations.length, 2);
  const ok = checkPins(raw(`      - { "uses": actions/checkout@${SHA} } # v4\n`));
  assert.equal(ok.uses, 1);
  assert.deepEqual(ok.violations, []);
});

test("block scalar bodies and quoted plain text are not scanned; scanning resumes after the block", () => {
  const text =
    `      - run: |\n          echo\n          uses: actions/fake@v1\n` +
    `      - run: >-\n          uses: actions/fake@v2\n` +
    `      - run: >+\n\n          uses: actions/fake@v3\n` +
    `      - name: "say uses: actions/fake@v4"\n        run: |2-\n            uses: actions/fake@v5\n` +
    `      - uses: actions/checkout@v4\n`;
  const r = checkPins(raw(text));
  assert.equal(r.uses, 1);
  assert.deepEqual(r.violations.map((v) => [v.line, v.ref]), [[15, "actions/checkout@v4"]]);
  const sameIndent = checkPins(raw(`      - run: |\n          echo\n        uses: actions/checkout@v4\n`));
  assert.equal(sameIndent.violations.length, 1);
});

// r2: a quote only opens at the start of a scalar/key; an unmatched quote never stops the scan.
test("stray quote inside a plain flow scalar does not hide later uses keys", () => {
  const lines = [
    `      - { name: x 'y, uses: actions/a@v1 }\n`,
    `      - { name: x "y, uses: actions/b@v1 }\n`,
    `      - [ x 'y, { uses: actions/c@v1 } ]\n`,
    `      - { name: x 'y, uses: actions/d@v1, z: 'q }\n`,
  ];
  for (const l of lines) {
    const r = checkPins(raw(l));
    assert.equal(r.uses, 1, l);
    assert.equal(r.violations.length, 1, l);
  }
  const ok = checkPins(raw(`      - { name: x 'y, uses: actions/a@${SHA} # v1 }\n`));
  assert.deepEqual(ok.violations, []);
});

test("tag and anchor prefixes on a uses key are skipped", () => {
  const r = checkPins(raw(`      - !!str uses: actions/checkout@v4\n      - &x uses: actions/cache@v4\n      - { !!str uses: actions/a@v1, &y uses: actions/b@v1 }\n`));
  assert.equal(r.uses, 4);
  assert.equal(r.violations.length, 4);
});

test("a quote glued to `:` or `?` is plain text and does not hide a later uses key", () => {
  for (const glued of [`x:'y`, `x:"y`, `a?'b`]) {
    const q = glued.includes("'") ? "'" : '"';
    const r = checkPins(raw(`      - { name: ${glued}, uses: a/b@v1, z: w${q} }\n`));
    assert.equal(r.uses, 1, glued);
    assert.equal(r.violations.length, 1, glued);
  }
  // a quote after `:` + space (or JSON-style after a quoted key) still opens a string
  const hidden = checkPins(raw(`      - { name: 'y, uses: a/b@v1', z: w }\n      - {"name":"y, uses: a/b@v1"}\n`));
  assert.equal(hidden.uses, 0);
});

test("an unclosed quote is plain text: later uses keys are still found", () => {
  const r = checkPins(raw(`      - { name: 'y, uses: a/b@v1 }\n`));
  assert.equal(r.uses, 1);
  assert.equal(r.violations.length, 1);
  const c = checkPins(raw(`      - uses: a/b@v1 # it's 'x\n`));
  assert.equal(c.uses, 1);
  assert.equal(c.violations.length, 1);
});

test("an unclosed quote does not stop comment stripping (block scalar header is still recognised)", () => {
  const r = checkPins(raw(`      - a: 'b: | # note\n          uses: x@v1\n      - uses: actions/checkout@${SHA} # v4\n`));
  assert.equal(r.uses, 1);
  assert.deepEqual(r.violations, []);
});

test("entry check falls back to resolved paths when realpath fails (import, no run)", () => {
  const code = `process.argv[1] = "/nonexistent-dir/none.mjs"; await import(${JSON.stringify(SCRIPT)});`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("a pinned composite action cannot substitute for a missing workflow", () => {
  const root = repo({ ".github/actions/foo/action.yml": wf(`actions/cache@${SHA} # v4`) });
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no workflow files/);
});

test("a pinned composite action cannot mask zero uses in a workflow", () => {
  const root = repo({
    ".github/workflows/ci.yaml": "jobs:\n  a:\n    steps:\n      - run: echo hi\n",
    ".github/actions/foo/action.yml": wf(`actions/cache@${SHA} # v4`),
  });
  assert.deepEqual(checkPins(root), { files: 2, uses: 1, violations: [] });
  const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no uses/);
});

test("only a YAML comment outside quoted flow values supplies a version", () => {
  for (const name of ['"Build #7"', "'Build #7'", '"Build #7 }"', 'Build#7']) {
    const step = `      - { uses: "actions/checkout@${SHA}", name: ${name} }`;
    const r = checkPins(raw(step + "\n"));
    assert.equal(r.uses, 1);
    assert.equal(r.violations.length, 1, name);
    assert.deepEqual(checkPins(raw(step + " # v4\n")).violations, []);
  }
  assert.equal(checkPins(raw(`      - uses: "actions/checkout@${SHA} # v4"\n`)).violations.length, 1);
});
