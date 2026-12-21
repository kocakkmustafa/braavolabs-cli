import { createInterface } from "node:readline/promises";
import { apiFetch, captureSession, isCurrentSession } from "./client";
import { type Config, isConfigOwnerCurrent } from "./config";
import { getLocale } from "./locale";
import { ChatEditor, chatLabels, runChat, validDraft } from "./run-chat";

// Keep untrusted transcript text on one line, without terminal or bidi controls.
const quote = (value: string) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, "�");
type Prompt = (question: string) => Promise<string>;

export async function editRunChat(cfg: Config, id: string, ask: Prompt, print: (text: string) => void) {
  const labels = chatLabels(getLocale());
  const owner = captureSession(cfg);
  function check() {
    if (!cfg.token || !isCurrentSession(cfg, owner) || !isConfigOwnerCurrent(cfg)) throw new Error(labels.failed);
  }
  const editor = new ChatEditor(
    runChat(id, async (path, body) => {
      check();
      const response = await apiFetch(path, { cfg, method: body ? "PATCH" : "GET", body });
      check();
      return response;
    }),
    labels,
  );
  print(labels.note);
  do {
    await editor.act("page");
    if (editor.status) throw new Error(labels.failed);
    if (!editor.rows.length) print(labels.empty);
    editor.rows.forEach((row, i) => print(i + 1 + ". v" + row.revision + " " + quote(row.content)));
    if (!editor.rows.length && !editor.next) return;
    const choice = await ask("# " + (editor.next ? "[n] " + labels.next : "") + " [q] " + labels.close + " > ");
    if (choice === "n" && editor.next) continue;
    if (!/^[1-9]\d*$/.test(choice) || !editor.rows[Number(choice) - 1]) return;
    editor.select(editor.rows[Number(choice) - 1]);
  } while (!editor.original);

  editor.draft = await ask(labels.draft + " > ");
  while (editor.original) {
    check();
    if (editor.status) print(editor.status);
    if (editor.conflict !== undefined) print(labels.conflict);
    if (editor.conflict) print("v" + editor.conflict.revision + " " + quote(editor.conflict.content));
    if (validDraft(editor.draft)) print(labels.draft + " " + quote(editor.draft));
    const action = editor.conflict === null ? "reload" : editor.conflict ? "replace" : "save";
    const answer = await ask(
      "[" + action + "] " + labels[action] + " [e] " + labels.draft + " [q] " + labels.cancel + " > ",
    );
    if (answer === "e") editor.draft = await ask(labels.draft + " > ");
    else if (answer === action) await editor.act(action, editor.conflict);
    else if (answer === "q") return;
  }
  print(labels.saved);
}

export async function runChatCommand(cfg: Config, id: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("TTY required");
  const terminal = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  try {
    await editRunChat(
      cfg,
      id,
      (prompt) => terminal.question(prompt),
      (text) => console.log(text),
    );
  } finally {
    terminal.close();
  }
}
