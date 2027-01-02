# @braavolabs/cli

Braavolabs CLI — one terminal command, `braavo`, for both the multi-model council and pipeline control.

Support: [support@yulalab.com](mailto:support@yulalab.com).

## Overview

`braavo` is a single CLI (Node 24.22.0+) with two families of commands and a short list of
[runtime dependencies](#runtime-dependencies).

**Council** — multi-model orchestration & BYOK keys
- Compare models side-by-side (`ask`), route cheapest-capable-first (`cascade`)
- View cost & token savings over time (`savings`)
- Store local provider API keys (macOS Keychain / chmod-600 file) — keys are stored on your machine and are not sent to
  the Braavolabs server; each call that uses a key sends it to that key's provider
- **Serverless modes (Lane-A):** `local` (keyless, straight to Ollama; see [local](#local) for where the prompt goes) and
  `direct` (BYOK, one-shot completion straight to a provider) — no Braavolabs server involved
- **Safe-spawn (Lane-B):** `spawn` runs the official `claude` CLI on your own sign-in, or `codex` on your own API key,
  as an opaque child process — no vendor OAuth, output never parsed, token files never touched.
  **`--bridge`** is an opt-in exception that mirrors the session to a companion (mobile panel)
  over the relay control plane — see [spawn](#spawn) below
- **Repo-aware prompting:** `--repo` prepends a compact git snapshot (branch, status, recent
  commits, diff --stat, ≤4KB) to `ask`/`local`/`direct`/`fix`
- **Suggest-a-fix:** `fix` runs your own test command and, only on failure, asks a model for a
  fix — suggestion-only, never applied
- **MCP client:** `mcp` is a dependency-free Model Context Protocol stdio client (register
  servers, list & call their tools)

**Pipelines** — run & agent steering (ops)
- Start runs, steer live agents, manage handoffs across provider boundaries
- Inspect external connections
- Self-host capable (custom API base)

## Installation

```bash
pnpm build
# Binary is now at:
#   ./dist/braavo.js    → symlink to ~/.local/bin/braavo (or use directly)

# Or install globally:
pnpm build && npm link
```

`braavo` requires Node 24.22.0 or later.

### Runtime dependencies

Installing the package also installs these:

- `@anthropic-ai/sdk`: calls to Anthropic made by the local daemon and `braavo code`.
- `@napi-rs/keyring`: the operating system's credential store, for your saved sign-in and other
  secrets (on macOS also your provider API keys).
- `zod`: checks the shape of structured data, such as team files, signed skill bundles and the
  messages of the companion relay (`spawn --bridge`).

## Quick Start

### Version, API address and script exits

The command contract in this section describes this source tree. Check the
release notes for the npm version that includes it; a local source build is
not proof that the same changes have been published.

`braavo --version` (or `braavo -v`) prints the installed package version and
exits successfully. It does not read or change your saved config or contact an
API. Use it alongside the package's release notes when reporting a problem.

`--api <url>` selects and saves the API address. Otherwise a saved config URL
is used; `BRAAVO_API_URL` supplies the default only when no URL is saved. An
unknown HTTPS host requires an explicit, **bare** `--allow-custom-host` flag:

```bash
# Select and trust a self-hosted address; login prompts for credentials.
braavo login --api https://your-api.example/api/v1 --allow-custom-host

# If the intended address is already configured, repeating --api is optional.
braavo login --allow-custom-host
```

The warning shows the effective origin before credentials are sent. The flag
is saved with that URL. Passing `--api` again without the flag clears earlier
custom-host consent. A string value such as `--allow-custom-host true` is not
consent. Plain HTTP outside loopback remains refused, even with the flag, and
API redirects are not followed.

Scripts can distinguish these exit statuses:

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Unclassified runtime or local diagnostic failure |
| 2 | Unknown command, missing argument or invalid invocation |
| 3 | Missing authentication or API rejection of the token |
| 4 | Mutation refused without explicit confirmation |
| 5 | API host refused for credential safety |
| 6 | API resource not found or not visible to this tenant |
| 7 | Other API error reported by the shared client |
| 8 | Local evidence verification failed |
| 9 | Nothing was decided or sent; the approval still waits |

Commands that require authentication check it before their arguments. Existing
provider-specific and legacy runtime errors may use the general code 1.
`--json` result commands write their JSON document to stdout; errors and progress
use stderr. A refused command may have empty stdout, so inspect the exit status
before attempting to parse a result.

If `braavo approve` receives HTTP 409, refresh the approval list and check the
run before taking further action. The CLI never retries the conflict. With
`--json`, stdout stays empty and stderr reports `status: 409`, `retryable: false`,
`next: "refresh"` and a reason (`expired`, `already_decided`, `closed` or
`conflict`). No reason identifies a winning decision. The reason `only_deny`
comes with `next: "deny"`: the approval still waits, but the server takes no yes.
Before a yes the waiting list is read. An approval that is not in it gets no
decision: the reason is the same as above, `not_waiting` when it is not certain,
and an unknown id exits with 6.

`braavo approve --list` shows the waiting approvals. `braavo approve <id>` reads
the approval before a yes and refuses when it cannot be read. When an outside
program asks, it names the program and shows its words, marked with `>`, on
stderr; without `--yes` nothing is decided. With `--yes --json` the words are in
the result instead. An approval that this version cannot read gets no yes: exit
code 8, with `--json` the reason `not_readable` and `next: "deny"`.

On a server where approvals wait until a person decides, `braavo approve <id>`
prints the whole card and the exact command for a yes to it, with
`--seen <value>`. The value stands for the card that was printed. Without it, or
when the card reads differently by now, the card is printed (again) and nothing
is sent: exit code 4, with `--json` the reason `read_first` or `changed`, the
`command` and the `card` on stderr. The reasons `changed`, `window_over`,
`open_again`, `budget_no_room` and `budget_unreadable` with `status: 409` and `next: "open"` mean that
the approval is still open and nothing was sent: exit code 9, so that a script can
tell it from an approval that is over (7). A question is answered with
`braavo approve <id> --yes --answer <text>`; without the text it is only printed: exit
code 4, reason `answer_needed`. `only_deny` can name why in
`blocked`; `gone` says that nobody has to decide any more. A card
that needs its own review (a pinned control of an automation) cannot be approved
here: exit code 8, reason `not_here`. A card without a limit
has `openEnded: true` and `expiresAt: null` in `--list --json`. A no needs no
`--seen` and always works.

### Language and bounded waiting

`braavo --lang tr help` selects Turkish. Supported codes are `tr`, `en`,
`es-419`, `pt-BR`, `de`, `fr`, `ja`, `ar`, `it`, `ko`, `id`, `pl`, `hi`, and
`zh-Hans`. `BRAAVO_LOCALE` sets the default;
an explicit `--lang` takes precedence. Unknown codes warn and fall back to English.
Put the option before `spawn <vendor>`; arguments after the vendor or an MCP
`--` separator belong to the child. `braavo <command> --help` shows command help
without reading saved config or making requests. Provider output, command names,
protocol values, JSON results, and exit codes keep their original form. Human
numbers and USD amounts use the chosen locale; human dates explicitly show UTC.
Missing or invalid human numbers remain unknown rather than appearing as zero.
Case, underscore and supported regional aliases are accepted (for example
`ko_KR`, `hi-IN`, `id-ID`, `zh-CN`, and `zh-SG`). Unicode extensions do not
override the catalogue's number formatting. `zh`, `zh-CN`, `zh-SG`, and
`zh-Hans-CN` select Simplified Chinese; `zh-Hant`, `zh-TW`, `zh-HK`, `zh-MO`,
`pt-PT`, and `es-ES` fall back to English with a warning.

`BRAAVO_THEME=light|dark|system` selects a session-only foreground palette.
The default is `system`: recognized `COLORFGBG` background indices `0` (dark)
and `7`/`15` (light) select a palette; absent, malformed or unrecognized metadata
keeps the terminal’s default foreground. Invalid theme values follow `system`.
No terminal queries or persistent settings are used. Explicit light/dark
palettes target at least 4.5:1 against standard white/black backgrounds; custom
terminal colors still need visual verification. Secondary text uses a readable
foreground instead of terminal-dependent faint styling.
The terminal background stays unchanged. `NO_COLOR` or `BRAAVO_NO_COLOR`
disables color and animation; `BRAAVO_REDUCED_MOTION` disables animation.
Redirected streams stay plain. A non-animated wait prints its initial status once.
Help prose wraps at the terminal width; command syntax stays intact. Animated
labels are shortened without splitting grapheme clusters. Cell widths are
estimates: actual light/dark contrast, Arabic bidi, fonts and assistive technology
still need testing in real terminals. Arabic interpolated values use Unicode
directional isolates; JSON and provider content keep their original bytes.

Ordinary API requests have a 30-second total deadline, including response bodies,
refresh waiting and replay. Shared refresh work has its own 30-second limit;
one cancelled caller does not cancel other callers' refresh. Local/direct/cascade
completion requests allow 120 seconds. Compare polling stops after five minutes
and run watching after 30 minutes. Ctrl-C stops supported inference/polling waits
locally. A timeout or cancelled wait does not prove that remote work stopped;
inspect status before retrying a mutation or use the explicit cancel/stop command.
An established relay SSE stream stays open until caller cancellation, EOF or a
transport failure; its header deadline does not cut off healthy streams.

`fix` bounds its direct shell process to 120 seconds and Node's 1 MiB `maxBuffer`
option. An incomplete execution never calls a model. This is not a process-tree
sandbox or a guarantee that independently spawned descendants stopped. MCP
responses are limited to 1 MiB per UTF-8 frame. The optional companion mirror
allows at most eight pending output posts and 128 KiB per chunk; excess chunks
are omitted with a local warning. Local vendor output is unchanged. The mirror
is best-effort and is not a durable transcript or chat-history backup.

### Appearance and motion

Interactive progress uses a small Braavolabs coin sequence (`◉ ◐ │ ◑ ◉`) on
stderr, with muted blue and warm bronze accents. It runs only when both stdout
and stderr are terminals; redirected output and JSON command results stay clean.
`NO_COLOR` or `BRAAVO_NO_COLOR` disables color and motion (including an empty
value), and `TERM=dumb` keeps output plain. Set `BRAAVO_REDUCED_MOTION=1` to
keep terminal colors while disabling the animation. Finishing the indicator
does not itself print or imply a successful operation.

### Council

```bash
# Log in (token or email/password)
braavo login --api https://your-api.com --token "eyJ..."

# Set a default company (optional, can be overridden per-command)
braavo use coy_123abc

# Ask a question to multiple models
braavo ask "Explain OAuth 2.0" --models OPENAI/gpt-6-sol,GROQ/openai/gpt-oss-120b

# Cascade: cheapest model that meets your confidence threshold
braavo cascade "Summarize the Anthropic research paper" --threshold 0.9

# View cost savings over the last 7 days
braavo savings --days 7

# Manage local API keys (never sent to the server)
braavo keys add anthropic --key "sk-ant-v0..."
braavo keys list
braavo keys rm anthropic

# Media orchestration (BYOK — image via fal.ai FLUX, voice via Google/ElevenLabs).
# Always previews the cost first; only spends when you pass --yes.
braavo media-key add FAL "key-..."             # server-side, tenant-scoped media key
braavo image "a fox in the snow" --model fal-ai/flux/dev --size 1024x768   # preview only
braavo image "a fox in the snow" --yes                                     # generate → CDN URL
braavo voice "hello world" --provider ELEVENLABS --voice Rachel --out hi.mp3 --yes
braavo media-key list

# Serverless: talk straight to a local Ollama daemon (no key, no server)
braavo local "Explain OAuth 2.0"

# Serverless: one-shot BYOK completion straight to a provider
braavo direct anthropic "Explain OAuth 2.0"

# Run your OWN authenticated vendor CLI as an opaque child (no vendor OAuth)
braavo spawn claude "refactor this module"
braavo spawn --list

# Prepend a compact git snapshot (branch/status/commits/diff --stat, ≤4KB) to the prompt
braavo ask "why is CI red?" --repo

# Run YOUR test command; on failure, get a suggested fix (never auto-applied)
braavo fix --cmd "pnpm test" --repo

# Dependency-free Model Context Protocol stdio client
braavo mcp add fs -- npx -y @modelcontextprotocol/server-filesystem /tmp
braavo mcp tools fs
braavo mcp call fs read_file --json '{"path":"/tmp/notes.txt"}'

# List local Ollama models + which BYOK providers have a stored key
braavo models
```

`--models` accepts 1–3 distinct `PROVIDER/model` pairs from your tenant's configured AI providers, in the requested order. These are exact configured pairs, not an arbitrary model catalog or aliases. Unknown, unavailable, ambiguous, duplicate, and over-limit selections are rejected before inference. Explicit selection requires a platform supporting `/research/compare/selected`; an older platform returns an error with no automatic fallback. Without `--models`, the platform keeps automatic first-N provider selection. The synthesizer still uses the tenant-default provider chain, including its existing failover behavior.

`ask --models CEREBRAS/gpt-oss-120b --reasoning-effort high` explicitly selects `low`, `medium`, or `high` effort for every selected candidate. The initial verified profile is exactly `CEREBRAS/gpt-oss-120b` at `https://api.cerebras.ai/v1`; tenant proxies and other provider/model combinations reject explicit effort before inference. Omit the flag to retain provider defaults. The tenant-default synthesizer receives no candidate effort. This requires a platform supporting the nested `reasoningEffort` selector field; an older strict selector API rejects the request, with no automatic fallback. Effort selects a model control, not a guaranteed reasoning-token budget or quality level.


`braavo cancel <researchId> --yes [--json]` requests a soft cancellation of research or compare work. The server returns `CANCELLED`, or preserves `COMPLETED` / `FAILED` if it already finished. A successful cancellation response acknowledges the stored status; an in-flight provider call may still finish. Ctrl-C during `ask` exits with code 130 and stops the local wait. If a session ID is known, the CLI prints the explicit cancel command.

### Pipelines

```bash
# View your account
braavo whoami

# List recent runs
braavo runs

# Trigger a pipeline
braavo run pipeline_abc123 --yes

# Steer a live run (send a real-time message to the agent)
braavo steer run_xyz789 "Try a different approach"

# Hand off a run to another provider (e.g., self-hosted Ollama)
braavo handoff run_xyz789 --reason "Need local inference"
braavo continue run_xyz789 --provider OLLAMA --model llama2

# Manage external connections
braavo connections
```

## Council Commands

### login

Authenticate with email/password or JWT token.

```bash
braavo login --email user@example.com --password "..."
braavo login --token "eyJ0eXAiOiJKV1QiL..."
braavo login --api https://internal.example.com --token "..."
```

Stores credentials in `~/.braavo/config.json` (with refresh-token support). Uses transparent single-retry on 401 to refresh expired tokens.

If the account asks for a second step, `braavo login` then asks for the 6-digit code from your authenticator app or a recovery code. The code is typed in a terminal and is never stored; without a terminal (scripts, CI) the command ends at once with exit code 3. When a session was ended elsewhere, commands say so in one sentence and exit with code 3: sign in again.

### logout

Clear stored credentials immediately, then attempt server-side refresh-token revocation.

```bash
braavo logout
```

### use

Set the default company for `ask` and `cascade` commands.

```bash
braavo use company_xyz
```

Overridable per-command: `braavo ask "..." --company company_abc`

### ask

Compare responses across multiple models (async poll).

```bash
braavo ask "What's a good state machine library?" --models OPENAI/gpt-6-sol,GROQ/openai/gpt-oss-120b
```

Shows side-by-side answers from each model, plus a synthesis (if the server provides one), and token/cost savings vs. baseline.

### cascade

Cheap-first routing with optional escalation.

Starts with the cheapest model that meets your confidence threshold; escalates to expensive models only if low confidence is returned.

```bash
braavo cascade "Explain DNS resolution" --threshold 0.85
braavo cascade "Write Rust code" --threshold 0.9 --second-opinion
braavo cascade "..." --budget 2.50
```

Shows the chosen model, confidence score, total cost, and any escalation attempts.

### savings

View cost & token savings from cascade routing over a date range.

```bash
braavo savings
braavo savings --days 30
```

Breakdown includes:
- Actual cost (what was spent)
- Baseline cost (what would have been spent on expensive models)
- Saved amount & percentage
- Saved tokens
- Savings by tactic: cheap routing, prompt caching, retrieval optimizations

### keys

Store, list, and remove local API keys for external providers.

```bash
braavo keys add openai --key "sk-proj-abc..."
braavo keys add anthropic --key "sk-ant-v0..."
braavo keys list
braavo keys rm openai
```

#### Active provider credentials

Native daemon and coding calls keep the selected API key inside the provider
adapter. Authentication still uses the original key. Literal copies in model
message text and streamed replies become `[redacted]`. Writer and reviewer
share this protection for the current coding session. Credential-bearing
tool calls and edits to files containing a selected key are refused. Provider
errors retain HTTP status when available and omit raw diagnostic bodies.

This protection covers the selected credentials only. It does not inspect other
vault entries, detect transformed secrets or clean earlier records and source
files. Keep secrets out of prompts, project files, task definitions and hooks.

#### Key Storage

**macOS:** Keys live in the login keychain (service "braavo-cli"), indexed by a names-only file `~/.braavo/keys-index.json`. The secret value is never stored in plaintext.

**Other platforms:** Keys are stored in `~/.braavo/keys.json` with permissions `chmod 600` (owner read/write only). You'll see a warning that they're not in the OS keychain.

**Important:** Keys added with `braavo keys` are stored on your machine and are not sent to the Braavolabs server. Each call that uses a key sends it to that key's provider.

When you run `braavo keys list`, only a masked fingerprint (first-4 and last-4 characters) is displayed. The full secret is never echoed.

### local

Serverless and keyless: send a question directly to an [Ollama](https://ollama.com) daemon. No login, no BYOK key.

By default the call goes only to `localhost`. If you set `--host` or `OLLAMA_HOST`, it goes to that address. An Ollama [cloud model](https://docs.ollama.com/cloud) runs on Ollama's servers even when the address is `localhost`, so choose a model that runs locally to keep the prompt on this computer.

```bash
braavo local "Explain OAuth 2.0"
braavo local "Explain OAuth 2.0" --model llama3.1
braavo local "..." --host http://192.168.1.50:11434
```

- Talks to Ollama's native API: `GET /api/tags` to discover installed models, `POST /api/chat` (`stream:false`) for the completion.
- `--model` picks the model; if omitted, braavo uses the first model returned by `/api/tags` (i.e. whatever you have installed — it never guesses a name that isn't there).
- Base URL resolution: `--host` flag > `OLLAMA_HOST` env var > `http://localhost:11434`. The short forms `host`, `host:port` and `:port` work too.
- If Ollama isn't running (or unreachable at the resolved host), braavo fails honestly: `Ollama not reachable — is it running?` — it does not retry silently or fabricate a response.

### monitor

Prototype: watch web pages (a competitor's pricing page, a changelog, a campaign page) and only involve a model when something actually changed. Local only — no login, no server round-trip.

```bash
braavo monitor add https://rival.example/pricing --every 6h --label Rival
braavo monitor add https://rival.example/changelog --notify release
braavo monitor list
braavo monitor check            # check every monitor now
braavo monitor check --due      # only those whose interval has passed (for cron/launchd)
braavo monitor check --summarize [--model <name>] [--host <url>]   # local Ollama summary of real changes
braavo monitor log <id>
braavo monitor rm <id>
```

- The check is model-free: fetch, extract signals, compare with the last snapshot.
- `--notify` picks what counts as news (comma list, default `price,plans,promo,release`):
  - `price` — currency+amount tokens appear or disappear;
  - `plans` — headings whose section carries a price are added or removed;
  - `promo` — struck-through prices, whole-number discount percentages (5–90%), promo/sale/offer/countdown containers;
  - `release` — new version numbers in headings or new dated `<time datetime>` entries (old entries scrolling off are ignored);
  - `text` — any visible-text change (noisiest).
  Signals are structural, so they work in any page language. `--price` is shorthand for `--notify price`.
- Noise is ignored: cookie/consent banners, `<time>` text, countdown digits, clock times and numeric dates.
- `--every` accepts `30m`, `6h`, `1d` (minimum `15m`, default `6h`). There is no background scheduler yet; run `braavo monitor check --due` from cron or launchd.
- `--summarize` asks a local Ollama model only for monitors that changed. Page lines are passed as untrusted data and the model is told not to follow instructions inside them.
- Only plain `http(s)` URLs without embedded credentials; pages over 2 MB are refused. State lives in `~/.braavo/monitor/` (files `0600`, directories `0700`): `monitors.json`, `<id>/last.txt`, `<id>/state.json`, `ledger.jsonl` (last 500 checks).

### daemon

Early slice of the local AI-company runtime. Everything runs on your machine; Braavolabs' cloud never executes agents.

```bash
braavo daemon start     # detached; prints pid and port
braavo daemon status [--json]
braavo daemon stop
braavo daemon run [--relay] [--migration-report]       # foreground (desktop sidecar, launchd/systemd)
braavo relay-phones [allow|remove FINGERPRINT]       # only with BRAAVO_SEALED_RELAY=1
braavo daemon install [--relay] [--dry-run]   # macOS: per-user LaunchAgent, starts at login
braavo daemon uninstall
```

Foreground startup with `--migration-report` writes one JSON line to stderr after
opening the local database. `localSchema` contains only `from`, `to` and the ordered
`applied` version numbers. This starts the daemon normally. Back up the stopped
database and its side files before upgrading.

`braavo doctor` says before that, without changing anything, what the next start does with
this database. Which version reads which database, what each step adds and how to go back:
[docs/compatibility.md](docs/compatibility.md).

- Local API on `127.0.0.1` only, random port, bearer token in `~/.braavo/daemon/token` (`0600`); browser origins and foreign `Host` headers are refused.
- Data in `~/.braavo/braavo.db` (SQLite, WAL, owner-only): companies, agents with reporting lines, tasks, routines and their execution ledger, conversations (full-text search), costs and activity.
- Routines tick every 60 s. After a sleep only the latest missed firing runs, once, and is reported; the others are recorded as skipped. Routines cannot create routines. `POST /v1/routines/:id/run` runs one now without moving its schedule.
- A due routine makes one model call for its agent (provider, model and effort from the agent) and stores the reply as a searchable conversation with a token cost event. Keys come from `braavo keys add <provider>` (macOS keychain) and are only sent to that provider; local providers (Ollama, LM Studio) need none. Supported: Anthropic (official SDK), OpenAI, Groq, Cerebras, Mistral, OpenRouter, DeepSeek, Kimi, Qwen, Zhipu, Ollama, LM Studio. Routine preflight checks and an agent tool loop are not implemented yet; USD cost is not computed yet (tokens only).
- `install` writes `~/Library/LaunchAgents/com.braavolabs.daemon.plist` (no secrets; of the environment only the switches that the documents name for it, when they are set during the install) and loads it into your login session; the daemon restarts only after a crash. `--dry-run` prints the plist without installing.
- Chat: multi-turn, streamed conversations on your own keys or local models (see `chat` below and [docs/DAEMON-CHAT.md](docs/DAEMON-CHAT.md) for the API the desktop and mobile apps use).
- `--relay` (opt-in, needs `braavo login`) registers one relay session so the mobile app can chat with this computer. Outbound connections only; each message from the phone is a turn in the current conversation (`/new`, `/model PROVIDER/model`), stop aborts the turn.

### setup

```bash
braavo setup [--json]          # daemon, stored key names, Ollama / LM Studio models, suggested model per tier, next step
braavo models pull qwen3:8b    # pull a model into your local Ollama (progress shown)
```

Everything runs on your own keys or local models; `setup` tells you which of the two you have and what to do when you have neither. Where a stored key has no default model it names the `--model` form, and it names a key file, a stored key or a settings folder it cannot use.

### code

Our own coding agent on your own key or local model. It reads, searches and edits files under one directory, shows every change as a diff and asks before writing.

```bash
braavo code "use a template string in greet()" [--dir .] [--model OLLAMA/qwen3-coder:30b]
braavo code "how would you split this module?" --plan    # read-only tools, ends with a plan
braavo code "…" --yes                                     # apply without asking (non-interactive)
braavo code "adjust the label" --review-turns             # interactive, one edit per turn
braavo code --compare-runs <idA> <dirA> <idB> <dirB> [--json]
braavo code undo --session <id> [--dir <project>]         # use the ID printed after a run
```

#### Reopen a local review and rewind one edit

Choose a new ID to save your dialogue and text checkpoints. Use a trusted
local Ollama or LM Studio model. Run these commands in the same project.

```bash
braavo code "edit the heading" --save-review heading --model OLLAMA/qwen3-coder:30b
braavo code --reopen-review heading
braavo code --reopen-review heading --rewind "$REVISION"
braavo code "try a shorter heading" --reopen-review heading --model OLLAMA/qwen3-coder:30b
```

Reopening alone prints the saved conversation, edit count and current
`revision` as JSON. Use that exact value for `REVISION`. Rewind restores
the last edited file and drops the assistant turn that made the edit and
all subsequent dialogue. Read the new revision before rewinding again.
Viewing and rewinding do not call a model. A follow-up explicitly sends
the remaining conversation and new task to the same local model.

Saving is opt-in. Treat the private database under `~/.braavo/reviews`
as sensitive. It contains user and assistant text and file snapshots in
plaintext. Tool results and approval choices are excluded. Earlier sessions
without saved dialogue still have file-only undo. Shell commands and hooks
are disabled in saved reviews. Their past effects cannot be reversed.

Interactive edits require individual confirmation. One text edit per turn
is supported, up to 1 MB per file and 15 MB of active history. Space for a pending
rewind is reserved separately. Use ordinary files on the same filesystem as the database.
Replacement preserves permission bits, but inode, ownership, ACLs and
extended metadata may change. Keep other writers stopped. If interrupted,
reopen to reconcile the file and dialogue. Conflicting history or file
identity stops recovery. Inspect both before continuing.

For an interruptible local session, choose a unique ID and repeat the task,
directory and model exactly when continuing after Ctrl+C or a stream failure.

```bash
braavo code "adjust the label" --model OLLAMA/qwen3-coder:30b --start-code label1
braavo code "adjust the label" --model OLLAMA/qwen3-coder:30b --resume-code label1
```

Use a trusted local Ollama or LM Studio server. Only `--dir` and `--model`
can accompany this mode. Hooks, commands, web access and automatic approvals
are off. Confirm each edit with `y` or `yes`. The session shares 25 model
turns across attempts. A continuation uses current files and fresh context.
It checks retained edits and does not replay dialogue or restore permissions.
Each attempt has its own undo journal. Session state under the private
checkpoints directory keeps fingerprints, edited paths, counts and completion
state. Keep this directory intact. A killed writer or changed file can block
recovery. When a writer lock remains, `--resume-code` checks whether the
recorded process is visible on this host. A process ID can be reused. Wait
for a possible active writer. If the process is missing, inspect project
changes for edits that never reached the checkpoint. If ownership is unknown,
check the original session first. Keep the lock in all three cases. The CLI
never takes over a locked session or repeats its completion notice.
A clean model finish closes the session before one local notice.
A crash can lose that notice. No remote delivery or work verification is implied.

Use `braavo code "your task" --evidence` for one local JSON report on stdout.
It grants no permissions and starts no extra checks. Normal interactive approval
still shows the proposed change or command on the terminal via stderr. Keep
those prompts private. The report omits paths, prompts, command lines, output,
diffs and model text. Existing checkpoints and provider requests are unchanged.

- `files` numbers distinct file-tool targets in order of first write. Final bytes
  must match the last observed write or rewind. Shell, hook and unrelated file
  changes are outside this inventory. Missing or mismatched evidence is unverified.
- `checks` lists shell and hook outcomes by edit revision. A denied command is
  `not_run`. A failed hook means its runner returned failure. A successful exit
  alone cannot prove what a command tested. An empty list means no checks were
  observed. Compare each revision to the final revision before relying on a result.
- `run` describes local execution only. A normal final answer with no observed
  problems is `completed`. An incomplete run with observed writes is `partial`,
  otherwise `failed`. Both incomplete states exit nonzero. Independent
  `verification` remains `unverified` even if every observed check passed.

For parallel jobs, prepare separate, non-nested Git worktrees and pass a different
`--dir` to each agent. Use one writer per worktree and keep shell and hooks off.
The CLI edits the directories you select. It does not create, reserve or remove
worktrees, except with `BRAAVO_WORK_COPIES=1` (off by default): `--copy` then gives
the session a work copy of its own ([docs/work-copies.md](docs/work-copies.md)). With
`BRAAVO_PHONE_CODE=1` as well (off by default) a message from the phone can start a session in a project you
allowed for it ([docs/phone-code.md](docs/phone-code.md)). Use the printed session ID for undo. Bare `code undo` uses the global
last checkpoint across all jobs and refuses it if it belongs to another
working directory. To select a different project supply both `--session`
and `--dir`. Protected paths such as nested package manifests require a
fresh terminal decision before any file changes. This also applies to
`--reopen-review` with `--rewind`. Automated confirmation is disabled.
New checkpoints refuse undo if the checkout
identity or final contents changed, including edits by formatters. Legacy logs
lack those checks. Keep checkpoints outside the project.

Run `--compare-runs` after both writers stop. Supply the two printed session IDs
and their original directories. This read-only view counts unique checkpointed
text files, compares shared relative paths with matching starting contents and
separates different starting points and later changes. It cannot establish that
tasks, models or Git bases match. It excludes shell effects and edits outside the checkpoint journal.
There is no verified cost receipt in these journals, so JSON reports
`costMicroUsd: null` for each side. Legacy, missing or inconsistent journals and
logs over 8 MB or 1,000 edits are refused. No provider call or Git action occurs.

- `AGENTS.md` / `CLAUDE.md` in the directory and its parents are given to the model as project instructions.
- File tools refuse paths outside the directory, links and `.git`. Edits require UTF-8 text up to 1 MB. Before each write the previous content is saved under `~/.braavo/checkpoints/`.
- `--allow-web docs.example.com,developer.mozilla.org` gives the agent a `web_fetch` tool for those domains only (redirects re-checked, private addresses refused, text marked untrusted).
- `--review-model PROVIDER/model` has a second model review every diff first; a "risky" verdict is shown with its reason and always needs your confirmation, even with `--yes` (refused without a terminal).
- `--budget <usd>` sets one optional spend limit for the whole session: the coding model and the reviewer draw on the same budget, each call is held at its worst case before it is sent, and a reviewer call that would pass the limit is not sent and counts as risky. Local models are never limited; our own keys are refused; an unpriced cloud model is refused while a budget is set (add a price in prices.json). A result record (budget, spend per role, every reviewer verdict; no diff or key) is written next to the session checkpoints as review-record-SESSION.json.
- `--event-hooks` enables offline lifecycle checks for this run. In `~/.braavo/hooks.json`, define commands and bind their names to events. For example, `{"eventCommands":{"check":"test -f README.md"},"events":{"sessionStart":["check"]},"projectEvents":{"preTool":["check"]}}`. With the additional `--project-events` flag a project can request that specific grant in `.braavo/hooks.json` using `{"events":{"preTool":["check"]}}`. A project cannot supply the command. The separate `--project-hooks` flag controls existing write hooks.
- Lifecycle checks receive `BRAAVO_EVENT` and `BRAAVO_TOOL` (empty for session events). They run in a sandbox with read-only project access, a fixed executable search path, no network and no output forwarding. Use trusted commands only. The sandbox allows file reads, including project contents. Each command has five seconds, with 64 starts per run plus closing checks. A failing `sessionStart` prevents the first model call. A failing `preTool` blocks the tool. Failures in `postTool` and `sessionEnd` are reported. Cancellation stops further checks. Plan and turn review modes refuse these hooks.
- Hooks: `~/.braavo/hooks.json` → `{"preWrite": ["<cmd>"], "postWrite": ["<cmd>"]}`. A failing `preWrite` command refuses the write; `postWrite` output (formatter, tests) goes back to the agent. The file path is in `BRAAVO_FILE`. A project's own `.braavo/hooks.json` runs only with `--project-hooks`.
- `--plan --review-draft PLAN` or `--plan --review-draft SPEC` produces a local read-only draft. Standard output contains only the final answer. Standard error identifies the kind, fresh revision and SHA-256 of the exact UTF-8 answer. A replacement or cancellation invalidates the previous draft in the current process. Nothing is saved for later approval or sent to a phone. The configured model still receives the task and tool context.
- Add `--track-draft NAME` with an explicit local Ollama or LM Studio model
  to keep one review slot per project and name. Use a trusted local server.
  No hooks, web tools or remote approvals are enabled. Each generation replaces
  the previous revision before the first model call, even for identical text.
  A failed replacement leaves no usable predecessor. The private local database
  stores fingerprints and revision metadata only. Keep the exact stdout bytes
  yourself for comparison. A hard stop may leave a pending revision.
  Cancellation blocks publication and subsequent turns and tools at their next
  check. An in-flight local request can still finish. A match is a local snapshot.
  No receipt is accepted, no phone request is sent and no work resumes.

```bash
braavo code "plan the change" --plan --review-draft PLAN --track-draft feature --model OLLAMA/qwen3-coder:30b > plan.txt
braavo code --draft-state feature .
braavo code --draft-check feature . PLAN "$REVISION" < plan.txt
braavo code --draft-cancel feature . PLAN "$REVISION"
```

- `BRAAVO_MODEL_TEXT_MASKING=1` (off by default): e-mail addresses, phone numbers, IBANs, card numbers and Turkish identity numbers go to a model as marks and come back as values in the answer, for `braavo code`, `direct`, `local`, `fix`, `monitor` and the daemon. It does not find names, addresses and more: read [docs/model-text-masking.md](docs/model-text-masking.md).
- `--draft-review` (OFF, `BRAAVO_ARTIFACT_REVIEW=true` with `BRAAVO_PAIRING_OWNER=1`): sends one tracked draft to the linked phone, where it is read in full and signed. An approval starts nothing. See [docs/artifact-review-client.md](docs/artifact-review-client.md).

- `--review-turns`: after each approved edit, type `rewind` to restore the file and remove that assistant turn and its tool results from the active conversation. Enter keeps it. The next model call uses the restored history and still counts against the turn limit. If the edited file or its checkpoint changes during review, the session stops before sending another turn. Earlier accepted edits remain available to `code undo`. This later command restores checkpointed files only. It cannot restore dialogue or reverse shell commands, hooks or their side effects. Terminal output and requests already sent to the provider cannot be recalled.
- Turn review supports one UTF-8 text edit per turn in an existing directory. It refuses linked files and stops on conflicts. Use a separate checkpoint directory outside the project. Shell commands and hook effects cannot be rewound. This mode refuses shell, hooks, plan mode and unattended approval.
- `--shell`: the agent may run commands (tests, builds) in an OS sandbox — macOS `sandbox-exec`, Linux `bwrap`; without one the tool is off. No network, writes only inside the project (not `.git`) and temp, credential folders (`~/.braavo`, `~/.ssh`, `~/.aws`, …) unreadable, and no API keys in the environment. You confirm every command in the terminal; `--yes` never covers commands, and files a command changes are not part of `braavo code undo`.

### company

Your company on this computer ("Şirket / Company"): the seven starter agents (General Manager; Market Analyst; Content and Social Media Lead with the Customer Voice Analyst; Finance Tracker; Technical Lead with the Release and Dependency Tracker), their routines and an org panel. Needs the daemon.

```bash
braavo company init "YULA Lab" --watch https://rival.example/pricing,https://rival.example/changelog --timezone Europe/Istanbul
braavo company init "YULA Lab" --watch @KAYNAKLAR.md     # every http(s) URL in the file (max 20)
braavo company show [--json]                              # org tree with model · effort · status, routines, activity
braavo company set market-analyst --model OLLAMA/qwen3:8b --effort low
braavo company set "Finance Tracker" --pause | --resume
braavo company watch "Rivals of app X" --urls @app-x/KAYNAKLAR.md --every 6h
braavo company run "Watch competitors"                    # run a routine now
braavo company findings [--role market-analyst]
braavo company prices [--url <page>]                     # competitor price history (from the watch routines)
braavo company tui                                        # live panel: agents, budgets, tasks (keys at the bottom)
braavo company budget 50                                  # company budget, USD/month (80% warns, 100% pauses)
braavo company task add "Draft the launch post" --agent Writer
braavo company memory edit company.md --text @about.md    # company memory (see below)
braavo company memory core Writer --text "Sign posts as YULA Lab."
braavo company memory search "launch checklist"
braavo company hire-cli gemini --workdir ~/code/app --approvals edits   # your own Claude Code / Gemini CLI as an employee (ACP), on your own API key
braavo company approvals                                                # what CLI employees wait for
braavo company approvals show <id>                                      # inspect the full pending command locally
braavo company approve <id> [--deny]                                    # answer separately
braavo company goal add "Launch the pricing page" --run                   # the General Manager plans, delegates and re-plans
braavo company trigger add rss https://rival.example/feed --agent "Market Analyst" --every 1h
braavo company trigger add files ~/Invoices --agent "Finance Tracker" --pattern "*.pdf"
BRAAVO_GITHUB_CLIENT_ID=<client id> braavo github login                   # sign-in with your own GitHub App (see "GitHub triggers" below), token in the keychain
braavo company trigger add github acme/app --agent Dev --events issues,pull_request,workflow_run
braavo slack connect                                                      # your Slack app's bot + app-level tokens, into the keychain
braavo company trigger add slack --agent Helper --events mention,dm
```

- Models come only from your own keys and local models (Ollama, LM Studio). An agent with neither opens in `error` and `init` lists what it needs.
- Watch routines check pages model-free; the model is called only when a price, plan, promotion or release changed. Findings are appended to `~/.braavo/memory/<company>/findings/<role>.md` and shown as a macOS notification (and on the phone with `daemon run --relay`).
- Calendar routines (e.g. Monday 09:00) run in the time zone you give; after sleep the latest missed run happens once.
- **CLI employees** run tasks through the Agent Client Protocol in their own folder and need your own API key (Gemini: `gemini --acp`; Claude Code through the `claude-code-acp` adapter; a launcher changed in `~/.braavo/adapters.json` is refused; Codex employees are not available yet, see `docs/subscription-policy.md`). An employee gets the environment variables it needs to run and to sign in, by name (`docs/worker-environment.md`). With `BRAAVO_KEY_VAULT=1` (off by default) it gets a placeholder instead of the key (`docs/key-vault.md`). Reads run; edits run under `--approvals edits`; commands, deletes and fetches wait for your approval (panel, phone or `braavo company approve`) and are refused after 10 minutes. Tool calls, diffs and decisions are kept as task events (`braavo company task show <id>`).
- **Check risk labels** with `braavo company approvals --risk-labels` or `braavo company approvals show <id> --risk-labels`. This read-only view checks pending commands in the local daemon for destructive operations and possible secret exposure. It omits raw command text, titles and paths. Missing or unreadable commands show unknown risk. The optional `--json` output contains a list of review-only cards. These checks are heuristic. Always inspect the exact command before deciding.
- **Inspect a pending command** with `braavo company approvals show <id>` on a private terminal. Use the full ID or the unique short reference from your phone. This prints the command the agent supplied, including sensitive arguments. Control characters are escaped and argument lists keep empty arguments. Add `--json` for the original string or array. Inspection never answers the request. Only a pending execution with a command supplied to this daemon can be inspected. The full command stays in memory until the decision or timeout. If no preview is available, avoid approving from the title alone.
- **Goals:** configure positive monthly limits for the company and each participating agent. Goals require known usage and native Ollama or LM Studio models. Use a trusted local server with no cloud forwarding. Hosted calls and CLI employees wait for server authority. The local limit is 29 attempts across planning, delegation, assessments, replans and summary, including retries and resumes. Older ledgers without counters cannot resume. Completed steps leave the goal waiting for independent verification. The manager summary is unverified.
  The manager keeps a task ledger (facts, assumptions, plan) and a progress ledger, runs the steps as tasks, re-plans after two steps without progress and stops as `STALLED` after three re-plans. The ledger is mirrored to `notes/goal-<id>.md`.
- **Triggers** open a task when a feed has a new item, a page's text changes (read through the agent browser policy) or a matching file appears in a folder; the first check only records what is there, outside text is fenced as untrusted, and each trigger opens at most 20 tasks a day.
- **GitHub triggers** open a task for new issues, pull requests, comments, reviews, releases, discussions or failed workflow runs (`--events`; default issues, pull_request, release, workflow_run). By default the daemon polls the repository's Events API every 5–30 minutes with ETags, so a quiet repository costs nothing and no public address is needed. With `--webhook`, the trigger gets its own address (`/v1/hooks/github/<id>` on the daemon) and a secret shown once; GitHub's deliveries must reach it through a forwarder you run, each delivery is checked against `X-Hub-Signature-256` before it is read, and redeliveries are ignored. Public repositories work signed out, at a lower rate limit. Polling a private repository needs a sign-in (`braavo github login | status | logout`), and for that you need your own GitHub App: no Braavolabs app is built in yet. Create one in your GitHub settings, switch on its device flow, give it the repository permission Actions: read-only (for `workflow_run`, one of the default events; the events of the repository need only Metadata: read-only, which every app has), install it on the repository and set `BRAAVO_GITHUB_CLIENT_ID` to its client ID; without it `login` stops and says so. The client ID is not a secret. When your app's user tokens expire, the daemon renews them only if it was started with the same variable; `braavo daemon install` keeps it in the service when it is set where you run the command.
- **Slack triggers** turn a mention of your Slack app, or a direct message to it, into a task (`--events mention,dm`, `--channels` to limit mentions to some channels). The daemon connects out over Socket Mode, so no public address is needed; `braavo slack connect` asks for the bot token (`xoxb-…`) and the app-level token (`xapp-…`, `connections:write`) and keeps both in the keychain. The agent's answer is posted to the same thread only after you approve it in the approval queue (`slack.post`); messages from bots and edits are ignored.
- **Agent browser:** a task that links to pages gets their text, read under the URL policy in `~/.braavo/browser.json` (`allow`, `deny` host patterns such as `example.com` or `*.gov`; banking, payment and government sites are denied by default; local and private addresses are never read) and fenced as untrusted content the agent must not take instructions from.
- **Company memory** lives in `~/.braavo/memory/<company>/` as plain Markdown (open it in Obsidian or any editor): `company.md`, `departments/<name>.md`, `agents/<agent>/core.md` (≤2000 characters) and `agents/<agent>/notes.md`. An agent reads its company, department and core notes as a snapshot taken when a conversation starts; a task also gets the notes that match it, and a finished task is added to the agent's `notes.md`. Every change is committed to a git repository in that folder (when git is installed) and indexed for full-text search. Long conversations are folded past about 24k tokens: the durable facts go into the agent's journal first, then the older turns become a summary (messages are never deleted). Every night a "Consolidate memory" routine moves old journal entries to `agents/<agent>/archive/<yyyy-mm>.md` and, when the agent has a usable model, summarises them; a night without new entries changes nothing and asks no model. Optional meaning search: `braavo company memory embed nomic-embed-text` (any Ollama embedding model) adds local embeddings fused with the keyword results; while the model is off or unreachable, search stays keyword-only.

### chat

Multi-turn chat through the local daemon. History lives in `~/.braavo/braavo.db` and is shared with the desktop and mobile apps.

```bash
braavo chat                                  # interactive; /new, /model P/m, /export [json], /exit; Ctrl-C stops a reply
braavo chat "question" [--model PROVIDER/model] [--effort low|medium|high]
braavo chat --continue last "follow-up"      # or --continue <conversationId>
echo "text" | braavo chat --continue last
braavo chat list | show <id> | search <text> [--json]
```

- Without `--model`, the model is suggested from the keys you stored (`braavo keys add`) and the models you pulled into Ollama or LM Studio; with neither, the command tells you what to set up.
- The conversation id is printed to stderr after a one-shot message (`--quiet` hides it).

### direct

Serverless BYOK: a single-shot completion straight to a provider's own API, using a key from `braavo keys`. The Braavolabs server is never contacted.

```bash
braavo direct anthropic "Explain OAuth 2.0"
braavo direct openai "Explain OAuth 2.0" --model gpt-6-sol
braavo direct groq "Explain OAuth 2.0"
```

Supported providers (Lane-A v1): `anthropic`, `openai`, `groq`.

| Provider | Endpoint | Auth | Default `--model` |
|---|---|---|---|
| `anthropic` | `POST https://api.anthropic.com/v1/messages` | `x-api-key` header | `claude-sonnet-5-5` |
| `openai` | `POST https://api.openai.com/v1/chat/completions` | `Authorization: Bearer` | `gpt-6-luna` |
| `groq` | `POST https://api.groq.com/openai/v1/chat/completions` (openai-compatible) | `Authorization: Bearer` | `openai/gpt-oss-20b` |

Notes:
- Requires a key stored via `braavo keys add <provider>` first; otherwise braavo tells you exactly that: `no key stored — run: braavo keys add <provider>`.
- The default models above are **documented, stable snapshots — not a claim that they're the newest available**. Check the provider's own model list and pass `--model <name>` to use something else.
- The key is read from local storage, used only in that provider's own auth header for this one request, and is never printed, logged, or included in any error message.

### spawn

Run the official vendor CLI (`claude` or `codex`) as a child process. `braavo` is a thin, opaque passthrough — it does **not** re-implement the vendor, and it does **not** perform any vendor OAuth. For `claude`, log in with the official binary beforehand. `codex` needs your own API key (`OPENAI_API_KEY` or `CODEX_API_KEY`): it runs in a settings folder of its own (`~/.braavo/codex-home`), and your saved ChatGPT login and your own codex settings are neither used nor touched. The interactive screen asks for the key once and codex keeps it in that folder; to use a new key, delete its auth.json file.

```bash
braavo spawn claude "refactor this module"      # anything after the vendor is passed verbatim
braavo spawn codex --model o4-mini "write tests"
braavo spawn claude --dir ./packages/api "..."  # run the session in a specific directory
braavo spawn claude --quiet "..."               # suppress the one-line risk note
braavo spawn claude --bridge "..."              # opt-in: mirror the session to a companion (see below)
braavo spawn --list                             # which vendor CLIs are installed (+ version)
```

- **`--dir <path>`** sets the working directory for the session (default: current cwd). This flag is consumed by braavo and **not** forwarded to the vendor; every other token after the vendor name is passed through unchanged.
- **`--quiet`** suppresses the one-line ToS-risk note printed before the session.
- Before each run, braavo reminds you that your own account and the provider's terms apply. This is not a provider authorization or a legal compliance guarantee.
- If the binary isn't found (or the spawn fails), braavo degrades gracefully and points you at API-key mode, e.g. `braavo direct anthropic "<question>"` — it never fabricates a result.
- `braavo` exits with the child's own exit code.

#### `--bridge` (opt-in companion relay)

Set `BRAAVO_STEER_FEEDBACK=1` to send a brief audit notice to the companion when a steering line finishes writing to the session input pipe. The vendor may still ignore the line. Notices are best effort and contain no command text. Check the session before resending after a disconnect.

By default `spawn` is the opaque `stdio:"inherit"` passthrough described below — braavo never reads
a byte of the vendor's output. **`--bridge`** is a narrow, deliberate, opt-in exception: it TEEs the
vendor's stdout/stderr to BOTH your terminal (unchanged — you still see everything live) AND a
companion (mobile panel) over the relay control plane, so you can watch and steer a spawned
session remotely.

- Requires login (`braavo login`) — registering the session with the relay needs the same bearer
  token every other authenticated command uses.
- The mirrored output passes through client-side pattern redaction (`sk-…`/`Bearer …`/long opaque
  tokens). The CLI screens each pipe across reads and removes invisible formatting characters
  from the mirror. A trailing word may wait for a delimiter or stream end and can be lost on
  exit. Long identifiers may be masked. The relay server redacts again independently. Unrecognized
  secrets, fragments split between stdout and stderr, and personal content can remain. Opt in
  only for output you intend to send through the cloud relay.
- Bridge mode uses pipes and does not forward local stdin or provide a PTY. Interactive local
  vendor prompts are not supported by this path; real vendor/phone acceptance remains required.
- A companion `steer` command sends one line to the vendor's stdin. The bridge refuses messages
  that contain the relay marker `«redacted»`, embedded line breaks, control characters or malformed
  Unicode. While stdin is draining or eight writes are pending, the bridge refuses new lines.
  It also refuses new lines as soon as the companion requests Stop. It never retries
  automatically. If a line is refused or delivery is uncertain, the bridge tries
  to notify the companion without repeating the message. A companion `kill` command
  sends `SIGTERM`. A companion `approve` or `reject` command is a
  **logged no-op** — braavo's spawn has no local approval gate of its own; the vendor CLI manages its
  own approvals internally.
- A relay outage never blocks or kills the session — the vendor CLI keeps running companion-less if
  the relay is unreachable.
- Opening the command stream applies the configured API host consent and rejects redirects.
  An expired access token gets one refresh attempt per request; a temporary refresh
  408/429/5xx failure preserves its status so the stream can retry with backoff.
  Unsubscribing or replacing the active
  session suppresses commands from its old stream. Dropped streams reconnect with backoff from
  0.5 to 10 seconds and resume after the last delivered command sequence. Duplicate and stale
  replay frames are ignored; a server `done` marker ends the subscription. Recovery is limited
  by the server's replay buffer (250 commands, one-hour retention). Replay retention does not
  establish sequence-counter lifetime or full recovery after a new server boot. The CLI does
  not automatically register a new session after a terminal missing-session response. Local
  mock tests do not establish real phone/provider delivery or prove a command was applied.
- Implementation: `src/forge/relay-protocol.ts` / `relay-bridge.ts` / `relay-transport.ts` (the CLI-side
  mirror of the sealed relay contract, ported from the Braavolabs Desktop app's own companion bridge)
  and `spawnVendorBridged` in `src/forge/spawn.ts`.

##### Sealed relay (`BRAAVO_SEALED_RELAY=1`, off by default)

With the flag, `spawn --bridge` and `daemon run --relay` seal what they send: the relay stores and
forwards the text of turns, output, approvals and messages, but cannot read it. It needs a server that
offers sealing, this computer enrolled (`BRAAVO_EXECUTOR=1 braavo executor enroll --yes`) and a phone
app with sealing. If the session cannot be sealed it is not started; there is no readable fallback.

- The server names your paired phones, but a phone reads only after you allowed it here:
  `braavo relay-phones` lists the phones that asked, `braavo relay-phones allow <fingerprint>` and
  `remove <fingerprint>` decide. Allow a phone only when it shows the same fingerprint itself, and
  check on the phone that it shows this computer's fingerprint. The list is
  `~/.braavo/relay-phones.json` (public keys only).
- Still readable for the relay: that a session exists, its times and sizes, its state, action ids and
  kinds of approvals, *reject* and *stop*. The session label and folder are not sent.
- A phone takes part with its lasting key, which ends when you remove the phone or sign out on it.
  Before a message or a yes from a phone is acted on, the list of phones is read again; when that is
  not possible, nothing is done in the phone's name. *Stop* and *reject* always count at once. A phone
  you allowed before this version asks again.
- An approval counts only when the phone's sealed yes for exactly the shown text and the server's
  record of it have both arrived.
- Command reviews (`command-review.v1`) keep their own readable format.

#### Lane-B safety contract

`braavo spawn` is a **SAFE-SPAWN adapter**, not an automation of someone else's account. The rules below are enforced by the implementation (`src/forge/spawn.ts`) and are non-negotiable:

**MUST**
- Run **only** the official vendor binary, discovered on `PATH` (or at a neutral bin dir such as `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`).
- Pass all vendor arguments as an **argument array** (execFile/spawn semantics) — never via a shell — so there is no command-injection seam.
- Treat the child's `stdout`/`stderr` as an **opaque stream**: `stdio: "inherit"`, rendered straight to your terminal, never captured.
- Run each session in the user-provided working directory (`--dir`, or the current cwd).
- Remind users that their account and the provider's terms apply before running.
- Degrade gracefully to API-key mode when the binary is absent or the spawn fails.
- Propagate the child's **exit code** verbatim.

**MUST NOT**
- Perform, initiate, or broker any **vendor OAuth / sign-in**. The user authenticates with the official binary themselves, out of band.
- **Read, parse, or scrape** the child's output for tokens, identity, or anything else — and never write that output to disk, telemetry, or any server. (`--bridge`, opt-in only, is the one deliberate exception: it relays a TEE'd, client-side-redacted copy of the output to a companion over the sealed relay — see above — but still never parses it for content, never writes it to disk, and the default, non-`--bridge` path is byte-for-byte unchanged.)
- Touch OAuth **token/cookie files** (`~/.claude*`, `~/.codex*`, credentials, `auth.json`) — **not even to read them**. Binary discovery looks only at `PATH` and neutral bin dirs, never inside a vendor config directory. `spawn --list` reports *installed-or-not only*; it deliberately does **not** probe login state.
- Impose directory isolation the user didn't ask for.
- Add a runtime dependency to the default, opaque passthrough: the vendor program is started and passed through with Node built-ins only. As in other commands, braavo's saved sign-in is read through `@napi-rs/keyring`. `--bridge` is the one opt-in addition, using `zod` to validate the relay contract (same trade-off the Braavolabs Desktop app made for its own companion bridge).

### --repo (structured git context)

`ask`, `local`, `direct`, and `fix` accept `--repo`. When set, braavo gathers a compact, factual snapshot of the **current git work tree** and prepends it to the prompt so the model reasons about your actual state instead of guessing:

```bash
braavo ask "why is CI failing?" --repo
braavo local "suggest a commit message" --repo
braavo direct anthropic "review my staged changes" --repo
braavo fix --cmd "pnpm test" --repo
```

The block contains: current **branch**, `git status --porcelain`, the **last 5 commits** (`git log -5 --oneline`), and both **staged** and **unstaged** `diff --stat`.

- Every git call is an **execFile arg-array** — no shell, no injection seam (`src/forge/repo.ts`).
- The block is capped at **~4KB**. On overflow it is cut and marked with an honest `[truncated …]` line — braavo tells you it dropped context rather than silently trimming.
- If the current directory is **not** a git repository, braavo stops with an honest error (`not a git repository: <cwd>`) rather than fabricating a "clean tree".

### fix

Run **your own** test command; if it fails, send the failing output (plus optional `--repo` context) to a model and print a **suggested** fix. `braavo` **never edits a file or applies a patch** — the suggestion is yours to review and apply.

```bash
braavo fix --cmd "pnpm test"                              # backend defaults to --via ask (server cascade)
braavo fix --cmd "pnpm test" --via local                  # local Ollama
braavo fix --cmd "pnpm test" --via direct --provider anthropic
braavo fix --cmd "vitest run packages/cli" --repo         # include git context in the payload
```

- **Security:** `--cmd` is **your own command**, executed with `sh -c` exactly as written. `braavo` adds nothing to it — treat it like any shell command you'd run yourself, and don't paste a command you wouldn't run by hand.
- **Cost honesty:** if the command exits **0**, braavo prints `✓ tests already green` and **never calls a model** — no spend on a passing suite.
- **Suggestion-only:** on failure the output is prefixed with a steel `suggestion only — review before applying` note; braavo prints the model's proposed change and exits with the command's own exit code. It does not write to disk.
- **`--via`** selects the backend that turns the failure into a suggestion: `ask` (Braavolabs server cascade, needs login), `local` (Ollama), or `direct` (BYOK, needs `--provider`). Only the tail (~80 lines) of the output is sent.

### mcp

A **dependency-free Model Context Protocol stdio client**. Register MCP servers, list their tools, and call a tool — all over line-delimited JSON-RPC 2.0 spoken to the server's stdin/stdout, built only on Node built-ins.

```bash
# Register a server. The "--" separator is MANDATORY; everything after it is the
# server command + args, stored as a discrete array (no shell, no injection).
braavo mcp add fs -- npx -y @modelcontextprotocol/server-filesystem /tmp

# A server that needs a variable of yours gets it by name; the value is not stored.
braavo mcp add github --env GITHUB_TOKEN -- npx -y my-github-server

braavo mcp list                       # registered servers
braavo mcp rm fs                      # remove one

braavo mcp tools fs                   # spawn, handshake, tools/list — tabulated
braavo mcp call fs read_file --json '{"path":"/tmp/notes.txt"}'
braavo mcp call fs read_file --json '{"path":"…"}' --timeout 30000
```

The platform restriction preview is disabled by default. In the synthetic
HTTP test environment, `BRAAVO_MCP_AUTHORITY_PREVIEW=1` enables a separate
read-only command for a platform connector tool.

```bash
braavo mcp restrictions mcp_demo_read --tenant t_demo --account u_demo --company c_demo --agent a_demo --installation i_demo
```

Supply the exact platform user and target IDs. Add `--revision <sha256>`
to require a known authorization revision or `--json` for machine output.
The CLI checks two uncached authenticated responses from the default platform
API. Missing or changed scope, session, revision or restrictions leave no
result. This snapshot only describes a restriction at read time. It grants
no access, accepts no package declarations and never contacts a tool server.

- **Config** lives in `~/.braavo/mcp.json` as `{ "<name>": { "command": "...", "args": [...], "env": ["NAME"] } }`. The command is always an **argument array** — never a joined string — so there is no shell-injection seam when the server is later spawned.
- **Environment:** the server gets the basic variables of your terminal (path, home folder, language, temporary files, proxy, certificates; the list under "Every employee" in [docs/worker-environment.md](docs/worker-environment.md)) and the ones you name with `--env NAME`. Only the name is stored, the value is read from the terminal at each start. A named variable that is not set is reported and the server is not started. A proxy address can hold a password; the server gets it as it stands.
- **Handshake:** `initialize` (protocolVersion `2024-11-05`, `clientInfo: { name: "braavo" }`) → `notifications/initialized` → `tools/list` | `tools/call`.
- **Timeout:** every request has a timeout (default **10s**, override with `--timeout <ms>`) so a wedged server can't hang the CLI.
- Each invocation opens a fresh stdio session. If the server disconnects, times out or returns a malformed response, the CLI exits with an error. Check the registered command and protocol, then reconnect with `braavo mcp tools <name>`.
- An interrupted tool call may already have taken effect. Check its outcome before repeating it. The CLI never automatically retries a call.
- The CLI discards server stderr and suppresses raw JSON-RPC error messages. Valid tool results, including tool-reported errors, remain visible. Shutdown applies only to the directly launched server. Descendants may remain running.
- A tool result with `isError: true` is printed through the molten error line and braavo exits non-zero.

#### Import an agent preset

Run `braavo setup --import-settings claude --dir ./settings-folder --yes` to save a local model preset in one step. Supply the folder containing the source file. The command works offline and leaves the source and current defaults unchanged. Use `--json` for the preset ID and saved fields.

| Tool | File | Read from the file |
| --- | --- | --- |
| `claude` | `settings.json` | exact Anthropic model ID and optional `effortLevel` |
| `codex` | `config.toml` | top-level `model` and optional `model_reasoning_effort` before any tables, simple scalar assignments only |
| `cursor` | `cli-config.json` | `selectedModel.modelId` and optional `reasoning_effort` parameter |
| `opencode` | `opencode.json` | exact `provider/model` identifier |

Only recognized model IDs and optional low, medium or high effort can be saved. For example, `claude-sonnet-5-5` and `gpt-5.4` are recognized. JSON must be plain JSON. Model aliases, credentials, custom endpoints, hooks, prompts and permissions are never copied. Source files are limited to 256 KiB.

Check the printed provider and model. To use that provider with your own Braavolabs key, explicitly run `braavo code "your task" --preset <id>`. Existing provider support and costs apply. A requested effort takes effect only on profiled models. Invalid presets fail without selecting another model.

#### Inspect local project formats

From the project root, run `braavo skills inspect --project-formats` (optionally with `--json`). This reads root `AGENTS.md` and `CLAUDE.md` and checks `SKILL.md` one directory below each of `.agents/skills`, `.claude/skills`, `.codex/skills` and `.braavo/skills`. It reports character counts and skill names. It leaves agent prompts, registrations and settings unchanged. No scripts, hooks or network requests are run.

The scan checks up to 128 entries per skill root. It skips links, registry-managed packages, invalid UTF-8 and files over 256 KiB. Review the returned relative paths before sharing them.

#### Preview requested access before import

Run `braavo skills catalog --import-from micro-app --dir <root>` to preview
a local `manifest.json` up to 256 KiB. Add `--json` for machine output.
Version 2 lists the declared permissions of each skill and plugin, connector
scopes and tools by agent. The identifiers are unverified. Empty lists mean
no requests were declared in that group. Version 1 reports unknown access
and is never upgraded. Invalid or unsafe bundles fail as a whole.
This read-only mode never saves a catalog, fetches packages, verifies
signatures, installs software or grants access.

With `BRAAVO_MCP_AUTHORITY_PREVIEW=1` (off by default) add `--company <id>
--agent <id> --installation <id>` to read the platform's shared policy for the
requested connector tools. The answer ends with one policy revision. Pass it
back as `--revision <sha256>` to require exactly that state: if the policy
changed or cannot be read, no restriction is shown and the exit code is 8.
A revision moves whenever the authority is issued again, also when the
restrictions stay the same. A tool without any readable authority is shown as
blocked and has no authority revision of its own.

#### External catalog inventory

Use `braavo skills catalog --import-from claude --dir <root> --yes` to save
names and optional numeric x.y.z versions from `.claude-plugin/marketplace.json`.
For `.agents/plugins/marketplace.json`, use `--import-from codex` with local plugin entries.
Read a saved snapshot with `braavo skills catalog --external <id>`. Both support `--json`.

This offline inventory accepts up to 500 distinct plugin names in the CLI skill
name format. Snapshots live under `~/.braavo/external-catalogs` and always carry
`external-unverified` trust. The ID hashes only the saved metadata. Import never
fetches sources, installs plugins, runs hooks or changes the trusted registry.

`braavo skills bring <name> --from claude|codex --dir <folder>` (off unless `BRAAVO_SKILL_IMPORT=1`) brings one skill of such
a folder: copied, scanned on this computer, shown and switched on only after your yes. Scripts, hooks, connections and
permission lines stay behind. See [A skill from another folder](docs/skill-import.md).

#### Community skills

```bash
# Community skills (search, info, install, update, recover) are switched off in this version;
# use your own skills with `braavo skills add-dir <path>`.
braavo skills search "weekly report"
braavo skills info weekly-report
braavo skills install weekly-report          # shows SKILL.md, files, trust and reports, then asks
braavo skills update                         # newer versions, with the SKILL.md diff, each confirmed
braavo skills report weekly-report --reason "asks for keys" --high
braavo skills check                          # fetch the revocation list now (switched off: only if one is installed)
braavo skills remove weekly-report --yes
```

- Packages come from the Braavolabs skill registry. Nothing is written unless the registry's ed25519 signature verifies with the key built into this CLI, the manifest names the skill and version you asked for, the bundle and every file match their signed SHA-256, and the version is not revoked.
- Installed skills go to `~/.braavo/skills/<name>/` with a `.braavo-skill.json` lock; a skill you wrote yourself is never overwritten. Scripts in a skill are listed, never run.
- While community skills are switched on, the daemon checks the signed revocation list a minute after it starts and then daily. A revoked skill is switched off at once (it disappears from every prompt), removed from your agents, and you get a notification; its files stay until you run `braavo skills remove`.

#### Your company as an MCP server

`braavo mcp serve` speaks MCP over stdio, so Claude Code, Codex, Cursor or any MCP client can use your local company: `company_panel`, `list_tasks`, `create_task` (optionally `run`), `run_task`, `get_task`, `ask_agent`, `read_page`, `list_skills`, `search_memory`, `read_memory`, `write_memory`, `list_companies`. Every tool is a call to the running daemon on loopback, so budgets and the agents' own models apply.

```bash
claude mcp add braavo -- braavo mcp serve      # Claude Code
codex mcp add braavo -- braavo mcp serve       # Codex
```

Five more tools can ask the desktop app for computer control. They are off; see [docs/computer-mcp-tools.md](docs/computer-mcp-tools.md).

> **Scope note (deliberately narrow).** This P-C4 slice ships `--repo` context, `fix`, and an MCP stdio client. **Sandbox/isolation parity** for spawned commands and MCP servers (containerized execution, filesystem/network confinement) is **not** in this CLI slice — it is deferred to the **desktop app, Phase D**. Until then, `fix --cmd` and MCP servers run with your own user's privileges; run only commands and servers you trust.

### models

List what's available for the serverless modes: local Ollama models plus which BYOK providers have a key stored.

```bash
braavo models
```

Shows the resolved Ollama host and its installed models (or a clear "not reachable" line if the daemon is down), followed by a per-provider row for `anthropic` / `openai` / `groq` showing whether a key is stored.

## Pipeline Commands

### whoami

```bash
braavo whoami
```

Shows your email, tenant name, and plan.

### runs / run

List recent runs; trigger a new one.

```bash
braavo runs                    # Show last 20 runs
braavo run pipeline_abc --yes   # Start a new run on pipeline_abc
braavo run pipeline_abc --yes --json
braavo watch run_xyz --json    # Wait for a terminal state
braavo stop run_xyz --yes      # Request pipeline cancellation
```

`watch` exits 0 for `COMPLETED` and 1 for `FAILED`, `CANCELLED`, or legacy `STOPPED`. Ctrl-C exits 130 and stops the local watch; use `stop --yes` to cancel the run on the server. Polling stays with the account and API that started the wait.

With `BRAAVO_MEMORY_ASK=1` (off by default) `run` asks in a terminal whether the new run may remember something, when the server names a question for it. `a1` allows the first thing once: one entry, for five minutes. `r1` takes that back, Enter looks again, `q` closes. Any other word is no answer, `--yes` never answers it, and closing it does not stop the run. `braavo run-memory <runId>` asks again later. With `--json` or without a terminal nobody is asked, and nothing is kept.

### stop-all

The server's Stop: it lasts until it is released. Only administrators can set or release it, and the server decides. While the feature is switched off on the server, the command says that the server does not offer it. For a company or an agent the server answers with the same status (404) when it does not know the id, so the command then names both reasons.

```bash
braavo stop-all                                    # What is stopped, by whom, since when
braavo stop-all team --yes                         # Every company of the team
braavo stop-all company cmp_1 --reason "x" --yes   # One company
braavo stop-all agent agt_1 --yes                  # Every run that can use this agent
braavo stop-all release company cmp_1 --yes
```

Runs in scope are cancelled, running work ends at its next check, and nothing new starts there. The scope stands right after the command, options after it. Exit 1 means the stop is on but some runs could not be cancelled. `braavo company stop` is a different thing: it stops the agents on this computer.

### steer

Send a real-time message to a live agent.

```bash
braavo steer run_xyz "Try the retrieval-augmented approach"
```

Agent picks it up on its next turn loop.

### handoffs / handoff / continue

Cross-provider handoff (e.g., from cloud to self-hosted Ollama).

```bash
braavo handoffs              # Show all handoffs (claims & history)
braavo handoffs --open       # Show only OPEN handoffs waiting to be claimed

braavo handoff run_xyz       # Freeze run_xyz and open a handoff
braavo handoff run_xyz --reason "Need local GPU inference"

# Then, from another terminal (or machine):
braavo continue run_xyz --provider OLLAMA --model llama2:70b
braavo continue run_xyz --provider OLLAMA --model llama2:70b --base-url http://localhost:11434
```

Handoff flow:
1. `handoff` freezes the run at the next turn boundary and opens a claim slot.
2. `continue` claims that slot, resuming on the new provider/model. An explicit `CHECKPOINT_PENDING` response (or the current server's exact checkpoint-not-frozen message) retries up to five attempts. Other conflicts stop immediately. Authentication, not-found, and API failures retain their documented exit codes; an invalid success response asks you to inspect the run before retrying.

### connections

List external provider connections (API keys, base URLs, etc.).

```bash
braavo connections
```

Shows status, platform (e.g., "OLLAMA", "OPENAI"), label, and base URL.

## Configuration

### Environment Variables

- `BRAAVO_API_URL` — Override the API base (default: `https://braavolabs.com/api/v1`, or from `~/.braavo/config.json`)
- `BRAAVO_KEY` — Provide an API key via env (for `braavo keys add`; if not set, you'll be prompted)
- `OLLAMA_HOST` — Override the local Ollama daemon base for `local` / `fix --via local` / `models` (default `http://localhost:11434`)
- `NO_COLOR` / `BRAAVO_NO_COLOR` — Disable ANSI colors and spinners

### Config Files

- **config:** `~/.braavo/config.json` — API URL, JWT token, refresh token
- **keys:** `~/.braavo/keys-index.json` (macOS) or `~/.braavo/keys.json` (other platforms)
- **mcp:** `~/.braavo/mcp.json` — registered MCP servers

`braavo` supports `--api <url>` at login time to point to a self-hosted instance.

## Non-Interactive Mode (TTY-less)

`braavo` detects whether stdin/stdout are a terminal. In non-interactive environments (e.g., CI, cron, scripts):

- `prompt()` calls (e.g., "Email: ", password input) **will fail** — pass credentials via flags or env:
  ```bash
  braavo login --token "eyJ..." --api https://your.api/v1
  ```

- Output formatting adapts: no ANSI colors/spinners in pipe/file contexts (auto-detected via `isTTY`).

- Errors exit with code 1; success is silent or exits 0.

## Output Examples (Plain Text)

### braavo ask

```
── claude ──
OAuth 2.0 is an open standard for authorization that allows users to grant
third-party applications access to protected resources without sharing their
passwords. The flow involves redirecting users to an authorization server,
where they approve the scope of access requested. The server then issues tokens
that the application can use to access resources on behalf of the user.

── gpt-6-sol ──
OAuth 2.0 is an authorization protocol used for secure delegated access. Key
components include an authorization server (provider), resource server, client
application, and resource owner. The authorization code grant type is the most
common flow for web applications.

── synthesis ──
OAuth 2.0 enables delegated authorization through token-based access. Users
authenticate once and grant applications permission to access specific resources,
balancing security with convenience.

≈ saved $0.0042 · 1,847 tokens
```

### braavo cascade

```
Rust's ownership model ensures memory safety at compile time. Each value has a
single owner; when it goes out of scope, memory is automatically freed. You can
borrow values immutably (multiple readers) or mutably (single writer), enforced
by the borrow checker.

claude-opus/claude-opus-5-5 · tier=4 · confidence=97% · no escalation · $0.0156
```

### braavo savings

```
period               7 days
actual               $3.47
baseline             $12.14
saved                $8.67 (71%)
saved tokens         34,582
── breakdown ──
cheap routing        $5.22
cache                $2.18
retrieval            $1.27
```

### braavo runs

Use `braavo runs --execution-host <runId> [--json]` for a fresh location
lookup. Only an explicit server claim for a running job returns `server`.
`computer` needs the server's live assignment for the step that is running.
Missing, unrecognized or unavailable evidence returns `unknown`. A denied
request exits with an error. This lookup never starts a job or identifies
a device. It cannot determine whether a computer should stay awake.
The list says "on the server" or "on your computer" after a running job when
the server sends it, and nothing otherwise.

Use `braavo runs --receipts <runId> [--json]` to see what a run's receipts
cover and whether they match its recorded cost, per agent and per model. The
amounts are the server's own. A server that sends no receipts for the run is
said so; nothing is estimated. This lookup is read only.

```
COMPLETED     run_abc123def456  pipeline_web_scraper
PENDING       run_xyz789uv      pipeline_email_summarize
IN_PROGRESS   run_qwe456rty     pipeline_rag_indexer
```

### braavo handoffs

```
CLAIMED       h_789abc  run=run_uvw  from=claude→OLLAMA    Needed local GPU inference
OPEN          h_456def  run=run_xyz  from=gpt4             Escalation required
```

## Troubleshooting

**"Not logged in. Run: braavo login"**
- No valid token in `~/.braavo/config.json`
- Use `braavo login --token "..."` or `braavo login --email ... --password ...`

**"API 401: Unauthorized"**
- Token expired; if a refresh token is stored, the CLI retries automatically
- If both tokens are invalid, re-login

**"No company. Run: braavo use <companyId>"**
- No default company set; either:
  - `braavo use <id>` once, or
  - Pass `--company <id>` to each `ask`/`cascade` command

**Keys show as "(missing)" in braavo keys list (macOS)**
- The keychain entry was deleted out-of-band (e.g., Keychain Access.app)
- Re-add: `braavo keys add <provider> --key "..."`

**"Stored in ~/.braavo/keys.json (chmod 600) — no OS keychain on this platform"**
- You're not on macOS; keys are stored in plaintext with restricted permissions
- This is expected. Keep the file secure and back up carefully.

**Cannot write to ~/.braavo/**
- Ensure the directory exists and you have write permissions
- `braavo` auto-creates the directory on first login

## Development

### Build

```bash
pnpm build
```

Compiles TypeScript to `dist/` (single bin at `dist/braavo.js`).

### Test

```bash
pnpm test
```

Runs unit tests (vitest) for arg parsing, key storage, rendering, and client logic.

### Type Check

```bash
npm run lint
# or:
./node_modules/.bin/tsc --noEmit
```

## Notes

- `braavo` is a single CLI covering two families of work: the multi-model **council** (ask/cascade/savings, BYOK keys, serverless local/direct, spawn, fix, MCP) and **pipeline** ops (runs, steering, handoffs, connections).
- Config lives under `~/.braavo/`. The internal source directory is `src/forge/` — an implementation detail, not a product name.
- Runtime dependencies and what each one is for: see [Runtime dependencies](#runtime-dependencies).
- Transparent token refresh on 401 (single retry) mirrors web/mobile behavior.
- Self-host support: pass `--api <url>` at login time.

## License

Proprietary (Braavolabs).
