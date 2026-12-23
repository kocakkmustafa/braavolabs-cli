# Run accounting (EK2-08, BRA-465)

What a `braavo code` run used and cost, and whether the platform confirms it.
Off by default. `BRAAVO_USAGE_REPORTS=1` turns it on, for the run and for the comparison:

```
braavo login && braavo use <platform-company-id>       # once
BRAAVO_USAGE_REPORTS=1 braavo code "<task>" --dir <dirA>
BRAAVO_USAGE_REPORTS=1 braavo code "<task>" --dir <dirB>
BRAAVO_USAGE_REPORTS=1 braavo code --compare-runs <sessionA> <dirA> <sessionB> <dirB>
```

With the switch off nothing is written or sent and the comparison says, as before, that
task, model and cost are unverified. The platform needs its own switch for the routes
(`PROVIDER_SPEND_CAP`); without it the reports wait on this computer.

## How a run is recorded

`src/daemon/code-accounts.ts` keeps `~/.braavo/run-accounts.db` (0600).

- Every call of the coder and of the review model gets a row before it leaves, under the
  call id `r1.<session>.<task>.<uuid>`. `<session>` is the checkpoint session. `<task>` is
  a digest of the task text, keyed with a random key that stays in the file: equal task
  texts on this computer give equal ids, and the platform cannot guess the text from it.
  It can see that two runs had the same task, also when two accounts were used here.
- When the run comes to its own end, the number of calls is written down. A run that
  failed, was interrupted or stopped early (turn or token limit, a refusal), or a call that could not be recorded,
  never counts as whole. Its calls are still reported.
- Then, after everything local is finished, the reports are sent (`docs/usage-reports.md`:
  same body, same answers). This takes at most about 30 seconds, Ctrl-C stops only the
  sending, and it never changes the result of the run. What is left is sent after the next
  run. Reports answered 404, and runs made without a chosen company, wait for the
  comparison of that session.
- The reports go to the company chosen with `braavo use`. A run belongs to the account that
  was signed in when it started and is never sent to another; one made signed out goes to
  the first account that compares it. Once a report may be stored, its company stays too.
- With the switch on, the Anthropic SDK's hidden retries are off, so that one row is one
  call: a 429 or 5xx reaches the run at once.

## When a run counts as proven

The comparison reads `GET /api/v1/spend/usage-reports` for the prefix `r1.<session>.<task>`.
The platform never changes a stored report. A side is proven only when its stored reports
are exactly the recorded calls: the same ids, provider, model and token counts, none
missing, none extra. A member is shown only the reports they sent, so for them "none extra"
speaks of their own reports; an administrator sees everybody's. The cost is then the platform's, with later settlements; it may still
be unknown. Only when both sides are proven does the result say `source: "platform"`.
Otherwise `reasons` names why:

| Reason | Meaning |
|---|---|
| `no-record` | this computer has no record of the run (switch off, other computer) |
| `not-finished` | the run failed, was interrupted or stopped early, a call was not recorded, or a provider's answer ended without a sign that it was whole (also when a provider sends no final counts) |
| `no-calls` | no charged call |
| `local-model` | a local model was used; local calls are kept here (cost 0) and never reported |
| `not-reported` | a report is waiting or was refused |
| `signed-out` | the account the run belongs to is not signed in |
| `unreadable` | the file or the platform's answer could not be read |
| `mismatch` | the platform holds something else |

Limits: the token counts come from this computer's own calls, so "proven" means "equal to
what was reported at the time and priced by the platform", not "confirmed by the provider".
A 4xx before any output is not billed; it is counted as `unbilledCalls`. The same task
given in other words is a different task. Calls are left open for 24 hours before they
count as cut, because several sessions share the file.

## The record

`src/daemon/run-accounting.ts` turns one `run-account.v1` record into an account of a run
and compares two of them. It is pure: no network and no file access.

Record (strict, extra fields refused; the record carries no prompt, reply or key):

```
{ version: "run-account.v1", runId, taskId,
  calls: [ { callId, provider, model, state: "settled", inputTokens, outputTokens, costMicros: "<int>"|null }
         | { callId, provider, model, state: "open", costMicros: null } ] }
```

`costMicros` has the platform `usage-report.v1` meaning (MAL-01 #741): settled micro-USD
as an integer string, or `null` = unknown. Both token counts are `null` for a call that ended
without a readable usage.

Rules:
- A model total, the run total and a cost difference are exact (BigInt) and exist only when
  every call is settled with a known cost. Otherwise the total is `null` and only
  `knownMicroUsd` (the sum of known costs) plus the open and unknown call counts are shown.
- An open or unknown-cost call is never counted as zero. A run with no calls has no total.
- A record that does not match the run id, repeats a call id or breaks the shape is refused
  (`null`); the comparison then reports that side as unverified.
- `compareRuns(..., accounting?)` adds `accounting` to its result only when records are
  passed: `sameTask`, `sameModels`, `costDeltaMicroUsd` (right minus left).

Without the check above a record is only the caller's declaration (`source: "caller-supplied"`).
`verification: "unverified"` stays in every result: it speaks of the compared files, whose tests
and quality nothing here checks. A cost delta is given only for the same task id.
