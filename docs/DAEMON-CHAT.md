# Daemon chat contract (v1)

Plan items 1.2 (CLI), 1.3 (desktop) and 1.4 (mobile) share one chat engine: the local
daemon (`braavo daemon run`). It owns conversations in `~/.braavo/braavo.db` (SQLite,
FTS5 search) and calls the user's own provider key or local model (K3). Surfaces never
call a provider for daemon chat themselves and never see a key.

Design reference: platform `docs/ai-company/TASARIM.tr.md` §4.3, §9 (branch
`design/ai-company-local`).

## 1. Finding and calling the daemon (CLI, desktop)

- `~/.braavo/daemon/state.json` → `{ pid, port, startedAt, version }` (written when the API listens).
- `~/.braavo/daemon/token` → bearer token (0600). Read it at call time; never copy it into
  localStorage, logs or another file.
- Requests: `http://127.0.0.1:<port>/v1/...`, header `Authorization: Bearer <token>`.
- The daemon **refuses any request carrying an `Origin` header** and any `Host` other than
  `127.0.0.1`/`localhost`. A browser or webview `fetch` therefore cannot reach it: the
  desktop app calls it from the Rust side (Tauri command) and forwards results to the
  webview.
- Errors: JSON `{ "error": string, "code"?: string }` with an HTTP status.

## 2. Endpoints

| Method and path | Body | Response |
|---|---|---|
| `GET /v1/models` | — | `{ providers: [{ id, hasKey, local }], local: { OLLAMA?: string[], LMSTUDIO?: string[] }, suggestions: { strong, mid, light, analysis } }` where each suggestion is `@braavo/core` `ModelSuggestion`. Never key values. |
| `GET /v1/conversations?limit=50&before=<updatedAt>` | — | `{ conversations: Conversation[] }`, newest first |
| `POST /v1/conversations` | `{ title?, provider, model, effort? }` | `201 { conversation }` |
| `GET /v1/conversations/:id` | — | `{ conversation, messages: Message[] }` |
| `PATCH /v1/conversations/:id` | `{ title?, provider?, model?, effort? }` | `{ conversation }` |
| `DELETE /v1/conversations/:id` | — | `204` |
| `POST /v1/conversations/:id/messages` | `{ content }` (≤ 100 000 chars) | `text/event-stream`, see §3 |
| `POST /v1/conversations/:id/abort` | — | `{ aborted: boolean }` |
| `POST /v1/conversations/import` | `{ source, conversations: ImportConversation[] }` | `{ imported, skipped, ids }` |
| `GET /v1/conversations/:id/export?format=md\|json` | — | Markdown (default) or JSON file body with `Content-Disposition` |
| `GET /v1/templates` | — | `{ templates: [{ id, names {en,tr}, role, domain, reportsTo, tier, effort, routines[{key, names, rrule, preflight}] }] }` |
| `GET /v1/search?q=&limit=20` | — | `{ results: [{ messageId, conversationId, role, snippet, at }] }` |

```ts
type Conversation = {
  id: string; title: string; provider: string | null; model: string | null; effort: string | null;
  companyId: string | null; agentId: string | null; source: string | null;
  createdAt: string; updatedAt: string; messageCount: number; lastMessage: string | null; // ≤ 200 chars
};
type Message = { id: string; role: "user" | "assistant"; content: string; at: string; stopReason?: string | null };
type ImportConversation = {
  externalId: string;            // stable id from the source (e.g. desktop session id)
  title?: string; provider?: string; model?: string; createdAt?: string;
  messages: { role: "user" | "assistant"; content: string; at?: string }[];
};
```

- `effort` is one of `none | low | medium | high | max`; the daemon maps it per model with the
  `@braavo/core` effort profiles and drops it for unprofiled models.
- Import is idempotent on `(source, externalId)`: re-sending the same conversation is
  `skipped`, never duplicated. Clear the source copy only after a successful response.
  `ids` follows the request order and includes skipped conversations. The import body may
  be up to 16 MiB (other requests: 256 KiB); only `user` and `assistant` messages are kept.
- `GET /v1/events` (existing SSE stream) also carries
  `conversation.changed { conversationId }` whenever a conversation is created, renamed,
  deleted or gets a message, so other open surfaces can refresh.

## 3. Streaming a turn

`POST /v1/conversations/:id/messages` stores the user message first, then streams:

```
event: message    data: {"id":"ms_…","role":"user"}
event: delta      data: {"text":"…"}            (repeated)
event: reasoning  data: {"text":"…"}            (optional, repeated; not stored)
event: usage      data: {"inputTokens":n,"outputTokens":n}
event: done       data: {"messageId":"ms_…","stopReason":"end_turn|max_tokens|refusal|other|aborted"}
event: error      data: {"error":"…","code":"missing-key|model-required|provider|busy"}
```

- The model sees the whole conversation (all stored user and assistant messages).
- One turn per conversation at a time: a second send while streaming is `409 { code: "busy" }`.
- No key for the conversation's provider: `400 { code: "missing-key", error: "no anthropic key; run: braavo keys add anthropic" }` before any stream starts.
- Client disconnect or `POST …/abort` stops the provider call. Partial text is kept as the
  assistant message with `stopReason: "aborted"`.
- Provider errors arrive as `event: error` with the key value redacted. The partial answer
  is kept as above.
- Every turn records a cost event (tokens) on the daemon side.

## 4. Mobile over the relay (1.4)

The phone never connects to the daemon directly. With `braavo daemon run --relay` (or a
LaunchAgent installed with `--relay`), the daemon registers **one relay session** with the
existing cloud relay. The relay protocol is unchanged, so no platform deploy is needed (receipts, below, are the exception).

- Registration: `{ surface: "cli", label: "Braavo chat · <hostname>" }`. `surface` is exactly
  `desktop` or `cli` (the relay rejects anything else, `web` included). A mobile client
  recognises a daemon chat session by the label prefix `Braavo chat`.
- **Session reuse (BRA-095):** the daemon keeps its relay session id and the last delivered phone
  command in `relay-session.json` next to its state (owner-only, tied to the API it registered with).
  After a **crash or kill -9** (for example a LaunchAgent restart) it resumes that session instead of
  registering a new one, and asks the relay only for commands after the saved one, so handled
  commands (`/run`, `/pause`, steers) never run twice. A **clean stop** (`SIGTERM`/`SIGINT`, also
  `braavo daemon stop` then `start`) posts `status: ended` and forgets the id: the next start registers
  a new session. This keeps the relay's 50 sessions per account from filling up with orphans.
  - If the relay no longer knows the session (`404`: relay restart or eviction) or has ended it (`done`,
    e.g. after a phone `kill`), the daemon registers a new session, stores it, re-subscribes and sends a
    fresh panel snapshot. At most one registration per 30 s; a failed registration retries after 30 s,
    doubling up to 300 s.
  - Auth errors (401/403 that a token refresh does not fix) keep the session: the daemon re-subscribes
    after 30 s, doubling up to 300 s, and never registers for them. Transient failures (timeouts, 5xx)
    are retried by the stream itself.
  - The decision table is the `daemonSession` section of the shared contract vectors (`@braavo/core`
    `vectors/relay-contract.json`; the CLI keeps a copy under `src/forge/__tests__/fixtures/`).
- Phone → daemon: `steer { message }` (≤ 4000 chars) is one user turn in the session's
  current conversation (`source: "relay"`). Commands typed as the whole message:
  - `/new` starts a new conversation;
  - `/model PROVIDER/model` switches the current conversation's model.
- Company commands, also typed as the whole message, answer with text and never call a model:
  - `/company` shows the panel as text (org tree with provider/model · effort · status, routines);
  - `/findings [role]` shows the latest findings memory;
  - `/run <routine name>` runs a routine now: `running` when it starts, its result and `idle` when it ends;
  - `/pause <agent>` and `/resume <agent>` change an agent's state (name, role or id).
- `BRAAVO_PHONE_CODE=1` (off by default): `/code` lists the projects this computer allows, `/code <project> <task>`
  starts a coding job in one of them, and `kill` ends it too (`docs/phone-code.md`).
- `kill` aborts the in-flight turn and every routine started with `/run` in this chat. It never stops a scheduled
  routine, and the daemon and its relay session keep running. For a routine the answer says stopped, stopped before the end
  with what was already saved (memory consolidation), not stopped (it had
  already ended, or nothing started from this chat is running) or, when it has not ended after 10 seconds, that this is
  not known yet; the routine's own result then follows. `approve`/`reject` answer the mirrored approval of a CLI employee.
- A question of a CLI employee that did not reach the relay (no answer, a busy or broken relay, a sign-in to renew) is sent
  again after 5 seconds, then after twice as long each time, at most 5 minutes, until it arrives, is answered or the session
  ends. It keeps its id and its text. When only the relay's answer was lost, the phone lists the question twice; both are the
  same question and one answer closes it. The card for a phone linked with `BRAAVO_PAIRING_OWNER=1` is sent once only.
- Daemon → phone, per turn:
  1. `status { state: "running" }`.
  2. `output { textB64 }`: base64 UTF-8 chunks of the answer as it streams (batched
     roughly every 250 ms). Concatenate them in `seq` order to render the answer live.
  3. `agent-turn { summary }`: the final answer (cut to 4000 chars). This closes the
     bubble. On failure the summary starts with `error:`.
  4. `status { state: "idle" }`.
- **Receipts (relay commands v2, OFF; `BRAAVO_RELAY_RECEIPTS=1`, kept by the LaunchAgent that was installed with it).** The
  same contract as `spawn --bridge` (docs/spawn-turns.md). `turn` names the message being answered (`chat-<uuid>`) and is `null`
  after it. `command-receipt` for a message: `written` once it is stored in the conversation, `refused_busy`,
  `refused_stale_turn`, `refused_program` (no usable model, or the chat refused it), `refused_not_running` (stopped before it was
  taken), `refused_not_taken` (this computer could not keep it, so it certainly did not run) or `write_failed` (not known: it
  may have run). For a Stop: `signalled` at once, or `refused_not_running`; what became of a routine
  follows as an answer, as above. `relay-commands.json` next to the state keeps ids and outcomes of the last 250 commands,
  never a text: after a crash a message whose end is not known is told as `write_failed` and is not run again. A message whose id cannot be kept (disk full) is not taken and gets `refused_not_taken` at once; a Stop is always taken.
- **A Stop during a model call** aborts the call to the provider. It then sends no usage, although it may bill what it had
  worked on, so the call is counted at its worst case (docs/spend-holds.md), a local model at nothing. A Stop
  that arrives before the request was handed over sends nothing and books nothing; in doubt the call is booked. This does not
  depend on a switch.
- Both the daemon and the relay server redact secrets in event text. What the phone shows
  can therefore differ from the stored answer where a secret-looking string was masked.
- **Panel snapshot (opt-in):** after company changes (at most every 10 s) and at start, the daemon
  posts a `panel-snapshot` event: company name; agents with id, name, role, managerId, model
  (`PROVIDER/model`, or null while setup is needed), effort, status, runs this month; routines
  with name, agentId, nextFireAt, lastOutcome; month token totals. It never carries prompts or
  transcripts. A companion receives it only when it polls/streams with `include=panel-snapshot`
  (relay server from platform `feat/relay-snapshot`); a relay without the type refuses the post,
  which the daemon ignores.
- The default model for a new relay conversation is the `mid` suggestion from
  `GET /v1/models`; with no usable model the turn answers `error: setup required …`.

## 5. Not in v1

Tools and the agent loop inside chat, attachments, per-model USD pricing, multi-device
conflict handling beyond `conversation.changed`, and Linux service install.
