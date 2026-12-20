# spawn run and turn identity (MOB-07, BRA-231)

Founder decision 2026-12-20: use the external program's **officially exposed** session/turn id where one exists; where it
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

Private (0600, directory 0700) under `~/.braavo/spawn-runs/`: `<runId>.jsonl` (one operation per line: launch, steer, stop, report, exit; outcome, target, turn, source) and `<runId>.json` (current snapshot). Best effort: a full disk never ends the session.

## Control channel

Each run serves a same-user unix socket (`<runId>.sock`, named pipe on Windows). The child gets `BRAAVO_RUN_ID` and `BRAAVO_RUN_CONTROL`, so a hook can send `{"op":"report","runId":...,"kind":"session","id":...,"source":"claude-hook-session_id"}`. `runSpawnRunsCommand` implements `runs`, `stop <runId> [--turn <id>]`, `steer <runId> [--turn <id>] <text>`.

## Trust and limits

- The control socket is owner-only (0600 in a 0700 directory); the child receives its address, so the program and anything it starts can report ids for, stop or steer its OWN run, never another run. A reported provider id is the program's own claim with the source it names, not cryptographic proof. On Windows the named pipe relies on the default pipe ACL (not verified).
- One request per connection, 16 KiB line cap, 5 s idle timeout, 8 connections.
- A stdin write not confirmed within 3 s is recorded `write_failed` ("may still be written later, not retried") and opens no turn; more than 8 steers waiting behind it are refused `refused_busy`. A late write cannot be cancelled: pass `--turn` so a late line is not meant for newer work.
- A targetless command is checked when its place in the per-run queue comes and binds to the turn current then.
- Records are not pruned and a braavo killed by SIGKILL leaves its run shown as `running` (no liveness check yet).

## Not done here

- `braavo spawn runs|stop|steer` dispatch in `src/braavo.ts` (KOD-10 held the file): three lines calling `runSpawnRunsCommand`, and `makeSpawnBridgeHandlers(..., turns)` plus `turns`/`runsDir` options in the `--bridge` branch.
- Relay v2 (turn id and command id on phone commands, durable queue, receipts) is a platform contract that is not on main; phone Stop/steer stay implicit-current.
- Codex app-server adapter (official turn ids) and a shipped Claude hook installer.
- Device-level H check on a real vendor program (needs the user's own login).
