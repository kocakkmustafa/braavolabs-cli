# Spend in automatic PR repair rounds (KOD-04, BRA-466)

Nothing starts a repair round yet: no command, daemon route or flag calls
`repairSession`. This page describes what holds when one does.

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
folder). It counts per pull request for its whole life, and per company and UTC
month over all pull requests. Spend counts while no budget is set. A turn
without a known price is counted as unknown: once a budget is set, it stops the
repair instead of passing as zero. An identity file beside it makes a deleted,
replaced or emptied counter an error instead of a new start from zero; deleting
both files does start again. A folder or file others may write is refused.

## The company budget

`GET /companies/:id/budget/projects`, readable by every member of the company. The
repair stops when the answer does not prove the budget: an error, another
company, an odd value, a project whose runs all lack a cost this month, or a list
cut at 200 projects. Compared with the limit: the platform's month total (platform runs)
plus this computer's repair spend of that month.

With an agent id, `GET /companies/:id/agents` is read too. No agent budget passes
and 0 turns paid calls off. A positive agent budget stops the repair, because no
route tells this client what the agent spent this month.

## Raising a budget

- Company: an admin raises it on the platform; the next turn reads it.
- Pull request: the stored budget only narrows. When a larger one is passed and
  the stored one stops a turn, `approveRaise` is asked once with the exact old
  and new amount. Only `true` raises it, and only if the stored amount is still
  the one shown. It is not asked when the raise would not let the turn run.

## Known limits

- A run without a cost beside priced runs of the same project is not visible in
  the platform's answer, so that month total can be too low. The other way round,
  a project whose only run has no cost yet stops the repair until it has one.
- The tenant-wide budget (`PATCH /billing/budget`) is not read or enforced here.
- The agent list holds the newest 100 agents; an older agent stops the repair.
- The platform returns "no limit" for a stored company budget it cannot parse,
  so this client cannot tell that case from "no budget".
- Repair spend on another computer is not in the platform's month total and is
  not counted here.
