import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
export interface StoredRelaySession { sessionId: string; commandSeq: number }

export class RelaySessionStore {
  constructor(private readonly path: string) {}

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
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ sessionId, commandSeq, scope })}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.path);
    } catch { /* persistence is an optimisation: without it the next start registers a new session */ }
  }

  clear(): void {
    try { rmSync(this.path, { force: true }); } catch { /* nothing to clear */ }
  }
}
