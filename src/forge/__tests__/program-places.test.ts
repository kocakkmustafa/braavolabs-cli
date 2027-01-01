import { cpSync, existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeFolder, WINDOWS } from "../../test-support/platform";
import { CompanyMemory } from "../../daemon/memory";
import { git } from "../../daemon/repair-git";
import { defaultRunCmd } from "../fix";
import { defaultMcpSpawn } from "../mcp";
import { collectRepoContext } from "../repo";
import { speak, speechCommand } from "../speak";
import { probeVendor } from "../spawn";

// Every start is written down. Only the made-up Windows below stops it there; otherwise the program is started as asked.
const seen = vi.hoisted(() => ({ started: [] as string[], stop: false }));
vi.mock("node:child_process", async original => {
  const cp = await original<typeof import("node:child_process")>();
  const noted = (start: (...a: any[]) => unknown) => (command: string, ...rest: unknown[]) => {
    seen.started.push(command);
    if (seen.stop) throw new Error("not started in this test");
    return start(command, ...rest);
  };
  return { ...cp, spawn: noted(cp.spawn), spawnSync: noted(cp.spawnSync), execFileSync: noted(cp.execFileSync) };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const dirs: string[] = [];
afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  seen.started = [];
  seen.stop = false;
  while (dirs.length) await removeFolder(dirs.pop()!);
});
const folder = () => { const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "program-places-"))); dirs.push(dir); return dir; };

it.each<[string, (dir: string) => unknown]>([
  ["the look at a repository", dir => collectRepoContext({ cwd: dir })],
  ["the git of repair and work copies", dir => git(dir, ["status"])],
  ["the git of the memory", dir => new CompanyMemory(dir, {} as never).commit("x")],
  ["a server of MCP", () => defaultMcpSpawn("server", [], {})],
  ["the test command of fix", () => defaultRunCmd("true")],
  ["the voice", () => speak("hello", { command: speechCommand("win32", () => true) })],
  ["the version of an employee", () => probeVendor("claude", { which: () => "claude" })],
])("Windows is given the whole path of the program, never a bare name: %s", async (_what, start) => {
  const dir = folder();
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.stubEnv("PATH", ".;bin;");
  seen.stop = true;
  await (async () => start(dir))().catch(() => {});
  expect(seen.started.length).toBeGreaterThan(0);
  expect(seen.started.filter(command => !win32.isAbsolute(command))).toEqual([]);
});

it("the voice of Windows is looked for without starting anything", () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.stubEnv("PATH", ".;bin;");
  expect(speechCommand()).toBeNull();
  expect(seen.started).toEqual([]);
});

it("a program of the same name in the project is not the one that is started", async () => {
  vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined); // a person can set it, and then Windows keeps to PATH by itself
  const project = folder(), mark = join(project, "started");
  expect((await git(project, ["init", "-q"])).code).toBe(0);
  if (WINDOWS) cpSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe"), join(project, "git.exe"));
  else writeFileSync(join(project, "git"), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  expect((await git(project, ["rev-parse", "--is-inside-work-tree"])).out.trim()).toBe("true");
  expect(collectRepoContext({ cwd: project }).ok).toBe(true);
  expect(existsSync(mark)).toBe(false);
});
