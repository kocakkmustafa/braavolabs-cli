import { t } from "./locale";
import { modelQuestion } from "../core/model-text";
import { withRequestScope, waitWithAbort, DEFAULT_INFERENCE_TIMEOUT_MS } from "./request-scope";
/**
 * braavo local — talk directly to a local Ollama server. No keys, no server
 * round-trip, works fully offline. Base URL defaults to
 * http://localhost:11434 and is overridable via OLLAMA_HOST.
 *
 * Uses Ollama's native /api/chat (stream:false) for completions and
 * /api/tags to discover installed models. `fetchImpl` is injectable so
 * tests never touch a real network or a real Ollama daemon.
 */

type FetchLike = (url: string, init?: any) => Promise<any>;

export const DEFAULT_OLLAMA_HOST = "http://localhost:11434";

/** Resolve the Ollama base URL: explicit arg > OLLAMA_HOST env > default. */
export function resolveOllamaHost(explicit?: string): string {
  const raw = (explicit ?? process.env.OLLAMA_HOST)?.trim() || DEFAULT_OLLAMA_HOST;
  const host = raw.replace(/\/+$/, "");
  if (host.includes("://")) return host;
  // The short forms Ollama itself takes: "host", "host:port" and ":port".
  const short = /^(\[[^\]]*\]|[^:/[\]]*)(:\d+)?$/.exec(host);
  if (!short) return `http://${host}`;
  const name = !short[1] || short[1] === "0.0.0.0" ? "127.0.0.1" : short[1];
  return `http://${name}${short[2] ?? ":11434"}`;
}

export class OllamaUnreachableError extends Error {
  constructor(host: string) {
    super(t("Ollama not reachable — is it running?"));
    this.name = "OllamaUnreachableError";
    this.host = host;
  }
  host: string;
}

async function doFetch(fetchImpl: FetchLike, host: string, path: string, init?: any): Promise<any> {
  try {
    return await waitWithAbort(fetchImpl(`${host}${path}`, init), init?.signal);
  } catch (error) {
    if (init?.signal?.aborted) throw init.signal.reason ?? error;
    // Network-level failure (connection refused, DNS, etc.) — Ollama isn't up.
    throw new OllamaUnreachableError(host);
  }
}

export class OllamaDiscoveryError extends Error {}

export interface OllamaModel {
  name: string;
}

/** GET /api/tags — installed local models. `digests` is filled with the digest of each model that reports one. */
export async function listOllamaModels(
  host: string,
  o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number; digests?: Map<string, string> } = {},
): Promise<string[]> {
  const fetchImpl = o.fetchImpl ?? (globalThis.fetch as FetchLike);
  return withRequestScope(o, async scope => {
  const res = await scope.wait(doFetch(fetchImpl, host, "/api/tags", { signal: scope.signal }));
  if (!res.ok) {
    // A responding server is reachable. Discard its diagnostic body without
    // delaying the status report or printing a proxy's error page.
    try { void res.body?.cancel?.().catch(() => {}); } catch { /* already closed */ }
    throw new OllamaDiscoveryError(t("Ollama request failed ({0})", res.status));
  }
  const invalid = () => new OllamaDiscoveryError(t("Invalid response"));
  let body: { models?: unknown; error?: unknown };
  try {
    body = await scope.wait(res.json());
  } catch {
    if (scope.signal.aborted) throw scope.signal.reason;
    throw invalid();
  }
  // Only a valid empty list warrants suggesting a model download.
  if (!Array.isArray(body?.models) || body.error != null) throw invalid();
  return body.models.map((model: { name?: unknown; digest?: unknown } | null) => {
    const name = model?.name;
    if (typeof name !== "string" || !name.trim()) throw invalid();
    if (typeof model?.digest === "string") o.digests?.set(name, model.digest);
    return name;
  });
  });
}

export interface OllamaChatResult {
  content: string;
  model: string;
}

/** POST /api/chat with stream:false — one-shot, non-streamed completion. */
export async function ollamaChat(
  host: string,
  model: string,
  question: string,
  o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<OllamaChatResult> {
  const fetchImpl = o.fetchImpl ?? (globalThis.fetch as FetchLike);
  const sent = modelQuestion(question);
  return withRequestScope({ ...o, timeoutMs: o.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS }, async scope => {
  const res = await scope.wait(doFetch(fetchImpl, host, "/api/chat", {
    signal: scope.signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      messages: sent.messages,
    }),
  }));
  if (!res.ok) {
    let detail: unknown;
    try {
      const body = await scope.wait<{ error?: unknown }>(res.json());
      detail = body?.error;
    } catch {
      if (scope.signal.aborted) throw scope.signal.reason;
    }
    if (typeof detail === "string" && detail.trim() && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(detail)) {
      throw new Error(detail);
    }
    throw new Error(t("Ollama request failed ({0})", res.status));
  }
  // A 2xx response is not necessarily a completed, displayable chat turn.
  // Do not include a parser excerpt or the returned data in the error.
  const invalid = () => new Error(t("Invalid response"));
  let body: { message?: { role?: unknown; content?: unknown }; model?: unknown; error?: unknown; done?: unknown };
  try {
    body = await scope.wait(res.json());
  } catch {
    if (scope.signal.aborted) throw scope.signal.reason;
    throw invalid();
  }
  const content = body?.message?.content;
  if (typeof content !== "string" || !content.trim() || body.error != null ||
      (body.message?.role !== undefined && body.message.role !== "assistant") ||
      (body.done !== undefined && body.done !== true)) throw invalid();
  return { content: sent.restore(content), model: typeof body.model === "string" && body.model.trim() ? body.model : model };
  });
}

/**
 * Pick a model: explicit choice wins; otherwise the first installed model.
 * Throws (does not silently fall back to a hardcoded name) when neither is
 * available — we never guess what's installed.
 */
export async function resolveOllamaModel(
  host: string,
  explicit: string | undefined,
  o: { fetchImpl?: FetchLike; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  if (explicit) return explicit;
  const models = await listOllamaModels(host, o);
  if (!models.length) {
    throw new Error(t("No local Ollama models installed. Run: ollama pull <model>"));
  }
  return models[0];
}
