# Run accounting (EK2-08, BRA-465)

Read-only, offline, off the command path. `src/daemon/run-accounting.ts` turns one
`run-account.v1` record into an account of a run and compares two of them.

Record (strict, extra fields refused; the record carries no prompt, reply or key):

```
{ version: "run-account.v1", runId, taskId,
  calls: [ { callId, provider, model, state: "settled", inputTokens, outputTokens, costMicros: "<int>"|null }
         | { callId, provider, model, state: "open", costMicros: null } ] }
```

`costMicros` has the platform `usage-report.v1` meaning (MAL-01 #741): settled micro-USD
as an integer string, or `null` = unknown.

Rules:
- A model total, the run total and a cost difference are exact (BigInt) and exist only when
  every call is settled with a known cost. Otherwise the total is `null` and only
  `knownMicroUsd` (the sum of known costs) plus the open and unknown call counts are shown.
- An open or unknown-cost call is never counted as zero. A run with no calls has no total.
- A record that does not match the run id, repeats a call id or breaks the shape is refused
  (`null`); the comparison then reports that side as unverified.
- `compareRuns(..., accounting?)` adds `accounting` to its result only when records are
  passed: `sameTask`, `sameModels`, `costDeltaMicroUsd` (right minus left).

The record is the caller's declaration (`source: "caller-supplied"`): nothing checks it against a
platform report, so a delta is never a verified cost and `compareRuns` keeps `verification: "unverified"`.
A cost delta is given only for the same task id.

Not done (remaining gap): nothing on the CLI writes these records yet. That needs the per-call
usage reports from the executor (MAL-04 / platform route storing `UsageReport` per callId,
spend-policy gap 6), a task id bound to a checkpoint session, and wiring in `braavo.ts`.
`braavo code --compare-runs` therefore still says task, model and cost are unverified.
