import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { getLocale, moneyText, t } from "../forge/locale";
import type { FromJob, JobQuestion, ToJob } from "./code-job-child";
import { phoneProject, phoneProjects, type PhoneProject } from "./phone-projects";
import { realPath } from "./real-place";
import type { RunRegistry } from "./runs";

/**
 * KOD-02, OFF unless BRAAVO_PHONE_CODE=1: a message from the phone starts `braavo code` in a project this
 * computer allowed beforehand (docs/phone-code.md). Each job is a process of its own, so a long command in it
 * never holds up the daemon, and a Stop ends it with everything it started.
 *
 * A job may do what `braavo code --yes` does in a work copy, no more. What that asks in a terminal is a question
 * here: shown and answered only on this computer. The phone has no way to answer one. Without an answer it is a no.
 */
export interface OpenQuestion { id: string; project: string; askedAt: string; until: string; question: JobQuestion }
type Waiting = OpenQuestion & { settle: (yes: boolean) => void };

export interface CodeJobDeps {
  /** Folder of the allowed projects. */
  dir: string;
  runs: RunRegistry;
  /** ENT-11: on a managed computer the organization decides, so nothing starts from a phone. */
  managed?: boolean;
  notify?: (title: string, body: string) => void;
  /** Takes the copy of a job that ended by force away when nothing in it would be lost. True: it is gone. */
  dropCopy: (id: string) => Promise<boolean>;
  /** The program and its script: this very `braavo`. */
  command: readonly string[];
  waitMs?: number;
  graceMs?: number;
  /** How long the end of this program waits for a job in which git still works. */
  leaveMs?: number;
}

export const ANSWER_WAIT_MS = 10 * 60_000;
/** From a Stop to the end by force. */
const GRACE_MS = 2_500;
const LEAVE_MS = 8_000;
const MAX_LISTED = 30;

const list = (items: readonly string[]) => items.length > MAX_LISTED ? `${items.slice(0, MAX_LISTED).join(", ")} … (+${items.length - MAX_LISTED})` : items.join(", ");

/** Ends a process and everything it started, also what moved into a group of its own. */
function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // No groups and no `ps` there. By its whole path: Windows would first look for a program of that name in the folder this one stands in.
    try { execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { timeout: 5_000, stdio: "ignore", windowsHide: true }); }
    catch { /* gone, or only the program itself can be ended */ }
    child.kill("SIGKILL");
    return;
  }
  const all = [child.pid];
  try {
    const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] })
      .trim().split("\n").map(row => row.trim().split(/\s+/).map(Number));
    for (let i = 0; i < all.length; i++) for (const [pid, parent] of rows) if (parent === all[i] && !all.includes(pid)) all.push(pid);
  } catch { /* no process list here: the group below is all there is */ }
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* no group, or gone */ }
  for (const pid of all) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}

export class CodeJobs {
  private readonly busy = new Map<string, { stop: () => void; leave: () => void; ended: Promise<unknown> }>();
  private readonly waiting = new Map<string, Waiting>();
  private closed = false;

  constructor(private readonly deps: CodeJobDeps) {}

  /** The answer to `/code` alone: one line for each project, `• <name> · …`. */
  projects(): string {
    const all = phoneProjects(this.deps.dir);
    return all.length
      ? [t("Projects you can start a coding job in:"), ...all.map(p => `• ${p.name} · ${t("up to {0} per job", moneyText(p.capUsd))}`), "", "/code <project> <task>"].join("\n")
      : t("No project is allowed for this yet. On your computer: {0}", "braavo code --phone-add <name> --budget <usd>");
  }

  questions(): OpenQuestion[] { return [...this.waiting.values()].map(({ settle: _settle, ...question }) => question); }

  /** From this computer only. False: no such question waits. */
  answer(id: string, yes: boolean): boolean {
    const question = this.waiting.get(id);
    question?.settle(yes === true);
    return !!question;
  }

  /** This program ends, and its jobs with it. One that still makes or ends its copy may finish that alone: it does no more, and takes an unused copy away. */
  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.busy.values()];
    for (const job of all) job.stop();
    const late = setTimeout(() => { for (const job of all) job.leave(); }, this.deps.leaveMs ?? LEAVE_MS);
    await Promise.allSettled(all.map(job => job.ended));
    clearTimeout(late);
  }

  /** Runs one job to its end. Resolves with the text for the phone; `out` gets what the job says on the way. */
  async start(name: string, task: string, out: (text: string) => void, signal: AbortSignal): Promise<string> {
    const no = (text: string) => `error: ${text}`;
    if (this.deps.managed) return no(t("This computer is managed by an organization, so no coding job starts from the phone."));
    const project = phoneProject(this.deps.dir, name);
    if (!project) return no(t("There is no allowed project with this name. /code lists them."));
    if (!task.trim()) return no(t("Write the task after the name: {0}", `/code ${project.name} <task>`));
    if (this.busy.has(project.root)) return no(t("A coding job already runs in {0}. Send stop first.", project.name));
    try { if (realPath(project.root) !== project.root) throw new Error(); }
    catch { return no(t("The folder of {0} is no longer there. Allow the project again on your computer.", project.name)); }
    const run = this.deps.runs.register("code-job");
    if (run.signal.aborted || this.closed) { run.end(); return no(t("Everything is stopped on this computer. Resume first: braavo company resume")); }
    const own = new AbortController(); const left = new AbortController();
    const ended = this.run(project, task, out, AbortSignal.any([signal, run.signal, own.signal]), left.signal);
    this.busy.set(project.root, { stop: () => own.abort(), leave: () => left.abort(), ended });
    try { return await ended; } finally { this.busy.delete(project.root); run.end(); }
  }

  private async run(project: PhoneProject, task: string, out: (text: string) => void, signal: AbortSignal, left: AbortSignal): Promise<string> {
    const { capUsd, model, reviewModel, root } = project;
    const [program, ...script] = this.deps.command;
    const child = spawn(program, [...script, "code", "--phone-job", "--dir", root, "--copy", "--yes", "--shell", "--budget", String(capUsd),
      ...(model ? ["--model", model] : []), ...(reviewModel ? ["--review-model", reviewModel] : [])], {
      cwd: this.deps.dir, stdio: ["ignore", "ignore", "pipe", "ipc"], detached: process.platform !== "win32", windowsHide: true,
      env: { ...process.env, BRAAVO_LOCALE: getLocale() },
    });
    const tell = (message: ToJob) => { if (child.connected) child.send(message, () => { /* it ended meanwhile */ }); };
    const files = new Set<string>(); const refused: string[] = [];
    let commands = 0; let said = ""; let errors = ""; let alone = false;
    let copy: string | undefined; let done: string | undefined; let failed: string | undefined; let end: Extract<FromJob, { type: "end" }> | undefined;
    const mine = new Set<Waiting>();

    const ask = ({ n, question }: Extract<FromJob, { type: "ask" }>) => {
      const what = question.kind === "change" ? question.path : t("a command");
      const answered = (yes: boolean) => {
        if (!yes) refused.push(what);
        else if (question.kind === "command") commands++;
        tell({ type: "answer", n, yes });
      };
      // Nobody was there for the question before: the job goes on without waiting again and again.
      if (alone || signal.aborted) return answered(false);
      const id = randomBytes(4).toString("hex"); const now = Date.now(); const waitMs = this.deps.waitMs ?? ANSWER_WAIT_MS;
      const timer = setTimeout(() => { alone = true; waiting.settle(false); }, waitMs);
      const waiting: Waiting = { id, project: project.name, askedAt: new Date(now).toISOString(), until: new Date(now + waitMs).toISOString(), question, settle: yes => {
        clearTimeout(timer);
        this.waiting.delete(id);
        mine.delete(waiting);
        answered(yes);
      } };
      this.waiting.set(id, waiting);
      mine.add(waiting);
      const line = t("{0} waits for a yes on this computer: {1}", project.name, what);
      out(`\n${line}\n${t("It waits {0} minutes. Answer on the computer: {1}", Math.max(1, Math.round(waitMs / 60_000)), `braavo code --phone-answer ${id}`)}\n`);
      try { this.deps.notify?.(t("A coding job asks"), line); } catch { /* best effort */ }
    };

    // While git makes or ends the copy nothing is ended by force; what a stop still has to end then waits until that is done.
    let holding = false; let force: NodeJS.Timeout | undefined;
    const forceSoon = () => { force ??= setTimeout(() => { force = undefined; if (!holding) killTree(child); }, this.deps.graceMs ?? GRACE_MS); };

    child.on("message", raw => {
      const message = raw as FromJob;
      switch (message.type) {
        case "ready": return tell({ type: "order", task });
        case "hold": holding = true; return tell({ type: "held" });
        case "copy":
          copy = message.id; holding = false;
          if (signal.aborted) forceSoon();
          return out(`${t("Coding job started in {0}, up to {1}. It works in a copy of the last commit.", project.name, moneyText(capUsd))}${
            message.uncommitted ? ` ${t("Changes in your folder that are not committed are not in the copy.")}` : ""}\n`);
        case "text": said += message.text; return out(message.text);
        case "tool": said = ""; return out(`\n· ${message.name} ${message.summary}`.trimEnd() + "\n");
        case "change":
          if (!message.applied) return;
          said = "";
          files.add(message.path);
          return out(`\n· ${t("Changed: {0}", message.path)}\n`);
        case "ask": return ask(message);
        case "done": done = message.stopReason; return;
        case "failed": failed = message.message; return;
        case "end":
          // The copy is settled: from here a Stop may end a job that stays on, for one to send its usage reports.
          end = message; holding = false;
          // A time to force that ran while held must not cut what the job writes next: it starts again here.
          clearTimeout(force); force = undefined;
          if (signal.aborted) forceSoon();
      }
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { errors = (errors + chunk).slice(-4_000); });

    const stop = () => {
      for (const question of mine) question.settle(false);
      tell({ type: "stop" });
      forceSoon();
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const code = await new Promise<number | null>(resolve => {
      child.once("close", resolve);
      left.addEventListener("abort", () => {
        if (child.connected) child.disconnect();
        child.stderr!.destroy(); child.unref();
        resolve(null);
      }, { once: true });
      child.once("error", error => { failed ??= error.message.slice(0, 200); if (!child.pid) resolve(null); });
    });
    clearTimeout(force);
    signal.removeEventListener("abort", stop);
    for (const question of mine) question.settle(false);

    const stays = end ? end.stays : copy !== undefined && !await this.deps.dropCopy(copy).catch(() => false);
    const name = project.name;
    const head = signal.aborted ? t("Stopped: {0}", name)
      : done === "end_turn" && end && failed === undefined ? t("Finished: {0}", name)
      : done !== undefined && end && failed === undefined ? t("{0} ended before the work was finished.", name)
      : `error: ${name}: ${failed ?? ((code ? errors.trim().split("\n").at(-1)?.slice(0, 300) : "") || t("the coding job ended by itself"))}`;
    const facts = copy === undefined ? [] : [
      files.size ? t("Changed files ({0}): {1}", files.size, list([...files])) : t("No file was changed."),
      ...(commands ? [t("Commands run after a yes: {0}. What they changed is not listed.", commands)] : []),
      ...(refused.length ? [t("Not done, because nobody said yes on this computer: {0}", list(refused))] : []),
      end ? t("Spent: {0} of {1}", moneyText(end.spentUsd), moneyText(capUsd)) : t("Spent: not known, at most {0}", moneyText(capUsd)),
      ...(stays ? [t("The work lies in copy {0} on this computer. Nothing was merged or pushed. All copies: {1}", copy, "braavo code --copies")] : []),
    ];
    return [head, ...facts, ...(said.trim() && !signal.aborted ? ["", said.trim()] : [])].join("\n");
  }
}
