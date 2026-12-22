import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-codes";

// MAL-10 / EK4-03: the command gate of `braavo spawn`, proven on the BUILT entry point with fake vendor programs on
// PATH (no real vendor binary, no key value used, nothing leaves the machine). A refused surface exits 3 and never
// starts the program; a permitted surface or the customer's own key starts it.
let root: string;
let bin: string;
let fakeBin: string;
let marker: string;

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      HOME: join(root, "home"),
      BRAAVO_LOCALE: "en",
      NO_COLOR: "1",
      ...env,
    },
  });
const started = () => {
  try {
    return readFileSync(marker, "utf8");
  } catch {
    return "";
  }
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "braavo-spawn-gate-"));
  bin = join(root, "dist", "braavo.js");
  fakeBin = join(root, "fakebin");
  marker = join(root, "started.log");
  mkdirSync(join(root, "home"), { recursive: true });
  mkdirSync(fakeBin);
  copyFileSync(join(process.cwd(), "package.json"), join(root, "package.json"));
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const build = spawnSync(
    process.execPath,
    [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(root, "dist")],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 170000,
    },
  );
  expect(build.status, build.stdout + build.stderr).toBe(0);
  for (const name of ["claude", "codex"]) {
    const p = join(fakeBin, name);
    writeFileSync(
      p,
      `#!/bin/sh\necho "${name} started" >> "${marker}"\nfor a in "$@"; do echo "arg:$a" >> "${marker}"; done\nenv | grep -E '^(OPENAI_API_KEY|CODEX_API_KEY)=' | sed 's/=.*/ is set/' >> "${marker}"\necho "home:$CODEX_HOME" >> "${marker}"\n[ "$CODEX_API_KEY" = "$OPENAI_API_KEY" ] && echo "key-passed" >> "${marker}"\nexit 0\n`,
    );
    chmodSync(p, 0o755);
  }
}, 180000);

beforeEach(() => {
  rmSync(marker, { force: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("braavo spawn command gate (built CLI)", { timeout: 30000 }, () => {
  it("refuses codex without the customer's own key: exit 3, the program is not started, the text names the key routes", () => {
    const r = run(["spawn", "codex"]);
    expect(r.status).toBe(EXIT.AUTH);
    expect(started()).not.toContain("codex");
    expect(r.stderr).toContain("subscription sign-in is not available");
    expect(r.stderr).toContain("OPENAI_API_KEY or CODEX_API_KEY");
    expect(r.stderr).toContain("braavo local");
  });

  it("starts codex when the customer's own key variable is set (the value is never printed)", () => {
    const r = run(["spawn", "codex", "--quiet"], { OPENAI_API_KEY: "sk-test-not-a-real-key" });
    expect(r.status).toBe(0);
    expect(started()).toContain("codex started");
    expect(r.stdout + r.stderr).not.toContain("sk-test-not-a-real-key");
  });

  it("an empty key variable is not a key", () => {
    const r = run(["spawn", "codex"], { OPENAI_API_KEY: "   " });
    expect(r.status).toBe(EXIT.AUTH);
  });

  it("starts the plain claude program on the customer's own subscription (no key needed)", () => {
    const r = run(["spawn", "claude", "--quiet"]);
    expect(r.status).toBe(0);
    expect(started()).toContain("claude started");
  });

  it("refuses claude --bridge without an own key, and does not start the program", () => {
    const r = run(["spawn", "claude", "--bridge"]);
    expect(r.status).toBe(EXIT.AUTH);
    expect(started()).not.toContain("claude");
    expect(r.stderr).toContain("ANTHROPIC_API_KEY");
  });

  it("shows the refusal and the --list sign-in lines in the chosen language", () => {
    const refused = run(["--lang", "tr", "spawn", "codex"]);
    expect(refused.status).toBe(EXIT.AUTH);
    expect(refused.stderr).toContain("aboneliğiyle oturum açma Braavolabs’ta kullanılamıyor");
    expect(refused.stderr).not.toContain("subscription sign-in is not available");
    const list = run(["--lang", "de", "spawn", "--list"]);
    expect(list.stdout).toContain("Anmeldung: Ihr eigenes Anthropic (Claude)-Abonnement");
    expect(list.stdout).toContain("keine Abo-Anmeldung für OpenAI (ChatGPT / Codex)");
  });

  it("starts codex in its own home, forced API login first, key in the environment only; the person's own codex home stays byte for byte the same", () => {
    // a made-up saved ChatGPT login in the person's own home (never the real ~/.codex)
    const personHome = join(root, "home", ".codex");
    mkdirSync(personHome, { recursive: true });
    const saved = '{"auth_mode":"chatgpt","tokens":{"id_token":"made-up"}}';
    writeFileSync(join(personHome, "auth.json"), saved);
    const r = run(["spawn", "codex", "--quiet", "hello"], { OPENAI_API_KEY: "sk-test-not-a-real-key" });
    expect(r.status).toBe(0);
    const log = started();
    const forced = log.indexOf('arg:forced_login_method="api"');
    expect(forced).toBeGreaterThan(-1);
    expect(log.indexOf("arg:-c")).toBeLessThan(forced);
    expect(forced).toBeLessThan(log.indexOf("arg:hello"));
    expect(log).toContain("key-passed"); // CODEX_API_KEY carries the key
    expect(log).toContain(`home:${join(root, "home", ".braavo", "codex-home")}`);
    expect(log).not.toContain("sk-test-not-a-real-key");
    expect(readFileSync(join(personHome, "auth.json"), "utf8")).toBe(saved);
    expect(statSync(join(root, "home", ".braavo", "codex-home")).mode & 0o777).toBe(0o700);
  });

  it("adds nothing for claude, and refuses a caller that sets the login method itself", () => {
    run(["spawn", "claude", "--quiet"]);
    expect(started()).not.toContain("forced_login_method");
    rmSync(marker, { force: true });
    const r = run(["spawn", "codex", "--quiet", "-c", 'forced_login_method="chatgpt"'], {
      OPENAI_API_KEY: "sk-test-not-a-real-key",
    });
    expect(r.status).not.toBe(0);
    expect(started()).toBe("");
  }, 30000);
});
