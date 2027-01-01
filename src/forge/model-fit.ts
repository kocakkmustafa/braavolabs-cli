import { freemem } from "node:os";
import { t } from "./locale";
import { TOOL_CALL_TABLE } from "./tool-call-table";

export async function capabilities(host: string, name: string, signal: AbortSignal, request = fetch) {
  try {
    const response = await request(host + "/api/show", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: name }),
      redirect: "error", signal,
    });
    if (!response.ok) { await response.body?.cancel(); return; }
    const body = await response.json() as { capabilities?: unknown; error?: unknown; remote_model?: unknown; remote_host?: unknown };
    const caps = body.capabilities;
    if (body.error != null || body.remote_model || body.remote_host || !Array.isArray(caps) || !caps.length ||
        !caps.every(c => typeof c === "string" && c.trim())) return;
    return new Set<string>(caps);
  } catch { return; }
}

type Fit = "estimated" | "insufficient" | "unknown" | "no-completion";
export interface Assessment { model: string; fit: Fit; requiredBytes?: number }

// Disk size is a proxy. Reserve 50% for runtime/context, at least one GiB.
// Never use this machine's memory for a different server.
export async function assessLocal(host: string, models: string[], sizes: Map<string, number>,
  freeBytes = freemem(), request = fetch) {
  const here = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  const available = here && Number.isSafeInteger(freeBytes) && freeBytes >= 0 ? freeBytes : undefined;
  const signal = AbortSignal.timeout(2500);
  const rows: Assessment[] = [];
  for (const model of models) {
    const size = sizes.get(model);
    if (available === undefined || !size || !Number.isSafeInteger(size) || size < 0) {
      rows.push({ model, fit: "unknown" }); continue;
    }
    const requiredBytes = size + Math.max(2 ** 30, Math.ceil(size / 2));
    if (requiredBytes > available) { rows.push({ model, fit: "insufficient", requiredBytes }); continue; }
    const caps = signal.aborted ? undefined : await capabilities(host, model, signal, request);
    rows.push({ model, requiredBytes, fit: !caps ? "unknown" : caps.has("completion") ? "estimated" : "no-completion" });
  }
  const best = rows.filter(r => r.fit === "estimated").sort((a, b) => a.requiredBytes! - b.requiredBytes! || a.model.localeCompare(b.model))[0];
  return { freeBytes: available, rows, recommended: best?.model };
}

export function explainFit(check: Awaited<ReturnType<typeof assessLocal>>, lmStudio: string[]) {
  const labels = {
    estimated: t("Estimated RAM fit for text"), insufficient: t("Insufficient free RAM (estimate)"),
    unknown: t("Unknown RAM or model capabilities"), "no-completion": t("Text generation not declared"),
  };
  const mib = (n: number | undefined) => n === undefined ? "?" : Math.ceil(n / 2 ** 20);
  return [
    ...check.rows.map(r => `  Ollama/${r.model} · ${labels[r.fit]} · ${t("RAM (required/free): {0}/{1} MiB", mib(r.requiredBytes), mib(check.freeBytes))}`),
    ...lmStudio.map(m => `  LM Studio/${m} · ${labels.unknown}`),
  ];
}

export type ToolSupport = "declared" | "not-declared" | "unknown";

/** Metadata only. No inference or tool execution. Share one timeout across the inventory. */
export async function toolSupport(host: string, models: string[], request = fetch) {
  const result = new Map<string, ToolSupport>();
  const signal = AbortSignal.timeout(2500);
  for (const name of models) {
    if (result.has(name)) continue;
    const caps = signal.aborted ? undefined : await capabilities(host, name, signal, request);
    result.set(name, !caps ? "unknown" : caps.has("tools") ? "declared" : "not-declared");
  }
  return result;
}

// A tag can be pointed at other weights, so a result holds only for the digest that was run.
export function toolCallResult(model: string, digest: string | undefined) {
  const own = digest?.replace(/^sha256:/, "");
  return TOOL_CALL_TABLE.find(run => run.model === model && run.digest === own)?.result;
}
