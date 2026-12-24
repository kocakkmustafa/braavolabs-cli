# Managed computers (ENT-11)

A CLI employee (Claude Code or Gemini CLI under the daemon) asks before it does something its own rule does not allow. Normally the person at the computer or their paired phone answers. On a managed computer only an administrator of the organization can say yes, with a statement that the platform signs for that one question. Everybody can still say no.

No computer is managed by default, and then nothing changes. It becomes managed with one of these, read when the daemon starts:

- the environment variable `BRAAVO_ACP_MANAGED=<organization id>`, or
- the file `~/.braavo/managed.json` with `{"organization": "<organization id>"}`. Use the file when the daemon starts by itself at login or from the desktop app: those do not see the variables of a terminal.

An administrator reads the id with `braavo whoami --json` (`organization.id`). A value that cannot be read, or two values that differ, means managed without a known organization: nothing can be approved until it is corrected.

What changes on a managed computer:

- The panel, the terminal board and a plain approval over the local address answer "not approved"; the phone gets no card with an approve button. Rejecting works everywhere.
- The setting `--approvals edits` counts as `ask`. What a rule allows without a question (reading inside the folder) stays as it is, but only while the request, and what the agent said before about the same call, is no more than a plain read or thought: anything else in it (a command, a change, a place outside, `~` or `$HOME`, an unknown field, a nested value, a search that could spell a place outside (with a slash only plain names, `*` and `{ts,tsx}` pass, so an ordinary search may be asked too) or that could go outside through a link in the folder (every name that `*`, `**` or `{a,b}` can stand for is looked at; a search over more than 20,000 entries is asked, so name a folder), an option whose name sounds lasting, such as "always" or "session") is asked, whatever the label says. With `readonly` it is refused. A request of more than 200,000 characters is refused, never cut; so is every question after a message of the agent that was too long to read. Extra notes (`_meta`) and other unknown fields count the same wherever they stand: in the call, beside it, in the message around it, in one of the answers offered, or in anything the agent said before about the call; the administrator sees them in the request. The titles and texts of a call are not judged: a title that says something else than the kind is only shown.
- If the agent says something else about a call while its question waits, or reports it as done, the question is closed and nobody can say yes to it. The same happens when a message was too long to read. A repeat, plain progress, an empty field that takes nothing back and the adapter's own notes (`_meta`) do not close it. The record names such a closed question `stop`. A call that was reported as done without a question cannot be asked for later.
- `braavo company approve <id> --yes` shows the whole action (agent, folder, files, full command, and the agent's request exactly as it was sent, with what it said before about the same call and the option that a yes picks), asks the platform to sign a yes to exactly that, and hands the statement to the daemon. It needs the sign-in of an administrator and a platform with `MANAGED_AGENT_DECISIONS=true`.

The daemon checks the statement itself: the signature against the registry key of this build (never a key from the environment), its organization, the question, the hash of the action and a random challenge that exists only while the question waits. It works once. The task record then names `org:<person>` as the one who decided. Without a registry key in the build nothing can be approved on a managed computer.

The command line first checks its registry key and that you are signed in to the managing organization, so that the platform signs, and writes down, only a yes that can be used. After an update of the command line restart the daemon: an old one still has the old key.

What is not covered: what the agent does not say in its request. An agent program that names less than it does, or labels a write as a read, is not found out here. Who controls the computer can remove the setting, change the program or use a saved sign-in of an administrator there, and an agent that may already run commands has the same rights. The platform's side and its limits: `docs/managed-agent-decisions.md` in its repository.
