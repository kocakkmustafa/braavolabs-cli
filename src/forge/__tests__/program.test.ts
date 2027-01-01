import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { expect, it } from "vitest";
import { installProgram, npmBatch } from "../../test-support/platform";
import { behindBatch, findProgram, programFor, startProgram } from "../program";

const NPM = "C:\\Users\\a b\\AppData\\Roaming\\npm";
const on = (files: Record<string, string>, path = `C:\\Windows\\System32;"${NPM}"`) =>
  ({ platform: "win32" as const, path, exists: (f: string) => f in files, read: (f: string) => files[f]! });

it("starts the script behind npm's batch file itself, with the arguments as they are", () => {
  const files = { [`${NPM}\\gemini`]: "#!/bin/sh", [`${NPM}\\gemini.cmd`]: npmBatch("node_modules\\@google\\gemini-cli\\dist\\index.js", "--no-warnings=DEP0040") };
  const task = '"; & calc.exe | %PATH% ^ \n rest';
  expect(programFor("gemini", ["--acp", task], on(files)))
    .toEqual({ command: process.execPath, args: ["--no-warnings=DEP0040", `${NPM}\\node_modules\\@google\\gemini-cli\\dist\\index.js`, "--acp", task] });
  expect(programFor(`${NPM}\\gemini`, [], on(files)).command).toBe(process.execPath);
});

it("starts a program as it is, and the program a batch file of npm names", () => {
  const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
  const old = '@"%~dp0\\node_modules\\x\\bin\\x.exe"   %*\r\n';
  expect(programFor("claude", ["-p", "a"], on({ [`${NPM}\\claude.exe`]: "" }))).toEqual({ command: `${NPM}\\claude.exe`, args: ["-p", "a"] });
  const direct = npmBatch("").replace(/^endLocal.*$/m, '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*');
  expect(programFor("claude", ["a"], on({ [`${NPM}\\claude.cmd`]: direct }))).toEqual({ command: exe, args: ["a"] });
  expect(behindBatch(`${NPM}\\x.cmd`, old)).toEqual({ command: `${NPM}\\node_modules\\x\\bin\\x.exe`, args: [] });
});

it("starts no batch file of another form", () => {
  const python = npmBatch("x\\cli.py").replace("SET \"_prog=node\"", "SET \"_prog=python\"");
  for (const text of [python, "@echo off\r\ncalc.exe %*\r\n", '@call "%~dp0\\other.cmd" %*\r\n', '"%~dp0\\other.cmd" %*\r\n', ""]) {
    expect(behindBatch(`${NPM}\\x.cmd`, text), text).toBeUndefined();
    const start = programFor("x", ["a"], on({ [`${NPM}\\x.cmd`]: text }));
    expect(start).toEqual({ command: win32.join(win32.dirname(process.execPath), "x"), args: ["a"] });
  }
});

it("looks for a bare name only in the whole folders of PATH, never in the working folder", () => {
  const here = { "codex.exe": "", ".\\codex.exe": "", "bin\\codex.exe": "", "\\codex.exe": "", "C:codex.exe": "" };
  for (const path of ["", ".", "bin", "\\", "C:", ";;"]) expect(findProgram("codex", on(here, path)), path).toBeUndefined();
  expect(win32.isAbsolute(programFor("codex", [], on(here, ".")).command)).toBe(true);
  expect(findProgram("codex", on({ "D:\\b\\codex.cmd": "", "D:\\a\\codex.exe": "" }, "D:\\b;D:\\a"))).toBe("D:\\b\\codex.cmd");
});

it("leaves every other system as it is", () => {
  expect(programFor("gemini", ["--acp"], { platform: "linux" })).toEqual({ command: "gemini", args: ["--acp"] });
  expect(programFor("/opt/bin/codex-acp", [], { platform: "darwin" })).toEqual({ command: "/opt/bin/codex-acp", args: [] });
});

it("starts a program that is installed here", async () => {
  const folder = mkdtempSync(join(tmpdir(), "braavo program "));
  try {
    const command = installProgram(folder, "made-up", "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
    const args = ["two words", 'a "quote" & %PATH%', "\\", ""];
    const child = startProgram(command, args, { stdio: ["ignore", "pipe", "inherit"] });
    let said = "";
    child.stdout!.on("data", d => { said += d; });
    await new Promise((done, failed) => { child.once("close", done); child.once("error", failed); });
    expect(JSON.parse(said)).toEqual(args);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

// The batch file that comes with Node for npx, word for word (npm 10 and 11); npm.cmd is the same with "npm" for "npx".
const ofNode = (tool: "npm" | "npx") => {
  const TOOL = tool.toUpperCase();
  return [
    ":: Created by npm, please don't edit manually.", "@ECHO OFF", "", "SETLOCAL", "",
    'SET "NODE_EXE=%~dp0\\node.exe"', 'IF NOT EXIST "%NODE_EXE%" (', '  SET "NODE_EXE=node"', ")", "",
    'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
    `SET "${TOOL}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${tool}-cli.js"`,
    `FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (`,
    `  SET "NPM_PREFIX_${TOOL}_CLI_JS=%%F\\node_modules\\npm\\bin\\${tool}-cli.js"`, ")",
    `IF EXIST "%NPM_PREFIX_${TOOL}_CLI_JS%" (`, `  SET "${TOOL}_CLI_JS=%NPM_PREFIX_${TOOL}_CLI_JS%"`, ")", "",
    `"%NODE_EXE%" "%${TOOL}_CLI_JS%" %*`, "",
  ].join("\r\n");
};

it.each(["npm", "npx"] as const)("%s of Node itself starts the script beside it", tool => {
  const file = `C:\\Program Files\\nodejs\\${tool}.cmd`;
  expect(behindBatch(file, ofNode(tool))).toEqual({ command: process.execPath, args: [`C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\${tool}-cli.js`] });
});

it("a batch file that only looks like the one of Node is not started", () => {
  const file = "C:\\tools\\npx.cmd";
  expect(behindBatch(file, ofNode("npx").replace("%*", "%* & other"))).toBeUndefined();
  expect(behindBatch(file, ofNode("npx").replace('SET "NPX_CLI_JS=%~dp0\\', 'SET "NPX_CLI_JS=%TEMP%\\'))).toBeUndefined();
});
