import { execFileSync, spawn, spawnSync, type ChildProcess, type ExecFileSyncOptions, type ExecFileSyncOptionsWithStringEncoding, type SpawnOptions, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";

/**
 * How a program that is not part of braavo is started on Windows: git, an employee, an MCP server. Every start by a bare name goes
 * through here.
 *
 * npm installs a program there as `name.cmd`, a batch file that only starts Node with the real script. Node does not start batch files
 * without a command interpreter, and with one the arguments (a task's text) would be read as commands. So the batch file npm writes is
 * read instead, and what it names is started directly, with the arguments as they are. A batch file of any other form is not started.
 *
 * A bare name is looked for only in the folders of PATH, never in the working folder, where a project could bring its own program.
 */
export interface Program { command: string; args: string[] }

export interface ProgramDeps {
  platform?: NodeJS.Platform;
  path?: string;
  exists?: (file: string) => boolean;
  read?: (file: string) => string;
}

const KINDS = [".com", ".exe", ".cmd"];
const kindOf = (file: string) => win32.extname(file).toLowerCase();

/** The file that a name or a path without its ending means on Windows; undefined when there is none. */
export function findProgram(name: string, deps: ProgramDeps = {}): string | undefined {
  const exists = deps.exists ?? existsSync;
  const names = KINDS.includes(kindOf(name)) ? [name] : KINDS.map(kind => name + kind);
  if (/[\\/:]/.test(name)) return names.find(exists);
  const folders = (deps.path ?? process.env.PATH ?? "").split(";").map(f => f.trim().replace(/^"(.*)"$/, "$1")).filter(f => /^([a-z]:|\\\\[^\\]+\\[^\\]+)[\\/]/i.test(f));
  for (const folder of folders) {
    const found = names.map(n => win32.join(folder, n)).find(exists);
    if (found) return found;
  }
  return undefined;
}

/** What the batch file of npm starts: a script of Node with the options of its first line, or a program. */
export function behindBatch(file: string, text: string): Program | undefined {
  const target = String.raw`"%(?:~dp0|dp0%)\\([^"%]+)"\s+%\*`;
  const script = new RegExp(String.raw`(?:"%_prog%"|"%~dp0\\node\.exe"|\bnode)((?:\s+--?[\w.:=/-]+)*)\s+${target}`, "i").exec(text);
  if (script) {
    if (script[0].startsWith('"%_prog%"') && !/SET "?_prog=node"?\s/i.test(text)) return undefined; // another interpreter
    return { command: process.execPath, args: [...script[1].split(/\s+/).filter(Boolean), win32.join(win32.dirname(file), script[2])] };
  }
  // The npm.cmd and npx.cmd that come with Node have a form of their own. They may also take a newer npm of the person's own folder;
  // here it is always the one beside them.
  const own = /^"%NODE_EXE%" "%(NP[MX]_CLI_JS)%" %\*\s*$/m.exec(text);
  if (own) {
    const beside = new RegExp(String.raw`^SET "${own[1]}=%~dp0\\([^"%]+)"`, "m").exec(text);
    return beside ? { command: process.execPath, args: [win32.join(win32.dirname(file), beside[1])] } : undefined;
  }
  const program = new RegExp(String.raw`^@?\s*${target}`, "im").exec(text);
  return program && kindOf(program[1]) === ".exe" ? { command: win32.join(win32.dirname(file), program[1]), args: [] } : undefined;
}

/** The program and the arguments to start. Everywhere but on Windows they are what was asked for. */
export function programFor(command: string, args: readonly string[], deps: ProgramDeps = {}): Program {
  const asked = { command, args: [...args] };
  if ((deps.platform ?? process.platform) !== "win32") return asked;
  if (/[\\/:]/.test(command) && !win32.isAbsolute(command)) return asked; // a place seen from the working folder that was asked for
  const file = findProgram(command, deps);
  let found: Program | undefined;
  if (file && kindOf(file) !== ".cmd") found = { command: file, args: [] };
  else if (file) { try { found = behindBatch(file, (deps.read ?? (f => readFileSync(f, "utf8")))(file)); } catch { /* not readable: not started */ } }
  if (found) return { command: found.command, args: [...found.args, ...args] };
  // Nothing to start. A whole path keeps Windows from looking for a bare name in the working folder after all.
  return win32.isAbsolute(command) ? asked : { command: win32.join(win32.dirname(process.execPath), command), args: [...args] };
}

/** `spawn` for such a program. */
export function startProgram(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const program = programFor(command, args);
  return spawn(program.command, program.args, options);
}

/** `execFileSync` for such a program. */
export function runProgram(command: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding): string;
export function runProgram(command: string, args: readonly string[], options: ExecFileSyncOptions): string | Buffer;
export function runProgram(command: string, args: readonly string[], options: ExecFileSyncOptions): string | Buffer {
  const program = programFor(command, args);
  return execFileSync(program.command, program.args, options);
}

/** `spawnSync` for such a program. */
export function tryProgram(command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) {
  const program = programFor(command, args);
  return spawnSync(program.command, program.args, options);
}
