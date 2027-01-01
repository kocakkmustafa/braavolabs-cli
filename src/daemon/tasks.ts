import { randomUUID } from "node:crypto";
import type { DaemonStore } from "./store";
import { budgetBlock, checkBudgets } from "./budget";
import { modelTextBytes } from "../core/model-text";
import { collectStream } from "../core/stream";
import { DEFAULT_INFERENCE_TIMEOUT_MS } from "../forge/request-scope";
import { goalProvider, prepareCall, redact, refusedUnbilled, SpendHoldRefused } from "./provider";
import type { RunnerDeps } from "./runner";
import { withMemory } from "./memory";
import { UNTRUSTED_NOTE, untrusted, urlsIn } from "./browse";
import { runWorkerTask } from "./workers";
import { BUDGET_STOP_NOTE, ENDED_STEP_NOTE, GoalBlocked, GoalBudgetStop, STOPPED_BUDGET, unknownUsage, USER_STOP_NOTE } from "./goal-spend";
import { held } from "./spend-holds";
import { PROGRAM_ENDED } from "./runs";

/**
 * Tasks (plan 2.3): one-off work for one agent, outside routines and pipelines.
 *
 * A task is OPEN until a run claims it atomically (locked_by_run_id), then RUNNING, then
 * DONE (result kept, conversation recorded) or FAILED (note says why). A task whose agent
 * cannot run yet — paused, in setup, over budget — stays OPEN with a note, so it runs once
 * the cause is fixed. The daemon tick runs at most one task at a time.
 *
 * With company memory (plan 4.1–4.3) the run sees a fresh snapshot of the agent's scope
 * tree plus the notes that match the task, and a finished task is appended to the agent's
 * journal so later runs can find it.
 */

const MAX_RESULT = 20_000;

export interface TaskRunResult { outcome: "done" | "failed" | "waiting" | "skipped" | "stopped" | typeof STOPPED_BUDGET; note?: string }

export async function runTask(store: DaemonStore, taskId: string, deps: RunnerDeps & { checkGoal?: (inputBytes?: number) => void }, now: () => string = () => new Date().toISOString()): Promise<TaskRunResult> {
  const task = store.getTask(taskId);
  if (!task) return { outcome: "failed", note: "task not found" };
  if (task.status !== "OPEN") return { outcome: "skipped", note: `task is ${task.status}` };
  // Hard Stop gate (BRA-231): after Stop nothing starts until the user resumes; the task stays OPEN and untouched.
  if (store.stoppedAt()) return { outcome: "skipped", note: "stopped by the user; resume to run" };
  // A reopen must not even repeat enrichment (browser reads, embeddings).
  const prior = store.db.prepare("SELECT completed FROM task_dispatch WHERE task_id = ?").get(task.id);
  if (prior) {
    const note = prior.completed ? "Task already completed. Dispatch suppressed." :
      "Task dispatch unconfirmed. Check the external result before creating another task.";
    store.db.prepare("UPDATE task SET status = ?, note = ? WHERE id = ? AND status = 'OPEN' AND locked_by_run_id IS NULL")
      .run(prior.completed && task.result ? "DONE" : "FAILED", note, task.id);
    return { outcome: "skipped", note };
  }
  const agent = task.assignee_agent_id ? store.getAgent(task.assignee_agent_id) : undefined;
  const wait = (note: string): TaskRunResult => { store.updateTask(task.id, { note }); return { outcome: "waiting", note }; };
  if (!agent) return wait("no agent assigned");
  if (task.origin === "goal") {
    if (!deps.checkGoal || agent.engine !== "native") return { outcome: "skipped", note: "run this step through its goal" };
    try { deps.checkGoal(); } catch (error) { // closed here: a goal task that never started must not stay OPEN
      const note = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      store.updateTask(task.id, { status: "CANCELLED", note: `${error instanceof GoalBudgetStop ? BUDGET_STOP_NOTE : "not started"}: ${note}`, endedAt: now() });
      if (error instanceof GoalBudgetStop) return { outcome: STOPPED_BUDGET, note };
      throw error;
    }
  }
  if (agent.status === "paused") return wait(`${agent.name} is paused`);
  // Plan 3.1: a CLI employee works through its own Claude Code / Codex / Gemini CLI over ACP.
  if (agent.engine !== "native") return deps.worker ? runWorkerTask(store, task, agent, { ...deps.worker, runs: deps.worker.runs ?? deps.runs }, now) : wait("CLI employees are not enabled on this daemon");
  if (agent.status === "error") return wait(`${agent.name} needs setup: add a key or pull a local model (braavo setup)`);
  const blocked = budgetBlock(store, task.company_id, agent.id, now());
  if (blocked && task.origin === "goal") { store.updateTask(task.id, { status: "CANCELLED", note: `${BUDGET_STOP_NOTE}: ${blocked}`.slice(0, 300), endedAt: now() }); return { outcome: STOPPED_BUDGET, note: blocked }; }
  if (blocked) return wait(blocked);
  const call = prepareCall({ provider: agent.provider, model: agent.model, effort: agent.effort, effortRounding: agent.effort_rounding }, held(store, { companyId: task.company_id, agentId: agent.id, goal: task.origin === "goal" }, task.origin === "goal" ? goalProvider(deps) : deps));
  if (!call.ok) return wait(call.message);

  const runId = `tr_${randomUUID()}`;
  if (!store.claimTask(task.id, runId)) return { outcome: "skipped", note: "already claimed" };
  store.setAgentStatus(agent.id, "running");
  const run = deps.runs?.register("task", task.id); // Hard Stop: aborted by Stop (the model call is cancelled)
  const title = call.mask(task.title);
  const original = task.body ? `${task.title}\n\n${task.body}` : task.title;
  let prompt = call.mask(original);
  // Hard Stop: a slow page read or memory search must not keep a stopped task RUNNING, and no further read may start after Stop.
  // The browser has its own time limit and takes no signal, so the wait is raced against the run's abort (the read itself ends by its limit).
  const stoppedError = () => new Error(USER_STOP_NOTE);
  const unlessStopped = <T,>(p: Promise<T>): Promise<T> => {
    if (!run) return p;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(stoppedError());
      if (run.signal.aborted) { p.catch(() => { /* already stopped: a later failure of this read is nobody's business (no unhandled rejection) */ }); return onAbort(); }
      run.signal.addEventListener("abort", onAbort, { once: true });
      p.then(resolve, reject).finally(() => run.signal.removeEventListener("abort", onAbort));
    });
  };
  try {
    // Plan 5.1: pages the task links to are read under the browser policy and fenced as untrusted.
    if (deps.browser) {
      const pages: string[] = [];
      for (const url of urlsIn(original)) {
        if (call.mask(url) !== url) continue;
        if (run?.signal.aborted) throw stoppedError();
        try { pages.push(untrusted(await unlessStopped(deps.browser.read(url)))); }
        catch (error) {
          if (run?.signal.aborted) throw stoppedError();
          pages.push(`(not read: ${url} — ${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`);
        }
      }
      if (pages.length) prompt = `${prompt}\n\n${UNTRUSTED_NOTE}\n\n${pages.join("\n\n")}`;
    }
    if (run?.signal.aborted) throw stoppedError();
    let snapshot = ""; let related: Awaited<ReturnType<NonNullable<RunnerDeps["memory"]>["searchHybrid"]>>["hits"] = []; let skills = "";
    try { skills = deps.skills?.promptFor(store.agentSkills(agent.id)) ?? ""; } catch { /* a broken skill folder must not fail the task */ }
    try {
      snapshot = deps.memory?.snapshot(agent.id) ?? "";
      const query = call.mask(`${title} ${task.body}`).slice(0, 500);
      const options = { limit: 3, any: true };
      if (task.origin === "goal") {
        // Embedding calls are outside the goal turn allowance.
        related = deps.memory?.search(task.company_id, query, options) ?? [];
      } else {
        const hybrid = deps.memory?.searchHybrid(task.company_id, query, options);
        related = (hybrid ? await unlessStopped(hybrid) : undefined)?.hits ?? [];
      }
    } catch { /* memory is context, never a reason to fail the task (a Stop is caught just below) */ }
    if (run?.signal.aborted) throw stoppedError();
    const timeout = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS);
    const signal = run ? AbortSignal.any([timeout, run.signal]) : timeout;
    const system = withMemory(agent.system_prompt, snapshot, related, skills);
    const inputBytes = modelTextBytes(system ?? "", prompt); // pages, memory and skills included
    deps.checkGoal?.(inputBytes);
    store.beginTaskDispatch(task.id, runId);
    let result;
    try {
      result = await collectStream(call.stream({ system, messages: [{ role: "user", content: prompt }] }, signal));
    } catch (error) {
      if (error instanceof SpendHoldRefused) { // held back before it left: the dispatch never happened, so the task may run again
        store.withdrawTaskDispatch(task.id, runId);
        if (task.origin === "goal") throw new GoalBudgetStop(error.message);
        throw error;
      }
      // a broken goal stream may still have been billed: charge the worst case, never zero; a refusal before any output was not
      if (task.origin === "goal" && !refusedUnbilled(error)) store.recordCost({ companyId: task.company_id, agentId: agent.id, runId, provider: agent.provider, model: agent.model, ...unknownUsage(agent, inputBytes) });
      throw error;
    }
    if (task.origin === "goal" && !result.inputTokens && !result.outputTokens) result = { ...result, ...unknownUsage(agent, inputBytes) };
    if (task.origin === "goal" && (run?.signal.aborted || store.stoppedAt())) {
      store.recordCost({ companyId: task.company_id, agentId: agent.id, runId, provider: agent.provider, model: agent.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
      throw stoppedError();
    }
    const conversationId = store.createConversation({ companyId: task.company_id, agentId: agent.id, title: title.slice(0, 120), provider: agent.provider, model: agent.model, memorySnapshot: call.mask(snapshot), skillsSnapshot: call.mask(skills) });
    store.addMessage(conversationId, "user", call.mask(prompt));
    if (result.text) store.addMessage(conversationId, "assistant", result.text, { stopReason: result.stopReason });
    store.recordCost({ companyId: task.company_id, agentId: agent.id, runId, provider: agent.provider, model: agent.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    const text = result.text.trim();
    const done = text.length > 0;
    if (done) store.completeTaskDispatch(task.id, runId);
    store.updateTask(task.id, {
      status: done ? "DONE" : "FAILED", result: done ? text.slice(0, MAX_RESULT) : null,
      note: done ? (result.stopReason === "max_tokens" ? "answer cut at the token limit" : null) : `empty answer (${result.stopReason})`,
      conversationId, endedAt: now(), lockedByRunId: null,
    });
    store.activity({ companyId: task.company_id, actor: agent.id, verb: done ? "task-done" : "task-failed", objectType: "task", objectId: task.id, summary: title.slice(0, 120) });
    if (done) deps.memory?.journal(agent.id, title, text, now());
    try { if (done) deps.notify?.(`${call.mask(agent.name)}: task done`, title.slice(0, 120)); } catch { /* best effort */ }
    checkBudgets(store, task.company_id, agent.id, now(), deps.notify);
    return done ? { outcome: "done" } : { outcome: "failed", note: "empty answer" };
  } catch (error) {
    if (run?.signal.aborted) {
      const note = run.signal.reason === PROGRAM_ENDED ? ENDED_STEP_NOTE : USER_STOP_NOTE;
      store.updateTask(task.id, { status: "CANCELLED", note, endedAt: now(), lockedByRunId: null });
      store.activity({ companyId: task.company_id, actor: agent.id, verb: "task-stopped", objectType: "task", objectId: task.id, summary: title.slice(0, 120) });
      return { outcome: "stopped", note };
    }
    if (error instanceof GoalBudgetStop) { // the worker-side budget check stopped the call before it was sent: not a failed step
      store.updateTask(task.id, { status: "CANCELLED", note: `${BUDGET_STOP_NOTE}: ${error.message}`.slice(0, 300), endedAt: now(), lockedByRunId: null });
      store.activity({ companyId: task.company_id, actor: agent.id, verb: "task-stopped", objectType: "task", objectId: task.id, summary: title.slice(0, 120) });
      return { outcome: STOPPED_BUDGET, note: error.message };
    }
    if (error instanceof GoalBlocked) { // other goal gate stops (company or agent changed after the claim): closed and parked like the pre-claim check, not a failed step
      store.updateTask(task.id, { status: "CANCELLED", note: `not run: ${error.message}`.slice(0, 300), endedAt: now(), lockedByRunId: null });
      throw error;
    }
    const note = redact(error instanceof Error ? error.message : String(error), call.mask, 200);
    store.updateTask(task.id, { status: "FAILED", note, endedAt: now(), lockedByRunId: null });
    store.activity({ companyId: task.company_id, actor: agent.id, verb: "task-failed", objectType: "task", objectId: task.id, summary: title.slice(0, 120) });
    return { outcome: "failed", note };
  } finally {
    run?.end();
    if (store.getAgent(agent.id)?.status === "running") store.setAgentStatus(agent.id, "idle");
  }
}

/**
 * Called once when the background program starts, before it takes any work, like `parkCutGoals`: a native employee's task
 * runs only inside that program, so one that is RUNNING now was cut off with the one before. It is closed, and only a
 * person opens it again. The record of a dispatch without an answer goes, so that the reopened task can run; goal steps
 * and CLI employees' tasks are not touched here. Returns how many.
 */
export function parkCutTasks(store: DaemonStore, now: () => string = () => new Date().toISOString()): number {
  let parked = 0;
  for (const task of store.runningTasks()) {
    const agent = task.assignee_agent_id ? store.getAgent(task.assignee_agent_id) : undefined;
    if (task.origin === "goal" || agent?.engine !== "native") continue;
    if (task.locked_by_run_id) store.withdrawTaskDispatch(task.id, task.locked_by_run_id);
    store.updateTask(task.id, { status: "CANCELLED", note: ENDED_STEP_NOTE, endedAt: now(), lockedByRunId: null });
    if (agent.status === "running") store.setAgentStatus(agent.id, "idle");
    store.activity({ companyId: task.company_id, actor: agent.id, verb: "task-stopped", objectType: "task", objectId: task.id, summary: task.title.slice(0, 120) });
    parked++;
  }
  return parked;
}
