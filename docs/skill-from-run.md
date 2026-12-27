# Skill draft from a reviewed run (MAL-12, CLI side)

`braavo skills from-run <runId> --name <name> --out <new-folder>` reads one platform run and writes a skill draft.
It installs nothing. Options: `--playbook <id>`, `--version <v>` (default 0.1.0), `--description <text>`,
`--sign-key <file> --publisher <handle>`, `--json`, and the global `--api <url>` with `--allow-custom-host`.

## What is accepted

All of these must hold, otherwise nothing is written:

1. The run is COMPLETED, was started by hand, every step completed, every approval was approved. A run is UNVERIFIED when no
   diff, test and pull request confirm its result. That is refused for a code job, and by this command also when the platform
   signs no statement, because only the platform can tell a code job. For any other job the command says that the result
   rests on the review alone, and `run.resultStatus` in `provenance.json` records it.
2. The review is independent. The delivery was approved by someone who does not own the run. The activity log shows exactly
   one start (`run.start`, or `job.started` for a plan card), by the owner, no owner change, and the same approval. The
   reviewer did nothing else on the run (steer, chat, retry, rerun and so on), decided no approval other than a spend
   approval, is not in the job's edit history, and nothing changed after the approval. Chat that reaches no agent (a message
   to a finished run, an edit of a message) counts neither as work nor as a change; an older platform does not say which
   it was, and then every chat message counts.
3. The evidence pack matches its own hash, is not truncated, its receipt says COMPLETED, and tests, when there are any, passed.
4. The run was saved as a playbook (EK1-08) after the approval, and the playbook's steps still match the captured digest.
   The playbook is searched in the run's workspace; the platform caps that list, so name it with `--playbook` if it is not found.
5. The platform's signed statement, when it gives one, says the same (see below).

A workspace with one person cannot pass rule 2. That is intended.

## Limits

- The platform must have `JOB_STATE_DUAL_WRITE` (receipts) and `PLAYBOOK_CAPTURE` on. Both are OFF by default, and without
  them every run is refused.
- What this command reads itself: the job's last 10 edits, and not who created the job or changed its agents. An edit by the
  reviewer after the run also refuses it: the check does not compare times. The platform's statement goes further: every
  recorded edit and the recorded creator count, and it says whether the reviewer set up or changed an agent of the run.
- One person with two accounts is not detected.
- An ordered-review verdict (`orderedReview.APPROVED`, `orderedReview.REJECTED`) is a yes or no and leaves the reviewer
  independent; choosing the reviewers does not. An older platform shows these names as `unknown`. An `unknown` action by
  `system` is ignored; one by the reviewer, or by anyone after the approval, refuses the run.
- A tool name that cannot be a skill permission (many `mcp_p_…` connector tools, or a name that is too long) refuses the run
  and is named in the message. It is never left out silently.

## What is written

- `skill/SKILL.md.draft`: name, description, the `permissions:` line and the frozen steps. The file has this name so that no
  agent reads it as a skill, wherever the folder is linked; in the bundle it is `SKILL.md`. The permissions are the tools with
  a completed call in the run. A run without any tool is refused, because a skill needs at least one permission (EK3-06). Only
  text fields of a step are copied; other settings are named in the command's notes. Text that looks like a secret is masked,
  but this is a safety net: read the draft before you share it. Paths and links made of ordinary words stay readable, so a
  secret that looks like such a path is not masked, nor are all words of a password with spaces. Masking can also hide some
  ordinary text, for example a word after `--token` or `Password:`.
  The user's name in a home path (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, also inside a longer path) is replaced
  and the rest of the path stays, except a long piece in it that looks like a key. These stay as they are: `/users/` in small
  letters, a relative path or a web address (`src/home/...`), a second home further down in the same path, the further words
  of a name with spaces (known only in a Windows path, and there only with a capital: `Mina Kaya`), and a name that stands
  anywhere else in the text. In a path from the root, the folder after `home` is taken for a name also when it is none
  (`/workspace/src/home/parts`).
- `skill/provenance.json`: host, run, commits (empty when the run made none), reviewer, starter, playbook, digests,
  permissions, and the platform's statement with its signature when there is one. It contains internal user ids, no names or
  e-mail addresses.
- `skill-package.json`: the bundle and its SHA-256, in the registry's format.

A folder inside a skills folder (`skills` in `.braavo`, `.claude`, `.codex` or `.agents`) is refused.
The folder is checked as typed and after each link on the way (also links whose target is missing), against the CLI's own skills folder and those of the home folder,
`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, the current folder and the projects added with `skills add-dir`. A link in a project this
CLI does not know, or inside a folder that is itself a link, is not found; there the file name above keeps the draft from
being read as a skill.

The commands speak the chosen language (`--lang`); the JSON output and the written files are always the same English text.

Exit codes: 3 when the platform does not accept the login, 6 when it does not know the run, 7 when it cannot be reached,
cannot say whether its key changed (`key-rotation.md`) or answers with another error, 8 when `check-draft` could not check a draft that this build should be able to check (see
below), 2 for a wrong option, 1 for every refusal.

## Signing the draft

Without `--sign-key` the package says `signed: false`. The key is an unencrypted ed25519 PKCS8 PEM file that only its owner
can read. No key is searched in the environment, the keychain or the configuration. The signature has the registry's manifest
form, so `verifyPackage` accepts it for exactly that public key. This build trusts only its pinned registry key, so a signature of
your own makes no skill installable here; install stays with the registry and the ENT-03 authority (`skill-install-authority.md`).
A run read from an unofficial host is never signed.

A signature says who holds the key, not that the registry scanned or approved the skill: `trust` is `COMMUNITY` and
`approvedAt` is the time of signing. The registry's own keys (the active and standby pins, and the
`BRAAVO_SKILL_REGISTRY_KEY` of a development registry in a build without an active pin) are refused: their signature would say that the registry approved
the draft.

## The platform's statement

`GET /marketplace/templates/playbooks/<id>/provenance` gives a statement (`braavo.run-provenance.v1`) that the platform makes
from its own records and signs with its registry key. `from-run` compares it with everything it read itself:

- same facts: the statement and its signature are stored unchanged in `provenance.json`;
- other facts, or a signature that does not fit the pinned key: nothing is written;
- the platform refuses (409, with a code such as `reviewer_edited_job`): nothing is written;
- no route, flag off, or no signing key (404, 503): the draft is written and says that there is no statement. The provenance
  is then what the platform answered to the signed-in user: evidence for a reviewer, not proof to a third party.

This build pins the registry key of Braavolabs and checks the statement of the official platform with it. The statement
of a self-hosted platform is signed with another key and is reported as not checked. The statement also says when the reviewer set up or changed an agent of the
run, and when nobody is recorded as the one who made the agent or the job; the command prints these as notes.

`braavo skills check-draft <folder> [--platform-key <base64>] [--json]` checks a draft folder without login or network: files,
hash, permissions, provenance, package signature and statement must agree. With `--platform-key` (the platform's public key,
base64 SPKI) it also checks the platform's signature: a draft without a statement, or with one that this key did not sign, is
refused. A file that is not part of the draft refuses the folder. A statement may hold printable ASCII only.

Without `--platform-key` and without a pinned key nothing is checked with a key: the command says so and ends with 0, because
the folder agrees with itself. That is no proof of who reviewed the run. A build with a pinned key uses it for every draft.
A draft that names Braavolabs as its host is then refused like above. The host is not signed, so a draft that names another
host is not trusted for it: when the pinned key does not verify its statement, the command says NOT CHECKED and ends with 8.
The same happens when the pinned key cannot be used because its rotation file is broken. After a key rotation the old key
no longer counts: check an older draft with `--platform-key <old key>`.

The platform's signature is about the run: who started and reviewed it, which steps (as a digest) and which tools. It does not
cover the text of `SKILL.md`, the skill's name or the host in `provenance.json`. Someone who rewrites those and the hash is not
detected by it, also with the platform's key. Only a package signature (`--sign-key`) covers the text.
