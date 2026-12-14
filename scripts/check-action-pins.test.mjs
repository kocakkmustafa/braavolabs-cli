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
