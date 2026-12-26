# spawn run and turn identity (MOB-07, BRA-231)

The rule: use the external program's **officially exposed** session/turn id where one exists; where it
does not, braavo wraps the turn and mints the id itself, with an operation record. A provider id is never made up: it is
stored only when the program (or its documented hook) reports it, verbatim, with its source.

## Id source per program

| program | provider session id | provider turn id | what braavo mints |
|---|---|---|---|
| claude | hook payload `session_id` (`claude-hook-session_id`), reported by a hook | none exposed | run id, every turn id |
| codex | `thread_id` of `exec --json` `thread.started`, app-server `threadId` | app-server `Turn.id` (`codex-app-server-turn-id`; `turn/steer` takes `expectedTurnId`, `turn/interrupt` takes `threadId`+`turnId`) | run id; turn ids until an app-server adapter reports the official ones |
| anything else | none | none | run id, every turn id |

Checked locally on 2026-12-20: Codex app-server JSON schema (codex-cli 0.169.0: `Turn.id`, `TurnInterruptParams`,
`TurnSteerParams.expectedTurnId`); `claude --session-id <uuid>` exists (Claude Code 2.1.337). The Claude hook field
`session_id` is from the hooks documentation and was not run here. Policy lives in `PROGRAM_ID_POLICY` (`spawn-turns.ts`).

## Model

- **Run**: one `braavo spawn --bridge` process group, id `run_<16 hex>`, fixed for its life.
- **Turn**: turn 1 is the launch; each steer line written to the program's stdin opens a new wrapper turn and marks the previous one `superseded`. A reported official turn id is attached to the current turn (its id source becomes the provider's); a different reported id opens a new turn.
- `written` is not `applied`: a successful pipe write cannot show which turn consumed a line. The record says so.
- **Stop / steer name the run** (and optionally the turn they were meant for). Another run, an ended run, or a turn that is no longer current is refused (`refused_stale_run`, `refused_not_running`, `refused_stale_turn`) and recorded; nothing is written or signalled. Commands without a target (the legacy relay carries none) bind to the current run and turn at receipt and are recorded `implicit-current`.
- Message text is never stored, only its length.

## Operation record

Private (0600, directory 0700) under `~/.braavo/spawn-runs/`: `<runId>.jsonl` (one operation per line: launch, queue, steer, stop, report, exit; outcome, target, turn, source) and `<runId>.json` (current snapshot). Best effort: a full disk never ends the session.

## Control channel

Each run serves a same-user unix socket (`<runId>.sock`, named pipe on Windows). The child gets `BRAAVO_RUN_ID` and `BRAAVO_RUN_CONTROL`, so a hook can send `{"op":"report","runId":...,"kind":"session","id":...,"source":"claude-hook-session_id"}`. `runSpawnRunsCommand` implements `runs`, `stop <runId> [--turn <id>]`, `steer <runId> [--turn <id>] [--queue] <text>`, `queue <runId>`.

## Trust and limits

- The control socket is owner-only (0600 in a 0700 directory); the child receives its address, so the program and anything it starts can report ids for, stop or steer its OWN run, never another run. A reported provider id is the program's own claim with the source it names, not cryptographic proof. On Windows the named pipe relies on the default pipe ACL (not verified).
- One request per connection, 16 KiB line cap, 5 s idle timeout, 8 connections.
- A stdin write not confirmed within 3 s is recorded `write_failed` ("may still be written later, not retried") and opens no turn; more than 8 steers waiting behind it are refused `refused_busy`. A late write cannot be cancelled: pass `--turn` so a late line is not meant for newer work.
- A line from a phone of a sealed session that had to wait in this queue is written only when its phone is still paired and allowed at that moment: the computer reads the phones again (no answer within 3 s counts as no, also for the phone lines waiting behind it, so the wait does not add up; a Stop or the end of the run ends the question) and then checks the run once more, because a Stop can arrive meanwhile. Otherwise it is recorded `refused_phone` and not written; the record is the only place that says so. A line that did not wait was checked when it was accepted and asks nothing. Work that is already running goes on when a phone is removed; Stop ends it.
- A targetless command is checked when its place in the per-run queue comes and binds to the turn current then.
- Stale runs and pruning: see the section below (a braavo killed by SIGKILL is found and marked `lost`; old ended records are pruned).

## Instruction queue bound to a turn (SOH-04, BRA-525)

`braavo spawn steer <runId> --queue [--turn <turnId>] <message>` (control request `bindAtReceipt: true`) binds the instruction to the turn that is current when it is **received**. Records, all in the same private operation record and none holding message text:

1. `queue` / `queued` (the durable receipt; its `opId` is the `instructionId`): accepted and bound to turn T, not yet written.
2. later `steer` with the same `instructionId`: `written` (opens a new wrapper turn; still not "applied"), `refused_expired` (T was no longer current when the instruction reached the head of the queue; nothing is written and it is never retargeted to newer work), `refused_not_running` (run ended; written at once by `exit`, so a process that ends before the queue drains still leaves a final record), `refused_invalid`, `refused_redacted`, `refused_settings`, `refused_not_steerable`, `refused_program` (the driver or the program rejected it, see relay v2 below) or `write_failed`.

The control answer to `steer --queue` is the `queued` receipt (with its `instructionId`), sent before delivery finishes; read the final state with `braavo spawn queue <runId>`. Because every delivered instruction opens a new turn, only ONE instruction can be written for a given turn: a second one bound to the same turn expires (never retargeted). Options go before the message (`steer <runId> [--turn id] [--queue] <message>`).

An explicit `--turn` that is not current at receipt is refused (`refused_stale_turn`) with no queued receipt. The queue is bounded: 8 including the one being written, then `refused_busy`. `braavo spawn queue <runId>` lists each instruction with its bound turn and state (`pending` means no final record yet, or the braavo process died before writing one). Without `--queue` the old behaviour is unchanged (targetless commands bind at delivery).

`braavo spawn runs|stop|steer|queue` is dispatched from `braavo.ts`, and `spawn --bridge` creates the run record and passes it to the handlers and the spawner.

Not covered: the instruction text is held in memory only (a queue that survives a braavo restart would have to store text; the child process is gone then anyway). The phone's commands carry a turn id only with relay v2 (below).

## Official ids from Codex and Claude Code (MOB-07 b, BRA-231)

- **Codex app-server** (`src/forge/spawn-codex-adapter.ts`): only when the run is `braavo spawn --bridge codex app-server ...` (first argument `app-server`; plain `codex exec` prints model text on stdout, which never counts), braavo reads a COPY of stdout (the terminal and the relay mirror are unchanged) and adopts `thread/started` `params.thread.id`, `turn/started` `params.threadId` and `params.turn.id`, and the `thread` / `turn` ids in responses to `thread/start` / `turn/start`, with sources `codex-app-server-thread-id` and `codex-app-server-turn-id` (field names checked against `codex app-server generate-json-schema`, codex-cli 0.169.0). Only ids are kept, never text; a line that is not that shape or carries an id outside `[A-Za-z0-9._:-]{1,128}` is ignored; the run keeps to the FIRST thread it sees (turns and thread ids of another thread are ignored) and each Turn id is reported once; a new Turn id of that thread opens a new turn. A Turn id is adopted only when its own message names the thread (a `turn/start` response that names none is ignored; the turn's `turn/started` notification carries it). Limits: the run locks to the first thread id seen, so a foreign thread's line arriving before the run's own thread would lock the wrong one (not seen in the normal `thread/start` flow), and a second `thread/start` on the same app-server is not followed. The policy still decides: another program cannot report these sources. Any other `codex` run adopts nothing and braavo keeps minting.
- **Claude Code hook**, opt-in: `braavo spawn hook claude install|uninstall|status [--settings <file>]` (default `$CLAUDE_CONFIG_DIR/settings.json` when set, else `~/.claude/settings.json`) adds or removes one `SessionStart` command hook, `braavo spawn hook-report`. Inside a `spawn --bridge` run (the child has `BRAAVO_RUN_ID` and `BRAAVO_RUN_CONTROL`) the hook reports the payload's `session_id` with source `claude-hook-session_id`; elsewhere it does nothing, prints nothing and always exits 0. Claude Code exposes no turn id, so turns stay minted. The settings file is the user's: non-JSON or oddly shaped content (`hooks` or `SessionStart` of the wrong type) is refused and left byte for byte unchanged, other keys and hooks are kept, a symlinked file is written through, the mode is kept, uninstall removes only the entry this installer wrote. The read-modify-write is not locked against another program editing the file at the same moment.

## Stale runs and pruning (MOB-07 b)

- `braavo spawn runs`, `stop`, `steer` and `prune` first look at every run recorded as running or stopping: if its control socket refuses or is gone, the braavo that owned it was killed (SIGKILL cannot be caught). The run is rewritten as `ended`, `lost: true`, `exitCode: null`, its open turn `aborted`, an `exit` line says so, the stale socket is removed, and `runs` prints `lost=true`. A slow answer is not proof: only a refused or missing socket counts. A run with no control address yet gets 30 s and counts as lost only if its program's pid is gone too. The control address is always derived from the run id, never taken from the record file. The program itself (the vendor CLI) may still be running after a lost braavo; this is not checked.
- Pruning: `braavo spawn prune [--days <n>]` and, in passing, every `spawn --bridge` start remove ENDED runs (snapshot, operation record, leftover socket and temp file) older than 14 days (default; `--days`) and any beyond the newest 200 ended runs (counted over all records, not one page). A running run, the run being started, unreadable snapshots, other files and links are never removed.

## Relay commands v2, computer side (MOB-07, BRA-231)

OFF by default; only `BRAAVO_RELAY_RECEIPTS=1` turns it on. Off: no new event is posted, `commandId` / `turnId` are dropped and nothing below happens (the local operation record uses the same words for a refused line in both cases). The platform and the phone have their own switches.

- Events (ids only): `turn` after registration and whenever the current turn changes (`null`: none open, or the run ended; posted one at a time, latest value wins); `command-receipt` with `written`, `signalled`, `refused_stale_turn`, `refused_not_running`, `refused_busy`, `refused_invalid` (not one plain line), `refused_redacted` (the relay blanked a part of the text, for example a run of 32 or more letters and digits), `refused_settings` (codex did not confirm the restricted settings), `refused_not_steerable` (the running turn takes no message), `refused_program` (the program answered with an error), `refused_not_taken` (this computer could not take the message, for example because its id could not be kept; it certainly was not run) or `write_failed` (not known: it may have run). The platform must know a word before a computer sends it: release the platform first. Best effort; at the end of a run braavo waits at most 2 s for posts still on their way.
- A `steer` with `turnId` is delivered only while that turn is current. A `steer` with a malformed `commandId` or `turnId` is ignored; a Stop is never refused for them.
- The daemon chat (docs/DAEMON-CHAT.md §4) follows the same rules. In a sealed session (`BRAAVO_SEALED_RELAY=1`) turns and receipts travel sealed and in one size, the computer also answers for messages it drops after opening them (`refused_expired` after 10 minutes, measured by the server's own time; `refused_not_running` when a Stop came between; `refused_not_taken` when the phones cannot be read), and the channel stays open for up to 10 s after the end so that the receipt of the Stop gets out.
- After a Stop the phone is told what a Stop cannot undo: work in progress may be half done, and what it changed stays. braavo does not see inside the vendor program, so it cannot name the tool that was running; that is in the output of the session.
- A `commandId` is executed once; a repeat gets the stored receipt again. A Stop counts as a repeat only of an earlier Stop, never of a steer with the same id. The last 500 ids are remembered, for the life of the braavo process.

### braavo as the `codex app-server` client

With the switch on, `braavo spawn --bridge codex app-server` (stdio only; not its subcommands, not `--listen` with another transport) is driven by braavo: `initialize`, `initialized`, `thread/start`. A steer is `turn/steer` with the official `threadId` and `expectedTurnId` while a turn is active, else `turn/start`; a Stop sends `turn/interrupt` for the active turn without waiting and then ends the process group as before. A bare text line never enters the JSON-RPC stream. Shapes are from `codex app-server generate-json-schema` (codex-cli 0.169.0).

- Thread settings: `sandbox: read-only`, `approvalPolicy: untrusted` (only codex's own known-safe read commands run without asking; `never` would run any command in the sandbox unasked), `approvalsReviewer: user` (no automatic reviewer). Consequence: the agent cannot change files. The answer to `thread/start` must confirm all three; if one differs or is missing, every instruction is refused and stderr names it.
- braavo has no approval gate: command and file approvals are answered `decline` (legacy `{denied: {rejection}}`), a permissions request grants nothing, an elicitation is declined, every other request of the server gets a JSON-RPC error. Never an approval.
- A `turn/steer` the server refuses is never retried as a new turn (`refused_stale_turn` if the turn is gone, `refused_not_steerable` if it takes no message, else `refused_program`). One deadline of 2.5 s covers the whole delivery; after it: `write_failed`. A turn that starts later is still recorded, and until that start is answered a new one is `refused_busy`. A slow program start has no limit: instructions work once it has answered.
- `turn/completed` closes the turn: the run then has no current turn until the next one, so a command naming the finished turn is stale, and `steer --queue` answers `refused_not_running` while idle.
- The terminal and the relay mirror still show the server's raw output, as before. braavo keeps ids only.

## Not done here

- A durable instruction queue and command memory across a braavo restart.
- Device-level H check on a real vendor program (needs the user's own login): the app-server client, the Codex adapter and the Claude hook are tested against fake programs and the checked schema only. Whether a real codex accepts these settings, the answers to its requests and `turn/interrupt` is not verified.
