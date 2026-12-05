import { t } from "../forge/locale";
import { insideFolder } from "./acp";
import { renderApprovalCard } from "./approval-summary";
import type { ApprovalCenter, ApprovalInfo, ApprovalStatus } from "./workers";

/**
 * Phone approvals for CLI employees (BRA-228, MOB-01). The daemon mirrors each pending approval to
 * the phone over its relay session and settles it from the phone's `approve`/`reject` command.
 * Only a daemon started on purpose with `--relay` builds this; without it there is no phone channel at all.
 *
 * Fail-closed rules:
 * - only a request this daemon mirrored on the CURRENT relay session can be decided from the phone
 *   (a replayed command after a restart, a new session, or a made-up id is refused);
 * - the decision settles the one waiting request exactly once (`ApprovalCenter.decide`); a second
 *   or late command finds nothing pending and is refused;
 * - the DESTRUCTIVE class (see `remoteClass`) can never be approved from the phone until D3's signed,
 *   device-bound approval: the phone is told to approve it on the computer; a phone reject is allowed;
 * - every refusal is told to the phone as an audit line, never silently swallowed;
 * - a lost mirror or a throwing bridge changes nothing: the request waits, then times out to a reject.
 */
export interface ApprovalRelayBridge {
  getSessionId(): string | null;
  /** `keep` (round 6): a process-internal range of the text that the relay's free-text redaction must leave as it is (the card's command). Never sent. */
  emitApprovalRequest(actionId: string, kind: string, dialogText: string, keep?: readonly [number, number]): Promise<void>;
  emitAudit(summary: string, keep?: readonly [number, number]): Promise<void>;
}

export type RemoteDecisionResult = "settled" | "unknown" | "not-waiting" | "local-only";

/** ACP tool kinds that only look at things (`read`, `search`) or fetch from the network (`fetch`). Never destructive. */
const HARMLESS_KINDS = new Set(["read", "search", "fetch"]);

/**
 * Can this request be approved with one tap from the phone? An allow-list, so anything not recognised is
 * destructive for this purpose: `delete`, `move`, `execute` (a shell command is agent-written free text and
 * cannot be told apart from a recursive delete), `edit` (even one that only creates a new file: braavo cannot
 * make the vendor agent write "only if the file does not exist yet" at execution time), `other`,
 * `switch_mode` and an unknown kind.
 *
 * Only these can be approved with one tap:
 * - `read` / `search` whose every reported path resolves (symlinks followed) INSIDE the working folder. A
 *   read inside the folder is already allowed without asking, so in practice a read that reaches the phone is
 *   outside the folder or names no path: those are local-only ("approve on your computer"), a phone approve
 *   is a visible refusal (a phone could otherwise hand out `~/.ssh` to the vendor model);
 * - `fetch` that names no local path.
 * The check runs again at decision time.
 */
export function remoteClass(info: Pick<ApprovalInfo, "tool" | "paths" | "workdir">): { remote: true } | { remote: false; why: string } {
  if (info.tool === "fetch") return info.paths.length === 0 ? { remote: true } : { remote: false, why: "fetch names a local path" };
  if (!HARMLESS_KINDS.has(info.tool)) return { remote: false, why: `kind ${info.tool}` };
  if (!info.workdir || info.paths.length === 0) return { remote: false, why: `${info.tool} without a known folder or path` };
  if (!info.paths.every(p => insideFolder(info.workdir as string, p))) return { remote: false, why: `${info.tool} outside the working folder` };
  return { remote: true };
}

/**
 * What the phone is shown to type on the computer: `ap_` + the first 8 characters of the id. The relay bridge
 * redacts every 32+ character opaque token in free text, which destroys a full `ap_<uuid>` (39 characters); a
 * short reference is not a secret, survives that rule untouched, and `DaemonStore.resolveApprovalRef` maps it
 * back to the one pending approval (ambiguous or decided: refused). Free-text redaction is NOT loosened.
 */
export function approvalRef(id: string): string { return id.slice(0, 11); }

/** Is this typed text a CLI employee's approval id (`ap_<uuid>`) or the short phone reference (`ap_` + 8 hex or more)? Used for the `braavo approve` hint. */
export function looksLikeWorkerApproval(text: string): boolean { return /^ap_[0-9a-f]{8}[0-9a-f-]{0,28}$/i.test(text); }

interface Mirrored { sessionId: string; info: ApprovalInfo; local: boolean }

export class RelayApprovals {
  /** approvalId → relay session it was shown on (and whether the phone may only reject it). */
  private mirrored = new Map<string, Mirrored>();

  constructor(private readonly approvals: ApprovalCenter, private readonly bridge: ApprovalRelayBridge) {
    approvals.observe({
      onRequest: info => this.onRequest(info),
      onSettled: (info, status, by) => this.onSettled(info, status, by),
    });
  }

  private audit(text: string, keep?: readonly [number, number]): void { void this.bridge.emitAudit(text.slice(0, 4000), keep).catch(() => { /* best-effort mirror */ }); }

  private onRequest(info: ApprovalInfo): void {
    const sessionId = this.bridge.getSessionId();
    if (!sessionId) return; // not on the relay: nobody can answer from the phone, the request times out to a reject
    const klass = remoteClass(info);
    this.mirrored.set(info.id, { sessionId, info, local: !klass.remote });
    const what = `${info.title}${info.paths.length ? ` · ${info.paths.join(", ")}` : ""}`.slice(0, 600);
    // BRA-236: the agent's own report of the change and the tests (counts and paths), one short line; none → the old text exactly.
    let extra = "";
    let command: { start: number; end: number } | undefined;
    try { if (info.summary) { const card = renderApprovalCard(info.summary); extra = ` ${card.text}`; command = card.command; } } catch { extra = ""; command = undefined; }
    const keepIn = (text: string): readonly [number, number] | undefined => (command ? [text.length - extra.length + 1 + command.start, text.length - extra.length + 1 + command.end] : undefined);
    if (!klass.remote) {
      // No card with an Allow button that can only fail: the phone is told where to approve it.
      const line = t("Approve on your computer: {0} ({1}). Run: braavo company approve {2}", what, info.tool, approvalRef(info.id)) + extra;
      this.audit(line, keepIn(line));
      return;
    }
    const minutes = Math.max(1, Math.round(info.timeoutMs / 60_000));
    const dialog = t("{0} asks to use {1}: {2}. It is rejected automatically in {3} min.", info.agentName, info.tool, what, minutes) + extra;
    void this.bridge.emitApprovalRequest(info.id, info.tool, dialog, keepIn(dialog))
      .catch(() => { /* best-effort mirror */ });
  }

  private onSettled(info: ApprovalInfo, status: ApprovalStatus, by: string): void {
    if (!this.mirrored.delete(info.id)) return; // the phone never heard of it
    const from = by.startsWith("phone") ? t("phone") : t("this computer");
    if (status === "expired") this.audit(t("Expired and rejected automatically: {0}", info.title));
    else this.audit(t(status === "allowed" ? "Approved ({0}): {1}" : "Rejected ({0}): {1}", from, info.title));
  }

  /** A phone `approve`/`reject`. Resolves to what happened; the phone is told about every refusal. */
  async remote(actionId: string, decision: "allow" | "reject"): Promise<RemoteDecisionResult> {
    const sessionId = this.bridge.getSessionId();
    const entry = this.mirrored.get(actionId);
    if (!sessionId || !entry || entry.sessionId !== sessionId) {
      this.audit(t("Approval refused: unknown or old request."));
      return "unknown";
    }
    // Destructive class: only a reject may come from the phone.
    if (decision === "allow" && (entry.local || !remoteClass(entry.info).remote)) {
      this.audit(t("Approval refused: approve this on your computer (braavo company approve {0}).", approvalRef(actionId)));
      return "local-only";
    }
    const row = this.approvals.status(actionId);
    if (!this.approvals.decide(actionId, decision, `phone:${sessionId.slice(0, 8)}`)) {
      this.mirrored.delete(actionId);
      this.audit(t("Approval refused: this request is not waiting ({0}).", row ?? "?"));
      return "not-waiting";
    }
    return "settled";
  }

  /** Requests the phone could still answer (tests, diagnostics). */
  get mirroredCount(): number { return this.mirrored.size; }
}
