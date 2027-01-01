# Coding jobs from the phone: `/code` (KOD-02)

Off: everything here exists only with `BRAAVO_PHONE_CODE=1` and, because a job works
in a copy, `BRAAVO_WORK_COPIES=1`. Without them `/code` is an ordinary message of the
chat. Jobs also need the chat over the relay: `braavo daemon start --relay`
(`docs/DAEMON-CHAT.md` §4). `braavo daemon install` keeps both switches.

```
braavo code --phone-add <name> --budget <usd> [--dir <path>]
            [--model PROVIDER/model] [--review-model PROVIDER/model]
braavo code --phone-list [--json]
braavo code --phone-remove <name> [--json]
braavo code --phone-questions [--json]
braavo code --phone-answer <id>
```

In the chat with the computer:

- `/code` lists the allowed projects, one line for each: `• <name> · …`.
- `/code <project> <task>` starts a job. The task is everything behind the name, also
  over several lines. Nothing in it is read as an option.
- Stop ends every job this chat started, with every program they started.

## Which projects

None at first. `--phone-add` puts a project on the list: a name, its folder (a git
checkout with a commit), and the most one job may spend. It says what a message from
the phone can then do, and asks a person at a terminal. The same name again replaces
the entry after the same question. Capital and small letters of a name are the same.

The phone sends the name, never a path. A name that is not on the list, a path, an
entry without a cap or a folder that has moved is refused. The list is one file for
each project under `~/.braavo/phone-projects`; a file that is not exactly what the
command writes does not count.

On a managed computer (`docs/managed-agents.md`) no job starts from a phone.

## What a job may do

What `braavo code <task> --yes --shell --copy --budget <cap>` does, in a process of its
own, no more:

- It works in a work copy of the last commit (`docs/work-copies.md`). Your folder stays
  as it is. Nothing is committed, merged or pushed.
- An ordinary change is made without a question.
- A protected file, a change the `--review-model` calls risky and **every** command
  wait for a yes on this computer.
- Without `--review-model` no second model reads the changes, so only protected files ask.
- Your own hooks (`~/.braavo/hooks.json`) run as in every session; those of the project do not.
- One job at a time in a project. A message that arrives twice starts one job.

## Questions

A job that asks shows a notice on the computer and a line in the chat with the id.
`braavo code --phone-answer <id>` shows the change or command and asks (a change too
large to show is named as such, as in every session); only
`y` or `yes` in a terminal is a yes. Signs that would not be seen, such as a change of
the writing direction, are shown as `\u{…}`.

The phone has no way to answer. It is told that a file or "a command" waits, never the
text of the command.

After ten minutes without an answer it is a no: the change is not made, the command
does not run, and the rest of this job asks no more. The summary names what was not done.

## The end

The chat gets a summary: the changed files, how many commands ran, what was not done,
what was spent, and the copy the work lies in. A copy with nothing in it is removed.

A Stop, a hard stop of the computer (`docs/DAEMON-CHAT.md` §2) and the end of the
daemon end a job. One that does not end within a few seconds is ended by force; then the
amount spent is not known and the summary names the cap instead. Only while git makes or
ends the copy nothing is cut: the job ends right after it, so that no half copy stays.

A job that has done its work can still be sending usage reports (`docs/usage-reports.md`).
A Stop then ends it too. Reports not sent yet stay on the computer and go with the next
run.

When the daemon ends, it waits up to eight seconds for such a job, which otherwise
finishes its copy alone and does no more, and up to three seconds for the relay to take
the summaries. If the daemon is gone without an end of its own, its jobs end by
themselves; a command that runs then first comes to its end, at most two minutes.

## Local address

`GET /v1/code-questions` lists the questions that wait, `POST /v1/code-questions/<id>`
with `{"yes": true|false}` answers one. Both need the local token and answer 404 while
this is off.
