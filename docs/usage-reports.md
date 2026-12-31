# Usage reports to the platform (EK2-02 d, BRA-415)

Off by default. `BRAAVO_USAGE_REPORTS=1` in the daemon's environment turns it on.

## What is reported

One `client-usage-report.v1` per provider call that a **local company** makes on
the **customer's own key** (tasks, goals, routines, company chats), posted to
`POST /api/v1/spend/usage-reports`. It holds a random call id, provider, model,
input and output token counts (both or neither), the time and the platform
company id. It never holds a prompt, a reply, a key or a cost.

With the same switch, `braavo code` reports its own customer-key calls, bound to
the run and its task; see `docs/run-accounting.md`.

Not reported: local models, personal chats without a company, CLI employees
(ACP, on your own API key).

## Setup

```
BRAAVO_USAGE_REPORTS=1 braavo daemon start
braavo company usage link <platform-company-id>   # once, signed in
braavo company usage                              # reported / not reported
braavo company usage retry                        # after fixing a 404
```

`braavo daemon install` writes the switch into the LaunchAgent when it is set during the
install; an agent installed before keeps what it had until it is installed again.

A link belongs to the signed-in account and API address. Reports are sent only
while exactly that account is signed in; it is checked again before every report.
A wrong link can be put right as long as the server only ever turned its reports
away (401, 403, 404, 429): link again, then `company usage retry` for the 404s.
Once a report is stored, may be stored (no answer after connecting, 5xx, an unclear
answer) or met a 409, the company cannot be linked elsewhere.

## How one call becomes one report

1. Before the request leaves, a row with the call id `<source>.<uuid>` is written
   to `~/.braavo/daemon/usage-reports.db` (0600). `source` is random per company.
2. When the stream ends, the row gets its token counts. Counts are known only for
   a stream that showed its end, with input and output above zero: Anthropic sent
   `message_stop`; the others sent the counts with or after a `finish_reason`, or
   ended with `[DONE]` and no output after the counts. A cut stream, also one with
   running counts, a stream that carried an error, a timeout,
   5xx or 408 is reported as **unknown** (null). A 4xx before any output or a
   connection that was never made is not billed and not reported.
3. A row still open at the next start was cut by a crash: reported as unknown.
4. Every 30 seconds due reports are sent, one at a time, least tried first. The body is stored before
   its first send and repeated byte for byte.

| Answer | Then |
|---|---|
| 201 recorded, 200 duplicate, with a readable cost or null | reported |
| 429, 401, 403, other statuses, no answer, unreadable answer | same body later (30 s, doubling to 1 h) |
| 400, 409 | not reported, never sent again |
| 404 with `unknown-scope` | not reported; sent again only after `company usage retry` |
| any other 404 (the spend cap of the server is off) | same body later, as above |

A report problem never stops, delays for a network answer, or repeats the
provider call. A call whose row could not be written is counted as not reported.

## The goal review posture

With reports on, `GET /goals/:id` carries `goal.reviewBudget`, the exact text of a
`budget-posture-v2`, and `reviewBudgetHash`, its SHA-256. The platform reads the
text and compares it with its own ledger. The daemon states no posture while

- the company is not linked, or any of its reports is still waiting;
- a report of this month was refused or could not be written;
- a customer-key cost row of this month has no report behind it (same provider,
  model and token counts, written within a minute of the call; a row that differs
  needs a call of unknown usage; a call refused unbilled explains only a worst-case
  estimate). Turning reports on in the middle of a month with earlier spend
  therefore gives no posture until the next month.

`company budget` must be equal on both sides. With the flag off the old v1 hash is
used, which a platform with this check refuses.

What a passed review does to the goal: [goal-review.md](goal-review.md).

## Limits

- A goal task or manager call that was refused unbilled (401, 429) is still charged
  its worst-case estimate in the daemon's own ledger, but has no report. While that
  is the company's only customer-key spend of the month, the platform answers
  `reports-mismatch`. The next billed call clears it.
- The daemon's dollar figures and per-agent budgets are its own word; the
  platform judges budgets on its own totals.
- With reports on, the Anthropic SDK's hidden retries are off, so one report is one
  request; a 429 or 5xx reaches the user sooner than with reports off.
- If the reports file cannot be written and the daemon then stops before it can
  be written again, that call is known only from its cost row.
