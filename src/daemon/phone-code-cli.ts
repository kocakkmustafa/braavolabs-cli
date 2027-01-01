import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { CONFIG_DIR } from "../forge/config";
import { DaemonClient, DaemonRequestError, parseModelFlag } from "../forge/daemon-client";
import { makeKeyStore } from "../forge/keys";
import { moneyText, t } from "../forge/locale";
import { emit } from "../forge/output";
import { PHONE_CODE_SYNTAX } from "../forge/phone-code-syntax";
import { ANSWER_WAIT_MS, type OpenQuestion } from "./code-jobs";
import { daemonPaths, ensureToken, runningDaemon } from "./lifecycle";
import { MODEL_CHOICE, phoneProject, phoneProjects, PROJECT_NAME, removePhoneProject, savePhoneProject, validCap } from "./phone-projects";
import { prepareCall } from "./provider";
import { realPath } from "./real-place";
import { checkout } from "./repair-git";

/** The terminal side of KOD-02: which projects the phone may start a coding job in, and the answers a job waits for. */
const USAGE = `usage: ${PHONE_CODE_SYNTAX}`;
export const projectsDir = () => join(CONFIG_DIR, "phone-projects");

/** Every sign of a text from a model as it is, so that what is read is what is allowed. Line breaks and tabs stay. */
const plain = (text: string) => text.replace(/[^\P{C}\n\t]|[\p{Zl}\p{Zp}]/gu, sign => `\\u{${sign.codePointAt(0)!.toString(16)}}`);

/** Only a person at a terminal, and only a plain yes. */
function ask(text: string): Promise<boolean> {
  return new Promise(done => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.once("close", () => done(false));
    rl.once("SIGINT", () => rl.close());
    rl.question(`${text} [y/N] `, answer => { done(/^(y|yes)$/i.test(answer.trim())); rl.close(); });
  });
}

function options(args: readonly string[], known: readonly string[]): Map<string, string> | null {
  const found = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!known.includes(args[i]) || found.has(args[i]) || !value?.trim() || value.startsWith("--")) return null;
    found.set(args[i], value);
  }
  return found;
}

const whatIs = ({ question }: OpenQuestion) => question.kind === "change" ? plain(question.path) : t("a command");

export async function phoneCodeCommand(argv: readonly string[], usage: (message: string) => never, die: (message: string) => never): Promise<void> {
  const flags = { json: argv.at(-1) === "--json" };
  const [mode, ...rest] = argv.slice(1, flags.json ? -1 : undefined);
  const dir = projectsDir();
  const person = () => { if (!process.stdin.isTTY || !process.stderr.isTTY) die(t("This needs a person at a terminal. Nothing was changed.")); };

  if (mode === "--phone-list" && !rest.length) {
    const projects = phoneProjects(dir);
    return emit(flags, { projects }, () => projects.length
      ? projects.map(p => `${p.name}  ${t("up to {0} per job", moneyText(p.capUsd))}  ${plain(p.root)}${[p.model, p.reviewModel].filter(Boolean).map(m => ` · ${m}`).join("")}`).join("\n")
      : t("No project is allowed for this yet. On your computer: {0}", "braavo code --phone-add <name> --budget <usd>"));
  }
  if (mode === "--phone-remove" && rest.length === 1 && PROJECT_NAME.test(rest[0])) {
    if (!removePhoneProject(dir, rest[0])) return die(t("There is no allowed project with this name."));
    return emit(flags, { removed: rest[0] }, () => t("{0} is no longer allowed. A job that already runs goes on until its end or a stop.", rest[0]));
  }
  if (mode === "--phone-add" && !flags.json) {
    const [name, ...more] = rest;
    const given = PROJECT_NAME.test(name ?? "") ? options(more, ["--budget", "--dir", "--model", "--review-model"]) : null;
    const capUsd = Number(given?.get("--budget") ?? NaN);
    const model = given?.get("--model"); const reviewModel = given?.get("--review-model");
    if (!given || !validCap(capUsd) || [model, reviewModel].some(m => m !== undefined && !MODEL_CHOICE.test(m))) return usage(USAGE);
    // What no session could start with is said here, not in every job.
    const keys = makeKeyStore();
    for (const choice of [model, reviewModel]) {
      const call = choice === undefined ? undefined : prepareCall(parseModelFlag(choice)!, { keys });
      if (call && !call.ok) return die(call.message);
    }
    let root: string;
    try { root = realPath(resolve(given.get("--dir") ?? process.cwd())); } catch { return die(t("This folder cannot be found. Nothing was changed.")); }
    if (!await checkout(root)) return die(t("A work copy needs a git checkout with at least one commit. Nothing was started."));
    person();
    console.error([
      t("From now on a message from your phone can start a coding job in this project:"), `  ${name} · ${plain(root)}`,
      `- ${t("Anyone signed in to your account on a phone can send it. Each job may spend up to {0}; how many are started is not limited.", moneyText(capUsd))}`,
      `- ${t("A job works in a copy of the last commit. Your folder stays as it is, and nothing is merged or pushed.")}`,
      `- ${t("Ordinary changes in the copy are made without a question. A protected file, a change the second model calls risky and every command wait for a yes on this computer. A yes from the phone does not count, and without an answer within {0} minutes it is not done.", ANSWER_WAIT_MS / 60_000)}`,
      `- ${t("What the job writes and the names of its files go to your phone over the relay.")}`,
    ].join("\n"));
    if (phoneProject(dir, name)) console.error(t("This replaces what was allowed under this name."));
    if (!await ask(t("Allow this project?"))) return die(t("Nothing was changed."));
    savePhoneProject(dir, { name, root, capUsd, ...(model ? { model } : {}), ...(reviewModel ? { reviewModel } : {}) });
    return console.log(t("Allowed. In the chat with this computer: {0}", `/code ${name} <task>`));
  }
  const answering = mode === "--phone-answer" && rest.length === 1 && /^[a-f0-9]{8}$/.test(rest[0]) && !flags.json;
  if (!answering && !(mode === "--phone-questions" && !rest.length)) return usage(USAGE);

  const paths = daemonPaths();
  const live = runningDaemon(paths);
  if (!live) return die(t("The daemon is not running. Start it: braavo daemon start"));
  const client = new DaemonClient({ port: live.port, token: ensureToken(paths) });
  const call = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
    try { return await client.json<T>(method, path, body); }
    catch (error) {
      if (!(error instanceof DaemonRequestError)) throw error;
      return die(error.message === "not found" ? t("The daemon runs without coding jobs from the phone. Start it with {0}.", "BRAAVO_PHONE_CODE=1 BRAAVO_WORK_COPIES=1 braavo daemon start --relay") : error.message);
    }
  };
  const { questions } = await call<{ questions: OpenQuestion[] }>("GET", "/code-questions");
  if (!answering) return emit(flags, { questions }, () => questions.length
    ? questions.map(q => `${q.id}  ${q.project}  ${whatIs(q)}`).join("\n") : t("No coding job waits for an answer."));
  const open = questions.find(q => q.id === rest[0]);
  if (!open) return die(t("This question no longer waits. Nothing was decided."));
  person();
  const { question } = open;
  console.error(question.kind === "command"
    ? `${open.project}\n$ ${plain(question.command)}\n${t("File undo cannot reverse this command or its side effects.")}`
    : `${open.project}\n${plain(question.diff)}${question.review ? `\nreview: ${plain(`${question.review.verdict} · ${question.review.reason}`)}` : ""}`);
  const yes = await ask(question.kind === "command" ? t("Run this command in the sandbox?") : t("Apply this change?"));
  await call("POST", `/code-questions/${open.id}`, { yes });
  console.log(yes ? t("Answered: yes.") : t("Answered: no."));
}
