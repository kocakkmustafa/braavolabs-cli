import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Account } from "./usage-outbox";

/**
 * EK1-06 (docs/local-address.md): what other tools on this computer were given, and what they used.
 *
 * Own file beside the usage reports, not braavo.db: the schema history of the daemon stays as it is, and a computer without
 * the switch never gets the file. The token itself is never written, only its SHA-256 digest. A call is written with its
 * worst case BEFORE it leaves, so a crash leaves an amount that counts, never a call nobody knows of. No text of any call.
 */
export const accessFile = (daemonDir: string) => `${daemonDir}/local-address.db`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS access (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, company_id TEXT NOT NULL, models TEXT NOT NULL,
    limit_micros INTEGER NOT NULL CHECK (limit_micros >= 0), created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    api_url TEXT NOT NULL, owner TEXT NOT NULL, computer_id TEXT, ended_at TEXT, ended_why TEXT);
  CREATE TABLE IF NOT EXISTS call (
    id TEXT PRIMARY KEY, access_id TEXT NOT NULL REFERENCES access(id), at TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    micros INTEGER NOT NULL CHECK (micros >= 0), state TEXT NOT NULL CHECK (state IN ('open', 'done', 'cut', 'not-sent')),
    input_tokens INTEGER, output_tokens INTEGER);
  CREATE INDEX IF NOT EXISTS call_access ON call(access_id, at);`;

export type EndedWhy = "taken-back" | "signed-out" | "computer-removed";
export interface Access {
  id: string; name: string; companyId: string; models: string[]; limitMicros: number; spentMicros: number; calls: number;
  createdAt: string; expiresAt: string; lastUsedAt: string | null; computerId: string | null; endedAt: string | null; endedWhy: EndedWhy | null;
  apiUrl: string; owner: string;
}
export interface AccessCall { at: string; provider: string; model: string; micros: number; state: "open" | "done" | "cut" | "not-sent"; inputTokens: number | null; outputTokens: number | null }
export interface NewAccess { name: string; companyId: string; models: string[]; limitMicros: number; expiresAt: string; account: Account; computerId?: string }

const digestOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const COLUMNS = `a.*, (SELECT COALESCE(SUM(micros), 0) FROM call WHERE access_id = a.id) AS spent,
  (SELECT COUNT(*) FROM call WHERE access_id = a.id AND state != 'not-sent') AS calls, (SELECT MAX(at) FROM call WHERE access_id = a.id) AS last_at`;

function accessOf(row: any): Access {
  return {
    id: row.id, name: row.name, companyId: row.company_id, models: JSON.parse(row.models) as string[], limitMicros: row.limit_micros,
    spentMicros: row.spent, calls: row.calls, createdAt: row.created_at, expiresAt: row.expires_at, lastUsedAt: row.last_at,
    computerId: row.computer_id, endedAt: row.ended_at, endedWhy: row.ended_why, apiUrl: row.api_url, owner: row.owner,
  };
}

export class AccessStore {
  private readonly db: DatabaseSync;
  constructor(path: string, private readonly now: () => Date = () => new Date()) {
    // Created owner-only, also where the caller runs without the daemon's umask.
    if (path !== ":memory:") closeSync(openSync(path, "a", 0o600));
    this.db = new DatabaseSync(path);
    try {
      if (path !== ":memory:") chmodSync(path, 0o600);
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      this.db.exec(SCHEMA);
    } catch (error) { this.db.close(); throw error; }
  }
  close(): void { this.db.close(); }

  /** Calls a crash cut keep their worst case. Only the one daemon may ask for this, before it opens the address. */
  settleCrashed(): void { this.db.prepare("UPDATE call SET state = 'cut' WHERE state = 'open'").run(); }

  /** The only moment the token exists outside the tool it is for. */
  create(input: NewAccess): { access: Access; token: string } {
    const id = `la_${randomUUID()}`; const token = `braavo-local-${randomBytes(32).toString("base64url")}`;
    this.db.prepare(`INSERT INTO access(id, name, digest, company_id, models, limit_micros, created_at, expires_at, api_url, owner, computer_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, input.name, digestOf(token), input.companyId, JSON.stringify(input.models), input.limitMicros,
      this.now().toISOString(), input.expiresAt, input.account.apiUrl, input.account.owner, input.computerId ?? null);
    return { access: this.get(id)!, token };
  }
  byToken(token: string): Access | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM access a WHERE digest = ?`).get(digestOf(token));
    return row ? accessOf(row) : undefined;
  }
  get(id: string): Access | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM access a WHERE id = ?`).get(id);
    return row ? accessOf(row) : undefined;
  }
  list(): Access[] { return this.db.prepare(`SELECT ${COLUMNS} FROM access a ORDER BY created_at DESC, rowid DESC`).all().map(accessOf); }
  calls(accessId: string, limit = 50): AccessCall[] {
    return this.db.prepare(`SELECT at, provider, model, micros, state, input_tokens AS inputTokens, output_tokens AS outputTokens
      FROM call WHERE access_id = ? ORDER BY at DESC, rowid DESC LIMIT ?`).all(accessId, limit).map(row => ({ ...row })) as unknown as AccessCall[];
  }

  /** Good for a call now: neither ended nor past its day. */
  live(access: Access | undefined): access is Access {
    return !!access && access.endedAt === null && this.now().toISOString() < access.expiresAt;
  }
  /** Ends one, or every one that is not ended yet. Never undone: a new one has to be given. Returns how many ended. */
  end(why: EndedWhy, id?: string): number {
    return Number(this.db.prepare("UPDATE access SET ended_at = ?, ended_why = ? WHERE ended_at IS NULL AND (? IS NULL OR id = ?)")
      .run(this.now().toISOString(), why, id ?? null, id ?? null).changes);
  }

  /**
   * Books the worst case of one call, or answers undefined when it does not fit any more or the access ended. One statement:
   * two calls at the edge of the limit never both see the same free amount, whichever process they come from.
   */
  book(accessId: string, provider: string, model: string, micros: number): string | undefined {
    const id = randomUUID(); const at = this.now().toISOString();
    const done = this.db.prepare(`INSERT INTO call(id, access_id, at, provider, model, micros, state)
      SELECT ?, a.id, ?, ?, ?, ?, 'open' FROM access a WHERE a.id = ? AND a.ended_at IS NULL AND a.expires_at > ?
        AND (SELECT COALESCE(SUM(micros), 0) FROM call WHERE access_id = a.id) + ? <= a.limit_micros`)
      .run(id, at, provider, model, micros, accessId, at, micros);
    return Number(done.changes) === 1 ? id : undefined;
  }
  /** The real cost takes the place of the worst case. `cut` keeps it: nobody knows what was billed. */
  settle(callId: string, result: { state: "done"; micros: number; inputTokens: number; outputTokens: number } | { state: "cut" } | { state: "not-sent" }): void {
    if (result.state === "done") {
      this.db.prepare("UPDATE call SET state = 'done', micros = ?, input_tokens = ?, output_tokens = ? WHERE id = ? AND state = 'open'")
        .run(result.micros, result.inputTokens, result.outputTokens, callId);
    } else if (result.state === "cut") this.db.prepare("UPDATE call SET state = 'cut' WHERE id = ? AND state = 'open'").run(callId);
    else this.db.prepare("UPDATE call SET state = 'not-sent', micros = 0 WHERE id = ? AND state = 'open'").run(callId);
  }
}

/** Signing out and removing the computer end every access, also while no daemon runs or the switch is off. Returns how many.
 * `keep`: only those of other accounts end (somebody signed in). */
export function endAllAccess(daemonDir: string, why: EndedWhy, keep?: { apiUrl: string; owner: string } | null): number {
  const file = accessFile(daemonDir);
  if (!existsSync(file)) return 0;
  const store = new AccessStore(file);
  try {
    if (!keep) return store.end(why);
    return store.list().filter(a => a.endedAt === null && (a.apiUrl !== keep.apiUrl || a.owner !== keep.owner)).reduce((n, a) => n + store.end(why, a.id), 0);
  } finally { store.close(); }
}
