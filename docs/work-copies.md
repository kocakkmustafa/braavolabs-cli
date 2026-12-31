# Work copies: `braavo code --copy` (KOD-06, BRA-464)

Off: the flags exist only with `BRAAVO_WORK_COPIES=1`. Without it a session that
asks for a copy is refused; it never runs in your folder instead.

```
braavo code <task> --copy [--dir <path>] [the other options of a session]
braavo code --copies [--json]
braavo code --remove-copy <id> [--json]
```

Several sessions can work on one project at the same time, each in a copy of its
own. A copy is a git worktree under `~/.braavo-copies/<id>/<project>`, on no branch.
It is not under `~/.braavo`, because the sandbox hides that folder from commands
and hooks.

## What a copy holds

- The last commit of the project `--dir` lies in. The session works at the same
  place inside the copy.
- Not your uncommitted changes, and no file git ignores: no `.env`, no
  `node_modules`. The command says so when there are uncommitted changes.
- `AGENTS.md` and `CLAUDE.md` of the project. Those of folders above the project
  are not found from the copy.
- Git hooks do not run while the copy is made.

A copy is refused, and nothing starts, without a git checkout with a commit, with
git submodules (they would be empty), when `--dir` is not in the last commit or a
link in the commit leads there, and
when `~/.braavo-copies` lies inside the project.

`--copy` stands alone, without a value, and not together with `--start-code`,
`--resume-code`, `--save-review`, `--reopen-review`, `--track-draft` or `undo`.

## The end of a session

If nothing in the copy would be lost, it is removed at once. Otherwise it stays,
also after an error or Ctrl-C, and the command prints where it is. Nothing is
committed, merged or pushed. To take the work over, commit it in the copy on a
branch (`git switch -c <name>`), then remove the copy; the branch stays.
`braavo code undo --session <id> --dir <copy>` takes the edits back, and
`--compare-runs` compares two kept copies.

## When a copy may be removed

Only when all of this holds:

- the process that made it has ended;
- no file is changed, new or ignored by git, also none that git was told not to
  look at;
- every commit the copy ever stood on is on a branch, a tag or a remote, also one
  that was amended or reset since;
- no merge, rebase, pick or bisect is unfinished.

One case goes further. When a session is refused after its copy was made, no
session ran in it. A line-end setting of the project can make git show such a
fresh copy as changed. It is removed when every file shown so holds exactly what
git writes for the commit, and nothing else above speaks against it.

What cannot be read counts as something to lose. There is no option to remove a
copy anyway: look at it, then use `git worktree remove --force <path>` yourself.
After a killed session the copy stays on the list until you remove it. If the
number of the ended process is in use again, the copy is shown as in use. After a
killed session and a new computer name it is shown so for a day.

A copy keeps the edits of file tools apart. It does not narrow what a command may
read: the sandbox rules are those of every session.
