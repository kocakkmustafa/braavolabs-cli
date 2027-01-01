import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StreamEvent } from "../../core/providers";
import { runCoder, runHook, runHookNet } from "../coder";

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
  const plain = (start: (...a: any[]) => unknown) => (bin: string, args: string[], options: object) =>
    bin === "/usr/bin/sandbox-exec" ? start(args.at(-3), args.slice(-2), options) : start(bin, args, options);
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
]);

async function commandOutput(command: string): Promise<string> {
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
    shell: { platform: "darwin", home: tmp(), approve: async () => true },
  });
  return sent[1].find((m: any) => m.role === "tool").content;
}

describe("the environment of what the coding agent runs", () => {
  // Windows has no sandbox for commands, so nothing is run there and there is no environment to look at.
  it.skipIf(process.platform === "win32").each([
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
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    expect([...seen.keys()].filter((name) => !OPTIONAL.has(name)).sort()).toEqual([...GIVEN, ...more].sort());
    expect([...seen.values()].join("\n")).not.toContain("planted");
    expect(seen.get("LANG")).toBe("tr_TR.UTF-8");
  });
});
