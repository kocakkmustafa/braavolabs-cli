import { resolve } from "node:path";
import { CHAT_MOVE_SYNTAX } from "../forge/chat-move-syntax";
import { EXIT, type ExitCode } from "../forge/exit-codes";
import { t } from "../forge/locale";
import { emit, requireConfirmation } from "../forge/output";
import { ChatMoveError, checkMove, exportChats, importChats } from "./chat-move";

type Flags = Record<string, string | boolean>;
export interface ChatMoveDeps {
  db: string;
  /** Saved keys and tokens of this computer, for the export only: they are replaced in the text and never printed. */
  secrets: () => string[];
  running: () => boolean;
  /** The person at a terminal; undefined when nobody can answer. */
  ask?: (question: string) => Promise<string>;
  usage: (text: string) => never;
  die: (text: string, code?: ExitCode) => never;
}

/** A saved entry as it is, and the tokens inside it: the GitHub sign-in is saved as JSON. */
export function secretsIn(saved: string | undefined): string[] {
  if (!saved) return [];
  try {
    const parts = JSON.parse(saved) as { access?: unknown; refresh?: unknown } | null;
    return [saved, parts?.access, parts?.refresh].filter((v): v is string => typeof v === "string");
  } catch { /* an ordinary key */ }
  return [saved];
}

const nothing = () => t("Nothing was added.");

/** `chat export --all` and `chat import`. Files of this computer only: no daemon, no login, no network. */
export async function chatMove(positionals: string[], flags: Flags, deps: ChatMoveDeps): Promise<void> {
  const out = positionals[0] === "export";
  const file = out ? flags.out : positionals[1];
  const allowed = out ? ["all", "out", "json"] : ["yes", "json"];
  if (positionals.length !== (out ? 1 : 2) || typeof file !== "string" || !file.trim() ||
      Object.keys(flags).some(k => !allowed.includes(k) || (k !== "out" && flags[k] !== true))) deps.usage(`usage: ${CHAT_MOVE_SYNTAX}`);
  const path = resolve(file as string);
  try {
    if (out) {
      const done = exportChats(deps.db, path, deps.secrets());
      if (!done.chats) { emit(flags, { ...done, file: null }, () => t("No conversations yet.")); return; }
      emit(flags, { ...done, file: path }, () => [
        t("Chats: {0}, messages: {1}. Written to {2}", String(done.chats), String(done.messages), path),
        ...(done.hidden ? [t("Keys and tokens in the text were replaced by [redacted]: {0}", String(done.hidden))] : []),
        t("The file is not encrypted. Keep it somewhere safe and delete it after the move."),
        t("Agents, memory, settings and keys are not in it."),
      ].join("\n"));
      return;
    }
    if (deps.running()) throw new ChatMoveError("running");
    const found = checkMove(deps.db, path);
    const { sha256: _, ...counts } = found;
    if (!found.missing || !flags.json) {
      const lines = () => [
        t("Chats in the file: {0}. Already here: {1}. Missing here: {2}.", String(found.chats), String(found.here), String(found.missing)),
        ...(found.differ ? [t("Here already, but the file has more messages: {0}. These chats stay as they are here.", String(found.differ))] : []),
        ...(found.missingWithAgent ? [t("Missing chats that were with an agent: {0}. They arrive as ordinary chats.", String(found.missingWithAgent))] : []),
        ...(found.missing ? [] : [nothing()]),
      ].join("\n");
      if (found.missing) console.log(lines());
      else { emit(flags, { ...counts, added: 0 }, lines); return; }
    }
    if (flags.yes !== true) {
      if (flags.json || !deps.ask) requireConfirmation(flags, t("add the missing chats"));
      const answer = await deps.ask!(`${t("Add the missing chats?")} [y/N] `);
      if (!/^(y|yes|e|evet)$/i.test(answer.trim())) { console.log(nothing()); return; }
    }
    const done = importChats(deps.db, path, found, deps.running);
    emit(flags, { ...counts, added: done.missing }, () => t("Chats added: {0}, messages: {1}.", String(done.missing), String(done.missingMessages)));
  } catch (error) {
    if (!(error instanceof ChatMoveError)) throw error;
    switch (error.problem) {
      case "exists": return deps.die(t("This file exists already. Choose another name. Nothing was written."));
      case "no-file": return deps.die(`${t("There is no such file: {0}", path)}\n${nothing()}`, EXIT.NOT_FOUND);
      case "newer": return deps.die(`${t("A newer version of braavo wrote this file. Update braavo first.")} ${nothing()}`);
      case "running": return deps.die(`${t("The daemon is running. Quit the desktop app and stop the daemon first: braavo daemon stop")}\n${nothing()}`);
      case "database": return deps.die(t("The local database does not fit this version. Nothing was changed. See: braavo doctor"));
      case "damaged": return deps.die(out ? t("The file could not be read back, so it was deleted. Nothing was exported.")
        : `${t("This file can't be read as a chat export, or it was cut off or changed.")} ${nothing()}`, EXIT.VERIFICATION_FAILED);
    }
  }
}
