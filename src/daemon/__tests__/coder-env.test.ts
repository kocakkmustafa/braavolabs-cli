import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../../core/providers";
import { WINDOWS } from "../../test-support/platform";
import { runCoder, runHook, runHookNet } from "../coder";

const started = vi.hoisted(() => [] as string[]);

// macOS's sandbox program is replaced by a plain start of the same command with the same options, so the environment
// of a real child is seen on every system. What the sandbox itself allows is tested in coder-sandbox*.test.ts.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    existsSync: (p: Parameters<typeof fs.existsSync>[0]) => p === "/usr/bin/sandbox-exec" || fs.existsSync(p),
  };
});
vi.mock("node:child_process", async (original) => {
  const cp = await original<typeof import("node:child_process")>();
  const plain = (start: (...a: any[]) => unknown) => (bin: string, args: string[], options: object) => {
    started.push(bin);
    if (bin !== "/usr/bin/sandbox-exec") return start(bin, args, options);
    // Windows has no /bin/sh and no `env`: a Node of the same options says there what it was given.
    return WINDOWS ? start(process.execPath, ["-e", "for (const [k, v] of Object.entries(process.env)) console.log(k + '=' + v)"], options) : start(args.at(-3), args.slice(-2), options);
  };
  return { ...cp, spawn: plain(cp.spawn), spawnSync: plain(cp.spawnSync) };
});

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "braavo-env-")));
  dirs.push(d);
  return d;
};

/** Made-up values: keys of model programs, of other tools and of Braavo itself, and one name nobody knows. */
const PLANTED = {
  ANTHROPIC_API_KEY: "planted",
  OPENAI_API_KEY: "planted",
  GEMINI_API_KEY: "planted",
  AWS_SECRET_ACCESS_KEY: "planted",
  GITHUB_TOKEN: "planted",
  SSH_AUTH_SOCK: "/planted",
  DATABASE_URL: "planted",
  BRAAVO_SESSION: "planted",
  MADE_UP_NAME: "planted",
};
const GIVEN = ["HOME", "LANG", "PATH", "TERM", "TMPDIR"];
const PROXY = ["HTTPS_PROXY", "HTTP_PROXY", "http_proxy", "https_proxy"];
/** Allowed when the machine has them, or set by the shell that runs the command. */
const OPTIONAL = new Set([
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "__CF_USER_TEXT_ENCODING",
  // Windows itself puts these into every program that is started (libuv's list): where the system, the person's folder and the
  // temporary files are, and no value of the one who starts it beyond that.
  ...(WINDOWS ? ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"] : []),
]);

async function commandOutput(command: string, platform: NodeJS.Platform = "darwin"): Promise<string> {
  const turns: StreamEvent[][] = [
    [
      { type: "tool_call", call: { id: "1", name: "run_command", argumentsJson: JSON.stringify({ command }) } },
      { type: "done", stopReason: "tool_use" },
    ],
    [
      { type: "text", text: "ok" },
      { type: "done", stopReason: "end_turn" },
    ],
  ];
  const sent: any[] = [];
  const call = {
    ok: true as const,
    async *stream(request: any) {
      sent.push(structuredClone(request.messages));
      yield* turns.shift() ?? [];
    },
  };
  await runCoder({
    root: tmp(),
    task: "t",
    call: call as never,
    checkpointDir: tmp(),
    sessionId: "s",
    shell: { platform, home: tmp(), approve: async () => true },
  });
  return sent[1].find((m: any) => m.role === "tool").content;
}

describe("the environment of what the coding agent runs", () => {
  it.each([
    { what: "a command", run: (c: string) => commandOutput(c, "win32"), says: /^error: running commands is off for this run$/ },
    { what: "a hook", run: async (c: string) => runHook(c, tmp(), "a.ts", "win32").output, says: /^no OS sandbox available; hook not run$/ },
    { what: "a hook with allowed hosts", run: async (c: string) => (await runHookNet(c, tmp(), "a.ts", "win32", { allow: ["example.com"] })).output, says: /^no OS sandbox available; hook not run$/ },
  ])("on Windows, where there is no sandbox, $what is not run at all", async ({ run, says }) => {
    started.length = 0;
    expect(await run("env")).toMatch(says);
    expect(started).toEqual([]);
  });

  it.each([
    { what: "a command", run: commandOutput, more: [] },
    { what: "a hook", run: async (c: string) => runHook(c, tmp(), "a.ts", "darwin").output, more: ["BRAAVO_FILE"] },
    {
      what: "a hook with allowed hosts",
      run: async (c: string) => (await runHookNet(c, tmp(), "a.ts", "darwin", { allow: ["example.com"] })).output,
      more: ["BRAAVO_FILE", ...PROXY],
    },
  ])("$what gets the listed names only", async ({ run, more }) => {
    for (const [name, value] of Object.entries({ ...PLANTED, LANG: "tr_TR.UTF-8" })) vi.stubEnv(name, value);
    const seen = new Map(
      (await run("env"))
        .split(/\r?\n/)
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    // Windows makes no difference between capitals in these names: http_proxy and HTTP_PROXY are one there.
    const names = (all: Iterable<string>) => [...new Set([...all].map((name) => (WINDOWS ? name.toUpperCase() : name)))].sort();
    expect(names(seen.keys()).filter((name) => !OPTIONAL.has(name))).toEqual(names([...GIVEN, ...more]));
    expect([...seen.values()].join("\n")).not.toContain("planted");
    expect(seen.get("LANG")).toBe("tr_TR.UTF-8");
  });
});
