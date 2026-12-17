import type { DaemonStore } from "./store";
import { ChatError, type ChatService } from "./chat";
import { isAIProvider } from "../core/providers";
import { t } from "../forge/locale";
import type { RelayApprovals } from "./relay-approval";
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
}

export interface RelayChatOptions {
  /** Model for a new relay conversation: the `mid` suggestion from the user's own keys, if any. */
  defaultModel: () => Promise<{ provider: string; model: string } | undefined>;
  flushMs?: number;
  /** Company commands from the phone (/company, /findings, /run, /pause, /resume); text answer or undefined if not one. */
  company?: (command: string, arg: string) => Promise<string | undefined>;
}

const SOURCE = "relay";
const MAX_SUMMARY = 4000;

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
  private turn?: { cancelled: boolean; sending?: string };
  private nextModel?: { provider: string; model: string };

  constructor(private readonly chat: ChatService, private readonly store: DaemonStore, private readonly options: RelayChatOptions) {
    this.current = store.latestConversation(SOURCE)?.id;
  }

  attach(bridge: RelayChatBridge): void { this.bridge = bridge; }

  /** BRA-228: phone approvals for CLI employees. Without it a phone approve/reject is refused (nothing is ever approved by default). */
  attachApprovals(approvals: Pick<RelayApprovals, "remote">): void { this.approvals = approvals; }

  /** BridgeHandlers for RelayBridge: steer = a turn, kill = stop the turn (never the daemon), approve/reject = the mirrored CLI-employee approval. */
  handlers() {
    return {
      onSteer: (message: string) => { void this.onSteer(message); },
      onKill: async () => {
        const turn = this.turn;
        if (!turn || turn.cancelled) return;
        turn.cancelled = true;
        if (turn.sending) this.chat.abort(turn.sending);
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
    this.post(b => b.emitAgentTurn(summary(text)));
    return this.post(b => b.setStatus("idle"));
  }

  async onSteer(raw: string): Promise<void> {
    const message = raw.trim();
    const companyCmd = /^\/(company|findings|run|pause|resume)(?:\s+(.+))?$/.exec(message);
    if (companyCmd && this.options.company) {
      const respond = (text: string) => this.turn ? this.post(b => b.emitAgentTurn(summary(text))) : this.reply(text);
      try { return respond((await this.options.company(companyCmd[1], (companyCmd[2] ?? "").trim())) ?? "error: unknown command"); }
      catch (error) { return respond(`error: ${(error as Error).message.slice(0, 300)}`); }
    }
    if (this.turn) {
      // Never change conversation or report idle under the active turn.
      return this.post(b => b.emitAgentTurn("error: still answering the previous message. Send stop first."));
    }
    if (message === "/new") { this.current = undefined; return this.reply("New conversation started."); }
    const model = /^\/model\s+([A-Z_]+)\/(\S{1,200})$/.exec(message);
    if (model) {
      if (!isAIProvider(model[1])) return this.reply(`error: unknown provider ${model[1]}`);
      const choice = { provider: model[1], model: model[2] };
      if (this.current && this.store.getConversation(this.current)) this.chat.update(this.current, choice);
      else this.nextModel = choice;
      return this.reply(`Model: ${choice.provider}/${choice.model}`);
    }

    const turn: NonNullable<RelayChat["turn"]> = { cancelled: false };
    this.turn = turn;
    try {
      if (!this.current || !this.store.getConversation(this.current)) {
        const choice = this.nextModel ?? await this.options.defaultModel().catch(() => undefined);
        if (turn.cancelled) return this.reply(t("Stopped before model selection finished."));
        if (!choice) return this.reply("error: setup required. Add a key on your computer (braavo keys add <provider>) or pull a local model (Ollama, LM Studio).");
        this.current = this.chat.create({ ...choice, source: SOURCE }).id;
        this.nextModel = undefined;
      }
      const id = this.current;
      if (this.chat.isBusy(id)) return this.reply("error: still answering the previous message. Send stop first.");

      this.post(b => b.setStatus("running"));
      let stopped = false; let pending = ""; let full = ""; let failure: string | undefined;
      const flush = () => { if (pending) { const chunk = pending; pending = ""; this.post(b => b.emitOutput(chunk)); } };
      const timer = setInterval(flush, this.options.flushMs ?? 250);
      try {
        turn.sending = id;
        await this.chat.send(id, message, ev => {
          if (ev.type === "delta") { pending += ev.text; full += ev.text; }
          else if (ev.type === "done") stopped = ev.stopReason === "aborted";
          else if (ev.type === "error") failure = ev.error;
        });
      } catch (error) {
        failure = error instanceof ChatError ? error.message : "the turn failed";
      } finally {
        turn.sending = undefined;
        clearInterval(timer);
      }
      flush();
      const prefix = stopped ? t("Reply stopped.") : failure ? `error: ${failure}` : "";
      this.post(b => b.emitAgentTurn(summary([prefix, full].filter(Boolean).join("\n\n"))));
      return this.post(b => b.setStatus("idle"));
    } finally {
      // Return mirror promises without awaiting them. The next turn may
      // begin once the final frames are queued, even on a slow relay.
      if (this.turn === turn) this.turn = undefined;
    }
  }
}
