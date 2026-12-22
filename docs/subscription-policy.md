# Subscription sign-in policy (MAL-10)

Verified 2026-12-20 from official provider pages only (read by Claude Opus 5.5, MAL-10). Code: `src/core/subscription-policy.ts`; a test keeps this table and the code in step.

**Founder decision (2026-12-20):** in the first release, subscription sign-in is enabled only where the provider's official documentation or terms permit third-party use of the subscription. Everything else works with the customer's own API key (or own cloud provider credential) or a local model. Braavolabs never reads, stores or forwards a vendor credential, never starts a vendor sign-in, and does not count an API key of one provider (Groq BYOK, for example) as proof for another provider's subscription.

## Provider table

| Provider | Launch surface | Permitted method for a third-party tool | Official source | Quote (under 15 words) | Verdict |
|---|---|---|---|---|---|
| Anthropic (Claude) | `spawn:claude` (`braavo spawn claude`, no `--bridge`) | End user signs in to the **unmodified** official `claude` binary with their own subscription, through Anthropic's own flow. Braavolabs only starts the binary with opaque stdio passthrough. | https://code.claude.com/docs/en/legal-and-compliance | "signing in to the unmodified Claude Code binary with their own Claude subscription" | PERMITTED (conditions below) |
| Anthropic (Claude) | `spawn:claude-bridged` (`braavo spawn claude --bridge`) | Output is relayed to the companion and the phone can write into the session, so Braavolabs is more than a launcher: treated as a third-party product. API key (`ANTHROPIC_API_KEY`) or own cloud provider credential. | https://code.claude.com/docs/en/legal-and-compliance | "developers may not collect, store, or intermediate Claude.ai credentials or session tokens" | REFUSED without own key |
| Anthropic (Claude) | `acp:claude-code` (CLI employee via `claude-code-acp`, built on the Agent SDK) | API key (`ANTHROPIC_API_KEY`) or own Bedrock / Vertex / Foundry credential | https://code.claude.com/docs/en/agent-sdk/overview | "Anthropic does not allow third party developers to offer claude.ai login" | REFUSED without own key |
| OpenAI (ChatGPT / Codex) | `spawn:codex`, `acp:codex` | App-server sign-in is not permitted for commercial services; ChatGPT plan use in a paid third-party app only as a Sign in with ChatGPT partner (interest form, client review). Open-source local apps have a self-registration route, but Braavolabs is a paid, non-open-source product and is not a partner. Otherwise API key (`OPENAI_API_KEY` or `CODEX_API_KEY`). | https://developers.openai.com/codex/app-server · https://developers.openai.com/siwc/request-client-id · https://developers.openai.com/siwc/token-sharing-open-source | "App-server authentication has never been permitted for commercial or hosted services." | REFUSED without own key |
| Google (Gemini) | `acp:gemini` (default `gemini --acp` only) | No page permits a third-party tool to use a Google account sign-in (refused because no permission is written). API key (`GEMINI_API_KEY` or `GOOGLE_API_KEY`) or own Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`) | https://geminicli.com/docs/resources/tos-privacy/ | "Directly accessing the services powering Gemini CLI ... using third-party software" is "a violation" | REFUSED without own key |
| Mistral, Groq, OpenRouter, DeepSeek, Kimi, Qwen, Cerebras, Zhipu | `braavo ask`/`direct` (BYOK) | Customer's own API key only; the CLI offers no subscription sign-in for these | not checked (no subscription route offered) | — | API key only |
| Any provider | `adapters.json` launcher override (for example agy) | Not verified against any provider's terms | — | — | REFUSED, even with a key |
| Ollama, LM Studio, custom local | `braavo local` | Local model, no sign-in | — | — | Local |

### Conditions on the Anthropic permission (`spawn:claude`)

From the same Anthropic page: the binary must not be modified, its built-in sign-in methods must not be removed or restricted, sign-in must complete through Anthropic's own flow, credentials must not be collected, stored or intermediated, and usage is billed to the end user. Braavolabs does not modify the binary, passes stdio through unread and never touches `~/.claude*` (`src/forge/spawn.ts` rules a–d). Not verified: that the `claude` found on PATH is Anthropic's published binary (Braavolabs looks it up by name only). The page also says that running Claude Code in a product requires agreeing to Anthropic's Commercial Terms unless agreed otherwise. **Release precondition (founder):** confirm that Yula Lab's Anthropic account has accepted the Commercial Terms before this route ships; if not, set `spawn:claude` to refused in `src/core/subscription-policy.ts`.

## How the gate works

- `braavo spawn <vendor>` calls `subscriptionGate(surface, env)` and every CLI employee task calls `acpLaunchGate(engine, launcher, defaults, env)` before anything starts; a replaced launcher is refused. A background daemon reads its own environment, so a key set later in a shell needs a daemon restart. A refused surface without the customer's own key ends with a clear message pointing to `set <KEY>` or `braavo local`; for an employee task the task waits with that note and the agent is never started.
- The own-key route is recognised by the key variable being set and non-empty in the environment the vendor program inherits. The value is never printed, logged or sent.

## Sign-in surfaces (EK4-03)

The CLI has no sign-in form of its own for a vendor subscription; the customer signs in inside the vendor program. The places that tell the customer how to sign in (`braavo spawn --list`, and the "CLI not found" message of `braavo spawn`) are built from `signInOption` / `signInLine` in `src/core/subscription-policy.ts`, which read only `SURFACE_RULES`. A provider is offered a subscription sign-in only when its row above says PERMITTED; every other provider shows its own API key variables and `braavo local`. Adding a provider to these screens therefore needs a verified row first.

## Not proven here (remaining gap)

- Codex: `braavo spawn codex` starts the program with the API login forced (`-c forced_login_method="api"`, placed before the caller's arguments), in its own private home (`~/.braavo/codex-home`, mode 0700) and the key as `CODEX_API_KEY` in that process only. The person's own `~/.codex` is never read, copied, changed or deleted, and the key is not written by Braavolabs. Proven offline against codex 0.169.0 for `codex exec` with a local stand-in server; the interactive start is not proven (founder device check). The `codex-acp` route is refused until it is proven. Gemini CLI may still use its saved Google sign-in type, so for gemini "own key" means the key is present; treat it as unproven.
- Re-check the sources before each release: these terms change often (Gemini CLI was replaced by Antigravity CLI for unpaid and Google One users on 2026-06-18).
- OpenAI permission would need a Sign in with ChatGPT partner registration (interest form, client review): a founder decision and provider-account step.
