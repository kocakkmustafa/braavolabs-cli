import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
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

/** The usage reports of repair rounds, in their own file. */
class RepairOutbox extends UsageOutbox {
  /** Confirmed cost of the calls of one month. A report of an older month that arrived in this one is left out: it only counts twice. */
  confirmed(account: Account, companyId: string, month: string): { company: number; tenant: number } {
    const tenant = account.owner.split(":")[0];
    const rows = this.db.prepare(`SELECT r.company_id, r.cost_micros, l.owner FROM report r JOIN link l ON l.company_id = r.company_id
      WHERE r.state = 'reported' AND r.cost_micros IS NOT NULL AND l.api_url = ? AND substr(r.finished_at, 1, 7) = ?`)
      .all(account.apiUrl, month) as Array<{ company_id: string; cost_micros: string; owner: string }>;
    const mine = localId(account, companyId);
    const sum = (keep: (r: (typeof rows)[number]) => boolean) => rows.reduce((total, r) => keep(r) ? total + Number(r.cost_micros) : total, 0);
    return { company: sum(r => r.company_id === mine), tenant: sum(r => r.owner.split(":")[0] === tenant) };
  }
}

export interface RepairUsage {
  sink: UsageSink;
  own: OwnReports;
  /** Sends what waits. Never throws: what stays here is counted by this computer's own counter. */
  send(signal: AbortSignal): Promise<void>;
  close(): void;
}

/**
 * Reports the paid calls of repair rounds to the platform, so another computer
 * counts them too. Null while usage reports are off (BRAAVO_USAGE_REPORTS) or
 * nobody is signed in; then only this computer knows its repair spend.
 */
export function repairUsage(folder: string, companyId: string, load: () => Config, options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): RepairUsage | null {
  const account = accountOf(load());
  if (!usageReportsEnabled(options.env) || !account) return null;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const outbox = new RepairOutbox(join(folder, "repair-usage.db"), undefined, OPEN_LIMIT_MS);
  const id = localId(account, companyId);
  try { outbox.setLink(id, { platformCompanyId: companyId, ...account }); } catch (error) { outbox.close(); throw error; }
  return {
    sink: outbox.forCompany(id),
    own: month => outbox.confirmed(account, companyId, month),
    async send(signal) {
      const end = Date.now() + SEND_LIMIT_MS;
      const { session } = platformSession(load, { signal, fetchImpl: options.fetchImpl });
      try { while (await outbox.flush(() => (signal.aborted || Date.now() > end ? null : session())) > 0); } catch { /* sent later */ }
    },
    close: () => outbox.close(),
  };
}
