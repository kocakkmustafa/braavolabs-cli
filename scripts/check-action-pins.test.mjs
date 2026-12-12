import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
