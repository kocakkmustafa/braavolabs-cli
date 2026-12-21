import { createHash } from "node:crypto";
import type { DraftKind } from "../daemon/review-draft";
import { OFFICIAL_API_HOSTS } from "./config";

// KOD-07 (BRA-434) CLI client for the signed plan/spec review (platform
// artifact-review.v1). OFF by default and not mounted in any command.
//
// Authority model, all of it deliberate:
// - The owner side proves itself with the live 5-minute owner pairing session
//   (Bearer token plus the single-use pairing handle header). There is no
//   durable origin identity: once the lease ends, an outcome can no longer be
//   read and the answer is "denied", same as an expired but unclosed review.
// - Neither a preview nor an outcome authorizes execution. Every result carries
//   `authorizes: false`; nothing here resumes, dispatches or continues a run.
// - Publish sends the complete cleared draft only when it still matches the
//   local ready draft. Abort always invalidates the local draft first.

export const REVIEW_BASE = "/artifact-review/v1";
const HANDLE_HEADER = "X-Braavo-Pairing-Handle";
const VERSION = "artifact-review.v1";
const MAX_TEXT = 32_768;
const MAX_RESPONSE = 4_096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROUTE = /^\/[A-Za-z0-9/_-]{1,128}$/;
const LEASE_MS = 300_000;

export function artifactReviewEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.BRAAVO_ARTIFACT_REVIEW === "true";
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
  | {
      state: "committed";
      approvalId: string;
      revision: string;
      decision: "APPROVED" | "REJECTED";
      receiptRef: string;
      decidedAtMs: number;
      authorizes: false;
    }
  | { state: "invalidated"; approvalId: string; revision: string; authorizes: false }
  | { state: "denied"; authorizes: false };

const denied = (): Outcome => ({ state: "denied", authorizes: false });

export type PublishResult =
  | { ok: true; approvalId: string; authorizes: false }
  | {
      ok: false;
      reason: "disabled" | "lease" | "producer-route" | "local" | "rejected" | "unknown";
      authorizes: false;
    };
export type AbortResult = { localCancelled: boolean; remote: "done" | "skipped" | "failed"; authorizes: false };

export interface ClientOptions {
  lease: OwnerLease;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Platform route that stores the cleared draft and publishes the review.
   * The platform has not mounted one (#740 has only /preview, /decide and
   * /outcome), so there is no default and publish refuses until one exists. */
  producer?: { publishPath: string; abortPath: string };
}

async function readJson(response: Response) {
  if (
    response.redirected ||
    response.status !== 200 ||
    !response.body ||
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  ) {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > MAX_RESPONSE) {
      void response.body.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(Buffer.from(chunk));
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const exactKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((k) => k in value);

export function createArtifactReviewClient(options: ClientOptions) {
  const { lease } = options;
  const request = options.fetchImpl ?? fetch;

  // The lease must be live, within five minutes of issue, and point at an official https API.
  function ready() {
    if (!artifactReviewEnabled(options.env)) return undefined;
    const handle = lease.handle();
    let base: URL;
    try {
      base = new URL(lease.apiUrl);
    } catch {
      return undefined;
    }
    if (
      !handle ||
      !/^[a-f0-9]{64}$/.test(handle) ||
      !lease.token ||
      lease.signal.aborted ||
      !lease.current() ||
      Date.now() >= lease.expiresAtMs ||
      lease.expiresAtMs - Date.now() > LEASE_MS ||
      base.protocol !== "https:" ||
      base.port ||
      base.search ||
      base.hash ||
      base.username ||
      base.password ||
      !(OFFICIAL_API_HOSTS as readonly string[]).includes(base.hostname)
    )
      return undefined;
    return { handle, base: base.origin + base.pathname.replace(/\/$/, "") };
  }

  // `ended` is true when a request left but its lease ended before the answer
  // was trusted, so a write may have taken effect that the caller cannot see.
  let ended = false;
  async function post(path: string, body: unknown) {
    ended = false;
    const live = ready();
    if (!live || !ROUTE.test(path)) return undefined;
    const url = live.base + path;
    try {
      const response = await request(url, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.any([lease.signal, AbortSignal.timeout(10_000)]),
        headers: {
          Authorization: "Bearer " + lease.token,
          "Content-Type": "application/json",
          [HANDLE_HEADER]: live.handle,
        },
        body: JSON.stringify(body),
      });
      if (response.url && response.url !== url) {
        void response.body?.cancel().catch(() => {});
        return undefined;
      }
      // The lease may have ended while the request was in flight.
      const json = await readJson(response);
      if (lease.signal.aborted || !lease.current() || Date.now() >= lease.expiresAtMs) {
        ended = true;
        return undefined;
      }
      return json;
    } catch {
      ended = !!lease.signal.aborted;
      return undefined;
    }
  }

  const aborted = new Set<string>();
  return {
    /** Owner-side committed readback. Anything unexpected, an ended lease and
     * an expired but unclosed review (the platform answers 403) all read as denied. */
    async outcome(approvalId: string): Promise<Outcome> {
      if (!UUID.test(approvalId)) return denied();
      const r = await post(REVIEW_BASE + "/outcome", { approvalId });
      if (
        !r ||
        r.version !== VERSION ||
        r.approvalId !== approvalId ||
        r.executes !== false ||
        typeof r.revision !== "string" ||
        !UUID.test(r.revision)
      )
        return denied();
      if (
        r.decision === "INVALIDATED" &&
        r.committed === false &&
        exactKeys(r, ["version", "approvalId", "revision", "executes", "decision", "committed"])
      )
        return { state: "invalidated", approvalId, revision: r.revision, authorizes: false };
      if (
        (r.decision === "APPROVED" || r.decision === "REJECTED") &&
        r.committed === true &&
        exactKeys(r, [
          "version",
          "approvalId",
          "revision",
          "executes",
          "decision",
          "committed",
          "receiptRef",
          "decidedAtMs",
        ]) &&
        typeof r.receiptRef === "string" &&
        /^[0-9a-f]{32}$/.test(r.receiptRef) &&
        typeof r.decidedAtMs === "number" &&
        Number.isSafeInteger(r.decidedAtMs) &&
        r.decidedAtMs > 0
      )
        return {
          state: "committed",
          approvalId,
          revision: r.revision,
          decision: r.decision,
          receiptRef: r.receiptRef,
          decidedAtMs: r.decidedAtMs,
          authorizes: false,
        };
      return denied();
    },

    /** Publish the complete cleared draft. Refuses unless the text still matches
     * the local ready draft, and unless the platform supplies a producer route. */
    async publish(
      draft: { kind: DraftKind; sessionId: string; revision: string; text: string },
      local: LocalDraft,
      replaces: string | null = null,
    ): Promise<PublishResult> {
      const no = (reason: Exclude<PublishResult, { ok: true }>["reason"]): PublishResult => ({
        ok: false,
        reason,
        authorizes: false,
      });
      if (!artifactReviewEnabled(options.env)) return no("disabled");
      if (!options.producer) return no("producer-route");
      if (
        !UUID.test(draft.revision) ||
        (replaces !== null && !UUID.test(replaces)) ||
        !draft.sessionId.trim() ||
        !draft.text.trim() ||
        draft.text.length > MAX_TEXT ||
        Buffer.byteLength(draft.text) > 1_000_000 ||
        Buffer.from(draft.text).toString("utf8") !== draft.text
      )
        return no("local");
      try {
        local.match(draft.kind, draft.revision, draft.text);
      } catch {
        return no("local");
      }
      if (!ready()) return no("lease");
      const digest = createHash("sha256").update(draft.text, "utf8").digest("hex");
      aborted.delete(draft.revision);
      const { kind, sessionId, revision, text } = draft;
      const r = await post(options.producer.publishPath, {
        replaces,
        draft: { kind, sessionId, revision, digest, text },
      });
      if (!r || !exactKeys(r, ["approvalId"]) || typeof r.approvalId !== "string" || !UUID.test(r.approvalId))
        return no(ended ? "unknown" : "rejected");
      // An abort or a replacement of the local draft during the request wins:
      // never report a published review for a draft that is no longer current.
      let current = !aborted.has(revision);
      if (current)
        try {
          local.match(kind, revision, text);
        } catch {
          current = false;
        }
      if (!current) {
        await post(options.producer.abortPath, { revision, approvalId: r.approvalId });
        return no("local");
      }
      return { ok: true, approvalId: r.approvalId, authorizes: false };
    },

    /** Abort. The local draft is invalidated first and unconditionally, so a
     * late remote failure can never leave a locally usable stale draft. */
    async abort(kind: DraftKind, revision: string, local: LocalDraft, approvalId?: string): Promise<AbortResult> {
      let localCancelled = false;
      aborted.add(revision);
      try {
        localCancelled = local.cancel(kind, revision);
      } catch {
        /* unavailable local state is not a cancel */
      }
      if (!artifactReviewEnabled(options.env) || !options.producer || !UUID.test(revision))
        return { localCancelled, remote: "skipped", authorizes: false };
      const r = await post(options.producer.abortPath, {
        revision,
        ...(approvalId && UUID.test(approvalId) ? { approvalId } : {}),
      });
      return { localCancelled, remote: r ? "done" : "failed", authorizes: false };
    },
  };
}
