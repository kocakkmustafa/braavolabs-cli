import { commandRisk, type Risk } from "../forge/command-risk";
import { t } from "../forge/locale";
import { privateApprovalText } from "./approval-privacy";
import type { Posted } from "../forge/relay-session";
import { insideFolder, placeBudget } from "./real-place";
import { approvalRef, hiddenOf, hiddenOfText, hiddenOfTitleLine, phoneText, withMarker, type Hidden, type PhoneText } from "./approval-hidden";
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
 * - DGR-04: a request is mirrored only after `ApprovalCenter.sourceVerified` (it equals the stored pending row of a live agent);
 * - every refusal is told to the phone as an audit line, never silently swallowed;
 * - a lost mirror or a throwing bridge changes nothing: the request waits on; a new relay session is shown it again (`registered`);
 * - a message about a waiting request that did not get through goes out again, unchanged and under the same id, until it gets
 *   through, the request is settled or the session ends: a repeat, never a second request (`tell`);
 * - an approve for something that changed meanwhile acts on nothing: the request is asked again.
 */
export interface ApprovalRelayBridge {
  getSessionId(): string | null;
  emitCommandReview?(ref: string, risks: Risk[]): Promise<void>;
  emitApprovalRequest(actionId: string, kind: string, dialogText: string): Promise<void>;
  emitAudit(summary: string): Promise<void>;
  /** The same bridge, which also says whether what is sent over it arrived. */
  reporting?(onPosted: (posted: Posted) => void): Omit<ApprovalRelayBridge, "getSessionId">;
}

/** How long to wait before a message is sent again: 5 seconds, then twice as long each time, at most 5 minutes. */
const AGAIN_FIRST_MS = 5_000;
const AGAIN_MAX_MS = 300_000;

export type RemoteDecisionResult = "settled" | "unknown" | "not-waiting" | "local-only" | "changed";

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
  const budget = placeBudget();
  if (!info.paths.every(p => insideFolder(info.workdir as string, p, budget))) return { remote: false, why: `${info.tool} outside the working folder` };
  return { remote: true };
}

/**
 * What the phone is shown to type on the computer: `ap_` + the first 8 characters of the id. The relay bridge
 * redacts every 32+ character opaque token in free text, which destroys a full `ap_<uuid>` (39 characters); a
 * short reference is not a secret, survives that rule untouched, and `DaemonStore.resolveApprovalRef` maps it
 * back to the one pending approval (ambiguous or decided: refused). Free-text redaction is NOT loosened.
 */
export { approvalRef };

/** Is this typed text a CLI employee's approval id (`ap_<uuid>`) or the short phone reference (`ap_` + 8 hex or more)? Used for the `braavo approve` hint. */
export function looksLikeWorkerApproval(text: string): boolean { return /^ap_[0-9a-f]{8}[0-9a-f-]{0,28}$/i.test(text); }

interface Mirrored { sessionId: string; info: ApprovalInfo; local: boolean; private: boolean }

export class RelayApprovals {
  /** approvalId → relay session it was shown on (and whether the phone may only reject it). */
  private mirrored = new Map<string, Mirrored>();

  /**
   * DGR-04: `ownerRouted` is true when approval cards go only to the owner-paired phone. Audit lines travel on the
   * account-wide relay, which other phones read, so they then carry only the short reference, never a title or path.
   */
  constructor(private readonly approvals: ApprovalCenter, private readonly bridge: ApprovalRelayBridge, private readonly ownerRouted = false) {
    approvals.observe({
      onRequest: info => this.onRequest(info),
      onSettled: (info, status, by) => this.onSettled(info, status, by),
    });
  }

  private audit(text: string): void { void this.bridge.emitAudit(text.slice(0, 4000)).catch(() => { /* best-effort mirror */ }); }

  /** Tell the phone about a waiting request. Only what the bridge calls "failed" is sent again; a throw or a refusal is not. */
  private tell(id: string, sessionId: string, send: (bridge: Omit<ApprovalRelayBridge, "getSessionId">) => Promise<void>, waitMs = AGAIN_FIRST_MS): void {
    const bridge = this.bridge.reporting?.(posted => {
      if (posted !== "failed") return;
      setTimeout(() => {
        if (this.approvals.isPending(id) && this.bridge.getSessionId() === sessionId && this.mirrored.get(id)?.sessionId === sessionId)
          this.tell(id, sessionId, send, Math.min(waitMs * 2, AGAIN_MAX_MS));
      }, waitMs).unref();
    }) ?? this.bridge;
    void send(bridge).catch(() => { /* best-effort mirror */ });
  }

  /** The relay (re-)registered. A question outlives a relay session, so a new session is shown what still waits. */
  registered(): void {
    const sessionId = this.bridge.getSessionId();
    if (sessionId) for (const info of this.approvals.waiting()) if (this.mirrored.get(info.id)?.sessionId !== sessionId) this.onRequest(info);
  }

  private onRequest(info: ApprovalInfo): void {
    const sessionId = this.bridge.getSessionId();
    if (!sessionId) return; // not on the relay: nobody can answer from the phone until `registered`; the request waits on the computer
    // DGR-04: only a request this daemon itself stored for a live agent of that company may reach a phone.
    // Anything else gets one fixed audit line, no card, and a phone approve stays refused (`local`).
    const line = (text: string): void => this.tell(info.id, sessionId, bridge => bridge.emitAudit(text.slice(0, 4000)));
    const refuseSource = (): void => {
      this.mirrored.set(info.id, { sessionId, info, local: true, private: true });
      line(t("Approval refused: the request source could not be verified."));
    };
    // Never derive indicators from a title, transcript, path or clipped summary.
    // Withhold the title on settlement too. An old bridge gets its legacy audit.
    if (info.tool === "execute" && this.bridge.emitCommandReview) {
      if (!this.approvals.sourceVerified(info)) return refuseSource();
      if (!this.approvals.isPending(info.id)) return;
      this.mirrored.set(info.id, { sessionId, info, local: true, private: true });
      const risks = commandRisk(this.approvals.pendingCommand(info.id));
      // Best effort, no fallback to raw text.
      this.tell(info.id, sessionId, async bridge => bridge.emitCommandReview?.(approvalRef(info.id), risks.length ? risks : ["unknown"]));
      return;
    }
    const klass = remoteClass(info);
    // BRA-339: a request whose phone text hides something (bridge filter, server filter, a cut) is told so and cannot be approved from the phone.
    // The verdict is computed from the raw request; an unreadable request counts as hidden.
    let text: PhoneText | null = null;
    let hid: Hidden = { hidden: true, n: null };
    try {
      text = phoneText(info);
      if (!text.private) hid = hiddenOfText(text.dialog, text.cut, text.upstreamCut, undefined, text.invisible);
    } catch { /* unreadable: hidden, nothing to show */ }
    const local = !klass.remote || hid.hidden || this.approvals.managed; // ENT-11: a managed computer takes no yes from a phone
    this.mirrored.set(info.id, { sessionId, info, local, private: !!text?.private });
    // An unreadable request (BRA-350) keeps its own fixed line below; a readable one must come from a verified source.
    if (text && !this.approvals.sourceVerified(info)) return refuseSource();
    if (!text) {
      // BRA-350: nothing can be shown, but the phone must not stay silent: one fixed line, no card, the approve stays closed (`local` above).
      line(t("Approve on your computer: the request could not be shown"));
      return;
    }
    if (local && this.ownerRouted) {
      this.mirrored.set(info.id, { sessionId, info, local, private: true });
      line(t("Approve on your computer: the request could not be shown") + " (" + approvalRef(info.id) + ")");
      return;
    }
    if (local) {
      // No card with an Allow button that can only fail: the phone is told where to approve it (and, when it hides something, that it does).
      let verdict = hiddenOfText(text.audit, text.cut, text.upstreamCut, undefined, text.invisible);
      if (!verdict.hidden && hid.hidden) verdict = { hidden: true, n: null };
      line(withMarker(text.audit, verdict));
      return;
    }
    const { dialog } = text;
    // The proven phone's session takes each request once (relay-owner.ts), so its card is never repeated.
    if (this.ownerRouted) void this.bridge.emitApprovalRequest(info.id, info.tool, dialog).catch(() => { /* best-effort mirror */ });
    else this.tell(info.id, sessionId, async bridge => { if (this.approvals.sourceVerified(info)) await bridge.emitApprovalRequest(info.id, info.tool, dialog); });
  }

  private onSettled(info: ApprovalInfo, status: ApprovalStatus, by: string): void {
    const entry = this.mirrored.get(info.id);
    if (!entry) return; // the phone never heard of it
    this.mirrored.delete(info.id);
    const from = by.startsWith("phone") ? t("phone") : by.startsWith("org:") ? t("the organization") : t("this computer");
    // BRA-350: these lines carry the same hidden marker as the request line did; a title that cannot be read is written as empty (the line then has no marker), never a throw.
    let title = "";
    try { title = String(info.title ?? ""); } catch { /* unreadable: no title */ }
    // A local decision, phone rejection or timeout must not echo the hidden
    // request. The observed title can also have changed since registration.
    const withheld = this.ownerRouted || entry.private || privateApprovalText(title);
    if (withheld) title = approvalRef(info.id);
    const line = status === "expired" ? (by === "changed" ? t("This has changed, so it is asked again: {0}", title) : by === "agent" ? t("The employee no longer asks this; nobody decided: {0}", title) : t("The computer ended the question; nobody decided: {0}", title))
      : t(status === "allowed" ? "Approved ({0}): {1}" : "Rejected ({0}): {1}", from, title);
    this.audit(withMarker(line, withheld ? { hidden: true, n: null } : hiddenOfTitleLine(line, title)));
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
    if (decision === "allow" && (entry.local || this.approvals.managed || !this.approvals.sourceVerified(entry.info) || !remoteClass(entry.info).remote || hiddenOf(entry.info).hidden)) { // BRA-339: the hidden rule runs again, from the raw request
      this.audit(t("Approval refused: approve this on your computer (braavo company approve {0}).", approvalRef(actionId)));
      return "local-only";
    }
    const row = this.approvals.status(actionId);
    let decided = false;
    try { decided = this.approvals.decide(actionId, decision, `phone:${sessionId.slice(0, 8)}`); } catch { decided = this.approvals.status(actionId) === (decision === "allow" ? "allowed" : "rejected"); } // BRA-350: never a throw back to the phone command
    if (!decided && this.approvals.renewedAs(actionId)) return "changed"; // told by `onSettled`; the new question is already on its way
    if (!decided && !this.mirrored.has(actionId)) return "not-waiting"; // it closed while this yes was taken, and `onSettled` has told the phone
    if (!decided) {
      this.mirrored.delete(actionId);
      this.audit(t("Approval refused: this request is not waiting ({0}).", row ?? "?"));
      return "not-waiting";
    }
    return "settled";
  }

  /** Requests the phone could still answer (tests, diagnostics). */
  get mirroredCount(): number { return this.mirrored.size; }
}
