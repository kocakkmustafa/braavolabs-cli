# Computer execution from the CLI (EK2-04 b)

OFF. The command exists only with `BRAAVO_EXECUTOR=1`, and this release pins no
platform dispatch key, so it refuses every step even then. Synthetic tests
only. Contract: platform `packages/api/src/modules/run/executor-contract.md`.

## Commands

| Command | What it does |
|---|---|
| `braavo executor enroll --yes` | Creates a P-256 key in the OS credential store and enrolls this computer |
| `braavo executor status` | Shows the computer id |
| `braavo executor run <runId> <ssh:target\|docker-run:image\|docker-exec:container>...` | Takes one offered step of that run and runs its command on one of the named targets |
| `braavo executor release <runId> --yes` | Closes this computer's unknown steps of that run, so that they can be tried again. It undoes nothing. Without `--yes` it reports recorded results and lists the rest |
| `braavo executor recover` | Finishes the reporting of earlier steps; never runs anything |
| `braavo executor revoke --yes` | Revokes the computer on the server, then removes the key |

`run` exits 0 only when the server recorded this exact success.

`braavo daemon install` writes `BRAAVO_EXECUTOR` into the LaunchAgent when it is set
during the install; an agent installed before keeps what it had until it is installed
again.

## Before a command starts, all of this must hold

1. The key is enrolled for this API, tenant and user. Without a working OS
   credential store there is no key: no file fallback.
2. The claim was accepted, sequence 1 acknowledged and the lease not refused.
3. The work carries a dispatch proof of version 2 by a key pinned in
   `executor-dispatch-pins.ts`, for this tenant, user, computer, assignment,
   run, step, attempt and session, over exactly this step, this grant and its
   start window, no older than that window (60 s at most). Version 1 did not
   name the grant and is refused.
4. The work carries a consumed phone grant, and less than `startWithinMs`
   (never more than 15 s) has passed since the request was sent, on the
   monotonic and on the wall clock.
5. The user named the target on this computer, and `RemoteExecGate` allows the
   command once.
6. The effect was recorded in the journal (`~/.braavo/executor/<computer>/`,
   exclusive create, synced). The journal holds ids and hashes, no command. A
   linked journal folder or record is refused or not believed.

Otherwise nothing runs and nothing is settled. A step this computer took and
will not run (no approval in time, Ctrl-C, a refused command) is given back at
once (up to a minute when the server does not answer): the CLI ends the assignment and releases the effect as its owner, so the
step ends and its run can be retried. Given back before the server had
dispatched it, the step ends only when its time to be claimed is over (two
minutes by default). If the server cannot be reached for that,
the message names `braavo executor release`. That command first reports what the
journal knows: a recorded result is settled, never released. It cannot see
whether another window still runs the command, and says so. It finds only steps
of this computer's present enrollment: after `revoke` and a new `enroll` an older
one can be released only through the API.

A no on the phone is not told to this computer: it waits until its time limit
(6 minutes) or Ctrl-C, and then gives the step back. One exception to "nothing is
settled": when the last check before a `docker exec` starts finds the time over,
or the container cannot be used, the step is settled as failed, because it is
certain that nothing ran.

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
`default` context and never pulls. The program podman is refused; a podman
socket put in Docker's place would be used by `docker exec` (not tried). Windows is not supported.

`docker exec` does not use the docker client: the client exits 0 when the
stream closes while the command still runs, and 1 both for the command's error
and for its own. The command goes to the Docker Engine API on the fixed local
socket `/var/run/docker.sock` instead, in the daemon's own API version. The
container must have exactly the approved name (or id, 12 characters or more):
Docker alone would also take the first characters of another one's id. Then the
CLI creates the exec, checks once more that the approval's time has not passed,
starts it once and reads its state. Only the daemon's own record `Running: false` with an exit code is an
end: 0 is success, anything else a failure. A stream that closes, a lost start
reply or a state nobody can read is never success, and the command is never
started again. If the exec could not be created, nothing ran.

## The phone's approval

The phone link is an owner pairing session, and it lives in one window:

`BRAAVO_EXECUTOR=1 BRAAVO_PAIRING_OWNER=1 braavo daemon run --relay --pair-owner`

`braavo executor run` finds that daemon through its loopback port and token and
hands over two ids: the assignment and a request id (`POST /v1/executor/grant`).
The daemon proves the phone again, sends the request
(`POST /executor/v1/assignments/:id/grant`) and returns only `sent`, `refused`,
`lost`, `unavailable` or `unsupported` (not a step a terminal can ask for; the
CLI then gives it back at once). The pairing handle, the phone's ids and the challenge
never leave the daemon. One start keeps one request id, so an ask whose answer
was lost is repeated and still reaches the phone at most once. Without a link
the command says so, keeps waiting for its time limit and runs nothing.

The link closes 5 minutes after its password was entered, and a daemon opens it
once. Start `braavo executor run` first, then the link, then the pipeline.

The phone shows ssh or docker, the target and the whole command. The answer of
the daemon decides nothing: the command starts only on the signed work that the
platform releases after the phone's yes.

## Step input

`{"kind":"computer.remote-exec","remote":"ssh"|"docker","target","operations":[...],"command"}`

The format is the platform's (`executor-contract.md`, "Remote command input"):
printable ASCII only, bare or plainly quoted words, no wildcard, operator or
comment. ssh hands the words to the server's shell without their quotes, so a
quote with a meaning may only enclose the whole remote command:
`ssh host 'ls *.log'`. A step gets it as the input of the run (first step) or as
the output of the step before it, if that is this object and not a text of it. From the CLI:

`braavo run <pipelineId> --yes --input '{"kind":"computer.remote-exec","remote":"docker","target":"web","operations":["docker exec web ls"],"command":"docker exec web ls"}'`

`--input @file.json` reads it from a file. The step's configuration must have
`executionHost: "computer"`.

## Coding completion notices (KOD-09)

With `BRAAVO_CODING_COMPLETION=1`, `braavo code --start-code/--resume-code`
signs its completion with the enrolled key. It then needs a signed-in, enrolled
computer (enrolling needs `BRAAVO_EXECUTOR=1` once). The flag must be the same when a session is resumed.

## Open

- The key is in the credential store, not in a hardware key store: it is
  exportable by software running as the user.
- The translations were not read by a native speaker.
- No real SSH host, Docker daemon, device or live server was used.

## Proof of this computer, enrollment code and model grants (EK1-06)

`BRAAVO_CALLER_IDENTITY=1` (any other value: off). With it every signed-in POST,
PUT, PATCH and DELETE of the API client, except under `/auth/`,
`/device-pairing/` and `/executor/v1/`, carries `x-braavo-caller`, signed with
the enrolled key over the method, path and exact body. Each attempt has its own
request id. The account is read once per session and the credential store once
per process and account, so a running daemon sees an enrollment or revocation
made in another window only after its restart. Without a readable key
the request goes out without the header and the server decides.

`braavo daemon install` writes the switch into the LaunchAgent when it is set during the
install; an agent installed before keeps what it had until it is installed again.

Enrolling with the switch on names the app (`cli`) in the signed text.

A server can ask for a code that it sends to the person's verified e-mail
address, whatever the switch here says. In a terminal the CLI asks for the 8 digits; otherwise
finish with `braavo executor enroll --yes --code <8 digits>`. The key that waits
is kept for that. If the reply to an enrollment was lost, the next
`enroll` closes that key and starts with a new one, as before. The code is
never stored or printed; on the command line it is in the shell's history.

With the switch on, `braavo media-key` also has:

| Command | What it does |
|---|---|
| `grants [--json]` | Lists your connected apps and the model grants |
| `grant <applicationId> <provider> <model> [--voice <name>]` | Lets one app use one model. ELEVENLABS needs a voice; for GOOGLE_TTS the model is the voice |
| `revoke <grantId> --yes` | Ends a grant for good |

The phone link does not use the shared client; its requests, such as the paired
review that creates a run, are signed by the same rule. The artifact review's
own requests are not signed: they start no model, run or call.
