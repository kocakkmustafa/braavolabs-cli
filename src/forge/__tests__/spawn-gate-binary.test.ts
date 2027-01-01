import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EXIT } from "../exit-codes";
import { LOCALES } from "../locale";
import { expectMode, installProgram, WINDOWS } from "../../test-support/platform";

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
      PATH: WINDOWS ? fakeBin : `${fakeBin}:/usr/bin:/bin`,
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"), // the home folder of Windows
      BRAAVO_LOCALE: "en",
      NO_COLOR: "1",
      BRAAVO_NO_KEYCHAIN: "1", // never touch the developer's real keychain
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
    installProgram(
      fakeBin,
      name,
      `const fs = require("node:fs");
const say = (line) => fs.appendFileSync(${JSON.stringify(marker)}, line + "\\n");
const args = process.argv.slice(2), env = process.env;
say("${name} started");
for (const a of args) say("arg:" + a);
say("home:" + (env.CODEX_HOME ?? ""));
for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY"]) if (env[key]) say(key + " is set");
if (env.CODEX_API_KEY === env.OPENAI_API_KEY) say("key-passed");
if (args.includes("app-server")) {
  console.log('{"method":"thread/started","params":{"thread":{"id":"thr_made_up"}}}');
  console.log('{"method":"turn/started","params":{"threadId":"thr_made_up","turn":{"id":"turn_made_up"}}}');
  setTimeout(() => {}, 2000);
}
`,
    );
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
    expect(list.stdout).toContain("Anmeldung: dein eigenes Anthropic (Claude)-Abonnement");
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
    expect(log).toContain(`home:${join(realpathSync.native(root), "home", ".braavo", "codex-home")}`);
    expect(log).not.toContain("sk-test-not-a-real-key");
    expect(readFileSync(join(personHome, "auth.json"), "utf8")).toBe(saved);
    expectMode(join(root, "home", ".braavo", "codex-home"), 0o700);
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

  const KEY = { OPENAI_API_KEY: "sk-test-not-a-real-key" };
  const personHome = () => join(root, "home", ".codex");
  const ownHome = () => join(root, "home", ".braavo", "codex-home");
  const SAVED = '{"auth_mode":"chatgpt","tokens":{"id_token":"made-up"}}';
  const freshHomes = () => {
    rmSync(ownHome(), { recursive: true, force: true });
    rmSync(personHome(), { recursive: true, force: true });
    mkdirSync(personHome(), { recursive: true });
    mkdirSync(join(root, "home", ".braavo"), { recursive: true });
    writeFileSync(join(personHome(), "auth.json"), SAVED);
  };

  it("an own home or login file that is a link to the person's codex home: refused, codex is not started, the saved login stays", () => {
    freshHomes();
    symlinkSync(personHome(), ownHome());
    const linked = run(["spawn", "codex", "--quiet", "hello"], KEY);
    expect(linked.status).toBe(EXIT.GENERAL);
    expect(linked.stderr).toContain("is a link or not a folder");
    rmSync(ownHome());
    mkdirSync(ownHome());
    for (const link of [symlinkSync, linkSync]) {
      link(join(personHome(), "auth.json"), join(ownHome(), "auth.json"));
      const r = run(["--lang", "tr", "spawn", "codex", "--quiet", "hello"], KEY);
      expect(r.status).toBe(EXIT.GENERAL);
      expect(r.stderr).toContain("codex başlatılmadı");
      rmSync(join(ownHome(), "auth.json"));
    }
    expect(started()).toBe("");
    expect(readFileSync(join(personHome(), "auth.json"), "utf8")).toBe(SAVED);
    expect(readdirSync(personHome())).toEqual(["auth.json"]);
  });

  it("the person's own CODEX_HOME is never used, and a braavo started inside our codex session still works", () => {
    freshHomes();
    const refused = run(["spawn", "codex", "--quiet"], { ...KEY, CODEX_HOME: ownHome() });
    expect(refused.status).toBe(EXIT.GENERAL);
    expect(refused.stderr).toContain("same place as your own codex folder");
    expect(started()).toBe("");
    const other = run(["spawn", "codex", "--quiet"], { ...KEY, CODEX_HOME: join(root, "home", "mine") });
    expect(other.status).toBe(0);
    expect(started()).toContain(`home:${realpathSync.native(ownHome())}`);
    const nested = run(["spawn", "codex", "--quiet"], { ...KEY, CODEX_HOME: ownHome(), BRAAVO_CODEX_HOME: ownHome() });
    expect(nested.status).toBe(0);
  });

  it("--list looks at codex's version in the own home; with an unusable one it shows no version and starts nothing", () => {
    freshHomes();
    expect(run(["spawn", "--list"]).status).toBe(0);
    expect(started()).toContain(`codex started\narg:--version\nhome:${realpathSync.native(ownHome())}\n`);
    rmSync(marker);
    rmSync(ownHome(), { recursive: true });
    symlinkSync(personHome(), ownHome());
    expect(run(["spawn", "--list"]).status).toBe(0);
    expect(started()).not.toContain("codex started");
    expect(readdirSync(personHome())).toEqual(["auth.json"]);
    rmSync(ownHome());
  });

  it("codex app-server --bridge keeps its thread and turn ids although the forced login stands first", () => {
    freshHomes();
    writeFileSync(
      join(root, "home", ".braavo", "config.json"),
      JSON.stringify({ apiUrl: "http://127.0.0.1:9/api/v1", token: "made-up", companyId: "c" }),
    );
    const r = run(["spawn", "codex", "app-server", "--bridge", "--quiet"], KEY);
    rmSync(join(root, "home", ".braavo", "config.json"));
    expect(r.status, r.stderr).toBe(0);
    expect(started().indexOf("arg:-c")).toBeLessThan(started().indexOf("arg:app-server"));
    const dir = join(root, "home", ".braavo", "spawn-runs");
    const record = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("");
    expect(record).toContain("thr_made_up");
    expect(record).toContain("turn_made_up");
  });

  it("a prompt that only contains the words forced_login_method is not refused; the setting is, in every language", () => {
    freshHomes();
    expect(run(["spawn", "claude", "--quiet", "-p", "what is forced_login_method?"]).status).toBe(0);
    expect(run(["spawn", "claude", "--quiet", "-c", "forced_login_method"]).status).toBe(0);
    expect(run(["spawn", "codex", "--quiet", "exec", "what is forced_login_method?"], KEY).status).toBe(0);
    rmSync(marker);
    const texts = LOCALES.map((l) => {
      const r = run(["--lang", l, "spawn", "codex", "-c", "forced_login_method=1"], KEY);
      expect(r.status, l).toBe(EXIT.USAGE);
      return r.stderr;
    });
    expect(new Set(texts).size).toBe(14);
    expect(existsSync(marker)).toBe(false);
  }, 120000);

  it("says before the start that codex keeps the key, in which file, and how to change it, in every language", () => {
    freshHomes();
    const file = join(root, "home", ".braavo", "codex-home", "auth.json");
    const en = run(["spawn", "codex"], KEY).stderr;
    expect(en).toContain("goes on using it, even after you change the key in your environment");
    expect(en).toContain(`delete the file ${file} before the start`);
    const texts = LOCALES.map((l) => {
      const r = run(["--lang", l, "spawn", "codex"], KEY);
      expect(r.status, l).toBe(0);
      const line = r.stderr.split("\n").find((x) => x.includes(file));
      expect(line, l).toBeTruthy();
      return line;
    });
    expect(new Set(texts).size).toBe(14);
  }, 120000);

  it("looks at the own home once more right before each start, plain and --bridge: a link put there in between is refused", () => {
    // Loaded into the built CLI: swaps the own home for a link to the person's when the text before the start is
    // written, which is after the first look and before the last one.
    const swap = join(root, "swap.cjs");
    const swapped = join(root, "swapped");
    writeFileSync(
      swap,
      `const fs = require("node:fs");
const write = process.stderr.write;
let done = false;
process.stderr.write = function (text, ...rest) {
  if (!done && String(text).includes("codex starts with your own API key")) {
    done = true;
    fs.rmSync(process.env.OWN, { recursive: true });
    fs.symlinkSync(process.env.PERSON, process.env.OWN);
    fs.writeFileSync(process.env.SWAPPED, "");
  }
  return write.call(this, text, ...rest);
};
`,
    );
    const env = {
      ...KEY,
      NODE_OPTIONS: `--require "${swap.replace(/\\/g, "/")}"`,
      OWN: ownHome(),
      PERSON: personHome(),
      SWAPPED: swapped,
    };
    const config = join(root, "home", ".braavo", "config.json");
    for (const args of [["hello"], ["--bridge", "hello"]]) {
      freshHomes();
      rmSync(marker, { force: true });
      rmSync(swapped, { force: true });
      writeFileSync(config, JSON.stringify({ apiUrl: "http://127.0.0.1:9/api/v1", token: "made-up", companyId: "c" }));
      const r = run(["spawn", "codex", ...args], env);
      rmSync(config);
      expect(existsSync(swapped), "the swap took place").toBe(true);
      expect(started(), args.join(" ")).toBe("");
      expect(r.status).toBe(EXIT.GENERAL);
      expect(r.stderr).toContain("is a link or not a folder");
      expect(readFileSync(join(personHome(), "auth.json"), "utf8")).toBe(SAVED);
      rmSync(ownHome());
    }
  });

  it("company hire-cli codex is refused at once, in the person's language, without a daemon", () => {
    const hire = (...lang: string[]) =>
      run([...lang, "company", "hire-cli", "codex", "--workdir", root, "--company", "made-up"]);
    const en = hire();
    expect(en.stderr).toContain("The codex employee route is not available yet");
    expect(en.status).toBe(EXIT.GENERAL);
    expect(hire("--lang", "tr").stderr).toContain("codex çalışan yolu henüz kullanılamıyor");
  });
});
