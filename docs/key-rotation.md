# Registry key pin list and standby rotation (EK3-01 option J, BRA-371)

The build pins two registry public keys (base64 SPKI, ed25519):

- **active**: `SKILL_REGISTRY_PUBLIC_KEY` in `src/daemon/skill-registry-key.ts` (the key the live server signs with),
- **standby**: `SKILL_REGISTRY_STANDBY_KEY` in `src/daemon/skill-registry-pins.ts` (its private half is kept offline; until a rotation it signs nothing for the registry).

Both are public halves, and this build carries both. That opens nothing: community skills stay off until `BRAAVO_SKILL_STORE=1` (`skill-catalog.md`). `skills from-run --sign-key` refuses both keys, because a draft must not carry a registry signature. In a build without an active pin the standby alone does nothing: it verifies no manifest, revocation list or statement, no rotation can be used, and no request for one is made.

A pin is taken only from an authenticated public half, never from an answer of the registry. `src/daemon/__tests__/skill-registry-pins.test.ts` names the exact values, so a changed pin is always a visible change of two files.

## Rotation

A rotation is a JSON statement signed by the **standby** private key:

```json
{ "version": 1, "kind": "registry-key-rotation", "from": "<active SPKI>", "to": "<standby SPKI>", "issuedAt": "<ISO time>" }
```

delivered as `{ "signedRotation": "<that text>", "signature": "<base64 ed25519>" }`. It is accepted only when `from` equals the pinned active key, `to` equals the pinned standby key, and the signature verifies with the standby key. So a stolen active key can neither forge nor stop it, and a lost active key can still be retired.

After a verified rotation only the standby verifies manifests and revocation lists on that machine; the old active key is not trusted again while the rotation file is present. A rotation file that exists but is damaged, unreadable or does not verify closes the market (fail closed); it never revives the old key. Deleting the file on purpose returns to the active pin (a local, user-level action). The rotation is stored in `~/.braavo/skills/.key-rotation.json` (re-verified at every start) and is applied with `braavo skills rotate <file>` (no network). The daemon re-reads it at every daily revocation check.

## How it reaches people

With both pins built in and the store on (`BRAAVO_SKILL_STORE=1`, see `skill-catalog.md`), `braavo skills store|search|info|install|update|recover|check` and the daily check of the daemon first read `GET /skills/key-rotation` (404: no change). A statement that verifies is stored and used at once; the registry is not asked again after that. A statement that does not verify, or an unclear answer, stops the command and changes nothing; `check` and the daemon still read the revocation list with the key they trust. `skills from-run` reads the change too on the official platform, because the platform signs its statement about a run with the same key. With the store off, `check` (only while a community skill is installed), `from-run`, `company approve` on a managed computer and `skills bundle` (behind its own switch) still read it. A build that has already taken the standby as its active key ignores the old statement. Without both pins no request is made. `braavo skills rotate <file>` stays for computers without a network. The server side is described in the platform repository, `docs/skill-registry-key-change.md`.

## Limits

- A draft made with `from-run` before the change carries a statement of the retired key, so `check-draft` refuses it: make the draft again, or, if the old key was not stolen, name it with `--platform-key`.
- Skills installed before a rotation carry signatures of the old key: updates keep a backup with the "local changes" notice, and `recover` of a pre-rotation interrupted install is refused, until they are reinstalled under the new key.
- Revoking a stolen key for users who never receive the rotation still needs a CLI release with new pins.
- A rotation file left on disk is treated as damage (market closed) when a build with other pins no longer matches it, unless a newer build has absorbed it (target is the active pin); an unpinned build with an old rotation file ignores the operator key until the file is deleted.
