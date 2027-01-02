import { randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { marked, openRemarks, type DraftRemarks } from "../daemon/draft-remark";
import { draftInput, draftState } from "../daemon/draft-state";
import type { DraftKind } from "../daemon/review-draft";
import { textDigest } from "../daemon/turn-rewind";
import { createArtifactReviewClient, LEASE_MS, MAX_TEXT, PIPELINE, reviewWordsEnabled, UNSHOWABLE, UUID, type LocalDraft, type Outcome, type OwnerLease, type Words } from "./artifact-review-client";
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
interface Sent { approvalId: string; revision: string; /** After this nobody can sign it any more. */ until: number }
export type ReviewEnd = { state: "decided" | "withdrawn" | "unsent" | "unknown"; approvalId?: string; revision?: string; outcome?: Outcome };

/** One question on the phone, over all its publishings. The text stays on this computer; the platform keeps each publishing for five minutes. */
export interface Question { digest: string; asked: boolean; /** Published, and not known to have ended without an answer. */ sent: Sent[]; closed?: Sent; refusals: number;
  /** By approval, as first read: the platform gives the words once, and an answer may be read more than once. */
  words: Map<string, Words> }
export const question = (text: string): Question => ({ digest: textDigest(text), asked: false, sent: [], refusals: 0, words: new Map() });
/** How a question ends that nobody answered. Unknown as long as one publishing may hold an answer nobody could read. */
export function unanswered({ sent, closed }: Question): ReviewEnd {
  const last = sent.at(-1) ?? closed;
  return last ? { state: sent.length ? "unknown" : "withdrawn", approvalId: last.approvalId, revision: last.revision } : { state: "unsent" };
}
const cancel = (draft: Draft, local: LocalDraft) => { try { local.cancel(draft.kind, draft.revision); } catch { /* already gone */ } };

/** What one sign-in can do for the question. Undefined: nobody answered, and the question is still open; the next sign-in publishes it again. */
export async function reviewDraft(lease: OwnerLease, pipelineId: string, draft: Draft, local: LocalDraft, options: {
  stop: AbortSignal; waiting(sent: Sent): void; again?(seconds: number): void; wait(ms: number, signal: AbortSignal): Promise<void>; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv;
}, ask: Question = question(draft.text)): Promise<ReviewEnd | undefined> {
  const client = createArtifactReviewClient({ lease, fetchImpl: options.fetchImpl, env: options.env });
  let signedOut = false, unheard = false;
  const over = () => signedOut || options.stop.aborted || lease.signal.aborted || !lease.current() || Date.now() >= lease.expiresAtMs - RESERVE_MS;
  const rest = (ms: number) => options.wait(ms, AbortSignal.any([options.stop, lease.signal]));
  const close = (one: Sent) => { ask.sent = ask.sent.filter(s => s !== one); ask.closed = one; };
  const withdraw = async (one: Sent) => { if (await client.withdraw(one.revision, one.approvalId)) close(one); };
  // Every publishing that may still hold an answer is read, matched by the digest of the text. The first answer counts, once.
  // The platform keeps every review and says 403 for one it knows no answer of. Any other status is no word about it (404: the way is switched
  // off there, so publishing would not work either), and as long as a signature may be there, nothing goes out a second time.
  const read = async () => {
    let first: (ReviewEnd & { outcome: { decidedAtMs: number } }) | undefined;
    unheard = false;
    for (const one of ask.sent) {
      const outcome = await client.outcome(one.approvalId, { revision: one.revision, digest: ask.digest, sessionId: draft.sessionId });
      signedOut ||= client.signedOut();
      if (outcome.state === "committed" && outcome.words) {
        const before = ask.words.get(one.approvalId);
        if (before?.digest === outcome.words.digest) outcome.words = before;
        else ask.words.set(one.approvalId, outcome.words);
      }
      if (outcome.state === "denied" && client.unheard()) unheard = true;
      if (outcome.state === "invalidated") close(one);
      else if (outcome.state === "committed" && !(first && first.outcome.decidedAtMs <= outcome.decidedAtMs))
        first = { state: "decided", approvalId: one.approvalId, revision: one.revision, outcome };
    }
    return first;
  };
  const answer = async (): Promise<ReviewEnd | undefined> => {
    const found = await read();
    // Another publishing may hold an earlier answer that could not be read just now: it is asked again before this one counts.
    if (found && unheard && !over()) return undefined;
    const others = found ? ask.sent.filter(s => s.approvalId !== found.approvalId) : [];
    if (!found || !others.length) return found;
    for (const one of others) await withdraw(one);
    return await read() ?? found;
  };

  let mine: Sent | undefined;
  while (!over()) {
    const end = await answer();
    if (end) return end;
    // The platform closed it because its time is over: the next sign-in publishes it again.
    if (mine && !ask.sent.includes(mine)) break;
    // Never two at a time: while an earlier publishing could not be taken back, it is read until nobody can sign it any more.
    if (mine || unheard || ask.sent.some(s => s.until > Date.now())) { await rest(POLL_MS); continue; }
    if (over()) break;
    const first = !ask.asked;
    ask.asked = true;
    const revision = first ? draft.revision : randomUUID();
    const sent = await client.publish(pipelineId, { ...draft, sentAs: revision }, local);
    if (sent.ok) {
      mine = { approvalId: sent.approvalId, revision, until: Date.now() + LEASE_MS + 10_000 };
      ask.sent.push(mine);
      ask.refusals = 0;
      options.waiting(mine);
      await rest(POLL_MS);
      continue;
    }
    if (sent.reason === "lease") { if (first) ask.asked = false; break; }
    if (sent.reason === "local" || sent.reason === "disabled") return unanswered(ask);
    if (sent.reason === "unknown") {
      // It may have arrived, or may still arrive. Only an answered withdrawal says that nobody signed it.
      let gone = await client.withdraw(revision);
      for (let n = 0; !first && !gone && n < 2 && !over(); n++) { await rest(POLL_MS); gone = await client.withdraw(revision); }
      if (first || !gone) { cancel(draft, local); return ask.sent.length ? unanswered(ask) : { state: gone ? "unsent" : "unknown" }; }
    } else if (first) return { state: "unsent" };
    const delay = Math.min(10_000 * 2 ** ask.refusals++, 600_000);
    options.again?.(delay / 1_000);
    await rest(delay);
  }
  if (options.stop.aborted) {
    cancel(draft, local);
    for (const one of ask.sent) await withdraw(one);
    // Read once more after the withdrawal: a signature that arrived first stands, and is what the person must be told.
    return await answer() ?? unanswered(ask);
  }
  if (mine && ask.sent.includes(mine)) await withdraw(mine);
  return answer();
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
  /** The terminal is gone, so nobody can sign in again. */
  gone?(): boolean;
}

/** What became of the words: `kept` for the next draft, only `shown`, `gone` before they could be read, or `unproven`. */
interface Said { state: "kept" | "shown" | "gone" | "unproven"; text?: string }

/** The record of the words for the agent. Without it, or when it fails, the words are still shown. */
function wordsRecord(io: Io): DraftRemarks | undefined {
  if (!reviewWordsEnabled(io.env)) return undefined;
  try { return openRemarks(io.config, true); } catch { return undefined; }
}
const attempt = <T>(step: () => T): T | undefined => { try { return step(); } catch { return undefined; } };

/** Keeps the words as soon as the answer is known: the platform has already erased them. */
function keepWords(remarks: DraftRemarks | undefined, end: ReviewEnd | undefined, digest: string): Said | undefined {
  const words = end?.outcome?.state === "committed" ? end.outcome.words : undefined;
  if (!words || !end?.approvalId) return undefined;
  const { approvalId } = end;
  if (words.state === "unproven") return { state: "unproven" };
  // Read before, perhaps by a command that ended early: they may still wait here.
  const text = words.state === "read" ? words.text : attempt(() => remarks?.kept(approvalId, words.digest));
  if (text === undefined) return { state: "gone" };
  const kept = attempt(() => remarks?.keep(approvalId, digest, text) || remarks?.kept(approvalId, words.digest) !== undefined);
  return { state: kept ? "kept" : "shown", text };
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
  let remarks: DraftRemarks | undefined;
  const interrupt = () => { stop.abort(); if (!sending) detach(); };
  // A closed window takes the draft back too: nobody could read the answer there.
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, interrupt);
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
    const workflow = await apiFetch("/pipelines/" + target, { cfg, raw: true, fetchImpl: io.fetchImpl, signal: stop.signal, validForMs: 2 * LEASE_MS }).catch(() => undefined);
    if (stop.signal.aborted) return EXIT.INTERRUPTED;
    if (workflow?.status !== 200) {
      say(t("The workflow could not be read. Nothing was sent."));
      return EXIT.GENERAL;
    }
    const draft: Draft = { kind, sessionId: name, revision, text }, ask = question(text);
    const wait = io.wait ?? pause;
    const password = (signal: AbortSignal, origin: string) => io.read(signal, origin + " · " + t("Password: "));
    const stillOpen = t("Nobody has answered yet. The question is still open. Sign in to show it on the phone again. Ctrl+C ends it here; on the phone it is gone after five minutes at the latest.");
    remarks = wordsRecord(io);
    const approvals: string[] = [];
    let said: Said | undefined;
    let end: ReviewEnd | undefined;
    let failed = 0;
    // One turn is one sign-in, at most five minutes. A person signs in each time, so nothing is published while nobody is here or the computer sleeps.
    for (let turn = 0; ; turn++) {
      let typed: string | undefined, worked = false;
      if (turn) {
        // Asked before the session starts: it may take hours, and the stored sign-in is renewed after it.
        typed = await io.read(stop.signal, stillOpen + "\n" + new URL(cfg.apiUrl).origin + " · " + t("Password: ")).catch(() => "");
        if (stop.signal.aborted) break;
        if (typed) await apiFetch("/pipelines/" + target, { cfg, raw: true, fetchImpl: io.fetchImpl, signal: stop.signal, validForMs: 2 * LEASE_MS }).catch(() => undefined);
      }
      if (!turn || typed) {
        const owner = createOwnerSession(cfg, io.fetchImpl ?? fetch, undefined, io.read, async lease => {
          if (stop.signal.aborted) return;
          sending = worked = true;
          end = await reviewDraft(lease, target, draft, store, { stop: stop.signal, fetchImpl: io.fetchImpl, env: io.env, wait,
            again: seconds => say(t("The draft was not taken this time. It is sent again in {0} seconds.", seconds)),
            // The command is said now: when the connection or this window goes, the answer can still be read.
            waiting: sent => {
              approvals.push(sent.approvalId);
              attempt(() => remarks?.sent(sent.approvalId, dir, name, kind, text));
              say(t("Waiting for the phone. Read the whole draft there, then approve or reject it. Ctrl+C withdraws it."));
              say(t("This question is there as long as Braavo is open on your computer."));
              say(["braavo code --draft-outcome", name, sent.revision, sent.approvalId, digest].join(" ")); } }, ask);
          said = keepWords(remarks, end, digest);
        });
        detach = owner.attach("draft-review");
        if (stop.signal.aborted) detach();
        try {
          await owner.open((signal, origin) => { const first = typed; typed = undefined; return first ? Promise.resolve(first) : password(signal, origin); });
        } finally { detach(); sending = false; }
      }
      if (end || stop.signal.aborted || (!worked && !ask.asked) || io.gone?.()) break;
      if (worked) failed = 0;
      say(worked ? stillOpen : t("The sign-in did not work. The question is still open."));
      if (!worked) await wait(Math.min(1_000 * 2 ** failed++, 60_000), stop.signal);
      if (stop.signal.aborted) break;
    }
    if (!end && ask.asked) {
      cancel(draft, store);
      end = unanswered(ask);
    }
    if (end && end.state !== "unknown") for (const approval of approvals) attempt(() => remarks?.settle(approval));
    return report(end, { kind, revision, digest }, io, stop.signal, said);
  } finally {
    attempt(() => remarks?.close());
    for (const signal of signals) process.off(signal, interrupt);
    store.close();
  }
}

/** Reads the answer after a new sign-in, without the phone and without the local draft, which a withdrawal already emptied. */
async function draftOutcome(argv: string[], io: Io): Promise<number | undefined> {
  const [name, revision, approvalId, digest] = argv;
  if (argv.length !== 4 || !/^[A-Za-z0-9_-]{1,64}$/.test(name) || !UUID.test(revision) || !UUID.test(approvalId) || !/^[0-9a-f]{64}$/.test(digest)) return undefined;
  const stop = new AbortController();
  const remarks = wordsRecord(io);
  let end: ReviewEnd | undefined;
  let said: Said | undefined;
  const owner = createOwnerSession(io.cfg, io.fetchImpl ?? fetch, undefined, undefined, async lease => {
    const outcome = await createArtifactReviewClient({ lease, fetchImpl: io.fetchImpl, env: io.env }).outcome(approvalId, { revision, digest, sessionId: name });
    end = { approvalId, outcome, state: outcome.state === "committed" ? "decided" : outcome.state === "invalidated" ? "withdrawn" : "unknown" };
    said = keepWords(remarks, end, digest);
    if (end.state !== "unknown") attempt(() => remarks?.settle(approvalId));
  });
  const detach = owner.attach("draft-review");
  const interrupt = () => { stop.abort(); detach(); };
  process.on("SIGINT", interrupt);
  try { await owner.open((signal, origin) => io.read(signal, origin + " · " + t("Password: "))); } finally { detach(); process.off("SIGINT", interrupt); attempt(() => remarks?.close()); }
  return report(end, { revision, digest }, io, stop.signal, said);
}

function report(end: ReviewEnd | undefined, draft: { kind?: DraftKind; revision: string; digest: string }, { say, print }: Io, stop: AbortSignal, said?: Said) {
  if (!end) {
    say(t("Owner session unavailable. No automatic retry."));
    return stop.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL;
  }
  const { state, approvalId, revision, outcome } = end;
  const committed = outcome?.state === "committed" ? outcome : undefined;
  print({ state, ...draft, ...(approvalId ? { approvalId } : {}), ...(revision && revision !== draft.revision ? { publishedRevision: revision } : {}),
    ...(committed ? { decision: committed.decision, receiptRef: committed.receiptRef, decidedAtMs: committed.decidedAtMs } : {}), ...(said ? { words: said.state } : {}), authorized: false });
  say(committed ? committed.decision === "APPROVED" ? t("Approved on the phone. Nothing was started.") : t("Rejected on the phone. Nothing was started.")
    : state === "withdrawn" ? t("This draft was withdrawn or replaced before anyone decided. Create a new one to ask again.")
    : state === "unsent" ? t("The draft could not be sent. Create a new one to ask again.")
    : approvalId ? t("The result is unknown. Nothing was started. It can be read later with --draft-outcome and the approval number.")
    : t("It is not known whether the draft arrived. Nothing was started. It can be signed for five minutes at most; create a new one to ask again."));
  if (said?.text !== undefined) {
    say(t("Your words with the rejection:") + "\n" + marked(said.text, "  | "));
    say(said.state === "kept" ? t("They wait on this computer. The agent gets them with the next draft of the same name and folder.")
      : t("Your words could not be kept on this computer. Add them to the next task yourself."));
  } else if (said) say(said.state === "gone" ? t("There were words with this rejection, but they can no longer be read.")
    : t("The words with this rejection could not be verified, so they are not shown."));
  return committed?.decision === "APPROVED" ? EXIT.OK : stop.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL;
}
