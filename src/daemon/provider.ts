import { setImmediate as turnOfEvents } from "node:timers/promises";
import { isAIProvider, LOCAL_PROVIDERS, type StreamEvent } from "../core/providers";
import { credentialScope } from "./credential-scope";
import { ProviderHttpError, streamAnthropic, streamOpenAICompatible, type AnthropicStreamingClient, type StreamRequest } from "../core/stream";
import { modelText } from "../core/model-text";
import { isRetiredModel, refusesTheModel } from "../core/retired-models";
import { t } from "../forge/locale";
import { planAgentEffort, type AgentEffortPlan } from "../core/effort";
/**
 * One provider call for the daemon (routines and chat share it), through the
 * @braavo/core streaming client mirrored in src/core.
 *
 * Keys come from the same local BYOK store as `braavo direct` (`braavo keys add
 * <provider>`, macOS keychain). A key value is only ever handed to the provider
 * client; it is never stored, logged, put in a note, or echoed back in an error.
 */

/** How one provider call ended, for the usage report (docs/usage-reports.md). */
export type CallOutcome = { kind: "usage"; inputTokens: number; outputTokens: number } | { kind: "unknown" } | { kind: "no-charge" };
/** Told before a customer-key call goes out and once when it ends. Nothing it does can stop or repeat the call. */
export interface UsageSink {
  /** Also told of local-model calls (kept in the run account, never sent; EK2-08). */
  local?: true;
  begin(target: { provider: string; model: string }): UsageEnd | undefined;
}
/**
 * `whole` = the stream proved its own end; without it the answer may have been cut, whatever its stop reason says.
 * `callId` names the report, so a reservation of the same call can carry the same id.
 */
export interface UsageEnd { (outcome: CallOutcome, whole?: boolean): void; callId?: string }

/** What one paid call can cost at most, by size only (KOD-10; docs/spend-holds.md). Never content. */
export interface CallSize { provider: string; model: string; inputBytes: number; messageCount: number; maxOutputTokens: number }
/** Asked before a paid call leaves; throws SpendHoldRefused when it may not. The answer is told once how the call ended. */
export interface CallGate {
  /** The gate counts single requests: hidden SDK retries are off. */
  single?: true;
  reserve(size: CallSize, callId: string | undefined, signal: AbortSignal): Reservation | Promise<Reservation>;
}
export type Reservation = ((outcome: CallOutcome) => Promise<void> | void) | undefined;
/** The call was held back and certainly never sent. The message is ours: no provider text, no key. */
export class SpendHoldRefused extends Error {}

export interface ProviderDeps {
  /** Usage reports of the company this call belongs to (EK2-02 d); absent = not reported. */
  usage?: UsageSink;
  /** Reservation of paid calls (KOD-10/KOD-11); local models are never asked for. */
  gate?: CallGate;
  /** Local BYOK store; account names are lower-case provider ids ("anthropic", "groq"). */
  credentials?: ReturnType<typeof credentialScope>;
  keys: { get(provider: string): string | undefined };
  fetchImpl?: typeof fetch;
  /** Builds the official SDK client for Anthropic; injected in tests. */
  anthropicClient?: (apiKey: string) => Promise<AnthropicStreamingClient>;
  maxTokens?: number;
  requireFinish?: boolean;
  /** Each call is counted as one request, so the SDK must not send it again by itself. Reported calls never are. */
  singleRequest?: true;
  /** Provider fields the caller of the local address chose (EK1-06): temperature, top_p, tool_choice. Never text. */
  fields?: Record<string, unknown>;
  /** The reader is another program: the size and time of the pieces of an answer say nothing about the credential (EK1-06). */
  steady?: true;
}

/** A local goal must not follow a model server redirect to a remote endpoint. */
export function goalProvider(deps: ProviderDeps): ProviderDeps {
  const send = deps.fetchImpl ?? fetch;
  return { ...deps, fetchImpl: (url, init) => send(url, { ...init, redirect: "error" }) };
}

export interface ProviderTarget { provider: string; model: string; effort?: string | null; effortRounding?: string | null }

type Mask = (value: string) => string;
export type PreparedCall =
  | { ok: true; mask?: Mask; effort?: AgentEffortPlan; stream(request: Omit<StreamRequest, "maxTokens" | "extraBody">, signal: AbortSignal): AsyncIterable<StreamEvent> }
  | { ok: false; code: "unsupported" | "missing-key"; message: string };

export type ProtectedCall = PreparedCall & ({ ok: false } | { ok: true; mask: Mask });

export const DEFAULT_MAX_TOKENS = 4096;

async function defaultAnthropicClient(apiKey: string, maxRetries?: number): Promise<AnthropicStreamingClient> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new Anthropic({ apiKey, ...(maxRetries === undefined ? {} : { maxRetries }) }) as unknown as AnthropicStreamingClient;
}

/**
 * The SDK can end a broken stream like a finished one; only `message_stop` proves the final counts arrived.
 * `onEvent` marks the call as accepted at the first raw SDK event: `message_start` already bills the input,
 * although the mapped stream yields nothing for it.
 */
function watchStop(client: AnthropicStreamingClient, leave: () => void, onStop: () => void, onEvent: () => void): AnthropicStreamingClient {
  return { messages: { async *stream(params, options) {
    leave();
    for await (const ev of client.messages.stream(params, options)) { onEvent(); if (ev?.type === "message_stop") onStop(); yield ev; }
  } } };
}

/** Stopped before the request was handed to the network: nothing was sent, so nothing can be billed. */
class NeverLeft extends Error {}

/** The request never left this machine. */
export function neverConnected(error: unknown): boolean {
  let cause: unknown = error;
  for (let i = 0; i < 4 && cause && typeof cause === "object"; i++) {
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(String((cause as { code?: unknown }).code))) return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/** Only what certainly was not billed: refused before any output, or never connected. Everything else may have been. */
function notCharged(error: unknown): boolean {
  if (error instanceof NeverLeft) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status >= 400 && status < 500 && status !== 408 : neverConnected(error);
}

const unbilled = new WeakSet<object>();
/**
 * KOD-11 c / EK2-02: the error of a call that certainly cost nothing (`notCharged`, before the provider sent
 * anything). The local ledger books no worst-case estimate for it, the same call the usage report files as
 * no-charge. Every other failure may have been billed and keeps its estimate.
 */
export function refusedUnbilled(error: unknown): boolean {
  return error instanceof SpendHoldRefused || (typeof error === "object" && error !== null && unbilled.has(error));
}

/**
 * Reports one call to the sink: known usage only from a stream that ended normally with input and output counts.
 * With a gate the call is reserved first, under the report's id, and the reservation is closed with the same outcome.
 */
async function* metered(source: AsyncIterable<StreamEvent>, sink: UsageSink | undefined, gate: CallGate | undefined, size: CallSize, signal: AbortSignal,
    complete: () => boolean, began: () => boolean): AsyncGenerator<StreamEvent> {
  let end: UsageEnd | undefined; let outcome: CallOutcome | undefined;
  try { end = sink?.begin({ provider: size.provider, model: size.model }); } catch { /* the call goes on; the sink keeps its own record of what it lost */ }
  const callId = end?.callId;
  const settle = (result: CallOutcome, whole = false) => {
    outcome ??= result;
    const report = end; end = undefined;
    try { report?.(result, whole); } catch { /* same */ }
  };
  let release: Reservation;
  try { const asked = gate?.reserve(size, callId, signal); release = asked instanceof Promise ? await asked : asked; }
  catch (error) { settle({ kind: "no-charge" }); throw error; } // nothing was sent
  let usage: CallOutcome = { kind: "unknown" }; let started = false;
  try {
    for await (const event of source) {
      started = true;
      if (event.type === "usage") {
        usage = event.inputTokens > 0 && event.outputTokens > 0 ? { kind: "usage", inputTokens: event.inputTokens, outputTokens: event.outputTokens } : { kind: "unknown" };
      } else if (event.type === "done") settle(complete() ? usage : { kind: "unknown" }, complete());
      yield event;
    }
  } catch (error) {
    if (!started && !began() && notCharged(error)) settle({ kind: "no-charge" });
    throw error;
  } finally {
    settle({ kind: "unknown" });
    try { await release?.(outcome!); } catch { /* an unclosed reservation keeps its amount until the server's sweep */ }
  }
}

/** Some providers echo the rejected credential in error text; never let it reach a note or a client. */
export function redact(message: string, mask: ((value: string) => string) | undefined, max = 200): string {
  return (mask ? mask(message) : message).slice(0, max);
}

export function prepareCall(target: ProviderTarget, deps: ProviderDeps): ProtectedCall {
  const provider = target.provider;
  // Google uses its own REST surface and CUSTOM needs a base URL the rows do not carry yet.
  if (!isAIProvider(provider) || provider === "GOOGLE" || provider === "CUSTOM") return { ok: false, code: "unsupported", message: `provider ${provider} not supported by the daemon yet` };
  const keyName = provider.toLowerCase();
  const apiKey = LOCAL_PROVIDERS.has(provider) ? undefined : deps.keys.get(keyName);
  if (!LOCAL_PROVIDERS.has(provider) && !apiKey) return { ok: false, code: "missing-key", message: `no ${keyName} key; run: braavo keys add ${keyName}` };

  const credentials = deps.credentials ?? credentialScope();
  if (apiKey) credentials.add(apiKey);
  if (credentials.mask(target.model) !== target.model) return { ok: false, code: "unsupported", message: "Invalid model identifier" };
  // Per-agent effort: exact profiles only; anything else falls back to the provider default.
  const effort = target.effort ? planAgentEffort({ provider, model: target.model }, target.effort, { rounding: target.effortRounding ?? undefined }) : undefined;
  // Only paid calls are reserved: a "cloud" model behind a local runtime is billed upstream.
  const gate = apiKey || /cloud/i.test(target.model) ? deps.gate : undefined;
  const single = Boolean(deps.usage || deps.singleRequest || gate?.single);
  const wire = { ...(effort?.status === "applied" ? effort.wire : {}), ...deps.fields };
  const extra = Object.keys(wire).length ? { extraBody: wire } : {};
  return {
    ok: true, mask: credentials.mask, effort,
    async *stream(request, signal) {
      let started = false;
      // The program may have stood still just now (git writing the memory down): first it hears which connections were closed meanwhile.
      // A call on such a one is lost, and a lost call is booked at its worst case.
      await turnOfEvents();
      try {
        // EK1-06, OFF: personal data leaves as marks; the size below is the size of what leaves.
        const personal = modelText(credentials.protect({ ...request, maxTokens: deps.maxTokens ?? DEFAULT_MAX_TOKENS, ...extra }, target.model));
        const full = personal.request;
        let complete = false; // set only by a stream that proved its counts are final
        // A reported call is one request: a hidden SDK retry could bill twice and show only its last answer.
        // The last look before the request goes out. A Stop after it is in doubt, and a call in doubt is booked.
        const leave = () => { if (signal.aborted) throw new NeverLeft(); };
        const send = deps.fetchImpl ?? fetch;
        const client = async () => {
          const c = await (deps.anthropicClient ? deps.anthropicClient(apiKey!) : defaultAnthropicClient(apiKey!, single ? 0 : undefined));
          return watchStop(c, leave, () => { if (single) complete = true; }, () => { started = true; });
        };
        const source = provider === "ANTHROPIC"
          ? streamAnthropic(await client(), target.model, full, { signal })
          : streamOpenAICompatible({ provider, model: target.model, apiKey }, full, { fetchImpl: ((url: string, init: RequestInit) => { leave(); return send(url, init); }) as never, signal, requireFinish: deps.requireFinish, onFinalUsage: () => { complete = true; } });
        // Local models cost nothing: only calls on the customer's own key are reported.
        // Same line as the usage report: an error is unbilled only when the provider sent nothing at all before it.
        const watched = (async function* () { for await (const event of source) { started = true; yield event; } })();
        const sink = deps.usage && (apiKey || deps.usage.local) ? deps.usage : undefined;
        const size = { provider, model: target.model, inputBytes: Buffer.byteLength(JSON.stringify(full)), messageCount: full.messages.length + 1, maxOutputTokens: full.maxTokens };
        yield* credentials.filter(personal.restoreStream(sink || gate ? metered(watched, sink, gate, size, signal, () => complete, () => started) : watched), deps.steady);
      } catch (error) {
        if (error instanceof SpendHoldRefused) throw error;
        // Provider bodies can be truncated mid-secret before reaching us.
        // Preserve status for diagnosis, never forward the body or SDK cause.
        const status = (error as { status?: unknown } | null)?.status;
        const gone = typeof status === "number" && isRetiredModel(provider, target.model) && refusesTheModel(status, error instanceof Error ? error.message : "");
        const redacted = gone ? Object.assign(new ProviderHttpError(status, provider, ""), { message: t('The model "{0}" is no longer offered by {1}. Choose another model.', target.model, provider) })
          : error instanceof ProviderHttpError ? new ProviderHttpError(error.status, provider, "[redacted]") : new Error("Provider request failed [redacted]");
        // The SDK retries on its own unless reports or reservations built it with maxRetries 0: then the last refusal can hide a billed first attempt.
        if (!started && notCharged(error) && (provider !== "ANTHROPIC" || single || error instanceof NeverLeft)) unbilled.add(redacted);
        throw redacted;
      }
    },
  };
}

export function effortNote(plan: AgentEffortPlan | undefined): string | undefined {
  return plan ? (plan.status === "applied" ? `effort ${plan.providerEffort}` : `effort default (${plan.reason})`) : undefined;
}
