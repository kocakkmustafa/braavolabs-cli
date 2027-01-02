import { t, getLocale, LOCALES } from "./locale";
import type { Ui } from "./ui";
import { wrapTerminalText } from "./terminal-text";
import { CALLER_GRANTS_SYNTAX } from "./caller-grants";
import { callerIdentityEnabled } from "./caller-proof";
import { LOCAL_ACCESS_SYNTAX, localAddressEnabled } from "./local-access-syntax";
import { memoryAskOn, RUN_MEMORY_SYNTAX } from "./memory-consent";
import { PHONE_CODE_SYNTAX, phoneCodeEnabled } from "./phone-code-syntax";
import { CHAT_MOVE_SYNTAX, chatMoveEnabled } from "./chat-move-syntax";
import { WORK_COPIES_SYNTAX, workCopiesEnabled } from "./work-copy-syntax";
/** Command tokens and option syntax stay stable in every language. */
export const COMMAND_HELP = [
["login", "braavo login [--api <url>] [--token <jwt> | --email <e> --password <p>]", "Sign in"],
["logout", "braavo logout", "Sign out"],
["use", "braavo use <companyId>", "Choose the default company"],
["ask", "braavo ask <question> [--company <id>] [--models PROVIDER/model,...] [--reasoning-effort low|medium|high] [--repo]", "Compare model answers"],
["cancel", "braavo cancel <researchId> --yes [--json]", "Cancel a research session"],
["cascade", "braavo cascade <question> [--threshold <0-1>] [--second-opinion] [--budget <usd>]", "Try models from lowest cost upward"],
["savings", "braavo savings [--days <1-90>]", "Show measured routing savings"],
["github", "braavo github login | logout | status", "Connect GitHub for repository triggers"],
["slack", "braavo slack connect | disconnect | status", "Connect your Slack app for mention and DM triggers"],
["keys", "braavo keys add <provider> [--key <secret>] | list | rm <provider> | fallback [PROVIDER <rank|off> --yes] (server)", "Manage local BYOK keys"],
["media-key", "braavo media-key add <provider> <secret> | list | rm <provider>", "Manage server-side media keys"],
["image", "braavo image <prompt> [--model <id>] [--n <1-4>] [--size <WxH>] [--yes]", "Preview or generate an image"],
["voice", "braavo voice <text> [--provider <id>] [--voice <name>] [--out <path>] [--yes]", "Preview or generate speech"],
["local", "braavo local <question> [--model <name>] [--host <url>] [--repo]", "Ask an Ollama endpoint"],
["direct", "braavo direct <provider> <question> [--model <name>] [--repo]", "Ask a provider with your local key"],
["setup", "braavo setup [--check-local] [--host <url>] | --import-settings <tool> --dir <folder> --yes [--json]", "Check the daemon, your keys and local models"],
["models", "braavo models [--host <url>] [--check-local [--json]] | pull <name>", "List installed models and key providers"],
["skills", "braavo skills [list] | catalog --import-from <tool> --dir <root> --yes | catalog --external <id> | inspect --project-formats | show <name> | add-dir <path> | rm-dir <path> | from-run <runId> --name <name> --out <new-folder> [--json] | check-draft <folder> [--json]", "List SKILL.md skills you can give agents"],
["spawn", "braavo spawn <claude|codex> [args...] [--dir <path>] [--quiet] [--bridge] | --list", "Run the official claude or codex CLI"],
["fix", "braavo fix --cmd <test-command> [--via local|direct|ask] [--provider <p>] [--repo]", "Run a test command and suggest a fix"],
["mcp", "braavo mcp add <name> [--env <VARIABLE>] -- <command> [args...] | list | rm <name> | tools <name> | call <name> <tool> [--json <args>] | serve", "Manage and call local MCP servers"],
["whoami", "braavo whoami", "Show the current account"],
["runs", "braavo runs [--execution-host <runId> [--json] | --receipts <runId> [--json]]", "List recent runs"],
["run", "braavo run <pipelineId> --yes [--input <json|@file>] [--budget <usd>] [--approve-cost <limit|unknown>] [--json]", "Start a pipeline run"],
["run-chat", "braavo run-chat <runId>", "Edit your run transcript messages interactively"],
["steer", "braavo steer <runId> <message...>", "Send guidance to a running agent"],
["handoffs", "braavo handoffs [--open]", "List provider handoffs"],
["handoff", "braavo handoff <runId> [--reason <text>]", "Open a provider handoff"],
["continue", "braavo continue <runId> --provider <P> [--model <m>] [--base-url <u>]", "Continue a checkpoint with a provider"],
["connections", "braavo connections", "List external connections"],
["doctor", "braavo doctor [--json]", "Check configuration and API health"],
["init", "braavo init [--api <url>] [--json]", "Write the API configuration"],
["watch", "braavo watch <runId> [--json]", "Watch a run until completion or local timeout"],
["monitor", "braavo monitor add <url> [--every 6h] [--notify price,plans,promo,release,text] [--label <text>] | list | rm <id> | check [<id>] [--due] [--summarize] | log <id>", "Watch web pages for changes; a model runs only when something changed"],
["code", "braavo code <task> [--evidence] [--dir <path>] [--model PROVIDER/model | --preset <id>] [--review-turns] [--plan] [--yes] [--allow-web <domains>] [--review-model P/m] [--budget <usd>] [--project-hooks] [--event-hooks [--project-events]] [--shell] | undo | --compare-runs <idA> <dirA> <idB> <dirB> [--json]", "Edit code with your own model: plan, diff, undo"],
["company", "braavo company init <name> [--templates all|id,...] [--watch <urls>|@file] | show | tui | memory | hire | set <agent> [--model PROVIDER/model] [--effort <e>] [--pause|--resume] | watch <name> --urls <urls>|@file | run <routine> | findings | prices | platform-template save-or-replace-private <slug> <tenant> <company> <version> <name> <vendor> <description> --confirm | team-file export <tenant> <new.json> <company> --confirm | team-file import <tenant> <file.json> --confirm | platform-template install <slug> <tenant> --confirm | approvals [show <id>] [--risk-labels]", "Run your local company: agents, panel and watch routines"],
["chat", "braavo chat [<message>] [--model PROVIDER/model] [--effort low|medium|high] [--continue <id>|last] [--speak] | list | show <id> | search <text> | export <id> [--format md|json] [--out <file>]", "Chat through the local daemon"],
["daemon", "braavo daemon run [--relay] [--migration-report] | start [--relay] | stop | status | install [--relay] [--dry-run] | uninstall [--json]", "Run the local daemon: agents, schedules and the local API"],
["approve", "braavo approve <approvalId> [--deny] [--reason <text>] [--answer <text>] --yes [--json] | <approvalId> --advice [--json] | --list [--json]", "Approve or reject a pending action"],
["pause", "braavo pause <runId> --yes [--json]", "Pause a run"],
["stop", "braavo stop <runId> --yes [--json]", "Stop a run"],
["stop-all", "braavo stop-all [list] | team|company <id>|agent <id> [--reason <text>] --yes | release team|company <id>|agent <id> --yes [--json]", "Show, set or release the server's Stop for the team, a company or an agent"],
["cost", "braavo cost [--days <n>] [--json]", "Show usage and costs"],
["policy", "braavo policy test [--json]", "Show governance settings and risks"],
["audit", "braavo audit verify [--run <runId>] --anchor-count <n> --anchor-genesis <sha256> --anchor-head <sha256> [--json]", "Verify an evidence chain against anchors"],
["connect", "braavo connect [--json] | connect webhook list | target <id> | register <id> --yes < file | revoke <id> --yes | trigger <id> <targetId> --yes", "List external connections"],
["agent", "braavo agent --company <id> [--json]", "List company agents"],
["session", "braavo session [--json]", "List active relay sessions"],
] as const;
export function renderHelp(ui: Ui, command?: string, width = process.stdout.isTTY ? process.stdout.columns : undefined): string {
  const commands = command ? COMMAND_HELP.filter(([name]) => name === command) : COMMAND_HELP;
  const lines = [ui.bold("> braavo"), t("Language: {0}", getLocale()), "", ui.primary(t("Commands"))];
  const prose = (text: string) => width ? wrapTerminalText(text, width) : text;
  const runMemory = [ui.primary(RUN_MEMORY_SYNTAX), `  ${t("Say whether a run may remember something")}`];
  if (command === "run-memory" && memoryAskOn()) lines.push(...runMemory);
  for (const [_name, usage, description] of commands) {
    const text = width ? wrapTerminalText(t(description), Math.max(4, width - 2)) : t(description);
    lines.push(ui.primary(usage), text.split("\n").map(line => `  ${line}`).join("\n"));
    // EK1-06, OFF: listed only when the commands exist.
    if (_name === "media-key" && callerIdentityEnabled()) lines.push(ui.primary(CALLER_GRANTS_SYNTAX),
      `  ${t("See, add or revoke the models a connected app may use")}`);
    if (_name === "keys" && localAddressEnabled()) lines.push(ui.primary(LOCAL_ACCESS_SYNTAX), `  ${t("Let another tool on this computer use chosen models, with its own limit")}`);
    // SOH-06, OFF: the same.
    if (_name === "run-chat" && memoryAskOn()) lines.push(...runMemory);
    // KOD-06, OFF: the same.
    if (_name === "code" && workCopiesEnabled()) lines.push(ui.primary(WORK_COPIES_SYNTAX), `  ${t("Give a session its own work copy, list the copies or remove one")}`);
    // KOD-02, OFF: the same.
    if (_name === "code" && phoneCodeEnabled()) lines.push(ui.primary(PHONE_CODE_SYNTAX), `  ${t("Choose the projects a message from your phone may start a coding job in, and answer what a job asks")}`);
    // The same: OFF, and then not listed.
    if (_name === "chat" && chatMoveEnabled()) lines.push(ui.primary(CHAT_MOVE_SYNTAX), `  ${t("Move your chats to a new computer: write them to a file, then add the missing ones there")}`);
    if (_name === "audit")lines.push(ui.primary("braavo audit evidence --run <runId> [--json]"),
      "  Show matched server receipts and evidence sources (no independent verification).");
  }
  lines.push("", ui.primary(t("Options")), `--lang <${LOCALES.join("|")}> · BRAAVO_LOCALE`, "--help · --version · --json · NO_COLOR · BRAAVO_REDUCED_MOTION", "BRAAVO_THEME=light|dark|system · COLORFGBG", "",
    t("Commands that require confirmation accept only a bare --yes; --approval is not supported. Exit 4 means refused."),
    t("Local BYOK keys and server-side media keys are separate. Provider usage is billed separately."),
    t("Local waiting has a deadline. Remote work may continue after cancellation or timeout."),
    t("Only suggestion text is printed; fix never applies a patch."),
    t("Choose light, dark or system with BRAAVO_THEME. system uses known COLORFGBG metadata, otherwise the terminal foreground."),
    t("Terminal background is unchanged. NO_COLOR disables color and animation; BRAAVO_REDUCED_MOTION disables animation."),
    t("JSON, exit codes, command names and provider content are not translated."));
  return lines.map(line => line.startsWith("\x1b") || line.startsWith("braavo ") || line.startsWith("--") || line.startsWith("  ") ? line : prose(line)).join("\n");
}
