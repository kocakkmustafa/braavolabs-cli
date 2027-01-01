import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { expect } from "vitest";

export const WINDOWS = process.platform === "win32";

/** A short folder for made-up files: some tests measure the length of the names that lie in it. Windows has no /tmp. */
export const SHORT_TMP = WINDOWS ? tmpdir() : "/tmp";

/**
 * Who may read and write a file or folder. Windows has no such bits: Node shows 0o666 for every file there, and the access list
 * inherited from the person's own folder decides. So there only the existence is checked.
 */
export function expectMode(path: string, mode: number): void {
  const stat = statSync(path);
  if (!WINDOWS) expect(stat.mode & 0o777).toBe(mode);
}

/**
 * Removes a folder of a test with all that is in it. Windows refuses while a program that was just ended still stands in the folder,
 * so there it is tried again for a few seconds; a folder that stays in use still fails the test.
 */
export async function removeFolder(dir: string): Promise<void> {
  for (let left = WINDOWS ? 50 : 0; ; left--) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch (error) { if (left <= 0 || !["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    await pause(100);
  }
}

/**
 * Source for a made-up terminal: the person presses Ctrl-C. On Windows a program cannot send that to itself (`process.kill` ends it at
 * once, whatever the signal), so there the event comes the way Node raises it for the real key.
 */
export const CTRL_C = WINDOWS ? `process.emit("SIGINT", "SIGINT")` : `process.kill(process.pid, "SIGINT")`;

/** A program that ended itself with SIGKILL: Windows has no signals and reports exit code 1 instead. */
export function expectSelfKilled(result: { status: number | null; signal: NodeJS.Signals | null }): void {
  expect([result.status, result.signal]).toEqual(WINDOWS ? [1, null] : [null, "SIGKILL"]);
}

/**
 * A made-up program of Node that is installed the way npm installs one: on Unix a script that names Node in its first line, on Windows
 * the batch file npm writes beside it. Gives the path as a person types it, without an ending.
 */
export function installProgram(folder: string, name: string, source: string): string {
  const command = join(folder, name);
  if (!WINDOWS) { writeFileSync(command, `#!${process.execPath}\n${source}`, { mode: 0o755 }); return command; }
  const script = join("node_modules", name, "cli.cjs");
  mkdirSync(join(folder, "node_modules", name), { recursive: true });
  writeFileSync(join(folder, script), source);
  writeFileSync(command, "#!/bin/sh\nexit 1\n"); // npm puts one for other shells there too: never the one that is started
  writeFileSync(`${command}.cmd`, npmBatch(script));
  return command;
}

/** What npm (cmd-shim 7) writes for a script of Node. */
export const npmBatch = (script: string, options = ""): string => ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${options} "%dp0%\\${script}" %*`, ""].join("\r\n");
