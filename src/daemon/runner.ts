import type { DaemonStore } from "./store";
import type { CompanyMemory } from "./memory";
import type { AgentRow } from "./store";
import { consolidateMemory, SUMMARY_INPUT_MAX } from "./compaction";
import { budgetBlock, checkBudgets } from "./budget";
import { collectStream } from "../core/stream";
import { DEFAULT_INFERENCE_TIMEOUT_MS } from "../forge/request-scope";
import { effortNote, prepareCall, redact, refusedUnbilled, SpendHoldRefused, type ProtectedCall, type ProviderDeps } from "./provider";
import { held } from "./spend-holds";
import { unknownUsage } from "./goal-spend";
import { modelTextBytes } from "../core/model-text";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CONFIG_DIR } from "../forge/config";
import { BrowseError, fetchChecked, loadPolicy, untrusted, UNTRUSTED_NOTE, type BrowseDeps, type BrowserPolicy } from "./browse";
import { parseFeed } from "./triggers";
import { checkMonitor, makeMonitorStore, summaryPrompt, type CheckOutcome, type MonitorDef, type NotifyKind } from "../forge/monitor";
/**
 * Routine runner: one due routine → one model call for its agent (./provider).
 * The result lands in the daemon's own SQLite (conversation + messages for
 * search, cost event, activity).
 *
 * Web preflight (design §6.4): the routine's pages are checked model-free with
 * the `braavo monitor` core. No change → no model call. A change → the agent
 * summarises it (page text wrapped as untrusted), the finding is appended to
 * the company's markdown memory and a notification goes out. Without a usable
 * model the raw signals are still recorded and notified.
 *
 * RSS preflight: feeds are fetched model-free under the browser URL policy (https only, no private
 * addresses, size/time limits); only unseen items reach the model (as untrusted content).
 *
 * Not yet: tools/agent loop, script preflight, per-model USD pricing
 * (cost events carry tokens, usd stays 0).
 */

export interface RunnerDeps extends ProviderDeps {
  timeoutMs?: number;
  /** Monitor state per routine (default ~/.braavo/monitor/routines). */
  monitorRoot?: string;
  /** Markdown company memory (default ~/.braavo/memory). */
  memoryRoot?: string;
  /** Company memory (plan 4.1–4.3): snapshots, related notes, the task journal and git commits. */
  memory?: CompanyMemory;
  /** Agent browser (plan 5.1): pages a task links to, read under the URL policy. */
  browser?: { read(url: string): Promise<{ url: string; title: string; text: string; truncated: boolean }> };
  /** CLI employees (plan 3.1): tasks of agents whose engine is claude-code, codex or gemini. */
  worker?: import("./workers").WorkerDeps;
  /** Hard Stop (BRA-231): runs register here and are aborted by Stop. */
  runs?: import("./runs").RunRegistry;
  /** Set by `runRoutine` for the inner run: aborted by Stop, joined with the time limit on every model call. */
  signal?: AbortSignal;
  /** Skills (plan 5.3): an agent's task runs with its skills' instructions. */
  skills?: { promptFor(names: string[]): string };
  /** RSS preflight: browser URL policy (default ~/.braavo/browser.json) and fetch internals (tests). */
  rss?: { policy?: BrowserPolicy; browse?: BrowseDeps };
  /** Desktop/phone notification for a finding; failures are ignored. */
  notify?: (title: string, body: string) => void;
}

const SETUP_NOTE = "setup needed: add a key (braavo keys add <provider>) or pull a local model (braavo models pull <name>); see braavo setup";

const pageId = (url: string) => `p-${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;
const RECURRING_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const priceKey = (prices: string[]) => [...new Set(prices.map(p => p.replace(/\s+/g, "")))].sort().join("|");

function signalLines(o: CheckOutcome): string[] {
  const lines = o.changes.filter(c => c.kind !== "text").map(c => `${c.kind}: ${[...c.added.map(a => `+${a}`), ...c.removed.map(r => `-${r}`)].join(", ")}`);
  return lines.length ? lines : ["text changed"];
}

/** Append a dated finding to memory/<companyId>/findings/<role>.md (owner-only). */
export function appendFinding(root: string, companyId: string, role: string, entry: { at: string; title: string; pages: CheckOutcome[]; summary?: string }): string {
  const dir = join(root, companyId.replace(/[^A-Za-z0-9_-]/g, ""), "findings");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${role.replace(/[^a-z0-9-]/gi, "").toLowerCase() || "agent"}.md`);
  const lines = [`\n## ${entry.at.slice(0, 16).replace("T", " ")} UTC · ${entry.title}`, ""];
  for (const p of entry.pages) lines.push(`- ${p.url}`, ...signalLines(p).map(l => `  - ${l}`));
  if (entry.summary) lines.push("", entry.summary.trim());
  appendFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  return file;
}

/** `cut`: a Stop ended the run after a part of its work was saved. */
export interface RunResult { outcome: string; note?: string; cut?: boolean }
const STOPPED: RunResult = { outcome: "stopped", note: "stopped by the user" };

/**
 * Plan 4.4: the nightly memory consolidation. Archiving needs no model; the summary uses
 * the routine's agent only when it has a usable model within budget.
 */
async function runConsolidation(store: DaemonStore, routine: { company_id: string }, agent: AgentRow, deps: RunnerDeps, noModel: string | null): Promise<RunResult> {
  if (!deps.memory) return { outcome: "skipped-preflight-unsupported", note: "company memory is not enabled" };
  const call = noModel ? null : prepareCall({ provider: agent.provider, model: agent.model, effort: agent.effort, effortRounding: agent.effort_rounding }, held(store, { companyId: routine.company_id, agentId: agent.id }, deps));
  const summarize = call?.ok ? async (_owner: AgentRow, text: string) => {
    const r = await ask(store, routine.company_id, agent, deps, call, call.mask(text).slice(-SUMMARY_INPUT_MAX), CONSOLIDATE_SYSTEM);
    store.recordCost({ companyId: routine.company_id, agentId: agent.id, provider: agent.provider, model: agent.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens });
    return r.text;
  } : undefined;
  const report = await consolidateMemory(store, deps.memory, routine.company_id, { summarize, signal: deps.signal });
  const how = summarize ? `${report.summarized} summarised` : `archived only${noModel ? ` (${noModel.split(":")[0]})` : call && !call.ok ? " (no usable model)" : ""}`;
  const cut = report.agents > 0 && deps.signal?.aborted === true;
  return { outcome: report.agents ? "consolidated" : "no-change", note: `${report.agents} journals, ${report.archived} entries archived, ${how}${report.waiting ? `, ${report.waiting} waiting (this month's archive is full)` : ""}${report.changed ? `, ${report.changed} left for the next night (changed meanwhile)` : ""}${cut ? ", stopped before the end" : ""}`, ...(cut ? { cut } : {}) };
}

const CONSOLIDATE_SYSTEM = "You keep an agent's work journal short. Summarise the journal entries you are given into at most 12 bullets: what was done, decisions, facts worth keeping, open threads. Same language as the entries.";

/**
 * One model call of a routine. A Stop ends the call itself, not only the wait for it. The provider then sends no usage, though it
 * may bill what it had already worked on: that is counted at the worst case, like a goal's cut call, never as nothing.
 */
async function ask(store: DaemonStore, companyId: string, agent: AgentRow, deps: RunnerDeps, call: Extract<ProtectedCall, { ok: true }>, question: string, system?: string) {
  const early = deps.signal?.aborted === true; // the call was never sent
  const cut = () => !early && deps.signal?.aborted === true;
  const usage = () => unknownUsage(agent, modelTextBytes(system ?? "", question));
  try {
    const r = await collectStream(call.stream({ system, messages: [{ role: "user", content: question }] }, inferenceSignal(deps)));
    return cut() && !r.inputTokens && !r.outputTokens ? { ...r, ...usage() } : r;
  } catch (error) {
    if (cut() && !refusedUnbilled(error)) {
      try { store.recordCost({ companyId, agentId: agent.id, provider: agent.provider, model: agent.model, ...usage() }); } catch { /* the store was closed meanwhile */ }
    }
    throw error;
  }
}

/** The model-call time limit, joined with Stop's signal when this run is registered. */
const inferenceSignal = (deps: RunnerDeps): AbortSignal => {
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS);
  return deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout;
};

/**
 * Hard Stop (BRA-231): a routine run registers like a task. With the gate closed it does nothing ("skipped"); a Stop during
 * the run cancels its page fetch or model call and the run reports "stopped". `stop` ends only this one run (MOB-07: Stop on
 * the phone after /run).
 */
export async function runRoutine(store: DaemonStore, routineId: string, deps: RunnerDeps, stop?: AbortSignal): Promise<RunResult> {
  const gate = deps.runs?.register("routine");
  if (gate?.signal.aborted) { gate.end(); return { outcome: "skipped", note: "stopped by the user; resume to run" }; }
  try {
    if (stop?.aborted) return { ...STOPPED };
    const signal = gate && stop ? AbortSignal.any([gate.signal, stop]) : stop ?? gate?.signal;
    const result = await runRoutineBody(store, routineId, signal ? { ...deps, signal } : deps);
    // Journals already archived are not called stopped, whichever Stop it was: the run is recorded with what it did.
    if (gate?.signal.aborted) return result.cut ? result : { ...STOPPED };
    // The same for an answer that was already saved when the phone stopped this one run.
    return stop?.aborted && result.outcome !== "ran" && result.outcome !== "consolidated" ? { ...STOPPED } : result;
  } finally {
    gate?.end();
  }
}

async function runRoutineBody(store: DaemonStore, routineId: string, deps: RunnerDeps): Promise<RunResult> {
  const routine = store.getRoutine(routineId);
  if (!routine) return { outcome: "failed", note: "routine not found" };
  const agent = store.getAgent(routine.agent_id);
  if (!agent) return { outcome: "failed", note: "agent not found" };
  if (agent.status === "paused") return { outcome: "skipped-paused", note: agent.name };
  // Over budget: model calls stop; a web routine still runs its free page check.
  const blocked = budgetBlock(store, routine.company_id, agent.id, new Date().toISOString());
  // K3: an agent in error has no usable model yet; its stored provider is only a placeholder.
  const setupNeeded = agent.status === "error";

  let preflight: { type?: unknown };
  try { preflight = JSON.parse(routine.preflight); } catch { preflight = {}; }
  if (preflight.type === "web") return runWebRoutine(store, routine, agent, preflight as { urls?: unknown; notify?: unknown }, deps, blocked);
  if (preflight.type === "consolidate") return runConsolidation(store, routine, agent, deps, blocked ?? (setupNeeded ? SETUP_NOTE : null));
  if (preflight.type === "rss" && !blocked && !setupNeeded) return runRssRoutine(store, routine, agent, preflight as { urls?: unknown }, deps);
  if (blocked) return { outcome: "skipped-budget", note: blocked };
  if (setupNeeded) return { outcome: "failed", note: SETUP_NOTE };
  if (preflight.type !== "none") return { outcome: "skipped-preflight-unsupported", note: `preflight ${String(preflight.type)} not implemented` };

  const call = prepareCall({ provider: agent.provider, model: agent.model, effort: agent.effort, effortRounding: agent.effort_rounding }, held(store, { companyId: routine.company_id, agentId: agent.id }, deps));
  if (!call.ok) return { outcome: "failed", note: call.message };
  const provider = agent.provider;

  let result: Awaited<ReturnType<typeof collectStream>>;
  try {
    result = await ask(store, routine.company_id, agent, deps, call, routine.prompt, agent.system_prompt || undefined);
  } catch (error) {
    if (error instanceof SpendHoldRefused) return { outcome: "skipped-budget", note: error.message };
    return { outcome: "failed", note: redact(error instanceof Error ? error.message : String(error), call.mask) };
  }

  const conversationId = store.createConversation({ companyId: routine.company_id, agentId: agent.id, title: call.mask(routine.name) });
  store.addMessage(conversationId, "user", call.mask(routine.prompt));
  store.addMessage(conversationId, "assistant", result.text);
  store.recordCost({ companyId: routine.company_id, agentId: agent.id, runId: conversationId, provider, model: agent.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
  checkBudgets(store, routine.company_id, agent.id, new Date().toISOString(), deps.notify);
  store.activity({ companyId: routine.company_id, actor: agent.id, verb: "ran-routine", objectType: "routine", objectId: routine.id, summary: call.mask(routine.name) });

  const note = [conversationId, `${result.inputTokens}/${result.outputTokens} tokens`, result.stopReason !== "end_turn" ? `stop ${result.stopReason}` : undefined, effortNote(call.effort)]
    .filter(Boolean).join(" · ");
  return { outcome: "ran", note };
}

const RSS_MAX_SEEN = 500;

/** RSS preflight: unseen feed items (first run = baseline, nothing reported) go to the agent, fenced as untrusted. */
async function runRssRoutine(store: DaemonStore, routine: Routine, agent: Agent, preflight: { urls?: unknown }, deps: RunnerDeps): Promise<RunResult> {
  const urls = Array.isArray(preflight.urls) ? preflight.urls.filter((u): u is string => typeof u === "string").slice(0, 20) : [];
  if (!urls.length) return { outcome: "failed", note: "rss preflight has no URLs" };
  const insecure = urls.find(u => !/^https:\/\//i.test(u));
  if (insecure) return { outcome: "failed", note: `rss preflight: https feeds only (${insecure.slice(0, 80)})` };
  const dir = join(deps.monitorRoot ?? join(CONFIG_DIR, "monitor", "routines"), routine.id.replace(/[^A-Za-z0-9_-]/g, ""));
  const stateFile = join(dir, "rss-seen.json");
  let seen: Record<string, unknown> = {};
  try { const raw = JSON.parse(readFileSync(stateFile, "utf8")) as unknown; if (raw && typeof raw === "object" && !Array.isArray(raw)) seen = raw as Record<string, unknown>; } catch { /* first run */ }
  const policy = deps.rss?.policy ?? loadPolicy(join(CONFIG_DIR, "browser.json"));
  const fresh: Array<{ feed: string; id: string; title: string; link: string; summary: string }> = [];
  const next: Record<string, string[]> = {}; const ordered: Record<string, string[]> = {};
  const failed: string[] = []; let baseline = 0;
  const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return "?"; } };
  for (const url of urls) {
    if (deps.signal?.aborted) break;
    try {
      const signal = deps.signal && AbortSignal.any([deps.signal, AbortSignal.timeout(deps.rss?.browse?.timeoutMs ?? 20_000)]);
      const page = await fetchChecked(url, policy, { ...deps.rss?.browse, signal, acceptHeader: "application/rss+xml,application/atom+xml,application/xml;q=0.9,text/xml;q=0.9,*/*;q=0.1", accept: /xml|rss|atom|text\/plain/i, httpsOnly: true });
      const items = parseFeed(page.body);
      if (!items.length) { failed.push(`${hostOf(url)} (no feed items)`); continue; }
      const before = Array.isArray(seen[url]) ? (seen[url] as unknown[]).filter((x): x is string => typeof x === "string") : undefined;
      if (!before) baseline++;
      else for (const i of items) if (!before.includes(i.id)) fresh.push({ feed: url, id: i.id, title: i.title || i.link, link: i.link, summary: i.summary });
      ordered[url] = items.map(i => i.id); next[url] = before ?? [];
    } catch (error) { failed.push(`${hostOf(url)} (${error instanceof BrowseError ? `http ${error.status}` : "error"})`); }
  }
  if (deps.signal?.aborted) return { ...STOPPED }; // MOB-07: a feed cut by Stop is not a failed feed, and the seen list stays
  // State moves only past items that were shown to the model/memory and recorded; the rest wait for the next run.
  const shown = fresh.slice(0, 30); const later = fresh.length - shown.length;
  const commitSeen = () => {
    const pending = new Set(fresh.slice(30).map(i => `${i.feed}\n${i.id}`));
    const out: Record<string, unknown> = { ...seen };
    for (const url of Object.keys(ordered)) {
      const keep = ordered[url].filter(id => !pending.has(`${url}\n${id}`));
      out[url] = [...keep, ...next[url]].filter((id, n, all) => all.indexOf(id) === n).slice(0, RSS_MAX_SEEN);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, stateFile);
  };
  const counts = [`${urls.length} feeds`, baseline ? `${baseline} baseline` : undefined, failed.length ? `${failed.length} failed: ${failed.join(", ")}` : undefined].filter(Boolean).join(" · ");
  if (!fresh.length) { commitSeen(); return { outcome: failed.length === urls.length ? "failed" : "no-change", note: counts }; }

  const prompt = [routine.prompt, "", UNTRUSTED_NOTE, ...shown.map(i => untrusted({ url: i.link || i.feed, title: i.title, text: i.summary, truncated: false }))].join("\n");
  const call = prepareCall({ provider: agent.provider, model: agent.model, effort: agent.effort, effortRounding: agent.effort_rounding }, held(store, { companyId: routine.company_id, agentId: agent.id }, deps));
  let summary: string | undefined; let note: string | undefined;
  if (call.ok) {
    try {
      const r = await ask(store, routine.company_id, agent, deps, call, prompt, agent.system_prompt || undefined);
      summary = r.text.trim() || undefined;
      store.recordCost({ companyId: routine.company_id, agentId: agent.id, provider: agent.provider, model: agent.model, inputTokens: r.inputTokens, outputTokens: r.outputTokens });
      checkBudgets(store, routine.company_id, agent.id, new Date().toISOString(), deps.notify);
    } catch (error) { note = `summary failed: ${redact(error instanceof Error ? error.message : String(error), call.mask, 120)}`; }
  } else note = `no summary: ${call.message}`;
  // Stop (BRA-231): a cut summary is not a failed summary. Nothing is written or announced, and the seen list stays, so the posts are offered again after a resume.
  if (deps.signal?.aborted) return { ...STOPPED };
  // Fallback text is written to company memory: feed text is one short line, links only if http(s), fenced as untrusted.
  const line = (t: string, n: number) => t.replace(/\s+/g, " ").trim().slice(0, n);
  const okLink = (l: string) => { try { return /^https?:$/.test(new URL(l).protocol) ? line(l, 300) : ""; } catch { return ""; } };
  const body = summary ?? untrusted({ url: urls[0], title: "feed items", truncated: false, text: shown.map(i => `- ${line(i.title, 200)}${okLink(i.link) ? ` (${okLink(i.link)})` : ""}`).join("\n") });
  try {
    appendFinding(deps.memory?.root ?? deps.memoryRoot ?? join(CONFIG_DIR, "memory"), routine.company_id, agent.role, { at: new Date().toISOString(), title: routine.name, pages: [], summary: body });
    deps.memory?.commit(`${agent.id}: findings/${agent.role}.md`);
  } catch (error) {
    // Not recorded: the seen list stays as it was, so the next run offers these items again.
    return { outcome: "failed", note: `${counts} · finding not saved: ${redact(error instanceof Error ? error.message : String(error), call.ok ? call.mask : undefined, 120)}` };
  }
  commitSeen();
  store.activity({ companyId: routine.company_id, actor: agent.id, verb: "found-change", objectType: "routine", objectId: routine.id, summary: `${shown.length} new feed items` });
  try { deps.notify?.(`${agent.name}: ${fresh.length} new item${fresh.length > 1 ? "s" : ""}`, body.split("\n").find(l => l.trim())?.replace(/^[-*•]\s*/, "").slice(0, 180) ?? ""); } catch { /* best effort */ }
  return { outcome: "changed", note: [counts, `${shown.length} new`, later ? `+${later} more next run` : undefined, note].filter(Boolean).join(" · ") };
}

type Routine = NonNullable<ReturnType<DaemonStore["getRoutine"]>>;
type Agent = NonNullable<ReturnType<DaemonStore["getAgent"]>>;

async function runWebRoutine(store: DaemonStore, routine: Routine, agent: Agent, preflight: { urls?: unknown; notify?: unknown }, deps: RunnerDeps, budgetBlocked: string | null = null): Promise<RunResult> {
  const urls = Array.isArray(preflight.urls) ? preflight.urls.filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u)).slice(0, 20) : [];
  if (!urls.length) return { outcome: "failed", note: "web preflight has no URLs" };
  const notify = (Array.isArray(preflight.notify) ? preflight.notify : ["price", "plans", "promo", "release"]) as NotifyKind[];
  const monitorStore = makeMonitorStore(join(deps.monitorRoot ?? join(CONFIG_DIR, "monitor", "routines"), routine.id.replace(/[^A-Za-z0-9_-]/g, "")));

  const outcomes: CheckOutcome[] = []; const failed: string[] = []; const defs = new Map<string, MonitorDef>();
  const snapshots = new Map<string, ReturnType<typeof monitorStore.readState>>(); // page state before this run, to put back if Stop cuts the run
  const undo = (): RunResult => {
    for (const [url, before] of snapshots) if (before.state) monitorStore.writeState(defs.get(url)!.id, before.state, before.text ?? "");
    return { ...STOPPED };
  };
  for (const url of urls) {
    if (deps.signal?.aborted) break;
    const def: MonitorDef = { id: pageId(url), url, notify, everyMinutes: 15, createdAt: routine.created_at };
    defs.set(url, def);
    try { snapshots.set(url, monitorStore.readState(def.id)); outcomes.push(await checkMonitor(def, { store: monitorStore, browse: deps.rss?.browse, signal: deps.signal })); }
    catch { failed.push(url); }
  }
  // A change must survive an immediate second fetch: pages that rotate prices per request
  // (A/B tests, monthly/annual toggles) are "unstable" and neither summarised nor notified.
  const unstable = new Set<string>();
  for (const o of outcomes.filter(x => x.kind === "changed")) {
    if (deps.signal?.aborted) break;
    try { if ((await checkMonitor(defs.get(o.url)!, { store: monitorStore, browse: deps.rss?.browse, signal: deps.signal })).kind !== "no-change") unstable.add(o.url); }
    catch { /* the first fetch stands */ }
  }
  if (deps.signal?.aborted) return undo();
  // Pages that serve one price set for hours and another after (slow A/B tests) pass the second
  // fetch; a price-only change back to a set already seen in the last 14 days is "recurring":
  // kept in the history, not summarised or notified.
  const recurring = new Set<string>();
  const since = new Date(Date.now() - RECURRING_WINDOW_MS).toISOString();
  for (const o of outcomes) {
    if (o.kind !== "changed" || unstable.has(o.url) || !o.prices.length || o.changes.some(c => c.kind !== "price")) continue;
    const key = priceKey(o.prices);
    if (store.facts(routine.company_id, "price", o.url).some(f => f.valid_to !== null && f.valid_to >= since && priceKey(f.value.split(", ")) === key)) recurring.add(o.url);
  }
  // FK-13: every page's price set over time (baseline and confirmed changes), for the panel's history.
  // The facts go with the snapshots: written here when the run ends without a summary step, otherwise only after the Stop check below
  // (a Stop-cancelled change must leave no fact, or a later real change looks "recurring" and is never reported).
  const writeFacts = () => { for (const o of outcomes) if (!unstable.has(o.url) && (o.prices.length || o.previousPrices.length)) store.recordFact({ companyId: routine.company_id, subject: o.url, predicate: "price", value: o.prices.join(", ") || "—", at: o.at, source: routine.id }); };
  const changed = outcomes.filter(o => o.kind === "changed" && !unstable.has(o.url) && !recurring.has(o.url));
  const baseline = outcomes.filter(o => o.kind === "first").length;
  const counts = [`${urls.length} pages`, baseline ? `${baseline} baseline` : undefined, unstable.size ? `${unstable.size} unstable` : undefined, recurring.size ? `${recurring.size} recurring` : undefined, failed.length ? `${failed.length} failed` : undefined].filter(Boolean).join(" · ");
  if (!changed.length) { writeFacts(); return { outcome: failed.length === urls.length ? "failed" : "no-change", note: counts }; }

  // A change: let the agent summarise it, page text as untrusted data.
  let summary: string | undefined; let note: string | undefined; let conversationId: string | undefined;
  const call = agent.status === "error"
    ? { ok: false as const, code: "missing-key" as const, message: SETUP_NOTE }
    : budgetBlocked
    ? { ok: false as const, code: "missing-key" as const, message: budgetBlocked }
    : prepareCall({ provider: agent.provider, model: agent.model, effort: agent.effort, effortRounding: agent.effort_rounding }, held(store, { companyId: routine.company_id, agentId: agent.id }, deps));
  const prompt = [routine.prompt, "", ...changed.map(o => summaryPrompt(defs.get(o.url)!, o))].join("\n");
  if (call.ok) {
    try {
      const result = await ask(store, routine.company_id, agent, deps, call, prompt, agent.system_prompt || undefined);
      summary = result.text.trim() || undefined;
      conversationId = store.createConversation({ companyId: routine.company_id, agentId: agent.id, title: call.mask(routine.name), provider: agent.provider, model: agent.model });
      store.addMessage(conversationId, "user", call.mask(prompt));
      if (summary) store.addMessage(conversationId, "assistant", summary, { stopReason: result.stopReason });
      store.recordCost({ companyId: routine.company_id, agentId: agent.id, runId: conversationId, provider: agent.provider, model: agent.model, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
      checkBudgets(store, routine.company_id, agent.id, new Date().toISOString(), deps.notify);
    } catch (error) {
      note = `summary failed: ${redact(error instanceof Error ? error.message : String(error), call.mask, 120)}`;
    }
  } else note = `no summary: ${call.message}`;
  // Stop (BRA-231): nothing is written or announced, and the page snapshots go back to what they were, so the change is still a change after a resume.
  if (deps.signal?.aborted) return undo();
  writeFacts();

  const at = new Date().toISOString();
  appendFinding(deps.memory?.root ?? deps.memoryRoot ?? join(CONFIG_DIR, "memory"), routine.company_id, agent.role, { at, title: routine.name, pages: changed, summary });
  deps.memory?.commit(`${agent.id}: findings/${agent.role}.md`);
  store.activity({ companyId: routine.company_id, actor: agent.id, verb: "found-change", objectType: "routine", objectId: routine.id, summary: `${changed.length} of ${urls.length} pages changed` });
  const firstLine = (summary ?? signalLines(changed[0]).join("; ")).split("\n").find(l => l.trim())?.replace(/^[-*•]\s*/, "").slice(0, 180) ?? "";
  try { deps.notify?.(`${agent.name}: ${changed.length} change${changed.length > 1 ? "s" : ""}`, firstLine); } catch { /* notification is best effort */ }
  return { outcome: "changed", note: [counts, `${changed.length} changed`, conversationId, note].filter(Boolean).join(" · ") };
}
