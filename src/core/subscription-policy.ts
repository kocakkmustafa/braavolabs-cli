import { t } from "../forge/locale";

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
 * sign-in (spawn.ts rule d; acp.ts). The API-key route is recognised by the presence of the
 * customer's own key variable in the environment the vendor program inherits; the value is
 * never printed, logged or written to disk. Only for codex is it handed on, to that program
 * alone and as `CODEX_API_KEY` (`codexOwnKey` below). Which credential the vendor program
 * finally uses is that program's behaviour and is not proven here.
 */

export const VERIFIED_ON = "2026-12-20";

export type SubscriptionProvider = "anthropic" | "openai" | "google";

/** Every way Braavolabs starts an external vendor program. */
export type LaunchSurface =
  | "spawn:claude" // `braavo spawn claude`: the unmodified official `claude` binary, stdio passthrough
  | "spawn:claude-bridged" // `braavo spawn claude --bridge`: same binary, output relayed to the companion
  | "spawn:codex" // `braavo spawn codex`: the official `codex` binary, stdio passthrough
  | "acp:claude-code" // CLI employee through the claude-code-acp adapter (built on the Claude Agent SDK)
  | "acp:codex" // CLI employee through the codex-acp adapter
  | "acp:gemini"; // CLI employee through `gemini --acp` (an adapters.json override is refused, see acpLaunchGate)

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
 * - spawn:claude-bridged — refused without own key. With --bridge Braavolabs relays the session's output and
 *   steers it from the phone: no longer the plain passthrough the permission above was read for.
 * - acp:claude-code — refused. The adapter is built on the Agent SDK, and Anthropic does not allow third
 *   parties to offer claude.ai login for products built on it unless previously approved
 *   (code.claude.com/docs/en/agent-sdk/overview). No approval exists.
 * - spawn:codex, acp:codex — refused. OpenAI: app-server authentication was never permitted for commercial or
 *   hosted services; a paid app may use ChatGPT plans only as a Sign in with ChatGPT partner after an interest
 *   form (developers.openai.com/codex/app-server, /siwc). Braavolabs is not a partner. No OpenAI page permits a
 *   paid third-party tool to start the codex binary on a ChatGPT login.
 * - acp:gemini — refused. Google: directly accessing the services behind Gemini CLI with third-party tools using
 *   Gemini CLI OAuth violates its terms; no page permits a third-party tool to use a Google sign-in
 *   (geminicli.com/docs/resources/tos-privacy). Refused because no permission is written, per the founder rule.
 */
export const SURFACE_RULES: Readonly<Record<LaunchSurface, SurfaceRule>> = Object.freeze({
  "spawn:claude": {
    provider: "anthropic",
    subscriptionPermitted: true,
    basis:
      "Anthropic permits signing in to the unmodified Claude Code binary with your own subscription (code.claude.com/docs/en/legal-and-compliance)",
  },
  "spawn:claude-bridged": {
    provider: "anthropic",
    subscriptionPermitted: false,
    basis:
      "with --bridge Braavolabs relays and steers the session, which is more than starting the unmodified binary that Anthropic permits (code.claude.com/docs/en/legal-and-compliance)",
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
      "OpenAI says Codex app-server sign-in was never permitted for commercial services and offers paid apps ChatGPT plan use only as a Sign in with ChatGPT partner, which Braavolabs is not (developers.openai.com/codex/app-server, developers.openai.com/siwc)",
  },
  "acp:codex": {
    provider: "openai",
    subscriptionPermitted: false,
    basis:
      "OpenAI says Codex app-server sign-in was never permitted for commercial services and offers paid apps ChatGPT plan use only as a Sign in with ChatGPT partner, which Braavolabs is not (developers.openai.com/codex/app-server, developers.openai.com/siwc)",
  },
  "acp:gemini": {
    provider: "google",
    subscriptionPermitted: false,
    basis:
      "Google calls direct access to Gemini CLI's services by third-party tools with Gemini CLI OAuth a violation and gives no third-party permission (geminicli.com/docs/resources/tos-privacy)",
  },
});

export const spawnSurface = (vendor: "claude" | "codex", bridged = false): LaunchSurface =>
  vendor === "codex" ? "spawn:codex" : bridged ? "spawn:claude-bridged" : "spawn:claude";
export const acpSurface = (engine: "claude-code" | "codex" | "gemini"): LaunchSurface =>
  `acp:${engine}` as LaunchSurface;

export type GateResult =
  | { ok: true; route: "subscription-permitted" | "own-key" | "own-cloud-provider" }
  | {
      ok: false;
      surface: LaunchSurface;
      provider: SubscriptionProvider;
      message: string;
      /** True when no key and no setting would help: the route does not exist yet. */
      unavailable?: true;
    };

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
  return t(
    "{0} subscription sign-in is not available in Braavolabs: {1}. Use your own API key (set {2}) or a local model ({3}).",
    p.label,
    t(rule.basis), // the one-line reasons are catalogue rows (locale-signin.ts); a missing row falls back to English
    keyList(p.keyEnv),
    p.local,
  );
}

/** "A or B" for the customer's key variables, in the active language. */
function keyList(keys: readonly string[]): string {
  return keys.reduce((acc, k) => (acc ? t("{0} or {1}", acc, k) : k), "");
}

/**
 * What a sign-in screen may offer for a vendor program (EK4-03, BRA-405). Derived only from SURFACE_RULES, so a
 * screen can never offer a subscription sign-in the MAL-10 table does not permit.
 */
export interface SignInOption {
  provider: SubscriptionProvider;
  label: string;
  /** True only when the table permits the subscription sign-in for this exact surface. */
  subscription: boolean;
  /** The customer's own key variables (the route offered when the subscription is not). */
  keyEnv: readonly string[];
  local: string;
  /** True for claude: a --bridge launch needs the customer's own key even though the plain launch is permitted. */
  bridgedNeedsKey: boolean;
}

export function signInOption(vendor: "claude" | "codex", bridged = false): SignInOption {
  const rule = SURFACE_RULES[spawnSurface(vendor, bridged)];
  const p = PROVIDER_RULES[rule.provider];
  return {
    provider: rule.provider,
    label: p.label,
    subscription: rule.subscriptionPermitted,
    keyEnv: p.keyEnv,
    local: p.local,
    bridgedNeedsKey: vendor === "claude" && !SURFACE_RULES[spawnSurface(vendor, true)].subscriptionPermitted,
  };
}

/** One plain line for a sign-in screen: the permitted route, or the own-key / local route. No credential is read. */
export function signInLine(vendor: "claude" | "codex"): string {
  const o = signInOption(vendor);
  if (o.subscription) {
    return o.bridgedNeedsKey
      ? t(
          "sign-in: your own {0} subscription, through the official program; --bridge needs your own API key (set {1})",
          o.label,
          keyList(o.keyEnv),
        )
      : t("sign-in: your own {0} subscription, through the official program", o.label);
  }
  return t(
    "sign-in: no subscription sign-in for {0}; use your own API key (set {1}) or a local model ({2}). Braavolabs starts the program with the API-key login only, in a settings folder of its own",
    o.label,
    keyList(o.keyEnv),
    o.local,
  );
}

/** Why there is no codex employee (acpLaunchGate says why). Said when hiring and, for one hired before, at each task. */
export const codexEmployeeUnavailable = (): string =>
  t(
    "The codex employee route is not available yet: it has not been proven that it uses your own API key without touching your saved ChatGPT login. Use `braavo spawn codex` with your own key or a local model (braavo local).",
  );

export interface LauncherLike {
  command: string;
  args: readonly string[];
}

const baseName = (cmd: string) => cmd.split(/[\\/]/).pop() ?? cmd;

/**
 * The gate for a CLI employee. The verdicts above were read for the default launchers only. A launcher
 * replaced in adapters.json (another program such as agy, or another engine's adapter under this name) is not
 * verified: refused, whatever keys are set (fail closed). The same program at another install path is allowed.
 */
export function acpLaunchGate(
  engine: "claude-code" | "codex" | "gemini",
  launcher: LauncherLike,
  defaults: Readonly<Record<"claude-code" | "codex" | "gemini", LauncherLike>>,
  env: Readonly<Record<string, string | undefined>>,
): GateResult {
  // MAL-10: the codex-acp adapter is not installed where this was written, so that it takes the forced API login and
  // its own home cannot be proven. Until it is proven the route is refused, whatever keys or launchers are set (fail
  // closed). Said FIRST: asking for a key that then does not help would send the person the wrong way.
  if (engine === "codex")
    return {
      ok: false,
      surface: acpSurface(engine),
      provider: "openai",
      unavailable: true,
      message: codexEmployeeUnavailable(),
    };
  const d = defaults[engine];
  const same =
    !!d &&
    baseName(launcher.command) === baseName(d.command) &&
    launcher.args.length === d.args.length &&
    launcher.args.every((a, i) => a === d.args[i]);
  if (!same) {
    const surface = acpSurface(engine);
    const provider = SURFACE_RULES[surface].provider;
    return {
      ok: false,
      surface,
      provider,
      message: t(
        "A custom {0} launcher (adapters.json) is not verified against the provider's terms and is refused. Remove the override and use your own API key (set {1}) or a local model ({2}).",
        engine,
        keyList(PROVIDER_RULES[provider].keyEnv),
        PROVIDER_RULES[provider].local,
      ),
    };
  }
  return subscriptionGate(acpSurface(engine), env);
}

/**
 * MAL-10: how `braavo spawn codex` is started on the customer's own key. The program gets (1) the forced API login
 * (`-c forced_login_method="api"`, a config key of codex 0.169.0) put BEFORE the caller's arguments, (2) its own
 * `CODEX_HOME` (codex-home.ts), because with that setting codex deletes a saved ChatGPT login it finds in its home, and
 * (3) the key as `CODEX_API_KEY` in this process's environment only. `codex exec` uses that variable; the interactive
 * screen of 0.169.0 does not, it asks for the key once and codex itself stores it in its own home. Nothing of the
 * person's own codex home is read, copied, changed or deleted, and Braavolabs never writes the key to disk.
 */
export const CODEX_FORCED_API_LOGIN: readonly string[] = Object.freeze(["-c", 'forced_login_method="api"']);

export const forcedLoginArgs = (vendor: "claude" | "codex"): readonly string[] =>
  vendor === "codex" ? CODEX_FORCED_API_LOGIN : [];

/** An option whose next argument is a codex setting: `-c`, `--config`, or `-c` at the end of joined short options (`-qc`). */
const TAKES_CONFIG = /^(?:--config|-[a-z]*c)$/i;

/**
 * True when the caller's own arguments set codex's login method (they could undo the force): inside an option
 * (`-cforced...`, `--config=forced...`) or as the value of one. A prompt that only contains the words is text, and so
 * is everything behind `--`.
 */
export const overridesLoginMethod = (args: readonly string[]): boolean =>
  args
    .slice(0, args.includes("--") ? args.indexOf("--") : undefined)
    .some((a, i) => /forced_login_method/i.test(a) && (a.startsWith("-") || (i > 0 && TAKES_CONFIG.test(args[i - 1]))));

/** The codex subcommand is `app-server`, also behind the settings in front of it (our forced login stands first). */
export function isCodexAppServer(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && /^(?:-c|--config)/.test(args[i])) i += TAKES_CONFIG.test(args[i]) ? 2 : 1;
  return args[i] === "app-server";
}

/** The customer's own key for codex, or undefined when none is set. CODEX_API_KEY wins. */
export const codexOwnKey = (env: Readonly<Record<string, string | undefined>>): string | undefined =>
  [env.CODEX_API_KEY, env.OPENAI_API_KEY].find(isSet);
