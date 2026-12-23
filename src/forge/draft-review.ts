import { createReadStream } from "node:fs";
import { draftInput, draftState } from "../daemon/draft-state";
import type { DraftKind } from "../daemon/review-draft";
import { textDigest } from "../daemon/turn-rewind";
import { createArtifactReviewClient, MAX_TEXT, PIPELINE, UUID, type LocalDraft, type Outcome, type OwnerLease } from "./artifact-review-client";
import { apiFetch } from "./client";
import type { Config } from "./config";
import { EXIT } from "./exit-codes";
import { t } from "./locale";
import type { PairingInput } from "./owner-enrollment";
import { createOwnerSession } from "./relay-owner";

// KOD-07 (BRA-434): `braavo code --draft-review` and `--draft-outcome`. Contract: docs/artifact-review-client.md.
// The phone's answer is shown and nothing more: no run starts, resumes or continues from it.
export const draftReviewUsage = "usage: BRAAVO_ARTIFACT_REVIEW=true BRAAVO_PAIRING_OWNER=1 braavo code --draft-review <name> <dir> PLAN|SPEC <revision> <workflow> <file>" +
  " | --draft-outcome <name> <dir> PLAN|SPEC <revision> <approval> (TTY)";
const POLL_MS = 3_000;
/** Left at the end of the session to withdraw a draft nobody decided on. */
const RESERVE_MS = 20_000;

interface Draft { kind: DraftKind; sessionId: string; revision: string; text: string }
export type ReviewEnd = { state: "decided" | "withdrawn" | "unsent" | "unknown"; approvalId?: string; outcome?: Outcome };

export async function reviewDraft(lease: OwnerLease, pipelineId: string, draft: Draft, local: LocalDraft, options: {
  stop: AbortSignal; waiting(): void; wait(ms: number, signal: AbortSignal): Promise<void>; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv;
}): Promise<ReviewEnd> {
  const client = createArtifactReviewClient({ lease, fetchImpl: options.fetchImpl, env: options.env });
  const sent = await client.publish(pipelineId, draft, local);
  if (!sent.ok) {
    if (sent.reason === "unknown") return { state: "unknown" };
    // The answer may have been lost on the way: withdraw whatever arrived. A revision that never arrived is refused there.
    if (sent.reason === "rejected") await client.abort(draft.kind, draft.revision, local);
    return { state: "unsent" };
  }
  const { approvalId } = sent;
  options.waiting();
  const ended = (outcome: Outcome): ReviewEnd | undefined => outcome.state === "committed" ? { state: "decided", approvalId, outcome }
    : outcome.state === "invalidated" ? { state: "withdrawn", approvalId, outcome } : undefined;
  while (!options.stop.aborted && !lease.signal.aborted && lease.current() && Date.now() < lease.expiresAtMs - RESERVE_MS) {
    await options.wait(POLL_MS, AbortSignal.any([options.stop, lease.signal]));
    const end = ended(await client.outcome(approvalId));
    if (end) return end;
  }
  // Read once more after the withdrawal: a signature that arrived first stands, and is what the person must be told.
  await client.abort(draft.kind, draft.revision, local, approvalId);
  return ended(await client.outcome(approvalId)) ?? { state: "unknown", approvalId };
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>(done => {
  if (signal.aborted) return done();
  const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); done(); };
  const timer = setTimeout(finish, ms);
  signal.addEventListener("abort", finish, { once: true });
});

export async function draftReviewCommand(argv: string[], io: {
  cfg: Config; config: string; read: PairingInput; say(line: string): void; print(value: unknown): void;
  fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; wait?: typeof pause;
}): Promise<number | undefined> {
  const [mode, name, dir, kind, revision, target, file] = argv;
  const review = mode === "--draft-review";
  if (argv.length !== (review ? 7 : 6) || argv.slice(1).some(a => a.startsWith("--") || !a.trim()) || (kind !== "PLAN" && kind !== "SPEC") ||
      !UUID.test(revision) || !(review ? PIPELINE : UUID).test(target)) return undefined;
  const { cfg, say, print } = io;
  const local = () => { say(t("Local draft unavailable or changed. Nothing sent or approved.")); return EXIT.GENERAL; };
  let store: ReturnType<typeof draftState>;
  try { store = draftState(io.config, dir, name); } catch { return local(); }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.on("SIGINT", interrupt);
  try {
    let text = "";
    let digest = "";
    try {
      // Checked before any password is asked for. The name is the draft's work session, so a later sign-in can name it again.
      if (review) {
        text = await draftInput(createReadStream(file));
        store.match(kind, revision, text);
        digest = textDigest(text);
      } else {
        const row = store.read();
        if (row.kind !== kind || row.revision !== revision || !row.digest) return local();
        digest = row.digest;
      }
    } catch { return local(); }
    if (text.length > MAX_TEXT) {
      say(t("The draft is longer than {0} characters. Nothing was sent.", MAX_TEXT));
      return EXIT.GENERAL;
    }
    // Shows which workflow the review hangs on, and renews an old sign-in before the pairing session starts.
    if (review) {
      const workflow = await apiFetch("/pipelines/" + target, { cfg, raw: true, fetchImpl: io.fetchImpl }).catch(() => undefined);
      if (workflow?.status !== 200) {
        say(t("The workflow could not be read. Nothing was sent."));
        return EXIT.GENERAL;
      }
    }
    let end: ReviewEnd | undefined;
    const owner = createOwnerSession(cfg, io.fetchImpl ?? fetch, undefined, review ? io.read : undefined, async lease => {
      if (review) {
        end = await reviewDraft(lease, target, { kind, sessionId: name, revision, text }, store, { stop: stop.signal, fetchImpl: io.fetchImpl,
          env: io.env, wait: io.wait ?? pause,
          waiting: () => say(t("Waiting for the phone. Read the whole draft there, then approve or reject it. Ctrl+C withdraws it.")) });
      } else {
        const outcome = await createArtifactReviewClient({ lease, fetchImpl: io.fetchImpl, env: io.env })
          .outcome(target, { revision, digest, sessionId: name });
        end = { approvalId: target, outcome, state: outcome.state === "committed" ? "decided" : outcome.state === "invalidated" ? "withdrawn" : "unknown" };
      }
    });
    const detach = owner.attach("draft-review");
    try { await owner.open((signal, origin) => io.read(signal, origin + " · " + t("Password: "))); } finally { detach(); }
    if (!end) {
      say(t("Owner session unavailable. No automatic retry."));
      return stop.signal.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL;
    }
    const { state, approvalId, outcome } = end;
    const committed = outcome?.state === "committed" ? outcome : undefined;
    print({ state, kind, revision, digest, ...(approvalId ? { approvalId } : {}),
      ...(committed ? { decision: committed.decision, receiptRef: committed.receiptRef, decidedAtMs: committed.decidedAtMs } : {}), authorized: false });
    say(committed ? committed.decision === "APPROVED" ? t("Approved on the phone. Nothing was started.") : t("Rejected on the phone. Nothing was started.")
      : state === "withdrawn" ? t("This draft was withdrawn or replaced before anyone decided. Create a new one to ask again.")
      : state === "unsent" ? t("The draft could not be sent. Create a new one to ask again.")
      : t("The result is unknown. Nothing was started. It can be read later with --draft-outcome and the approval number."));
    return committed?.decision === "APPROVED" ? EXIT.OK : stop.signal.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL;
  } finally {
    process.off("SIGINT", interrupt);
    store.close();
  }
}
