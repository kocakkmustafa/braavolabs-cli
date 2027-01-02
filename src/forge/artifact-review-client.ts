import { createHash } from "node:crypto";
import { OFFICIAL_API_HOSTS } from "./config";
import type { DraftKind } from "../daemon/review-draft";

// KOD-07 (BRA-434) CLI client for the signed plan/spec review (platform
// artifact-review.v1). OFF by default; used by `braavo code --draft-review` and `--draft-outcome`.
//
// Authority model, all of it deliberate:
// - The owner side proves itself with the live 5-minute owner pairing session
//   (Bearer token plus the pairing handle header). A later owner session of the
//   same person reads the outcome by naming the draft it published; the platform
//   ends that when the publishing session is revoked.
// - Neither a preview nor an outcome authorizes execution. Every result carries
//   `authorizes: false`; nothing here resumes, dispatches or continues a run.
// - Publish sends the complete cleared draft only when it still matches the
//   local ready draft. Abort always invalidates the local draft first.

export const REVIEW_BASE = "/artifact-review/v1";
const HANDLE_HEADER = "X-Braavo-Pairing-Handle";
const VERSION = "artifact-review.v1";
export const MAX_TEXT = 32_768;
const MAX_RESPONSE = 4_096;
/** Version 2 is a rejection with words and nothing else; every other answer stays version 1. */
const WORDS_VERSION = "artifact-review.v2";
/** 1000 signs of four bytes, and the rest of the answer. */
const MAX_WORDS_RESPONSE = 8_192;
const HASH = /^[0-9a-f]{64}$/;
export const PIPELINE = /^[A-Za-z0-9_-]{1,200}$/;
/** Half pairs, NUL and signs that turn the writing direction: the platform and the phone refuse a draft that has one. */
export const UNSHOWABLE = /[\uD800-\uDFFF\u0000\u202A-\u202E\u2066-\u2069]/u;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LEASE_MS = 300_000;

export function artifactReviewEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.BRAAVO_ARTIFACT_REVIEW === "true";
}

/** Words with a rejection, OFF by default. An older platform refuses a request that names version 2: on only after the platform. */
export function reviewWordsEnabled(env: NodeJS.ProcessEnv = process.env) {
  return artifactReviewEnabled(env) && env.BRAAVO_ARTIFACT_REVIEW_WORDS === "true";
}

const UNSHOWABLE_WORDS = /[\uD800-\uDFFF\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u;
/** The platform's own rule: 1 to 1000 signs, not only blanks, no control characters but tab and line feed, no direction signs. */
export const showableWords = (words: string) => !!words.trim() && [...words].length <= 1_000 && !UNSHOWABLE_WORDS.test(words);

/** What the person wrote when they rejected. The platform gives the text once. `gone`: it was given before or its time is over.
 * `unproven`: the text is not the one that was signed, so it is never shown. */
export type Words = { digest: string } & ({ state: "read"; text: string } | { state: "gone" | "unproven" });

function wordsOf(text: string | null, digest: string): Words {
  if (text === null) return { digest, state: "gone" };
  return showableWords(text) && createHash("sha256").update(text, "utf8").digest("hex") === digest ? { digest, state: "read", text } : { digest, state: "unproven" };
}

/** Live owner pairing lease. Supplied only by the owner session that holds the
 * handle; never built from user input, a relay id or stored configuration. */
export interface OwnerLease {
  readonly apiUrl: string;
  readonly token: string;
  readonly expiresAtMs: number;
  handle(): string | undefined;
  current(): boolean;
  readonly signal: AbortSignal;
}

/** Local draft state (daemon/draft-state.ts) seen through the two calls used here. */
export interface LocalDraft {
  match(kind: DraftKind, revision: string, text: string): unknown;
  cancel(kind: DraftKind, revision: string): boolean;
}

export type Outcome =
  | { state: "committed"; approvalId: string; revision: string; decision: "APPROVED" | "REJECTED";
      receiptRef: string; decidedAtMs: number; words?: Words; authorizes: false }
  | { state: "invalidated"; approvalId: string; revision: string; authorizes: false }
  | { state: "denied"; authorizes: false };

const denied = (): Outcome => ({ state: "denied", authorizes: false });

export type PublishResult =
  | { ok: true; approvalId: string; authorizes: false }
  | { ok: false; reason: "disabled" | "lease" | "local" | "rejected" | "unknown"; authorizes: false };
export type AbortResult = { localCancelled: boolean; remote: "done" | "skipped" | "failed"; authorizes: false };

export interface ClientOptions {
  lease: OwnerLease;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/** Names a published draft to a later owner session: its revision, digest and work session. */
export interface DraftProof { revision: string; digest: string; sessionId: string }

async function readJson(response: Response, limit: number) {
  if (response.redirected || response.status !== 200 || !response.body ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > limit) { void response.body.cancel().catch(() => {}); return undefined; }
    chunks.push(Buffer.from(chunk));
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

const exactKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every(k => k in value);

export function createArtifactReviewClient(options: ClientOptions) {
  const { lease } = options;
  const words = reviewWordsEnabled(options.env);
  const named = words ? { version: WORDS_VERSION } : {};
  const request = options.fetchImpl ?? fetch;

  // The lease must be live, within five minutes of issue, and point at an official https API.
  function ready() {
    if (!artifactReviewEnabled(options.env)) return undefined;
    const handle = lease.handle();
    let base: URL;
    try { base = new URL(lease.apiUrl); } catch { return undefined; }
    if (!handle || !/^[a-f0-9]{64}$/.test(handle) || !lease.token || lease.signal.aborted || !lease.current() ||
        Date.now() >= lease.expiresAtMs || lease.expiresAtMs - Date.now() > LEASE_MS || base.protocol !== "https:" || base.port || base.search || base.hash ||
        base.username || base.password || !(OFFICIAL_API_HOSTS as readonly string[]).includes(base.hostname)) return undefined;
    return { handle, base: base.origin + base.pathname.replace(/\/$/, "") };
  }

  // `ended` is true when a request left but its lease ended before the answer
  // was trusted, so a write may have taken effect that the caller cannot see.
  let ended = false;
  // The platform's own refusal: nothing was stored.
  let refused = false;
  // The sign-in of this session is not taken any more: nothing was stored either.
  let signedOut = false;
  async function post(path: string, body: unknown, limit = MAX_RESPONSE) {
    ended = refused = signedOut = false;
    const live = ready();
    if (!live) return undefined;
    const url = live.base + path;
    try {
      const response = await request(url, {
        method: "POST", redirect: "error", credentials: "omit",
        signal: AbortSignal.any([lease.signal, AbortSignal.timeout(10_000)]),
        headers: { Authorization: "Bearer " + lease.token, "Content-Type": "application/json", [HANDLE_HEADER]: live.handle },
        body: JSON.stringify(body),
      });
      if (response.url && response.url !== url) { void response.body?.cancel().catch(() => {}); return undefined; }
      refused = response.status === 403 && !response.redirected;
      signedOut = response.status === 401 && !response.redirected;
      // The lease may have ended while the request was in flight.
      const json = await readJson(response, limit);
      if (lease.signal.aborted || !lease.current() || Date.now() >= lease.expiresAtMs) { ended = true; return undefined; }
      return json;
    } catch { ended = !!lease.signal.aborted; return undefined; }
  }

  const aborted = new Set<string>();
  return {
    /** The last request got no word of the platform about the draft: a lost connection, a fault, or a sign-in that is over. */
    unheard: () => !refused,
    signedOut: () => signedOut,

    /** Owner-side committed readback. Anything unexpected, an ended lease and
     * an expired but unclosed review (the platform answers 403) all read as denied. */
    async outcome(approvalId: string, draft?: DraftProof): Promise<Outcome> {
      if (!UUID.test(approvalId)) return denied();
      const r = await post(REVIEW_BASE + "/outcome", { approvalId, ...named, ...(draft ? { draft } : {}) }, words ? MAX_WORDS_RESPONSE : MAX_RESPONSE);
      const spoken = words && r?.version === WORDS_VERSION;
      if (!r || (!spoken && r.version !== VERSION) || r.approvalId !== approvalId || r.executes !== false ||
          typeof r.revision !== "string" || !UUID.test(r.revision) || (draft && r.revision !== draft.revision)) return denied();
      if (!spoken && r.decision === "INVALIDATED" && r.committed === false && exactKeys(r, ["version", "approvalId", "revision", "executes", "decision", "committed"]))
        return { state: "invalidated", approvalId, revision: r.revision, authorizes: false };
      if (((!spoken && r.decision === "APPROVED") || r.decision === "REJECTED") && r.committed === true &&
          exactKeys(r, ["version", "approvalId", "revision", "executes", "decision", "committed", "receiptRef", "decidedAtMs", ...(spoken ? ["words", "wordsDigest"] : [])]) &&
          (!spoken || ((r.words === null || typeof r.words === "string") && typeof r.wordsDigest === "string" && HASH.test(r.wordsDigest))) &&
          typeof r.receiptRef === "string" && /^[0-9a-f]{32}$/.test(r.receiptRef) &&
          typeof r.decidedAtMs === "number" && Number.isSafeInteger(r.decidedAtMs) && r.decidedAtMs > 0)
        return { state: "committed", approvalId, revision: r.revision, decision: r.decision,
          receiptRef: r.receiptRef, decidedAtMs: r.decidedAtMs,
          ...(spoken ? { words: wordsOf(r.words as string | null, r.wordsDigest as string) } : {}), authorizes: false };
      return denied();
    },

    /** Publish the complete cleared draft. Refuses unless the text still matches
     * the local ready draft. The review hangs on the named workflow. The platform takes each revision once, so the same draft
     * published again carries `sentAs`; the local revision stays. */
    async publish(pipelineId: string, draft: { kind: DraftKind; sessionId: string; revision: string; text: string; sentAs?: string }, local: LocalDraft,
      replaces: string | null = null): Promise<PublishResult> {
      const no = (reason: Exclude<PublishResult, { ok: true }>["reason"]): PublishResult => ({ ok: false, reason, authorizes: false });
      if (!artifactReviewEnabled(options.env)) return no("disabled");
      if (!PIPELINE.test(pipelineId) || !UUID.test(draft.revision) || (draft.sentAs !== undefined && !UUID.test(draft.sentAs)) || (replaces !== null && !UUID.test(replaces)) || !draft.sessionId.trim() ||
          !draft.text.trim() || draft.text.length > MAX_TEXT || UNSHOWABLE.test(draft.text) || Buffer.byteLength(draft.text) > 1_000_000 || Buffer.from(draft.text).toString("utf8") !== draft.text) return no("local");
      try { local.match(draft.kind, draft.revision, draft.text); } catch { return no("local"); }
      if (!ready()) return no("lease");
      const digest = createHash("sha256").update(draft.text, "utf8").digest("hex");
      aborted.delete(draft.revision);
      const { kind, sessionId, revision, text, sentAs = revision } = draft;
      const r = await post(REVIEW_BASE + "/publish", { pipelineId, replaces, ...named, draft: { kind, sessionId, revision: sentAs, digest, text } });
      if (!r || !exactKeys(r, ["approvalId"]) || typeof r.approvalId !== "string" || !UUID.test(r.approvalId))
        return no(signedOut ? "lease" : refused && !ended ? "rejected" : "unknown");
      // An abort or a replacement of the local draft during the request wins:
      // never report a published review for a draft that is no longer current.
      let current = !aborted.has(revision);
      if (current) try { local.match(kind, revision, text); } catch { current = false; }
      if (!current) {
        // Withdrawn, or it may still be signed.
        return no((await post(REVIEW_BASE + "/abort", { revision: sentAs, approvalId: r.approvalId }))?.aborted === true ? "local" : "unknown");
      }
      return { ok: true, approvalId: r.approvalId, authorizes: false };
    },

    /** Take back one publishing and keep the local draft. True: nobody signed it, and nobody can any more. */
    async withdraw(revision: string, approvalId?: string): Promise<boolean> {
      return UUID.test(revision) && (await post(REVIEW_BASE + "/abort", { revision, ...(approvalId && UUID.test(approvalId) ? { approvalId } : {}) }))?.aborted === true;
    },

    /** Abort. The local draft is invalidated first and unconditionally, so a
     * late remote failure can never leave a locally usable stale draft. */
    async abort(kind: DraftKind, revision: string, local: LocalDraft, approvalId?: string): Promise<AbortResult> {
      let localCancelled = false;
      aborted.add(revision);
      try { localCancelled = local.cancel(kind, revision); } catch { /* unavailable local state is not a cancel */ }
      if (!artifactReviewEnabled(options.env) || !UUID.test(revision)) return { localCancelled, remote: "skipped", authorizes: false };
      const r = await post(REVIEW_BASE + "/abort", { revision, ...(approvalId && UUID.test(approvalId) ? { approvalId } : {}) });
      return { localCancelled, remote: r?.aborted === true ? "done" : "failed", authorizes: false };
    },
  };
}
