import { createHash, randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { AgentRow, DaemonStore, TaskRow } from "./store";
import { budgetBlock } from "./budget";
import { verifyManagedDecision, type ManagedMode, type ManagedQuestion } from "./managed-decision";
import { builtinPin } from "./skill-market";
import { acpLaunchGate } from "../core/subscription-policy";
import { t } from "../forge/locale";
import { DEFAULT_ADAPTERS } from "./acp";
import { keyVaultOn, planKeyVault, type KeyVault } from "./key-vault";
import { leadsTo, placeBudget, startsIn } from "./real-place";
import { isApprovalAuthority, isWorkerEngine, runWorkerTurn, type ApprovalPolicy, type AskAnswer, type Hide, type PermissionRequest, type PendingCommand, type WorkerEngine, type WorkerEvent, type WorkerTurn } from "./acp";
import type { TaskRunResult } from "./tasks";
import { PROGRAM_ENDED } from "./runs";
import { USER_STOP_NOTE } from "./goal-spend";
import type { RunnerDeps } from "./runner";
import type { CompanyMemory } from "./memory";
import type { SkillRegistry } from "./skills";

/** One approval request as the observers (phone relay, receipts) see it. */
export interface ApprovalInfo {
  id: string; companyId: string; agentId: string; agentName: string; tool: string; title: string; paths: string[];
  /** sha256 of the exact request (tool, title, paths, tool call id): what a decision is bound to. */
  actionHash: string; workdir: string | null;
  /** What the agent reported about the change and the tests (BRA-236): display data, never part of `actionHash`. */
  summary?: import("./approval-summary").ApprovalSummary;
}
export type ApprovalStatus = "allowed" | "rejected" | "expired";
export interface ApprovalObserver {
  onRequest?(info: ApprovalInfo): void;
  /** `by`: "local", "phone:<session>", "org:<person>", "stop"; nobody decided: "changed" (asked again under a new id), "unknown" (a place or the employee can no longer be found: nothing is asked), "agent" (the agent ended or changed the call itself), "end" (the daemon ends). */
  onSettled?(info: ApprovalInfo, status: ApprovalStatus, by: string): void;
}

/** The hash a decision is bound to: tool, title, paths and the agent's own tool call id. */
export function approvalActionHash(req: PermissionRequest): string {
  return createHash("sha256").update(JSON.stringify([req.tool, req.title, req.paths, req.id])).digest("hex");
}

/**
 * Approvals for CLI employees (plan 3.1). A permission the policy cannot settle becomes a
 * pending approval: stored, announced (event + notification), and waited on until the user
 * decides in the panel, the phone or `braavo company approve`. There is no time limit: the
 * question lives as long as this process, and its end closes it with neither a yes nor a no
 * (`end`; what a crash left behind is closed as expired at start).
 *
 * Because a yes may come hours later, what it was for is looked at again before it acts
 * (`whatItIsFor`). If that is another thing now, the question is asked again under a new id.
 *
 * BRA-228: a decision is bound to ONE pending request (the waiter closure), settles once
 * (`status = 'pending'` guard) and leaves a receipt (who, what, when): the row's
 * `decided_by`/`decided_at`/`action_hash` plus an `approval-decided` activity line.
 */
export class ApprovalCenter {
  private waiters = new Map<string, {
    settle: (d: "allow" | "reject", by: "user" | "stop", source: string) => void;
    /** What the yes would be for, as it was when the question was asked, and how to ask once more. */
    was: string | null; now: () => string | null; again: () => string | null;
    callId: string;
    command?: PendingCommand;
    /** ENT-11: only on a managed computer: what the organization has to sign. */
    question?: ManagedQuestion;
  }>();
  private pending = new Map<string, ApprovalInfo>();
  /** Questions that were asked again because something changed: old id → new id. */
  private renewed = new Map<string, string>();
  private ended = false;
  // The unclipped command never enters SQLite, the observer payload or the phone relay.
  pendingCommand(id: string): PendingCommand | undefined { return this.waiters.get(id)?.command; }
  private observers: ApprovalObserver[] = [];

  constructor(
    private readonly store: DaemonStore,
    private readonly o: { onRequest?: (approvalId: string, companyId: string) => void; notify?: (title: string, body: string) => void;
      /** ENT-11: a managed computer; `registryKey` is the key a signed yes has to verify with (default: the one built in). */
      managed?: ManagedMode | null; registryKey?: () => string } = {},
  ) {
    this.store.db.prepare("UPDATE approval SET status = 'expired', decided_at = ?, decided_by = 'restart' WHERE status = 'pending'").run(new Date().toISOString());
  }

  /** ENT-11: on a managed computer a person here, or on the phone, can only say no. */
  get managed(): boolean { return !!this.o.managed; }
  managedQuestion(id: string): ManagedQuestion | undefined { return this.waiters.get(id)?.question; }

  /** Watch requests and decisions (the phone relay mirrors them). A failing observer never affects a decision. */
  observe(observer: ApprovalObserver): () => void {
    this.observers.push(observer);
    return () => { this.observers = this.observers.filter(x => x !== observer); };
  }

  /** Stored status of an approval (`pending`, `allowed`, `rejected`, `expired`), if it exists. */
  status(id: string): string | undefined { return this.store.getApproval(id)?.status; }

  /**
   * DGR-04: is this request really the one this daemon stored for a live agent of the same company? The
   * observer copy must equal the stored pending row (agent, company, tool, title, paths, action hash) and the
   * agent must still exist in that company. Anything else (a forged, stale or mixed-up request) is not
   * a source the phone may be asked about.
   */
  sourceVerified(info: ApprovalInfo): boolean {
    try {
      const row = this.store.getApproval(info.id);
      const agent = this.store.getAgent(info.agentId);
      if (!row || !agent || !this.pending.has(info.id) || row.status !== "pending") return false;
      if (row.agent_id !== info.agentId || row.company_id !== info.companyId || agent.company_id !== info.companyId) return false;
      // The store clips these on insert (title 300, tool 40, 20 paths): compare against the same clipped form.
      // A clip can split a surrogate pair; the database stores it well-formed, so compare well-formed forms.
      const wf = (s: string) => (s as string & { toWellFormed(): string }).toWellFormed();
      if (row.tool !== wf(info.tool.slice(0, 40)) || row.title !== wf(info.title.slice(0, 300)) || row.paths !== JSON.stringify(info.paths.slice(0, 20))) return false;
      // Display and classification inputs must also be the stored ones (folder from the agent row, summary from the row).
      if (info.agentName !== agent.name || info.workdir !== realFolder(agent.workdir)) return false;
      if ((info.summary ? JSON.stringify(info.summary) : null) !== row.summary) return false;
      return !!row.action_hash && row.action_hash === info.actionHash;
    } catch { return false; }
  }

  /** Still waiting for an answer in this daemon run. */
  isPending(id: string): boolean { return this.pending.has(id); }

  /** Every question that waits now (the phone relay shows them again on a new session). */
  waiting(): ApprovalInfo[] { return [...this.pending.values()]; }

  /** The question that took this one's place because what it asked about had changed. */
  renewedAs(id: string): string | undefined {
    let next = this.renewed.get(id);
    while (next && this.renewed.has(next)) next = this.renewed.get(next);
    return next;
  }

  private settle(id: string, status: ApprovalStatus, by: string): void {
    const info = this.pending.get(id);
    this.pending.delete(id);
    if (!info) return;
    // BRA-350: an unreadable request (a title that cannot be read) must never stop the decision from reaching its waiter and the observers.
    try { this.store.activity({ companyId: info.companyId, actor: info.agentId, verb: "approval-decided", objectType: "approval", objectId: id, summary: `${info.agentName}: ${info.tool} · ${info.title} → ${status} (${by})`.slice(0, 200) }); } catch { /* only the activity line is lost */ }
    for (const ob of this.observers) { try { ob.onSettled?.(info, status, by); } catch { /* an observer must not change a decision */ } }
  }

  ask(agent: AgentRow, taskId: string | null, req: PermissionRequest, localCommand?: PendingCommand, wholeRequest?: string): Promise<AskAnswer> {
    let resolve!: (a: AskAnswer) => void;
    const answer = new Promise<AskAnswer>(r => { resolve = r; });
    this.open({ ...agent, workdir: realFolder(agent.workdir) }, taskId, req, localCommand, wholeRequest, resolve);
    return answer;
  }

  /** One question. The same `resolve` goes along when it has to be asked again. Returns its id, or null after a Stop. */
  private open(agent: AgentRow, taskId: string | null, req: PermissionRequest, localCommand: PendingCommand | undefined, wholeRequest: string | undefined, resolve: (a: AskAnswer) => void): string | null {
    // BRA-231: after a Stop nothing may ask a person (or the phone) for anything: refuse at once, leave no pending row.
    if (this.ended || this.store.stoppedAt()) { resolve({ decision: "reject", by: "stop", source: "stop" }); return null; }
    const actionHash = approvalActionHash(req);
    let summaryJson: string | null = null;
    try { summaryJson = req.summary ? JSON.stringify(req.summary) : null; } catch { /* only information: asked without it */ }
    const id = this.store.createApproval({ companyId: agent.company_id, agentId: agent.id, taskId, title: req.title, tool: req.tool, paths: req.paths, actionHash, summary: summaryJson });
    const info: ApprovalInfo = { id, companyId: agent.company_id, agentId: agent.id, agentName: agent.name, tool: req.tool, title: req.title, paths: req.paths, actionHash, workdir: agent.workdir, ...(summaryJson ? { summary: req.summary } : {}) };
    try {
      this.store.activity({ companyId: agent.company_id, actor: agent.id, verb: "approval-requested", objectType: "approval", objectId: id, summary: `${agent.name}: ${req.tool} · ${req.title}`.slice(0, 200) });
    } catch (err) {
      // No waiter can answer this request. Never leave a live preview behind.
      this.store.decideApproval(id, "expired", "request-error");
      throw err;
    }
    this.pending.set(id, info);
    // The waiter exists before anyone hears of the approval, so even an instant answer lands.
    const command = req.tool === "execute" ? localCommand : undefined;
    const now = () => whatItIsFor(this.store.getAgent(agent.id), req, agent.workdir);
    this.waiters.set(id, {
      callId: req.id,
      command: Array.isArray(command) ? Object.freeze([...command]) : command,
      ...(this.o.managed ? { question: {
        id, organization: this.o.managed.organization, challenge: randomBytes(32).toString("base64url"),
        action: { companyId: agent.company_id, agentId: agent.id, agentName: agent.name, workdir: agent.workdir, callId: req.id, tool: req.tool, title: req.title, paths: [...req.paths], command: Array.isArray(command) ? [...command] : command ?? null, request: wholeRequest ?? null },
      } } : {}),
      was: now(), now,
      // The running agent still works in the folder it was started in, whatever the employee's row says now.
      again: () => this.open({ ...(this.store.getAgent(agent.id) ?? agent), workdir: agent.workdir }, taskId, req, localCommand, wholeRequest, resolve),
      settle: (d, by, source) => resolve({ decision: d, by, source, approvalId: id }),
    });
    try { this.o.notify?.(`${agent.name} asks for approval`, `${req.tool}: ${req.title}`.slice(0, 200)); } catch { /* best effort */ }
    for (const ob of this.observers) { try { ob.onRequest?.(info); } catch { /* best effort */ } }
    try { this.o.onRequest?.(id, agent.company_id); } catch { /* notification only */ }
    return id;
  }

  /**
   * Before a yes acts: is it still for what the person read? If not, this question closes undecided and the same
   * request is asked again, with the same waiting agent. Without an employee, or with a place that
   * is not known, there is nothing to say yes to.
   */
  private askAgainIfChanged(id: string): boolean {
    const w = this.waiters.get(id);
    if (!w) return false;
    const now = w.now();
    if (now !== null && now === w.was) return false;
    const by = now === null ? "unknown" : "changed";
    if (!this.store.decideApproval(id, "expired", by)) return false;
    this.waiters.delete(id);
    this.settle(id, "expired", by);
    let next: string | null = null;
    try { next = now === null ? null : w.again(); } catch { /* it could not be asked again: the agent hears no below */ }
    if (next) this.renewed.set(id, next); else w.settle("reject", "stop", "stop");
    return true;
  }

  /**
   * The user's answer; false when the approval is unknown or already settled. ENT-11: `by` must be a
   * recognised authority (this computer, or one paired phone session); any other source is refused
   * before anything is stored, so it can neither allow nor close the request.
   */
  decide(id: string, decision: "allow" | "reject", by = "local"): boolean {
    if (!isApprovalAuthority(by) || (decision !== "allow" && decision !== "reject")) return false;
    if (decision === "allow" && this.managed) return false; // only decideSigned
    return this.close(id, decision, by);
  }

  /** ENT-11: the organization's signed yes to this very question. The only allow on a managed computer; false otherwise. */
  decideSigned(id: string, proof: unknown): boolean {
    const question = this.managedQuestion(id);
    const by = question && verifyManagedDecision(question, proof, (this.o.registryKey ?? builtinPin)());
    return !!by && this.close(id, "allow", by);
  }

  private close(id: string, decision: "allow" | "reject", by: string): boolean {
    if (decision === "allow" && this.askAgainIfChanged(id)) return false; // nothing was approved; `renewedAs` names the new question
    const status = decision === "allow" ? "allowed" : "rejected";
    if (!this.store.decideApproval(id, status, by)) return false;
    const w = this.waiters.get(id);
    this.waiters.delete(id);
    this.settle(id, status, by);
    w?.settle(decision, "user", by);
    return true;
  }

  /**
   * Hard Stop (BRA-231): every waiting approval (of one task, or all) is rejected, decided_by `stop`, and its waiter
   * hears "reject" at once; a later Allow finds nothing pending. `callId`: just the question for that tool call. `by` "agent": the
   * agent ended or changed the call itself, so nobody decided and it closes as expired. Returns how many were cancelled; a second call returns 0.
   */
  cancelAll(taskId?: string, by = "stop", callId?: string): number {
    let n = 0;
    const status = by === "agent" ? "expired" : "rejected";
    for (const id of [...this.waiters.keys()]) {
      if (callId !== undefined && this.waiters.get(id)?.callId !== callId) continue;
      if (taskId !== undefined && this.store.getApproval(id)?.task_id !== taskId) continue;
      if (!this.store.decideApproval(id, status, by)) continue;
      const w = this.waiters.get(id);
      this.waiters.delete(id);
      this.settle(id, status, by); // the receipt line and the phone's audit line, as for any decision
      w?.settle("reject", "stop", "stop");
      n += 1;
    }
    return n;
  }

  /** This process ends and takes its questions along: nobody said yes, nobody said no. Returns the tasks that waited. */
  end(): string[] {
    this.ended = true; // and nothing is asked any more
    const tasks = new Set<string>();
    for (const [id, w] of [...this.waiters]) {
      if (!this.store.decideApproval(id, "expired", "end")) continue;
      const task = this.store.getApproval(id)?.task_id;
      if (task) tasks.add(task);
      this.waiters.delete(id);
      this.settle(id, "expired", "end");
      w.settle("reject", "stop", "stop");
    }
    return [...tasks];
  }
}

/** Where an employee with this folder works. One that is not known stays as it is: `whatItIsFor` finds no place in it. */
const realFolder = (workdir: string | null) => workdir && (startsIn(workdir) ?? workdir);

/** Kinds that change the files they name: there, a file that somebody else changed meanwhile is another thing. */
const CHANGES_FILES = new Set(["edit", "delete", "move"]);

/**
 * What a yes would be for: the employee (company, program, folder, rule, paused or not) and where each named path
 * really leads; for a change also the state of the file it names. null: nothing
 * a yes could be for, because the employee is gone or a place is not known (`leadsTo`): its name alone says nothing about where it leads.
 */
function whatItIsFor(agent: AgentRow | undefined, req: PermissionRequest, workdir: string | null): string | null {
  if (!agent) return null;
  const budget = placeBudget();
  const places = req.paths.map(p => {
    if (typeof p !== "string") return ["unreadable"];
    return leadsTo(workdir ?? ".", p, budget)?.flatMap(real => {
      if (!CHANGES_FILES.has(req.tool)) return [real];
      try { const s = statSync(real); return [real, s.isFile() ? `${s.ino}:${s.size}:${s.mtimeMs}` : "folder"]; } catch { return [real, "none"]; }
    });
  });
  if (places.includes(undefined)) return null;
  return JSON.stringify([agent.company_id, agent.engine, agent.workdir, agent.approval_policy, agent.status === "paused", places]);
}

/**
 * Task origins where a person typed the task themselves on their own computer (CLI/panel task, chat), so the
 * employee's `edits` policy may apply. An ALLOW-list (BRA-247, default-reject): a task from anywhere else —
 * a trigger (outside text: feed item, page change, issue), a routine, the phone, a relay, an MCP client, a goal
 * (its step instruction is written by a model and can carry web content read unprompted in an earlier step) or a
 * future origin nobody has thought of yet — never gets automatic edits and always asks.
 */
export const EDIT_TRUSTED_ORIGINS: ReadonlySet<string> = new Set(["manual", "chat"]);

/**
 * The policy a worker turn really runs with: `edits` is honoured only for a trusted task origin, else lowered to `ask`.
 * BRA-262: also lowered when the memory snapshot the run starts with holds a note that was not written by the user
 * (`untrustedContext`): a task the user typed themselves is no longer "theirs" once the text it is read with came
 * from MCP, a goal, the relay or a model.
 * ENT-11: and always on a managed computer, where an edit needs the organization's signed yes.
 */
export function effectivePolicy(origin: string | null | undefined, policy: string | null | undefined, untrustedContext = false, managed = false): ApprovalPolicy {
  const p = (policy === "edits" || policy === "readonly" || policy === "ask") ? policy : "ask";
  return p === "edits" && (managed || untrustedContext || !(typeof origin === "string" && EDIT_TRUSTED_ORIGINS.has(origin))) ? "ask" : p;
}

export interface WorkerDeps extends RunnerDeps {
  adapters: Record<WorkerEngine, import("./acp").Adapter>;
  approvals: ApprovalCenter;
  /** Memory snapshot and skills, as the native runner gives them (optional). What it shortens goes through `hide` first. */
  context?: (agent: AgentRow, task: TaskRow, hide: Hide) => Promise<string> | string;
  turn?: typeof runWorkerTurn;
  timeoutMs?: number;
  /** Escalation timing after a Stop (tests shorten it); see `WorkerTurn.stopGraceMs`. */
  stopGraceMs?: { term: number; kill: number };
  onEvent?: (taskId: string, event: WorkerEvent) => void;
  /** MAL-10: the daemon's environment, read only for the subscription gate (default process.env); the agent gets its part of it (worker-env.ts). */
  env?: Readonly<Record<string, string | undefined>>;
  /** MAL-10: the launchers the subscription verdicts were read for (default DEFAULT_ADAPTERS; tests inject a fake). */
  verifiedAdapters?: Record<WorkerEngine, import("./acp").Adapter>;
}

/** The context of a CLI employee: the memory snapshot, then the instructions of its skills. */
export const workerContext = (store: DaemonStore, memory: Pick<CompanyMemory, "snapshot">, skills: Pick<SkillRegistry, "promptFor">): NonNullable<WorkerDeps["context"]> =>
  (agent, _task, hide) => [memory.snapshot(agent.id, hide), skills.promptFor(store.agentSkills(agent.id), hide)].filter(Boolean).join("\n\n");

const MAX_RESULT = 20_000;

/** A task for a CLI employee: one ACP prompt in its working folder, events recorded as they come. */
export async function runWorkerTask(store: DaemonStore, asGiven: TaskRow, agent: AgentRow, deps: WorkerDeps, now: () => string = () => new Date().toISOString()): Promise<TaskRunResult> {
  const wait = (note: string): TaskRunResult => { store.updateTask(asGiven.id, { note }); return { outcome: "waiting", note }; };
  if (!isWorkerEngine(agent.engine)) return wait(`unknown engine ${agent.engine}`);
  if (!agent.workdir) return wait(`${agent.name} needs a working folder (braavo company set ${agent.name} --workdir <path>)`);
  const blocked = budgetBlock(store, asGiven.company_id, agent.id, now());
  if (blocked) return wait(blocked);
  // MAL-10: a subscription is used only where the provider's terms permit it; else the customer's own key is required.
  // The daemon reads its own environment: a key set later in a shell is seen only after a daemon restart from it.
  const source = deps.env ?? process.env;
  // ONY-08, OFF: the program gets a placeholder, and the daemon puts the key in when a call leaves (key-vault.ts).
  const plan = keyVaultOn(source) ? planKeyVault(agent.engine, source, provider => deps.keys.get(provider)) : undefined;
  const gate = acpLaunchGate(agent.engine, deps.adapters[agent.engine], deps.verifiedAdapters ?? DEFAULT_ADAPTERS, plan?.env ?? source);
  if (!gate.ok && gate.unavailable) return wait(gate.message);
  if (!gate.ok) return wait(`${gate.message} ${t("The daemon must see the variable in its own environment (restart it after setting it).")}${plan?.takesSaved ? ` ${t("With the key vault on, a key saved with `braavo keys add {0}` works too.", agent.engine === "gemini" ? "google" : "anthropic")}` : ""}`);
  if (plan && !plan.ok) return wait(plan.message);

  // The one door of this run: what it stores, remembers, announces or gives to the program goes through `hide` first and is
  // cut afterwards. The person's own text stays as they wrote it in one place, the task itself.
  const hide: Hide = plan?.hiding.hide ?? (value => value);
  /** A text that may have been shortened when it was stored. */
  const ended = (text: string) => {
    const pieces = plan?.hiding.pieces();
    return pieces ? pieces.next(text) + pieces.end() : text;
  };
  const task = hide({ ...asGiven, title: ended(asGiven.title), body: ended(asGiven.body) });
  const save = (patch: Parameters<DaemonStore["updateTask"]>[1]) => store.updateTask(task.id, hide(patch));
  const activity = (verb: string, summary: string) => store.activity({ companyId: task.company_id, actor: agent.id, verb, objectType: "task", objectId: task.id, summary: hide(summary).slice(0, 200) });

  const runId = `tr_${randomUUID()}`;
  if (!store.claimTask(task.id, runId)) return { outcome: "skipped", note: "already claimed" };
  store.setAgentStatus(agent.id, "running");
  const run = deps.runs?.register("worker", task.id); // Hard Stop: aborted by Stop, already aborted if the gate closed meanwhile
  // Who closes a question that is still open: a Stop, or the agent that no longer waits for it.
  const closedBy = () => (run?.signal.aborted ? "stop" : "agent");
  const stoppedResult = (): TaskRunResult => {
    const note = run?.signal.reason === PROGRAM_ENDED ? t("Braavo was closed while this waited for an answer. Nobody decided.") : USER_STOP_NOTE;
    deps.approvals.cancelAll(task.id); // nothing of this run stays waiting for a person
    save({ status: "CANCELLED", note, endedAt: now(), lockedByRunId: null });
    activity("task-stopped", task.title.slice(0, 120));
    return { outcome: "stopped", note };
  };
  const adapter = deps.adapters[agent.engine];
  let prompt = task.body ? `${task.title}\n\n${task.body}` : task.title;
  try {
    const context = (await deps.context?.(agent, task, hide))?.trim();
    if (context) prompt = `${context}\n\n---\n\nTask: ${prompt}`;
  } catch { /* context is optional */ }
  // BRA-262: only a task that would auto-edit needs the check. If it cannot be made, the answer is "not trusted".
  let policy = effectivePolicy(task.origin, agent.approval_policy, false, deps.approvals.managed);
  if (policy === "edits" && deps.memory) {
    let why: string | null = null;
    try { const t = deps.memory.snapshotTrust(agent.id); if (!t.trusted) why = `memory notes not written by you: ${t.untrusted.join(", ")}`; } catch { why = "memory trust could not be checked"; }
    if (why) {
      policy = effectivePolicy(task.origin, agent.approval_policy, true);
      activity("edits-lowered", `${agent.name}: edits ask first (${why})`);
    }
  }
  let message = "";
  let vault: KeyVault | undefined;
  const closeVault = () => vault?.close(); // a Stop ends the calls that run, not only the program
  const record = (event: WorkerEvent) => {
    // Message chunks are joined into one "message" event at the end, and hidden there; the rest are kept as they come.
    if (event.kind === "message") { message += event.text; return; }
    const e = hide(event);
    store.addTaskEvent(task.id, e.kind, e);
    deps.onEvent?.(task.id, e);
  };
  try {
    vault = await plan?.open();
    run?.signal.addEventListener("abort", closeVault, { once: true });
    store.beginTaskDispatch(task.id, runId);
    const answer = await (deps.turn ?? runWorkerTurn)({
      ...(plan && vault ? { env: vault.env, hiding: plan.hiding } : {}),
      engine: agent.engine, command: adapter.command, args: adapter.args, cwd: agent.workdir, prompt: hide(prompt), onEvent: record,
      policy, managed: deps.approvals.managed,
      onPromptClosed: () => { deps.approvals.cancelAll(task.id, closedBy()); },
      onQuestionVoid: callId => { deps.approvals.cancelAll(task.id, "agent", callId); },
      ask: (req, command, wholeRequest, folder) => deps.approvals.ask(folder ? { ...agent, workdir: folder } : agent, task.id, req, command, wholeRequest),
      timeoutMs: deps.timeoutMs,
      signal: run?.signal, stopGraceMs: deps.stopGraceMs,
    } satisfies WorkerTurn);
    const result = hide(answer);
    message = hide(message);
    if (result.stopReason === "stopped" || run?.signal.aborted) return stoppedResult();
    if (message.trim()) store.addTaskEvent(task.id, "message", { kind: "message", text: message.trim().slice(0, 8_000) });
    // The external program determines billing. The daemon records an unpriced call.
    store.recordCost({ companyId: task.company_id, agentId: agent.id, runId, provider: `ACP:${agent.engine}`, model: agent.engine, inputTokens: 0, outputTokens: 0 });
    const text = (result.text || message).trim();
    const done = !result.error && result.stopReason !== "refusal" && result.stopReason !== "cancelled" && text.length > 0;
    const note = result.error ?? (done ? (result.stopReason === "max_tokens" ? "answer cut at the token limit" : null) : `stopped: ${result.stopReason}`);
    if (done) store.completeTaskDispatch(task.id, runId);
    save({ status: done ? "DONE" : "FAILED", result: text ? text.slice(0, MAX_RESULT) : null, note, endedAt: now(), lockedByRunId: null });
    activity(done ? "task-done" : "task-failed", task.title.slice(0, 120));
    if (done) {
      deps.memory?.journal(agent.id, task.title, text, now());
      try { deps.notify?.(`${agent.name}: task done`, task.title.slice(0, 120)); } catch { /* best effort */ }
    }
    return done ? { outcome: "done" } : { outcome: "failed", note: note ?? undefined };
  } catch (error) {
    if (run?.signal.aborted) return stoppedResult();
    const note = hide(error instanceof Error ? error.message : String(error)).slice(0, 300);
    save({ status: "FAILED", note, endedAt: now(), lockedByRunId: null });
    return { outcome: "failed", note };
  } finally {
    run?.signal.removeEventListener("abort", closeVault);
    closeVault();
    run?.end();
    // A disconnected agent may leave a question unanswered. Never carry it into a retry.
    deps.approvals.cancelAll(task.id, closedBy());
    if (store.getAgent(agent.id)?.status === "running") store.setAgentStatus(agent.id, "idle");
  }
}
