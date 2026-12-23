import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_PROVIDERS } from "../core/providers";
import { apiFetch, type FetchLike } from "../forge/client";
import type { Config } from "../forge/config";
import type { CallOutcome, UsageSink } from "./provider";
import { accountOf, UsageOutbox, usageReportsEnabled, type Account, type Row, type Session } from "./usage-outbox";

/**
 * EK2-08: the run-account records of `braavo code` (docs/run-accounting.md), only
 * with BRAAVO_USAGE_REPORTS=1. One row per provider call, written before the call,
 * under call ids that name the checkpoint session and its task:
 * `r1.<session>.<task>.<uuid>`. The platform never changes a stored report, so what
 * it gives back for that prefix can prove or disprove the local record.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS run (session_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, calls INTEGER, api_url TEXT, owner TEXT);
  CREATE TABLE IF NOT EXISTS task_key (one INTEGER PRIMARY KEY CHECK (one = 1), key TEXT NOT NULL);`;
/** Several sessions share the file: an open call is only taken for a cut one when no provider call can still run. */
const OPEN_LIMIT_MS = 86_400_000;
const SEND_LIMIT_MS = 30_000;
const MICROS = /^(0|[1-9]\d{0,18})$/;
const MAX_PAGES = 200;

export type Unproven = "no-record" | "not-finished" | "no-calls" | "local-model" | "not-reported" | "signed-out" | "unreadable" | "mismatch";
/** `record` is run-account.v1. `reason` null = the platform's stored reports, as far as this account may see them (a member: their own), are exactly this record. */
export interface CheckedRun { record: unknown; reason: Unproven | null; unbilledCalls: number }
export type ReadReports = (query: { companyId: string; source: string; after?: string } | { companyId: string; callId: string }) => Promise<{ status: number; body: unknown }>;

export class CodeAccounts extends UsageOutbox {
  constructor(path: string, now: () => Date = () => new Date()) {
    super(path, now, OPEN_LIMIT_MS);
    try { this.db.exec(SCHEMA); } catch (error) { this.close(); throw error; }
  }

  /** A keyed digest: equal for equal task texts on this computer, and the platform cannot guess the text from it. */
  private taskId(task: string): string {
    this.db.prepare("INSERT OR IGNORE INTO task_key(one, key) VALUES (1, ?)").run(randomBytes(32).toString("hex"));
    const { key } = this.db.prepare("SELECT key FROM task_key WHERE one = 1").get() as { key: string };
    return createHmac("sha256", Buffer.from(key, "hex")).update(task).digest("hex").slice(0, 32);
  }

  /** The meter of one session. `seal` states how many calls a finished run made; without it the record never counts as whole. A billable call whose answer may have been cut forbids it. */
  forRun(sessionId: string, task: string, target?: { account: Account; companyId?: string }): { sink: UsageSink; seal(): void } {
    const taskId = this.taskId(task);
    this.db.prepare("INSERT INTO run(session_id, task_id, api_url, owner) VALUES (?, ?, ?, ?)")
      .run(sessionId, taskId, target?.account.apiUrl ?? null, target?.account.owner ?? null);
    this.db.prepare("INSERT INTO source(company_id, source) VALUES (?, ?)").run(sessionId, `r1.${sessionId}.${taskId}`);
    if (target?.companyId) this.setLink(sessionId, { platformCompanyId: target.companyId, ...target.account });
    const inner = this.forCompany(sessionId);
    let calls = 0; let cut = false;
    return {
      sink: { local: true, begin: t => {
        calls++; const end = inner.begin(t);
        // The id stays on it: a reservation of this call must carry the same one, or the platform counts the call twice.
        return end && Object.assign((outcome: CallOutcome, whole?: boolean) => { if (!whole && outcome.kind !== "no-charge") cut = true; end(outcome); }, { callId: end.callId });
      } },
      seal: () => { if (!cut) this.db.prepare("UPDATE run SET calls = ? WHERE session_id = ?").run(calls, sessionId); },
    };
  }

  private rows(sessionId: string): Row[] {
    return this.db.prepare("SELECT * FROM report WHERE company_id = ? ORDER BY rowid").all(sessionId) as unknown as Row[];
  }

  /** The local record, with the cost each call has here: the server's answer, 0 for a local model, else unknown. */
  private local(sessionId: string) {
    const run = this.db.prepare("SELECT task_id, calls FROM run WHERE session_id = ?").get(sessionId) as { task_id: string; calls: number | null } | undefined;
    if (!run) return null;
    const rows = this.rows(sessionId);
    const isLocal = (r: Row) => LOCAL_PROVIDERS.has(r.provider as never);
    const billable = rows.filter(r => r.state !== "no-charge" || isLocal(r));
    const calls = billable.map(r => r.state === "open"
      ? { callId: r.call_id, provider: r.provider, model: r.model, state: "open" as const, costMicros: null }
      : { callId: r.call_id, provider: r.provider, model: r.model, state: "settled" as const, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
        // An Ollama "cloud" model is billed by somebody else.
        costMicros: isLocal(r) ? (/cloud/i.test(r.model) ? null : "0") : r.cost_micros });
    return { taskId: run.task_id, whole: run.calls === rows.length, rows, billable, hasLocal: rows.some(isLocal), calls, unbilledCalls: rows.length - billable.length };
  }

  /** The account a run belongs to: where its reports go, else who was signed in when it started. Null = nobody was, and it is still free. */
  private home(sessionId: string): Account | null {
    const link = this.getLink(sessionId);
    if (link) return link;
    const run = this.db.prepare("SELECT api_url, owner FROM run WHERE session_id = ?").get(sessionId) as { api_url: string | null; owner: string | null } | undefined;
    return run?.api_url && run.owner ? { apiUrl: run.api_url, owner: run.owner } : null;
  }

  /** Sends what waits for this session, also after a 404 that the user may have put right since. */
  private async sendAgain(sessionId: string, session: () => Session | null, companyId?: string): Promise<void> {
    const account = session(); const link = this.getLink(sessionId); const home = this.home(sessionId);
    // A run never moves to another account; only its company can be put right.
    if (!account || (home && !sameAccount(home, account))) return;
    const turnedAway = this.status(sessionId).refused > 0;
    if (companyId && (!link || turnedAway)) this.setLink(sessionId, { platformCompanyId: companyId, apiUrl: account.apiUrl, owner: account.owner });
    this.retry(sessionId);
    this.db.prepare("UPDATE report SET next_at = NULL WHERE company_id = ? AND state = 'pending'").run(sessionId);
    await this.send(session);
  }

  /** Sends until nothing more is confirmed or the time is up; what is left stays in the file. */
  async send(session: () => Session | null, signal?: AbortSignal): Promise<void> {
    const end = Date.now() + SEND_LIMIT_MS;
    const live = () => (signal?.aborted || Date.now() > end ? null : session());
    while (await this.flush(live) > 0);
  }

  /** The record of one session, checked against what the platform has stored under its call ids. */
  async check(sessionId: string, session: () => Session | null, read: ReadReports, companyId?: string): Promise<CheckedRun> {
    if (!this.local(sessionId)) return { record: null, reason: "no-record", unbilledCalls: 0 };
    await this.sendAgain(sessionId, session, companyId);
    const local = this.local(sessionId)!;
    const record = { version: "run-account.v1", runId: sessionId, taskId: local.taskId, calls: local.calls };
    const no = (reason: Unproven): CheckedRun => ({ record, reason, unbilledCalls: local.unbilledCalls });
    if (!local.whole || local.rows.some(r => r.state === "open" || r.reason === "not recorded")) return no("not-finished");
    if (!local.billable.length) return no("no-calls");
    if (local.hasLocal) return no("local-model");
    const link = this.getLink(sessionId); const account = session(); const home = this.home(sessionId);
    if (home && !(account && sameAccount(home, account))) return no("signed-out");
    if (!link || local.billable.some(r => r.state !== "reported")) return no("not-reported");
    const source = `r1.${sessionId}.${local.taskId}`;
    const stored = await storedReports(read, link.platformCompanyId, source);
    if (!stored) return no("unreadable");
    if (stored.size !== local.billable.length) return no("mismatch");
    const calls = [];
    for (const r of local.billable) {
      const s = stored.get(r.call_id);
      const count = (n: number | null) => (n === null ? null : String(n));
      if (!s || !r.call_id.startsWith(`${source}.`) || s.route !== "tenant-key" || s.provider !== r.provider || s.model !== r.model ||
          s.inputTokens !== count(r.input_tokens) || s.outputTokens !== count(r.output_tokens)) return no("mismatch");
      // The platform's cost, which an administrator may have settled after the report was sent.
      calls.push({ callId: r.call_id, provider: r.provider, model: r.model, state: "settled", inputTokens: r.input_tokens, outputTokens: r.output_tokens, costMicros: s.costMicros });
    }
    return { record: { ...record, calls }, reason: null, unbilledCalls: local.unbilledCalls };
  }
}

const sameAccount = (a: Account, b: Account) => a.apiUrl === b.apiUrl && a.owner === b.owner;

type Stored = { route: unknown; provider: unknown; model: unknown; inputTokens: unknown; outputTokens: unknown; costMicros: string | null };
/** Every page, or null when any part of the answer cannot be read. */
async function storedReports(read: ReadReports, companyId: string, source: string): Promise<Map<string, Stored> | null> {
  const found = new Map<string, Stored>();
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    let answer: Awaited<ReturnType<ReadReports>>;
    try { answer = await read({ companyId, source, ...(after ? { after } : {}) }); } catch { return null; }
    const body = answer.body as { version?: unknown; reports?: unknown; next?: unknown } | null;
    if (answer.status !== 200 || body?.version !== "usage-report-list.v1" || !Array.isArray(body.reports)) return null;
    for (const r of body.reports as Array<Partial<Stored> & { callId?: unknown } | null>) {
      if (!r || typeof r.callId !== "string" || !r.callId.startsWith(`${source}.`) || found.has(r.callId) ||
          (r.costMicros !== null && (typeof r.costMicros !== "string" || !MICROS.test(r.costMicros)))) return null;
      found.set(r.callId, { route: r.route, provider: r.provider, model: r.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costMicros: r.costMicros });
    }
    if (body.next === null) return found;
    if (typeof body.next !== "string" || !found.has(body.next) || body.next === after) return null;
    after = body.next;
  }
  return null;
}

/** Null while usage reports are off. Throws when the file cannot be used. */
export function openCodeAccounts(configDir: string, env: NodeJS.ProcessEnv = process.env): CodeAccounts | null {
  if (!usageReportsEnabled(env)) return null;
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  return new CodeAccounts(join(configDir, "run-accounts.db"));
}

/**
 * Records one `braavo code` run. `finish` never throws. `completed` = the run came to its own
 * end; only then can its record count as whole. What was not sent stays in the file: the next
 * run sends it, or, after a 404 or without a chosen company, the comparison of this session.
 */
export function startRun(configDir: string, sessionId: string, task: string, load: () => Config, options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}) {
  const accounts = openCodeAccounts(configDir, options.env);
  if (!accounts) return undefined;
  let run: ReturnType<CodeAccounts["forRun"]>;
  try { run = accounts.forRun(sessionId, task, runTarget(load)); } catch (error) { accounts.close(); throw error; }
  return {
    sink: run.sink,
    async finish(signal: AbortSignal, completed: boolean): Promise<{ reported: number; notReported: number } | null> {
      try {
        if (completed) run.seal();
        try { await accounts.send(platformSession(load, { signal, fetchImpl: options.fetchImpl }).session, signal); } catch { /* sent later */ }
        const { reported, notReported } = accounts.status(sessionId);
        return { reported, notReported };
      } catch { return null; } finally { accounts.close(); }
    },
  };
}

/**
 * The signed-in account and the company chosen with `braavo use`. What is missing is decided at the comparison.
 * Throws when the settings cannot be read: a run without its known owner could go to another account.
 */
function runTarget(load: () => Config): { account: Account; companyId?: string } | undefined {
  const cfg = load(); const account = accountOf(cfg);
  return account ? { account, companyId: cfg.defaultCompany } : undefined;
}

/** The accounts of two sessions for compare-runs; null while usage reports are off. An unusable file or answer proves nothing. */
export async function checkRuns(configDir: string, sessions: [string, string], load: () => Config, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; fetchImpl?: FetchLike } = {}): Promise<[CheckedRun, CheckedRun] | null> {
  const unreadable = (): CheckedRun => ({ record: null, reason: "unreadable", unbilledCalls: 0 });
  let accounts: CodeAccounts | null;
  try { accounts = openCodeAccounts(configDir, options.env); } catch { return [unreadable(), unreadable()]; }
  if (!accounts) return null;
  const { session, read } = platformSession(load, options);
  const one = async (id: string) => {
    try { return await accounts.check(id, session, read, load().defaultCompany); } catch { return unreadable(); }
  };
  try { return [await one(sessions[0]), await one(sessions[1])]; } finally { accounts.close(); }
}

/** The signed-in account, read again for every request, and the two routes it uses. */
export function platformSession(load: () => Config, options: { signal?: AbortSignal; fetchImpl?: FetchLike } = {}) {
  const request = (cfg: Config, path: string, body?: unknown) => apiFetch(path, {
    cfg, raw: true, ...(body === undefined ? {} : { method: "POST", body }), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])]) });
  const session = (): Session | null => {
    const cfg = load(); const account = accountOf(cfg);
    return account && { ...account, send: body => request(cfg, "/spend/usage-reports", body) };
  };
  const read: ReadReports = query => request(load(), `/spend/usage-reports?${new URLSearchParams(query)}`);
  return { session, read };
}
