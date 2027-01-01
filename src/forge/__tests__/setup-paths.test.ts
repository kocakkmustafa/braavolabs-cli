/** Every path of `braavo setup` ends in a working setup or a plain message. The compiled command
 * runs with its own home; fetch is a stand-in that answers for the two local runtimes. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../exit-codes";
import { readSetupKeys } from "../setup-keys";

let root: string;
let bin: string;
let preload: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "braavo-setup-paths-"));
  bin = join(root, "dist", "braavo.js");
  preload = join(root, "isolated.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(root, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const build = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json",
    "--outDir", join(root, "dist")], { cwd: process.cwd(), encoding: "utf8", timeout: 30000 });
  expect(build.status, build.stdout + build.stderr).toBe(0);
  writeFileSync(preload, `
const os = require("node:os");
const fs = require("node:fs");
os.homedir = () => process.env.BRAAVO_TEST_HOME;
const local = JSON.parse(process.env.BRAAVO_TEST_LOCAL);
globalThis.fetch = async (url) => {
  fs.appendFileSync(process.env.BRAAVO_TEST_CALLS, String(url) + "\\n");
  const path = new URL(String(url)).pathname;
  if (path === "/api/tags" && local.ollama) return new Response(JSON.stringify({ models: local.ollama.map(name => ({ name, size: 1 })) }));
  if (path === "/v1/models" && local.lmstudio) return new Response(JSON.stringify({ data: local.lmstudio.map(id => ({ id })) }));
  if (new URL(String(url)).hostname === "localhost" || new URL(String(url)).hostname === "127.0.0.1") throw new TypeError("refused");
  return new Response("{}", { status: 401 });
};
`);
}, 40000);

afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

interface Options {
  local?: { ollama?: string[]; lmstudio?: string[] };
  env?: Record<string, string>;
  prepare?: (home: string) => void;
}
function run(args: string[], options: Options = {}) {
  const home = mkdtempSync(join(root, "home-"));
  const calls = join(home, "calls.txt");
  options.prepare?.(home);
  const result = spawnSync(process.execPath, ["--require", preload, bin, ...args], {
    cwd: home, encoding: "utf8", timeout: 8000,
    env: { PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", BRAAVO_NO_KEYCHAIN: "1",
      BRAAVO_TEST_HOME: home, BRAAVO_TEST_CALLS: calls, BRAAVO_TEST_LOCAL: JSON.stringify(options.local ?? {}), ...options.env },
  });
  expect(result.error).toBeUndefined();
  return { ...result, home, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

const file = (home: string, name: string, text: string) => {
  mkdirSync(join(home, ".braavo", name, ".."), { recursive: true });
  writeFileSync(join(home, ".braavo", name), text);
};
// The key store's two shapes: a names index beside the keychain on macOS, one file elsewhere.
const keysFile = process.platform === "darwin" ? "keys-index.json" : "keys.json";
const withKeys = (...providers: string[]) => (home: string) => file(home, "keys.json",
  JSON.stringify(Object.fromEntries(providers.map(p => [p, "synthetic-key-value"]))));
const running = (home: string) => file(home, join("daemon", "state.json"), JSON.stringify({ pid: process.pid, port: 12345 }));
const plain = (result: ReturnType<typeof run>) => expect(result.stdout + result.stderr).not.toMatch(/\bat .+:\d+:\d+|TypeError|E[A-Z]{3,}:/);

describe("braavo setup: the first run", () => {
  it("names both ways in when there is nothing yet", () => {
    const result = run(["setup"]);
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(result.stdout).toContain("braavo daemon start");
    expect(result.stdout).toContain("braavo keys add <provider>");
    expect(result.stdout).toContain("braavo models pull qwen3:8b");
    expect(JSON.parse(run(["setup", "--json"]).stdout)).toMatchObject({ usable: false, daemon: null, keys: [] });
  });

  it.each([{ ollama: ["installed"] }, { lmstudio: ["loaded"] }])("works with a local model alone %j", local => {
    const result = run(["setup"], { local });
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(result.stdout).toContain("Next: braavo daemon start");
  });

  // The keychain path of macOS cannot be fed with a file here; readSetupKeys below covers it.
  describe.skipIf(process.platform === "darwin")("with a stored key", () => {
    it("goes on to the daemon, then to the company", () => {
      expect(run(["setup"], { prepare: withKeys("anthropic") }).stdout).toContain("Next: braavo daemon start");
      const live = run(["setup"], { prepare: home => { withKeys("anthropic")(home); running(home); } });
      expect(live.stdout).toContain("Daemon running");
      expect(live.stdout).toContain('Next: braavo company init "<name>"');
    });

    it.each(["openai", "mistral", "openrouter", "deepseek"])("says to name a model for a %s key, and that form reaches the provider", provider => {
      const result = run(["setup"], { prepare: withKeys(provider) });
      expect(result.status, result.stderr).toBe(EXIT.OK);
      const name = provider.toUpperCase();
      expect(result.stdout).toContain(`No model is picked for ${name}. Name one when you run a task: braavo code <task> --model ${name}/<model>`);
      expect(result.stdout).not.toContain("models pull");
      const task = run(["code", "synthetic", "--model", `${name}/some-model`], { prepare: withKeys(provider) });
      expect(task.calls.filter(url => url.startsWith("https://")).length, task.stderr).toBeGreaterThan(0);
    });

    it.each(["google", "custom"])("names no task command for a %s key, which the local runner does not call", provider => {
      const result = run(["setup"], { prepare: withKeys(provider) });
      expect(result.stdout).toContain(`cannot use a ${provider.toUpperCase()} key yet`);
      expect(result.stdout).not.toContain("braavo code");
      const task = run(["code", "synthetic", "--model", `${provider.toUpperCase()}/some-model`], { prepare: withKeys(provider) });
      expect(task.stderr).toContain("not supported by the daemon");
    });

    it("names the model form for the key that can run, beside one that cannot", () => {
      const result = run(["setup"], { prepare: withKeys("google", "mistral") });
      expect(result.stdout).toContain("braavo code <task> --model MISTRAL/<model>");
    });

    it("keeps the plain next step for a stored secret that is no model key", () => {
      const result = run(["setup"], { prepare: withKeys("github") });
      expect(result.status).toBe(EXIT.OK);
      expect(result.stdout).toContain("No usable model yet");
    });

    it("gives the same next step with the local check on and no local model", () => {
      const result = run(["setup", "--check-local"], { prepare: withKeys("anthropic") });
      expect(result.stdout).toContain("Next: braavo daemon start");
      const unnamed = run(["setup", "--check-local"], { prepare: withKeys("mistral") });
      expect(unnamed.stdout).toContain("No model is picked for MISTRAL");
      expect(run(["setup", "--check-local"]).stdout).toContain("braavo models pull qwen3:8b");
    });
  });

  it.each(["{broken", "null", "7", '"text"', '{"openai":5}', "[1]"])("names a key file it cannot read and leaves it alone: %s", text => {
    const result = run(["setup"], { prepare: home => file(home, keysFile, text) });
    expect(result.status).toBe(EXIT.GENERAL);
    expect(result.stderr).toContain("Cannot read the key file");
    expect(result.stderr).toContain(keysFile);
    expect(readFileSync(join(result.home, ".braavo", keysFile), "utf8")).toBe(text);
    plain(result);
  });

  it("names a settings folder it cannot use", () => {
    const result = run(["setup"], { prepare: home => writeFileSync(join(home, ".braavo"), "a file") });
    expect(result.status).toBe(EXIT.GENERAL);
    expect(result.stderr).toContain("Cannot use the folder");
    plain(result);
  });

  it.each([["--host"], ["--host", " "]])("asks for the address after %j", (...args) => {
    const result = run(["setup", ...args]);
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.stderr).toContain("braavo setup [--check-local] [--host <url>]");
    expect(result.calls).toEqual([]);
  });

  it.each([
    ["127.0.0.1:11434", "http://127.0.0.1:11434"], ["0.0.0.0", "http://127.0.0.1:11434"],
    [":8080", "http://127.0.0.1:8080"], ["localhost", "http://localhost:11434"], ["", "http://localhost:11434"],
  ])("finds the models with OLLAMA_HOST=%s", (value, base) => {
    const result = run(["setup"], { local: { ollama: ["installed"] }, env: { OLLAMA_HOST: value } });
    expect(result.calls).toContain(`${base}/api/tags`);
    expect(result.stdout).toContain("Local models (Ollama): installed");
  });

  it("speaks the chosen language", () => {
    const result = run(["setup", "--lang", "tr"], { prepare: home => file(home, keysFile, "{broken") });
    expect(result.stderr).toContain("anahtar dosyası okunamıyor");
  });
});

describe("braavo setup --import-settings: every ending", () => {
  const args = ["setup", "--import-settings", "claude", "--dir", ".", "--yes"];
  const settings = (home: string) => writeFileSync(join(home, "settings.json"), JSON.stringify({ model: "claude-sonnet-5-5" }));

  it("saves a preset and names the command that uses it", () => {
    const result = run(args, { prepare: settings });
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(result.stdout).toMatch(/braavo code <task> --preset [a-f0-9]{32}/);
  });

  it.each([
    ["no settings file", args, () => {}, "No supported settings found"],
    ["unknown tool", ["setup", "--import-settings", "other", "--dir", ".", "--yes"], settings, "No supported settings found"],
    ["no folder given", ["setup", "--import-settings", "claude"], settings, "usage: braavo setup"],
    ["no yes", args.slice(0, -1), settings, "--yes"],
    ["preset folder taken", args, (home: string) => { settings(home); file(home, "presets", "a file"); }, "Could not save the local preset"],
  ] as const)("ends in a plain message: %s", (_name, argv, prepare, message) => {
    const result = run([...argv], { prepare });
    expect(result.status).not.toBe(EXIT.OK);
    expect(result.stderr.toLowerCase()).toContain(message.toLowerCase());
    plain(result);
  });
});

describe("readSetupKeys with a keychain", () => {
  const read = (names: string, get: (account: string) => string | null) => {
    const dir = mkdtempSync(join(root, "keys-"));
    writeFileSync(join(dir, "keys-index.json"), names);
    return readSetupKeys({ platform: "darwin", dir, secrets: { get: (_s: string, a: string) => get(a), set: () => {}, delete: () => false } });
  };

  it("counts only the keys the keychain still gives", () => {
    expect(read('["anthropic","openai","mistral"]', a => a === "anthropic" ? "synthetic-key-value" : a === "openai" ? null : (() => { throw new Error("locked"); })()))
      .toEqual({ names: ["anthropic"], unreadable: ["openai", "mistral"] });
  });

  it.each(["{}", "[1]", "broken", "null"])("names an index it cannot read: %s", text => {
    expect(read(text, () => null)).toEqual({ badFile: expect.stringContaining("keys-index.json") });
  });
});
