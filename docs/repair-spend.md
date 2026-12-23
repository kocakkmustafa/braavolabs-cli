# Spend in automatic PR repair rounds (KOD-04, BRA-466)

Rounds are started by `braavo repair` (docs/pr-repair.md), off unless
`BRAAVO_PR_REPAIR=1`. This page describes what a round may spend.

| Route | Rule |
|---|---|
| Platform key | Refused before any folder, state, claim or turn. |
| Local model | Unlimited. No counter is written and no budget is read. |
| Customer key | Runs without a budget. A pull request budget and the company budget are enforced before every turn when set. |

## Before every turn (customer key)

1. The company budget is read again from the platform (`repair-budget.ts`).
2. The worst case of the exact request is quoted: input at length/2 tokens (an
   estimate, as in the session and goal budgets), output at the call's maximum.
3. In one database transaction the turn is checked against the pull request
   budget and the company's month, and its hold is recorded (`repair-ledger.ts`).

The caller must pass a company budget reader, or `null` to say that no company is
involved; then nothing is counted for a company either. The pull request head is
claimed with the first turn that may run, so a stop before it can be retried.

After the turn, reported cost above the hold is added. A cheaper turn is not
refunded, and a turn without a usage report keeps its hold. The input is an
estimate, so one call can pass a budget; the next one is then refused.

Stops: `budget_used`, `price_unknown`, `budget_unreadable`, `platform_spend_off`,
`spend_unrecorded` (the counter could not be read or written).
A failed model call ends the round as `provider_error` and stays charged.

## The counter

One file, `repair-spend-v1.sqlite`, in the shared folder the caller passes as
`spendDir` (required, outside the checkout, the same for every checkpoint
folder). It counts per pull request for its whole life, and per UTC
month for the company, the tenant and a named agent over all pull requests. Spend counts while no budget is set. A turn
without a known price is counted as unknown: once a budget is set, it stops the
repair instead of passing as zero. An identity file beside it makes a deleted,
replaced or emptied counter an error instead of a new start from zero; deleting
both files does start again. A folder or file others may write is refused.

## The platform's budgets

`GET /companies/:id/budget/projects`, readable by every member of the company, has a
`ledger`: the company's and the tenant's limit with everything spent this month
(runs, steps, open and settled holds, and what computers reported). With
`--agent`, `GET /agents/:id/budget` adds the agent's limit and month. Every limit
is enforced; no limit passes and 0 turns paid calls off.

The repair stops when the answer does not prove the budgets: an error, another
company, an odd value, a stored limit that does not parse, or an older platform
without the ledger. While any limit is set it also stops when spend of unknown
size exists: a run that called something and has no cost, or a report without a
known cost.

## Reports to the platform

With `BRAAVO_USAGE_REPORTS=1` every paid call of a round is reported
(`repair-usage.ts`, own file `repair-usage.db`), so another computer counts it.
Before each reading what waits is sent. The platform's sum then holds these calls
and so does the counter here, so the reported part is taken off once, never more
than was counted here. Without reports only this computer knows its repair spend.

## Raising a budget

- Company: an admin raises it on the platform; the next turn reads it.
- Pull request: the stored budget only narrows. When a larger one is passed and
  the stored one stops a turn, `approveRaise` is asked once with the exact old
  and new amount. Only `true` raises it, and only if the stored amount is still
  the one shown. It is not asked when the raise would not let the turn run.

## Known limits

- With usage reports off, repair spend of another computer is not counted.
- A report names no agent, so an agent's limit counts repair spend of this
  computer only. The company and tenant limits count all of it.
- Two computers can decide at the same moment: each may start one more call.
- The platform's sums leave out research and compare calls outside a run.
