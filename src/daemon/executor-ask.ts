import { DaemonClient, DaemonRequestError } from "../forge/daemon-client";
import type { GrantAsk } from "../forge/relay-owner";
import { daemonPaths, ensureToken, runningDaemon, type DaemonPaths } from "./lifecycle";

// EK2-04: `braavo executor run` asks the owner's phone through the local daemon.
// The daemon holds the owner pairing session; only the two ids go there and only
// the answer comes back. Longer than the daemon's own two requests may take.
const ASK_LIMIT_MS = 25_000;

export function daemonGrantAsk(paths: DaemonPaths = daemonPaths(), fetchImpl: typeof fetch = fetch, limitMs = ASK_LIMIT_MS) {
  return async (assignmentId: string, requestId: string): Promise<GrantAsk> => {
    const live = runningDaemon(paths);
    if (!live) return "unavailable";
    const limited: typeof fetch = (input, init) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(limitMs) });
    try {
      const { result } = await new DaemonClient({ port: live.port, token: ensureToken(paths) }, limited)
        .json<{ result: unknown }>("POST", "/executor/grant", { assignmentId, requestId });
      return result === "sent" || result === "refused" || result === "unavailable" || result === "unsupported" ? result : "lost";
    } catch (error) {
      // An older daemon, or one without the switch, has no such route.
      return error instanceof DaemonRequestError && error.status === 404 ? "unavailable" : "lost";
    }
  };
}
