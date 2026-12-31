/**
 * SOH-06, CLI side: an agent keeps something only after the person who started the run has said yes. This is the wire side
 * of the question, the same contract as on the web and the desktop: GET /memory/options names what may be asked, POST
 * /memory/capture-consent takes one answer. An unknown answer is no answer. Nothing here grants anything: the server asks
 * for its own switch, role and membership again.
 *
 * Behind BRAAVO_MEMORY_ASK=1 (OFF by default; see braavo.ts `run` and `run-memory`).
 */
export const memoryAskOn = (env: NodeJS.ProcessEnv = process.env): boolean => env.BRAAVO_MEMORY_ASK === "1";
export const RUN_MEMORY_SYNTAX = "braavo run-memory <runId>";

const VERSION = "memory-capture.v1";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What an agent may keep, with the words for it (locale-memory-ask.ts); a question without words is not asked. */
const ASKS = new Map([
  ["store_memory_SEMANTIC", "A fact"], ["store_memory_EPISODIC", "An event"], ["store_memory_PROCEDURAL", "A way of working"],
  ["generate_brand_voice_SEMANTIC", "The brand voice"], ["generate_icp_SEMANTIC", "The customer profile"], ["handoff_EPISODIC", "The hand-over note"],
]);
export interface Ask { name: string; origin: string; type: string; what: string }

const STATES = ["NONE", "ACCEPT", "REJECT", "REVOKE", "USED", "EXPIRED"] as const;
export interface Consent { revision: string | null; state: (typeof STATES)[number]; expiresAtMs: number }

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown) => typeof value === "string" ? value : "";

/** What may be asked for this company; null: nothing, now and later. */
export function parseMemoryAsks(raw: unknown, companyId: string): Ask[] | null {
  const from = record(raw);
  if (from?.version !== "memory-options.v1" || from.companyId !== companyId || from.capture !== true || !Array.isArray(from.asks)) return null;
  const asks = new Map<string, Ask>();
  for (const ask of from.asks) {
    const origin = text(record(ask)?.origin), type = text(record(ask)?.type), name = `${origin}_${type}`, what = ASKS.get(name);
    if (what) asks.set(name, { name, origin, type, what });
  }
  return [...asks.values()];
}

export function parseConsent(raw: unknown): Consent {
  const from = record(raw);
  if (!from || Object.keys(from).sort().join() !== "expiresAtMs,revision,state,version" || from.version !== VERSION ||
      !STATES.includes(from.state as Consent["state"]) || !Number.isSafeInteger(from.expiresAtMs) ||
      (from.revision === null ? from.state !== "NONE" : !UUID.test(text(from.revision)))) throw new Error("Unexpected answer about consent");
  return { revision: from.revision as string | null, state: from.state as Consent["state"], expiresAtMs: from.expiresAtMs as number };
}

export type ConsentRequest = (body: object) => Promise<unknown>;
export interface ConsentScope { companyId: string; runId: string; ask: Ask }
const scoped = ({ companyId, runId, ask }: ConsentScope) => ({ version: VERSION, companyId, runId, origin: ask.origin, type: ask.type });

export const readConsent = async (request: ConsentRequest, scope: ConsentScope) =>
  parseConsent(await request({ ...scoped(scope), action: "STATUS" }));

/** The answer of the person to one question. It is bound to what they saw: if that has changed, the server refuses it. */
export async function answerConsent(request: ConsentRequest, scope: ConsentScope, seen: Consent, allow: boolean): Promise<Consent> {
  const action = allow ? "ACCEPT" : "REVOKE";
  const answer = parseConsent(await request({ ...scoped(scope), action, confirmed: true, revision: seen.revision }));
  if (answer.state !== action) throw new Error("Unexpected answer about consent");
  return answer;
}

const TOOLS = ["store_memory", "generate_brand_voice", "generate_icp"];
/** The server's own words when an agent had no yes (modules/memory/capture.ts there). */
const REFUSAL = "Memory capture requires current consent";
const rows = (value: unknown) => (Array.isArray(value) ? value : []).map(record).filter(row => row !== null);

/** `refused`: an agent wanted to keep something and had no yes. */
export function runMemoryState(run: unknown) {
  const from = record(run) ?? {};
  const calls = rows(from.steps).flatMap(step => rows(step.toolCalls)).filter(call => TOOLS.includes(text(call.toolName)));
  return {
    companyId: text(from.companyId), runId: text(from.id), status: text(from.status),
    refused: calls.some(call => call.status !== "COMPLETED" && text(call.error).includes(REFUSAL)),
  };
}
