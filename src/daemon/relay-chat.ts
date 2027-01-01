import { randomUUID } from "node:crypto";
import type { DaemonStore } from "./store";
import { ChatError, type ChatService } from "./chat";
import { isAIProvider } from "../core/providers";
import { t } from "../forge/locale";
import type { RelayApprovals } from "./relay-approval";
import type { ReceiptOutcome } from "../forge/relay-protocol";
/**
 * Phone chat over the cloud relay (plan 1.4; docs/DAEMON-CHAT.md §4). The daemon
 * registers one relay session and treats every `steer` as a user turn in its
 * current `source: "relay"` conversation. The relay protocol is unchanged, so this
 * needs no server deploy: answers stream back as `output` chunks, the final
 * answer as `agent-turn`, and `status` brackets each turn.
 *
 * All posts go through one queue so the relay assigns `seq` in the order the
 * text was produced (RelayBridge.emitOutput alone would post chunks in parallel).
 */

export interface RelayChatBridge {
  emitOutput(text: string): Promise<void>;
  emitAgentTurn(summary: string): Promise<void>;
  setStatus(state: "running" | "idle" | "ended"): Promise<void>;
  emitAudit?(summary: string): Promise<void>;
  /** Relay commands v2: the turn this chat is answering. It posts nothing while receipts are off. */
  emitTurn?(turnId: string | null): void;
}

export interface RelayChatOptions {
  /** Model for a new relay conversation: the `mid` suggestion from the user's own keys, if any. */
  defaultModel: () => Promise<{ provider: string; model: string } | undefined>;
  flushMs?: number;
  /** Company commands from the phone (/company, /findings, /run, /pause, /resume); text answer or undefined if not one.
   *  `signal` comes with /run only: a Stop from the phone aborts it. */
  company?: (command: string, arg: string, signal?: AbortSignal) => Promise<string | undefined>;
  /** KOD-02, OFF: `/code` from the phone (docs/phone-code.md). Without it that is an ordinary message. */
  code?: { projects(): string; start(project: string, task: string, out: (text: string) => void, signal: AbortSignal): Promise<string> };
  /** How long a Stop waits for a routine to end before it says that the result is not known yet. */
  stopWaitMs?: number;
  /** How long the end of the program waits for the relay to take the summaries of its coding jobs. */
  lastWordsMs?: number;
  /** Relay commands v2 (BRAAVO_RELAY_RECEIPTS=1): a Stop is answered with its receipt at once, not after the wait above. */
  receipts?: boolean;
}

/** Says once what became of a phone message, for its receipt. */
type Tell = (outcome: ReceiptOutcome) => void;

const SOURCE = "relay";
const MAX_SUMMARY = 4000;
const STOP_WAIT_MS = 10_000;
/** Kept of what a coding job says while the chat answers something else. */
const MAX_HELD = 20_000;
const MAX_LINE = 4_000;
/** How long the end of this program waits for the relay to take the last words of its coding jobs. */
const LAST_WORDS_MS = 3_000;

const summary = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length > MAX_SUMMARY ? `${trimmed.slice(0, MAX_SUMMARY - 1)}…` : trimmed || "(empty answer)";
};

export class RelayChat {
  private bridge?: RelayChatBridge;
  private approvals?: Pick<RelayApprovals, "remote">;
  private queue: Promise<void> = Promise.resolve();
  private current?: string;
  // Reserve synchronously, before discovery can yield to another phone command.
  private turn?: { id: string; cancelled: boolean; sending?: string; ended: Promise<void> };
  // MOB-07: routines this chat started with /run and that have not ended. Only these are stopped by its Stop.
  private readonly runs = new Set<{ ac: AbortController; ended: Promise<void>; stopping: boolean }>();
  /** Whose output the phone read last, so that two coding jobs at once can be told apart. */
  private speaker?: object;
  /** Coding jobs whose summary has not reached the relay yet. */
  private readonly codes = new Set<Promise<void>>();
  private closing = false;
  private hurry!: () => void;
  private readonly hurried = new Promise<void>(resolve => { this.hurry = resolve; });
  private nextModel?: { provider: string; model: string };

  constructor(private readonly chat: ChatService, private readonly store: DaemonStore, private readonly options: RelayChatOptions) {
    this.current = store.latestConversation(SOURCE)?.id;
  }

  attach(bridge: RelayChatBridge): void { this.bridge = bridge; }

  /** BRA-228: phone approvals for CLI employees. Without it a phone approve/reject is refused (nothing is ever approved by default). */
  attachApprovals(approvals: Pick<RelayApprovals, "remote">): void { this.approvals = approvals; }

  /** The relay (re-)registered: say what is true now, so a phone never keeps "running" from before a crash, nor misses a running routine. */
  registered(): void { this.bridge?.emitTurn?.(this.turn?.id ?? null); void this.post(b => b.setStatus(this.turn || this.runs.size ? "running" : "idle")); }

  /**
   * BridgeHandlers for RelayBridge: steer = a turn, kill = stop the turn and the routines started from this chat (never the
   * daemon or a scheduled routine), approve/reject = the mirrored CLI-employee approval.
   */
  handlers() {
    return {
      // Settles when it is known what became of the message, not when it is answered. The bridge looks at it only for a receipt.
      onSteer: (message: string, opts?: { turnId?: string }) => new Promise<ReceiptOutcome | void>(resolve => {
        if (opts?.turnId && opts.turnId !== this.turn?.id) { resolve("refused_stale_turn"); return; }
        void this.onSteer(message, resolve).then(() => resolve(), () => resolve("refused_not_taken")); // the first word counts; none yet: it failed before the message was kept
      }),
      currentTurnId: () => this.turn?.id ?? null,
      onKill: async (): Promise<ReceiptOutcome> => {
        const turn = this.turn;
        if (!turn && !this.runs.size) { await this.reply(t("Not stopped: nothing started from this chat is running.")); return "refused_not_running"; }
        if (turn && !turn.cancelled) {
          turn.cancelled = true;
          if (turn.sending) this.chat.abort(turn.sending);
        }
        const ended = this.stopRuns();
        if (!this.options.receipts) await ended;
        return "signalled";
      },
      onApprove: async (actionId: string) => { await this.decide(actionId, "allow"); },
      onReject: async (actionId: string) => { await this.decide(actionId, "reject"); },
    };
  }

  /** No approvals attached (remote approvals are not on): the phone sees a refusal, never silence. */
  private async decide(actionId: string, decision: "allow" | "reject"): Promise<void> {
    if (this.approvals) { await this.approvals.remote(actionId, decision); return; }
    await this.post(async b => { await b.emitAudit?.(t("Approval refused: unknown or old request.")); });
  }

  private post(fn: (b: RelayChatBridge) => Promise<void>): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) return this.queue;
    this.queue = this.queue.then(() => fn(bridge)).catch(() => { /* a lost mirror frame never breaks the turn */ });
    return this.queue;
  }

  private reply(text: string): Promise<void> {
    this.post(b => b.setStatus("running"));
    return this.finish(text);
  }

  /** The answer of a turn, then idle, unless a routine still runs: the phone offers Stop only while it reads "running". */
  private finish(text: string): Promise<void> {
    const said = this.post(b => b.emitAgentTurn(summary(text)));
    return this.runs.size ? said : this.post(b => b.setStatus("idle"));
  }

  /** /run and /code: "running" from the start, so the phone offers Stop for as long as the routine runs, also after the chat is opened again. */
  private runRoutine(name: string): Promise<void> {
    return this.runWork(signal => this.options.company!("run", name, signal));
  }

  /** /code: what the job says is output, as with an answer. While the chat answers a message it is held back, so that the two never mix. */
  private runCode(project: string, task: string): Promise<void> {
    const told = this.tellCode(project, task).finally(() => { this.codes.delete(told); });
    this.codes.add(told);
    return told;
  }

  /** This program ends: `close` ends the jobs, and the phone still hears how, also in the middle of an answer. */
  async endCode(close: () => Promise<void>): Promise<void> {
    const jobs = [...this.codes];
    this.closing = true;
    this.hurry();
    await close();
    if (!jobs.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled(jobs), new Promise(resolve => { timer = setTimeout(resolve, this.options.lastWordsMs ?? LAST_WORDS_MS); })]);
    clearTimeout(timer);
  }

  private async tellCode(project: string, task: string): Promise<void> {
    const job = {}; let held = "";
    // Whole lines: what the relay hides in a text it can only find when it is not parted.
    const flush = (rest = false) => {
      const upTo = rest || held.length > MAX_LINE ? held.length : held.lastIndexOf("\n") + 1;
      if (!upTo || (this.turn && !this.closing)) return;
      const chunk = (this.speaker === job ? "" : `\n[${project}]\n`) + held.slice(0, upTo);
      held = held.slice(upTo); this.speaker = job;
      this.post(b => b.emitOutput(chunk));
    };
    const timer = setInterval(() => flush(), this.options.flushMs ?? 250);
    try {
      await this.runWork(async signal => {
        const end = await this.options.code!.start(project, task, text => { held = (held + text).slice(-MAX_HELD); }, signal);
        // Its last words come before its summary, and both after an answer that is being given.
        while (held && this.turn && !this.closing) await Promise.race([this.turn.ended, this.hurried]);
        flush(true);
        return end;
      });
    } finally { clearInterval(timer); }
  }

  private async runWork(work: (signal: AbortSignal) => Promise<string | undefined>): Promise<void> {
    let ended!: () => void;
    const run = { ac: new AbortController(), ended: new Promise<void>(resolve => { ended = resolve; }), stopping: false };
    this.runs.add(run);
    this.post(b => b.setStatus("running"));
    let text: string;
    try { text = (await work(run.ac.signal)) ?? "error: unknown command"; }
    catch (error) { text = `error: ${(error as Error).message.slice(0, 300)}`; }
    this.runs.delete(run);
    ended();
    return this.turn ? this.post(b => b.emitAgentTurn(summary(text))) : this.finish(text);
  }

  /** Each routine answers for itself when it ends; this only speaks up when one does not end in time. */
  private async stopRuns(): Promise<void> {
    const asked = [...this.runs].filter(run => !run.stopping);
    if (!asked.length) return;
    for (const run of asked) { run.stopping = true; run.ac.abort(); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, this.options.stopWaitMs ?? STOP_WAIT_MS); timer.unref?.(); });
    await Promise.race([Promise.all(asked.map(run => run.ended)), late]);
    clearTimeout(timer);
    for (const run of asked) run.stopping = false; // another Stop asks again and is answered again
    if (asked.some(run => this.runs.has(run))) {
      await this.post(b => b.emitAgentTurn(t("Not known yet whether it stopped: the routine was told to stop but has not ended. Its result follows here.")));
    }
  }

  async onSteer(raw: string, tell: Tell = () => {}): Promise<void> {
    const message = raw.trim();
    const companyCmd = /^\/(company|findings|run|pause|resume)(?:\s+(.+))?$/.exec(message);
    if (companyCmd && this.options.company) tell("written"); // its answer says what came of it
    if (companyCmd?.[1] === "run" && this.options.company) return this.runRoutine((companyCmd[2] ?? "").trim());
    if (companyCmd && this.options.company) {
      const respond = (text: string) => this.turn ? this.post(b => b.emitAgentTurn(summary(text))) : this.reply(text);
      try { return respond((await this.options.company(companyCmd[1], (companyCmd[2] ?? "").trim())) ?? "error: unknown command"); }
      catch (error) { return respond(`error: ${(error as Error).message.slice(0, 300)}`); }
    }
    const code = this.options.code && /^\/code(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/.exec(message);
    if (code) {
      tell("written");
      if (code[1]) return this.runCode(code[1], code[2] ?? "");
      const text = this.options.code!.projects();
      return this.turn ? this.post(b => b.emitAgentTurn(summary(text))) : this.reply(text);
    }
    if (this.turn) {
      // Never change conversation or report idle under the active turn.
      tell("refused_busy");
      return this.post(b => b.emitAgentTurn("error: still answering the previous message. Send stop first."));
    }
    if (message === "/new") { tell("written"); this.current = undefined; return this.reply("New conversation started."); }
    const model = /^\/model\s+([A-Z_]+)\/(\S{1,200})$/.exec(message);
    if (model) {
      tell("written");
      if (!isAIProvider(model[1])) return this.reply(`error: unknown provider ${model[1]}`);
      const choice = { provider: model[1], model: model[2] };
      if (this.current && this.store.getConversation(this.current)) this.chat.update(this.current, choice);
      else this.nextModel = choice;
      return this.reply(`Model: ${choice.provider}/${choice.model}`);
    }

    let ended!: () => void;
    const turn: NonNullable<RelayChat["turn"]> = { id: `chat-${randomUUID()}`, cancelled: false, ended: new Promise<void>(resolve => { ended = resolve; }) };
    this.turn = turn;
    this.speaker = undefined;
    this.bridge?.emitTurn?.(turn.id);
    try {
      if (!this.current || !this.store.getConversation(this.current)) {
        const choice = this.nextModel ?? await this.options.defaultModel().catch(() => undefined);
        if (turn.cancelled) { tell("refused_not_running"); return this.reply(t("Stopped before model selection finished.")); }
        if (!choice) tell("refused_program");
        if (!choice) return this.reply("error: setup required. Add a key on your computer (braavo keys add <provider>) or pull a local model (Ollama, LM Studio).");
        this.current = this.chat.create({ ...choice, source: SOURCE }).id;
        this.nextModel = undefined;
      }
      const id = this.current;
      if (this.chat.isBusy(id)) tell("refused_busy");
      if (this.chat.isBusy(id)) return this.reply("error: still answering the previous message. Send stop first.");

      this.post(b => b.setStatus("running"));
      let stopped = false; let pending = ""; let full = ""; let failure: string | undefined;
      const flush = () => { if (pending) { const chunk = pending; pending = ""; this.post(b => b.emitOutput(chunk)); } };
      const timer = setInterval(flush, this.options.flushMs ?? 250);
      try {
        turn.sending = id;
        await this.chat.send(id, message, ev => {
          if (ev.type === "message") tell("written"); // kept in the conversation: from here on it cannot get lost
          else if (ev.type === "delta") { pending += ev.text; full += ev.text; }
          else if (ev.type === "done") stopped = ev.stopReason === "aborted";
          else if (ev.type === "error") failure = ev.error;
        });
      } catch (error) {
        failure = error instanceof ChatError ? error.message : "the turn failed";
        tell(error instanceof ChatError ? "refused_program" : "refused_not_taken"); // counts only when the message was not kept, so it certainly did not run
      } finally {
        turn.sending = undefined;
        clearInterval(timer);
      }
      flush();
      const prefix = stopped ? t("Reply stopped.") : failure ? `error: ${failure}` : "";
      return this.finish([prefix, full].filter(Boolean).join("\n\n"));
    } finally {
      // Return mirror promises without awaiting them. The next turn may
      // begin once the final frames are queued, even on a slow relay.
      if (this.turn === turn) {
        this.turn = undefined;
        this.bridge?.emitTurn?.(null);
      }
      ended();
    }
  }
}
