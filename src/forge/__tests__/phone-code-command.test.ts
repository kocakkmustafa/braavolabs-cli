import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { EXIT } from "../exit-codes";

// KOD-02 whole path: the compiled CLI as a real daemon with `--relay`, and the real `braavo code` it starts. The
// relay and the models are stand-ins inside the processes: commands come from a file, events go to one. Nothing real is reached.
// A command needs a sandbox: macOS has one, Linux has bubblewrap, Windows none, so there no command runs.
const sandbox = process.platform === "darwin" || spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "true"]).status === 0;
if (!sandbox && process.env.BRAAVO_REQUIRE_BWRAP === "1") throw new Error("BRAAVO_REQUIRE_BWRAP=1 but bwrap cannot run here");
let build: string; let preload: string; let bin: string;
beforeAll(() => {
  build = realpathSync(mkdtempSync(join(tmpdir(), "braavo-phone-code-")));
  bin = join(build, "dist", "braavo.js"); preload = join(build, "isolated.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(build, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(build, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const made = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(build, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 280000 });
  expect(made.status, made.stdout + made.stderr).toBe(0);
  writeFileSync(preload, `
const fs = require("node:fs"); const os = require("node:os"); const { join } = require("node:path");
const HOME = process.env.TEST_HOME; os.homedir = () => HOME;
const keys = require(${JSON.stringify(join(build, "dist", "forge", "keys.js"))}); const store = keys.makeKeyStore;
keys.makeKeyStore = () => store({ platform: "linux" });
if (process.env.TEST_COPY_END_FAILS) {
  const copies = require(${JSON.stringify(join(build, "dist", "daemon", "work-copy-cli.js"))}); const opened = copies.openWorkCopy;
  copies.openWorkCopy = async (...a) => ({ ...await opened(...a), end: async () => { throw new Error("made-up failure"); } });
}
if (process.env.TEST_ANSWER !== undefined) {
  for (const io of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(io, "isTTY", { value: true });
  require("node:readline").createInterface = () => {
    const rl = new (require("node:events").EventEmitter)();
    rl.question = (text, answer) => { process.stderr.write(text + "\\n"); setImmediate(() => answer(process.env.TEST_ANSWER)); };
    rl.close = () => rl.emit("close");
    return rl;
  };
}
const real = globalThis.fetch; let turn = 0;
const sse = lines => new Response(lines.map(l => "data: " + l + "\\n\\n").join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const say = (delta, reason) => sse([JSON.stringify({ choices: [{ delta, finish_reason: reason }] }), "[DONE]"]);
globalThis.fetch = async (url, init = {}) => {
  const at = new URL(url);
  if (at.hostname === "127.0.0.1" && !["11434", "1234"].includes(at.port)) return real(url, init);
  if (at.host === "braavolabs.com" && at.pathname.endsWith("/relay/sessions")) return Response.json({ sessionId: "s1" });
  if (at.host === "braavolabs.com" && at.pathname.endsWith("/events")) { await new Promise(r => setTimeout(r, 60)); fs.appendFileSync(join(HOME, "events"), init.body + "\\n"); return Response.json({}); }
  if (at.host === "braavolabs.com" && at.pathname.endsWith("/commands")) {
    let sent = 0; let timer;
    return new Response(new ReadableStream({ start(c) {
      timer = setInterval(() => {
        const all = fs.existsSync(join(HOME, "commands")) ? fs.readFileSync(join(HOME, "commands"), "utf8").split("\\n").filter(Boolean) : [];
        for (; sent < all.length; sent++) c.enqueue(new TextEncoder().encode("id: " + (sent + 1) + "\\ndata: " + JSON.stringify({ ...JSON.parse(all[sent]), sessionId: "s1", seq: sent + 1, ts: new Date().toISOString() }) + "\\n\\n"));
      }, 20);
      init.signal?.addEventListener("abort", () => { clearInterval(timer); try { c.error(init.signal.reason); } catch {} });
    }, cancel() { clearInterval(timer); } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }
  if (at.host === "braavolabs.com" && at.pathname.endsWith("/spend/usage-reports")) {
    fs.appendFileSync(join(HOME, "reports"), init.body + "\\n");
    // A platform that never answers, and a request that no time limit ends: only the end of the process does.
    if (fs.existsSync(join(HOME, "silent"))) return new Promise(() => { setInterval(() => {}, 1000); });
    return Response.json({ status: "recorded", costMicros: null }, { status: 201 });
  }
  if (at.host !== "api.groq.com") return new Response("{}", { status: 404 });
  const body = JSON.parse(init.body);
  if (body.model === "reader") return say({ content: JSON.stringify(JSON.stringify(body.messages).includes("danger") ? { verdict: "risky", reason: "drops a table" } : { verdict: "ok", reason: "fine" }) }, "stop");
  const plan = JSON.parse(fs.readFileSync(join(HOME, "plan"), "utf8"));
  const text = JSON.stringify(body.messages);
  if (!turn) fs.appendFileSync(join(HOME, "started"), JSON.stringify({ pid: process.pid, text, tools: (body.tools ?? []).map(t => t.function.name) }) + "\\n");
  const step = plan[turn++];
  if (!step) return say({ content: "All done here." }, "stop");
  if (step === "hang") return new Promise((_, reject) => { const open = setInterval(() => {}, 1000); init.signal.addEventListener("abort", () => { clearInterval(open); reject(init.signal.reason); }); });
  return say({ tool_calls: [{ index: 0, id: "c" + turn, function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }, "tool_calls");
};
`);
}, 300000);
const daemons: ChildProcess[] = [];
afterEach(async () => {
  for (const child of daemons.splice(0)) if (child.exitCode === null && child.signalCode === null) { const gone = new Promise(r => child.once("close", r)); child.kill("SIGKILL"); await gone; }
});
afterAll(() => { if (build) rmSync(build, { recursive: true, force: true }); });

const ON = { BRAAVO_WORK_COPIES: "1", BRAAVO_PHONE_CODE: "1" };
const until = async <T>(get: () => T | undefined | false | null, what: () => unknown = () => ""): Promise<T> => {
  for (let i = 0; i < 1000; i++) { const value = get(); if (value) return value; await new Promise(r => setTimeout(r, 25)); }
  throw new Error(`it never came: ${what()}`);
};

function home(switches: Record<string, string> = ON) {
  const dir = mkdtempSync(join(build, "home-")); const project = join(dir, "my app");
  const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", HOME: dir, TEST_HOME: dir, GIT_CONFIG_NOSYSTEM: "1", BRAAVO_NO_KEYCHAIN: "1", NODE_OPTIONS: `--require "${preload.replace(/\\/g, "/")}"`, ...switches, ...extra });
  mkdirSync(join(dir, ".braavo"), { mode: 0o700 }); mkdirSync(project);
  const put = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });
  put(".braavo/keys.json", { groq: randomUUID() });
  put(".braavo/config.json", { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic-access" });
  put(".braavo/prices.json", { "GROQ/writer": { inputPerM: 1, outputPerM: 1 }, "GROQ/reader": { inputPerM: 1, outputPerM: 1 } });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: project, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q"); writeFileSync(join(project, "a.txt"), "original"); git("add", "."); git("commit", "-qm", "start");
  writeFileSync(join(project, "mine.txt"), "mine");
  const braavo = (args: string[], answer?: string, more: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: "utf8", timeout: 60000, input: "", env: env({ ...(answer === undefined ? {} : { TEST_ANSWER: answer }), ...more }) });
    expect(r.error).toBeUndefined();
    return r;
  };
  const lines = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
  const copies = () => (existsSync(join(dir, ".braavo-copies")) ? readdirSync(join(dir, ".braavo-copies"), { recursive: true }).map(String) : []);
  let daemonSaid = "";
  return {
    dir, project, git, braavo, copies,
    /** The daemon's own local address. */
    async local(method: string, path: string, body?: unknown) {
      const { port } = JSON.parse(readFileSync(join(dir, ".braavo", "daemon", "state.json"), "utf8"));
      const token = readFileSync(join(dir, ".braavo", "daemon", "token"), "utf8").trim();
      const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return [res.status, await res.json()] as const;
    },
    allow: (...more: string[]) => braavo(["code", "--phone-add", "shop", "--budget", "2", "--model", "GROQ/writer", ...more], "y"),
    plan: (...steps: unknown[]) => put("plan", steps),
    async daemon(relay = true) {
      const child = spawn(process.execPath, [bin, "daemon", "run", ...(relay ? ["--relay"] : [])], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: env() }); daemons.push(child);
      child.stdout.on("data", d => { daemonSaid += d; }); child.stderr.on("data", d => { daemonSaid += d; });
      await until(() => daemonSaid.includes(relay ? "Relay chat on" : "Daemon running"), () => daemonSaid);
      return child;
    },
    phone: (command: Record<string, string>) => appendFileSync(join(dir, "commands"), `${JSON.stringify(command)}\n`),
    answers: () => lines("events").filter(e => e.type === "agent-turn").map(e => e.summary as string),
    output: () => lines("events").filter(e => e.type === "output").map(e => Buffer.from(e.textB64, "base64").toString()).join(""),
    /** The last answer and the end of the session, in the order the relay got them. */
    ends: () => lines("events").filter(e => e.type === "agent-turn" || e.state === "ended").map(e => e.state ?? e.type).slice(-2),
    started: () => lines("started") as { pid: number; text: string; tools: string[] }[],
    questions: () => JSON.parse(braavo(["code", "--phone-questions", "--json"]).stdout).questions as { id: string; project: string; question: { kind: string; path?: string; command?: string } }[],
    async answered(n = 1) { return (await until(() => this.answers().length >= n && this.answers(), () => daemonSaid + this.output()))[n - 1]; },
    async asked(n = 1) { return (await until(() => { const ids = [...this.output().matchAll(/--phone-answer ([a-f0-9]{8})/g)].map(m => m[1]); return ids.length >= n && ids; }, () => daemonSaid + this.output()))[n - 1]; },
    untouched() {
      expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("original");
      expect(readdirSync(project).sort()).toEqual([".git", "a.txt", "mine.txt"]);
      expect(git("status", "--porcelain")).toBe("?? mine.txt");
      expect(git("log", "--oneline").split("\n")).toHaveLength(1);
    },
  };
}
const write = (path: string, content: string) => ["write_file", { path, content }];

it("a message starts a job in the allowed project: ordinary changes are made in a copy, and the person's folder stays as it is", async () => {
  const at = home();
  expect(at.allow().status).toBe(0);
  at.plan(["read_file", { path: "a.txt" }], write("a.txt", "work"));
  await at.daemon();
  at.phone({ type: "steer", message: "/code" });
  expect(await at.answered()).toContain("• shop · up to $2.00 per job");
  for (const message of ["/code other x", `/code ${at.project} x`, "/code ../shop x", "/code shop"]) at.phone({ type: "steer", message });
  await at.answered(5);
  expect(at.answers().slice(1).every(a => a.startsWith("error: "))).toBe(true);
  expect(at.started()).toEqual([]);
  at.phone({ type: "steer", message: "/code Shop --dir / --budget 900 write the file" });
  const end = await at.answered(6);
  expect(end).toMatch(/^Finished: shop\nChanged files \(1\): a\.txt\nSpent: .* of \$2\.00\nThe work lies in copy /);
  expect(end).toMatch(/All done here\.$/);
  expect(at.output()).toContain("· read_file a.txt"); expect(at.output()).toContain("· Changed: a.txt");
  expect(at.started()).toHaveLength(1);
  expect(at.started()[0].text).toContain("--dir / --budget 900 write the file");
  const copy = at.copies().find(path => path.endsWith("a.txt"))!;
  expect(readFileSync(join(at.dir, ".braavo-copies", copy), "utf8")).toBe("work");
  expect(at.copies().some(path => path.endsWith("mine.txt"))).toBe(false);
  at.untouched();
}, 60000);

it("a protected file and a change the second model calls risky wait for this computer; a yes from the phone does not count", async () => {
  const at = home();
  at.allow("--review-model", "GROQ/reader");
  at.plan(write("package.json", "{}"), write("a.txt", "danger\u202e\u001b[1A"), write("b.txt", "fine"));
  await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  const first = await at.asked();
  for (const actionId of [first, "c1"]) at.phone({ type: "approve", actionId });
  for (const message of ["y", "yes", `/code yes ${first}`, `/approve ${first}`]) at.phone({ type: "steer", message });
  await until(() => at.answers().length >= 2);
  expect(at.questions().map(q => [q.id, q.project, q.question.path])).toEqual([[first, "shop", "package.json"]]);
  for (const yes of ["true", 1, undefined]) expect((await at.local("POST", `/code-questions/${first}`, { yes }))[0]).toBe(400);
  expect((await at.local("POST", "/code-questions/00000000", { yes: true }))[0]).toBe(404);
  expect(at.questions()).toHaveLength(1);
  // No terminal, no answer; anything but a plain yes is a no.
  expect(at.braavo(["code", "--phone-answer", first]).stderr).toContain("needs a person at a terminal");
  expect(at.questions()).toHaveLength(1);
  const shown = at.braavo(["code", "--phone-answer", first], "sure");
  expect(shown.stderr).toContain("+{}");
  expect(shown.stdout).toContain("Answered: no.");
  const second = await at.asked(2);
  expect(at.braavo(["code", "--phone-answer", first], "y").stderr).toContain("no longer waits");
  const risky = at.braavo(["code", "--phone-answer", second], "y");
  expect(risky.stderr).toContain("risky · drops a table");
  expect(risky.stderr).toContain("+danger\\u{202e}\\u{1b}[1A"); expect(risky.stderr).not.toContain("\u202e");
  const end = await until(() => at.answers().find(a => a.startsWith("Finished: shop")), () => at.output());
  expect(end).toContain("Changed files (2): a.txt, b.txt");
  expect(end).toContain("Not done, because nobody said yes on this computer: package.json");
  expect(at.copies().some(path => path.endsWith("package.json"))).toBe(false);
  at.untouched();
}, 60000);

it.runIf(sandbox)("every command waits for this computer, and its text is shown only there", async () => {
  const at = home();
  at.allow();
  writeFileSync(join(at.dir, ".braavo", "hooks.json"), JSON.stringify({ postWrite: ["echo checked"] }));
  at.plan(["run_command", { command: "echo ran > one.txt" }], ["run_command", { command: "echo ran > two.txt" }], write("a.txt", "work"));
  await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  expect(at.braavo(["code", "--phone-answer", await at.asked()], "n").stderr).toContain("$ echo ran > one.txt");
  expect(at.braavo(["code", "--phone-answer", await at.asked(2)], "y").stdout).toContain("Answered: yes.");
  const end = await at.answered();
  expect(end).toContain("Commands run after a yes: 1.");
  expect(at.output()).toContain("· run_command\n"); expect(at.output()).toContain("· hook\n");
  expect(end).toContain("Not done, because nobody said yes on this computer: a command");
  expect(at.output() + end).not.toMatch(/echo|one\.txt|two\.txt/);
  expect(at.copies().filter(path => /(one|two)\.txt$/.test(path)).map(path => path.slice(-7))).toEqual(["two.txt"]);
  at.untouched();
}, 60000);

it("a stop from the phone ends the job, a second one runs only after it, and the end of the daemon ends a job too", async () => {
  const at = home();
  at.allow();
  at.plan(write("a.txt", "work"), "hang");
  const daemon = await at.daemon();
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  at.phone({ type: "steer", message: "/code shop go" });
  await until(() => at.output().includes("Changed: a.txt"));
  at.phone({ type: "steer", message: "/code shop again" });
  expect(await at.answered()).toMatch(/^error: A coding job already runs in shop/);
  at.phone({ type: "kill" });
  expect(await at.answered(2)).toMatch(/^Stopped: shop\nChanged files \(1\): a\.txt/);
  expect(at.started()).toHaveLength(1);
  await until(() => !alive(at.started()[0].pid), () => "the job lives");
  at.phone({ type: "steer", message: "/code shop once more" });
  const second = await until(() => at.started()[1]);
  // The change is made; what the chat says about it is still on its way.
  await until(() => at.copies().filter(path => path.endsWith("a.txt") && readFileSync(join(at.dir, ".braavo-copies", path), "utf8") === "work").length === 2);
  const gone = new Promise(resolve => daemon.once("close", resolve));
  expect(at.braavo(["daemon", "stop"]).status).toBe(0); await gone;
  const last = at.answers().at(-1)!;
  expect(at.answers()).toHaveLength(3);
  expect(last).toMatch(/^Stopped: shop\n/); expect(last).toContain("The work lies in copy ");
  expect(at.ends()).toEqual(["agent-turn", "ended"]);
  await until(() => !alive(second.pid));
  at.untouched();
}, 60000);

it("a stop after the end of a job ends it while it still sends usage reports, and the next run sends them", async () => {
  const at = home({ ...ON, BRAAVO_USAGE_REPORTS: "1" });
  const token = `x.${Buffer.from(JSON.stringify({ tenantId: "t1", userId: "u1" })).toString("base64url")}.x`;
  writeFileSync(join(at.dir, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token, defaultCompany: "c1" }));
  writeFileSync(join(at.dir, "silent"), "");
  at.allow();
  at.plan(write("a.txt", "work"));
  await at.daemon();
  const sent = () => (existsSync(join(at.dir, "reports")) ? readFileSync(join(at.dir, "reports"), "utf8").split("\n").filter(Boolean).map(l => (JSON.parse(l) as { callId: string }).callId) : []);
  at.phone({ type: "steer", message: "/code shop go" });
  const held = (await until(() => sent()[0], () => at.output()));
  expect(at.answers()).toEqual([]);
  const { pid } = at.started()[0];
  at.phone({ type: "kill" });
  expect(await at.answered()).toMatch(/^Stopped: shop\nChanged files \(1\): a\.txt\nSpent: \$\S+ of \$2\.00\n/);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, () => "the job lives");
  rmSync(join(at.dir, "silent"));
  at.phone({ type: "steer", message: "/code shop again" });
  expect(await at.answered(2)).toMatch(/^Finished: shop\n/);
  // The report that was on its way goes again under the same id.
  expect(sent().filter(id => id === held)).toHaveLength(2);
  at.untouched();
}, 60000);

it("when closing the copy fails the end is still told, so a stop ends a job that still sends usage reports", async () => {
  const at = home({ ...ON, BRAAVO_USAGE_REPORTS: "1", TEST_COPY_END_FAILS: "1" });
  const token = `x.${Buffer.from(JSON.stringify({ tenantId: "t1", userId: "u1" })).toString("base64url")}.x`;
  writeFileSync(join(at.dir, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token, defaultCompany: "c1" }));
  at.allow();
  at.plan(write("a.txt", "work"));
  writeFileSync(join(at.dir, "silent"), "");
  await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  await until(() => existsSync(join(at.dir, "reports")), () => at.output());
  const { pid } = at.started()[0];
  at.phone({ type: "kill" });
  expect(await at.answered()).toMatch(/^Stopped: shop\n[\s\S]*The work lies in copy /);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, () => "the job lives");
  at.untouched();
}, 60000);

it("on a managed computer no message starts a job", async () => {
  const at = home({ ...ON, BRAAVO_ACP_MANAGED: "org-1" });
  at.allow();
  await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  expect(await at.answered()).toMatch(/^error: This computer is managed/);
  expect([at.started(), at.copies()]).toEqual([[], []]);
}, 60000);

it("a job whose daemon was killed ends by itself", async () => {
  const at = home();
  at.allow();
  at.plan("hang");
  const daemon = await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  const { pid } = await until(() => at.started()[0]);
  daemon.kill("SIGKILL");
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, () => "the job lives");
  at.untouched();
}, 60000);

it("a stop while the copy is being made leaves no half copy behind", async () => {
  const at = home();
  writeFileSync(join(at.project, ".gitattributes"), "a.txt filter=slow\n"); at.git("add", ".gitattributes"); at.git("commit", "-qm", "filter");
  at.git("config", "filter.slow.smudge", "sleep 4; cat");
  at.allow();
  await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  await until(() => at.copies().some(path => path.endsWith(".gitattributes")));
  at.phone({ type: "kill" });
  expect(await at.answered()).toMatch(/^Stopped: shop\nNo file was changed\.\nSpent: \S+ of \$2\.00$/);
  expect(at.copies()).toEqual([]);
  expect(at.git("worktree", "list").split("\n")).toHaveLength(1);
  expect(at.started()).toEqual([]);
  expect(readFileSync(join(at.project, "a.txt"), "utf8")).toBe("original");
}, 60000);

it("a project is allowed only by a person at a terminal who was told what it means, with a cap and in a checkout", () => {
  const at = home();
  const list = () => JSON.parse(at.braavo(["code", "--phone-list", "--json"]).stdout).projects;
  const add = ["code", "--phone-add", "shop", "--budget", "2"];
  expect(list()).toEqual([]);
  for (const args of [["code", "--phone-add", "shop"], ["code", "--phone-add", "--budget", "2"], ["code", "--phone-add", "a/b", "--budget", "2"], ["code", "--phone-add", "shop", "--budget", "0"], ["code", "--phone-add", "shop", "--budget", "-1"],
    ["code", "--phone-add", "shop", "--budget", "x"], ["code", "--phone-add", "shop", "--budget"], ["code", "--phone-add=shop", "--budget", "2"], [...add, "--budget", "3"], [...add, "--yes"], [...add, "--model", "x"], [...add, "--json"],
    ["code", "task", ...add.slice(1)], ["code", "--phone-list", "x"], ["code", "--phone-remove"], ["code", "--phone-answer", "zz"]]) {
    expect(at.braavo(args, "y").status, args.join(" ")).toBe(EXIT.USAGE);
  }
  expect(at.braavo(add).stderr).toContain("needs a person at a terminal");
  expect(at.braavo([...add, "--dir", at.dir], "y").stderr).toContain("needs a git checkout");
  for (const model of ["NOPE/x", "GOOGLE/x", "ANTHROPIC/x"]) for (const option of ["--model", "--review-model"]) expect(at.braavo([...add, option, model], "y").stderr, model).toMatch(/not supported|no anthropic key/);
  for (const answer of ["", "n", "yes please"]) expect(at.braavo(add, answer).status).not.toBe(0);
  expect(list()).toEqual([]);
  const yes = at.braavo(add, "y");
  for (const part of ["up to $2.00", "works in a copy", "A yes from the phone does not count", "over the relay", at.project]) expect(yes.stderr).toContain(part);
  expect(yes.stderr.indexOf("does not count")).toBeLessThan(yes.stderr.indexOf("Allow this project?"));
  expect(list()).toEqual([{ name: "shop", root: at.project, capUsd: 2 }]);
  expect(at.braavo(["code", "--phone-remove", "SHOP"]).status).toBe(0);
  expect(list()).toEqual([]);
  expect(at.braavo(["code", "--phone-remove", "shop"]).status).not.toBe(0);
  // The inner session takes its task only from the daemon.
  expect(at.braavo(["code", "--phone-job", "x", "--yes"]).status).toBe(EXIT.USAGE);
  at.untouched();
}, 60000);

it("switched off, the chat answers as today, and neither the commands nor the help know of it", async () => {
  for (const off of [{}, { BRAAVO_PHONE_CODE: "1" }, { BRAAVO_WORK_COPIES: "1", BRAAVO_PHONE_CODE: "true" }] as Record<string, string>[]) {
    const at = home(off);
    expect(at.braavo(["code", "--phone-add", "shop", "--budget", "2"], "y").status).not.toBe(0);
    expect(existsSync(join(at.dir, ".braavo", "phone-projects"))).toBe(false);
    expect(at.braavo(["code", "--help"]).stdout).not.toContain("--phone");
  }
  expect(home().braavo(["code", "--help"]).stdout).toContain("--phone-add");
  const at = home({});
  mkdirSync(join(at.dir, ".braavo", "phone-projects"));
  writeFileSync(join(at.dir, ".braavo", "phone-projects", "shop.json"), JSON.stringify({ version: 1, name: "shop", root: at.project, capUsd: 2 }));
  at.plan();
  await at.daemon();
  at.phone({ type: "steer", message: "/code shop go" });
  await at.answered();
  expect(at.output() + at.answers().join()).not.toContain("Coding job");
  expect(at.copies()).toEqual([]);
  const closed = async (one: typeof at) => {
    expect(await one.local("GET", "/code-questions")).toEqual([404, { error: "not found" }]);
    expect(await one.local("POST", "/code-questions/abcd1234", { yes: true })).toEqual([404, { error: "not found" }]);
    expect(one.braavo(["code", "--phone-questions"], undefined, ON).stderr).toContain("runs without coding jobs from the phone");
  };
  await closed(at);
  const alone = home(); // switched on, but without the relay no phone is there
  expect(alone.braavo(["code", "--phone-questions"]).stderr).toContain("daemon is not running");
  await alone.daemon(false);
  await closed(alone);
  at.untouched();
}, 60000);
