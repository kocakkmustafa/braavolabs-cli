/**
 * SOH-06: the question whether a run may remember something, in the terminal: after `braavo run` and with
 * `braavo run-memory <runId>`. The server decides what is asked: an older server, a closed switch or somebody else's run
 * asks nothing. Only a word a person typed after they saw the question is an answer, and it says which one it is ("a1" allows,
 * "r1" takes back), so that the same word twice never turns a yes into a no or back.
 */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { ApiError, apiFetch, captureSession, isCurrentSession, SessionChangedError, SessionEndedError, type FetchLike } from "./client";
import { isConfigOwnerCurrent, type Config } from "./config";
import { clockText, t } from "./locale";
import { answerConsent, parseMemoryAsks, readConsent, runMemoryState, type Ask, type Consent } from "./memory-consent";
import { wrapWords } from "./terminal-text";

const TIMEOUT_MS = 15_000;
/** When something the person did not cause appears on the screen, what they type just then was meant for something else. */
export const SETTLE_MS = 800;

/** The keyboard for as long as the question stands. What is typed while nobody asks is dropped, not kept for the next question. */
export interface Answers {
  /** One line; null when the input is closed. */
  ask(prompt: string): Promise<string | null>;
  /** Drops what is typed for a moment. */
  settle(ms: number): Promise<void>;
  close(): void;
}

export function openAnswers(signal: AbortSignal, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WriteStream = process.stdout,
  interrupt: () => void = () => { process.emit("SIGINT", "SIGINT"); }): Answers {
  let waiting: ((line: string | null) => void) | undefined;
  let closed = false;
  // Nothing dropped is shown either.
  const screen = new Writable({ write(chunk, _encoding, done) { if (waiting) output.write(chunk); done(); } });
  Object.defineProperty(screen, "columns", { get: () => output.columns });
  const give = (line: string | null) => { const to = waiting; waiting = undefined; to?.(line); };
  const end = () => { closed = true; give(null); };
  // Before readline hears of it: it would hand over the beginning of a word as if Enter had been pressed.
  input.once("end", end);
  const rl = createInterface({ input, output: screen, terminal: true, historySize: 0 });
  rl.on("line", give);
  rl.once("close", end);
  rl.on("SIGINT", interrupt);
  const until = <T>(work: Promise<T>) => new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
  return {
    ask: prompt => until(new Promise(resolve => {
      if (closed) return resolve(null);
      // The beginning of a word that was typed before this question is not the beginning of its answer. Emptied directly:
      // on a simple terminal (TERM=dumb) readline knows no key for it. Nor has it any rows to wipe: none of it was shown.
      Object.assign(rl, { line: "", prevRows: 0 });
      waiting = resolve;
      rl.setPrompt(prompt);
      rl.prompt();
    })),
    settle: ms => {
      let timer: ReturnType<typeof setTimeout>;
      return until(new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })).finally(() => clearTimeout(timer));
    },
    close: () => { waiting = undefined; input.removeListener("end", end); rl.close(); },
  };
}

interface Question {
  ask: Ask;
  seen: Consent | null;
  /** "look": the last look had no answer. Else the state in which an answer was refused; in another state that is over. */
  failed: string | null;
}
const stateOf = (consent: Consent) => `${consent.state} ${consent.revision}`;
const isOpen = (q: Question) => q.seen?.state === "ACCEPT";

/** An answer that will not be another one the next time; silence, a fault of the server or an ended sign-in (401) is none. */
const final = (error: unknown) => error instanceof ApiError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);

export const laterText = (runId: string) => t("Closing this question does not stop the run. To answer later: {0}", `braavo run-memory ${runId}`);

/** Ctrl-C while an answer was on its way: nobody knows here whether it arrived. */
export const sentText = (runId: string) => t("Your answer may still have arrived. To look at it: {0}", `braavo run-memory ${runId}`);

export interface MemoryAskOptions {
  cfg: Config;
  runId: string;
  /** The run was started just now: where nothing is asked or the server does not answer, nothing is said. */
  started?: boolean;
  /** The company the run was started in, when the server named it; a run of another one is never asked about. */
  companyId?: string;
  signal: AbortSignal;
  open: () => Answers;
  print: (text: string) => void;
  width?: () => number | undefined;
  /** An answer is on its way (true) or its fate is known (false). */
  sending?: (now: boolean) => void;
  fetchImpl?: FetchLike;
  settleMs?: number;
  /** After a start the whole first look has this long, so that a silent server does not hold the terminal. */
  firstLookMs?: number;
}

export async function askMemory(o: MemoryAskOptions): Promise<void> {
  const { cfg, runId, signal } = o;
  const owner = captureSession(cfg);
  const print = (text: string) => o.print(wrapWords(text, o.width?.()));
  let companyId = o.companyId ?? "";
  let refused = false; // an agent of the run wanted to keep something without a yes
  let questions: Question[] = [];
  let onWay: Question | undefined; // its answer was sent, and nobody knows yet whether it arrived
  let bound = o.started ? AbortSignal.any([signal, AbortSignal.timeout(o.firstLookMs ?? TIMEOUT_MS)]) : signal;

  /** Every request belongs to the sign-in the question was made for. */
  async function request(path: string, body?: object): Promise<unknown> {
    const check = () => { signal.throwIfAborted(); if (!isCurrentSession(cfg, owner) || !isConfigOwnerCurrent(cfg)) throw new SessionChangedError(); };
    check();
    const answer = await apiFetch(path, { cfg, method: body ? "POST" : "GET", body, signal: bound, timeoutMs: TIMEOUT_MS, fetchImpl: o.fetchImpl });
    check();
    return answer;
  }
  const consent = (body: object) => request("/memory/capture-consent", body);
  const scope = (q: Question) => ({ companyId, runId, ask: q.ask });
  /** What went wrong on the way is looked at again; a stop or another sign-in ends the question. */
  const passing = (error: unknown): null => {
    if (signal.aborted) throw signal.reason;
    if (error instanceof SessionChangedError || error instanceof SessionEndedError) throw error;
    return null;
  };

  const way = (q?: Question) => { if (q !== onWay) { onWay = q; o.sending?.(!!q); } };
  async function read(q: Question): Promise<Consent | null> {
    const now = await readConsent(consent, scope(q)).catch(passing);
    if (now) { q.seen = now; if (onWay === q) way(); }
    q.failed = !now ? "look" : q.failed === "look" ? null : q.failed;
    return now;
  }
  /** Looks at the run and at every question. False: nothing is asked, now and later. */
  async function look(): Promise<boolean> {
    const run = runMemoryState(await request(`/runs/${encodeURIComponent(runId)}`));
    if (run.runId !== runId || !run.companyId || (companyId && run.companyId !== companyId)) return false;
    // Nothing is kept for a run that is over.
    if (run.status === "COMPLETED" || run.status === "CANCELLED") return false;
    companyId = run.companyId;
    const raw = await request(`/memory/options?companyId=${encodeURIComponent(companyId)}&runId=${encodeURIComponent(runId)}`)
      .catch(error => { if (final(error)) return null; throw error; });
    const asks = parseMemoryAsks(raw, companyId);
    if (!asks?.length) return false;
    refused = run.refused;
    questions = asks.map(ask => questions.find(q => q.ask.name === ask.name) ?? { ask, seen: null, failed: null });
    await Promise.all(questions.map(read));
    return true;
  }
  async function answer(q: Question, before: Consent, allow: boolean): Promise<void> {
    q.failed = null;
    let declined = false;
    way(q);
    const next = await answerConsent(consent, scope(q), before, allow).catch(error => { declined = final(error); return passing(error); });
    if (next || declined) way();
    if (next) { q.seen = next; return; }
    // The answer may be lost and the choice still made. A yes that was used at once did go through as well.
    const now = await read(q);
    const through = now && (now.state === (allow ? "ACCEPT" : "REVOKE") || (allow && !declined && now.state === "USED" && now.revision !== before.revision));
    if (now && !through) q.failed = stateOf(now);
  }

  const keys = () => print(`[Enter] ${t("Refresh")}   [q] ${t("Close")}`);
  function draw() {
    if (refused) print(t("An agent wanted to remember something and did not have your yes."));
    questions.forEach((q, i) => {
      print(`  ${t(q.ask.what)}   ${isOpen(q) ? `[r${i + 1}] ${t("Take back")}` : `[a${i + 1}] ${t(q.seen ? "Allow once" : "Try again")}`}`);
      const { seen, failed } = q;
      if (seen && isOpen(q)) print(`    ${t("Allowed until {0}", clockText(seen.expiresAtMs))}`);
      else if (seen?.state === "USED") print(`    ${t("Used. One entry was kept.")}`);
      else if (seen?.state === "EXPIRED") print(`    ${t("The time is over. Nothing was kept.")}`);
      if (failed === "look" || (seen && failed === stateOf(seen))) print(`    ${t("This did not go through. Look at the state, then choose again.")}`);
    });
    keys();
  }
  /** What the words "a1" and "r1" mean on the screen. */
  const meaning = () => JSON.stringify(questions.map(q => [q.ask.name, q.seen && stateOf(q.seen)]));

  let asked: boolean;
  try { asked = await look(); bound = signal; }
  catch (error) {
    if (signal.aborted || !o.started) throw error;
    return;
  }
  const over = () => print(t("There is nothing left to ask about this run."));
  if (!asked) { if (!o.started) over(); return; }

  print(t("May this run remember something?"));
  print(t("Without your yes, nothing is kept. A yes is good for one entry and for five minutes. The entry then waits for a review."));
  const answers = o.open();
  try {
    let known = "";
    for (;;) {
      draw();
      if (known !== meaning()) await answers.settle(o.settleMs ?? SETTLE_MS);
      let line = await answers.ask("> ");
      // Any other word is no answer, and nothing is sent for it.
      while (line !== null && !/^\s*(?:|q|[ar][1-9])\s*$/i.test(line)) { keys(); line = await answers.ask("> "); }
      const word = line?.trim().toLowerCase();
      if (word === undefined) o.print(""); // the line of the question is still open
      if (word === undefined || word === "q") return print(laterText(runId));
      known = meaning();
      const q = word ? questions[Number(word[1]) - 1] : undefined, allow = word[0] === "a";
      // Only the answer that stands beside the question; for anything else it is looked at again.
      if (q?.seen && allow !== isOpen(q)) {
        await answer(q, q.seen, allow);
        if (q.seen.state === (allow ? "ACCEPT" : "REVOKE")) known = meaning();
      } else {
        const still = await look().catch(error => {
          if (final(error)) return false;
          passing(error);
          for (const each of questions) each.failed = "look";
          return true;
        });
        if (!still) return over();
      }
    }
  } catch (error) {
    if (signal.aborted) o.print("");
    throw error;
  } finally { answers.close(); }
}
