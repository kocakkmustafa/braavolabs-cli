import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The daemon's relay session id, persisted next to its state so a restart (or a crash) resumes the same
 * relay session instead of registering a new one every time (BRA-095: 50-session cap). An id is not a
 * credential — the relay still requires the user's own login — but the file is owner-only anyway.
 * Anything unreadable or malformed counts as "nothing stored".
 */
export class RelaySessionStore {
  constructor(private readonly path: string) {}

  load(): string | null {
    try {
      if (!existsSync(this.path)) return null;
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { sessionId?: unknown };
      const id = parsed?.sessionId;
      return typeof id === "string" && id.length > 0 && id.length <= 200 && id.trim() === id ? id : null;
    } catch {
      return null;
    }
  }

  save(sessionId: string): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileSync(this.path, `${JSON.stringify({ sessionId })}\n`, { mode: 0o600 });
      chmodSync(this.path, 0o600);
    } catch { /* persistence is an optimisation: without it the next start registers a new session */ }
  }

  clear(): void {
    try { rmSync(this.path, { force: true }); } catch { /* nothing to clear */ }
  }
}
