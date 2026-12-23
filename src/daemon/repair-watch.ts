/**
 * The latest reading of one pull request. `read` is synchronous, as the repair
 * engine needs it before every effect; the network is asked by `refresh` alone,
 * and by a steady poll while a round runs, so a new commit, a closed pull
 * request or a passed check stops the round.
 */
export interface FeedOptions { now?: () => number; staleMs?: number; pollMs?: number }

export function pullFeed<T>(load: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, options: FeedOptions = {}) {
  const { now = Date.now, staleMs = 300_000, pollMs = 60_000 } = options;
  let latest: T | undefined;
  let at = 0;
  const listeners = new Set<() => void>();
  const tell = () => { for (const listener of [...listeners]) listener(); };
  const refresh = async (within = signal): Promise<T> => {
    try {
      const value = await load(within);
      latest = value;
      at = now();
      return value;
    } finally { if (!within.aborted) tell(); }
  };
  return {
    refresh,
    /** Throws when there is no reading that is fresh enough to act on. */
    read(): T {
      if (latest === undefined || now() - at > staleMs) throw new Error("Pull request state is not current");
      return latest;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async during<R>(work: () => Promise<R>): Promise<R> {
      const stop = new AbortController();
      const within = AbortSignal.any([signal, stop.signal]);
      let timer: NodeJS.Timeout | undefined;
      const next = () => { timer = setTimeout(() => void refresh(within).catch(() => undefined).then(() => { if (!within.aborted) next(); }), pollMs); };
      next();
      try { return await work(); }
      finally { stop.abort(); clearTimeout(timer); }
    },
  };
}

export const FIRST_GAP_MS = 60_000;
export const MAX_GAP_MS = 900_000;
/** Gaps grow while nothing changes and start small again after a change. */
export const nextGap = (gap: number, changed: boolean) => (changed ? FIRST_GAP_MS : Math.min(Math.round(gap * 1.5), MAX_GAP_MS));

export const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});
