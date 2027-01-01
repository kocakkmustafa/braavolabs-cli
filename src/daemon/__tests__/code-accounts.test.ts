import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { FetchLike } from "../../forge/client";
import type { Config } from "../../forge/config";
import { LOCALES, setLocale, t } from "../../forge/locale";
import { runAccountRows } from "../../forge/locale-run-accounts";
import { accountLines } from "../../forge/run-accounts-view";
import { checkRuns, startRun, type CheckedRun } from "../code-accounts";
import type { CallOutcome } from "../provider";
import { accountRun, compareAccounts } from "../run-accounting";
import { expectMode } from "../../test-support/platform";

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
const env = { BRAAVO_USAGE_REPORTS: "1" };
const used: CallOutcome = { kind: "usage", inputTokens: 10, outputTokens: 5 };
type Report = { callId: string; route: string; provider: string; model: string; inputTokens: string | null; outputTokens: string | null; costMicros: string | null };

let dir: string; let cfg: Config; let stored: Map<string, Report>; let requests: string[];
let down: boolean; let pageSize: number; let alter: (page: { version: string; reports: Report[]; next: string | null }) => unknown;
/** Stand-in for the platform's two routes; the real ones are joined in the platform's own test. */
const fetchImpl: FetchLike = async (url, init) => {
  const at = new URL(url); requests.push(`${init?.method ?? "GET"} ${at.pathname}${at.search}`);
  if (down) throw new TypeError("synthetic offline");
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (init?.method === "POST") {
    const b = JSON.parse(init.body); const text = (n: number | null) => (n === null ? null : String(n));
    if (b.scope.companyId !== "cmp_1") return json(404, { status: "unknown-scope" });
    const seen = stored.has(b.callId);
    if (!seen) stored.set(b.callId, { callId: b.callId, route: b.route, provider: b.provider, model: b.model, inputTokens: text(b.inputTokens), outputTokens: text(b.outputTokens), costMicros: b.inputTokens === null ? null : "700" });
    return json(seen ? 200 : 201, { status: seen ? "duplicate" : "recorded", costMicros: stored.get(b.callId)!.costMicros });
  }
  const all = [...stored.values()].filter(r => r.callId.startsWith(`${at.searchParams.get("source")}.`) && r.callId > (at.searchParams.get("after") ?? ""))
    .sort((a, b) => (a.callId < b.callId ? -1 : 1));
  const reports = all.slice(0, pageSize);
  return json(200, alter({ version: "usage-report-list.v1", reports, next: all.length > pageSize ? reports.at(-1)!.callId : null }));
};
const load = () => cfg;
const never = new AbortController().signal;

/** One run with these calls; `undefined` = the call never ended. */
async function record(task: string, outcomes: Array<CallOutcome | undefined>, o: { provider?: string; model?: string; finish?: boolean; completed?: boolean; whole?: boolean } = {}) {
  const id = randomUUID(); const run = startRun(dir, id, task, load, { env, fetchImpl })!;
  for (const outcome of outcomes) { const end = run.sink.begin({ provider: o.provider ?? "GROQ", model: o.model ?? "m" }); if (outcome) end!(outcome, o.whole ?? true); }
  if (o.finish !== false) await run.finish(never, o.completed ?? true);
  else open.push(run);
  return id;
}
const open: { finish(signal: AbortSignal, completed: boolean): Promise<unknown> }[] = [];
const check = async (a: string, b = a) => (await checkRuns(dir, [a, b], load, { env, fetchImpl }))!;
const reason = async (id: string) => (await check(id))[0].reason;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "run-accounts-")), ".braavo");
  cfg = { apiUrl: "https://braavolabs.com/api/v1", token: jwt({ tenantId: "tenant", userId: "owner" }), defaultCompany: "cmp_1" } as Config;
  stored = new Map(); requests = []; down = false; pageSize = 100; alter = page => page;
});
afterEach(async () => { for (const run of open.splice(0)) await run.finish(never, false); setLocale("en"); rmSync(join(dir, ".."), { recursive: true, force: true }); });

it("does nothing at all while the switch is off", async () => {
  for (const value of [undefined, "", "0", "true"]) {
    expect(startRun(dir, "s", "task", load, { env: { BRAAVO_USAGE_REPORTS: value }, fetchImpl })).toBeUndefined();
    expect(await checkRuns(dir, ["a", "b"], load, { env: { BRAAVO_USAGE_REPORTS: value }, fetchImpl })).toBeNull();
  }
  expect(existsSync(dir)).toBe(false);
  expect(requests).toEqual([]);
});

it("proves task, models and cost of two reported runs, page by page", async () => {
  pageSize = 1;
  const a = await record("Fix the tests", [used, used]); const b = await record("Fix the tests", [used], { model: "n" });
  const c = await record("Something else", [used]);
  const [left, right] = await check(a, b);
  expect([left.reason, right.reason]).toEqual([null, null]);
  const compared = compareAccounts(accountRun(left.record, a), accountRun(right.record, b), true);
  expect(compared).toMatchObject({ source: "platform", sameTask: true, sameModels: false, costDeltaMicroUsd: "-700",
    left: { calls: 2, costMicroUsd: "1400" }, right: { calls: 1, costMicroUsd: "700" } });
  const other = (await check(a, c))[1];
  expect(compareAccounts(accountRun(left.record, a), accountRun(other.record, c), true)).toMatchObject({ sameTask: false, costDeltaMicroUsd: null });
});

it("sends the task only as a digest that nobody without this computer's file can guess", async () => {
  const id = await record("Fix the tests", [used]);
  const callId = [...stored.keys()][0];
  expect(callId).toMatch(new RegExp(`^r1\\.${id}\\.[a-f0-9]{32}\\.[a-f0-9-]{36}$`));
  expectMode(join(dir, "run-accounts.db"), 0o600);
  expect(readFileSync(join(dir, "run-accounts.db")).toString("latin1") + JSON.stringify([...stored])).not.toContain("Fix the tests");
  const task = callId.split(".")[2]; dir = join(dir, "other-computer");
  await record("Fix the tests", [used]);
  expect([...stored.keys()][1].split(".")[2]).not.toBe(task);
});

it("takes the cost from the platform, also when it was settled later", async () => {
  const id = await record("t", [{ kind: "unknown" }]);
  const [open] = await check(id);
  expect(open.reason).toBeNull();
  expect(accountRun(open.record, id)).toMatchObject({ calls: 1, unknownCostCalls: 1, costMicroUsd: null });
  [...stored.values()][0].costMicros = "4200";
  expect(accountRun((await check(id))[0].record, id)).toMatchObject({ complete: true, costMicroUsd: "4200" });
});

it("never proves a run that is unknown, cut, empty or local", async () => {
  expect(await reason(randomUUID())).toBe("no-record");
  expect(await reason(await record("t", [used], { finish: false }))).toBe("not-finished");
  expect(await reason(await record("t", [used, undefined]))).toBe("not-finished");
  // The answer stopped without its own end: the run may have gone on elsewhere, whatever it said.
  expect(await reason(await record("t", [{ kind: "unknown" }], { whole: false }))).toBe("not-finished");
  expect(await reason(await record("t", []))).toBe("no-calls");
  expect(await reason(await record("t", [{ kind: "no-charge" }]))).toBe("no-calls");
  const before = stored.size;
  const local = await record("t", [used], { provider: "OLLAMA", model: "qwen" });
  const [checked] = await check(local);
  expect(checked.reason).toBe("local-model");
  expect(accountRun(checked.record, local)).toMatchObject({ costMicroUsd: "0" });
  const cloud = await record("t", [used], { provider: "OLLAMA", model: "big:cloud" });
  expect(accountRun((await check(cloud))[0].record, cloud)).toMatchObject({ costMicroUsd: null, unknownCostCalls: 1 });
  expect(stored.size).toBe(before);
});

it("names calls that were not charged and leaves them out of the record", async () => {
  const id = await record("t", [used, { kind: "no-charge" }]);
  expect((await check(id))[0]).toMatchObject({ reason: null, unbilledCalls: 1, record: { calls: [{ costMicros: "700" }] } });
});

it.each<[string, (r: Report) => void]>([
  ["another model", r => { r.model = "other"; }], ["another provider", r => { r.provider = "OPENAI"; }], ["another route", r => { r.route = "house"; }],
  ["other token counts", r => { r.inputTokens = "11"; }], ["counts for an unknown usage", r => { r.outputTokens = null; }],
])("finds a stored report with %s", async (_name, change) => {
  const id = await record("t", [used, used]);
  change([...stored.values()][1]);
  expect(await reason(id)).toBe("mismatch");
});

it("finds a missing and an extra stored report", async () => {
  const id = await record("t", [used, used]); const [first] = stored.values();
  stored.delete(first.callId);
  expect(await reason(id)).toBe("mismatch");
  stored.set(first.callId, first);
  const extra = first.callId.slice(0, -36) + randomUUID();
  stored.set(extra, { ...first, callId: extra });
  expect(await reason(id)).toBe("mismatch");
});

it("finds a call removed from the local file", async () => {
  const id = await record("t", [used, used]);
  const db = new DatabaseSync(join(dir, "run-accounts.db"));
  db.prepare("DELETE FROM report WHERE rowid = (SELECT MIN(rowid) FROM report)").run(); db.close();
  expect(await reason(id)).toBe("not-finished");
});

it.each<[string, () => void]>([
  ["another version", () => { alter = p => ({ ...p, version: "usage-report-list.v2" }); }],
  ["a report of another run", () => { alter = p => ({ ...p, reports: [...p.reports, { ...p.reports[0], callId: `r1.x.${randomUUID()}` }] }); }],
  ["a repeated report", () => { alter = p => ({ ...p, reports: [...p.reports, p.reports[0]] }); }],
  ["a cost that is no amount", () => { alter = p => ({ ...p, reports: p.reports.map(r => ({ ...r, costMicros: "-1" })) }); }],
  ["a missing cost field", () => { alter = p => ({ ...p, reports: p.reports.map(({ costMicros: _, ...r }) => r) }); }],
  ["a next page that names nothing seen", () => { alter = p => ({ ...p, next: "x" }); }],
  ["a next page that starts where this one did", () => {
    let first: string | undefined; // the second page is empty, so only its start can give it away
    alter = p => { const again = first; first ??= p.reports[0].callId; return { ...p, reports: again ? [] : p.reports, next: first }; };
  }],
  ["no next field", () => { alter = ({ next: _, ...p }) => p; }],
])("does not trust an answer with %s", async (_name, change) => {
  const id = await record("t", [used]);
  change();
  expect(await reason(id)).toBe("unreadable");
});

it("sends at the next comparison what could not be sent after the run", async () => {
  down = true; const id = await record("t", [used]);
  expect(await reason(id)).toBe("not-reported");
  down = false;
  expect(await reason(id)).toBeNull();
  expect(stored.size).toBe(1);
});

it("reports to the company chosen later, and never moves a stored report to another account", async () => {
  delete cfg.defaultCompany; const id = await record("t", [used]);
  expect(await reason(id)).toBe("not-reported");
  cfg.defaultCompany = "cmp_wrong"; expect(await reason(id)).toBe("not-reported");
  cfg.defaultCompany = "cmp_1"; expect(await reason(id)).toBeNull();
  cfg.defaultCompany = "cmp_wrong"; expect(await reason(id)).toBeNull(); // still read from where it was sent
  cfg.token = jwt({ tenantId: "tenant", userId: "someone" }); expect(await reason(id)).toBe("signed-out");
  delete cfg.token; expect(await reason(id)).toBe("signed-out");
  expect(stored.size).toBe(1);
});

it("reports a run that failed or was interrupted, and never proves it", async () => {
  const id = await record("t", [used, used], { completed: false });
  expect(stored.size).toBe(2);
  expect(await reason(id)).toBe("not-finished");
});

it("never sends a run to another account, whatever company that account chose", async () => {
  cfg.defaultCompany = "cmp_wrong"; const refused = await record("t", [used]);
  delete cfg.defaultCompany; const unlinked = await record("t", [used]);
  const own = cfg.token; const url = cfg.apiUrl; const before = requests.length;
  cfg.token = jwt({ tenantId: "other", userId: "someone" }); cfg.defaultCompany = "cmp_1";
  expect([await reason(refused), await reason(unlinked)]).toEqual(["signed-out", "signed-out"]);
  cfg.token = own; cfg.apiUrl = "https://elsewhere.test/api/v1";
  expect([await reason(refused), await reason(unlinked)]).toEqual(["signed-out", "signed-out"]);
  expect(requests.length).toBe(before);
  cfg.apiUrl = url;
  expect([await reason(refused), await reason(unlinked)]).toEqual([null, null]);
});

it("gives a run made signed out to the first account that compares it, and to no other", async () => {
  const own = cfg.token; delete cfg.token; const id = await record("t", [used]);
  expect(await reason(id)).toBe("not-reported");
  cfg.token = own; expect(await reason(id)).toBeNull();
  cfg.token = jwt({ tenantId: "other", userId: "someone" }); expect(await reason(id)).toBe("signed-out");
});

it("records nothing when it cannot read who is signed in", async () => {
  const id = randomUUID();
  expect(() => startRun(dir, id, "t", () => { throw new Error("locked"); }, { env, fetchImpl })).toThrow("locked");
  expect(await reason(id)).toBe("no-record");
});

it("does not call a run finished when one of its calls could not be recorded", async () => {
  const id = randomUUID(); const run = startRun(dir, id, "t", load, { env, fetchImpl })!;
  const db = new DatabaseSync(join(dir, "run-accounts.db"));
  db.exec("CREATE TRIGGER full BEFORE INSERT ON report WHEN NEW.state = 'open' BEGIN SELECT RAISE(ABORT, 'full'); END");
  expect(run.sink.begin({ provider: "GROQ", model: "m" })).toBeUndefined();
  db.exec("DROP TRIGGER full"); db.close();
  run.sink.begin({ provider: "GROQ", model: "m" })!(used, true);
  await run.finish(never, true);
  expect(await reason(id)).toBe("not-finished");
});

it("hands on the id of the stored call, so a reservation of the same call is counted once", async () => {
  const id = randomUUID(); const run = startRun(dir, id, "t", load, { env, fetchImpl })!;
  const end = run.sink.begin({ provider: "GROQ", model: "m" })!;
  expect(end.callId).toMatch(new RegExp(`^r1\\.${id}\\.`));
  end(used, true); await run.finish(never, true);
  expect([...stored.keys()]).toEqual([end.callId]);
});

it("keeps the running call of another session open", async () => {
  const first = randomUUID(); const run = startRun(dir, first, "t", load, { env, fetchImpl })!;
  const end = run.sink.begin({ provider: "GROQ", model: "m" })!;
  await record("t", [used]);
  end(used, true); await run.finish(never, true);
  expect((await check(first))[0]).toMatchObject({ reason: null, record: { calls: [{ inputTokens: 10 }] } });
});

it("stops sending when the user interrupts, and the end of the run never throws", async () => {
  const id = randomUUID(); const run = startRun(dir, id, "t", load, { env, fetchImpl })!;
  run.sink.begin({ provider: "GROQ", model: "m" })!(used, true);
  const stop = new AbortController(); stop.abort();
  expect(await run.finish(stop.signal, true)).toEqual({ reported: 0, notReported: 1 });
  expect(requests).toEqual([]);
  const broken = startRun(dir, randomUUID(), "t", load, { env, fetchImpl })!;
  broken.sink.begin({ provider: "GROQ", model: "m" })!(used, true);
  cfg = undefined as never;
  expect(await broken.finish(never, true)).toEqual({ reported: 0, notReported: 1 });
  expect((await checkRuns(dir, [id, id], () => { throw new Error("private"); }, { env, fetchImpl }))!.map(c => c.reason)).toEqual(["unreadable", "unreadable"]);
});

it("says proven only when the platform confirmed both sides, and why not otherwise", async () => {
  const a = await record("t", [used, { kind: "no-charge" }]); const b = await record("t", [used, used]);
  const lines = (l: CheckedRun, r: CheckedRun) =>
    accountLines(compareAccounts(accountRun(l.record, a), accountRun(r.record, b), l.reason === null && r.reason === null), l, r);
  const [left, right] = await check(a, b);
  expect(lines(left, right)).toEqual([
    "A · calls 1 · cost $0.0007 · models GROQ/m", "A · calls that were not charged, not counted above: 1", "B · calls 2 · cost $0.0014 · models GROQ/m",
    "Task: the same in both runs.", "Models: the same in both runs.", "Cost difference (B minus A): $0.0007",
    "Task, models and cost match the usage reports stored on the platform. The file counts cover checkpointed text only.",
  ]);
  const half = lines(left, { ...right, reason: "mismatch" });
  expect(half.slice(-2)).toEqual(["Checkpointed text only. Task identity, model and cost are unverified.", "B is not verified: the record differs from the platform's stored reports."]);
  expect(half.join()).not.toContain("match the usage reports");
  const none: CheckedRun = { record: null, reason: "no-record", unbilledCalls: 0 };
  expect(lines(none, none)).toHaveLength(3);
});

it("has every text in all languages", () => {
  for (const row of runAccountRows) {
    expect(new Set(row).size, row[0]).toBeGreaterThan(12);
    const slots = (s: string) => (s.match(/\{\d\}/g) ?? []).sort().join();
    for (const cell of row) expect(slots(cell), cell).toBe(slots(row[0]));
    for (const locale of LOCALES) { setLocale(locale); expect(t(row[0]).trim()).not.toBe(""); if (locale !== "en") expect(t(row[0]), locale).not.toBe(row[0]); }
  }
});
