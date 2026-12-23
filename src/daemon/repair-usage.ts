import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../forge/client";
import type { Config } from "../forge/config";
import { platformSession, type ReadReports } from "./code-accounts";
import type { UsageSink } from "./provider";
import type { OwnReports } from "./repair-budget";
import { accountOf, UsageOutbox, usageReportsEnabled, type Account } from "./usage-outbox";

/** Another repair may be running; only a call older than this was cut by a crash. */
const OPEN_LIMIT_MS = 86_400_000;
const SEND_LIMIT_MS = 15_000;

/** One local name per account and company, so a report can never go to another account. */
const localId = (account: Account, companyId: string) =>
  createHash("sha256").update([account.apiUrl, account.owner, companyId].join("\0")).digest("hex");

/** A charge of an older month no longer counts here, so its report is not looked for. */
const REPORT_AGE_MS = 62 * 86_400_000;

/** The usage reports of repair rounds, in their own file, and which charge of the counter (repair-ledger.ts) each belongs to. */
class RepairOutbox extends UsageOutbox {
  constructor(path: string) {
    super(path, undefined, OPEN_LIMIT_MS);
    try { this.db.exec("CREATE TABLE IF NOT EXISTS turn_call (charge TEXT PRIMARY KEY, call_id TEXT NOT NULL UNIQUE) STRICT"); }
    catch (error) { this.close(); throw error; }
  }
  /** The row the last `begin` wrote. Without this note the charge stays counted twice, never left out. */
  note(charge: string): void {
    this.db.prepare("INSERT INTO turn_call(charge, call_id) SELECT ?, call_id FROM report WHERE rowid = last_insert_rowid()").run(charge);
  }
  /**
   * Charges that need no place in this computer's month: the platform confirmed them with a cost, by whichever
   * account of this computer, or the provider turned the call away before it could cost anything.
   */
  confirmed(apiUrl: string): Set<string> {
    const rows = this.db.prepare(`SELECT t.charge FROM turn_call t JOIN report r ON r.call_id = t.call_id JOIN link l ON l.company_id = r.company_id
      WHERE ((r.state = 'reported' AND r.cost_micros IS NOT NULL) OR (r.state = 'no-charge' AND r.provider NOT IN ('OLLAMA', 'LMSTUDIO', 'CUSTOM'))) AND l.api_url = ? AND r.finished_at >= ?`)
      .all(apiUrl, new Date(Date.now() - REPORT_AGE_MS).toISOString()) as Array<{ charge: string }>;
    return new Set(rows.map(r => r.charge));
  }
  /** Calls of this UTC month the platform turned away: no other computer counts them. */
  refused(id: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM report WHERE company_id = ? AND state = 'refused' AND finished_at >= ?")
      .get(id, thisMonth()) as { n: number }).n;
  }
  /** Only this month's: the platform counts a report in the month it arrives. */
  override retry(id: string): number {
    return Number(this.db.prepare("UPDATE report SET state = 'pending', next_at = NULL WHERE company_id = ? AND state = 'refused' AND reason = 'http 404' AND finished_at >= ?")
      .run(id, thisMonth()).changes);
  }
  /** Reports of this month the platform holds without a cost: an administrator may have settled them since. The longest unasked first. */
  async askCosts(id: string, companyId: string, read: ReadReports, stop: () => boolean): Promise<void> {
    const open = this.db.prepare("SELECT call_id FROM report WHERE company_id = ? AND state = 'reported' AND cost_micros IS NULL AND finished_at >= ? ORDER BY next_at, rowid LIMIT ?")
      .all(id, thisMonth(), ASK_AT_ONCE) as Array<{ call_id: string }>;
    for (const { call_id } of open) {
      if (stop()) return;
      const { status, body } = await read({ companyId, callId: call_id });
      if (status !== 200) return;
      const found = (body as { reports?: Array<{ callId?: unknown; costMicros?: unknown }> } | null)?.reports?.find(r => r.callId === call_id);
      const cost = typeof found?.costMicros === "string" && /^(0|[1-9][0-9]{0,17})$/.test(found.costMicros) ? found.costMicros : null;
      this.db.prepare("UPDATE report SET cost_micros = ?, next_at = ? WHERE call_id = ? AND state = 'reported' AND cost_micros IS NULL").run(cost, new Date().toISOString(), call_id);
    }
  }
}
const thisMonth = () => new Date().toISOString().slice(0, 7);
const ASK_AT_ONCE = 10;

export interface RepairUsage {
  /** Absent while reports are switched off; earlier ones are still known to `own`. */
  sink?: UsageSink;
  own: OwnReports;
  /** Names the charge of the next call. */
  charge(id: string): void;
  refused(): number;
  /** Sends what waits. Never throws: what stays here is counted by this computer's own counter. */
  send(signal: AbortSignal): Promise<void>;
  close(): void;
}

/**
 * Reports the paid calls of repair rounds to the platform, so another computer
 * counts them too. While usage reports are off (BRAAVO_USAGE_REPORTS) nothing is
 * written or sent and only this computer knows its repair spend. Null when
 * nobody is signed in or there never was a report.
 */
export function repairUsage(folder: string, companyId: string, load: () => Config, options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): RepairUsage | null {
  const account = accountOf(load());
  const path = join(folder, "repair-usage.db");
  const on = usageReportsEnabled(options.env);
  if (!account || (!on && !existsSync(path))) return null;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const outbox = new RepairOutbox(path);
  const id = localId(account, companyId);
  let next: string | undefined;
  let sink: UsageSink | undefined;
  if (on) {
    try {
      outbox.setLink(id, { platformCompanyId: companyId, ...account });
      // Turned away for the account's role or company: that may have been put right since.
      outbox.retry(id);
    } catch (error) { outbox.close(); throw error; }
    const inner = outbox.forCompany(id);
    sink = { begin(target) {
      const charge = next;
      next = undefined;
      const end = inner.begin(target);
      if (end && charge) try { outbox.note(charge); } catch { /* counted twice until the month ends */ }
      return end;
    } };
  }
  return {
    sink,
    own: () => outbox.confirmed(account.apiUrl),
    charge: value => { next = value; },
    refused: () => outbox.refused(id),
    async send(signal) {
      if (!on) return;
      const end = Date.now() + SEND_LIMIT_MS;
      const { session, read } = platformSession(load, { signal, fetchImpl: options.fetchImpl });
      const over = () => signal.aborted || Date.now() > end;
      try {
        while (await outbox.flush(() => (over() ? null : session())) > 0);
        // Another account signed in meanwhile must not answer for this one's reports.
        const mine = () => { const now = session(); return now?.apiUrl === account.apiUrl && now.owner === account.owner; };
        await outbox.askCosts(id, companyId, read, () => over() || !mine());
      } catch { /* sent or asked later */ }
    },
    close: () => outbox.close(),
  };
}
