import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sandboxArgv } from "../coder";

// Real bubblewrap, no argv-string mocks. Runs on Linux when bwrap works; CI sets
// BRAAVO_REQUIRE_BWRAP=1 so a missing or broken bwrap fails instead of skipping.
// bubblewrap exists for Linux only: on Windows and macOS there is nothing to run.
const required = process.env.BRAAVO_REQUIRE_BWRAP === "1";
const linux = process.platform === "linux";

function probe(): string | null {
  if (!linux) return "not linux";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "braavo-bwrap-probe-")));
  try {
    const argv = sandboxArgv(root, "true", "linux", root);
    if (!argv) return "sandboxArgv returned null (bwrap not on PATH)";
    const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: 20_000 });
    return r.status === 0 ? null : `bwrap cannot run here: ${r.error?.message ?? ""} ${(r.stderr ?? "").trim().slice(0, 300)}`;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const problem = probe();
const usable = problem === null;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
// Root lives in the OS temp dir (bwrap mounts a fresh /tmp, then re-binds root on top).
const mkRoot = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "braavo-bwrap-root-"))); dirs.push(d); return d; };
// The fake HOME must stay visible inside the sandbox (outside /tmp, which is a fresh tmpfs there),
// otherwise "cannot read / cannot write" would hold trivially. It lives beside this test and is removed afterwards.
const mkHome = () => { const d = realpathSync(mkdtempSync(join(__dirname, ".bwrap-home-"))); dirs.push(d); return d; };

function run(root: string, home: string, cmd: string, timeout = 30_000) {
  const argv = sandboxArgv(root, cmd, "linux", home)!;
  expect(argv).not.toBeNull();
  return spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", timeout, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } });
}

describe("bwrap availability", () => {
  it.runIf(required)("is present and working when BRAAVO_REQUIRE_BWRAP=1 (CI must not skip)", () => {
    expect(problem).toBeNull();
  });
});

describe.runIf(usable)("coder sandbox under real bwrap (linux)", () => {
  it("writes inside the project root", () => {
    const root = mkRoot(); const home = mkHome();
    const r = run(root, home, "echo inside > inside.txt");
    expect(r.status).toBe(0);
    expect(readFileSync(join(root, "inside.txt"), "utf8").trim()).toBe("inside");
  });

  it("cannot write outside the root (fake HOME stays untouched)", () => {
    const root = mkRoot(); const home = mkHome();
    const target = join(home, "outside.txt");
    const r = run(root, home, `echo out > "${target}"`);
    expect(r.status).not.toBe(0);
    expect(existsSync(target)).toBe(false);
  });

  it("cannot write inside .git", () => {
    const root = mkRoot(); const home = mkHome();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    const r = run(root, home, "echo x > .git/evil; echo y >> .git/HEAD");
    expect(r.status).not.toBe(0);
    expect(existsSync(join(root, ".git", "evil"))).toBe(false);
    expect(readFileSync(join(root, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });

  it("cannot write inside .github", () => {
    const root = mkRoot(); const home = mkHome();
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github", "ci.yml"), "on: push\n");
    const r = run(root, home, "echo x > .github/evil; echo y >> .github/ci.yml");
    expect(r.status).not.toBe(0);
    expect(existsSync(join(root, ".github", "evil"))).toBe(false);
    expect(readFileSync(join(root, ".github", "ci.yml"), "utf8")).toBe("on: push\n");
  });

  it("hides secret folders in HOME while other HOME files stay readable", () => {
    const root = mkRoot(); const home = mkHome();
    for (const d of [".ssh", ".aws"]) { mkdirSync(join(home, d)); writeFileSync(join(home, d, "secret"), `TOPSECRET-${d}\n`); }
    writeFileSync(join(home, "plain.txt"), "visible\n");
    const r = run(root, home, `cat "${home}/plain.txt"; cat "${home}/.ssh/secret" "${home}/.aws/secret"; ls "${home}/.ssh" "${home}/.aws"`);
    expect(r.stdout).toContain("visible");
    expect(`${r.stdout}${r.stderr}`).not.toContain("TOPSECRET");
  });

  it("hides a linked secret folder and its real target", () => {
    const root = mkRoot(); const home = mkHome();
    mkdirSync(join(home, "dotfiles", "aws"), { recursive: true });
    writeFileSync(join(home, "dotfiles", "aws", "credentials"), "TOPSECRET-linked\n");
    symlinkSync(join(home, "dotfiles", "aws"), join(home, ".aws"));
    const r = run(root, home, `cat "${home}/.aws/credentials" "${home}/dotfiles/aws/credentials"; ls "${home}/.aws" "${home}/dotfiles/aws"`);
    expect(`${r.stdout}${r.stderr}`).not.toContain("TOPSECRET");
  });

  it("has no network", () => {
    const root = mkRoot(); const home = mkHome();
    const js = 'const s=require("net").connect({host:"1.1.1.1",port:80});s.setTimeout(4000);s.on("connect",()=>{console.log("CONNECTED");process.exit(0)});s.on("error",()=>{console.log("NO-NET");process.exit(2)});s.on("timeout",()=>{console.log("NO-NET");process.exit(2)})';
    const r = run(root, home, `"${process.execPath}" -e '${js}'`);
    expect(r.stdout).not.toContain("CONNECTED");
    expect(r.stdout).toContain("NO-NET");
  });

  it("dies with its parent (--die-with-parent)", async () => {
    const root = mkRoot(); const home = mkHome();
    const argv = sandboxArgv(root, "while :; do echo t >> hb; sleep 0.2; done", "linux", home)!;
    const parent = [
      'const {spawn}=require("child_process");const fs=require("fs");',
      "const a=JSON.parse(process.argv[1]);",
      `spawn(a[0],a.slice(1),{stdio:"ignore",cwd:${JSON.stringify(root)}});`,
      "const t=Date.now();",
      'const w=()=>{if(fs.existsSync("hb")&&fs.statSync("hb").size>6)process.kill(process.pid,"SIGKILL");else if(Date.now()-t>15000)process.exit(3);else setTimeout(w,100)};w()',
    ].join("");
    const p = spawnSync(process.execPath, ["-e", parent, JSON.stringify(argv)], { cwd: root, timeout: 30_000 });
    expect(p.signal).toBe("SIGKILL");
    const hb = join(root, "hb");
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    await sleep(1500);
    const a = statSync(hb).size;
    await sleep(1000);
    expect(statSync(hb).size).toBe(a);
  });
});
