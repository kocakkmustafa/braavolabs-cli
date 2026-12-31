import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { EXIT } from "../exit-codes";

// SOH-06 whole path with the compiled CLI in an isolated home. The server is a stand-in, the terminal is a pipe that says
// it is one (keys arrive one by one, as in raw mode). Nothing real is reached.
let build: string; let preload: string; let bin: string;
beforeAll(() => {
  build = realpathSync(mkdtempSync(join(tmpdir(), "braavo-memory-")));
  bin = join(build, "dist", "braavo.js"); preload = join(build, "isolated.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(build, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(build, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const made = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(build, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 280000 });
  expect(made.status, made.stdout + made.stderr).toBe(0);
  writeFileSync(preload, `
const os = require("node:os"), fs = require("node:fs");
os.homedir = () => process.env.TEST_HOME;
if (process.env.TTY) {
  Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });
  Object.assign(process.stdout, { isTTY: true, columns: 200 });
}
let kept = { revision: null, state: "NONE", expiresAtMs: 0 };
globalThis.fetch = async (url, init = {}) => {
  const at = new URL(String(url)), path = at.pathname.replace("/api/v1", ""), body = init.body ? JSON.parse(init.body) : undefined;
  fs.appendFileSync(process.env.CALLS, JSON.stringify({ path, body }) + "\\n");
  const bearer = new Headers(init.headers).get("authorization");
  const send = (status, answer) => new Response(JSON.stringify(answer), { status });
  if (path === "/auth/refresh") return process.env.ENDS === "for good" ? send(401, { error: "nope" }) : send(200, { token: "renewed", refreshToken: "synthetic-3" });
  if (process.env.ENDS && path === "/memory/capture-consent" && bearer === "Bearer synthetic" && kept.asked) return send(401, { error: "nope" });
  if (path === "/pipelines/p1/run") return send(201, { id: "run-1", workspaceId: process.env.STARTED_IN || "co-1" });
  if (path === "/runs/run-1") return send(200, { id: "run-1", companyId: "co-1", status: "RUNNING", steps: [] });
  if (process.env.OLDER) return send(404, { error: "nope" });
  if (path === "/memory/options") return send(200, { version: "memory-options.v1", companyId: "co-1", capture: true, asks: [{ origin: "store_memory", type: "SEMANTIC" }] });
  if (process.env.HANGS && body?.action === "ACCEPT") return new Promise((_, no) => {
    process.stdout.write("SENT");
    init.signal.addEventListener("abort", () => no(init.signal.reason));
  });
  if (path === "/memory/capture-consent") {
    if (body.action !== "STATUS") kept = { revision: "00000000-0000-4000-8000-000000000001", state: body.action, expiresAtMs: body.action === "ACCEPT" ? Date.now() + 300000 : 0 };
    Object.defineProperty(kept, "asked", { value: true });
    return send(200, { version: "memory-capture.v1", ...kept });
  }
  return send(404, { error: "nope" });
};
`);
}, 300000);
afterAll(() => { if (build) rmSync(build, { recursive: true, force: true }); });

const ON = { BRAAVO_MEMORY_ASK: "1", TTY: "1" };
/** `keys`: what is typed as soon as the text before it stands on the screen, each once. */
async function braavo(args: string[], env: Record<string, string>, keys: [string, string][] = []) {
  const home = mkdtempSync(join(build, "home-")), calls = join(home, "calls.jsonl");
  mkdirSync(join(home, ".braavo"), { mode: 0o700 });
  writeFileSync(join(home, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: "synthetic", refreshToken: "synthetic-2" }), { mode: 0o600 });
  const child = spawn(process.execPath, ["--require", preload, bin, ...args], { cwd: home, timeout: 20000,
    env: { PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", TEST_HOME: home, CALLS: calls, BRAAVO_NO_KEYCHAIN: "1", ...env } });
  let out = "", err = "", from = 0;
  const left = [...keys];
  child.stdout.on("data", chunk => {
    out += chunk;
    for (let next = left[0]; next && out.indexOf(next[0], from) >= 0; next = left[0]) {
      from = out.indexOf(next[0], from) + next[0].length;
      child.stdin.write(next[1]);
      left.shift();
    }
  });
  child.stderr.on("data", chunk => { err += chunk; });
  if (!keys.length) child.stdin.end();
  const status = await new Promise(resolve => child.once("close", resolve));
  expect(left, out + err).toEqual([]);
  const sent = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as { path: string; body?: any }) : [];
  return { status, out, err, paths: sent.map(c => c.path), answers: sent.filter(c => c.body?.confirmed).map(c => c.body.action as string) };
}
const START = ["run", "p1", "--yes"], LATER = "Closing this question does not stop the run. To answer later: braavo run-memory run-1";

it("off: a start is what it was, and the command does not exist", async () => {
  for (const BRAAVO_MEMORY_ASK of ["", "true"]) {
    const started = await braavo(START, { TTY: "1", BRAAVO_MEMORY_ASK });
    expect(started).toMatchObject({ status: EXIT.OK, paths: ["/pipelines/p1/run"], err: "" });
    expect(started.out.trim().split("\n")).toHaveLength(1);
    const command = await braavo(["run-memory", "run-1"], { TTY: "1", BRAAVO_MEMORY_ASK });
    expect(command).toMatchObject({ status: EXIT.USAGE, paths: [] });
    expect(command.out).not.toContain("run-memory");
  }
}, 60000);

it("after a start the question comes, one yes goes out, and closing it leaves the run alone", async () => {
  const r = await braavo(START, ON, [["\n> ", "a1\r"], ["Take back", ""], ["\n> ", "q\r"]]);
  expect(r).toMatchObject({ status: EXIT.OK, answers: ["ACCEPT"], err: "" });
  expect(r.out).toMatch(/Run started: run-1[^]*May this run remember something\?[^]*A fact {3}\[a1\] Allow once[^]*\[r1\] Take back\n {4}Allowed until /);
  expect(r.out).toContain(LATER);
}, 60000);

it.each(["dumb", "xterm"])("what was typed while the run started answers nothing (%s)", async TERM => {
  const r = await braavo(START, { ...ON, TERM }, [["Run started", "a1\ra1\ra"], ["May this run", "1\ra1\ra1"], ["> ", "\r"], ["> ", "q\r"]]);
  expect(r).toMatchObject({ status: EXIT.OK, answers: [] });
}, 60000);

it("nobody is asked without a terminal, for JSON, by an older server or about another company", async () => {
  const json = await braavo([...START, "--json"], ON);
  expect(json).toMatchObject({ status: EXIT.OK, paths: ["/pipelines/p1/run"] });
  expect(JSON.parse(json.out).id).toBe("run-1");
  expect(await braavo(START, { BRAAVO_MEMORY_ASK: "1" })).toMatchObject({ status: EXIT.OK, paths: ["/pipelines/p1/run"] });
  const older = await braavo(START, { ...ON, OLDER: "1" });
  expect(older).toMatchObject({ status: EXIT.OK, err: "", paths: ["/pipelines/p1/run", "/runs/run-1", "/memory/options"] });
  const other = await braavo(START, { ...ON, STARTED_IN: "co-2" });
  expect(other).toMatchObject({ status: EXIT.OK, err: "", paths: ["/pipelines/p1/run", "/runs/run-1"] });
  for (const r of [older, other]) expect(r.out.trim().split("\n")).toHaveLength(1);
}, 60000);

it("Ctrl-C closes the question, says that the run goes on, and is no answer", async () => {
  const r = await braavo(START, ON, [["\n> ", "a1\u0003"]]);
  expect(r).toMatchObject({ status: EXIT.INTERRUPTED, answers: [] });
  expect(r.err).toContain(LATER);
}, 60000);

it("Ctrl-C while an answer is on its way does not say that it is gone", async () => {
  const r = await braavo(START, { ...ON, HANGS: "1" }, [["\n> ", "a1\r"], ["SENT", "\u0003"]]);
  expect(r.status).toBe(EXIT.INTERRUPTED);
  expect(r.err).toContain("Your answer may still have arrived. To look at it: braavo run-memory run-1");
  expect(r.err).not.toContain(LATER);
}, 60000);

it("the command asks later, takes a yes back, and wants one run and a terminal", async () => {
  const r = await braavo(["run-memory", "run-1"], ON, [["\n> ", "a1\r"], ["\n> ", "r1\r"], ["\n> ", "q\r"]]);
  expect(r).toMatchObject({ status: EXIT.OK, answers: ["ACCEPT", "REVOKE"] });
  const local = await braavo(["run-memory", "run-1", "--api", "https://api.example.invalid/api/v1", "--allow-custom-host"], ON, [["\n> ", "q\r"]]);
  expect(local).toMatchObject({ status: EXIT.OK, answers: [] });
  for (const args of [[], ["run-1", "run-2"], ["../x"], ["run-1", "--yes"], ["run-1", "--json"]]) {
    expect(await braavo(["run-memory", ...args], ON)).toMatchObject({ status: EXIT.USAGE, paths: [] });
  }
  expect(await braavo(["run-memory", "run-1"], { BRAAVO_MEMORY_ASK: "1" })).toMatchObject({ status: EXIT.CONFIRMATION_REQUIRED, paths: [] });
  expect(await braavo(["run-memory", "run-2"], ON)).toMatchObject({ status: EXIT.NOT_FOUND, paths: ["/runs/run-2"] });
  expect((await braavo(["run-memory", "run-1"], { ...ON, OLDER: "1" })).out).toContain("There is nothing left to ask about this run.");
}, 60000);

it("a sign-in that is renewed while the question stands goes on; one that ended says so", async () => {
  const renewed = await braavo(START, { ...ON, ENDS: "renewed" }, [["\n> ", "a1\r"], ["Take back", ""], ["\n> ", "q\r"]]);
  expect(renewed).toMatchObject({ status: EXIT.OK, err: "" });
  expect(renewed.paths.filter(p => p === "/auth/refresh")).toHaveLength(1);
  const ended = await braavo(START, { ...ON, ENDS: "for good" }, [["\n> ", "a1\r"]]);
  expect(ended.status).toBe(EXIT.AUTH);
  expect(ended.err).toContain("braavo login");
}, 60000);
