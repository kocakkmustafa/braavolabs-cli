/**
 * Journey harness: the compiled CLI runs as a real child process from its own entry, against a made-up
 * world on loopback. Every other host a command calls is turned to that world too, so nothing leaves.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PRELOAD = `
const os = require("node:os");
os.homedir = () => process.env.HOME;
// The keychain of this computer stays out of the tests, and on a Mac the command line keeps keys nowhere else. So the made-up computer
// keeps them the way a Linux one does, whatever it runs on.
const keys = require("node:path").join(__dirname, "dist", "forge", "keys.js"), { makeKeyStore } = require(keys);
require(keys).makeKeyStore = deps => makeKeyStore({ platform: "linux", ...deps });
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
  // Loopback with a port is the made-up world itself or the local daemon. A local model's own port is made up too.
  const own = ["127.0.0.1", "localhost"].includes(url.hostname) && !["11434", "1234"].includes(url.port);
  if (own) return real(input, init);
  // The answer keeps the address that was asked, as a command checks where an answer came from.
  return real(process.env.JOURNEY_WORLD + "/outside/" + url.host + url.pathname + url.search, init)
    .then(res => Object.defineProperty(res, "url", { value: url.href }));
};
// Two programs started at the same moment: the first look at the other one's state finds nothing yet.
if (process.env.JOURNEY_EARLY_LOOK) {
  const fs = require("node:fs"), read = fs.readFileSync; let early = true;
  fs.readFileSync = (path, ...rest) => {
    if (early && String(path).endsWith("state.json")) { early = false; throw new Error("not there yet"); }
    return read(path, ...rest);
  };
}
if (process.env.JOURNEY_TERMINAL) for (const s of [process.stdin, process.stdout, process.stderr]) s.isTTY = true;
`;

export interface Call { method: string; path: string; body: any; auth: string }
export interface Reply { status?: number; body?: unknown; stream?: unknown[]; /** The answer begins and never ends. */ hold?: true }
export type Route = (call: Call) => Reply | undefined;

export interface World { url: string; api: string; calls: Call[]; close(): Promise<void> }

export async function world(route: Route): Promise<World> {
  const calls: Call[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      let body: unknown = raw;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { /* kept as text */ }
      const call = { method: req.method!, path: req.url!, body, auth: String(req.headers.authorization ?? req.headers["x-api-key"] ?? "") };
      calls.push(call);
      const reply = route(call) ?? { status: 404, body: { error: "not in this world" } };
      if (reply.hold) { res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders(); return; }
      if (reply.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(reply.stream.map(part => `data: ${JSON.stringify(part)}\n\n`).join("") + "data: [DONE]\n\n");
        return;
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, api: `${url}/api/v1`, calls, close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }) };
}

/** One answer of a made-up OpenAI-style model: words, or a single tool call. */
export function modelTurn(turn: string | { tool: string; input: unknown }): Reply {
  const delta = typeof turn === "string" ? { content: turn }
    : { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: turn.tool, arguments: JSON.stringify(turn.input) } }] };
  return { stream: [{ choices: [{ index: 0, delta, finish_reason: typeof turn === "string" ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 } }] };
}

export interface Result { status: number | null; stdout: string; stderr: string }
export interface RunOptions {
  env?: Record<string, string>;
  cwd?: string;
  /** A person at a terminal: each time the next question shows, its answer is typed. */
  answers?: Array<[RegExp, string]>;
  input?: string;
}

export function builtCli() {
  const root = mkdtempSync(join(tmpdir(), "braavo-journey-"));
  const preload = join(root, "preload.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(root, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const build = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(root, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 60_000 });
  if (build.status !== 0) throw new Error(build.stdout + build.stderr);
  writeFileSync(preload, PRELOAD);

  /** One person's computer: its own home folder and the made-up world it can reach. */
  function computer(at: World) {
    const home = mkdtempSync(join(root, "home-"));
    mkdirSync(join(home, ".braavo"), { mode: 0o700 });
    const env = (extra: Record<string, string> = {}) => ({
      PATH: process.env.PATH!, HOME: home, LANG: "C", TERM: "dumb", NO_COLOR: "1", BRAAVO_NO_KEYCHAIN: "1",
      BRAAVO_API_URL: at.api, JOURNEY_WORLD: at.url, NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, ...extra,
    });
    const run = (args: string[], o: RunOptions = {}) => new Promise<Result>((resolve, reject) => {
      const child = spawn(process.execPath, [join(root, "dist", "braavo.js"), ...args],
        { cwd: o.cwd ?? home, env: env({ ...(o.answers ? { JOURNEY_TERMINAL: "1" } : {}), ...o.env }) });
      let stdout = "", stderr = "", seen = 0;
      const waiting = [...(o.answers ?? [])];
      const typeAnswer = () => {
        const next = waiting[0];
        const found = next && next[0].exec((stdout + stderr).slice(seen));
        if (!found) return;
        seen += found.index + found[0].length;
        waiting.shift();
        child.stdin.write(`${next[1]}\n`);
        if (!waiting.length) child.stdin.end();
      };
      child.stdout.on("data", d => { stdout += d; typeAnswer(); });
      child.stderr.on("data", d => { stderr += d; typeAnswer(); });
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`braavo ${args.join(" ")} did not end\n${stdout}\n${stderr}`)); }, 60_000);
      child.on("error", reject);
      child.on("close", status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
      if (!o.answers) child.stdin.end(o.input ?? "");
    });
    return { home, run };
  }

  return { computer, remove: () => rmSync(root, { recursive: true, force: true }) };
}

export async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < (process.platform === "win32" ? 600 : 200); i++) { // starting git for the memory takes seconds there
    const found = await read();
    if (found) return found;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
