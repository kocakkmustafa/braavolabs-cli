import { isAIProvider, LOCAL_PROVIDERS, type StreamEvent } from "../core/providers";
import { credentialScope } from "./credential-scope";
import { ProviderHttpError, streamAnthropic, streamOpenAICompatible, type AnthropicStreamingClient, type StreamRequest } from "../core/stream";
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
  /** `whole` = the stream proved its own end; without it the answer may have been cut, whatever its stop reason says. */
  begin(target: { provider: string; model: string }): ((outcome: CallOutcome, whole?: boolean) => void) | undefined;
}

export interface ProviderDeps {
  /** Usage reports of the company this call belongs to (EK2-02 d); absent = not reported. */
  usage?: UsageSink;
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

type ProtectedCall = PreparedCall & ({ ok: false } | { ok: true; mask: Mask });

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
function watchStop(client: AnthropicStreamingClient, onStop: () => void, onEvent: () => void): AnthropicStreamingClient {
  return { messages: { async *stream(params, options) {
    for await (const ev of client.messages.stream(params, options)) { onEvent(); if (ev?.type === "message_stop") onStop(); yield ev; }
  } } };
}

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
  return typeof error === "object" && error !== null && unbilled.has(error);
}

/** Reports one call to the sink: known usage only from a stream that ended normally with input and output counts. */
async function* metered(source: AsyncIterable<StreamEvent>, sink: UsageSink, target: { provider: string; model: string }, complete: () => boolean,
    began: () => boolean = () => false): AsyncGenerator<StreamEvent> {
  let end: ReturnType<UsageSink["begin"]>;
  try { end = sink.begin(target); } catch { /* the call goes on; the sink keeps its own record of what it lost */ }
  const settle = (outcome: CallOutcome, whole = false) => {
    const report = end; end = undefined;
    try { report?.(outcome, whole); } catch { /* same */ }
  };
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
  } finally { settle({ kind: "unknown" }); }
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
  const extra = effort?.status === "applied" ? { extraBody: effort.wire } : {};
  return {
    ok: true, mask: credentials.mask, effort,
    async *stream(request, signal) {
      let started = false;
      try {
        const full = credentials.protect({ ...request, maxTokens: deps.maxTokens ?? DEFAULT_MAX_TOKENS, ...extra }, target.model);
        let complete = false; // set only by a stream that proved its counts are final
        // A reported call is one request: a hidden SDK retry could bill twice and show only its last answer.
        const client = async () => {
          const c = await (deps.anthropicClient ? deps.anthropicClient(apiKey!) : defaultAnthropicClient(apiKey!, deps.usage || deps.singleRequest ? 0 : undefined));
          return watchStop(c, () => { if (deps.usage) complete = true; }, () => { started = true; });
        };
        const source = provider === "ANTHROPIC"
          ? streamAnthropic(await client(), target.model, full, { signal })
          : streamOpenAICompatible({ provider, model: target.model, apiKey }, full, { fetchImpl: (deps.fetchImpl ?? fetch) as never, signal, requireFinish: deps.requireFinish, onFinalUsage: () => { complete = true; } });
        // Local models cost nothing: only calls on the customer's own key are reported.
        // Same line as the usage report: an error is unbilled only when the provider sent nothing at all before it.
        const watched = (async function* () { for await (const event of source) { started = true; yield event; } })();
        yield* credentials.filter(deps.usage && (apiKey || deps.usage.local) ? metered(watched, deps.usage, { provider, model: target.model }, () => complete, () => started) : watched);
      } catch (error) {
        // Provider bodies can be truncated mid-secret before reaching us.
        // Preserve status for diagnosis, never forward the body or SDK cause.
        const redacted = error instanceof ProviderHttpError ? new ProviderHttpError(error.status, provider, "[redacted]") : new Error("Provider request failed [redacted]");
        // The SDK retries on its own unless the reports built it with maxRetries 0: then the last refusal can hide a billed first attempt.
        if (!started && notCharged(error) && (provider !== "ANTHROPIC" || deps.usage)) unbilled.add(redacted);
        throw redacted;
      }
    },
  };
}

export function effortNote(plan: AgentEffortPlan | undefined): string | undefined {
  return plan ? (plan.status === "applied" ? `effort ${plan.providerEffort}` : `effort default (${plan.reason})`) : undefined;
}
