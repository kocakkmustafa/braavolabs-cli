# A checked goal: finish it, or go on

Off by default. Start the daemon with `BRAAVO_GOAL_FINISH=1`. The platform checks the
budget too, so finishing also needs `BRAAVO_USAGE_REPORTS=1` and a linked company
([usage-reports.md](usage-reports.md)). `braavo daemon install` writes both switches into
the LaunchAgent when they are set during the install; an agent installed before keeps what
it had until it is installed again.

When the manager's plan is done, a goal waits (`WAITING`, "independent verification
required"). The manager's own word never finishes it.

## Finish

```
braavo company goal verify <full-id> --tenant <id> --finish
```

- The **daemon** asks the server itself, with a new random number for every question.
  It takes only the workspace id from the command. A pass from anywhere else counts
  for nothing.
- The verifier must be someone else than the person, the goal's manager and every
  agent that worked on it.
- The pass names one exact state of the goal, its tasks and its budget. The daemon
  compares that state again in the same transaction that writes `DONE`. If anything
  changed, if the pass has ended, or if the server gives no answer, the goal still
  waits, unchanged.
- The goal keeps the verifier's id, the time, the hash of the evidence and the state
  that was checked (`goal show`). A finished goal stays finished: a pass that is
  withdrawn later does not reopen it.

Without `--finish` the command only prints the pass, as before, and stores nothing.

## Go on with what is missing

```
braavo company goal run <id> --again "The prices are missing"
```

- The manager gets the text, plans the rest and goes on. Finished steps stay.
- Nothing starts anew: used attempts (29), steps (12) and the monthly budgets keep
  counting. At a limit the goal stops as always.
- A goal that cannot start (limit reached, no room in the budget for the manager's next
  call, everything stopped) is left as it was, so it can still be checked.
- The same holds until the manager has a new plan: if the run ends before that (Stop, the
  end of the background program, a call that was held back or failed, no usable plan), the
  goal waits for its check again with its earlier result, and `goal show` says why. The
  attempt stays counted; send the text again to try once more.
- After the new plan a Stop, a budget stop or the end of the background program parks the
  goal. `goal run <id>` goes on, and the text is kept.
- A step that was cut off after its model call had left is run again as a new step. Its
  call is counted at its worst case, in the month's spend and in the budgets the check reads.
- A goal with such a step can be checked once a later step has finished, while the switch
  above is on. The cut call must be booked under the step's own run, for its own employee and
  the model that employee still has. Anything less, and a step that was cut off by an older
  version, gets no check.
- Afterwards the goal waits for a new check. An earlier pass does not fit any more.

Nobody is asked in the background, and no check starts by itself.
