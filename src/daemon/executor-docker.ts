import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import type { RunResult } from "./executor-remote";

// EK2-04: `docker exec` through the Docker Engine API instead of the docker
// client. The client's exit code proves nothing for an exec (0 when the stream
// closes while the command still runs, 1 for its own errors too). The daemon
// keeps the state of the exec itself: only `Running: false` with an `ExitCode`
// from there is an end. The stream is output to show, never a verdict.
//
// Only the local daemon's fixed socket: DOCKER_HOST and docker contexts cannot
// turn the approved container into one on another machine. Docker also takes the
// first characters of an id as a name, so the container is looked up first and
// the exec is made for the full id of the one whose name is exactly this.
export const DOCKER_SOCKET = "/var/run/docker.sock";
const KEEP = 64 * 1024;
const REPLY_LIMIT = 1024 * 1024;

export function dockerSocket(path = DOCKER_SOCKET): string | undefined {
  try { return statSync(path).isSocket() ? path : undefined; } catch { return undefined; }
}

export interface DockerExecOptions { limitMs?: number; pollMs?: number; replyMs?: number }

function send(socketPath: string, method: string, path: string, body: unknown, timeoutMs: number): Promise<IncomingMessage> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, agent: false,
      headers: { Host: "docker", ...(text === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) }) } });
    const timer = setTimeout(() => req.destroy(new Error("timeout")), timeoutMs);
    req.once("response", res => { clearTimeout(timer); resolve(res); });
    req.on("error", e => { clearTimeout(timer); reject(e); });
    req.end(text);
  });
}

async function json(socketPath: string, method: string, path: string, body: unknown, timeoutMs: number): Promise<{ status: number; body: any }> {
  const res = await send(socketPath, method, path, body, timeoutMs);
  const timer = setTimeout(() => res.destroy(new Error("timeout")), timeoutMs);
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of res) {
      if ((size += c.length) > REPLY_LIMIT) throw new Error("too large");
      chunks.push(c);
    }
    return { status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") };
  } finally { clearTimeout(timer); }
}

/** Runs one command in a running container, once. `code` is the daemon's own record of the end; null: not known. */
export async function dockerExec(socketPath: string, container: string, cmd: readonly string[], mayStart: () => boolean, o: DockerExecOptions = {}): Promise<RunResult> {
  const until = performance.now() + (o.limitMs ?? 540_000), reply = o.replyMs ?? 15_000;
  const left = () => until - performance.now();
  const sums = [createHash("sha256"), createHash("sha256")];
  let stderr = "", output = "";
  const result = (started: boolean, code: number | null): RunResult =>
    ({ started, code, digests: [sums[0].digest("hex"), sums[1].digest("hex")], stderr, output });

  // Creating an exec runs nothing, so any failure up to here is "never started".
  let id: string, api: string;
  try {
    // The daemon's own version: a fixed one is refused once a daemon drops it.
    const version = (await json(socketPath, "GET", "/version", undefined, reply)).body?.ApiVersion;
    if (typeof version !== "string" || !/^1\.\d{1,3}$/.test(version)) return result(false, null);
    api = "/v" + version;
    const found = await json(socketPath, "GET", `${api}/containers/${encodeURIComponent(container)}/json`, undefined, reply);
    const full = found.body?.Id;
    if (found.status !== 200 || typeof full !== "string" || !/^[0-9a-f]{64}$/.test(full) ||
        (found.body.Name !== "/" + container && !(/^[0-9a-f]{12,64}$/.test(container) && full.startsWith(container)))) {
      stderr = output = typeof found.body?.message === "string" ? found.body.message.slice(0, 2_000) : "";
      return result(false, null);
    }
    const made = await json(socketPath, "POST", `${api}/containers/${full}/exec`,
      { AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, Privileged: false, Cmd: cmd }, reply);
    if (made.status !== 201 || !/^[0-9a-f]{64}$/.test(made.body?.Id ?? "")) {
      stderr = output = typeof made.body?.message === "string" ? made.body.message.slice(0, 2_000) : "";
      return result(false, null);
    }
    id = made.body.Id;
  } catch { return result(false, null); }

  // A slow daemon may have used up the time of the approval. An exec that is never started runs nothing.
  if (!mayStart()) return result(false, null);

  // Sent exactly once. From here on only the daemon's state of this exec counts.
  let accepted = false;
  try {
    const res = await send(socketPath, "POST", `${api}/exec/${id}/start`, { Detach: false, Tty: false }, reply);
    accepted = res.statusCode === 200;
    const timer = setTimeout(() => res.destroy(), Math.max(0, left()));
    try {
      // Frames: one byte stream (1 out, 2 err), three zero bytes, four bytes length, then the data.
      let head = Buffer.alloc(0), need = 0, index: 0 | 1 = 0;
      const decoders = [new TextDecoder(), new TextDecoder()];
      for await (const received of res as AsyncIterable<Buffer>) {
        if (!accepted) { output = (output + received.toString("utf8")).slice(0, 2_000); continue; }
        let chunk = received;
        while (chunk.length) {
          if (!need) {
            const take = 8 - head.length;
            head = Buffer.concat([head, chunk.subarray(0, take)]);
            chunk = chunk.subarray(take);
            if (head.length < 8) break;
            index = head[0] === 2 ? 1 : 0;
            need = head.readUInt32BE(4);
            head = Buffer.alloc(0);
            continue;
          }
          const part = chunk.subarray(0, need);
          chunk = chunk.subarray(part.length);
          need -= part.length;
          sums[index].update(part);
          const text = decoders[index].decode(part, { stream: true });
          if (index === 1) stderr = (stderr + text).slice(-KEEP);
          output = (output + text).slice(-KEEP);
        }
      }
    } finally { clearTimeout(timer); }
  } catch { /* the stream broke or the start reply was lost: ask for the state */ }

  // Asked at least once, also when the stream lasted until the limit: the daemon may hold the end already.
  for (;;) {
    const last = left() <= 0;
    try {
      const { status, body } = await json(socketPath, "GET", `${api}/exec/${id}/json`, undefined, last ? Math.min(reply, 5_000) : Math.min(reply, Math.max(1, left())));
      if (status === 404) return result(true, null); // the daemon forgot it: nothing can be proven any more
      if (status === 200 && body?.ID === id && body.Running === false) {
        // An exec that never started has no exit code, or 0 in other engines: 0 counts only after an accepted start.
        return result(true, Number.isInteger(body.ExitCode) && (body.ExitCode !== 0 || accepted) ? body.ExitCode : null);
      }
    } catch { /* ask again until the limit */ }
    if (last) return result(true, null);
    await new Promise(r => setTimeout(r, Math.max(0, Math.min(o.pollMs ?? 1_000, left()))));
  }
}
