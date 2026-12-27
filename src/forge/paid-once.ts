/**
 * One command is paid once. A request that costs money carries one id. When its answer is lost (connection, time limit,
 * Ctrl+C) and the same command is run again within a quarter of an hour, the same id goes out again: the server gives the
 * first answer instead of doing and charging the work a second time. The id is given up as soon as the server has answered,
 * so the next command is a new one. An older server ignores the id and works as before.
 *
 * The program ends between two commands, so the id waits in an empty file in ~/.braavo/paid-once. Its name holds the hash of
 * the content, the id and the process that is using it: a second command that runs at the same moment is its own work.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { waitWithAbort } from "./request-scope";

const HELD_MS = 15 * 60_000;
export const paidOnceSettings = { dir: join(homedir(), ".braavo", "paid-once"), pauseMs: 5_000, waitMs: 5 * 60_000 };

/** What came back for one attempt. No status: no answer was read. */
export interface PaidAnswer { status?: number; code?: unknown; said?: boolean; replayed?: boolean; neverSent?: boolean }
/** Answers that end a command whose first answer was lost, besides the first answer itself. */
const ENDED = new Set<unknown>(["REQUEST_RESULT_GONE", "REQUEST_OUTCOME_UNKNOWN", "REQUEST_ID_REUSED", "REQUEST_ID_INVALID"]);
const NAME = /^([0-9a-f]{64})_([0-9a-f-]{36})_(\d+)$/;

/** A file that cannot be kept only means that the next command does not know this id. */
function quietly<T>(work: () => T): T | undefined {
  try { return work(); } catch { return undefined; }
}
function runs(pid: number): boolean {
  if (pid === 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: unknown }).code === "EPERM"; }
}

interface Held { id: string; lost: boolean; name: string }
function hold(content: string): Held {
  const { dir } = paidOnceSettings;
  for (const name of quietly(() => readdirSync(dir)) ?? []) {
    const [, hash, id, pid] = NAME.exec(name) ?? [];
    if (!hash) continue;
    const age = quietly(() => Date.now() - statSync(join(dir, name)).mtimeMs);
    if (age === undefined) continue;
    if (age > HELD_MS) { quietly(() => rmSync(join(dir, name))); continue; }
    if (hash !== content || runs(Number(pid))) continue;
    const mine = `${hash}_${id}_${process.pid}`;
    // Of two commands that want the same id only one can rename the file.
    if (quietly(() => { renameSync(join(dir, name), join(dir, mine)); return true; })) return { id, lost: true, name: mine };
  }
  const id = randomUUID(), name = `${content}_${id}_${process.pid}`;
  quietly(() => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, name), "", { mode: 0o600, flag: "wx" });
  });
  return { id, lost: false, name };
}

/** `send` fills in what it heard and returns or throws as always; its result is passed on unchanged. */
export async function payOnce<T>(asked: unknown, send: (id: string, answer: PaidAnswer) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const { dir, pauseMs, waitMs } = paidOnceSettings;
  const held = hold(createHash("sha256").update(JSON.stringify(asked)).digest("hex"));
  const startedAt = Date.now();
  let over = false;
  try {
    for (;;) {
      const answer: PaidAnswer = {};
      let done: { value: T } | { error: unknown };
      try { done = { value: await send(held.id, answer) }; } catch (error) { done = { error }; }
      if (answer.code === "REQUEST_RUNNING") {
        held.lost = true;
        if (Date.now() - startedAt < waitMs) {
          await waitWithAbort(new Promise(resolve => setTimeout(resolve, pauseMs)), signal);
          continue;
        }
      } else if ("value" in done && answer.status !== undefined && answer.status < 400) {
        over = true;
      } else {
        const answered = answer.neverSent || answer.replayed || (answer.status !== undefined && answer.status !== 408 && answer.status !== 499 && (answer.status < 500 || answer.said));
        if (!answered) held.lost = true;
        // After a lost answer a refusal such as "sign in again" or "too many requests" says nothing about the first request.
        // `replayed`: the server has written this answer down under the id, so the id can only bring it again.
        over = !!answered && (!held.lost || answer.replayed === true || ENDED.has(answer.code));
      }
      if ("error" in done) throw done.error;
      return done.value;
    }
  } finally {
    quietly(() => over ? rmSync(join(dir, held.name)) : renameSync(join(dir, held.name), join(dir, held.name.replace(/_\d+$/, "_0"))));
  }
}
