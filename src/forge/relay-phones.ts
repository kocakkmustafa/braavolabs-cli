import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { t } from "./locale";
import { fingerprint, isPhoneKid, isPublicKey, type SealedPeer } from "./relay-sealed-core";
import { nodeSealedCrypto } from "./relay-sealed-node";

/**
 * ONY-15: the phones the owner allowed to read this computer's sealed
 * sessions. The server names the paired phones, but only this file, written by
 * the owner's own command here, makes one of them a reader. Public keys only.
 * `scope` is the API and the account: another account never inherits a phone.
 * Entries of paired keys (`device.…`) from before the lasting key count for nothing.
 */
export interface PhoneRow extends SealedPeer { state: "asking" | "allowed" }
const MAX_ROWS = 64;
/** The lock is held for one read and one write. An older one was left behind by a program that died. */
const LOCK_STALE_MS = 10_000;
/** The owner's own command waits this long for another program; a running session does not wait, its next look asks again. */
const LOCK_WAIT_MS = 2_000;
const LOCK_STEP_MS = 20;

export class RelayPhones {
  constructor(private readonly path: string, private readonly scope: string) {}

  private all(): Record<string, PhoneRow[]> {
    let text: string;
    try { text = readFileSync(this.path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
    const file = JSON.parse(text) as { v?: unknown; scopes?: Record<string, PhoneRow[]> };
    if (file.v !== 1 || typeof file.scopes !== "object" || file.scopes === null) throw new Error("unreadable phone list");
    return file.scopes;
  }
  list(): PhoneRow[] {
    const all = this.all();
    const rows = Object.hasOwn(all, this.scope) ? all[this.scope] : [];
    return Array.isArray(rows)
      ? rows.filter(r => isPhoneKid(r?.kid) && isPublicKey(r.publicKey) && (r.state === "asking" || r.state === "allowed")) : [];
  }
  /**
   * Reads and writes the list with no other program in between: the service, a session in a terminal and the owner's
   * command share this file. Throws when the lock stays taken; then nothing was changed.
   */
  private locked<T>(waitMs: number, work: () => T): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const lock = `${this.path}.lock`, mine = randomUUID();
    const until = Date.now() + waitMs;
    for (;;) {
      try { writeFileSync(lock, mine, { flag: "wx", mode: 0o600 }); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (this.dropStale(lock)) continue;
      if (Date.now() >= until) throw new Error(t("Config is being updated by another process; retry the command."));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_STEP_MS);
    }
    try { return work(); }
    finally {
      // Not when somebody took it over meanwhile: then it is theirs.
      try { if (readFileSync(lock, "utf8") === mine) rmSync(lock, { force: true }); } catch { /* gone, or it ends by its age */ }
    }
  }
  /** True: a lock left behind is out of the way, or it went by itself. */
  private dropStale(lock: string): boolean {
    try {
      if (Math.abs(Date.now() - statSync(lock).mtimeMs) < LOCK_STALE_MS) return false;
      // Renamed and not deleted, so that of two programs only one takes it away.
      const old = `${lock}.${randomUUID()}`;
      renameSync(lock, old);
      rmSync(old, { force: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
  /** Only inside `locked`. */
  private save(rows: PhoneRow[]): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ v: 1, scopes: { ...this.all(), [this.scope]: rows } })}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** The allowed key of a phone. An unreadable list allows nobody. */
  allowed(kid: string): string | undefined {
    try { return this.list().find(r => r.kid === kid && r.state === "allowed")?.publicKey; } catch { return undefined; }
  }
  /** Remember a paired phone that asks to read. A new key of a known phone asks again; the allowed key stays as it was. */
  ask(peer: SealedPeer, live: ReadonlySet<string> = new Set()): void {
    if (!isPhoneKid(peer.kid)) return;
    const known = (rows: PhoneRow[]) => rows.some(r => r.kid === peer.kid && r.publicKey === peer.publicKey);
    if (known(this.list())) return;
    this.locked(0, () => {
      const rows = this.list();
      if (known(rows)) return;
      // The oldest question goes first when the list is full, then the oldest phone, never one that is in use (the server
      // names at most eight): every new sign-in of a phone is a new entry, and a phone that is dropped asks again.
      while (rows.length >= MAX_ROWS) {
        const question = rows.findIndex(r => r.state === "asking" && !live.has(r.kid));
        rows.splice(Math.max(0, question >= 0 ? question : rows.findIndex(r => !live.has(r.kid))), 1);
      }
      this.save([...rows, { kid: peer.kid, publicKey: peer.publicKey, state: "asking" }]);
    });
  }
  static mark(row: { publicKey: string }): string { return fingerprint(nodeSealedCrypto, row.publicKey); }

  private find(mark: string): PhoneRow | undefined {
    const typed = mark.replace(/\s+/g, "").toUpperCase();
    return this.list().find(r => RelayPhones.mark(r).replace(/ /g, "") === typed);
  }
  allow(mark: string): boolean {
    return this.locked(LOCK_WAIT_MS, () => {
      const row = this.find(mark);
      if (!row) return false;
      this.save([...this.list().filter(r => r.kid !== row.kid), { kid: row.kid, publicKey: row.publicKey, state: "allowed" }]);
      return true;
    });
  }
  remove(mark: string): boolean {
    return this.locked(LOCK_WAIT_MS, () => {
      const row = this.find(mark);
      if (!row) return false;
      this.save(this.list().filter(r => !(r.kid === row.kid && r.publicKey === row.publicKey)));
      return true;
    });
  }
}
