import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { realPath } from "./real-place";
import { projectText } from "./project-formats";
import { t } from "../forge/locale";

const events = ["sessionStart", "preTool", "postTool", "sessionEnd"] as const;
export type HookEvent = typeof events[number];
export type EventHooks = Record<HookEvent, string[]>;
export type EventRunner = (command: string, event: HookEvent, tool: string) => Promise<boolean>;

function config(root: string, project: boolean) {
  if (!lstatSync(root, { throwIfNoEntry: false })) return {};
  const base = realPath(root);
  const parts = project ? [".braavo"] : [];
  const dir = join(base, ...parts);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isDirectory()) throw new Error();
  if (!lstatSync(join(dir, "hooks.json"), { throwIfNoEntry: false })) return {};
  const text = projectText(base, parts, "hooks.json");
  if (!text) throw new Error();
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  return data;
}

function bindings(input: unknown): Record<string, string[]> {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
  for (const [event, names] of Object.entries(input)) {
    if (!events.some(e => e === event) || !Array.isArray(names) || names.length > 4 ||
        names.some(n => typeof n !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(n))) throw new Error();
  }
  return input as Record<string, string[]>;
}

/** A project may select only names granted for that specific event.
 * Commands and grants always come from the user's file, never the project. */
export function loadEventHooks(userDir: string, root: string, project: boolean): EventHooks {
  try {
    const userStat = lstatSync(userDir, { throwIfNoEntry: false });
    if (userStat) {
      if (!userStat.isDirectory()) throw new Error();
      const userPath = realPath(userDir);
      const projectPath = realPath(root);
      for (const rel of [relative(projectPath, userPath), relative(userPath, projectPath)]) {
        if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw new Error();
      }
    }
    const user = config(userDir, false);
    const local = bindings(user.events);
    const grants = bindings(user.projectEvents);
    const requested = project ? bindings(config(root, true).events) : {};
    const hooks: EventHooks = { sessionStart: [], preTool: [], postTool: [], sessionEnd: [] };
    for (const event of events) {
      const names = new Set(local[event] ?? []);
      for (const name of requested[event] ?? []) {
        if (!grants[event]?.includes(name)) throw new Error();
        names.add(name);
      }
      for (const name of names) {
        if (!Object.hasOwn(user.eventCommands, name)) throw new Error();
        const command = user.eventCommands[name];
        if (typeof command !== "string" || !command.trim() || command.length > 2000 || command.includes("\0")) throw new Error();
        hooks[event].push(command);
      }
    }
    return hooks;
  } catch { throw new Error(t("Invalid or unauthorized event hooks. Check your local event grants.")); }
}
