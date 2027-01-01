import { homedir } from "node:os";
import { join } from "node:path";
import { t } from "../forge/locale";
import { emit } from "../forge/output";
import { WORK_COPIES_SYNTAX } from "../forge/work-copy-syntax";
import { createWorkCopy, discardWorkCopy, inspectWorkCopy, removeWorkCopy, settleWorkCopy, workCopies, WorkCopyRefused, type CopyState, type WorkCopy } from "./work-copy";

/** The terminal side of the work copies (KOD-06): `braavo code --copy`, `--copies` and `--remove-copy`. */
export const COPIES_USAGE = `usage: ${WORK_COPIES_SYNTAX}`;

/** Not under ~/.braavo: the sandbox hides that folder from the commands and hooks of a session. */
export const copiesDir = () => join(homedir(), ".braavo-copies");

function refusal(error: unknown): string {
  switch (error instanceof WorkCopyRefused ? error.reason : "failed") {
    case "no_checkout": return t("A work copy needs a git checkout with at least one commit. Nothing was started.");
    case "submodules": return t("This project has git submodules, and a work copy would hold them empty. Nothing was started.");
    case "inside": return t("The folder for work copies lies inside this project. Nothing was started.");
    case "not_in_commit": return t("This folder is not in the last commit, so a work copy does not hold it. Nothing was started.");
    default: return t("The work copy could not be made. Nothing was started.");
  }
}

function stateText(found: CopyState): string {
  switch (found.state) {
    case "in_use": return t("a session is at work in it");
    case "saved": return t("nothing unsaved in it");
    case "gone": return t("its folder is gone");
    case "unknown": return t("could not be checked");
    case "unsaved": return t("changed or new files: {0}, files git ignores: {1}, commits on no branch: {2}", found.files, found.ignored, found.commits) +
      (found.open ? ` · ${t("a merge or rebase is not finished")}` : "");
  }
}

/**
 * A folder as it is typed after a command: one argument for the shell. On Windows double quotes hold for `cmd.exe` and PowerShell alike, except that
 * PowerShell reads `$`, a backtick and a curly double quote in them: a backtick before each keeps it as it is. `cmd.exe` takes that backtick for a part
 * of the name, so there such a line finds no folder, and runs nothing else.
 */
export function typedFolder(folder: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    if (/^[\w\\:.-]+$/.test(folder)) return folder;
    return `"${folder.replace(/[$`\u201c-\u201e]/g, "`$&")}"`; // no name there can hold a straight double quote
  }
  return /^[\w/:.@+-]+$/.test(folder) ? folder : `'${folder.replaceAll("'", "'\\''")}'`;
}

/** The copy one session works in. `end` never throws; true = the copy is still there. `unused`: no session ran in it. */
export async function openWorkCopy(dir: string, session: string, say: (line: string) => void, die: (message: string) => never): Promise<{ id: string; uncommitted: boolean; root: string; undoFrom: string; end: (unused?: boolean) => Promise<boolean> }> {
  const copies = copiesDir();
  const made = await createWorkCopy(copies, dir, session).catch(error => die(refusal(error)));
  const { copy, root } = made;
  say(t("Work copy {0} of commit {1}: {2}", copy.id, copy.base.slice(0, 12), copy.root));
  if (made.uncommitted) say(t("Changes in your folder that are not committed are not in the copy."));
  // Undo asks for the folder: a copy is never the one the person stands in.
  return { id: copy.id, uncommitted: made.uncommitted, root, undoFrom: ` --dir ${typedFolder(root)}`, end: async (unused = false) => {
    const found = await (unused ? discardWorkCopy(copies, copy) : settleWorkCopy(copies, copy)).catch((): CopyState => ({ state: "unknown" }));
    if (found.state === "removed") { say(t("The work copy held nothing to keep and was removed.")); return false; }
    say(t("Work copy {0} stays: {1}", copy.id, stateText(found)));
    say(t("To take the work over, commit it on a branch in {0}. Then remove the copy: {1}", copy.root, `braavo code --remove-copy ${copy.id}`));
    return true;
  } };
}

/** `code --copies` and `code --remove-copy <id>`. */
export async function workCopiesCommand(argv: readonly string[], usage: (message: string) => never, die: (message: string) => never): Promise<void> {
  const flags = { json: argv.at(-1) === "--json" };
  const args = argv.slice(1, flags.json ? -1 : undefined);
  const copies = copiesDir();
  if (args.length === 1 && args[0] === "--copies") {
    const rows: (Pick<WorkCopy, "id" | "root" | "project" | "base" | "session" | "started"> & CopyState)[] = [];
    for (const copy of workCopies(copies)) {
      const { id, root, project, base, session, started } = copy;
      rows.push({ id, root, project, base, session, started, ...await inspectWorkCopy(copy) });
    }
    return emit(flags, { copies: rows }, () => rows.length
      ? rows.map(row => `${row.id}  ${row.project}  ${stateText(row)}\n          ${row.root}`).join("\n") : t("No work copies."));
  }
  if (args.length !== 2 || args[0] !== "--remove-copy" || !args[1].trim() || args[1].startsWith("--")) return usage(COPIES_USAGE);
  const found = await removeWorkCopy(copies, args[1]);
  if (!found) return die(t("There is no work copy {0}.", args[1]));
  if (found.state !== "removed") return die(t("Work copy {0} stays: {1}", args[1], stateText(found)));
  emit(flags, { removed: args[1] }, () => t("Work copy {0} removed.", args[1]));
}
