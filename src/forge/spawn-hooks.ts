/**
 * Claude Code hook for spawned runs (MOB-07 b / BRA-231), opt-in.
 *
 * Claude Code exposes its session id only to hooks (payload field session_id, no turn id). The command
 * "braavo spawn hook claude install" adds ONE SessionStart command hook, "braavo spawn hook-report", to the user's
 * Claude Code settings file. Nothing is installed unless the user runs that command. The hook reads the payload on
 * stdin and, ONLY inside a run started by "braavo spawn --bridge" (the child has BRAAVO_RUN_ID and
 * BRAAVO_RUN_CONTROL), reports the session id to that run's control socket with source claude-hook-session_id.
 * Anywhere else it does nothing. It always exits 0 and prints nothing, so it can never block or change a session.
 *
 * The settings file is the user's own: non-JSON or oddly shaped content is left unchanged (refused, not repaired);
 * every other hook and key is kept; a symlinked settings file is written through to its target; the write is
 * atomic and keeps the file's mode. Uninstall removes only the entries this installer wrote. The read-modify-write
 * is not locked against another program editing the file at the same moment.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realPath } from "../daemon/real-place";
import { t } from "./locale";
import "./spawn-locale";
import { controlRequest, RUN_ID_RE, type RunsCommandIo } from "./spawn-turns";

/** The hook belongs to this installer iff its command is exactly this. */
export const HOOK_COMMAND = "braavo spawn hook-report";
const MAX_PAYLOAD = 64 * 1024;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const ours = (h: unknown) => isObj(h) && h.type === "command" && h.command === HOOK_COMMAND;

/** Claude Code reads CLAUDE_CONFIG_DIR when set (several accounts), else ~/.claude. */
export const defaultSettingsPath = (env: NodeJS.ProcessEnv = process.env, home = homedir()) => join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");

class Refused extends Error {}

/** Load the settings object. Missing file: empty object. Anything else than a JSON object: refused. */
function load(path: string): { data: Json; exists: boolean } {
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(path); } catch { return { data: {}, exists: false }; }
  if (st.isSymbolicLink() && !existsSync(path)) throw new Refused("dangling link");
  let data: unknown;
  try { data = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Refused("not JSON"); }
  if (!isObj(data)) throw new Refused("not an object");
  const hooks = data.hooks;
  if (hooks !== undefined && !isObj(hooks)) throw new Refused("hooks is not an object");
  if (isObj(hooks) && hooks.SessionStart !== undefined && !Array.isArray(hooks.SessionStart)) throw new Refused("SessionStart is not a list");
  return { data, exists: true };
}

const entries = (data: Json): unknown[] => (isObj(data.hooks) && Array.isArray(data.hooks.SessionStart) ? data.hooks.SessionStart : []);
const hasOurs = (data: Json) => entries(data).some((e) => isObj(e) && Array.isArray(e.hooks) && e.hooks.some(ours));

function write(path: string, data: Json) {
  // a link is written THROUGH: renaming over it would replace the user's link with a plain file
  let target = path;
  try { if (lstatSync(path).isSymbolicLink()) target = realPath(path); } catch { /* new file */ }
  mkdirSync(dirname(target), { recursive: true });
  let mode = 0o600;
  try { mode = statSync(target).mode & 0o777; } catch { /* new file */ }
  const tmp = `${target}.braavo-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  try { chmodSync(tmp, mode); } catch { /* best effort */ }
  renameSync(tmp, target);
}

export type HookAction = "install" | "uninstall" | "status";

/** Returns the message to show (already translated) and whether it succeeded. Exported for tests. */
export function applyClaudeHook(path: string, action: HookAction): { ok: boolean; message: string; changed: boolean } {
  let state: ReturnType<typeof load>;
  try { state = load(path); } catch (e) {
    if (e instanceof Refused) return { ok: false, changed: false, message: t("{0} is not valid JSON or has an unexpected shape; left unchanged.", path) };
    throw e;
  }
  const { data } = state;
  const present = hasOurs(data);
  if (action === "status") return { ok: true, changed: false, message: t(present ? "Claude Code hook is installed in {0}." : "Claude Code hook is not installed in {0}.", path) };
  if (action === "install") {
    if (!present) {
      const hooks: Json = isObj(data.hooks) ? data.hooks : {};
      const list = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
      list.push({ hooks: [{ type: "command", command: HOOK_COMMAND, timeout: 5 }] });
      hooks.SessionStart = list; data.hooks = hooks;
      write(path, data);
    }
    return { ok: true, changed: !present, message: t("Claude Code hook installed in {0} (it reports only the session id of braavo spawn runs).", path) };
  }
  if (present) {
    const hooks = data.hooks as Json;
    const kept: unknown[] = [];
    for (const e of hooks.SessionStart as unknown[]) {
      if (!isObj(e) || !Array.isArray(e.hooks) || !e.hooks.some(ours)) { kept.push(e); continue; }
      const rest = e.hooks.filter((h) => !ours(h));
      if (rest.length) kept.push({ ...e, hooks: rest }); // another hook shares the entry: keep it
    }
    if (kept.length) hooks.SessionStart = kept; else delete hooks.SessionStart;
    if (!Object.keys(hooks).length) delete data.hooks;
    write(path, data);
  }
  return { ok: true, changed: present, message: t("Claude Code hook removed from {0}.", path) };
}

/** "braavo spawn hook claude install|uninstall|status [--settings <file>]" (args after "hook"). */
export function runSpawnHookCommand(args: string[], io: RunsCommandIo): number {
  const [program, action, ...rest] = args;
  const usage = () => { io.err(t("Usage: {0}", "braavo spawn hook claude install|uninstall|status [--settings <file>]")); return 2; };
  if (program !== "claude" || (action !== "install" && action !== "uninstall" && action !== "status")) return usage();
  let path = io.settingsPath ?? defaultSettingsPath(io.env);
  if (rest.length) {
    if (rest.length !== 2 || rest[0] !== "--settings" || !rest[1]) return usage();
    path = rest[1];
  }
  try {
    const r = applyClaudeHook(path, action);
    (r.ok ? io.out : io.err)(r.message);
    return r.ok ? 0 : 1;
  } catch (e) {
    io.err(`${path}: ${e instanceof Error ? e.message : "write failed"}`);
    return 1;
  }
}

/** The hook itself ("braavo spawn hook-report"). Always returns 0 and writes nothing to stdout or stderr. */
export async function runHookReport(io: RunsCommandIo): Promise<number> {
  try {
    const env = io.env ?? process.env;
    const runId = env.BRAAVO_RUN_ID; const control = env.BRAAVO_RUN_CONTROL;
    if (!runId || !control || !RUN_ID_RE.test(runId)) return 0; // not inside a spawned run: nothing to report
    const raw = io.stdin ? await io.stdin() : await readStdin();
    const payload: unknown = JSON.parse(raw);
    const id = isObj(payload) ? payload.session_id : undefined;
    if (typeof id !== "string") return 0;
    await controlRequest(control, { op: "report", runId, kind: "session", id, source: "claude-hook-session_id" }, 2_000);
  } catch { /* a hook never disturbs the session */ }
  return 0;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    const done = () => resolve(buf);
    const timer = setTimeout(done, 1_500);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => { buf += c; if (buf.length > MAX_PAYLOAD) { clearTimeout(timer); done(); } });
    process.stdin.on("end", () => { clearTimeout(timer); done(); });
    process.stdin.on("error", () => { clearTimeout(timer); done(); });
  });
}
