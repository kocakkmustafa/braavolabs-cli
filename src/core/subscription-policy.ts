/**
 * Subscription sign-in policy (MAL-10, BRA-404; founder decision 2026-12-20).
 *
 * Braavolabs sells no model usage. A customer brings their own API key, a local model, or —
 * only where the provider's official terms permit third-party use — their own subscription.
 * Every launch of an external vendor program goes through `subscriptionGate` first.
 *
 * The rules below were read from the providers' official pages on VERIFIED_ON; the dated
 * table with sources is docs/subscription-policy.md. Change a verdict only after re-reading the
 * official source, and keep the doc and this file in step.
 *
 * What the gate can and cannot prove: Braavolabs never reads, stores or forwards a vendor
 * credential (spawn.ts rule d; acp.ts). The API-key route is recognised by the presence of the
 * customer's own key variable in the environment the vendor program inherits; the value is
 * never read beyond "set and non-empty", printed or logged. Which credential the vendor program
 * finally uses is that program's behaviour and is not proven here.
 */

export const VERIFIED_ON = "2026-12-20";

export type SubscriptionProvider = "anthropic" | "openai" | "google";

/** Every way Braavolabs starts an external vendor program. */
export type LaunchSurface =
  | "spawn:claude" // `braavo spawn claude`: the unmodified official `claude` binary, stdio passthrough
  | "spawn:codex" // `braavo spawn codex`: the official `codex` binary, stdio passthrough
  | "acp:claude-code" // CLI employee through the claude-code-acp adapter (built on the Claude Agent SDK)
  | "acp:codex" // CLI employee through the codex-acp adapter
  | "acp:gemini"; // CLI employee through `gemini --acp` (or an adapters.json override such as agy)

export interface ProviderRule {
  provider: SubscriptionProvider;
  label: string;
  /** The customer's own credential variables that mark the API-key (or own cloud provider) route. */
  keyEnv: readonly string[];
  /** Flag variables that select the customer's own cloud provider credential instead of a key. */
  providerFlags: readonly string[];
  /** Local-model alternative shown in the refusal, if Braavolabs has one. */
  local: string;
}

export const PROVIDER_RULES: Readonly<Record<SubscriptionProvider, ProviderRule>> = Object.freeze({
  anthropic: {
    provider: "anthropic",
    label: "Anthropic (Claude)",
    keyEnv: ["ANTHROPIC_API_KEY"],
    providerFlags: ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"],
    local: 'braavo local "<question>"',
  },
  openai: {
    provider: "openai",
    label: "OpenAI (ChatGPT / Codex)",
    keyEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
    providerFlags: [],
    local: 'braavo local "<question>"',
  },
  google: {
    provider: "google",
    label: "Google (Gemini)",
    keyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    providerFlags: ["GOOGLE_GENAI_USE_VERTEXAI"],
    local: 'braavo local "<question>"',
  },
});

export interface SurfaceRule {
  provider: SubscriptionProvider;
  /** True only where the provider's official terms permit this exact third-party path with a subscription. */
  subscriptionPermitted: boolean;
  /** Why, in one line, with the official source. */
  basis: string;
}

/**
 * Verdict per launch surface (verified VERIFIED_ON):
 * - spawn:claude — permitted. Anthropic: an end user may sign in to the unmodified Claude Code binary
 *   with their own subscription through Anthropic's own flow; Braavolabs only starts that binary and never
 *   touches its credentials (code.claude.com/docs/en/legal-and-compliance).
 * - acp:claude-code — refused. The adapter is built on the Agent SDK, and Anthropic does not allow third
 *   parties to offer claude.ai login for products built on it unless previously approved
 *   (code.claude.com/docs/en/agent-sdk/overview). No approval exists.
 * - spawn:codex, acp:codex — refused. OpenAI's route for third-party apps is Sign in with ChatGPT; for a paid
 *   app it is offered to selected partners after an interest form (developers.openai.com/siwc). Braavolabs is
 *   not a registered partner.
 * - acp:gemini — refused. Google: accessing the services behind Gemini CLI through third-party tools with
 *   Gemini CLI OAuth violates its terms (geminicli.com/docs/resources/tos-privacy).
 */
export const SURFACE_RULES: Readonly<Record<LaunchSurface, SurfaceRule>> = Object.freeze({
  "spawn:claude": {
    provider: "anthropic",
    subscriptionPermitted: true,
    basis:
      "Anthropic permits signing in to the unmodified Claude Code binary with your own subscription (code.claude.com/docs/en/legal-and-compliance)",
  },
  "acp:claude-code": {
    provider: "anthropic",
    subscriptionPermitted: false,
    basis:
      "Anthropic does not allow claude.ai login in third-party products built on the Agent SDK without its approval (code.claude.com/docs/en/agent-sdk/overview)",
  },
  "spawn:codex": {
    provider: "openai",
    subscriptionPermitted: false,
    basis:
      "OpenAI offers ChatGPT plan use in third-party apps only through approved Sign in with ChatGPT partners (developers.openai.com/siwc)",
  },
  "acp:codex": {
    provider: "openai",
    subscriptionPermitted: false,
    basis:
      "OpenAI offers ChatGPT plan use in third-party apps only through approved Sign in with ChatGPT partners (developers.openai.com/siwc)",
  },
  "acp:gemini": {
    provider: "google",
    subscriptionPermitted: false,
    basis:
      "Google treats Gemini CLI OAuth use through third-party tools as a terms violation (geminicli.com/docs/resources/tos-privacy)",
  },
});

export const spawnSurface = (vendor: "claude" | "codex"): LaunchSurface =>
  vendor === "claude" ? "spawn:claude" : "spawn:codex";
export const acpSurface = (engine: "claude-code" | "codex" | "gemini"): LaunchSurface =>
  `acp:${engine}` as LaunchSurface;

export type GateResult =
  | { ok: true; route: "subscription-permitted" | "own-key" | "own-cloud-provider" }
  | { ok: false; surface: LaunchSurface; provider: SubscriptionProvider; message: string };

const isSet = (v: string | undefined) => typeof v === "string" && v.trim().length > 0;
const isOn = (v: string | undefined) => typeof v === "string" && /^(1|true|yes)$/i.test(v.trim());

/**
 * May Braavolabs start this vendor program now? A permitted surface always may (the customer signs in, or
 * uses a key, inside the vendor's own program). A refused surface may only on the customer's own key or own
 * cloud provider credential; otherwise it is refused with a message that points to the API key or a local model.
 * Unknown surfaces are refused (fail closed).
 */
export function subscriptionGate(
  surface: LaunchSurface,
  env: Readonly<Record<string, string | undefined>>,
): GateResult {
  const rule = (SURFACE_RULES as Record<string, SurfaceRule | undefined>)[surface];
  if (!rule)
    return {
      ok: false,
      surface,
      provider: "anthropic",
      message: `Unknown launch surface ${String(surface)}: refused.`,
    };
  if (rule.subscriptionPermitted) return { ok: true, route: "subscription-permitted" };
  const p = PROVIDER_RULES[rule.provider];
  if (p.keyEnv.some((k) => isSet(env[k]))) return { ok: true, route: "own-key" };
  if (p.providerFlags.some((k) => isOn(env[k]))) return { ok: true, route: "own-cloud-provider" };
  return { ok: false, surface, provider: rule.provider, message: refusalMessage(surface) };
}

/** The refusal text: why, and the two routes that work. Never names or echoes a credential value. */
export function refusalMessage(surface: LaunchSurface): string {
  const rule = SURFACE_RULES[surface];
  const p = PROVIDER_RULES[rule.provider];
  const keys = p.keyEnv.join(" or ");
  return (
    `${p.label} subscription sign-in is not available in Braavolabs: ${rule.basis}. ` +
    `Use your own API key (set ${keys}) or a local model (${p.local}).`
  );
}
