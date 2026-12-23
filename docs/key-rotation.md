# Registry key pin list and standby rotation (EK3-01 option J, BRA-371)

The build pins two registry public keys (base64 SPKI, ed25519):

- **active**: `SKILL_REGISTRY_PUBLIC_KEY` in `src/daemon/skill-registry-key.ts` (the key the live server signs with),
- **standby**: `SKILL_REGISTRY_STANDBY_KEY` in `src/daemon/skill-registry-pins.ts` (private half kept offline, same custody as the recovery copies in `reference/ek3-01-key-custody-options.md`).

Both values are **empty** in this build. The founder approves the real pins after the custody checklist (steps 1 to 10). With an empty active pin nothing changes: the market stays closed and no rotation can be used.

## Rotation

A rotation is a JSON statement signed by the **standby** private key:

```json
{ "version": 1, "kind": "registry-key-rotation", "from": "<active SPKI>", "to": "<standby SPKI>", "issuedAt": "<ISO time>" }
```

delivered as `{ "signedRotation": "<that text>", "signature": "<base64 ed25519>" }`. It is accepted only when `from` equals the pinned active key, `to` equals the pinned standby key, and the signature verifies with the standby key. So a stolen active key can neither forge nor stop it, and a lost active key can still be retired.

After a verified rotation only the standby verifies manifests and revocation lists on that machine; the old active key is not trusted again while the rotation file is present. A rotation file that exists but is damaged, unreadable or does not verify closes the market (fail closed); it never revives the old key. Deleting the file on purpose returns to the active pin (a local, user-level action). The rotation is stored in `~/.braavo/skills/.key-rotation.json` (re-verified at every start) and is applied with `braavo skills rotate <file>` (no network). The daemon re-reads it at every daily revocation check.

## How it reaches people

With both pins built in, `braavo skills store|search|info|install|update|recover|check` and the daily check of the daemon first read `GET /skills/key-rotation` (404: no change). A statement that verifies is stored and used at once; the registry is not asked again after that. A statement that does not verify, or an unclear answer, stops the command and changes nothing; `check` and the daemon still read the revocation list with the key they trust. `skills from-run` reads the change too on the official platform, because the platform signs its statement about a run with the same key. A build that has already taken the standby as its active key ignores the old statement. Without both pins no request is made. `braavo skills rotate <file>` stays for computers without a network. The server side is described in the platform repository, `docs/skill-registry-key-change.md`.

## Not in this change (gaps)

- A draft made with `from-run` before the change carries a statement of the retired key, so `check-draft` refuses it: make the draft again, or, if the old key was not stolen, name it with `--platform-key`.
- Skills installed before a rotation carry signatures of the old key: updates keep a backup with the "local changes" notice, and `recover` of a pre-rotation interrupted install is refused, until they are reinstalled under the new key.
- Custody and the checklist are in the vault note `reference/ek3-01-key-custody-options.md` (not in this repo).
- Real pin values (founder).
- Revoking a stolen key for users who never receive the rotation still needs a CLI release with new pins.
- Live signing with the standby and the drill with real keys (founder, live).
- A rotation file left on disk is treated as damage (market closed) when a build with other pins no longer matches it, unless a newer build has absorbed it (target is the active pin); an unpinned build with an old rotation file ignores the operator key until the file is deleted.
