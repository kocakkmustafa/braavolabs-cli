import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../forge/client";
import type { Config } from "../forge/config";
import { platformSession } from "./code-accounts";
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
  /** Charges the platform confirmed with a cost, by whichever account of this computer. */
  confirmed(apiUrl: string): Set<string> {
    const rows = this.db.prepare(`SELECT t.charge FROM turn_call t JOIN report r ON r.call_id = t.call_id JOIN link l ON l.company_id = r.company_id
      WHERE r.state = 'reported' AND r.cost_micros IS NOT NULL AND l.api_url = ? AND r.finished_at >= ?`)
      .all(apiUrl, new Date(Date.now() - REPORT_AGE_MS).toISOString()) as Array<{ charge: string }>;
    return new Set(rows.map(r => r.charge));
  }
  /** Calls of this UTC month the platform turned away: no other computer counts them. */
  refused(id: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM report WHERE company_id = ? AND state = 'refused' AND finished_at >= ?")
      .get(id, new Date().toISOString().slice(0, 7)) as { n: number }).n;
  }
}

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
      const { session } = platformSession(load, { signal, fetchImpl: options.fetchImpl });
      try { while (await outbox.flush(() => (signal.aborted || Date.now() > end ? null : session())) > 0); } catch { /* sent later */ }
    },
    close: () => outbox.close(),
  };
}
