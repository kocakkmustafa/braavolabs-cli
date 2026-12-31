# Paid calls are reserved before they leave (KOD-10, KOD-11)

A paid call has no cost before it ends. Calls side by side would each see the same
free budget. Two reservations close that gap: one inside the daemon, always on, and
one on the platform, off by default.

Local models are free and are never reserved. A "cloud" model behind Ollama or
LM Studio is billed upstream and counts as paid.

## Inside one daemon (always on)

Every paid call of a company (goal, task, routine, chat) is counted at its worst
case while it runs, until its cost row is written. The list is in memory: one daemon
owns the store, and a restart ends every call.

- A **goal** call that does not fit next to the running calls is not sent. The goal
  waits, as with every other budget stop. A running call without a known price stops
  a goal that has a budget, because the room left is not known.
- **Routines, tasks and chats** behave as before, unless the switch below is on.

Worst case: one token per UTF-8 byte of everything sent (system text, memory,
skills, pages, results), 64 tokens per message, 1,024 fixed, and the full output
limit. The same bound is charged when a goal call may have been billed without a
count, and it is the hold of a `braavo code --budget` call. A chat or routine call that a
Stop cut before the provider sent its usage is charged the same bound.

## On the platform (`BRAAVO_SPEND_HOLDS=1`, off by default)

The switch is read by the CLI and the daemon. The platform side is
`POST /api/v1/spend/session-holds` with its own switch there. With both on,
every paid call of `braavo code` (coder and `--review-model`) and of the daemon is
reserved against the tenant and company budget before it is sent. A second computer,
or an agent run on the platform, then sees that money as taken.

`braavo daemon install` writes the switch into the LaunchAgent when it is set during the
install; an agent installed before keeps what it had until it is installed again.

Sent: a call id, a session id, provider, model, byte count, message count and
output limit. Never sent: text, a key or an amount. With `BRAAVO_USAGE_REPORTS=1`
the reservation and the usage report carry the same call id, so one call is counted
once. The id is random without reports; with them it is the report's id, which for
`braavo code` also holds the session id and a keyed digest of the task (run-accounting.md).

Company: `braavo code` uses the one chosen with `braavo use` when the run starts. The daemon uses the
platform company that the local company is linked with
(`braavo company usage link`, which needs `BRAAVO_USAGE_REPORTS=1`), and only for
the account it was linked under.

| The platform answers | Then |
|---|---|
| reserved | the call is sent |
| not needed (no budget there), or no such route (switched off there) | the call is sent |
| refused, unknown company, signed-in session not accepted, unclear answer | not sent |
| no answer or 5xx | asked once more under the same id; then not sent, and the reservation is taken back |

Signed out, nothing is asked and calls run as before.

| The call ends | The reservation |
|---|---|
| with final counts | settled at the real cost |
| certainly not billed (a 4xx before any output, never connected) | cancelled |
| unknown (cut stream, timeout, 5xx, crash) | stays; the usage report or the platform's 24-hour sweep closes it, both at the reserved amount |

A close is tried twice. If it does not get through, or the account was changed in the
meantime, the 24-hour sweep counts the reserved amount, also for a call that cost less.

A call that is not sent costs nothing and leaves no dispatch record:

- a goal step or manager call: the goal waits and can be run again, and the call does
  not use up one of the goal's turns;
- a plain task: failed with the reason; it can be opened again;
- a routine: `skipped-budget`; a page or feed routine keeps its finding without a summary;
- a chat turn: an error with code `budget`;
- the reviewer in `braavo code`: the change counts as risky, so a person decides;
- the coder in `braavo code`: the run ends with the reason.

With the switch on, the monthly budgets kept in the daemon are also held for
routines, tasks and chats, in the same way as for goals. A cut call of theirs is then
booked at its worst case; without the switch it leaves no cost, as before.

## Limits

- A platform that takes requests but never answers holds up each call for up to about
  30 seconds before it is refused, and the end of a sent one for up to about 9.

- The daemon's prices and the platform's prices are two tables. Each side holds its
  own budget by its own prices.
- `braavo code --budget` belongs to one run. Runs that can be resumed use local
  models only, cost nothing and take no `--budget`.
- CLI employees (ACP) make their own calls on your API key; those are not reserved.
- Memory search may call an embedding model for plain tasks; goals never do.
