# Skill draft from a reviewed run (MAL-12, CLI side)

`braavo skills from-run <runId> --name <name> --out <new-folder>` reads one platform run and writes a skill draft.
It installs nothing. Options: `--playbook <id>`, `--version <v>` (default 0.1.0), `--description <text>`,
`--sign-key <file> --publisher <handle>`, `--json`.

## What is accepted

All of these must hold, otherwise nothing is written:

1. The run is COMPLETED (not UNVERIFIED), was started by hand, every step completed, every approval was approved.
2. The review is independent. The delivery was approved by someone who does not own the run. The activity log shows exactly
   one start (`run.start`, or `job.started` for a plan card), by the owner, no owner change, and the same approval. The
   reviewer did nothing else on the run (steer, chat, retry, rerun and so on), decided no approval other than a spend
   approval, is not in the job's edit history, and nothing changed after the approval. A chat message after the approval
   also counts as a change.
3. The evidence pack matches its own hash, is not truncated, its receipt says COMPLETED, and tests, when there are any, passed.
4. The run was saved as a playbook (EK1-08) after the approval, and the playbook's steps still match the captured digest.
   The playbook is searched in the run's workspace; the platform caps that list, so name it with `--playbook` if it is not found.

A workspace with one person cannot pass rule 2. That is intended.

## Limits

- The platform must have `JOB_STATE_DUAL_WRITE` (receipts) and `PLAYBOOK_CAPTURE` on. Both are OFF by default, and without
  them every run is refused.
- The edit history has only the last 10 edits and does not say who created the job. A reviewer who created it, or edited it
  earlier, is not detected. An edit by the reviewer after the run also refuses it: the check does not compare times.
  Changes to an agent (its prompt, model or tools) are not checked at all. One person with two accounts is not detected either.
- The platform shows some action names as `unknown` (for example an ordered-review verdict). One by `system` is ignored; one
  by the reviewer, or by anyone after the approval, refuses the run, because it cannot be told what was done.
- A tool name that cannot be a skill permission (many `mcp_p_…` connector tools, or a name that is too long) refuses the run
  and is named in the message. It is never left out silently.

## What is written

- `skill/SKILL.md`: name, description, the `permissions:` line and the frozen steps. The permissions are the tools with a
  completed call in the run. A run without any tool is refused, because a skill needs at least one permission (EK3-06). Only
  text fields of a step are copied; other settings are named in the command's notes. Text that looks like a secret is masked,
  but this is a safety net: read the draft before you share it. Paths and links made of ordinary words stay readable, so a
  secret that looks like such a path is not masked. Masking can also hide some ordinary text, for example a word after `--token`.
- `skill/provenance.json`: host, run, commits (empty when the run made none), reviewer, starter, playbook, digests, permissions.
  It contains internal user ids, no names or e-mail addresses.
- `skill-package.json`: the bundle and its SHA-256, in the registry's format.

A folder inside a skills folder (`skills` in `.braavo`, `.claude`, `.codex` or `.agents`) is refused, because the draft would be live at once.
The folder is checked as typed and after each link on the way (also links whose target is missing), against the CLI's own skills folder and those of the home folder,
`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, the current folder and the projects added with `skills add-dir`. A folder that another, unknown project links to is not detected.
Links inside a skills folder are found up to four levels deep, but not inside a folder that is itself a link.

The command speaks the chosen language (`--lang`); the JSON output and the written files are always the same English text.

Exit codes: 3 when the platform does not accept the login, 6 when it does not know the run, 7 when it cannot be reached or
answers with another error, 2 for a wrong option, 1 for every refusal.

## Signing

Without `--sign-key` the package says `signed: false`. The key is an unencrypted ed25519 PKCS8 PEM file that only its owner
can read. No key is searched in the environment, the keychain or the configuration. The signature has the registry's manifest
form, so `verifyPackage` accepts it for exactly that public key. This build pins no registry key, so no signature makes a
skill installable here; install stays with the registry and the ENT-03 authority (`skill-install-authority.md`).
A run read from an unofficial host is never signed.

A signature says who holds the key, not that the registry scanned or approved the skill: `trust` is `COMMUNITY` and
`approvedAt` is the time of signing. Do not sign drafts with the registry's own key before such a review exists.

The provenance is what the platform answered to the signed-in user. The platform does not sign it, so it is evidence for a
reviewer, not proof to a third party.
