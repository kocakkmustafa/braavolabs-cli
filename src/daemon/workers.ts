import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AgentRow, DaemonStore, TaskRow } from "./store";
import { budgetBlock } from "./budget";
import { verifyManagedDecision, type ManagedMode, type ManagedQuestion } from "./managed-decision";
import { builtinPin } from "./skill-market";
import { acpLaunchGate } from "../core/subscription-policy";
import { t } from "../forge/locale";
import { DEFAULT_ADAPTERS } from "./acp";
import { isApprovalAuthority, isWorkerEngine, runWorkerTurn, type ApprovalPolicy, type AskAnswer, type PermissionRequest, type PendingCommand, type WorkerEngine, type WorkerEvent, type WorkerTurn } from "./acp";
import type { TaskRunResult } from "./tasks";
import type { RunnerDeps } from "./runner";

/** One approval request as the observers (phone relay, receipts) see it. */
export interface ApprovalInfo {
  id: string; companyId: string; agentId: string; agentName: string; tool: string; title: string; paths: string[];
  /** sha256 of the exact request (tool, title, paths, tool call id): what a decision is bound to. */
  actionHash: string; timeoutMs: number; workdir: string | null;
  /** What the agent reported about the change and the tests (BRA-236): display data, never part of `actionHash`. */
  summary?: import("./approval-summary").ApprovalSummary;
}
export type ApprovalStatus = "allowed" | "rejected" | "expired";
export interface ApprovalObserver {
  onRequest?(info: ApprovalInfo): void;
  /** `by`: "local", "phone:<session>", "timeout". */
  onSettled?(info: ApprovalInfo, status: ApprovalStatus, by: string): void;
}

/** The hash a decision is bound to: tool, title, paths and the agent's own tool call id. */
export function approvalActionHash(req: PermissionRequest): string {
  return createHash("sha256").update(JSON.stringify([req.tool, req.title, req.paths, req.id])).digest("hex");
}

/**
 * Approvals for CLI employees (plan 3.1). A permission the policy cannot settle becomes a
 * pending approval: stored, announced (event + notification), and waited on until the user
 * decides in the panel, the phone or `braavo company approve`, or until it times out to a
 * reject. Pending approvals from before a daemon restart can no longer be answered, so
 * they are closed as expired at start.
 *
 * BRA-228: a decision is bound to ONE pending request (the waiter closure), settles once
 * (`status = 'pending'` guard) and leaves a receipt (who, what, when): the row's
 * `decided_by`/`decided_at`/`action_hash` plus an `approval-decided` activity line.
 */
export class ApprovalCenter {
  private waiters = new Map<string, {
    settle: (d: "allow" | "reject", by: "user" | "timeout" | "stop", source: string) => void;
    command?: PendingCommand;
    /** ENT-11: only on a managed computer: what the organization has to sign. */
    question?: ManagedQuestion;
  }>();
  private pending = new Map<string, ApprovalInfo>();
  // The unclipped command never enters SQLite, the observer payload or the phone relay.
  pendingCommand(id: string): PendingCommand | undefined { return this.waiters.get(id)?.command; }
  private observers: ApprovalObserver[] = [];

  constructor(
    private readonly store: DaemonStore,
    private readonly o: { timeoutMs?: number; onRequest?: (approvalId: string, companyId: string) => void; notify?: (title: string, body: string) => void;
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
      if (info.agentName !== agent.name || info.workdir !== agent.workdir) return false;
      if ((info.summary ? JSON.stringify(info.summary) : null) !== row.summary) return false;
      return !!row.action_hash && row.action_hash === info.actionHash;
    } catch { return false; }
  }

  /** Still waiting for an answer in this daemon run. */
  isPending(id: string): boolean { return this.pending.has(id); }

  private settle(id: string, status: ApprovalStatus, by: string): void {
    const info = this.pending.get(id);
    this.pending.delete(id);
    if (!info) return;
    // BRA-350: an unreadable request (a title that cannot be read) must never stop the decision from reaching its waiter and the observers.
    try { this.store.activity({ companyId: info.companyId, actor: info.agentId, verb: "approval-decided", objectType: "approval", objectId: id, summary: `${info.agentName}: ${info.tool} · ${info.title} → ${status} (${by})`.slice(0, 200) }); } catch { /* only the activity line is lost */ }
    for (const ob of this.observers) { try { ob.onSettled?.(info, status, by); } catch { /* an observer must not change a decision */ } }
  }

  ask(agent: AgentRow, taskId: string | null, req: PermissionRequest, localCommand?: PendingCommand, wholeRequest?: string): Promise<AskAnswer> {
    // BRA-231: after a Stop nothing may ask a person (or the phone) for anything: refuse at once, leave no pending row.
    if (this.store.stoppedAt()) return Promise.resolve({ decision: "reject", by: "stop", source: "stop" });
    const actionHash = approvalActionHash(req);
    let summaryJson: string | null = null;
    try { summaryJson = req.summary ? JSON.stringify(req.summary) : null; } catch { /* only information: asked without it */ }
    const id = this.store.createApproval({ companyId: agent.company_id, agentId: agent.id, taskId, title: req.title, tool: req.tool, paths: req.paths, actionHash, summary: summaryJson });
    const timeoutMs = this.o.timeoutMs ?? 10 * 60_000;
    const info: ApprovalInfo = { id, companyId: agent.company_id, agentId: agent.id, agentName: agent.name, tool: req.tool, title: req.title, paths: req.paths, actionHash, timeoutMs, workdir: agent.workdir, ...(summaryJson ? { summary: req.summary } : {}) };
    try {
      this.store.activity({ companyId: agent.company_id, actor: agent.id, verb: "approval-requested", objectType: "approval", objectId: id, summary: `${agent.name}: ${req.tool} · ${req.title}`.slice(0, 200) });
    } catch (err) {
      // No waiter can answer this request. Never leave a live preview behind.
      this.store.decideApproval(id, "expired", "request-error");
      throw err;
    }
    this.pending.set(id, info);
    // The waiter exists before anyone hears of the approval, so even an instant answer lands.
    const answer = new Promise<AskAnswer>(resolve => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        if (this.store.decideApproval(id, "expired", "timeout")) { this.settle(id, "expired", "timeout"); resolve({ decision: "reject", by: "timeout", source: "timeout", approvalId: id }); }
      }, timeoutMs);
      timer.unref?.();
      const command = req.tool === "execute" ? localCommand : undefined;
      this.waiters.set(id, {
        command: Array.isArray(command) ? Object.freeze([...command]) : command,
        ...(this.o.managed ? { question: {
          id, organization: this.o.managed.organization, challenge: randomBytes(32).toString("base64url"),
          action: { companyId: agent.company_id, agentId: agent.id, agentName: agent.name, workdir: agent.workdir, callId: req.id, tool: req.tool, title: req.title, paths: [...req.paths], command: Array.isArray(command) ? [...command] : command ?? null, request: wholeRequest ?? null },
        } } : {}),
        settle: (d, by, source) => { clearTimeout(timer); resolve({ decision: d, by, source, approvalId: id }); },
      });
    });
    try { this.o.notify?.(`${agent.name} asks for approval`, `${req.tool}: ${req.title}`.slice(0, 200)); } catch { /* best effort */ }
    for (const ob of this.observers) { try { ob.onRequest?.(info); } catch { /* best effort */ } }
    try { this.o.onRequest?.(id, agent.company_id); } catch { /* notification only */ }
    return answer;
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
   * hears "reject" at once; a later Allow finds nothing pending. `callId` (managed only): just the question for that tool call. Returns how many were cancelled; a second call returns 0.
   */
  cancelAll(taskId?: string, by = "stop", callId?: string): number {
    let n = 0;
    for (const id of [...this.waiters.keys()]) {
      if (callId !== undefined && this.waiters.get(id)?.question?.action.callId !== callId) continue;
      if (taskId !== undefined && this.store.getApproval(id)?.task_id !== taskId) continue;
      if (!this.store.decideApproval(id, "rejected", by)) continue;
      const w = this.waiters.get(id);
      this.waiters.delete(id);
      this.settle(id, "rejected", by); // the receipt line and the phone's "rejected" audit line, as for any decision
      w?.settle("reject", "stop", "stop");
      n += 1;
    }
    return n;
  }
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
  /** Memory snapshot and skills, as the native runner gives them (optional). */
  context?: (agent: AgentRow, task: TaskRow) => Promise<string> | string;
  turn?: typeof runWorkerTurn;
  timeoutMs?: number;
  /** Escalation timing after a Stop (tests shorten it); see `WorkerTurn.stopGraceMs`. */
  stopGraceMs?: { term: number; kill: number };
  onEvent?: (taskId: string, event: WorkerEvent) => void;
  /** MAL-10: the environment the agent inherits, read only for the subscription gate (default process.env). */
  env?: Readonly<Record<string, string | undefined>>;
  /** MAL-10: the launchers the subscription verdicts were read for (default DEFAULT_ADAPTERS; tests inject a fake). */
  verifiedAdapters?: Record<WorkerEngine, import("./acp").Adapter>;
}

const MAX_RESULT = 20_000;

/** A task for a CLI employee: one ACP prompt in its working folder, events recorded as they come. */
export async function runWorkerTask(store: DaemonStore, task: TaskRow, agent: AgentRow, deps: WorkerDeps, now: () => string = () => new Date().toISOString()): Promise<TaskRunResult> {
  const wait = (note: string): TaskRunResult => { store.updateTask(task.id, { note }); return { outcome: "waiting", note }; };
  if (!isWorkerEngine(agent.engine)) return wait(`unknown engine ${agent.engine}`);
  if (!agent.workdir) return wait(`${agent.name} needs a working folder (braavo company set ${agent.name} --workdir <path>)`);
  const blocked = budgetBlock(store, task.company_id, agent.id, now());
  if (blocked) return wait(blocked);
  // MAL-10: a subscription is used only where the provider's terms permit it; else the customer's own key is required.
  // The daemon reads its own environment: a key set later in a shell is seen only after a daemon restart from it.
  const gate = acpLaunchGate(agent.engine, deps.adapters[agent.engine], deps.verifiedAdapters ?? DEFAULT_ADAPTERS, deps.env ?? process.env);
  if (!gate.ok && gate.unavailable) return wait(gate.message);
  if (!gate.ok) return wait(`${gate.message} ${t("The daemon must see the variable in its own environment (restart it after setting it).")}`);

  const runId = `tr_${randomUUID()}`;
  if (!store.claimTask(task.id, runId)) return { outcome: "skipped", note: "already claimed" };
  store.setAgentStatus(agent.id, "running");
  const run = deps.runs?.register("worker", task.id); // Hard Stop: aborted by Stop, already aborted if the gate closed meanwhile
  const stoppedResult = (note = "stopped by user"): TaskRunResult => {
    deps.approvals.cancelAll(task.id); // nothing of this run stays waiting for a person
    store.updateTask(task.id, { status: "CANCELLED", note, endedAt: now(), lockedByRunId: null });
    store.activity({ companyId: task.company_id, actor: agent.id, verb: "task-stopped", objectType: "task", objectId: task.id, summary: task.title.slice(0, 120) });
    return { outcome: "stopped", note };
  };
  const adapter = deps.adapters[agent.engine];
  let prompt = task.body ? `${task.title}\n\n${task.body}` : task.title;
  try {
    const context = (await deps.context?.(agent, task))?.trim();
    if (context) prompt = `${context}\n\n---\n\nTask: ${prompt}`;
  } catch { /* context is optional */ }
  // BRA-262: only a task that would auto-edit needs the check. If it cannot be made, the answer is "not trusted".
  let policy = effectivePolicy(task.origin, agent.approval_policy, false, deps.approvals.managed);
  if (policy === "edits" && deps.memory) {
    let why: string | null = null;
    try { const t = deps.memory.snapshotTrust(agent.id); if (!t.trusted) why = `memory notes not written by you: ${t.untrusted.join(", ")}`; } catch { why = "memory trust could not be checked"; }
    if (why) {
      policy = effectivePolicy(task.origin, agent.approval_policy, true);
      store.activity({ companyId: task.company_id, actor: agent.id, verb: "edits-lowered", objectType: "task", objectId: task.id, summary: `${agent.name}: edits ask first (${why})`.slice(0, 200) });
    }
  }
  let message = "";
  const record = (e: WorkerEvent) => {
    // Message chunks are joined into one "message" event at the end; the rest are kept as they come.
    if (e.kind === "message") { message += e.text; return; }
    store.addTaskEvent(task.id, e.kind, e);
    deps.onEvent?.(task.id, e);
  };
  try {
    store.beginTaskDispatch(task.id, runId);
    const result = await (deps.turn ?? runWorkerTurn)({
      command: adapter.command, args: adapter.args, cwd: agent.workdir, prompt, onEvent: record,
      policy, managed: deps.approvals.managed,
      onPromptClosed: () => { deps.approvals.cancelAll(task.id); },
      onQuestionVoid: callId => { deps.approvals.cancelAll(task.id, undefined, callId); },
      ask: (req, command, wholeRequest) => deps.approvals.ask(agent, task.id, req, command, wholeRequest),
      timeoutMs: deps.timeoutMs,
      signal: run?.signal, stopGraceMs: deps.stopGraceMs,
    } satisfies WorkerTurn);
    if (result.stopReason === "stopped" || run?.signal.aborted) return stoppedResult();
    if (message.trim()) store.addTaskEvent(task.id, "message", { kind: "message", text: message.trim().slice(0, 8_000) });
    // The external program determines billing. The daemon records an unpriced call.
    store.recordCost({ companyId: task.company_id, agentId: agent.id, runId, provider: `ACP:${agent.engine}`, model: agent.engine, inputTokens: 0, outputTokens: 0 });
    const text = (result.text || message).trim();
    const done = !result.error && result.stopReason !== "refusal" && result.stopReason !== "cancelled" && text.length > 0;
    const note = result.error ?? (done ? (result.stopReason === "max_tokens" ? "answer cut at the token limit" : null) : `stopped: ${result.stopReason}`);
    if (done) store.completeTaskDispatch(task.id, runId);
    store.updateTask(task.id, { status: done ? "DONE" : "FAILED", result: text ? text.slice(0, MAX_RESULT) : null, note, endedAt: now(), lockedByRunId: null });
    store.activity({ companyId: task.company_id, actor: agent.id, verb: done ? "task-done" : "task-failed", objectType: "task", objectId: task.id, summary: task.title.slice(0, 120) });
    if (done) {
      deps.memory?.journal(agent.id, task.title, text, now());
      try { deps.notify?.(`${agent.name}: task done`, task.title.slice(0, 120)); } catch { /* best effort */ }
    }
    return done ? { outcome: "done" } : { outcome: "failed", note: note ?? undefined };
  } catch (error) {
    if (run?.signal.aborted) return stoppedResult();
    const note = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    store.updateTask(task.id, { status: "FAILED", note, endedAt: now(), lockedByRunId: null });
    return { outcome: "failed", note };
  } finally {
    run?.end();
    // A disconnected agent may leave a question unanswered. Never carry it into a retry.
    deps.approvals.cancelAll(task.id);
    if (store.getAgent(agent.id)?.status === "running") store.setAgentStatus(agent.id, "idle");
  }
}
