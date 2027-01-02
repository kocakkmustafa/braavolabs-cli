# Changelog

All notable changes to `@braavolabs/cli` (the `braavo` command) are documented
here. The format loosely follows [Keep a Changelog](https://keepachangelog.com/).
Versioned entries describe release candidates and published packages; older
development history remains grouped by date.

## Unreleased

### Added
- Key vault for CLI employees (ONY-08, BRA-451): behind `BRAAVO_KEY_VAULT=1` (OFF) Claude Code and Gemini CLI employees get a random placeholder instead of the API key, and the daemon puts the key into the sign-in header of a model call when it leaves. The key may then also come from `braavo keys add anthropic|google`. Task text, record and result show `[redacted]` where the key would stand. A cloud sign-in or a client certificate waits with the reason. See `docs/key-vault.md`.
- A work copy for each parallel coding session (KOD-06, BRA-464): behind `BRAAVO_WORK_COPIES=1` (OFF) `braavo code <task> --copy` runs in a git worktree of the last commit, made for this session under `~/.braavo-copies`. At the end it is removed when nothing in it would be lost, otherwise it stays. `code --copies` lists the copies, `code --remove-copy <id>` removes one and refuses while it holds changed, new or ignored files, commits on no branch or an unfinished merge. Nothing is merged, committed or pushed. See `docs/work-copies.md`.
- Plan or spec signed on the phone (KOD-07, BRA-434): behind `BRAAVO_ARTIFACT_REVIEW=true` and `BRAAVO_PAIRING_OWNER=1` (OFF) `braavo code --draft-review` links the phone, sends one tracked draft and shows the signed answer; an undecided draft is withdrawn. `--draft-outcome` reads the answer after a new sign-in. An approval starts nothing. Needs the platform change of the same item. See `docs/artifact-review-client.md`.
- The words of a rejection reach the agent (KOD-07): behind `BRAAVO_ARTIFACT_REVIEW_WORDS=true` beside `BRAAVO_ARTIFACT_REVIEW=true` (OFF) a person who rejects a plan or spec on the phone can say why. `--draft-review` and `--draft-outcome` show the words only when they are the signed ones, and the next `--track-draft` run of the same folder, name and kind gives them to the local model as the person's own text, together with the rejected draft. Both wait in a private file on the computer, for at most seven days. Nothing starts by itself. Needs the platform change of the same item. See `docs/artifact-review-client.md`.
- Relay commands v2 on the computer side (MOB-07, BRA-231): behind `BRAAVO_RELAY_RECEIPTS=1` (OFF) `spawn --bridge` posts turn events and command receipts, delivers a steer only to the turn it names, never runs a `commandId` twice, and drives `codex app-server` as its JSON-RPC client (`turn/start`, `turn/steer`, `turn/interrupt`; every approval request is refused). Also: old run records are now pruned before the program starts, so a start hook no longer reports before the control socket exists. See `docs/spawn-turns.md`.
- Shared policy pinned to a revision (EK3-02, BRA-479): behind `BRAAVO_MCP_AUTHORITY_PREVIEW=1` (OFF) `braavo skills catalog --import-from micro-app` with `--company --agent --installation` prints one policy revision for the whole answer. `--revision <sha256>` requires that revision: a changed or unreadable policy shows no restriction and exits 8. An answer without a revision, or one that moves while several tools are read, is refused. Needs the platform change of the same item; an older platform reads as "could not be read".
- Usage reports to the platform (EK2-02 d, BRA-415): behind `BRAAVO_USAGE_REPORTS=1` (OFF) the daemon writes one record per customer-key provider call of a company before the call starts and reports it once to `/spend/usage-reports` (random call id, fixed body, token counts only; no prompt, reply, key or cost). 429 and outages are sent again later with the same body; 400, 404 and 409 are not. A failed report never stops or repeats the call and is shown as "not reported" in `braavo company usage`. With it on, a goal review carries a budget posture the platform checks against its own ledger. See `docs/usage-reports.md`.
- Computer executor client (EK2-04 b, BRA-450): behind `BRAAVO_EXECUTOR=1` (OFF) `braavo executor` enrolls this computer with a P-256 key in the OS credential store (no file fallback), takes one offered step of a named run, reads it with the signed `fetch` statement, checks the platform's dispatch proof and the consumed phone grant, runs one `ssh` or `docker run` command through `RemoteExecGate` at most once, settles it and reads it back; a doubtful result is reported as unknown. `BRAAVO_CODING_COMPLETION=1` (OFF) now signs coding completions with the enrolled key (KOD-09). This release pins no platform dispatch key, so every step is refused. See `docs/executor-client.md`.
- Waiting, explained: `braavo runs` and `braavo watch` say why a run is paused, and `braavo approve` says on the card and in the list why a question is asked again. On the board a typed line that is longer than the screen shows its newest words and the cursor.
- Automatic PR repair rounds follow the customer's real budget (KOD-04 b, BRA-466): the company's monthly budget is read from the platform before every turn (readable by company members, no change there), an unreadable budget or unknown price stops the repair, spend is counted per pull request and per company month in one shared folder instead of the checkpoint folder and also while no budget is set, a pull request budget is raised only by an explicit yes to the exact amount, and a customer-key model call with its own price can be passed in. Still no command that starts a repair round. See docs/repair-spend.md.
- Skill draft from a reviewed run (MAL-12, BRA-502): `braavo skills from-run <runId> --name <name> --out <new-folder>` accepts only a completed run with a receipt whose delivery was approved by someone who did not start it or work on it and is not in the job's recent edit history, and that was saved as a playbook (EK1-08). It writes a `SKILL.md` with the `permissions:` line (the tools the run really used), a `provenance.json` and a bundle in the registry's format. Unsigned unless `--sign-key <file> --publisher <handle>` is given; no key is looked up. Installs nothing, and refuses to write into a skills folder. See `docs/skill-from-run.md`. The platform's signed statement about the run is compared, stored and, with a pinned or named key, verified; `braavo skills check-draft <folder>` checks a draft offline. The draft's text is written as `SKILL.md.draft`, which no agent reads as a skill, and the registry's own keys cannot sign a draft.
- Skill install, update and recover are bound to the platform issuer (ENT-03, BRA-483): the CLI reads the permissions from the signed `SKILL.md`, shows them before the user agrees, asks `/skill-install/v1/decisions` with the signed-in token on an official host only, checks the decision against those permissions and hashes, and writes only after `/skill-install/v1/consume` answers `200 {"consumed":true}`. 404, replay, mismatch and network errors install nothing. Still closed: `BRAAVO_SKILL_STORE` and the platform flag are OFF. See `docs/skill-install-authority.md`.
- Registry key pin list with a signed rotation to an offline standby key (EK3-01 option J, BRA-371): the build pins an active and a standby SPKI (both public halves are built in; that alone opens nothing); a rotation signed by the standby key moves trust to it (`braavo skills rotate <file>`, stored and re-verified at start), after which the old active key no longer verifies. The statement is read from the registry (`GET /skills/key-rotation`). See `docs/key-rotation.md`.
- Pre-run cost offer and explicit approval for `braavo run` (MAL-02, BRA-426): behind `BRAAVO_RUN_COST_CONSENT=1` (OFF) the command asks the server for the run's upper cost limit, prints it (amount, or "unknown" with reasons; verified only when the server says so, unknown is never shown or sent as zero), requires the exact value (the amount, `unknown`, or `unknown-unbounded` when no task budget exists) typed or passed as `--approve-cost`, sends it with the start request, and refuses on mismatch or a changed offer. Needs platform #792. No server change.
- "May this run remember something?" (SOH-06): behind `BRAAVO_MEMORY_ASK=1` (OFF) `braavo run` asks in a terminal, as the web and the desktop do, whether the new run may keep something, and `braavo run-memory <runId>` asks later. One yes (`a1`) is good for one entry and five minutes and can be taken back (`r1`). The server names the questions (`GET /memory/options`) and takes the answer (`POST /memory/capture-consent`); where it names none, nothing is shown. What is typed before the question stands on the screen is no answer, and neither is `--yes`. In all 14 languages, in the words of the web.
- Source and signature chain of selected samples (EK3-03, BRA-480): `sampleProvenance()` offline report (source repo and commit, bundle and manifest hashes, signer key fingerprint, revocation list) for at most 5 named samples, all-or-nothing, reusing the EK3-01 catalog preview checks. No catalog opened, no real key, no network. Honest gap: no real signed sample exists yet; the synthetic pilot has a documented source but no signature. See `docs/sample-provenance.md`.
- External approval source and phone routing (DGR-04, BRA-423): a CLI employee's approval request is mirrored to a phone only after the daemon verifies it equals its own stored pending row of a live agent in that company (agent, company, tool, title, paths, action hash); otherwise the phone gets one fixed audit line, no card, and a phone approve stays refused. With owner pairing requested (`--pair-owner`, enrolled lease) a non-review approval request is posted only through the live owner mirror; with no live mirror (not opened, closed, revoked, expired) it is refused and never falls back to the account-wide relay. Ordinary events, the computer-only command review and non-paired daemons are unchanged. Flags OFF, no server change.
- Goal review budget hash reads the immutable `cost_event` (EK2-02, BRA-415): a goal task's provider and model are taken from the metered cost rows written under its completed dispatch run (company and assignee must match), not from the chat conversation, which a chat edit can re-stamp. A task with no completed dispatch or no metered row is refused for review. A goal that was already waiting from before this change, with no such record, stays refused until it is run again. `src/daemon/goal-review-budget.ts`, `DaemonStore.completedRunCosts`.
- Multi-turn goals follow the spending policy (KOD-11, BRA-420): the goal gate no longer demands local models and explicit company and agent budgets. Local models run unlimited; a customer-key model runs without a budget, and under a set company or agent budget every plan, step and check is held first (used up, unknown usage or no price stops the goal, worst case for the next call must fit). Platform, CUSTOM and Ollama/LM Studio cloud-named models are refused. The persisted turn cap, Stop and the independent-verification rule are unchanged, so a resumed goal keeps every limit. `src/daemon/goal-spend.ts`.
- Coding jobs from the phone (KOD-02): behind `BRAAVO_PHONE_CODE=1` together with `BRAAVO_WORK_COPIES=1` (OFF) `/code <project> <task>` in the chat with the computer starts a coding session there, in a work copy. Projects are allowed on the computer with `braavo code --phone-add <name> --budget <usd>`; a protected file, a risky change and every command wait for `braavo code --phone-answer <id>` on the computer. `docs/phone-code.md`.
- Local data and versions (DGR-02): `braavo doctor` says, without changing the file, whether the next daemon start opens, upgrades or refuses the local database, and `braavo daemon start` names the reason for a refusal. `docs/compatibility.md` lists which version reads which database, what each schema step adds, how to go back and the release channel.
- Sign-in surfaces follow the provider table (EK4-03, BRA-405): `braavo spawn --list` and the not-installed message offer a subscription sign-in only where `docs/subscription-policy.md` permits it (today `braavo spawn claude`); for the Codex launch they point to the customer's own API key or `braavo local` (the program, not Braavolabs, decides which login it bills). Release precondition unchanged: confirm Yula Lab's Anthropic Commercial Terms before `spawn claude` ships (`docs/subscription-policy.md`). No credential is read, no sign-in is started.
- `braavo setup` leads each first run to a next step: for a stored key without a default model it names the `--model` form, it names a key file, a stored key or a settings folder it cannot use, and `OLLAMA_HOST` may be written as `host`, `host:port` or `:port`.
- Subscription sign-in policy (MAL-10, BRA-404): a subscription is used only where the provider's official terms permit it (today only the unmodified `claude` binary via `braavo spawn claude`). `braavo spawn codex` and Claude Code, Codex and Gemini CLI employees need the customer's own API key or a local model, otherwise they are refused with a clear message. Dated provider table in `docs/subscription-policy.md`.
- `spawn --bridge` run and turn identity with an operation record (MOB-07, BRA-231): per-run id, wrapper turn ids, provider ids adopted only when the program reports them (source recorded per program), Stop and steer that name the run and refuse stale targets, local control socket. See `docs/spawn-turns.md`.
- Official ids for spawned runs, and run housekeeping (MOB-07 b, BRA-231): a `codex app-server` child's thread and Turn ids are adopted from its output (ids only, source recorded); opt-in `braavo spawn hook claude install|uninstall|status` adds a Claude Code `SessionStart` hook that reports the session id (no turn id exists); `braavo spawn prune` and every `--bridge` start remove old ended run records; a run whose braavo was SIGKILLed is shown as ended and `lost`, not running. Hook text is in all 14 languages. See `docs/spawn-turns.md`.
- `braavo spawn runs|stop|steer|queue` and the `--bridge` run record are now wired in; `steer --queue` binds an instruction to the turn current at receipt with a durable queued receipt, expires it (never retargets) if that turn is gone when it reaches the head of the queue, and `spawn queue <runId>` lists the ledger (SOH-04, BRA-525; relay v2 for phone commands still not on main).
- `braavo code --budget <usd>`: the coding model and the `--review-model` reviewer share one optional session budget (worst-case hold before each call, settled from reported usage, local models unlimited, platform keys and unpriced models under a budget refused), and a review result record is written next to the session checkpoints (KOD-10).
- Run accounting for the isolated-run comparison (EK2-08, BRA-465): `src/daemon/run-accounting.ts` binds a run to its task, models and settled per-call cost from a strict `run-account.v1` record (usage-report.v1 shape, MAL-01 #741). Unknown or open cost stays unknown, never zero; a total or a cost difference exists only when every call is settled with a known cost. `compareRuns` takes the records as an optional argument; the `braavo code --compare-runs` command is not changed and still prints cost as unverified. See `docs/run-accounting.md`.
- Spending rules for the automatic PR repair rounds (KOD-04, BRA-466): a platform-key route is refused before any state, claim or turn; local models are unlimited; a customer-key route is metered only when the customer set a budget, with a worst-case hold before every turn, a durable per-PR spent counter that never refunds or widens, and an unknown price treated as a stop, never as free. Live watcher and conflict handoff are unchanged. Internal simulation only, no provider call.
- Plan/spec review client for the phone-signed artifact review (KOD-07, BRA-434): owner-side outcome readback, publish and abort wiring against platform `artifact-review.v1`, off by default (`BRAAVO_ARTIFACT_REVIEW`) and not mounted in any command. Readback only inside the live 5-minute pairing session; never authorizes execution. See `docs/artifact-review-client.md`.
- The approval card for a CLI employee now says how big the change is and how the tests stand (BRA-236, phase 1):
  the files and the number of added/removed lines of the request, what the agent has already changed this turn, and the
  last test run it reported (`failed`/`passed`, runner name, counts; "not run since the last change"). Counts and paths
  only: no file content, diff text or test output. It is the agent's own report and the card says so; the approval
  itself is bound to the same action as before. Shown on the phone card, in the "approve on your computer" line and
  in `GET /v1/companies/:id/approvals` (new `summary` field). Needs no new phone app version.
- `braavo models --check-local` shows the result of our tool-call test beside a local model's declaration, for a model whose name and digest match a row of the table; `--json` gives it as `toolCallTest`. The table is still empty, so nothing new shows today.

### Fixed
- A provider name typed with capitals (`braavo keys add OpenAI`) is the same provider for every command. The message about a damaged session owner marker names the file.
- After a start, a task of an employee that was under way when the background program ended is closed, so it can be reopened and run.
- A phone coding job tells its end also when closing its work copy fails.
- `braavo daemon install` keeps `BRAAVO_GITHUB_CLIENT_ID` in the service.
- With `BRAAVO_GOAL_FINISH=1` (OFF) a goal can be checked and finished also when one of its steps was cut off by a Stop or the
  end of the background program and ran again. The cut call stays counted at its worst case. See `docs/goal-review.md`.
- The nightly memory consolidation works on new journal entries only: a night without one asks no model and archives nothing. What is written into a journal while the model works on the summary stays in it, and an entry changed in that time is left for the next night. Without a model the line that names the archive stands once in the journal.
  A long journal is brought under its size limit in one night, and entries that do not fit into the month's archive wait for the next month.
- Commands started at the same moment wait up to half a second for each other's short lock on the settings file. A lock that stays is refused.
- Links are followed the way the system follows them, everywhere in the program, and following one always ends.
  Ordinary links and typed folders lead where they did before.
- Background program: `braavo daemon install` keeps `BRAAVO_USAGE_REPORTS`, `BRAAVO_SPEND_HOLDS` and `BRAAVO_CALLER_IDENTITY`
  when they are on during the install. A question that did not reach the phone is sent again under the same id until it arrives
  or is answered. `braavo company task run`, a goal, a routine and a chat message
  wait for their answer however long the work takes.
  A Stop during the memory consolidation says what was already saved, and the rest is done after `resume`. The working-folder
  check of a CLI employee looks at each folder once, follows `..` in a link the way the system does and has one bound for all
  places of a request. A request that goes past it, or names a place that cannot be found (links in a circle, a way longer
  than the system takes, a folder you may not look into), is refused. A search on a managed computer is judged by the same rule, and a name with `..` behind a
  link counts for both places it can mean: where the system goes and where a program goes that tidies the name first.
  The folder an employee really works in is found once, when its program starts, and every name is judged from there. A question
  names that folder; when a link to it is turned while the question waits, only this computer can say yes.
  `braavo code --draft-review` also holds back a draft with a short password or one without a digit: a value after a name such as `password:` or `DB_PASSWORD=` that stands alone in
  its line, in quotes or in a setting, or that holds a digit or a sign. It lets through words of letters in the middle of a
  sentence, a value under 4 characters (6 for a key, secret or token), sizes, placeholders, describing words (`required`) and
  names in code (`config.password`), so read a draft before you send it.
- Coding jobs from the phone: a Stop also ends a job that stays on after its work, for one while it sends usage reports. Reports not sent yet stay on the computer and go with the next run.
- `braavo skills search|info|install|update|recover` now stop with a clear message before any network request while
  community skills are switched off (YENI-29, EK3-01; `BRAAVO_SKILL_STORE`, off), and those commands are left out of
  `braavo skills` usage. The daemon's daily revocation check waits for the same switch; `check` works for whoever
  already has a community skill. Your own skills (`list`, `show`, `add-dir`, `rm-dir`, `remove`) are unchanged.
- An answer for a question whose place can no longer be found closes it, and the phone says that nobody decided. In a draft,
  a quoted value that begins with `{` counts as a placeholder when braces hold all of it (`{name}`).

### Security
- `braavo code` sandbox (BRA-131): the macOS Seatbelt profile is deny-by-default; hooks run in the sandbox with an
  allowlisted environment (no API keys or tokens) and without network; without an OS sandbox hooks never run and a Linux
  coding run without bwrap refuses to start; protected paths (git, CI, package manifests) are never auto-applied by `--yes`.
- A memory note you saved only counts as yours while its text is exactly what the daemon wrote for you (BRA-293).
  Text changed by anything else (an editor, an agent's own file tool, a write that raced yours) makes the note
  "unknown". Until the note is saved again, a CLI employee whose policy is `edits` asks for approval on every
  task you start yourself (tasks from routines, triggers, the phone and goals already always ask); each note
  passes again once it has been saved once more, e.g. `braavo company memory edit company.md --text @company.md`.
  Notes saved after BRA-262 but before this carry no digest, so after the update ALL existing notes count as
  "unknown" until re-saved, and the memory list (API and `--json`) shows their source as `unknown`. Closes the gap that an employee whose working folder covers `~/.braavo` could
  rewrite its own note silently. Known limit: whether the desktop panel can re-save unchanged text is not
  verified here (its code is not in this repository); use the command above.
- Memory notes now record who wrote them (BRA-262, default reject). A CLI employee's
  `edits` policy is lowered to asking while the notes it starts with (company,
  department, its core note) include text that did not come from you typing it:
  text written through MCP, by a goal, over the phone relay or by a model, or a
  note written before this version (its origin is unknown). Saving a note again
  from the desktop app or `braavo` replaces the text and makes it yours again; a
  later outside append makes it untrusted again. The activity feed shows
  `edits-lowered` when this happens. Notes edited by hand in an editor keep the
  origin they had.

### Changed
- `braavo mcp`: a configured tool server gets the basic variables of the terminal and the ones named for it, not all of them. Name one with `braavo mcp add <name> --env <VARIABLE> -- <command>` (add the server again to change it); only the name is stored. A named variable that is not set is reported before the server starts, and a failed start or a tool error says how to name one. A server added before this version no longer gets a key that only stood in the terminal: add it again with `--env`. `mcp add` refuses a word it does not know before `--` instead of leaving it out.
- A CLI employee's `edits` approval policy (automatic edits inside its folder) now
  applies only to work you typed yourself (a task you create, a chat). Work from
  any other source (goals, MCP clients, triggers, routines, the phone, anything
  new or unknown) always asks before an edit (BRA-247, default reject). Before,
  only trigger tasks were lowered to asking.
- The board at 80 columns: a long approve or reject question takes the line above the keys, with yes and cancel below it, and a long title ends in `…`. The help screen lists its three commands below the label when one line does not hold both.
- `braavo direct groq` asks `openai/gpt-oss-20b` when no `--model` is given. The computer tools of `braavo mcp serve`
  (switch OFF) tell the agent that a click, a text or a key was sent and its effect not checked. The README describes the
  GitHub sign-in with your own GitHub App (`BRAAVO_GITHUB_CLIENT_ID`) and the permissions it needs, and a GitHub trigger
  names a missing permission.
- A session with `--copy` that is refused after its copy was made also removes a copy in which git alone changed
  files, for example through a line-end setting of the project. Work a person made stays.
- The README lists each runtime dependency and what it is used for, and the package description names them.
- A goal that is cut off when the background program ends waits, and `braavo company goal run <id>` goes on from its last finished
  step. Its used attempts and the cut model call stay counted. A result that was waiting for its check can still be checked.
- Background program: `braavo daemon install` keeps `BRAAVO_EXECUTOR` and `BRAAVO_GOAL_FINISH` when they are
  on during the install.

### Added
- Stop reaches goals, routines and trigger polls too, and a phone Stop of `braavo spawn --bridge`
  ends the whole process tree (BRA-231, parts 2 and 2b). While stopped the scheduler fires
  nothing, routine run-now and goal run answer 409, a running goal parks (resumable) and
  rss/web/github triggers are not polled. `spawn --bridge` now runs the vendor CLI in its own
  process group: a phone kill sends SIGTERM to the group, then SIGKILL after 2.5 s, and the
  phone is told; Ctrl-C and hangup in the terminal are forwarded to that group (a second
  press within 5 s kills it; SIGQUIT is forwarded too). The vendor CLI's group is swept with
  SIGKILL the moment the vendor CLI exits, and when braavo itself exits any other way, so a
  grandchild that ignored SIGTERM is not left behind. On Windows (no process groups) the vendor
  CLI is signalled alone. Known limits: if braavo itself is killed with SIGKILL the vendor CLI
  can outlive it; a vendor CLI that wants a terminal of its own (`/dev/tty`) finds none, because
  it now leads its own session; Ctrl-Z is not forwarded. The phone also hears "Stopped on this
  computer: n running, m approvals".
- Hard Stop for CLI employees and tasks (BRA-231): `braavo company stop` (and `POST /v1/stop`)
  ends every running task (the agent's whole process group: SIGTERM, then SIGKILL),
  cancels the model call, rejects every waiting approval and closes a persistent
  gate, so no queued or scheduled task starts. Only `braavo company resume` opens the
  gate again; a restart does not. Cancelling a RUNNING task (`PATCH` status
  `CANCELLED`) now stops it instead of answering 409.
- Draft check and phone answer: in quotes, a lookup or a call written as code (`{config['token']}`, `{getToken()}`, `{user?.token}`, `{token!r}`) counts as a place for a value, and a braced word with a sign stuck to its outer end (`_{word}`) counts as a value, except a template sign in front (`$`, `#`, `%`) or a sentence mark behind. A yes from the phone for a question that closes while it is being taken is answered with one line.
- Draft check: in quotes, a braced word that names a secret (`{password}`, `{token}`, `{api_key}`) counts as a place for a value also as Markdown bold (`**{token}**`), with `@` or `=` in front (`@{password}`, `=${password}`) or with `%` behind (`{token}%`).
- Phone approvals for CLI employees (`braavo daemon run --relay`, BRA-228, partial MOB-01).
  Pending approvals are shown on the phone and the phone's approve/reject settles
  only that request, once, on the same relay session; replayed, unknown or late
  commands are refused and the phone is told. Only a fetch that names no local
  path, or a read/search whose paths all stay inside the working folder (symlinks
  followed), can be approved from the phone; in practice that is the fetch, since
  reads inside the folder already run without asking. Everything else (commands,
  deletes, moves, every file edit including one that creates a new file, a read
  outside the folder or with no path, anything unrecognised) must be
  approved on the computer (`braavo company approve <id>`),
  and the phone is told so. A phone reject is always allowed. Decisions leave a
  receipt (who, what, when, request hash). `spawn --bridge` tells the phone that
  it has no approval gate.
- Community skills: `braavo skills search | info | install | update | remove |
  report | check`. A package is installed only when the registry's ed25519
  signature, the signed manifest (name, version, hashes of the bundle and every
  file) and the signed revocation list all check out. While community
  skills are switched on, the daemon checks the revocation list daily; a revoked skill is switched off, taken off every agent
  and reported in a notification.
- GitHub triggers: `braavo company trigger add github <owner/repo>` opens tasks
  for new issues, pull requests, comments, reviews, releases, discussions and
  failed workflow runs. Polling (Events API with ETags) by default; `--webhook`
  gives the trigger an HMAC-checked address on the daemon and a one-time secret.
  `braavo github login | status | logout` signs in with the device flow of
  your own GitHub App (`BRAAVO_GITHUB_CLIENT_ID`); the token stays in the OS keychain.
- Slack triggers: `braavo company trigger add slack` turns mentions of your
  Slack app and direct messages to it into tasks over Socket Mode (no public
  address). The answer is posted to the thread only after you approve it.
  `braavo slack connect | status | disconnect` keeps the tokens in the keychain.

### Changed
- The macOS keychain lookup no longer prints `security`'s "item not found" line.
- German texts of the command line address you with “du”.
- `direct` and `fix --via direct` default Anthropic to
  `claude-sonnet-5-5` (claude-3-5-sonnet is retired) and allow 4096 output
  tokens, since current models think before answering.

### Added
- `code --shell`: the coding agent can run commands (tests, builds) in an OS
  sandbox (macOS `sandbox-exec`, Linux `bwrap`): no network, writes only in
  the project, credential folders unreadable, no API keys in the
  environment, and a terminal confirmation for every command.
- Watch routines treat a price-only change back to a price set seen in the
  last 14 days as "recurring" (slow A/B tests): kept in the price history,
  no finding or notification.
- Competitor price history: watch routines record each page's price set as
  temporal facts (schema 3); `GET /companies/:id/prices`, `company prices`.
- `code --allow-web <domains>` (allowlisted web_fetch) and
  `code --review-model PROVIDER/model` (second model reviews each diff; a
  risky verdict always needs a human).
- Add `setup` (daemon, key names, local models, suggested model per tier,
  next step) and `models pull <name>` (pull into the local Ollama), and
  `chat export <id> [--format md|json]`.
- Add `code`: our own coding agent (read, search, edit, write inside one
  directory) on your own key or local model, with project instructions from
  `AGENTS.md`/`CLAUDE.md`, a diff and a confirmation for every write,
  `--plan` (read-only), and `code undo` from per-write checkpoints.
- Add `company`: create your local company from the seven starter agents
  (`init`, `hire`), see the org panel (`show`), tune agents (`set --model
  --effort --pause/--resume`), add competitor watch routines (`watch --urls
  @file`), run one now (`run`) and read findings (`findings`). The daemon
  gains `POST /companies/:id/hire`, `GET /companies/:id/panel` and
  `PATCH /agents/:id`, calendar routines in the routine's time zone, and web
  preflight that calls the model only when a watched page really changed.
- Add `chat`: multi-turn, streamed chat through the local daemon (`list`,
  `show`, `search`, `--continue`, piped input), models suggested from your own
  keys and pulled local models. The daemon gains the chat API shared with the
  desktop and mobile apps (docs/DAEMON-CHAT.md): conversations, SSE turns,
  abort, idempotent history import and search.
- Add `daemon run|start|install --relay`: opt-in phone chat over the existing
  relay protocol, one relay session per computer.
- Add `daemon run|start|stop|status`: the first slice of the local AI-company
  runtime — loopback-only token-authenticated API, owner-only SQLite store
  (companies, agents with reporting lines, routines and execution ledger,
  conversations with full-text search), and a 60 s scheduler with one
  catch-up run after sleep.
- The daemon now runs due routines for real: one streamed model call per run
  through the shared core client (Anthropic via the official SDK, OpenAI-
  compatible providers, Ollama/LM Studio), with per-agent effort, BYOK keys
  read from `braavo keys` and redacted from errors, and the reply stored as a
  searchable conversation plus a token cost event.
- Add `daemon install|uninstall` (macOS): a per-user LaunchAgent that starts
  the daemon at login and restarts it after a crash; `--dry-run` prints it.
- Add `monitor add|list|rm|check|log` (prototype): model-free web page change
  detection with an optional local Ollama summary of real changes only. Text or
  price mode, `--every` interval with `check --due` for cron/launchd, untrusted
  page content wrapping, 2 MB page cap, `0600` state under `~/.braavo/monitor/`.
  Human output is localized in all 14 languages.
- `monitor add --notify price,plans,promo,release,text` chooses what counts as a
  change per monitor (default: the four structural kinds). Signals come from page
  structure, not keywords; cookie/consent banners, `<time>` text and countdowns
  are ignored. Monitors and state saved by the first prototype keep working.

## 0.2.0 — release candidate

The latest published version is 0.1.1. Version 0.1.2 was prepared as a release
candidate but never published; its changes ship in 0.2.0. The minor version
reflects the raised Node.js requirement.

### Breaking
- Require Node.js 24.22.0 or later (`engines.node >=24.22.0`, previously `>=18`).
  CI runs on Node 24 LTS.

### Added
- Localize human CLI output in 14 languages: `tr`, `en`, `es-419`, `pt-BR`, `de`,
  `fr`, `ja`, `ar`, `it`, `ko`, `id`, `pl`, `hi`, `zh-Hans`. Select one with
  `--lang <code>` or set a default with `BRAAVO_LOCALE`; `--lang` wins. Unknown
  codes warn and fall back to English. Command names, JSON results, protocol
  values, and exit codes stay unchanged.
- Add accessible terminal themes: `BRAAVO_THEME=light|dark|system` selects a
  session-only foreground palette (explicit palettes target at least 4.5:1
  contrast). `NO_COLOR`/`BRAAVO_NO_COLOR` disable color and animation;
  `BRAAVO_REDUCED_MOTION` disables animation. Help prose wraps at the terminal
  width without splitting grapheme clusters.
- Add `cancel <researchId> --yes [--json]` for explicit research soft-cancellation,
  preserving the server's completed/failed status when work already finished.

### Fixed
- Bound request lifecycles with per-command deadlines.
- Stop local `ask`/`watch` waits on Ctrl-C with exit 130 and an explicit remote
  cancel/stop hint; do not implicitly cancel remote work.
- Keep polling with its original account, API, and persisted config owner;
  release interrupted delays and avoid an extra delay after the final attempt.
- Reject malformed start/stop/cancel acknowledgements and polling statuses;
  emit the actual started run response for `run --json`.
- Stop relay retries on malformed refresh JSON/data or persistence failure,
  while preserving retries for dropped network response bodies.
- Preserve transient authentication-refresh HTTP failures so a companion stream
  can reconnect after 408/429/5xx recovery; keep raw response handling and
  permanent authentication rejection behavior.
- Reconnect dropped companion command streams with bounded backoff, resume from
  the last delivered sequence, and suppress duplicate/stale replay commands.
- Stop retrying on terminal relay markers, permanent HTTP failures, unsubscribe,
  logout, or session replacement.

### Tests
- Exercise the compiled CLI's selection, polling, cancellation, Ctrl-C, terminal
  statuses, JSON output, and failure exits with isolated synthetic fixtures;
  cover account replacement and refresh protocol/persistence boundaries.
- Cover disconnect/replay, sequence dedup, terminal markers, cancellation,
  transient/permanent failures, and authentication refresh with injected streams.

### Security
- Upgrade the only runtime dependency, `zod`, from 3.x to 4.6 (GHSA-mrhx-c7xc-m3w5 /
  CVE-2023-54404: unbounded issue collection for oversized arrays). The relay
  protocol schemas have no array schemas, so the path was not reachable; the
  upgrade keeps the published package free of known advisories.
- Development toolchain: `vitest` 4.1.12 and `vite` 7.3.7 (dev-only advisories).

## 0.1.1 — release candidate

### Changed
- Add Braavolabs coin-inspired terminal activity with quiet non-TTY and no-color output.
- Print the package version for both `--version` and `-v`.
- Document config-over-environment API precedence and explicit custom-host trust.

### Fixed
- Return the documented authentication and local-usage exit codes.
- Apply a bare `--allow-custom-host` to the explicitly selected effective host,
  without carrying trust to a different host or allowing plaintext remote HTTP.
- Read the persisted MCP server registry in `doctor`.

### Tests
- Exercise the compiled CLI with isolated config and synthetic network responses;
  keep JSON output on stdout and diagnostics on stderr.

## 2026-07-18

### Changed
- **Forge → Braavolabs rebrand** (#2) — the two bins (`braavo` + `forge`) fold
  into a single `braavo` command; config moves to `~/.braavo`. The internal
  `src/forge/` module path is kept (not user-visible).

### Fixed
- Logout now sends the refresh token in the request body, with a shared-client
  drift-guard, so sign-out revokes server-side even with an expired access
  token (audit #1/C3) (#1).

## 2026-07-17

### Changed
- Extracted from the `braavolabs` monorepo into the standalone
  `kocakkmustafa/braavolabs-cli` repo, with its own CI (pnpm pinned via
  `packageManager`).

### Fixed
- Two live bugs from the ecosystem audit: `flag("true")` collapse and an eager
  auth-gate.
- R3 audit C3: `LoginResult` aligned to server truth; refresh token revoked on
  logout.

### Added
- `forge image` / `forge voice` / `media-key` — terminal surface for the media
  backend.

## 2026-07-15 → 2026-07-16

### Added
- Vibe-coding host bin: `forge local` + `forge direct` (Lane-A serverless
  BYOK), `forge spawn` (Lane-B safe-spawn adapter), `--repo` context + fix
  flow, and an MCP stdio client (P-C2 → P-C4).
- CLI reference manual; test coverage for args, client, renderers, key store.

## 2026-06-01 → 2026-07-03

### Added
- Initial `braavo` CLI (Pillar 7): `login`, `runs`, `run`, `steer`,
  `connections`; later `handoff` / `continue` / `handoffs` (E3).
