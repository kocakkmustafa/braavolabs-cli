import type { CoderEvent } from "./coder";

/**
 * KOD-02, the inner side: `braavo code` started by the local daemon for a message from the phone. It is the
 * ordinary session of `braavo code --yes --copy`; only what it would ask in a terminal goes to the daemon, which
 * asks on this computer, and the daemon hears what happens. The task comes over this channel and never as an
 * argument, so no word of it can be read as an option.
 */
export type JobQuestion =
  | { kind: "change"; path: string; diff: string; review?: { verdict: string; reason: string } }
  | { kind: "command"; command: string };

export type FromJob =
  | { type: "ready" }
  /** git makes or ends the copy next. Cut in the middle it would leave half a copy, so no force until it is done. */
  | { type: "hold" }
  | { type: "copy"; id: string; uncommitted: boolean }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; summary: string }
  | { type: "change"; path: string; applied: boolean }
  | { type: "done"; stopReason: string }
  | { type: "failed"; message: string }
  | { type: "ask"; n: number; question: JobQuestion }
  | { type: "end"; stays: boolean; spentUsd: number };
export type ToJob = { type: "order"; task: string } | { type: "answer"; n: number; yes: boolean } | { type: "stop" } | { type: "held" };

export async function openCodeJob(refuse: () => never) {
  const channel = process.channel as unknown as { ref(): void; unref(): void } | undefined;
  if (!process.send || !channel) return refuse();
  const send = (message: FromJob) => new Promise<void>(resolve => {
    if (!process.connected) return resolve();
    process.send!(message, undefined, undefined, () => resolve());
  });
  const open = new Map<number, (yes: boolean) => void>();
  let held: (() => void) | undefined;
  let stopped = false; let onStop: (() => void) | undefined; let asked = 0;
  let order!: (task: string | null) => void;
  const ordered = new Promise<string | null>(resolve => { order = resolve; });
  const stop = () => {
    stopped = true;
    order(null);
    onStop?.();
    for (const answer of open.values()) answer(false);
  };
  process.on("message", (message: ToJob) => {
    if (message.type === "order") order(message.task);
    else if (message.type === "answer") open.get(message.n)?.(message.yes === true);
    else if (message.type === "held") held?.();
    else if (message.type === "stop") stop();
  });
  // The daemon is gone: nobody hears of this job or can stop it any more.
  process.once("disconnect", () => { held?.(); stop(); });
  await send({ type: "ready" });
  const task = await ordered;
  if (task === null) return refuse();
  // From here on the channel alone never keeps the program alive.
  channel.unref();
  return {
    task,
    onStop(fn: () => void) { onStop = fn; if (stopped) fn(); },
    /** Asks on this computer. Without a yes, or after a Stop, it is a no. */
    async ask(question: JobQuestion): Promise<boolean> {
      if (stopped) return false;
      const n = ++asked;
      channel.ref();
      try {
        return await new Promise<boolean>(resolve => { open.set(n, resolve); void send({ type: "ask", n, question }); });
      } finally { open.delete(n); channel.unref(); }
    },
    /** Returns when the daemon knows, or is gone. */
    async hold(): Promise<void> {
      if (!process.connected) return;
      channel.ref();
      await new Promise<void>(resolve => { held = resolve; void send({ type: "hold" }); });
      channel.unref();
    },
    copy: (id: string, uncommitted: boolean) => send({ type: "copy", id, uncommitted }),
    event(event: CoderEvent, mask: (text: string) => string) {
      if (event.type === "text") void send({ type: "text", text: event.text });
      // What a command says stays on the computer, as with the questions of CLI employees. A hook names its command too.
      else if (event.type === "tool") void send({ type: "tool", name: event.name, summary: event.name === "run_command" || event.name === "hook" ? "" : mask(event.summary) });
      else if (event.type === "change") void send({ type: "change", path: event.change.path, applied: event.applied });
      else void send({ type: "done", stopReason: event.stopReason });
    },
    failed: (message: string) => send({ type: "failed", message: message.slice(0, 300) }),
    end: (stays: boolean, spentUsd: number) => send({ type: "end", stays, spentUsd }),
  };
}
