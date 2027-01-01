import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CTRL_C } from "../../test-support/platform";

// EK2-08 whole path with the compiled CLI: run twice, report, compare. Isolated home; the provider
// and the platform are scripted, so nothing real is reached and nothing is spent.
let build: string; let preload: string; let bin: string;
beforeAll(() => {
  build = mkdtempSync(join(tmpdir(), "braavo-accounts-"));
  bin = join(build, "dist", "braavo.js"); preload = join(build, "isolated.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(build, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(build, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const made = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(build, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 280000 });
  expect(made.status, made.stdout + made.stderr).toBe(0);
  writeFileSync(preload, `
const fs = require("node:fs"); const os = require("node:os"); const { join } = require("node:path");
os.homedir = () => process.env.TEST_HOME;
// Provider keys come from the isolated home on every system, never from a keychain.
const keys = require(${JSON.stringify(join(build, "dist", "forge", "keys.js"))}); const store = keys.makeKeyStore;
keys.makeKeyStore = () => store({ platform: "linux" });
const file = join(process.env.TEST_HOME, "platform.json");
let turn = 0;
globalThis.fetch = async (url, init = {}) => {
  const at = new URL(url); const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  fs.appendFileSync(join(process.env.TEST_HOME, "calls.log"), (init.method ?? "GET") + " " + at.host + at.pathname + "\\n");
  const hang = () => new Promise((_, reject) => { // until the Ctrl-C it sends itself arrives
    const alive = setTimeout(() => process.exit(99), 5000);
    init.signal.addEventListener("abort", () => { clearTimeout(alive); reject(init.signal.reason); });
    setImmediate(() => ${CTRL_C});
  });
  if (at.host === "api.groq.com") {
    if (turn && process.env.TEST_CUT === "fail") return json(400, { error: { message: "synthetic" } });
    if (turn && process.env.TEST_CUT === "stop") return hang();
    if (turn && process.env.TEST_CUT === "silent") return new Response("data: " + JSON.stringify({ choices: [{ delta: { content: "Do" } }] }) + "\\n\\n",
      { status: 200, headers: { "Content-Type": "text/event-stream" } });
    const delta = turn++ ? { content: "Done." } : { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: process.env.TEST_CONTENT }) } }] };
    return new Response(["data: " + JSON.stringify({ choices: [{ delta, finish_reason: turn > 1 ? "stop" : "tool_calls" }] }), "data: " + JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } }), "data: [DONE]", ""].join("\\n\\n"),
      { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }
  if (at.host !== "braavolabs.com" || at.pathname !== "/api/v1/spend/usage-reports") throw new Error("Unexpected request");
  const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  if (init.method === "POST") {
    if (process.env.TEST_INTERRUPT) return hang();
    const b = JSON.parse(init.body);
    stored.push({ callId: b.callId, route: b.route, provider: b.provider, model: b.model, inputTokens: String(b.inputTokens), outputTokens: String(b.outputTokens), costMicros: "300" });
    fs.writeFileSync(file, JSON.stringify(stored));
    return json(201, { status: "recorded", costMicros: "300" });
  }
  return json(200, { version: "usage-report-list.v1", reports: stored.filter(r => r.callId.startsWith(at.searchParams.get("source") + ".")), next: null });
};
`);
}, 300000);
afterAll(() => { if (build) rmSync(build, { recursive: true, force: true }); });

const claims = Buffer.from(JSON.stringify({ tenantId: "tenant", userId: "owner" })).toString("base64url");
function home() {
  const dir = mkdtempSync(join(build, "home-")); const config = join(dir, ".braavo");
  mkdirSync(config, { mode: 0o700 }); mkdirSync(join(dir, "left")); mkdirSync(join(dir, "right"));
  writeFileSync(join(config, "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: `x.${claims}.y`, defaultCompany: "cmp_1" }), { mode: 0o600 });
  writeFileSync(join(config, "keys.json"), JSON.stringify({ groq: randomUUID() }), { mode: 0o600 });
  return dir;
}
function braavo(dir: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ["--require", preload, bin, ...args], { cwd: dir, encoding: "utf8", timeout: 60000, input: "",
    env: { PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", TEST_HOME: dir, BRAAVO_NO_KEYCHAIN: "1", TEST_CONTENT: "one\n", ...env } });
  expect(r.error).toBeUndefined();
  return r;
}
const ON = { BRAAVO_USAGE_REPORTS: "1" };
function code(dir: string, side: string, env: Record<string, string>, extra: string[] = []) {
  const r = braavo(dir, ["code", "Write the file", "--model", "GROQ/m", "--dir", side, "--yes", ...extra], env);
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect(existsSync(join(dir, side, "a.txt")), r.stdout + r.stderr).toBe(true);
  return { ...r, id: readFileSync(join(dir, ".braavo", "checkpoints", "last"), "utf8").trim() };
}
const calls = (dir: string) => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : []);

it("runs, reports and compares with proof while the switch is on", () => {
  const dir = home();
  const a = code(dir, "left", ON); const b = code(dir, "right", { ...ON, TEST_CONTENT: "two\n" });
  expect([a.status, b.status], a.stderr + b.stderr).toEqual([0, 0]);
  expect(a.stderr).toContain("Usage reports: 2 reported · 0 not reported");
  const args = ["code", "--compare-runs", a.id, "left", b.id, "right"];
  const json = braavo(dir, [...args, "--json"], ON);
  expect(json.status, json.stderr).toBe(0);
  expect(JSON.parse(json.stdout)).toMatchObject({ shared: { different: 1 }, accounting: { source: "platform", sameTask: true, sameModels: true, costDeltaMicroUsd: "0",
    left: { calls: 2, costMicroUsd: "600" }, right: { calls: 2, costMicroUsd: "600" }, reasons: { left: null, right: null }, unbilledCalls: { left: 0, right: 0 } } });
  expect(braavo(dir, args, ON).stdout).toContain("Task, models and cost match the usage reports stored on the platform.");
  // The platform holds something else than this computer: nothing is proven any more.
  const file = join(dir, "platform.json"); const stored = JSON.parse(readFileSync(file, "utf8")); stored[0].model = "other"; writeFileSync(file, JSON.stringify(stored));
  const text = braavo(dir, args, ON).stdout;
  expect(text).toContain("Task identity, model and cost are unverified.");
  expect(text).toContain("A is not verified: the record differs from the platform's stored reports.");
  expect(text).not.toContain("match the usage reports");
}, 300000);

it("records, sends and says nothing new while the switch is off", () => {
  const dir = home();
  const a = code(dir, "left", {}); const b = code(dir, "right", { BRAAVO_USAGE_REPORTS: "true" });
  expect([a.status, b.status], a.stderr + b.stderr).toEqual([0, 0]);
  expect(a.stderr + b.stderr).not.toContain("Usage reports");
  const r = braavo(dir, ["code", "--compare-runs", a.id, "left", b.id, "right"]);
  expect(r.stdout.trim().split("\n")).toHaveLength(4);
  expect(r.stdout.trim().split("\n")[3]).toBe("Checkpointed text only. Task identity, model and cost are unverified.");
  expect(JSON.parse(braavo(dir, ["code", "--compare-runs", a.id, "left", b.id, "right", "--json"]).stdout)).not.toHaveProperty("accounting");
  expect(readdirSync(join(dir, ".braavo")).filter(f => f.startsWith("run-accounts"))).toEqual([]);
  expect(calls(dir).filter(c => !c.includes("api.groq.com"))).toEqual([]);
}, 300000);

it("keeps the result of the run when the user stops the sending, and keeps --evidence output clean", () => {
  const dir = home();
  const a = code(dir, "left", { ...ON, TEST_INTERRUPT: "1" });
  expect(a.status, a.stderr).toBe(0);
  expect(a.stderr).toContain("Usage reports: 0 reported · 2 not reported");
  expect(readFileSync(join(dir, "left", "a.txt"), "utf8")).toBe("one\n");
  const b = code(dir, "right", ON, ["--evidence"]);
  expect(b.status, b.stderr).toBe(0);
  expect(b.stderr).not.toContain("Usage reports");
  expect(JSON.parse(b.stdout)).toMatchObject({ run: "completed" });
  const compared = braavo(dir, ["code", "--compare-runs", a.id, "left", b.id, "right", "--json"], ON);
  expect(JSON.parse(compared.stdout).accounting.reasons).toEqual({ left: null, right: null });
}, 300000);

it("never proves a run that failed or was interrupted", () => {
  let dir = home();
  const cut = (side: string, how: string, extra: string[] = []) => {
    const r = braavo(dir, ["code", "Write the file", "--model", "GROQ/m", "--dir", side, "--yes", ...extra], { ...ON, TEST_CUT: how });
    expect(r.status, r.stdout + r.stderr).not.toBe(99);
    return { ...r, id: readFileSync(join(dir, ".braavo", "checkpoints", "last"), "utf8").trim() };
  };
  const failed = cut("left", "fail", ["--evidence"]); const stopped = cut("right", "stop");
  expect(failed.status, failed.stderr).toBe(1);
  expect(JSON.parse(failed.stdout).run).not.toBe("completed");
  const r = braavo(dir, ["code", "--compare-runs", failed.id, "left", stopped.id, "right", "--json"], ON);
  expect(JSON.parse(r.stdout).accounting.reasons, r.stderr).toEqual({ left: "not-finished", right: "not-finished" });
  // Without --evidence the error ends the command: its calls are sent first. One turn only: the answer was never read.
  dir = home();
  const plain = cut("left", "fail"); const short = cut("right", "", ["--max-turns", "1"]);
  expect(plain.status).toBe(1);
  expect(plain.stderr).toContain("Usage reports: 1 reported · 0 not reported");
  expect(short.stderr).toContain("Usage reports: 1 reported · 0 not reported");
  const again = braavo(dir, ["code", "--compare-runs", plain.id, "left", short.id, "right", "--json"], ON);
  expect(JSON.parse(again.stdout).accounting.reasons, again.stderr).toEqual({ left: "not-finished", right: "not-finished" });
}, 300000);

it("never proves a run whose last answer ended without its end", () => {
  const dir = home();
  const whole = code(dir, "left", ON); const cut = code(dir, "right", { ...ON, TEST_CUT: "silent" });
  const r = braavo(dir, ["code", "--compare-runs", whole.id, "left", cut.id, "right", "--json"], ON);
  expect(JSON.parse(r.stdout).accounting, r.stderr).toMatchObject({ source: "caller-supplied", reasons: { left: null, right: "not-finished" } });
}, 300000);

it("runs on when the record cannot be written", () => {
  const dir = home(); writeFileSync(join(dir, ".braavo", "run-accounts.db"), "not a database, but long enough to be read as one".repeat(100));
  const a = code(dir, "left", ON); const b = code(dir, "right", ON);
  expect([a.status, b.status], a.stderr).toEqual([0, 0]);
  expect(a.stderr).toContain("This run cannot be recorded. Its calls will not be reported.");
  const r = braavo(dir, ["code", "--compare-runs", a.id, "left", b.id, "right"], ON);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toContain("A is not verified: the record or the platform's stored reports could not be read.");
}, 300000);
