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

export interface ProviderDeps {
  /** Local BYOK store; account names are lower-case provider ids ("anthropic", "groq"). */
  credentials?: ReturnType<typeof credentialScope>;
  keys: { get(provider: string): string | undefined };
  fetchImpl?: typeof fetch;
  /** Builds the official SDK client for Anthropic; injected in tests. */
  anthropicClient?: (apiKey: string) => Promise<AnthropicStreamingClient>;
  maxTokens?: number;
  requireFinish?: boolean;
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

async function defaultAnthropicClient(apiKey: string): Promise<AnthropicStreamingClient> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new Anthropic({ apiKey }) as unknown as AnthropicStreamingClient;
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
      try {
        const full = credentials.protect({ ...request, maxTokens: deps.maxTokens ?? DEFAULT_MAX_TOKENS, ...extra }, target.model);
        const source = provider === "ANTHROPIC"
          ? streamAnthropic(await (deps.anthropicClient ?? defaultAnthropicClient)(apiKey!), target.model, full, { signal })
          : streamOpenAICompatible({ provider, model: target.model, apiKey }, full, { fetchImpl: (deps.fetchImpl ?? fetch) as never, signal, requireFinish: deps.requireFinish });
        yield* credentials.filter(source);
      } catch (error) {
        // Provider bodies can be truncated mid-secret before reaching us.
        // Preserve status for diagnosis, never forward the body or SDK cause.
        if (error instanceof ProviderHttpError) throw new ProviderHttpError(error.status, provider, "[redacted]");
        throw new Error("Provider request failed [redacted]");
      }
    },
  };
}

export function effortNote(plan: AgentEffortPlan | undefined): string | undefined {
  return plan ? (plan.status === "applied" ? `effort ${plan.providerEffort}` : `effort default (${plan.reason})`) : undefined;
}
