import { modelText } from "../core/model-text";
import { LOCAL_PROVIDERS } from "../core/providers";
import { priceFor, type PriceOverrides } from "./pricing";
import { DEFAULT_MAX_TOKENS, goalProvider, prepareCall, type ProviderDeps } from "./provider";
import type { RepairSpendPolicy } from "./repair-spend";

/**
 * Spend policy and model call for repair rounds from one provider row, so the
 * route and price can never belong to a different model than the one called.
 * Keys come only from the customer's local key store (prepareCall). Used by
 * `braavo repair` (repair-command.ts).
 */
export function repairProvider(target: { provider: string; model: string }, deps: ProviderDeps,
  { budgetMicroUsd = null, overrides = {} }: { budgetMicroUsd?: number | null; overrides?: PriceOverrides } = {}):
  { ok: true; spend: RepairSpendPolicy } | { ok: false; code: string; message: string } {
  const { provider, model } = target;
  const maxTokens = deps.maxTokens ?? DEFAULT_MAX_TOKENS;
  // goalProvider refuses redirects on the fetch routes (local and OpenAI-compatible), so a local route stays local.
  const call = prepareCall({ provider, model }, goalProvider({ ...deps, maxTokens, singleRequest: true }));
  if (!call.ok) return call;
  const runtime = LOCAL_PROVIDERS.has(provider as never);
  // A "cloud" model behind a local runtime is metered upstream: only an explicit user price counts.
  const metered = !runtime || /cloud/i.test(model);
  const usdMicro = (input: number, output: number) => {
    const price = runtime ? overrides[`${provider}/${model}`] ?? null : priceFor(provider, model, input, overrides);
    // USD per million tokens is micro-USD per token.
    return price ? Math.max(1, Math.ceil(input * price.inputPerM + output * price.outputPerM)) : null;
  };
  return { ok: true, spend: {
    route: metered ? "customer" : "local", budgetMicroUsd, mask: call.mask,
    stream: (request, signal) => call.stream(request, signal),
    // Same estimate as the session and goal budgets: input at length/2 tokens, output at the call's maximum.
    quoteMicroUsd: request => usdMicro(Math.ceil(JSON.stringify(modelText(request).request).length / 2), maxTokens),
    settleMicroUsd: usdMicro,
  } };
}
