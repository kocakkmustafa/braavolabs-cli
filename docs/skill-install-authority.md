# Skill install authority (ENT-03, CLI side)

`braavo skills install`, `update` and `recover` write a registry skill only after the platform issuer approved exactly that
package, and the approval was spent once. Platform contract: `docs/ent-03-skill-install-authority.md` in the platform repo.

1. The package (or the backup, for `recover`) verifies against the pinned registry key.
2. The permissions are read from the one `permissions:` line of the signed `SKILL.md` and printed (stderr) before
   the confirmation, also with `--yes` or `--json`. No line, two lines or an invalid identifier: refused before the question.
   The CLI identifier rules are slightly stricter than the platform's (for example a name starting with `token-`).
3. `POST /skill-install/v1/decisions` with operation, name, version, hashes and those permissions. Sent only with a
   signed-in token to an official Braavolabs host. Loopback and opted-in custom hosts are refused, and so is a session that
   another process signed out or changed meanwhile (checked again before step 5).
4. The answer must be a `201` with an exact `g28.v1` decision for this target, the same decision in a live approval, the same
   permissions in the same order, and a signed revocation list that verifies and does not name the package.
5. `POST /skill-install/v1/consume`. Only `200 {"consumed":true}` counts. Then the files are written.

Everything else installs nothing: 404 (issuer off or without a store), 409 (refused or replayed), any other status, a
mismatch, an expired approval, a network error. A lost `/consume` answer burns the approval; run the command again.

State: closed. The three commands need `BRAAVO_SKILL_STORE=1` (`skill-catalog.md`), the active registry key pin is empty in this build and the platform flag `SKILL_INSTALL_AUTHORITY` is OFF, so no
community skill can be installed yet. The desktop shows the verdict of each installed
community skill on the agent card (signed and unchanged, changed, revoked, or not checkable in this version).
