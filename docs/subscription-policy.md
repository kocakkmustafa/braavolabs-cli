# Subscription sign-in policy (MAL-10)

Verified 2026-12-20 from official provider pages only (read by Claude Opus 5.5, MAL-10). Code: `src/core/subscription-policy.ts`; a test keeps this table and the code in step.

**Founder decision (2026-12-20):** in the first release, subscription sign-in is enabled only where the provider's official documentation or terms permit third-party use of the subscription. Everything else works with the customer's own API key (or own cloud provider credential) or a local model. Braavolabs never reads, stores or forwards a vendor credential, never starts a vendor sign-in, and does not count an API key of one provider (Groq BYOK, for example) as proof for another provider's subscription.

## Provider table

| Provider | Launch surface | Permitted method for a third-party tool | Official source | Quote (under 15 words) | Verdict |
|---|---|---|---|---|---|
| Anthropic (Claude) | `spawn:claude` (`braavo spawn claude`) | End user signs in to the **unmodified** official `claude` binary with their own subscription, through Anthropic's own flow. Braavolabs only starts the binary. | https://code.claude.com/docs/en/legal-and-compliance | "Nor does it prevent an end user from signing in to the unmodified Claude Code binary" | PERMITTED (conditions below) |
| Anthropic (Claude) | `acp:claude-code` (CLI employee via `claude-code-acp`, built on the Agent SDK) | API key (`ANTHROPIC_API_KEY`) or own Bedrock / Vertex / Foundry credential | https://code.claude.com/docs/en/agent-sdk/overview | "Anthropic does not allow third party developers to offer claude.ai login" | REFUSED without own key |
| OpenAI (ChatGPT / Codex) | `spawn:codex`, `acp:codex` | ChatGPT plan use in third-party apps only via Sign in with ChatGPT; paid apps are selected partners after an interest form. Braavolabs is not registered. Otherwise API key (`OPENAI_API_KEY` or `CODEX_API_KEY`). | https://developers.openai.com/siwc/request-client-id · https://developers.openai.com/siwc/token-sharing-open-source | "Sign in with ChatGPT is currently offered to a select group of commercial partners." | REFUSED without own key |
| Google (Gemini) | `acp:gemini` (`gemini --acp`, or an adapters.json override such as agy) | API key (`GEMINI_API_KEY` or `GOOGLE_API_KEY`) or own Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`) | https://geminicli.com/docs/resources/tos-privacy/ | "using OpenClaw with Gemini CLI OAuth) is a violation of applicable terms" | REFUSED without own key |
| Mistral, Groq, OpenRouter, DeepSeek, Kimi, Qwen, Cerebras, Zhipu | `braavo ask`/`direct` (BYOK) | Customer's own API key only; the CLI offers no subscription sign-in for these | not checked (no subscription route offered) | — | API key only |
| Ollama, LM Studio, custom local | `braavo local` | Local model, no sign-in | — | — | Local |

### Conditions on the Anthropic permission (`spawn:claude`)

From the same Anthropic page: the binary must not be modified, its built-in sign-in methods must not be removed or restricted, sign-in must complete through Anthropic's own flow, credentials must not be collected, stored or intermediated, and usage is billed to the end user. Braavolabs meets these by construction (`src/forge/spawn.ts` rules a–d: official binary on PATH, opaque stdio passthrough, no access to `~/.claude*`). The page also says that running Claude Code in a product requires agreeing to Anthropic's Commercial Terms unless agreed otherwise: **founder to confirm** that Yula Lab's Anthropic account has accepted them before release.

## How the gate works

- `braavo spawn <vendor>` and every CLI employee task call `subscriptionGate(surface, env)` before anything starts. A refused surface without the customer's own key ends with a clear message pointing to `set <KEY>` or `braavo local`; for an employee task the task waits with that note and the agent is never started.
- The own-key route is recognised by the key variable being set and non-empty in the environment the vendor program inherits. The value is never printed, logged or sent.

## Not proven here (remaining gap)

- Which credential the external program finally uses is that program's behaviour. With a key set, a vendor program could still prefer a cached subscription login; this needs a real-binary check with a real customer key (founder, H/U).
- Re-check the sources before each release: these terms change often (Gemini CLI was replaced by Antigravity CLI for unpaid and Google One users on 2026-06-18).
- OpenAI permission would need a Sign in with ChatGPT partner registration (interest form, client review): a founder decision and provider-account step.
