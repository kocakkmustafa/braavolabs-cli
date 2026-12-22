# Computer execution from the CLI (EK2-04 b)

OFF. The command exists only with `BRAAVO_EXECUTOR=1`, and this release pins no
platform dispatch key, so it refuses every step even then. Synthetic tests
only. Contract: platform `packages/api/src/modules/run/executor-contract.md`.

## Commands

| Command | What it does |
|---|---|
| `braavo executor enroll --yes` | Creates a P-256 key in the OS credential store and enrolls this computer |
| `braavo executor status` | Shows the computer id |
| `braavo executor run <runId> <ssh:target\|docker-run:image>...` | Takes one offered step of that run and runs its command on one of the named targets |
| `braavo executor recover` | Finishes the reporting of earlier steps; never runs anything |
| `braavo executor revoke --yes` | Revokes the computer on the server, then removes the key |

`run` exits 0 only when the server recorded this exact success.

## Before a command starts, all of this must hold

1. The key is enrolled for this API, tenant and user. Without a working OS
   credential store there is no key: no file fallback.
2. The claim was accepted, sequence 1 acknowledged and the lease not refused.
3. The work carries a dispatch proof by a key pinned in
   `executor-dispatch-pins.ts`, for this tenant, user, computer, assignment,
   run, step, attempt and session, at most 60 s old, over exactly this step.
4. The work carries a consumed phone grant, and less than `startWithinMs`
   (never more than 15 s) has passed since the request was sent, on the
   monotonic and on the wall clock.
5. The user named the target on this computer, and `RemoteExecGate` allows the
   command once.
6. The effect was recorded in the journal (`~/.braavo/executor/<computer>/`,
   exclusive create, synced). The journal holds ids and hashes, no command. A
   linked journal folder or record is refused or not believed.

Otherwise nothing runs and nothing is settled.

## After it started

The command never runs a second time. The program has its own process group:
the first Ctrl-C no longer stops it, a second one ends only `braavo` and leaves
the result unknown. Exit 0 is success; a normal error exit
is a failure. A kill, the 9 minute limit, ssh exit 255, docker exit 125, from
128 up or 1 with any error text, and docker connection errors are unknown and are not settled. The
server's own 10 minute wait starts before the phone approval, so its step can
read as failed while a late command still runs; the effect blocks a second
dispatch until it is settled, and a late success is adopted. A lost settlement reply is resolved by
reading the effect back; the same settlement may be sent again.

## The program

No shell. `ssh` and `docker` only from fixed system paths, with a small fixed
environment. ssh runs with `-F none`, strict host keys, batch mode and no
forwarding, so aliases from `~/.ssh/config` do not work. docker uses the local
`default` context and never pulls. podman is refused. Windows is not supported.

`docker exec` is refused before the start (`docker_exec_unproven`). The docker
client exits 0 when the stream closes while the command still runs, and 1 both
for the command's error and for its own, so its exit code proves neither success
nor failure. It needs the exec's own state from the Docker API.

## Step input

`{"kind":"computer.remote-exec","remote":"ssh"|"docker","target","operations":[...],"command"}`

This format is the client's own. The platform passes the step input through
unread, and its contract document does not describe the format yet.

## Coding completion notices (KOD-09)

With `BRAAVO_CODING_COMPLETION=1`, `braavo code --start-code/--resume-code`
signs its completion with the enrolled key. It then needs a signed-in, enrolled
computer (enrolling needs `BRAAVO_EXECUTOR=1` once). The flag must be the same when a session is resumed.

## Open

- The phone grant request (`POST /assignments/:id/grant`) needs the owner
  pairing handle, which lives inside the daemon's relay session. The client has
  the hook (`askGrant`), but the command does not ask yet: without a grant sent
  by another host it ends with `no_grant`.
- The dispatch proof does not cover the `grant` fields.
- The key is in the credential store, not in a hardware key store: it is
  exportable by software running as the user.
- The translations were not read by a native speaker.
- No real SSH host, Docker daemon, device or live server was used.
