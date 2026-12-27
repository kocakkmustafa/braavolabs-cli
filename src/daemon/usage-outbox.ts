import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { LOCAL_PROVIDERS } from "../core/providers";
import { DEFAULT_MAX_TOKENS, neverConnected, type CallOutcome, type UsageSink } from "./provider";

/**
 * Usage reports to the platform (EK2-02 d; docs/usage-reports.md), off unless
 * BRAAVO_USAGE_REPORTS=1. Every customer-key provider call of a company gets one
 * row with its random callId BEFORE the call starts, so a crash leaves a call of
 * unknown usage, never a forgotten one. The report body is frozen before its
 * first send and resent unchanged. Metadata only: route, provider, model, token
 * counts and the company id; no prompt, reply, key or cost.
 *
 * Own file, not daemon.db: nothing here changes the daemon's schema history, and
 * a daemon without the flag never creates it.
 */
export const usageReportsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_USAGE_REPORTS === "1";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS source (company_id TEXT PRIMARY KEY, source TEXT NOT NULL UNIQUE);
  CREATE TABLE IF NOT EXISTS link (company_id TEXT PRIMARY KEY, platform_company_id TEXT NOT NULL, api_url TEXT NOT NULL,
    owner TEXT NOT NULL, linked_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS report (
    call_id TEXT PRIMARY KEY, company_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('open', 'pending', 'reported', 'refused', 'no-charge')),
    input_tokens INTEGER, output_tokens INTEGER, started_at TEXT NOT NULL, finished_at TEXT,
    body TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, reason TEXT, cost_micros TEXT,
    uncertain INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS report_state ON report(state, next_at);
  CREATE INDEX IF NOT EXISTS report_company ON report(company_id, state);`;

/** The server's per-report bound; anything else is not a readable count. */
const MAX_TOKENS = 1_000_000_000;
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_TOKENS;
/** One pass sends at most this many, so a long backlog never holds the daemon. */
const BATCH = 100;
const FIRST_DELAY_MS = 30_000;
const MAX_DELAY_MS = 3_600_000;
/** A cost row is written right after its call ends. */
const COST_WINDOW_MS = 60_000;

export interface UsageLink { platformCompanyId: string; apiUrl: string; owner: string }
export interface Row {
  call_id: string; company_id: string; provider: string; model: string; state: "open" | "pending" | "reported" | "refused" | "no-charge";
  input_tokens: number | null; output_tokens: number | null; started_at: string; finished_at: string | null;
  body: string | null; attempts: number; next_at: string | null; reason: string | null; cost_micros: string | null;
  /** Sends after which the server has this report, or may have it although nobody confirmed it. A count: two processes may send at once. */
  uncertain: number;
}
/** The signed-in platform account. */
export interface Account { apiUrl: string; owner: string }
export interface Session extends Account { send(body: unknown): Promise<{ status: number; body: unknown }> }

/** Who is signed in, from the access token's own claims (never verified here: the server decides). Null when unreadable. */
export function accountOf(cfg: { apiUrl: string; token?: string }): Account | null {
  try {
    const claims = JSON.parse(Buffer.from((cfg.token ?? "").split(".")[1] ?? "", "base64url").toString("utf8")) as { tenantId?: unknown; userId?: unknown };
    if (typeof claims.tenantId !== "string" || !claims.tenantId || typeof claims.userId !== "string" || !claims.userId) return null;
    return { apiUrl: cfg.apiUrl, owner: `${claims.tenantId}:${claims.userId}` };
  } catch { return null; }
}

export class UsageOutbox {
  protected readonly db: DatabaseSync;
  private sending = false;
  /** Calls whose row could not be written. They can never be reported, and that is never hidden. */
  private readonly lost: Array<{ companyId: string; provider: string; model: string; at: string }> = [];

  /** `openLimitMs`: how old an open call must be to count as cut by a crash; 0 = every one (only one process uses the file). */
  constructor(path: string, private readonly now: () => Date = () => new Date(), openLimitMs = 0) {
    this.db = new DatabaseSync(path);
    try {
      if (path !== ":memory:") chmodSync(path, 0o600);
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      this.db.exec(SCHEMA);
      // Only one daemon runs at a time, so a call still open here was cut by a crash: it may have been billed.
      const at = this.now();
      this.db.prepare(`UPDATE report SET state = CASE WHEN provider IN ('OLLAMA', 'LMSTUDIO', 'CUSTOM') THEN 'no-charge' ELSE 'pending' END,
        finished_at = ?, input_tokens = NULL, output_tokens = NULL WHERE state = 'open' AND (? = 0 OR started_at < ?)`)
        .run(at.toISOString(), openLimitMs, new Date(at.getTime() - openLimitMs).toISOString());
    } catch (error) { this.db.close(); throw error; }
  }
  close(): void { this.db.close(); }

  /** Meter for the provider calls of one company (ProviderDeps.usage). */
  forCompany(companyId: string): UsageSink {
    return {
      begin: ({ provider, model }) => {
        try {
          this.saveLost();
          const callId = `${this.source(companyId)}.${randomUUID()}`;
          this.db.prepare("INSERT INTO report(call_id, company_id, provider, model, state, started_at) VALUES (?, ?, ?, ?, 'open', ?)")
            .run(callId, companyId, provider, model, this.now().toISOString());
          return Object.assign((outcome: CallOutcome) => this.finish(callId, outcome, LOCAL_PROVIDERS.has(provider as never)), { callId });
        } catch {
          // The provider call goes on; the missing report stays visible and blocks the budget evidence.
          this.lost.push({ companyId, provider, model, at: this.now().toISOString() });
          return undefined;
        }
      },
    };
  }

  /** Writes lost calls down as never reportable, as soon as the file can be written again. */
  private saveLost(): void {
    while (this.lost.length) {
      const l = this.lost[0];
      this.db.prepare("INSERT INTO report(call_id, company_id, provider, model, state, started_at, finished_at, reason) VALUES (?, ?, ?, ?, 'refused', ?, ?, 'not recorded')")
        .run(`lost.${randomUUID()}`, l.companyId, l.provider, l.model, l.at, l.at);
      this.lost.shift();
    }
  }

  /** A local-model call keeps its counts and is never sent. */
  private finish(callId: string, outcome: CallOutcome, local: boolean): void {
    const known = outcome.kind === "usage" && count(outcome.inputTokens) && count(outcome.outputTokens) && outcome.inputTokens + outcome.outputTokens > 0;
    // A row that cannot be updated stays open and becomes an unknown-usage report at the next start.
    this.db.prepare("UPDATE report SET state = ?, finished_at = ?, input_tokens = ?, output_tokens = ? WHERE call_id = ? AND state = 'open'")
      .run(local || outcome.kind === "no-charge" ?"no-charge" : "pending", this.now().toISOString(),
        known ? outcome.inputTokens : null, known ? outcome.outputTokens : null, callId);
  }

  /** Random per company and per outbox file: the prefix by which the server can add up exactly this daemon's reports. */
  private source(companyId: string): string {
    this.db.prepare("INSERT OR IGNORE INTO source(company_id, source) VALUES (?, ?)").run(companyId, randomBytes(16).toString("hex"));
    return (this.db.prepare("SELECT source FROM source WHERE company_id = ?").get(companyId) as { source: string }).source;
  }

  getLink(companyId: string): UsageLink | null {
    const r = this.db.prepare("SELECT platform_company_id, api_url, owner FROM link WHERE company_id = ?").get(companyId) as
      { platform_company_id: string; api_url: string; owner: string } | undefined;
    return r ? { platformCompanyId: r.platform_company_id, apiUrl: r.api_url, owner: r.owner } : null;
  }
  /**
   * Names the platform company the reports of a local company go to. False while
   * the server has, or may have, a report under the old link; a wrong link that
   * was only ever turned away can be put right, and its reports get new bodies.
   */
  setLink(companyId: string, link: UsageLink): boolean {
    const old = this.getLink(companyId);
    if (old && old.platformCompanyId === link.platformCompanyId && old.apiUrl === link.apiUrl && old.owner === link.owner) return true;
    if (this.db.prepare("SELECT 1 FROM report WHERE company_id = ? AND uncertain > 0 LIMIT 1").get(companyId)) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE report SET body = NULL, next_at = NULL WHERE company_id = ? AND (state = 'pending' OR reason = 'http 404')").run(companyId);
      this.db.prepare("INSERT OR REPLACE INTO link(company_id, platform_company_id, api_url, owner, linked_at) VALUES (?, ?, ?, ?, ?)")
        .run(companyId, link.platformCompanyId, link.apiUrl, link.owner, this.now().toISOString());
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return true;
  }

  /** The body for one row, fixed on disk before anyone sends it. */
  private freeze(row: Row, link: UsageLink): string {
    if (row.body) return row.body;
    const body = JSON.stringify({
      version: "client-usage-report.v1", callId: row.call_id, route: "tenant-key", provider: row.provider, model: row.model,
      inputTokens: row.input_tokens, outputTokens: row.output_tokens, reportedAt: row.finished_at,
      scope: { companyId: link.platformCompanyId },
    });
    this.db.prepare("UPDATE report SET body = ? WHERE call_id = ? AND body IS NULL").run(body, row.call_id);
    return body;
  }

  /**
   * Sends what is due, one at a time, least tried first so that one report the
   * server keeps turning away never holds up the others. Session, report and link
   * are read again before every send: a login, logout or switch ends the pass, and a
   * company linked anew meanwhile never gets its old body sent. Answers: 201/200 =
   * reported; 400, 409 and a 404 that names the scope = refused, never sent again by itself; everything
   * else (429, 401, 403, 5xx, no connection, an unreadable answer) = the same
   * body again later. Returns the number of reports the server confirmed.
   */
  async flush(session: () => Session | null): Promise<number> {
    const account = session();
    if (this.sending || !account) return 0;
    this.sending = true;
    let confirmed = 0;
    try {
      this.saveLost();
      const from = `FROM report r JOIN link l ON l.company_id = r.company_id AND l.api_url = ? AND l.owner = ?
          WHERE r.state = 'pending' AND (r.next_at IS NULL OR r.next_at <= ?)`;
      const due = this.db.prepare(`SELECT r.call_id ${from} ORDER BY r.attempts, r.finished_at, r.rowid LIMIT ?`)
        .all(account.apiUrl, account.owner, this.now().toISOString(), BATCH) as unknown as Array<Pick<Row, "call_id">>;
      for (const { call_id } of due) {
        const current = session();
        if (!current || current.apiUrl !== account.apiUrl || current.owner !== account.owner) break;
        const row = this.db.prepare(`SELECT r.* ${from} AND r.call_id = ?`)
          .get(account.apiUrl, account.owner, this.now().toISOString(), call_id) as unknown as Row | undefined;
        if (!row) continue; // linked to another account since the pass began
        const body = this.freeze(row, this.getLink(row.company_id)!);
        // Written first: a crash during the send leaves a report that may be stored.
        this.db.prepare("UPDATE report SET uncertain = uncertain + 1 WHERE call_id = ?").run(row.call_id);
        let status = 0; let sent = true; let reply = null as { status?: unknown; costMicros?: unknown } | null;
        try { const r = await current.send(JSON.parse(body)); status = r.status; reply = r.body as typeof reply; }
        catch (error) { sent = !neverConnected(error); /* no answer: may or may not be stored, so the same body goes again */ }
        const cost = reply?.costMicros;
        // Never sent, or turned away before anything was written. Every other answer leaves it open whether the report is stored.
        if (!sent || [400, 401, 403, 404, 429].includes(status)) this.db.prepare("UPDATE report SET uncertain = uncertain - 1 WHERE call_id = ?").run(row.call_id);
        const stored = (status === 201 && reply?.status === "recorded") || (status === 200 && reply?.status === "duplicate");
        if (stored && (cost === null || (typeof cost === "string" && /^(0|[1-9][0-9]{0,17})$/.test(cost)))) {
          this.db.prepare("UPDATE report SET state = 'reported', cost_micros = ?, reason = NULL, next_at = NULL WHERE call_id = ? AND state = 'pending'").run(cost, row.call_id);
          confirmed++;
        } else if (status === 400 || status === 409 || (status === 404 && reply?.status === "unknown-scope")) {
          // A 404 without that word is a server whose spend cap is off: it did not look at the report.
          this.db.prepare("UPDATE report SET state = 'refused', attempts = attempts + 1, reason = ?, next_at = NULL WHERE call_id = ? AND state = 'pending'").run(`http ${status}`, row.call_id);
        } else {
          const wait = Math.min(FIRST_DELAY_MS * 2 ** Math.min(row.attempts, 10), MAX_DELAY_MS);
          this.db.prepare("UPDATE report SET attempts = attempts + 1, reason = ?, next_at = ? WHERE call_id = ? AND state = 'pending'")
            .run(status ? `http ${status}` : "no answer", new Date(this.now().getTime() + wait).toISOString(), row.call_id);
          break; // the next report would meet the same limit or outage
        }
      }
    } finally { this.sending = false; }
    return confirmed;
  }

  /** The user asks for one more try of reports answered 404 (after fixing the key, role or company). Same bodies; 400 and 409 stay refused. */
  retry(companyId: string): number {
    return Number(this.db.prepare("UPDATE report SET state = 'pending', next_at = NULL WHERE company_id = ? AND state = 'refused' AND reason = 'http 404'").run(companyId).changes);
  }

  /** What the user sees: a report is "reported" only after the server confirmed it. */
  status(companyId: string) {
    const n = (sql: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM report WHERE company_id = ? AND ${sql}`).get(companyId) as { n: number }).n;
    const notReported = this.db.prepare(`SELECT call_id, provider, model, state, reason, started_at FROM report
        WHERE company_id = ? AND state IN ('open', 'pending', 'refused') ORDER BY started_at DESC LIMIT 20`).all(companyId) as unknown as Array<Pick<Row, "call_id" | "provider" | "model" | "state" | "reason" | "started_at">>;
    const link = this.getLink(companyId);
    return {
      platformCompanyId: link?.platformCompanyId ?? null,
      reported: n("state = 'reported'"), notReported: n("state IN ('open', 'pending', 'refused')") + this.lost.filter(l => l.companyId === companyId).length,
      refused: n("state = 'refused'"), noCharge: n("state = 'no-charge'"),
      list: notReported.map(r => ({ callId: r.call_id, provider: r.provider, model: r.model, startedAt: r.started_at,
        reason: r.reason ?? (r.state === "open" ? "call running" : link ? "waiting to be sent" : "no platform company linked") })),
    };
  }

  /**
   * What a goal review may state about this company's reports, or null while any
   * call is unreported or a metered cost of this month has no report behind it.
   * `costs` are the daemon's own customer-key cost rows since `since`, oldest first.
   */
  evidence(companyId: string, since: string, costs: Array<{ provider: string; model: string; input_tokens: number; output_tokens: number; at: string }>) {
    const link = this.getLink(companyId);
    if (!link || this.lost.some(l => l.companyId === companyId)) return null;
    // A call ends just before its cost row is written, so the month edge gets an hour of room. Extra reports do no harm.
    const from = new Date(Date.parse(since) - 3_600_000).toISOString();
    // Waiting reports always block; a refused one blocks the month it belongs to.
    if (this.db.prepare(`SELECT 1 FROM report WHERE company_id = ? AND (state IN ('open', 'pending') OR (state = 'refused' AND finished_at >= ?)) LIMIT 1`)
      .get(companyId, since)) return null;
    // Calls by kind and target, as end times, oldest first. One call explains one cost row written next to it, so a
    // call never stands for spend from before reports were turned on.
    type Ends = Map<string, number[]>;
    const known: Ends = new Map(); const unknown: Ends = new Map(); const unbilled: Ends = new Map();
    const add = (m: Ends, k: string, at: string) => { const ends = m.get(k); if (ends) ends.push(Date.parse(at)); else m.set(k, [Date.parse(at)]); };
    const take = (m: Ends, k: string, at: string) => {
      const ends = m.get(k) ?? []; const i = ends.findIndex(end => Math.abs(end - Date.parse(at)) <= COST_WINDOW_MS);
      if (i >= 0) ends.splice(i, 1);
      return i >= 0;
    };
    const rows = this.db.prepare("SELECT provider, model, state, input_tokens, output_tokens, finished_at FROM report WHERE company_id = ? AND state IN ('reported', 'no-charge') AND finished_at >= ? ORDER BY finished_at")
      .all(companyId, from) as unknown as Array<Pick<Row, "provider" | "model" | "state" | "input_tokens" | "output_tokens" | "finished_at">>;
    const target = (r: { provider: string; model: string }) => JSON.stringify([r.provider, r.model]);
    for (const r of rows) {
      if (r.state === "no-charge") add(unbilled, target(r), r.finished_at!);
      else if (r.input_tokens === null) add(unknown, target(r), r.finished_at!);
      else add(known, `${target(r)}${r.input_tokens}/${r.output_tokens}`, r.finished_at!);
    }
    // A cost row without tokens is a call that never ran or was refused unbilled. A call refused unbilled can only
    // explain a worst-case estimate (goal-spend.ts unknownUsage), never a row with counts the provider gave.
    for (const c of costs) {
      if (!c.input_tokens && !c.output_tokens) continue;
      if (take(known, `${target(c)}${c.input_tokens}/${c.output_tokens}`, c.at)) continue;
      if (c.output_tokens === DEFAULT_MAX_TOKENS && take(unbilled, target(c), c.at)) continue;
      if (!take(unknown, target(c), c.at)) return null;
    }
    let calls = 0; let unknownCostCalls = 0; let costMicros = 0n;
    for (const r of this.db.prepare("SELECT cost_micros FROM report WHERE company_id = ? AND state = 'reported'").all(companyId) as Array<{ cost_micros: string | null }>) {
      calls++;
      if (r.cost_micros === null) unknownCostCalls++; else costMicros += BigInt(r.cost_micros);
    }
    return { companyId: link.platformCompanyId, source: this.source(companyId), reported: { calls, costMicros: costMicros.toString(), unknownCostCalls } };
  }
}
