import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInput } from "../../braavo";
import { daemonGrantAsk } from "../executor-ask";
import { dockerExec, dockerSocket } from "../executor-docker";
import { daemonPaths, ensureToken, writeState } from "../lifecycle";
import { Daemon } from "../server";
import { DaemonStore } from "../store";

// A local stand-in for the Docker Engine API on its own socket. No real Docker.
const frame = (stream: 1 | 2, text: string) => {
  const head = Buffer.alloc(8), data = Buffer.from(text);
  head[0] = stream;
  head.writeUInt32BE(data.length, 4);
  return Buffer.concat([head, data]);
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// The engine's socket is a file at a fixed place of Unix; Windows has none there, so this way is never taken on it.
describe.skipIf(process.platform === "win32")("docker exec through the engine API", () => {
  let dir: string, socket: string, server: Server, calls: { path: string; body: any }[];
  const id = randomBytes(32).toString("hex"), web = randomBytes(32).toString("hex");
  let engine: {
    create: number; start: number | "lost"; chunks: Buffer[]; hold?: boolean;
    /** Answers to the state question, the last one repeats. */
    state: (object | number | "lost")[];
    version?: unknown; container?: { status: number; Id?: string; Name?: string };
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "engine-"));
    socket = join(dir, "d.sock");
    calls = [];
    engine = { create: 201, start: 200, chunks: [frame(1, "file one\n"), frame(2, "warning\n")], state: [{ Running: false, ExitCode: 0 }] };
    server = createServer(async (req, res) => {
      let text = "";
      for await (const c of req) text += c;
      calls.push({ path: `${req.method} ${req.url}`, body: text ? JSON.parse(text) : undefined });
      const say = (status: number, body: object) => { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body)); };
      if (req.url === "/version") { say(200, { ApiVersion: "version" in engine ? engine.version : "1.52" }); return; }
      if (/\/containers\/[^/]+\/json$/.test(req.url!)) {
        const { status, ...found } = engine.container ?? { status: 200, Id: web, Name: "/web" };
        say(status, status === 200 ? found : { message: "No such container" });
        return;
      }
      if (req.url!.endsWith("/start")) {
        if (engine.start === "lost") { res.destroy(); return; }
        if (engine.start !== 200) { say(engine.start, { message: "no such program" }); return; }
        res.writeHead(200, { "Content-Type": "application/vnd.docker.raw-stream", Connection: "close" });
        for (const c of engine.chunks) { res.write(c); await new Promise(r => setImmediate(r)); }
        if (!engine.hold) res.end();
        return;
      }
      if (req.url!.endsWith("/json")) {
        const s = engine.state.length > 1 ? engine.state.shift()! : engine.state[0];
        if (s === "lost") res.destroy(); else if (typeof s === "number") say(s, {}); else say(200, { ID: id, ...s });
        return;
      }
      say(engine.create, engine.create === 201 ? { Id: id } : { message: "container web is not running" });
    });
    await new Promise<void>(r => server.listen(socket, r));
  });
  afterEach(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(dir, { recursive: true, force: true }); });
  const run = (over = {}) => dockerExec(socket, "web", ["ls", "-l"], () => true, { pollMs: 2, limitMs: 5_000, ...over });
  const starts = () => calls.filter(c => c.path.endsWith("/start")).length;

  it("creates, starts once, separates the streams and takes the exit code from the daemon", async () => {
    engine.state = [{ Running: true, ExitCode: null }, { Running: false, ExitCode: 3 }];
    expect(await run()).toEqual({ started: true, code: 3, digests: [sha("file one\n"), sha("warning\n")], stderr: "warning\n", output: "file one\nwarning\n" });
    expect(calls.map(c => c.path)).toEqual(["GET /version", "GET /v1.52/containers/web/json", `POST /v1.52/containers/${web}/exec`,
      `POST /v1.52/exec/${id}/start`, `GET /v1.52/exec/${id}/json`, `GET /v1.52/exec/${id}/json`]);
    expect(calls[2].body).toEqual({ AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, Privileged: false, Cmd: ["ls", "-l"] });
    expect(calls[3].body).toEqual({ Detach: false, Tty: false });
  });

  it("reads frames cut at any byte", async () => {
    engine.chunks = [...Buffer.concat([frame(1, "é1"), frame(2, "ü2"), frame(1, "")])].map(b => Buffer.from([b]));
    expect(await run()).toMatchObject({ code: 0, output: "é1ü2", stderr: "ü2" });
  });

  it("does not believe a closed stream while the command still runs", async () => {
    engine.state = [{ Running: true, ExitCode: null }];
    expect(await run({ limitMs: 60 })).toMatchObject({ started: true, code: null });
  });

  it("stops waiting at the limit when the stream never ends, without a second start", async () => {
    engine.hold = true;
    engine.state = [{ Running: true, ExitCode: null }];
    expect(await run({ limitMs: 60 })).toMatchObject({ started: true, code: null });
    expect(starts()).toBe(1);
  });

  it("asks once more at the limit: a stream that stays open does not hide the end", async () => {
    engine.hold = true;
    expect(await run({ limitMs: 60 })).toMatchObject({ started: true, code: 0 });
  });

  it("runs only in the container with exactly this name or id", async () => {
    // Docker answers to the first characters of an id too.
    for (const container of [{ status: 200, Id: "web".padEnd(64, "0"), Name: "/other" }, { status: 200, Id: web, Name: "/webserver" }, { status: 200, Name: "/web" }, { status: 404 }]) {
      engine.container = container;
      expect(await run()).toMatchObject({ started: false, code: null });
    }
    expect(calls.filter(c => c.path.startsWith("POST"))).toEqual([]);
    engine.container = { status: 200, Id: web, Name: "/other" };
    expect(await dockerExec(socket, web.slice(0, 11), ["ls"], () => true)).toMatchObject({ started: false });
    expect(await dockerExec(socket, web.slice(0, 12), ["ls"], () => true, { pollMs: 2 })).toMatchObject({ started: true, code: 0 });
  });

  it("starts nothing when the time of the approval passed while the daemon was slow, or without a version", async () => {
    expect(await dockerExec(socket, "web", ["ls"], () => false)).toMatchObject({ started: false, code: null });
    engine.version = "../x";
    expect(await run()).toMatchObject({ started: false, code: null });
    expect(starts()).toBe(0);
  });

  it("resolves a lost start reply from the daemon's state and never starts again", async () => {
    engine.start = "lost";
    engine.state = ["lost", { Running: false, ExitCode: 5 }];
    expect(await run()).toMatchObject({ started: true, code: 5 });
    // An exec that never began can look like exit 0 in other engines: no success without an accepted start.
    engine.state = [{ Running: false, ExitCode: 0 }];
    expect(await run()).toMatchObject({ started: true, code: null });
    engine.state = [{ Running: false, ExitCode: null }];
    expect(await run()).toMatchObject({ started: true, code: null });
    expect(starts()).toBe(3);
  });

  it("reports a program the container does not have as an ended command", async () => {
    engine.start = 400;
    engine.state = [{ Running: false, ExitCode: 127 }];
    expect(await run()).toMatchObject({ started: true, code: 127 });
  });

  it("calls a state it cannot get unknown", async () => {
    engine.state = [404];
    expect(await run()).toMatchObject({ started: true, code: null });
    engine.state = [{ ID: randomUUID(), Running: false, ExitCode: 0 }];
    expect(await run({ limitMs: 40 })).toMatchObject({ started: true, code: null });
  });

  it("knows that nothing ran when the exec was never created", async () => {
    for (const status of [404, 409, 500]) {
      engine.create = status;
      expect(await run()).toMatchObject({ started: false, code: null, output: "container web is not running" });
    }
    expect(await dockerExec(join(dir, "none.sock"), "web", ["ls"], () => true)).toMatchObject({ started: false, code: null });
    expect(starts()).toBe(0);
  });

  it("sees a socket, not a file with its name", () => {
    writeFileSync(join(dir, "file"), "");
    expect(dockerSocket(socket)).toBe(socket);
    expect(dockerSocket(join(dir, "file"))).toBeUndefined();
    expect(dockerSocket(join(dir, "missing"))).toBeUndefined();
  });
});

describe("the ask through the local daemon", () => {
  let dir: string, close: (() => Promise<void>) | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ask-")); });
  afterEach(async () => { await close?.(); close = undefined; rmSync(dir, { recursive: true, force: true }); });
  const assignment = randomUUID(), request = randomUUID();
  async function daemon(askGrant?: (a: string, r: string) => Promise<any>) {
    const paths = daemonPaths(dir), secret = ensureToken(paths), store = new DaemonStore(paths.db);
    const d = new Daemon({ store, token: secret, version: "test", askGrant });
    writeState(paths, { pid: process.pid, port: await d.listen(0), startedAt: new Date().toISOString(), version: "test" });
    close = async () => { await d.close(); store.close(); };
    return paths;
  }

  it("hands over the two ids and brings the answer back", async () => {
    const seen: string[][] = [];
    const paths = await daemon(async (...a) => { seen.push(a); return "sent"; });
    expect(await daemonGrantAsk(paths)(assignment, request)).toBe("sent");
    expect(seen).toEqual([[assignment, request]]);
  });

  it("says that there is no link without a daemon, or with one that has the feature off", async () => {
    expect(await daemonGrantAsk(daemonPaths(dir))(assignment, request)).toBe("unavailable");
    expect(await daemonGrantAsk(await daemon())(assignment, request)).toBe("unavailable");
  });

  it("treats a failure, a slow answer or an unknown word as lost", async () => {
    const answers = [async () => { throw new Error("broken"); }, async () => "yes", () => new Promise(() => {})];
    const paths = await daemon(() => answers.shift()!() as Promise<unknown>);
    for (let i = 0; i < 3; i++) expect(await daemonGrantAsk(paths, fetch, 300)(assignment, request)).toBe("lost");
  });
});

describe("braavo run --input", () => {
  it("reads JSON or a JSON file and starts nothing for anything else", () => {
    const dir = mkdtempSync(join(tmpdir(), "input-"));
    try {
      const step = { kind: "computer.remote-exec", remote: "ssh" };
      writeFileSync(join(dir, "step.json"), JSON.stringify(step));
      expect(runInput(JSON.stringify(step))).toEqual(step);
      expect(runInput("@" + join(dir, "step.json"))).toEqual(step);
      for (const bad of [true, "", "uptime", "@" + join(dir, "none.json")]) expect(() => runInput(bad)).toThrow(/Nothing was started/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("stays an empty input without the option", () => {
    expect(readFileSync("src/braavo.ts", "utf8")).toContain("flags.input === undefined ? {} : runInput(flags.input)");
  });
});
