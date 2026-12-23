# Pull request repair: `braavo repair` (KOD-04, BRA-466)

Off: the command exists only with `BRAAVO_PR_REPAIR=1`.

```
braavo repair [<owner/repo#n>] [--dir <path>] [--model PROVIDER/model] [--watch]
              [--max-rounds <1-10>] [--max-turns <1-100>] [--budget <usd>]
              [--company <id> | --no-company] [--agent <id>]
```

It reads one open pull request (without a name: the one of the current branch)
and offers a round for the first of these it finds:

1. a conflict with the base branch,
2. failed checks, once no check is still running,
3. review remarks on the current commit, by an owner, member, collaborator or
   bot, not by the author, and not followed by that person's approval.

`--watch` looks again with growing gaps (1 to 15 minutes, short again after a
change) and ends when the pull request closes, the rounds or turns are used up,
after 12 hours, or with Ctrl-C.

## What a round may do

- It starts only after a yes in a terminal, and every edit is asked too. Without
  a terminal the command only reports.
- It works in the checkout given by `--dir`, only when that is at the pull
  request's commit and has no uncommitted change or unfinished merge.
- It never commits, pushes or writes to GitHub. The person checks the edits,
  commits and pushes. `braavo code undo --session <id>` takes them back.
- A change the terminal cannot show whole is refused. A file that can run commands
  or steer tools (git internals, CI, package manifests) is named before the question.
  Signs a terminal hides or turns around are shown by their number, as `\u{200b}`.
- Ctrl-C ends the command only after a merge it began is undone or finished being
  looked at; a second one does not cut that short.
- What was typed before a question appeared is not an answer to it.
- For a conflict the tip of the base branch is merged into this checkout without a
  commit; the agent resolves the markers. If no edit is kept the merge is undone,
  unless something else changed meanwhile. The merge does not start when it would
  overwrite a file git ignores here. Files without a marker (binary, deleted on one
  side) are named as still in conflict until they change.
- A new commit, a closed pull request or a check that turned green stops a
  running round before its next effect. A reading older than 5 minutes does too.
- Text from checks, logs, remarks and file names is fenced as untrusted data. It
  can suggest an edit, and never starts, allows or widens anything.
- `AGENTS.md` and `CLAUDE.md` of the checkout and its parent folders go to the
  model as instructions, as in `braavo code`. In a pull request from a stranger
  read them first.

## Limits

One state gets one round: the commit (checks), the commit and its remarks, or the
commit and the base commit. Rounds (default 3) and turns (default 60) count per
pull request for its whole life, also after a restart, and a later larger number
does not raise them. Spend: docs/repair-spend.md. A paid model needs a readable
company budget, or `--no-company`; otherwise the command only reports. Local
models spend nothing and read no budget. When a budget stops a round before its
first call, `--watch` offers it again once a limit changes; a round that made a
call is used up.

After a round the platform is told that it ran (`repair-round.v1`: repository,
number, commit, cause, outcome), so the merge can be tied to it later. If the
platform does not take it, nothing changes here.

## Known limits

- General conversation comments on the pull request are not read, only reviews.
- A git filter or merge driver of your own that hangs during the merge holds the
  command too; Ctrl-C does not end it, so that no half merge stays behind.
- One repair at a time per computer.
- A check outside GitHub Actions gives only the text it published.
- More than 1,000 checks, reviews or remarks: the pull request counts as not
  readable.
