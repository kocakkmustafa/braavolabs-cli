import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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
  private save(rows: PhoneRow[]): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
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
    const rows = this.list();
    if (rows.some(r => r.kid === peer.kid && r.publicKey === peer.publicKey)) return;
    // The oldest question goes first when the list is full, then the oldest phone, never one that is in use (the server
    // names at most eight): every new sign-in of a phone is a new entry, and a phone that is dropped asks again.
    while (rows.length >= MAX_ROWS) {
      const question = rows.findIndex(r => r.state === "asking" && !live.has(r.kid));
      rows.splice(Math.max(0, question >= 0 ? question : rows.findIndex(r => !live.has(r.kid))), 1);
    }
    this.save([...rows, { kid: peer.kid, publicKey: peer.publicKey, state: "asking" }]);
  }
  static mark(row: { publicKey: string }): string { return fingerprint(nodeSealedCrypto, row.publicKey); }

  private find(mark: string): PhoneRow | undefined {
    const typed = mark.replace(/\s+/g, "").toUpperCase();
    return this.list().find(r => RelayPhones.mark(r).replace(/ /g, "") === typed);
  }
  allow(mark: string): boolean {
    const row = this.find(mark);
    if (!row) return false;
    this.save([...this.list().filter(r => r.kid !== row.kid), { kid: row.kid, publicKey: row.publicKey, state: "allowed" }]);
    return true;
  }
  remove(mark: string): boolean {
    const row = this.find(mark);
    if (!row) return false;
    this.save(this.list().filter(r => !(r.kid === row.kid && r.publicKey === row.publicKey)));
    return true;
  }
}
