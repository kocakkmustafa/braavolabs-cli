/**
 * BRA-450 EK2-04: scoped authority for SSH and Docker execution. Its one caller is `executor-remote.ts`
 * (EK2-04 b), behind BRAAVO_EXECUTOR=1, OFF.
 *
 * The rule: reading is not running. A run location readback (`braavo runs --execution-host`), a host
 * disclosure, a review grant or an approval of a local command never authorizes `ssh` or `docker`.
 * Only an EXECUTE grant bound to one server-dispatched effect (effectId + opaque effectHash from the
 * MOB-04 executor contract), to this computer, to ONE target and to an exact list of operations does,
 * and only once, before it expires. Everything the reader cannot prove is a refusal.
 *
 * Scope of the guarantee: a decision function for a caller that routes EVERY shell command of an agent
 * through it; it is not a sandbox. It cannot see ssh_config, DOCKER_HOST/DOCKER_CONTEXT, scripts or a renamed
 * binary, so the caller must refuse those separately (recorded as remaining gap). The once-only record is in
 * memory (per gate instance, lost on restart); the durable once-only is the server settle, not this.
 *
 * The grant is an input this gate validates structurally; it does not verify a signature and never
 * fabricates a grant. `executor-client.ts` verifies the platform's dispatch proof before the fields get here.
 */
import { parseShell, simpleCommands } from "./approval-shell";

export type RemoteKind = "ssh" | "docker";
export type RemoteDenial =
  | "no_grant" | "read_only_not_execution" | "grant_malformed" | "wrong_kind" | "wrong_computer" | "expired"
  | "already_used" | "unparsed" | "compound" | "unsupported_syntax" | "forbidden_option" | "no_remote_command"
  | "target_not_granted" | "operation_not_granted" | "operation_forbidden" | "effect_mismatch" | "indirect_remote_tool" | "transfer_tool";

export interface RemoteExecGrant {
  mode: "read" | "execute";
  kind: RemoteKind;
  effectId: string;
  effectHash: string;
  computerId: string;
  /** SSH: accepted flags plus the exact `[user@]host` word. Docker: the exact container name (exec) or image (run). */
  target: string;
  /** Exact normalized operation lines: the SSH remote command, or `docker exec <container> <cmd...>` / `podman run <image> <cmd...>` (tool included). */
  operations: readonly string[];
  /** epoch ms */
  expiresAt: number;
}

export type RemoteDecision =
  | { remote: false }
  | { remote: true; allow: true; kind: RemoteKind; target: string; operation: string; effectId: string; /** The parsed words, for a caller that starts the program without a shell. */ argv: readonly string[] }
  | { remote: true; allow: false; reason: RemoteDenial; kind?: RemoteKind };

const DOCKER_TOOLS = new Set(["docker", "podman"]);
const TRANSFER_TOOLS = new Set(["scp", "sftp", "rsync", "sshfs", "docker-compose", "compose", "podman-compose", "kubectl", "nc", "ncat", "socat", "telnet", "rsh", "rlogin", "slogin", "mosh", "autossh", "plink", "dbclient", "nerdctl", "lima", "limactl", "colima", "ctr", "crictl", "lxc", "incus", "vagrant", "oc"]);
const REMOTE_WORD = /(?:^|[^a-z0-9_.-])(ssh|slogin|scp|sftp|rsync|sshfs|mosh|autossh|plink|dbclient|docker|podman|nerdctl|lima|limactl|colima|ctr|crictl|lxc|incus|vagrant|docker-compose|compose|podman-compose|kubectl|oc|nc|ncat|socat|telnet|rsh|rlogin)(?![a-z0-9_])/;
const SAFE_BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const SSH_FLAGS_NO_ARG = new Set(["-T", "-q", "-4", "-6"]);
const SSH_FLAGS_ARG = new Set(["-p", "-l"]);
const DOCKER_BAD_FLAG = /^(--privileged|--pid|--ipc|--uts|--userns|--network|--net|--cap-add|--device|--security-opt|--volume|--mount|--env-file|--add-host|--cgroupns|--volumes-from|--publish|--publish-all|--detach|--host|--context|--config|--tlsverify|-v|-p|-P|-d|-H|-c|-i|-t|-it|-ti)(?:=|$)/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A word's plain text, or null when it needs a shell to interpret (substitution, escapes, globs, nested quotes). */
function plain(text: string): string | null {
  if (!text || /[^\x20-\x7e]/.test(text)) return null; // empty, newline, NBSP, \v, \f: not what a remote shell would see as one plain word
  if (/^(?:''|"")$/.test(text)) return null;
 // a newline inside quotes is a second command on the remote shell
  if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
  if (/^"[^"$`\\]*"$/.test(text)) return text.slice(1, -1);
  return SAFE_BARE.test(text) ? text : null;
}
const norm = (s: string): string => s.trim().split(/\s+/).join(" ");

function checkGrant(g: unknown, now: number, effect: { effectId: string; effectHash: string }): RemoteDenial | RemoteExecGrant {
  if (!g || typeof g !== "object") return "no_grant";
  const x = g as Partial<RemoteExecGrant>;
  if (x.mode !== "execute") return x.mode === "read" ? "read_only_not_execution" : "grant_malformed";
  if (x.kind !== "ssh" && x.kind !== "docker") return "grant_malformed";
  if (typeof x.effectId !== "string" || !UUID.test(x.effectId) || typeof x.effectHash !== "string" || !x.effectHash || x.effectHash.length > 256) return "grant_malformed";
  if (typeof x.computerId !== "string" || !UUID.test(x.computerId)) return "grant_malformed";
  if (typeof x.target !== "string" || !x.target || !Array.isArray(x.operations) || !x.operations.length || x.operations.some(o => typeof o !== "string" || !norm(o))) return "grant_malformed";
  if (typeof x.expiresAt !== "number" || !Number.isFinite(x.expiresAt)) return "grant_malformed";
  if (x.expiresAt <= now) return "expired";
  // The server dispatch is the authority: the grant must name exactly the dispatched effect (opaque hash: compared, never recomputed).
  if (x.effectId !== effect.effectId || x.effectHash !== effect.effectHash) return "effect_mismatch";
  return x as RemoteExecGrant;
}

/** Classify ONE command line and decide it against the grant. Pure: no consumption (see RemoteExecGate). */
export function decideRemoteExec(command: string, grant: unknown, ctx: { now: number; computerId: string; effect: { effectId: string; effectHash: string }; used?: ReadonlySet<string> }): RemoteDecision {
  // Case-insensitive and quote/backslash-blind: macOS runs `SSH` and `s\sh` as ssh.
  if (!REMOTE_WORD.test(command.toLowerCase().replace(/['"\\$\r\n]/g, ""))) return { remote: false };
  const deny = (reason: RemoteDenial, kind?: RemoteKind): RemoteDecision => ({ remote: true, allow: false, reason, ...(kind ? { kind } : {}) });
  const parsed = parseShell(command);
  if (!parsed.ok) return deny("unparsed");
  const cmds = simpleCommands(command, parsed.toks);
  if (cmds.length !== 1) return deny("compound");
  const [cmd] = cmds;
  if (cmd.redirects.length) return deny("unsupported_syntax");
  if (cmd.args.some(w => w.hasSubst)) return deny("unsupported_syntax");
  // A comment or a trailing `&` or `;` is shown to the person but never sent: what is shown must be what runs.
  if (parsed.toks.some(tok => tok.type !== "word")) return deny("unsupported_syntax");
  const words: string[] = [];
  for (const w of cmd.args) { const p = plain(command.slice(w.start, w.end)); if (p === null) return deny("unsupported_syntax"); words.push(p); }
  const head = words[0]?.toLowerCase();
  if (head === undefined) return deny("unsupported_syntax");
  if (TRANSFER_TOOLS.has(head)) return deny("transfer_tool");
  const kind: RemoteKind | null = head === "ssh" ? "ssh" : DOCKER_TOOLS.has(head) ? "docker" : null;
  if (!kind) return deny("indirect_remote_tool"); // `sudo ssh`, `env docker`, `bash -c "ssh ..."`, `echo | nc`
  // Parse the operation first so that a refusal never depends on the grant's contents.
  let target: string; let operation: string;
  if (kind === "ssh") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      if (SSH_FLAGS_NO_ARG.has(words[i])) i++;
      else if (SSH_FLAGS_ARG.has(words[i]) && i + 1 < words.length) i += 2;
      else return deny("forbidden_option", kind); // -o -F -J -L -R -D -w -W -S -A -f -N -M -O -X -Y -i: config, proxy, forwarding, multiplexing
    }
    target = words[i] ?? "";
    if (!target || target.startsWith("-") || target.includes("=")) return deny("unsupported_syntax", kind);
    // The target is compared as one string: a flag value or host holding a space could spell another target.
    if (words.slice(1, i + 1).some(w => /\s/.test(w))) return deny("unsupported_syntax", kind);
    const rest = words.slice(i + 1);
    if (rest[0]?.startsWith("-")) return deny("forbidden_option", kind); // OpenSSH reads options after the host too
    if (!rest.length) return deny("no_remote_command", kind); // an interactive login is open-ended execution
    // ssh joins the words with spaces and the server's shell reads them again WITHOUT these quotes:
    // `rm "/a b"` would remove `/a` and `b`. Quotes with a meaning may only enclose the whole remote command.
    if (rest.length > 1 && rest.some(w => !SAFE_BARE.test(w))) return deny("unsupported_syntax", kind);
    operation = norm(rest.join(" "));
    // The accepted flags are part of the target identity: another port or login is another target.
    const flagsText = words.slice(1, i).join(" ");
    if (flagsText) target = `${flagsText} ${target}`;
  } else {
    if (words.slice(1, 3).some(w => DOCKER_BAD_FLAG.test(w)) || words.some(w => w.includes("docker.sock"))) return deny("forbidden_option", kind);
    const sub = words[1];
    if (sub !== "exec" && sub !== "run") return deny("operation_forbidden", kind); // build, cp, push, login, compose, system, ...
    if (words[2]?.startsWith("-")) return deny("forbidden_option", kind);
    target = words[2] ?? "";
    if (!target || words.length < 4) return deny("no_remote_command", kind); // `docker run image` runs the image's own entrypoint
    // Argv boundaries must survive: a quoted word holding spaces is another argv than the same words bare.
    if (words.some(w => /\s/.test(w))) return deny("unsupported_syntax", kind);
    operation = norm(words.join(" ")); // includes the tool: docker and podman are different runtimes
  }
  const g = checkGrant(grant, ctx.now, ctx.effect);
  if (typeof g === "string") return deny(g, kind);
  if (g.kind !== kind) return deny("wrong_kind", kind);
  if (g.computerId !== ctx.computerId) return deny("wrong_computer", kind);
  if (ctx.used?.has(g.effectId)) return deny("already_used", kind);
  if (g.target !== target) return deny("target_not_granted", kind);
  if (!g.operations.some(o => norm(o) === operation)) return deny("operation_not_granted", kind);
  return { remote: true, allow: true, kind, target, operation, effectId: g.effectId, argv: words };
}

/** Once-only wrapper: an allowed effect is consumed on the decision, so the same grant cannot run a second command. */
export class RemoteExecGate {
  private readonly used = new Set<string>();
  constructor(private readonly computerId: string, private readonly clock: () => number = Date.now) {}
  /** `effect` is what the server dispatched (executor contract readDispatch), never read from the grant itself. */
  authorize(command: string, grant: unknown, effect: { effectId: string; effectHash: string }): RemoteDecision {
    const d = decideRemoteExec(command, grant, { now: this.clock(), computerId: this.computerId, effect, used: this.used });
    if (d.remote && d.allow) this.used.add(d.effectId);
    return d;
  }
}
