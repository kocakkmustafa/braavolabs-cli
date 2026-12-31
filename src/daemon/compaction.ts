import type { ChatMessage } from "../core/providers";
import type { AgentRow, DaemonStore, MessageRow } from "./store";
import { NOTE_MAX, type CompanyMemory } from "./memory";
import { firstFireAt } from "./scheduler";

/**
 * Compaction (plan 4.4).
 *
 * Conversations: when the history the model would see passes COMPACT_AT_TOKENS, the
 * older part is (1) read once more for durable facts, decisions and commitments, which
 * go silently into the agent's journal in company memory ("memory flush"), then
 * (2) folded into a summary stored on the conversation. Later turns send the summary
 * plus the recent messages. Nothing is deleted: every message stays in the archive and
 * in search.
 *
 * Memory, nightly: a "consolidate" routine (03:30 in the company's time zone) moves old
 * journal entries of every agent into monthly archive notes, and — when the routine's
 * agent has a usable model within budget — writes a short summary of them at the top of
 * the journal. Without a model it only archives (the user's model-free setup works). That summary is not a
 * journal entry: a night without a new entry archives nothing and asks no model. What is written into the
 * journal while the model works stays in it.
 */

export const COMPACT_AT_TOKENS = 24_000;
export const KEEP_RECENT_MESSAGES = 8;
export const JOURNAL_KEEP_ENTRIES = 12;
export const JOURNAL_MAX_BYTES = 24_000;
/** The most characters one nightly summary is made from. */
export const SUMMARY_INPUT_MAX = 60_000;

/** A rough, provider-neutral estimate (≈4 characters per token) — enough to decide when to fold. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

export function historyTokens(messages: Array<{ content: string }>, summary: string | null): number {
  return estimateTokens(summary ?? "") + messages.reduce((n, m) => n + estimateTokens(m.content), 0);
}

/** Messages after the summarised point, oldest first. */
export function unsummarised(messages: MessageRow[], upto: string | null): MessageRow[] {
  if (!upto) return messages;
  const at = messages.findIndex(m => m.id === upto);
  return at < 0 ? messages : messages.slice(at + 1);
}

export const FLUSH_PROMPT = `Below is an earlier part of a conversation that is about to be shortened.
List what is worth remembering after it: durable facts, decisions, preferences, deadlines and open commitments.
Write at most 12 short Markdown bullets in the conversation's language. If nothing is worth keeping, answer exactly: NONE`;

export const SUMMARY_PROMPT = `Summarise the earlier part of this conversation so it can continue without it:
who wants what, decisions made, open questions, and key facts or numbers. At most 250 words, in the conversation's language, plain prose or bullets.`;

const transcript = (messages: Array<{ role: string; content: string }>) =>
  messages.map(m => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n").slice(-120_000);

export type Complete = (system: string, user: string) => Promise<{ text: string; inputTokens: number; outputTokens: number }>;

export interface CompactResult { flushed: boolean; summarized: number }

/**
 * Fold the older part of a conversation if it is long enough. `complete` runs one
 * non-streamed call on the conversation's own model; `journal` writes the flush.
 */
export async function compactIfNeeded(
  store: DaemonStore,
  conversationId: string,
  o: { complete: Complete; journal?: (title: string, text: string) => void; limitTokens?: number; keep?: number; onCost?: (inputTokens: number, outputTokens: number) => void },
): Promise<CompactResult | null> {
  const c = store.getConversation(conversationId);
  if (!c) return null;
  const all = store.messages(conversationId).filter(m => (m.role === "user" || m.role === "assistant") && m.content);
  const open = unsummarised(all, c.summary_upto);
  if (historyTokens(open, c.summary) < (o.limitTokens ?? COMPACT_AT_TOKENS)) return null;
  const keep = o.keep ?? KEEP_RECENT_MESSAGES;
  const older = open.slice(0, Math.max(0, open.length - keep));
  if (older.length < 2) return null;
  const text = transcript(older);

  let flushed = false;
  if (o.journal) {
    // A failed flush must not block the conversation; the summary below still runs.
    try {
      const r = await o.complete(FLUSH_PROMPT, text);
      o.onCost?.(r.inputTokens, r.outputTokens);
      const notes = r.text.trim();
      if (notes && notes.toUpperCase() !== "NONE") { o.journal(`Remembered from “${c.title || "a conversation"}”`, notes); flushed = true; }
    } catch { /* keep going */ }
  }
  const prior = c.summary ? `Summary so far:\n${c.summary}\n\n` : "";
  const r = await o.complete(SUMMARY_PROMPT, `${prior}${text}`);
  o.onCost?.(r.inputTokens, r.outputTokens);
  const summary = r.text.trim();
  if (!summary) return { flushed, summarized: 0 };
  store.setConversationSummary(conversationId, summary.slice(0, 8_000), older[older.length - 1].id);
  return { flushed, summarized: older.length };
}

/** What the model sees: the summary (as system context) and the messages after it. */
export function historyFor(store: DaemonStore, conversationId: string): { summary: string | null; messages: ChatMessage[] } {
  const c = store.getConversation(conversationId);
  const rows = store.messages(conversationId).filter(m => (m.role === "user" || m.role === "assistant") && m.content);
  return {
    summary: c?.summary ?? null,
    messages: unsummarised(rows, c?.summary_upto ?? null).map(m => ({ role: m.role as "user" | "assistant", content: m.content })),
  };
}

// ── nightly consolidation ────────────────────────────────────────────────────

export const CONSOLIDATE_RRULE = "FREQ=DAILY;BYHOUR=3;BYMINUTE=30";

/** Journal text → entries at "## " headings (the preamble, if any, stays first). */
export function journalEntries(text: string): { head: string; entries: string[] } {
  const parts = text.split(/\n(?=## )/);
  const head = parts[0].startsWith("## ") ? "" : parts.shift()!.trim();
  return { head, entries: parts.map(p => p.trim()).filter(Boolean) };
}

/** The section this consolidation writes itself; everything else under a "## " heading is an entry. */
const OWN_SUMMARY = /^## Consolidated through \d{4}-\d{2}-\d{2}(?=\s|$)/;

/** The line it writes above the entries; only the newest one stays. */
const OWN_POINTER = /^_Older entries: archive\/\d{4}-\d{2}\.md_\n*/gm;

/** How many of the newest entries stay: within both limits, but never none. */
function keepCount(entries: string[]): number {
  let keep = Math.min(JOURNAL_KEEP_ENTRIES, entries.length);
  while (keep > 1 && Buffer.byteLength(entries.slice(-keep).join("\n\n")) > JOURNAL_MAX_BYTES) keep--;
  return keep;
}

/** What the model reads: the earlier summary and the newest leaving entries that fit beside it. The archive gets them all. */
function summaryInput(earlier: string[], leaving: string[]): string {
  let from = 0;
  let size = [...earlier, ...leaving].join("\n\n").length;
  while (size > SUMMARY_INPUT_MAX && from < leaving.length - 1) size -= leaving[from++].length + 2;
  return [...earlier, ...leaving.slice(from)].join("\n\n");
}

/** `sections` without `leaving` (each taken out once, by its exact text), or null when one of them is not there any more. */
function without(sections: string[], leaving: string[]): string[] | null {
  const rest = [...sections];
  for (const section of leaving) {
    const at = rest.indexOf(section);
    if (at < 0) return null;
    rest.splice(at, 1);
  }
  return rest;
}

/**
 * `waiting`: journals whose older entries do not fit into this month's archive any more; they go into the next month's.
 * `changed`: journals in which an entry that was about to leave was changed or removed while the model worked; left for the next night.
 */
export interface ConsolidateReport { agents: number; archived: number; summarized: number; waiting?: number; changed?: number }

/**
 * Archive old journal entries of every agent; summarise them when `summarize` is given.
 * Every write goes through CompanyMemory, so it is committed to git and re-indexed.
 */
export async function consolidateMemory(
  store: DaemonStore, memory: CompanyMemory, companyId: string,
  o: { summarize?: (agent: AgentRow, text: string) => Promise<string>; now?: () => string; signal?: AbortSignal } = {},
): Promise<ConsolidateReport> {
  const now = o.now?.() ?? new Date().toISOString();
  const report: ConsolidateReport = { agents: 0, archived: 0, summarized: 0 };
  for (const agent of store.listAgents(companyId)) {
    if (o.signal?.aborted) break; // Hard Stop (BRA-231): no other agent is touched
    const { notes } = memory.agentPaths(agent);
    const text = memory.read(companyId, notes);
    if (!text) continue;
    const { entries: sections } = journalEntries(text);
    const entries = sections.filter(s => !OWN_SUMMARY.test(s));
    const due = entries.length - keepCount(entries);
    if (due === 0) continue;
    // The earlier summary goes along with the entries that leave: into the new summary and into the archive.
    const earlier = sections.filter(s => OWN_SUMMARY.test(s));
    const leaving = entries.slice(0, due);
    const older = [...earlier, ...leaving].join("\n\n");
    const archivePath = notes.replace(/notes\.md$/, `archive/${now.slice(0, 7)}.md`);
    const added = `\n${older}\n`;
    const archive = memory.read(companyId, archivePath);
    // Known before a model is asked: `append` would refuse it (same sum as there).
    if (archive !== null && Buffer.byteLength(archive) + added.length > NOTE_MAX) { report.waiting = (report.waiting ?? 0) + 1; continue; }
    // The summary is asked BEFORE anything is written: a Stop that cancels it leaves the journal and the archive exactly as they were, so the next run does the whole job.
    let summary = "";
    if (o.summarize) {
      try { summary = (await o.summarize(agent, summaryInput(earlier, leaving))).trim().slice(0, 4_000).replace(/^## /gm, "### "); } catch { summary = ""; }
      if (o.signal?.aborted) break;
    }
    // Agents go on writing while the model works, so the journal is read again: only what was archived leaves it, everything else stays as it is now.
    const { head: above, entries: current } = journalEntries(memory.read(companyId, notes) ?? "");
    const head = above.replace(OWN_POINTER, "").trim();
    const rest = without(current, [...earlier, ...leaving]);
    if (!rest) { report.changed = (report.changed ?? 0) + 1; continue; }
    memory.append(companyId, archivePath, added, "consolidation", "agent");
    const preamble = [
      head && !/^## Consolidated/m.test(head) ? head : "",
      summary ? `## Consolidated through ${now.slice(0, 10)}\n\n${summary}` : "",
      `_Older entries: ${archivePath.split("/").slice(-2).join("/")}_`,
    ].filter(Boolean).join("\n\n");
    memory.write(companyId, notes, `${preamble}\n\n${rest.join("\n\n")}\n`, "consolidation", "agent");
    report.agents += 1; report.archived += due; if (summary) report.summarized += 1;
  }
  return report;
}

/** One consolidation routine per company (on its manager, or its first agent); created once. */
export function ensureConsolidationRoutine(store: DaemonStore, companyId: string, now = new Date()): string | null {
  const routines = store.listRoutines(companyId);
  const existing = routines.find(r => { try { return (JSON.parse(r.preflight) as { type?: string }).type === "consolidate"; } catch { return false; } });
  if (existing) return existing.id;
  const agents = store.listAgents(companyId);
  const owner = agents.find(a => a.role === "ceo") ?? agents.find(a => !a.reports_to_agent_id) ?? agents[0];
  if (!owner) return null;
  const timezone = routines.find(r => r.timezone && r.timezone !== "UTC")?.timezone ?? "UTC";
  return store.createRoutine({
    companyId, agentId: owner.id, name: "Consolidate memory", prompt: "Consolidate the company's memory journals.",
    rrule: CONSOLIDATE_RRULE, timezone, createdBy: "system", preflight: { type: "consolidate" }, catchUp: "once",
    nextFireAt: firstFireAt(CONSOLIDATE_RRULE, now, timezone)!,
  }).id;
}
