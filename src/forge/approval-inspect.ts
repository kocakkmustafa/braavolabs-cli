import { showText } from "../daemon/approval-summary";
import type { PendingCommand } from "../daemon/acp";
import type { ManagedQuestion } from "../daemon/managed-decision";
import { t } from "./locale";

export interface ApprovalInspection { id: string; command: PendingCommand }

/** Keep argument boundaries and literal backslashes visible, even for empty
 * arguments and text that contains line breaks or terminal control codes. */
export function renderInspection({ id, command }: ApprovalInspection, json: boolean): string {
  if (json) {
    // Escape non-ASCII UTF-16 units, including bidi controls. JSON.parse
    // restores the exact string or array without interpreting terminal text.
    return JSON.stringify({ id, command }, null, 2).replace(/[^\x20-\x7e\n]/g,
      unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  const quote = (part: string) => '"' + showText(part).replace(/"/g, '\\"') + '"';
  const detail = typeof command === "string" ? "command = " + quote(command)
    : command.map((part, i) => "argv[" + i + "] = " + quote(part)).join("\n");
  return showText(id) + "\n" + detail;
}

/** ENT-11: the whole action, before an administrator says yes to it. Nothing is clipped, every control character is visible. */
export function managedLines({ id, organization, action: a }: ManagedQuestion): string[] {
  return [
    t("Managed computer: organization {0} approves what CLI employees ask.", showText(organization ?? "?")),
    t("{0} asks for: {1}", showText(a.agentName), showText(`${a.tool} · ${a.title}`)),
    ...(a.workdir ? [t("Folder: {0}", showText(a.workdir))] : []),
    ...a.paths.map(path => t("File: {0}", showText(path))),
    ...(a.command !== null ? [renderInspection({ id, command: a.command }, false)]
      : a.tool === "execute" ? [t("The agent did not say which command it will run.")] : []),
    ...(a.tool === "edit" ? [t("The new content of the files is not shown here and is not part of the signature.")] : []),
  ];
}

/** This hint is meant to be copied. An agent-supplied title is never part of it. */
export function inspectHint(id: string, companyId?: string): string {
  const company = companyId && /^co_[0-9a-f-]+$/.test(companyId) ? " --company " + companyId : "";
  return "braavo company approvals show " + (/^ap_[0-9a-f-]+$/.test(id) ? id : "<id>") + company;
}

export function preview(text: string): string {
  const visible = showText(text);
  return visible.length > 80 ? visible.slice(0, 79) + "…" : visible;
}
