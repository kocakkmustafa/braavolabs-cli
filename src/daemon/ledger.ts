import { randomUUID } from "node:crypto";
import { t } from "../forge/locale";
import type { AgentRow, DaemonStore, GoalRow, GoalVerification } from "./store";
import type { CompanyMemory } from "./memory";
import { GoalBlocked, GoalBudgetStop, ENDED_STEP_NOTE, STOPPED_BUDGET, goalSpendBlock, unknownUsage } from "./goal-spend";
import { modelTextBytes } from "../core/model-text";
import { collectStream } from "../core/stream";
import { DEFAULT_INFERENCE_TIMEOUT_MS } from "../forge/request-scope";
import { goalProvider, prepareCall, refusedUnbilled, SpendHoldRefused, type ProviderDeps } from "./provider";
import { held } from "./spend-holds";
import { PROGRAM_ENDED } from "./runs";

/**
 * The manager's ledger (plan 4.5, Magentic-One's orchestrator pattern).
 *
 * A goal goes to the company's manager (the General Manager). The manager keeps two
 * ledgers:
 * - Task ledger: facts it was given, assumptions it makes, and the plan — steps, each
 *   with an assignee from the team and an instruction.
 * - Progress ledger: after every step, whether the goal is done, whether the work is
 *   moving, and what comes next.
 * Goal steps follow the spending policy (goal-spend.ts): local models unlimited, a customer budget optional but held when set, platform keys refused. When two
 * steps in a row make no progress — failed, waiting, or judged as not moving — the
 * manager re-plans from what it learned; after MAX_REPLANS it stops as STALLED and says
 * why. Every change is mirrored to `notes/goal-<id>.md` in company memory, so the
 * ledger can be read (and searched) like any note.
 */

export const MAX_STEPS = 12;
export const MAX_REPLANS = 3;
// One plan, one delegation and assessment per step, replans and summary.
// Interrupted and failed attempts consume the same finite local allowance.
export const MAX_GOAL_TURNS = MAX_STEPS * 2 + MAX_REPLANS + 2;
/** Notes of a goal that the end of the background program cut off. */
const ENDED_NOTE = "cut off: the background program ended; run the goal again to go on";
const ENDED_UNPLANNED_NOTE = "cut off: the background program ended; the result still waits for its check";
const UNVERIFIED = "independent verification required";
export const UNVERIFIED_SUMMARY = "Unverified manager summary: ";
/** Turns of the smallest round that can end with a new result: re-plan, one step, its check, the summary. */
const ROUND_TURNS = 4;
export const STALL_LIMIT = 2;

export interface PlanStep { assignee: string; instruction: string }
export interface TaskLedger { facts: string[]; assumptions: string[]; plan: PlanStep[] }
export interface ProgressEntry {
  at: string; step: number; assignee: string; taskId: string | null; outcome: string;
  done: boolean; progressing: boolean; next: "continue" | "replan" | "finish"; reason: string;
}
/** `finalizing`: the manager decided to finish (a step was `done`/`finish`, or the plan ran out). Saved BEFORE the summary call, so a Stop that cuts it resumes at the summary instead of running the steps it decided against. */
/** `assessDue`: the last progress entry is written but the manager has not judged it yet (the step finished, the check was cut by Stop). A resume asks the check again BEFORE any step, on the same entry. */
/** `missing`: what the person said was still missing after a result, oldest first; `missingFrom`: the steps before the last of these no longer count as "met". */
/** `calling`: the model call that is out now, with the model it went to: an employee can get another one meanwhile. Written before it leaves and taken back once it is booked, so a start after a cut can book it. */
/** `cutSteps`: tasks of steps that a Stop or the end of the program cut off; the review reads their booked calls (goal-review-budget.ts). */
/** `verification`: set once, together with DONE (goal-verification.ts, finishGoal). */
export interface Ledger extends TaskLedger { cutSteps?: string[]; missing?: string[]; missingFrom?: number; verification?: GoalVerification; calling?: { agentId: string; provider: string; model: string; inputBytes: number; taskId?: string }; turns: number; awaitingVerification?: boolean; progress: ProgressEntry[]; stalls: number; finalizing?: boolean; replanDue?: boolean; assessDue?: boolean }

export const emptyLedger = (): Ledger => ({ turns: 0, facts: [], assumptions: [], plan: [], progress: [], stalls: 0 });

/** The first {...} block of a model answer (fenced or not); null when there is none or it does not parse. */
export function parseJsonBlock(text: string): any {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1] ?? text;
  const start = fenced.indexOf("{"); const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(fenced.slice(start, end + 1)); } catch { return null; }
}

const strings = (v: unknown, n = 20) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map(x => x.trim().slice(0, 400)).slice(0, n) : []);

/** A plan answer → task ledger; steps whose assignee is not on the team go to the manager. */
export function toTaskLedger(raw: any, team: AgentRow[], manager: AgentRow): TaskLedger | null {
  if (!raw || !Array.isArray(raw.plan)) return null;
  const byName = (name: unknown) => {
    const key = String(name ?? "").trim().toLowerCase();
    return team.find(a => a.name.toLowerCase() === key || a.role === key || a.id === key) ?? manager;
  };
  const plan = raw.plan
    .filter((s: any) => s && typeof s.instruction === "string" && s.instruction.trim())
    .slice(0, MAX_STEPS)
    .map((s: any) => ({ assignee: byName(s.assignee).name, instruction: s.instruction.trim().slice(0, 2_000) }));
  return plan.length ? { facts: strings(raw.facts), assumptions: strings(raw.assumptions), plan } : null;
}

export function teamRoster(team: AgentRow[], skills: (id: string) => string[] = () => []): string {
  return team.map(a => `- ${a.name} (${a.role}${a.engine !== "native" ? `, CLI employee: ${a.engine}` : ""}${skills(a.id).length ? `; skills: ${skills(a.id).join(", ")}` : ""})${a.status === "paused" ? " — paused" : a.status === "error" ? " — needs setup" : ""}`).join("\n");
}

const PLAN_SYSTEM = `You are the company's manager. Plan how your team reaches the goal.
Answer with one JSON object only:
{"facts": ["what the goal and context state"], "assumptions": ["educated guesses you rely on"],
 "plan": [{"assignee": "<team member name>", "instruction": "<one concrete, checkable step>"}]}
Use at most ${MAX_STEPS} steps, only team members listed, and prefer members whose role fits. Keep instructions self-contained: the member sees only the instruction and the results of earlier steps.`;

const PROGRESS_SYSTEM = `You are the company's manager reviewing the latest step of a plan.
Answer with one JSON object only:
{"done": <true if the whole goal is now met>, "progressing": <true if this step moved the goal forward>,
 "next": "continue" | "replan" | "finish", "reason": "<one sentence>"}
Choose "replan" when the plan no longer fits what you learned; "finish" when the goal is met or cannot be met.`;

const REPLAN_SYSTEM = `${PLAN_SYSTEM}
You are re-planning: update the facts with what the steps so far established, drop what failed, and plan only the remaining work.`;

const FINAL_SYSTEM = `You are the company's manager. Write the final result of the goal for the user from the step results: what was done, the outcome, and anything left open. Plain language, the goal's language, at most 300 words.`;

export function ledgerMarkdown(goal: { id: string; title: string; status: string }, l: Ledger, result?: string | null): string {
  const lines = [`# Goal: ${goal.title}`, "", `Status: ${goal.status} · ${goal.id}`, "", "## Task ledger", "", "### Facts", ...(l.facts.length ? l.facts.map(f => `- ${f}`) : ["- —"]),
    "", "### Assumptions", ...(l.assumptions.length ? l.assumptions.map(f => `- ${f}`) : ["- —"]), "", "### Plan",
    ...l.plan.map((s, i) => `${i + 1}. **${s.assignee}** — ${s.instruction}`), "", "## Progress ledger", "",
    ...(l.progress.length ? l.progress.map(p => `- ${p.at.slice(0, 16).replace("T", " ")} · step ${p.step} · ${p.assignee} · ${p.outcome} · ${p.done ? "manager assessment (unverified)" : p.progressing ? "progressing" : "not progressing"} → ${p.next}: ${p.reason}`) : ["- —"])];
  if (l.missing?.length) lines.push("", "## Still missing, said by the user", "", ...l.missing.map(m => `- ${m.replace(/\s+/g, " ")}`));
  if (result) lines.push("", "## Result", "", result);
  if (l.verification) lines.push("", "## Verification", "", `Checked by ${l.verification.verifierId} at ${l.verification.at}`, `Evidence SHA-256: ${l.verification.evidenceSha256}`);
  return `${lines.join("\n")}\n`;
}

export interface LedgerDeps extends ProviderDeps {
  /** Run one task through the daemon's own runner (native agents and CLI employees). */
  runTask(taskId: string, recheck: (inputBytes?: number) => void): Promise<{ outcome: string; note?: string }>;
  /** Hard Stop (BRA-231): the goal loop registers here; Stop cancels its model calls and ends the loop at the next safe point. */
  runs?: import("./runs").RunRegistry;
  memory?: CompanyMemory;
  skills?: (agentId: string) => string[];
  notify?: (title: string, body: string) => void;
  timeoutMs?: number;
  now?: () => string;
  onChange?: (goalId: string) => void;
}

export interface GoalRunResult { status: string; note?: string }

/**
 * Drive one local goal to independent review, failure or stall. Safe to call again on a STALLED or WAITING goal.
 * `missing` lets a goal that waits for its check go on with what the person says is missing: same ledger, same turn and
 * step limits, same budgets. Until the manager has a new plan, the goal can
 * still be checked: when it cannot start it is left untouched, and a run that ends before the plan puts it back.
 */
export async function runGoal(store: DaemonStore, goalId: string, deps: LedgerDeps, missing?: string): Promise<GoalRunResult> {
  const now = deps.now ?? (() => new Date().toISOString());
  const goal = store.getGoal(goalId);
  if (!goal) return { status: "FAILED", note: "goal not found" };
  if (goal.status === "DONE" || goal.status === "RUNNING") return { status: goal.status, note: `goal is ${goal.status}` };
  const manager = store.getAgent(goal.manager_agent_id);
  /** Going on, but the manager has no new plan yet: whatever ends the run now puts the goal back as it was, ready for its check. Only used turns stay counted. */
  let unplanned = false;
  if (!manager && missing !== undefined) return { status: goal.status, note: "the manager is gone" };
  if (!manager) return save(goal, emptyLedger(), "FAILED", "the manager is gone");
  const team = store.listAgents(goal.company_id);
  const wait = (note: string) => { if (missing !== undefined) return { status: goal.status, note }; store.updateGoal(goal.id, { status: "WAITING", note }); deps.onChange?.(goal.id); return { status: "WAITING", note }; };
  if (manager.engine !== "native" || manager.status === "error") return wait(`${manager.name} needs a model to manage goals (braavo setup)`);
  let ledger: Ledger = goal.ledger ? JSON.parse(goal.ledger) : emptyLedger();
  const awaiting = goal.status === "WAITING" && ledger?.awaitingVerification === true;
  if (missing !== undefined && !awaiting) return wait(t("This goal is not waiting for a check. Run it without --again."));
  if (ledger?.awaitingVerification && missing === undefined) return wait(UNVERIFIED);
  if (!Number.isSafeInteger(ledger?.turns) || ledger.turns < 0) return wait("goal turn history unavailable");
  if (missing !== undefined && (ledger.turns + ROUND_TURNS > MAX_GOAL_TURNS || ledger.progress.length >= MAX_STEPS))
    return wait(t("This goal has used up its steps or attempts, so it cannot go on. Nothing was changed."));
  const check = (agent: AgentRow, inputBytes = 0) => {
    const live = store.getAgent(agent.id);
    if (store.stoppedAt() !== null || store.getCompany(goal.company_id)?.status !== "ACTIVE" ||
        !live || live.company_id !== goal.company_id || !["idle", "running"].includes(live.status) ||
        live.engine !== "native" || live.provider !== agent.provider || live.model !== agent.model)
      throw new GoalBlocked("goal or agent unavailable");
    const blocked = goalSpendBlock(store, goal.company_id, live, now(), inputBytes);
    if (blocked) throw new GoalBudgetStop(blocked);
  };
  try { check(manager); } catch (e) { if (e instanceof GoalBlocked) return wait(e.message); throw e; }
  const call = prepareCall({ provider: manager.provider, model: manager.model, effort: manager.effort, effortRounding: manager.effort_rounding }, held(store, { companyId: goal.company_id, agentId: manager.id, goal: true }, goalProvider(deps)));
  if (!call.ok) return wait(call.message);

  // Hard Stop (BRA-231): a goal started while the gate is closed does nothing; a running one is cancelled at the next safe point.
  const gate = deps.runs?.register("goal", goal.id);
  const STOPPED_NOTE = "stopped by the user; run the goal again after resume";
  if (gate?.signal.aborted) { gate.end(); return wait(STOPPED_NOTE); }
  const stopNote = () => (gate?.signal.reason !== PROGRAM_ENDED ? STOPPED_NOTE : unplanned ? ENDED_UNPLANNED_NOTE : ENDED_NOTE);
  const stopped = () => gate?.signal.aborted === true || store.stoppedAt() !== null;
  const recheck = (agent: AgentRow, inputBytes = 0) => {
    if (stopped()) throw new GoalBlocked(stopNote());
    check(manager, agent.id === manager.id ? inputBytes : 0);
    if (agent.id !== manager.id) check(agent, inputBytes);
  };
  const consume = (agent: AgentRow, inputBytes = 0) => {
    recheck(agent, inputBytes);
    if (ledger.turns >= MAX_GOAL_TURNS) throw new GoalBlocked("goal turn limit reached");
    ledger.turns++;
    if (inputBytes) ledger.calling = { agentId: agent.id, provider: agent.provider, model: agent.model, inputBytes };
    store.updateGoal(goal.id, { ledger: JSON.stringify(ledger) });
  };
  /** A call that was held back is not an attempt: waiting for budget never uses up the goal's turns. */
  const giveBack = () => { ledger.turns--; store.updateGoal(goal.id, { ledger: JSON.stringify(ledger) }); };
  const ask = async (system: string, user: string) => {
    const inputBytes = modelTextBytes(system, user);
    consume(manager, inputBytes);
    const timeout = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS);
    const charge = (u: { inputTokens: number; outputTokens: number }) => store.recordCost({ companyId: goal.company_id, agentId: manager.id, runId: goal.id, provider: manager.provider, model: manager.model, ...u });
    let r;
    try {
      r = await collectStream(call.stream({ system, messages: [{ role: "user", content: user }] }, gate ? AbortSignal.any([timeout, gate.signal]) : timeout));
    } catch (error) {
      delete ledger.calling;
      if (error instanceof SpendHoldRefused) { giveBack(); throw new GoalBudgetStop(error.message); } // WAITING, never a failed goal
      if (!refusedUnbilled(error)) charge(unknownUsage(manager, inputBytes)); throw error;
    } // a broken stream may still have been billed; a refusal before any output was not
    delete ledger.calling;
    charge(r.inputTokens || r.outputTokens ? r : unknownUsage(manager, inputBytes)); // no usage report is never zero spend
    if (stopped()) throw new GoalBlocked(stopNote());
    return r.text;
  };
  function save(g: GoalRow, l: Ledger, status: string, note: string | null, result?: string | null): GoalRunResult {
    if (unplanned && status !== "RUNNING") { status = "WAITING"; l = { ...JSON.parse(goal!.ledger!) as Ledger, turns: ledger.turns }; result = goal!.result; }
    store.updateGoal(g.id, { status, ledger: JSON.stringify(l), note, ...(result !== undefined ? { result } : {}), replans: l.progress.filter(p => p.next === "replan").length });
    try { deps.memory?.write(g.company_id, `notes/goal-${g.id.replace(/^gl_/, "").slice(0, 8)}.md`, ledgerMarkdown({ id: g.id, title: g.title, status }, l, result), manager?.id ?? "manager", "goal"); } catch { /* memory is a mirror */ }
    deps.onChange?.(g.id);
    return { status, ...(note ? { note } : {}) };
  }


  /** Park the goal where it is: WAITING keeps the ledger, and running it again continues from the last finished step. */
  const halt = (): GoalRunResult => save(goal, ledger, "WAITING", stopNote());
  // Going on is a re-plan with the person's words. Once the new plan is there, they stay in the ledger for every later run.
  if (missing !== undefined) ledger = { ...ledger, awaitingVerification: false, finalizing: false, assessDue: false, replanDue: true, stalls: 0, missing: [...(ledger.missing ?? []), missing], missingFrom: ledger.progress.length };
  const brief = `Goal: ${goal.title}${goal.body ? `\n\n${goal.body}` : ""}\n\nTeam:\n${teamRoster(team, deps.skills)}${ledger.missing?.length ? `\n\nThe user looked at an earlier result and said what was still missing (oldest first):\n${ledger.missing.map(m => `- ${m}`).join("\n")}` : ""}`;
  const results: string[] = ledger.progress.filter(p => p.taskId).map(p => {
    const t = store.getTask(p.taskId!); return t?.result ? `Step ${p.step} (${p.assignee}): ${t.result.slice(0, 1_500)}` : "";
  }).filter(Boolean);
  const replanText = () => `${brief}\n\nLedger so far:\n${ledgerMarkdown(goal, ledger)}\n\nStep results:\n${results.join("\n\n").slice(-8_000)}`;
  if (missing !== undefined) {
    unplanned = true;
    // The budget is weighed with the text that will be sent, before anything is written.
    try { check(manager, modelTextBytes(REPLAN_SYSTEM, replanText())); }
    catch (e) { gate?.end(); if (e instanceof GoalBlocked) return wait(e.message); throw e; }
  }
  // A stalled goal needs a new plan first, also when this run is cut off before it has one.
  if (goal.status === "STALLED" && ledger.plan.length) ledger.replanDue = true;
  store.updateGoal(goal.id, { status: "RUNNING", note: null, ledger: JSON.stringify(ledger) });
  deps.onChange?.(goal.id);

  try {
    if (!ledger.plan.length || goal.status === "STALLED") {
      const raw = parseJsonBlock(await ask(ledger.plan.length ? REPLAN_SYSTEM : PLAN_SYSTEM, ledger.plan.length ? `${brief}\n\nLedger so far:\n${ledgerMarkdown(goal, ledger)}` : brief));
      const planned = toTaskLedger(raw, team, manager);
      if (!planned) return save(goal, ledger, "FAILED", "the manager did not return a usable plan");
      // The steps that ran stay in front: the next step is counted from them.
      ledger = { ...ledger, ...planned, plan: [...ledger.plan.slice(0, ledger.progress.length), ...planned.plan].slice(0, MAX_STEPS), stalls: 0, replanDue: false };
      save(goal, ledger, "RUNNING", null);
    }

    let step = ledger.progress.length;
    let replans = ledger.progress.filter(p => p.next === "replan").length;
    /** Ask the manager for the rest of the plan. The done steps stay in the progress ledger; the new plan continues after them. Returns a result only when the goal has to stop here. */
    const replanNow = async (): Promise<GoalRunResult | null> => {
      const raw = parseJsonBlock(await ask(REPLAN_SYSTEM, replanText()));
      const replanned = toTaskLedger(raw, team, manager);
      if (!replanned) return save(goal, ledger, "STALLED", "re-planning did not return a usable plan");
      ledger = { ...ledger, facts: replanned.facts.length ? replanned.facts : ledger.facts, assumptions: replanned.assumptions, plan: [...ledger.plan.slice(0, step), ...replanned.plan].slice(0, MAX_STEPS), stalls: 0, replanDue: false };
      unplanned = false;
      return null;
    };
    /** The manager's check after a finished step (its entry is already written with a placeholder verdict). Returns "finish" when the goal has to end, a result when it has to stop here, null to go on. */
    const assess = async (entry: ProgressEntry, note?: string): Promise<"finish" | GoalRunResult | null> => {
      const failedStep = entry.outcome !== "done";
      const lastResult = entry.taskId ? store.getTask(entry.taskId)?.result : null;
      const verdict = parseJsonBlock(await ask(PROGRESS_SYSTEM, `${brief}\n\nPlan:\n${ledger.plan.map((s, i) => `${i + 1}. ${s.assignee}: ${s.instruction}`).join("\n")}\n\nLatest step ${entry.step} by ${entry.assignee} — ${entry.outcome}${note ? ` (${note})` : ""}:\n${lastResult?.slice(0, 4_000) ?? "(no result)"}`)) ?? {};
      entry.done = verdict.done === true && !failedStep;
      entry.progressing = verdict.progressing !== false && !failedStep;
      entry.next = verdict.next === "finish" || verdict.next === "replan" ? verdict.next : "continue";
      entry.reason = typeof verdict.reason === "string" ? verdict.reason.slice(0, 300) : failedStep ? entry.reason : "no assessment";
      ledger.stalls = entry.progressing ? 0 : ledger.stalls + 1;
      ledger.assessDue = false;
      if (entry.done || entry.next === "finish") return "finish";
      if (ledger.stalls >= STALL_LIMIT || entry.next === "replan") {
        if (replans >= MAX_REPLANS) return save(goal, ledger, "STALLED", `no progress after ${replans} re-plans: ${entry.reason}`);
        replans += 1;
        entry.next = "replan";
        ledger.replanDue = true; save(goal, ledger, "RUNNING", null); // a Stop that cuts the re-plan call: the resume asks for the new plan before any step
        const failed = await replanNow();
        if (failed) return failed;
      }
      save(goal, ledger, "RUNNING", null);
      return null;
    };
    let finishNow = false;
    if (ledger.assessDue && !ledger.finalizing && ledger.progress.length) { // resumed after a Stop that cut the progress check: ask it again, on the same entry, before any step
      if (stopped()) return halt();
      const entry = ledger.progress[ledger.progress.length - 1];
      const out = await assess(entry, entry.outcome !== "done" ? entry.reason.replace(/^step \S+:? ?/, "") : undefined);
      if (out === "finish") finishNow = true; else if (out) return out;
    }
    if (ledger.replanDue && !ledger.finalizing && !finishNow) { // resumed after a Stop that cut the re-plan call
      if (stopped()) return halt();
      const failed = await replanNow();
      if (failed) return failed;
      save(goal, ledger, "RUNNING", null);
    }
    while (!finishNow && !ledger.finalizing && step < MAX_STEPS) {
      // Each executed step used one plan item; a re-plan keeps the executed prefix.
      if (stopped()) return halt(); // no new step (and no new OPEN task) after a Stop
      const pending = ledger.plan[step];
      if (!pending) break;
      const assignee = team.find(a => a.name === pending.assignee);
      if (!assignee) throw new GoalBlocked("planned agent unavailable");
      consume(assignee);
      const task = store.createTask({
        companyId: goal.company_id, title: pending.instruction.split("\n")[0].slice(0, 200), createdBy: manager.id, origin: "goal",
        assigneeAgentId: assignee.id,
        body: `${pending.instruction}\n\nPart of the goal: ${goal.title}${results.length ? `\n\nResults so far:\n${results.join("\n\n").slice(-6_000)}` : ""}`,
      });
      store.setTaskGoal(task.id, goal.id);
      const run = await deps.runTask(task.id, (inputBytes?: number) => {
        recheck(assignee, inputBytes);
        if (inputBytes) { ledger.calling = { agentId: assignee.id, provider: assignee.provider, model: assignee.model, inputBytes, taskId: task.id }; store.updateGoal(goal.id, { ledger: JSON.stringify(ledger) }); }
      });
      delete ledger.calling;
      if (run.outcome === "stopped") ledger.cutSteps = [...(ledger.cutSteps ?? []), task.id];
      // No goal-linked task stays OPEN (nothing runs it later: a goal task only runs through its goal); a stopped or budget-stopped step is planned again on resume; a waiting or skipped one stays recorded as a failed step.
      const left = store.getTask(task.id);
      if (left?.status === "OPEN") store.updateTask(task.id, { status: "CANCELLED", note: `step did not run${run.note ? `: ${run.note}` : ""}`.slice(0, 300), endedAt: now() });
      if (run.outcome === STOPPED_BUDGET) { giveBack(); if (stopped()) return halt(); throw new GoalBudgetStop(run.note || "goal budget stop"); } // parked WAITING, not a failed step
      if (stopped() && run.outcome !== "done") return halt();
      const finished = store.getTask(task.id)!;
      if (finished.result) results.push(`Step ${step + 1} (${assignee.name}): ${finished.result.slice(0, 1_500)}`);
      // The finished step is written down BEFORE the paid progress check: a Stop that cuts the check must not make a resume run the step again.
      const failedStep = run.outcome !== "done";
      const entry: ProgressEntry = {
        at: now(), step: step + 1, assignee: assignee.name, taskId: task.id, outcome: run.outcome,
        done: false, progressing: !failedStep, next: "continue",
        reason: failedStep ? `step ${run.outcome}${run.note ? `: ${run.note}` : ""}` : "not assessed",
      };
      ledger.progress.push(entry);
      step += 1;
      ledger.assessDue = true; // cleared by the check itself; a Stop that cuts it leaves the step recorded AND the check owed
      save(goal, ledger, "RUNNING", null);
      if (stopped()) return halt();
      const out = await assess(entry, run.note);
      if (out === "finish") break;
      if (out) return out;
    }

    // The decision to finish is written to the ledger first: if Stop cuts the summary, a resume only makes the summary.
    if (!ledger.finalizing) { ledger.finalizing = true; save(goal, ledger, "RUNNING", null); }
    if (stopped()) return halt();
    const final = (await ask(FINAL_SYSTEM, `${brief}\n\nStep results:\n${results.join("\n\n").slice(-12_000) || "(none)"}`)).trim();
    if (stopped()) return halt();
    const round = ledger.progress.slice(ledger.missingFrom ?? 0);
    const met = round.some(p => p.done) || (round.length > 0 && round.every(p => p.outcome === "done"));
    ledger.awaitingVerification = met;
    const status = met ? "WAITING" : "FAILED";
    try { deps.notify?.(`${manager.name}: goal ${met ? "unverified" : "ended"}`, goal.title.slice(0, 120)); } catch { /* best effort */ }
    store.activity({ companyId: goal.company_id, actor: manager.id, verb: met ? "goal-unverified" : "goal-failed", objectType: "goal", objectId: goal.id, summary: goal.title.slice(0, 120) });
    return save(goal, ledger, status, met ? UNVERIFIED : "steps ended without meeting the goal", final ? UNVERIFIED_SUMMARY + final : null);
  } catch (error) {
    if (stopped()) return halt(); // a model call cancelled by Stop is not a failed goal
    if (error instanceof GoalBlocked) return save(goal, ledger, "WAITING", error.message);
    return save(goal, ledger, "FAILED", (error instanceof Error ? error.message : String(error)).slice(0, 300));
  } finally {
    gate?.end();
  }
}

/**
 * Called once when the background program starts, before it takes any work: goals run only inside that program, so a goal
 * that is RUNNING now was cut off with the one before. It waits again, with everything it had: `goal run` goes on from
 * the last finished step, and a goal that was going on with something missing but had no new plan yet is ready for its
 * check, with its earlier result. Returns how many.
 */
export function parkCutGoals(store: DaemonStore, memory?: CompanyMemory, now: () => string = () => new Date().toISOString()): number {
  const cut = store.runningGoals();
  for (const goal of cut) {
    let ledger: Ledger | null = null;
    try { ledger = goal.ledger ? JSON.parse(goal.ledger) : null; } catch { /* kept as it is; the run says so */ }
    const calling = ledger?.calling;
    /** Whether the call was billed is not known: its worst case is charged, as for any cut call. */
    const book = (runId: string) => {
      const { agentId, provider, model, inputBytes } = calling!;
      store.recordCost({ companyId: goal.company_id, agentId, runId, provider, model, ...unknownUsage({ provider, model }, inputBytes) });
    };
    for (const task of store.goalTasks(goal.id)) {
      // An OPEN step with an end time was reopened by a person.
      if (task.status !== "RUNNING" && !(task.status === "OPEN" && !task.ended_at)) continue;
      if (task.locked_by_run_id && calling?.taskId === task.id) book(task.locked_by_run_id);
      store.updateTask(task.id, { status: "CANCELLED", note: ENDED_STEP_NOTE, endedAt: now(), lockedByRunId: null });
      if (task.assignee_agent_id && store.getAgent(task.assignee_agent_id)?.status === "running") store.setAgentStatus(task.assignee_agent_id, "idle");
    }
    if (calling && !calling.taskId) book(goal.id);
    let note = ENDED_NOTE;
    if (ledger) {
      delete ledger.calling;
      // Also a step that was booked and closed just before the program ended, when the ledger did not say so yet.
      if (calling?.taskId && store.getTask(calling.taskId)?.status === "CANCELLED") ledger.cutSteps = [...(ledger.cutSteps ?? []), calling.taskId];
      // Going on, before the new plan: the same put-back as in `save`.
      if (ledger.missing?.length && ledger.replanDue && ledger.missingFrom === ledger.progress.length) {
        ledger = { ...ledger, awaitingVerification: true, finalizing: true, replanDue: false, missing: ledger.missing.slice(0, -1) };
        note = ENDED_UNPLANNED_NOTE;
      }
    }
    store.updateGoal(goal.id, { status: "WAITING", note, ...(ledger ? { ledger: JSON.stringify(ledger) } : {}) });
    try { if (ledger) memory?.write(goal.company_id, `notes/goal-${goal.id.replace(/^gl_/, "").slice(0, 8)}.md`, ledgerMarkdown({ ...goal, status: "WAITING" }, ledger, goal.result), goal.manager_agent_id, "goal"); } catch { /* memory is a mirror */ }
  }
  return cut.length;
}

export const newGoalId = () => `gl_${randomUUID()}`;
