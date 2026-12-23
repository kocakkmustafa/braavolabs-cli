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

One turn is one request: the provider's library never repeats it by itself.

Stops: `budget_used`, `price_unknown`, `budget_unreadable`, `spend_unknown` (a
limit is set and the platform knows of spend without a cost),
`platform_spend_off`, `spend_unrecorded` (the counter could not be read or written).
A failed model call ends the round as `provider_error` and stays charged to the pull
request. `spend_unrecorded` also ends a watch.

## The counter

One file, `repair-spend-v1.sqlite`, in the shared folder the caller passes as
`spendDir` (required, outside the checkout, the same for every checkpoint
folder). It has one sum per pull request for its whole life, and one entry per
turn for the UTC month of the company, the tenant and a named agent, over all
pull requests. Spend counts while no budget is set. A turn
without a known price is counted as unknown: once a budget is set, it stops the
repair instead of passing as zero. An identity file beside it makes a deleted,
replaced or emptied counter an error instead of a new start from zero; deleting
both files does start again. A folder or file others may write is refused.

## The platform's budgets

`GET /companies/:id/budget/projects?ledger=1`, readable by every member of the
company, has a `ledger`: the company's and the tenant's limit with everything spent this month
(runs, steps, open and settled holds, and what computers reported). With
`--agent`, `GET /agents/:id/budget` adds the agent's limit and month. Every limit
is enforced; no limit passes and 0 turns paid calls off.

The repair stops when the answer does not prove the budgets: an error, another
company, an odd value, a stored limit that does not parse, or an older platform
without the ledger. It also stops when spend of unknown size exists: under a limit,
a run in its scope that worked and has no cost; under any limit, a report of the
tenant without a known cost. Such a report comes from a model the platform has no
price for, or a call that was cut. An administrator settles its cost on the platform
(`POST /spend/usage-reports/:callId/settlement`); a run without a cost counts until
the month ends.

## Reports to the platform

With `BRAAVO_USAGE_REPORTS=1` the paid calls of a round are reported
(`repair-usage.ts`, own file `repair-usage.db`), so another computer counts it.
Before each reading what waits is sent. A turn whose report the platform confirmed
with a cost is in the platform's sum, so its entry here is left out: it counts at
its real cost, not at its hold. A report without a cost is asked for again before a
reading, until an administrator has settled it. A call the provider certainly turned
away unbilled (no connection, 401, 429 before any answer) is left out of the month
too. Every other turn counts here, at its hold.

The platform turns a report away with 404 when its spend cap is switched off, when
the account has no right to the company, or when a member has no own key of that
provider registered there. This month's are sent again when the next repair starts;
until then the command names how many there are, because another computer does not
count them. Without reports only this computer knows its repair spend.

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
- Paid cloud models of Ollama are not reported: the platform takes no reports for
  local providers. This computer counts them, another one does not.
- The platform counts a report in the month it arrives. One that waits over the end
  of a month counts in the new one; one refused in an earlier month is not sent again.
- A run on the platform that is still in its first step shows no cost yet.
- Two computers can decide at the same moment: each may start one more call.
- The platform's sums leave out research and compare calls outside a run.
