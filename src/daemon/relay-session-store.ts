import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CommandMemory, CommandReceipt } from "../forge/relay-bridge";

/**
 * The daemon's relay session, persisted next to its state so a restart after a crash (or kill -9)
 * resumes the same relay session instead of registering a new one (BRA-095: 50-session cap). A clean
 * stop ends the session and clears this file. Stored with it:
 *  - `commandSeq`: the highest phone command already delivered, so a resume does not replay the
 *    relay's 1 h command buffer (that would re-run steers, `/run`, `/pause`);
 *  - `scope`: the API the session belongs to (a different server or account never resumes it).
 * An id is not a credential — the relay still requires the user's own login — but the file is
 * owner-only anyway. Anything unreadable or malformed counts as "nothing stored".
 */
function writePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export interface StoredRelaySession { sessionId: string; commandSeq: number }

export class RelaySessionStore {
  /** `once` (receipts on): a cursor that cannot be kept forgets the session. Resumed from an older one it would run the commands since then again. */
  constructor(private readonly path: string, private readonly once = false) {}

  load(scope?: string): StoredRelaySession | null {
    try {
      if (!existsSync(this.path)) return null;
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { sessionId?: unknown; commandSeq?: unknown; scope?: unknown };
      const id = parsed?.sessionId;
      if (typeof id !== "string" || id.length === 0 || id.length > 200 || id.trim() !== id) return null;
      if (scope !== undefined && parsed.scope !== scope) return null;
      const seq = parsed.commandSeq;
      return { sessionId: id, commandSeq: Number.isSafeInteger(seq) && (seq as number) > 0 ? (seq as number) : 0 };
    } catch {
      return null;
    }
  }

  save(sessionId: string, commandSeq = 0, scope?: string): void {
    try {
      writePrivate(this.path, { sessionId, commandSeq, scope });
    } catch { if (this.once) this.clear(); } // persistence is an optimisation: without it the next start registers a new session
  }

  clear(): void {
    try { rmSync(this.path, { force: true }); } catch { /* nothing to clear */ }
  }
}

/** As many as the relay keeps commands of one session. */
const MAX_COMMANDS = 250;
const COMMAND_KEY = /^(steer|kill) [A-Za-z0-9_-]{8,64}$/;

/**
 * Relay commands v2: what became of the phone's command ids in the stored session, so that a restart neither carries one out twice
 * nor keeps quiet about one it was working on. Ids and outcomes only, never a text. Unreadable counts as empty.
 */
export class RelayCommandStore implements CommandMemory {
  private readonly known = new Map<string, CommandReceipt | null>();
  constructor(private readonly path: string) {
    try {
      const stored = JSON.parse(readFileSync(path, "utf8")) as unknown;
      for (const entry of Array.isArray(stored) ? stored.slice(-MAX_COMMANDS) : []) {
        const [key, receipt] = Array.isArray(entry) ? entry as [unknown, CommandReceipt | null] : [undefined, null];
        if (typeof key !== "string" || !COMMAND_KEY.test(key)) continue;
        if (receipt === null || typeof receipt?.outcome === "string") this.known.set(key, receipt);
      }
    } catch { /* nothing stored */ }
  }

  load(): Array<[string, CommandReceipt | null]> { return [...this.known]; }

  put(key: string, receipt: CommandReceipt | null): boolean {
    this.known.set(key, receipt);
    if (this.known.size > MAX_COMMANDS) this.known.delete(this.known.keys().next().value as string);
    try { writePrivate(this.path, [...this.known]); return true; } catch { return false; }
  }

  clear(): void {
    this.known.clear();
    try { rmSync(this.path, { force: true }); } catch { /* nothing to clear */ }
  }
}
