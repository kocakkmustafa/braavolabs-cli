import { createReadStream, statSync } from "node:fs";
import { draftInput, draftState } from "../daemon/draft-state";
import type { DraftKind } from "../daemon/review-draft";
import { textDigest } from "../daemon/turn-rewind";
import { createArtifactReviewClient, MAX_TEXT, PIPELINE, UNSHOWABLE, UUID, type LocalDraft, type Outcome, type OwnerLease } from "./artifact-review-client";
import { apiFetch } from "./client";
import type { Config } from "./config";
import { EXIT } from "./exit-codes";
import { t } from "./locale";
import type { PairingInput } from "./owner-enrollment";
import { draftHoldsSecret } from "./run-chat";
import { createOwnerSession } from "./relay-owner";

// KOD-07 (BRA-434): `braavo code --draft-review` and `--draft-outcome`. Contract: docs/artifact-review-client.md.
// The phone's answer is shown and nothing more: no run starts, resumes or continues from it.
export const draftReviewUsage = "usage: BRAAVO_ARTIFACT_REVIEW=true BRAAVO_PAIRING_OWNER=1 braavo code --draft-review <name> <dir> PLAN|SPEC <revision> <workflow> <file>" +
  " | --draft-outcome <name> <revision> <approval> <digest> (TTY)";
const POLL_MS = 3_000;
/** Left at the end of the session to withdraw a draft nobody decided on. */
const RESERVE_MS = 20_000;

interface Draft { kind: DraftKind; sessionId: string; revision: string; text: string }
export type ReviewEnd = { state: "decided" | "withdrawn" | "unsent" | "unknown"; approvalId?: string; outcome?: Outcome };

export async function reviewDraft(lease: OwnerLease, pipelineId: string, draft: Draft, local: LocalDraft, options: {
  stop: AbortSignal; waiting(approvalId: string): void; wait(ms: number, signal: AbortSignal): Promise<void>; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv;
}): Promise<ReviewEnd> {
  const client = createArtifactReviewClient({ lease, fetchImpl: options.fetchImpl, env: options.env });
  const sent = await client.publish(pipelineId, draft, local);
  if (!sent.ok) {
    // Refused, or never sent. Anything else may have arrived, or may still arrive: withdraw it, and say so only when that was answered.
    if (sent.reason !== "unknown") return { state: "unsent" };
    return { state: (await client.abort(draft.kind, draft.revision, local)).remote === "done" ? "unsent" : "unknown" };
  }
  const { approvalId } = sent;
  options.waiting(approvalId);
  const ended = (outcome: Outcome): ReviewEnd | undefined => outcome.state === "denied" || outcome.revision !== draft.revision ? undefined
    : outcome.state === "committed" ? { state: "decided", approvalId, outcome } : { state: "withdrawn", approvalId, outcome };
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

interface Io {
  cfg: Config; config: string; read: PairingInput; say(line: string): void; print(value: unknown): void;
  fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; wait?: typeof pause;
}

export async function draftReviewCommand(argv: string[], io: Io): Promise<number | undefined> {
  if (argv.slice(1).some(a => a.startsWith("--") || !a.trim())) return undefined;
  if (argv[0] === "--draft-outcome") return draftOutcome(argv.slice(1), io);
  const [, name, dir, kind, revision, target, file] = argv;
  if (argv.length !== 7 || (kind !== "PLAN" && kind !== "SPEC") || !UUID.test(revision) || !PIPELINE.test(target)) return undefined;
  const { cfg, say } = io;
  const local = () => { say(t("Local draft unavailable or changed. Nothing sent or approved.")); return EXIT.GENERAL; };
  let store: ReturnType<typeof draftState>;
  try { store = draftState(io.config, dir, name); } catch { return local(); }
  const stop = new AbortController();
  // Before the draft leaves, an interrupt ends the session at once; after that it withdraws the draft first.
  let detach = () => {};
  let sending = false;
  const interrupt = () => { stop.abort(); if (!sending) detach(); };
  process.on("SIGINT", interrupt);
  try {
    let text = "";
    let digest = "";
    try {
      // Checked before any password is asked for. The name is the draft's work session, so a later sign-in can name it again.
      if (!statSync(file).isFile()) return local(); // a pipe could wait for ever
      text = await draftInput(createReadStream(file, { signal: stop.signal }));
      store.match(kind, revision, text);
      digest = textDigest(text);
    } catch { return stop.signal.aborted ? EXIT.INTERRUPTED : local(); }
    if (text.length > MAX_TEXT) {
      say(t("The draft is longer than {0} characters. Nothing was sent.", MAX_TEXT));
      return EXIT.GENERAL;
    }
    if (UNSHOWABLE.test(text)) {
      say(t("The draft has hidden direction signs or broken characters, which the phone never shows. Nothing was sent."));
      return EXIT.GENERAL;
    }
    if (draftHoldsSecret(text)) {
      say(t("The draft seems to contain a password or key. Take it out and create a new draft. Nothing was sent."));
      return EXIT.GENERAL;
    }
    // Shows which workflow the review hangs on, and renews an old sign-in before the pairing session starts.
    const workflow = await apiFetch("/pipelines/" + target, { cfg, raw: true, fetchImpl: io.fetchImpl, signal: stop.signal }).catch(() => undefined);
    if (stop.signal.aborted) return EXIT.INTERRUPTED;
    if (workflow?.status !== 200) {
      say(t("The workflow could not be read. Nothing was sent."));
      return EXIT.GENERAL;
    }
    let end: ReviewEnd | undefined;
    const owner = createOwnerSession(cfg, io.fetchImpl ?? fetch, undefined, io.read, async lease => {
      if (stop.signal.aborted) return;
      sending = true;
      end = await reviewDraft(lease, target, { kind, sessionId: name, revision, text }, store, { stop: stop.signal, fetchImpl: io.fetchImpl,
        env: io.env, wait: io.wait ?? pause,
        // The command is said now: when the connection or this window goes, the answer can still be read.
        waiting: approvalId => { say(t("Waiting for the phone. Read the whole draft there, then approve or reject it. Ctrl+C withdraws it."));
          say(["braavo code --draft-outcome", name, revision, approvalId, digest].join(" ")); } });
    });
    detach = owner.attach("draft-review");
    if (stop.signal.aborted) detach();
    try { await owner.open((signal, origin) => io.read(signal, origin + " · " + t("Password: "))); } finally { detach(); }
    return report(end, { kind, revision, digest }, io, stop.signal);
  } finally {
    process.off("SIGINT", interrupt);
    store.close();
  }
}

/** Reads the answer after a new sign-in, without the phone and without the local draft, which a withdrawal already emptied. */
async function draftOutcome(argv: string[], io: Io): Promise<number | undefined> {
  const [name, revision, approvalId, digest] = argv;
  if (argv.length !== 4 || !/^[A-Za-z0-9_-]{1,64}$/.test(name) || !UUID.test(revision) || !UUID.test(approvalId) || !/^[0-9a-f]{64}$/.test(digest)) return undefined;
  const stop = new AbortController();
  let end: ReviewEnd | undefined;
  const owner = createOwnerSession(io.cfg, io.fetchImpl ?? fetch, undefined, undefined, async lease => {
    const outcome = await createArtifactReviewClient({ lease, fetchImpl: io.fetchImpl, env: io.env }).outcome(approvalId, { revision, digest, sessionId: name });
    end = { approvalId, outcome, state: outcome.state === "committed" ? "decided" : outcome.state === "invalidated" ? "withdrawn" : "unknown" };
  });
  const detach = owner.attach("draft-review");
  const interrupt = () => { stop.abort(); detach(); };
  process.on("SIGINT", interrupt);
  try { await owner.open((signal, origin) => io.read(signal, origin + " · " + t("Password: "))); } finally { detach(); process.off("SIGINT", interrupt); }
  return report(end, { revision, digest }, io, stop.signal);
}

function report(end: ReviewEnd | undefined, draft: { kind?: DraftKind; revision: string; digest: string }, { say, print }: Io, stop: AbortSignal) {
  if (!end) {
    say(t("Owner session unavailable. No automatic retry."));
    return stop.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL;
  }
  const { state, approvalId, outcome } = end;
  const committed = outcome?.state === "committed" ? outcome : undefined;
  print({ state, ...draft, ...(approvalId ? { approvalId } : {}),
    ...(committed ? { decision: committed.decision, receiptRef: committed.receiptRef, decidedAtMs: committed.decidedAtMs } : {}), authorized: false });
  say(committed ? committed.decision === "APPROVED" ? t("Approved on the phone. Nothing was started.") : t("Rejected on the phone. Nothing was started.")
    : state === "withdrawn" ? t("This draft was withdrawn or replaced before anyone decided. Create a new one to ask again.")
    : state === "unsent" ? t("The draft could not be sent. Create a new one to ask again.")
    : approvalId ? t("The result is unknown. Nothing was started. It can be read later with --draft-outcome and the approval number.")
    : t("It is not known whether the draft arrived. Nothing was started. It can be signed for five minutes at most; create a new one to ask again."));
  return committed?.decision === "APPROVED" ? EXIT.OK : stop.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL;
}
