import { apiFetch, ApiError } from "./client";
import type { Config } from "./config";
import { t } from "./locale";
import type { RelayTransport, SessionGone } from "./relay-bridge";
import type { SessionEventInput, SessionRegistration } from "./relay-protocol";
import { isSealedPayload, type SealedPeer, type SealedSigner } from "./relay-sealed-core";
import { SealedHost, type SealedApprovals } from "./relay-sealed-host";
import { nodeSealedCrypto } from "./relay-sealed-node";

/** ONY-15: sealed relay sessions. OFF unless BRAAVO_SEALED_RELAY is literally "1". */
export const sealedRelayEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_SEALED_RELAY === "1";

const TIMEOUT_MS = 10_000;

export interface SealedTransportOptions {
  cfg: Config;
  identity: { computerId: string; keyId: string; sign: SealedSigner["sign"] };
  allowed(kid: string): string | undefined;
  onUnknownPhone?(peer: SealedPeer, live: ReadonlySet<string>): void;
  /** The server does not know the lasting keys of phones yet, so no phone can join. Told once. */
  onOldServer?(): void;
  /** Relay commands v2: the host answers for messages it drops, and the receipt of the Stop that ends a session is still sealed. Default off. */
  receipts?: boolean;
  fetchImpl?: NonNullable<Parameters<typeof apiFetch>[1]>["fetchImpl"];
}

/** With receipts on, how long an ended session can still seal what is on its way (the receipt of the Stop). It takes no command. */
export const LAST_WORDS_MS = 10_000;
const START_RETRY_MS = 1_000;
const START_RETRY_MAX_MS = 60_000;

/**
 * A RelayTransport whose content the relay cannot read. It wraps the plain
 * transport (built with `sealed: true`), which keeps doing requests, streams,
 * login and owner routing. There is no way back to a readable session: when a
 * session cannot be sealed, starting it fails.
 */
export function sealTransport<T extends RelayTransport>(plain: T, o: SealedTransportOptions): T {
  const hosts = new Map<string, SealedHost>();
  /** The open questions outlive a new listener of the same session. */
  const questions = new Map<string, SealedApprovals>();
  /** One listener per session: listening again ends the one before. */
  const listeners = new Map<string, () => void>();
  let toldOld = false;
  const kid = `executor.${o.identity.computerId}.${o.identity.keyId}`;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    apiFetch(path, { ...init, cfg: o.cfg, fetchImpl: o.fetchImpl, timeoutMs: TIMEOUT_MS });
  const path = (id: string, end: string) => `/relay/sessions/${encodeURIComponent(id)}/${end}`;

  const subscribeCommands: RelayTransport["subscribeCommands"] = (sessionId, onCmd, options = {}) => {
    listeners.get(sessionId)?.();
    for (const id of questions.keys()) if (id !== sessionId) questions.delete(id);
    const approvals: SealedApprovals = questions.get(sessionId) ?? new Map();
    questions.set(sessionId, approvals);
    let over = false;
    let detach = () => {};
    let retry: ReturnType<typeof setTimeout> | undefined;
    let lastWords: ReturnType<typeof setTimeout> | undefined;
    /** Named by the server with every list of phones; NaN from one that does not name it. */
    let serverTime: number | undefined;
    const deaf = () => {
      over = true;
      clearTimeout(retry);
      detach();
    };
    const close = () => {
      deaf();
      clearTimeout(lastWords);
      host.stop();
      if (listeners.get(sessionId) === close) listeners.delete(sessionId);
      if (hosts.get(sessionId) === host) hosts.delete(sessionId);
    };
    const finish = (why: SessionGone) => {
      if (over) return;
      if (o.receipts && why === "done") {
        deaf();
        lastWords = setTimeout(close, LAST_WORDS_MS);
        (lastWords as { unref?: () => void }).unref?.();
      } else close();
      options.onGone?.(why);
    };
    const host = new SealedHost({
      sessionId, crypto: nodeSealedCrypto, identity: { kid, sign: o.identity.sign },
      allowed: o.allowed, onUnknownPhone: o.onUnknownPhone,
      async post(frame) { await api(path(sessionId, "events"), { method: "POST", body: frame }); },
      async peers() {
        const res = await api(path(sessionId, "sealed-peers"));
        serverTime = Date.parse(String(res?.now));
        if (res?.host?.kid !== kid || !Array.isArray(res.phones)) throw new ApiError(404, t("Invalid relay registration response"));
        if (Object.hasOwn(res, "you")) return res.phones as SealedPeer[];
        if (!toldOld) { toldOld = true; o.onOldServer?.(); }
        return [];
      },
      serverTime: () => serverTime,
      onCommand: onCmd,
      receipts: o.receipts,
      taken: options.taken,
      approvals,
      // The computer's key no longer counts: nothing more is sealed, but a Stop or a No must still arrive.
      onEnd: () => { if (!over) options.onGone?.("auth"); },
    });
    hosts.set(sessionId, host);
    listeners.set(sessionId, close);
    // Listen at once: a Stop must arrive even while the first key frame has not.
    detach = plain.subscribeCommands(sessionId, raw => {
      if (isSealedPayload(raw)) void host.receive(raw);
      else host.readable(raw as Record<string, unknown>);
    }, { ...options, onGone: finish });
    if (over) detach();
    // Only the command stream says that the session is over. Sealing that cannot start, for example because the
    // server switched it off, is tried again and never costs the owner the Stop.
    const begin = (delayMs: number) => {
      host.start().catch(() => {
        if (over) return;
        retry = setTimeout(() => begin(Math.min(delayMs * 2, START_RETRY_MAX_MS)), delayMs);
        (retry as { unref?: () => void }).unref?.();
      });
    };
    begin(START_RETRY_MS);
    return close;
  };

  return {
    ...plain,
    async register(reg: SessionRegistration) {
      // No label and no folder: they would be readable.
      const { computerId, keyId } = o.identity;
      const res = await api("/relay/sessions", { method: "POST", body: { surface: reg.surface, sealed: { computerId, keyId } } });
      if (typeof res?.sessionId !== "string" || !res.sessionId.trim()) throw new ApiError(502, t("Invalid relay registration response"));
      if (res.sealed !== true) {
        try { await plain.postEvent(res.sessionId, { type: "status", state: "ended" }); } catch { /* it expires by itself */ }
        throw new ApiError(501, t("This server cannot seal relay sessions. Nothing was sent."));
      }
      return { sessionId: res.sessionId };
    },
    async postEvent(sessionId: string, ev: SessionEventInput) {
      if (ev.type === "status" || (ev.type === "approval-request" && ev.kind === "command-review.v1")) return plain.postEvent(sessionId, ev);
      const host = hosts.get(sessionId);
      if (!host) throw new Error("sealed session is not open");
      if (ev.type === "approval-request") return plain.postEvent(sessionId, await host.approval(ev.actionId, ev.kind, ev.dialogText));
      return host.event(ev);
    },
    subscribeCommands,
  };
}
