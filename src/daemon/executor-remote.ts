import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { z } from "zod";
import { dockerExec, dockerSocket } from "./executor-docker";
import type { EffectOutcome, Prepared, Work } from "./executor-client";
import type { RemoteExecGate, RemoteExecGrant, RemoteKind } from "./remote-exec-authority";

// EK2-04 b: one ssh or docker command as the effect of a computer step. The
// command, target and operations come from the step input, which the platform
// signed (dispatch proof, stepDigest); the effect id and hash from the same
// proof. RemoteExecGate decides, once. Two things the signed work cannot grant
// itself: the target must be one the user named on this computer for this
// start, and the program runs without a shell, a user config or the caller's
// environment, so an ssh_config, DOCKER_HOST or docker context cannot turn the
// approved target into another one.
//
// The input format is the platform's (executor-contract.md, "Remote command
// input"): printable ASCII only, so the phone shows every character of it.
const line = (max: number) => z.string().max(max).regex(/^[\x20-\x7e]+$/);
export const remoteInputSchema = z.strictObject({
  kind: z.literal("computer.remote-exec"),
  remote: z.enum(["ssh", "docker"]),
  target: line(300),
  operations: z.array(line(4_000)).min(1).max(20),
  command: line(4_000),
});

export interface RunResult {
  /** False only when the program certainly never started. */
  started: boolean;
  /** Null when it was killed or timed out. */
  code: number | null;
  /** SHA-256 of the complete stdout and stderr. */
  digests: [string, string];
  /** Last part of stderr and of the combined output. */
  stderr: string;
  output: string;
}
export type ContainerRun = (socket: string, container: string, cmd: readonly string[], mayStart: () => boolean) => Promise<RunResult>;
export type RemoteRun = (bin: string, args: readonly string[], env: Record<string, string>) => Promise<RunResult>;

// The server waits 10 minutes from its dispatch, which is before the phone
// approval: a late command can outlast that wait. Its step then reads as
// failed, but the effect still blocks a second dispatch until it is settled.
const RUN_LIMIT_MS = 540_000;
const KEEP = 64 * 1024;
const PLACES: Record<RemoteKind, readonly string[]> = {
  ssh: ["/usr/bin/ssh"], docker: ["/usr/bin/docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"],
};
// Fixed places only: PATH or a project folder never chooses the program.
export function findRemoteTool(kind: RemoteKind): string | undefined {
  return PLACES[kind].find(p => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } });
}

export function remoteEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: homedir(), LC_ALL: "C",
    ...(source.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: source.SSH_AUTH_SOCK } : {}) };
}

export function remoteArgs(kind: RemoteKind, argv: readonly string[]): string[] {
  if (kind === "ssh") {
    return ["-F", "none", ...["BatchMode=yes", "StrictHostKeyChecking=yes", "ClearAllForwardings=yes", "ForwardAgent=no", "ControlPath=none",
      "ConnectTimeout=15", "ServerAliveInterval=15", "ServerAliveCountMax=3"].flatMap(x => ["-o", x]), ...argv.slice(1)];
  }
  // `run` never fetches another image than the one already here.
  return ["--context", "default", argv[1], ...(argv[1] === "run" ? ["--pull=never"] : []), ...argv.slice(2)];
}

// Own process group: the terminal's Ctrl-C must not reach the program. The
// docker client would pass it on or stop waiting while the command in the
// container may be unfinished.
export const spawnRemote: RemoteRun = (bin, args, env) => new Promise(resolve => {
  const child = spawn(bin, args, { shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"], env, cwd: "/", windowsHide: true });
  const sums = [createHash("sha256"), createHash("sha256")];
  let started = false, stderr = "", output = "";
  child.once("spawn", () => { started = true; });
  const take = (index: 0 | 1) => (chunk: Buffer) => {
    sums[index].update(chunk);
    const text = chunk.toString("utf8");
    if (index === 1) stderr = (stderr + text).slice(-KEEP);
    output = (output + text).slice(-KEEP);
  };
  child.stdout.on("data", take(0));
  child.stderr.on("data", take(1));
  const timer = setTimeout(() => child.kill("SIGKILL"), RUN_LIMIT_MS);
  let ended = false;
  const end = (code: number | null) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    resolve({ started, code, digests: [sums[0].digest("hex"), sums[1].digest("hex")], stderr, output });
  };
  child.once("error", () => { if (!started) end(null); });
  child.once("close", end);
});

// `failed` lets the owner's retry dispatch the step again, so it is reported
// only when the program itself says the command ran and ended with an error,
// or never started. A connection error is unknown. `docker run` exits 255 without a
// word when it loses the daemon and 128+n after a signal.
const DOCKER_DOUBT = /error during connect|cannot connect to the docker daemon|error response from daemon|unexpected eof|connection (?:refused|reset)|context canceled/i;
// It also exits 1 with a message for a broken output stream while the container
// still runs. A command's own exit 1 with a message looks the same.
export function remoteOutcome(kind: RemoteKind, r: RunResult): "succeeded" | "failed" | "unknown" {
  if (!r.started) return "failed";
  if (r.code === null) return "unknown";
  if (r.code === 0) return "succeeded";
  if (kind === "ssh" ? r.code === 255 : r.code === 125 || r.code >= 128 || (r.code === 1 && r.stderr) || DOCKER_DOUBT.test(r.stderr)) return "unknown";
  return "failed";
}

// The exec's own record from the Docker daemon: an exit code there is the end
// of the command, whatever became of the connection.
export const containerOutcome = (r: RunResult): "succeeded" | "failed" | "unknown" =>
  !r.started ? "failed" : r.code === null ? "unknown" : r.code === 0 ? "succeeded" : "failed";

export function remoteEffects(o: {
  computerId: string;
  gate: RemoteExecGate;
  /** `ssh:<target>`, `docker-run:<image>` or `docker-exec:<container>`, named by the user on this computer. */
  targets: readonly string[];
  run?: RemoteRun;
  find?: (kind: RemoteKind) => string | undefined;
  exec?: ContainerRun;
  /** The local Docker daemon's socket, or undefined when there is none. */
  socket?: () => string | undefined;
  /** Told right before the start and right after the end; never blocks the effect. */
  onStart?: (command: string) => void;
  onOutput?: (text: string) => void;
}) {
  return (work: Work, deadline: { startBefore: number; mayStart?: () => boolean }): Prepared => {
    const parsed = remoteInputSchema.safeParse(work.step.input);
    if (!parsed.success) return { ok: false, reason: "unsupported_step" };
    const { remote, target, operations, command } = parsed.data;
    const grant: RemoteExecGrant = { mode: "execute", kind: remote, effectId: work.effectId, effectHash: work.effectHash,
      computerId: work.computerId, target, operations, expiresAt: deadline.startBefore };
    const decision = o.gate.authorize(command, grant, { effectId: work.effectId, effectHash: work.effectHash });
    if (!decision.remote) return { ok: false, reason: "not_a_remote_command" };
    if (!decision.allow) return { ok: false, reason: decision.reason };
    // podman reads its remote connection from its own config, which cannot be pinned here. The exact word only, as on the platform.
    if (decision.argv[0] !== remote) return { ok: false, reason: "unsupported_program" };
    // The phone finds the place in the command's own text (as the platform requires): no quotes up to there.
    const named = remote === "ssh" ? `ssh ${target} ` : `docker ${decision.argv[1]} ${target} `;
    if (!command.trim().split(/ +/).join(" ").startsWith(named)) return { ok: false, reason: "unsupported_syntax" };
    const place = remote === "ssh" ? "ssh" : decision.argv[1] === "exec" ? "docker-exec" : "docker-run";
    if (!o.targets.includes(`${place}:${decision.target}`)) return { ok: false, reason: "target_not_allowed_here" };
    let launch: () => Promise<RunResult>;
    if (place === "docker-exec") {
      const socket = (o.socket ?? dockerSocket)();
      if (!socket) return { ok: false, reason: "docker_missing" };
      launch = () => (o.exec ?? dockerExec)(socket, decision.target, decision.argv.slice(3),
        deadline.mayStart ?? (() => Date.now() < deadline.startBefore));
    } else {
      const bin = (o.find ?? findRemoteTool)(remote);
      if (!bin) return { ok: false, reason: "program_missing" };
      const args = remoteArgs(remote, decision.argv);
      launch = () => (o.run ?? spawnRemote)(bin, args, remoteEnv());
    }
    return { ok: true, start: async (): Promise<EffectOutcome> => {
      const running = launch();
      try { o.onStart?.(command); } catch { /* display only */ }
      const r = await running;
      try { o.onOutput?.(r.output); } catch { /* display only */ }
      const outcome = place === "docker-exec" ? containerOutcome(r) : remoteOutcome(remote, r);
      if (outcome === "unknown") return { outcome };
      return { outcome, resultHash: createHash("sha256").update(JSON.stringify(["braavo.executor-result", 1, work.effectId, outcome,
        r.started, r.code, ...r.digests]), "utf8").digest("hex") };
    } };
  };
}
