import { enrollOwner, type PairingInput } from "./owner-enrollment";
import { callerIdentityEnabled, callerProof } from "./caller-proof";
import { captureSession, isCurrentSession } from "./client";
import { OFFICIAL_API_HOSTS, isConfigOwnerCurrent, type Config } from "./config";
import type { OwnerLease } from "./artifact-review-client";
import { ApprovalRequestEventSchema, type SessionEventInput } from "./relay-protocol";

// Internal dependency of the enrollment flow. Only the original verified pair
// can supply this live lease. Never populate it from a relay id or CLI input.
// The provider must abort on revocation, account switch or either side ending.
export interface EnrolledPair {
  readonly ownerHandle: string;
  readonly relaySessionId: string;
  readonly lifetime: AbortSignal;
}

export type OwnerPrompt = (signal: AbortSignal, origin: string) => Promise<string>;

// Parse the tiny canonical response before JSON decoding can collapse duplicate keys.
async function readHandle(response: Response) {
  if (!response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 512) return;
    chunks.push(Buffer.from(chunk));
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  return /^\s*\{\s*"handle"\s*:\s*"([a-f0-9]{64})"\s*\}\s*$/.exec(text)?.[1];
}

const ttl = 300_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `sent`: the phone was asked. `refused`: the server asked nobody. `lost`: no usable answer, so only the same
 * request id may be sent again. `unavailable`: there is no proven phone in this session. `unsupported`: the step is not
 * one a terminal can ask for, so asking again is useless. */
export type GrantAsk = "sent" | "refused" | "lost" | "unavailable" | "unsupported";

export function createOwnerSession(cfg: Config, request: typeof fetch, enrolled?: () => EnrolledPair | undefined, input?: PairingInput,
  // KOD-07: work done with the live session in place of the mirror and the unlink menu. The lease dies with the session.
  work?: (lease: OwnerLease) => Promise<void>) {
  let active: string | undefined;
  let clear = () => {};
  let mirror: ((session: string, event: SessionEventInput) => Promise<void>) | undefined;
  let grant: ((assignmentId: string, requestId: string) => Promise<GrantAsk>) | undefined;
  let attempted = false;
  const seen = new Set<string>();

  function attach(id: string) {
    clear();
    active = id;
    const detach = () => {
      if (detach !== currentDetach) return;
      active = undefined;
      clear();
    };
    currentDetach = detach;
    return detach;
  }
  let currentDetach: () => void;

  async function open(prompt: OwnerPrompt, tell?: (text: string) => void): Promise<boolean> {
    if (attempted) return false;
    attempted = true;
    const id = active;
    const auth = captureSession(cfg);
    const company = cfg.defaultCompany;
    const base = auth.apiUrl;
    if (!id || !/^[a-zA-Z0-9_-]{1,200}$/.test(id) || !auth.token ||
        !OFFICIAL_API_HOSTS.some(host => base === "https://" + host + "/api/v1")) return false;

    const controller = new AbortController();
    const { signal } = controller;
    let timer: NodeJS.Timeout | undefined;
    let handle: string | undefined;
    let pair: EnrolledPair | undefined;
    const close = () => {
      if (signal.aborted) return;
      clearTimeout(timer);
      pair?.lifetime.removeEventListener("abort", close);
      pair = undefined;
      handle = undefined;
      mirror = undefined;
      grant = undefined;
      clear = () => {};
      controller.abort();
    };
    clear = close;
    const current = () => !signal.aborted && active === id && company === cfg.defaultCompany &&
      isCurrentSession(cfg, auth) && isConfigOwnerCurrent(cfg);
    // Revocation retains the management session while cancelling any mirror
    // and status requests that began before the explicit unlink action.
    const delivery = new AbortController();
    const post = async (path: string, body: string, credential?: string) => {
      // EK1-06: a paired review creates a run, and this request does not go through apiFetch.
      const proof = callerIdentityEnabled()
        ? await callerProof({ cfg, apiUrl: base, url: base + path, method: "POST", text: body, current }) : undefined;
      if (proof && !current()) throw new Error();
      return request(base + path, {
        method: "POST", redirect: "error", credentials: "omit",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000),
          ...(path.endsWith("/events") || path.endsWith("/grant") || path.endsWith("/delegation/status") ? [delivery.signal] : [])]),
        headers: { Authorization: "Bearer " + auth.token, "Content-Type": "application/json",
          ...(credential ? { "X-Braavo-Pairing-Handle": credential } : {}),
          ...(proof ? { "x-braavo-caller": proof } : {}) },
        body,
      });
    };
    try {
      if (!current()) return false;
      const password = await prompt(signal, new URL(base).origin);
      if (!password || !current()) return false;
      const start = Date.now();
      const monotonic = performance.now();
      timer = setTimeout(close, ttl);
      timer.unref();
      const valid = () => current() && Date.now() >= start && Date.now() - start < ttl &&
        performance.now() - monotonic < ttl;
      const response = await post("/auth/pairing-session", JSON.stringify({ side: "owner", password }));
      if (response.redirected || response.status !== 201 || !valid() ||
          (response.url && response.url !== base + "/auth/pairing-session")) {
        void response.body?.cancel().catch(() => {});
        return false;
      }
      const issued = await readHandle(response);
      if (!issued || !valid()) return false;
      if (!input && !enrolled && !work) return true;
      handle = issued;

      const enrollment = input && await enrollOwner({
        base, signal, current: valid, input, relaySessionId: id,
        post: (path, body) => post(path, body, handle),
        tell, password: abort => prompt(abort, new URL(base).origin),
      });
      if (input && !enrollment) {
        close();
        return true;
      }
      if (!valid()) { close(); return false; }
      if (work) {
        await work({ apiUrl: base, token: auth.token, expiresAtMs: Math.min(start + ttl, enrollment ? enrollment.deadline : Infinity),
          handle: () => handle, current: valid, signal });
        close();
        return true;
      }
      let armed = true;
      mirror = async (session, event) => {
        try {
          const approval = ApprovalRequestEventSchema.strict().parse(event);
          if (!armed || !valid() || session !== id || !handle || seen.has(approval.actionId)) throw new Error();
          seen.add(approval.actionId);
          if (enrollment) {
            const until = await enrollment.verify();
            if (!armed || !valid() || !handle || Date.now() >= until) throw new Error();
          } else {
            const live = enrolled?.();
            if (!live || live.ownerHandle !== handle || live.relaySessionId !== id ||
                live.lifetime.aborted || (pair && live !== pair)) throw new Error();
            if (!pair) {
              pair = live;
              pair.lifetime.addEventListener("abort", close, { once: true });
            }
          }
          const path = "/relay/sessions/" + id + "/events";
          const result = await post(path, JSON.stringify(approval), handle);
          // 202 acknowledges only this mirror. Consume no delivery claim or error payload.
          void result.body?.cancel().catch(() => {});
          if (!armed || result.redirected || result.status !== 202 || (result.url && result.url !== base + path) || !valid()) throw new Error();
        } catch {
          if (armed) close();
          throw new Error("Owner mirror unavailable");
        }
      };
      // EK2-04: the phone's yes for one dispatched executor effect. Unlike the mirror this may be repeated: the server
      // prompts once per request id and per assignment. The handle and the phone never leave this closure.
      if (enrollment) grant = async (assignmentId, requestId) => {
        const usable = () => armed && valid() && !!handle;
        if (!uuid.test(assignmentId) || !uuid.test(requestId)) return "refused";
        if (!usable()) return "unavailable";
        try {
          if (Date.now() >= await enrollment.verify()) return "unavailable";
        } catch { return "unavailable"; }
        if (!usable()) return "unavailable";
        const path = "/executor/v1/assignments/" + assignmentId + "/grant";
        try {
          const result = await post(path, JSON.stringify({ relaySessionId: id, surface: "cli", requestId, ...enrollment.phone }), handle);
          // The answer decides nothing here: the computer trusts only the signed work that follows the phone's yes.
          if (result.redirected || (result.url && result.url !== base + path)) return void result.body?.cancel().catch(() => {}), "lost";
          if (result.status === 409) {
            const { error } = await result.json().catch(() => ({})) as { error?: unknown };
            return error === "not_a_remote_command" || error === "desktop_required" ? "unsupported" : "refused";
          }
          void result.body?.cancel().catch(() => {});
          return result.status === 201 ? "sent" : result.status >= 500 || result.status === 408 ? "lost" : "refused";
        } catch { return usable() ? "lost" : "unavailable"; }
      };
      if (enrollment) {
        await enrollment.manage(() => { armed = false; mirror = undefined; grant = undefined; delivery.abort(); });
        close();
      }
      return true;
    } catch {
      close();
      return false;
    } finally {
      if (!handle) close();
    }
  }
  function end(id: string) { if (active === id) currentDetach(); }
  return { attach, open, end, attempted: (id: string) => seen.has(id.trim()), get mirror() { return mirror; }, get grant() { return grant; } };
}
