import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { EXIT } from "../exit-codes";
import { typedFolder } from "../../daemon/work-copy-cli";
import { CTRL_C, WINDOWS } from "../../test-support/platform";

// KOD-06 whole path with the compiled CLI in an isolated home and a throw-away repository. The provider is
// scripted: one write (or none), then the end. Nothing real is reached.
let build: string; let preload: string; let bin: string;
beforeAll(() => {
  build = realpathSync(mkdtempSync(join(tmpdir(), "braavo-copies-")));
  bin = join(build, "dist", "braavo.js"); preload = join(build, "isolated.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(build, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(build, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const made = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(build, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 280000 });
  expect(made.status, made.stdout + made.stderr).toBe(0);
  writeFileSync(preload, `
const fs = require("node:fs"); const os = require("node:os"); const { join } = require("node:path");
os.homedir = () => process.env.TEST_HOME;
const keys = require(${JSON.stringify(join(build, "dist", "forge", "keys.js"))}); const store = keys.makeKeyStore;
keys.makeKeyStore = () => store({ platform: "linux" });
let turn = 0;
const answer = (delta, reason) => new Response(["data: " + JSON.stringify({ choices: [{ delta, finish_reason: reason }] }), "data: [DONE]", ""].join("\\n\\n"),
  { status: 200, headers: { "Content-Type": "text/event-stream" } });
globalThis.fetch = async (url, init = {}) => {
  if (new URL(url).host !== "api.groq.com") throw new Error("Unexpected request");
  const { TEST_CONTENT: content, TEST_WITH: other, TEST_END: end } = process.env;
  if (!turn++ && content) {
    // Both sessions are at work before either goes on.
    if (other) { fs.writeFileSync(join(os.homedir(), "at-" + content), "");
      for (let i = 0; i < 400 && !fs.existsSync(join(os.homedir(), "at-" + other)); i++) await new Promise(r => setTimeout(r, 25)); }
    return answer({ tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content }) } }] }, "tool_calls");
  }
  if (end === "fail") return new Response(JSON.stringify({ error: { message: "synthetic" } }), { status: 400 });
  if (end === "stop") return new Promise((_, reject) => {
    const alive = setTimeout(() => process.exit(99), 5000);
    init.signal.addEventListener("abort", () => { clearTimeout(alive); reject(init.signal.reason); });
    setImmediate(() => ${CTRL_C});
  });
  return answer({ content: "Done." }, "stop");
};
`);
}, 300000);
afterAll(() => { if (build) rmSync(build, { recursive: true, force: true }); });

function home() {
  const dir = mkdtempSync(join(build, "home-")); const project = join(dir, "my app");
  mkdirSync(join(dir, ".braavo"), { mode: 0o700 }); mkdirSync(project);
  writeFileSync(join(dir, ".braavo", "keys.json"), JSON.stringify({ groq: randomUUID() }), { mode: 0o600 });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: project, encoding: "utf8", env: env(dir) }).trim();
  git("init", "-q"); writeFileSync(join(project, "a.txt"), "original"); git("add", "."); git("commit", "-qm", "start");
  const copies = () => (existsSync(join(dir, ".braavo-copies")) ? readdirSync(join(dir, ".braavo-copies")) : []);
  return { dir, project, git, copies, text: () => readFileSync(join(project, "a.txt"), "utf8") };
}
const env = (dir: string, extra: Record<string, string> = {}) => ({ PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", HOME: dir, TEST_HOME: dir, GIT_CONFIG_NOSYSTEM: "1", BRAAVO_NO_KEYCHAIN: "1", ...extra });
const ON = { BRAAVO_WORK_COPIES: "1" };
function braavo(at: { dir: string; project: string }, args: string[], extra: Record<string, string> = ON) {
  const r = spawnSync(process.execPath, ["--require", preload, bin, ...args], { cwd: at.project, encoding: "utf8", timeout: 60000, input: "", env: env(at.dir, extra) });
  expect(r.error).toBeUndefined();
  return r;
}
const CODE = ["code", "Write the file", "--model", "GROQ/m", "--yes"];
const list = (at: { dir: string; project: string }) => JSON.parse(braavo(at, ["code", "--copies", "--json"]).stdout).copies as { id: string; root: string; session: string; state: string; files: number }[];

it("two sessions started in one folder at the same time keep to their own copies", async () => {
  const at = home();
  const session = (content: string, other: string) => new Promise<{ status: number | null; stderr: string }>(resolve => {
    const child = spawn(process.execPath, ["--require", preload, bin, ...CODE, "--copy"], { cwd: at.project, stdio: ["ignore", "ignore", "pipe"], env: env(at.dir, { ...ON, TEST_CONTENT: content, TEST_WITH: other }) });
    let stderr = ""; child.stderr.on("data", d => { stderr += d; });
    child.once("close", status => resolve({ status, stderr }));
  });
  const ends = await Promise.all([session("one", "two"), session("two", "one")]);
  expect(ends.map(e => e.status), ends[0].stderr + ends[1].stderr).toEqual([0, 0]);
  expect(at.text()).toBe("original");
  expect(at.git("status", "--porcelain")).toBe("");
  const rows = list(at);
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(rows.map(row => ({ ...row, state: "unsaved", files: 1 })));
  expect(rows.map(row => readFileSync(join(row.root, "a.txt"), "utf8")).sort()).toEqual(["one", "two"]);

  const [first, second] = rows;
  const refused = braavo(at, ["code", "--remove-copy", first.id]);
  expect(refused.status).toBe(EXIT.GENERAL);
  expect(refused.stderr).toContain("changed or new files: 1");
  expect(existsSync(join(first.root, "a.txt"))).toBe(true);
  // The line the session printed, typed as it stands.
  const hint = /undo: (braavo code undo .*)/.exec(ends.find(e => e.stderr.includes(first.id))!.stderr)![1];
  expect(hint).toBe(`braavo code undo --session ${first.session} --dir ${WINDOWS ? `"${first.root}"` : `'${first.root}'`}`);
  const undone = braavo(at, ["code", "undo", "--session", first.session, "--dir", first.root]);
  expect(undone.status, undone.stderr).toBe(0);
  const removed = braavo(at, ["code", "--remove-copy", first.id, "--json"]);
  expect(JSON.parse(removed.stdout)).toEqual({ removed: first.id });
  expect(list(at).map(row => row.id)).toEqual([second.id]);
  expect(braavo(at, ["code", "--remove-copy", first.id]).status).toBe(EXIT.GENERAL);
  expect(at.git("worktree", "list").split("\n")).toHaveLength(2);
}, 60000);

it.each([["ends", 0], ["fail", 1], ["stop", 1]])("a session without work leaves nothing behind when it %s", (end, status) => {
  const at = home();
  const r = braavo(at, [...CODE, "--copy"], { ...ON, TEST_END: end });
  expect(r.status, r.stderr).toBe(status);
  expect(r.stderr).toContain("held nothing to keep and was removed");
  expect(at.copies()).toEqual([]);
  expect(at.git("worktree", "list").split("\n")).toHaveLength(1);
  expect(braavo(at, ["code", "--copies"]).stdout).toContain("No work copies.");
});

it.each(["fail", "stop"])("work done before a session ends with %s stays", end => {
  const at = home();
  writeFileSync(join(at.project, "mine.txt"), "mine");
  const r = braavo(at, [...CODE, "--copy"], { ...ON, TEST_CONTENT: "work", TEST_END: end });
  expect(r.status, r.stderr).toBe(1);
  expect(r.stderr).toContain("not committed are not in the copy");
  const [row] = list(at);
  expect(readFileSync(join(row.root, "a.txt"), "utf8")).toBe("work");
  expect(existsSync(join(row.root, "mine.txt"))).toBe(false);
  expect(at.text()).toBe("original");
});

it("keeps the report of --evidence alone on standard output", () => {
  const at = home();
  const r = braavo(at, [...CODE, "--copy", "--evidence"], { ...ON, TEST_CONTENT: "work" });
  expect(JSON.parse(r.stdout)).toMatchObject({ run: "completed", files: [{ state: "modified" }] });
  expect(r.stderr).toContain(at.copies()[0]);
});

it("reads the project's events as they are committed, and leaves no copy when they are refused", () => {
  const at = home();
  mkdirSync(join(at.project, ".braavo"));
  const file = join(at.project, ".braavo", "hooks.json");
  writeFileSync(file, JSON.stringify({ events: { preTool: ["unknown"] } })); at.git("add", "."); at.git("commit", "-qm", "events");
  writeFileSync(file, "{}");
  const r = braavo(at, [...CODE, "--copy", "--event-hooks", "--project-events"]);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("Invalid or unauthorized event hooks");
  expect(at.copies()).toEqual([]);
});

it("leaves no copy of a refused session where a line-end setting makes a fresh copy look changed", () => {
  const at = home();
  writeFileSync(join(at.project, "crlf.txt"), "a\r\n"); at.git("add", "crlf.txt"); at.git("commit", "-qm", "crlf");
  writeFileSync(join(at.project, ".gitattributes"), "* text eol=lf\n");
  mkdirSync(join(at.project, ".braavo"));
  const file = join(at.project, ".braavo", "hooks.json");
  writeFileSync(file, JSON.stringify({ events: { preTool: ["unknown"] } })); at.git("add", ".gitattributes", ".braavo"); at.git("commit", "-qm", "events");
  writeFileSync(file, "{}");
  const r = braavo(at, [...CODE, "--copy", "--event-hooks", "--project-events"]);
  expect(r.stderr).toContain("Invalid or unauthorized event hooks");
  expect(r.stderr).toContain("held nothing to keep and was removed");
  expect(at.copies()).toEqual([]);
  expect(at.git("worktree", "list").split("\n")).toHaveLength(1);
});

it("starts nothing without a checkout, or when the flags are not exact", () => {
  const at = home();
  const plain = join(at.dir, "plain"); mkdirSync(plain);
  const none = braavo({ ...at, project: plain }, [...CODE, "--copy"], { ...ON, TEST_CONTENT: "work" });
  expect(none.status).toBe(EXIT.GENERAL);
  expect(none.stderr).toContain("needs a git checkout");
  expect(readdirSync(plain)).toEqual([]);
  for (const args of [["code", "--copy", "Write the file", "--model", "GROQ/m", "--yes"], [...CODE, "--copy", "--copy"], [...CODE, "--copy=1"], ["code", "undo", "--copy"],
    ["code", "Write", "--copy", "--model", "OLLAMA/m", "--start-code", "a"], ["code", "--copies", "x"], ["code", "--remove-copy"], ["code", "--remove-copy", "--json"], ["code", "--remove-copy", "a", "b"]]) {
    expect(braavo(at, args, { ...ON, TEST_CONTENT: "work" }).status, args.join(" ")).toBe(EXIT.USAGE);
  }
  expect([at.text(), at.copies()]).toEqual(["original", []]);
});

it("does not write through a link in the commit that leads out of the copy", () => {
  const at = home();
  const other = join(at.dir, "other"); mkdirSync(join(other, "x"), { recursive: true }); writeFileSync(join(other, "x", "a.txt"), "mine");
  symlinkSync(other, join(at.project, "app")); at.git("add", "."); at.git("commit", "-qm", "link");
  rmSync(join(at.project, "app")); mkdirSync(join(at.project, "app", "x"), { recursive: true });
  const r = braavo(at, [...CODE, "--copy", "--dir", "app/x"], { ...ON, TEST_CONTENT: "work" });
  expect(r.status).toBe(EXIT.GENERAL);
  expect(r.stderr).toContain("not in the last commit");
  expect(readFileSync(join(other, "x", "a.txt"), "utf8")).toBe("mine");
  expect(at.copies()).toEqual([]);
});

it("names the option in the help only while it is there", () => {
  const at = home();
  expect(braavo(at, ["code", "--help"]).stdout).toContain("braavo code <task> --copy");
  expect(braavo(at, ["code", "--help"], {}).stdout).not.toContain("--copy");
});

it("switched off, there are no copies, and a session that asks for one does not run in the folder instead", () => {
  const at = home();
  for (const args of [[...CODE, "--copy"], ["code", "--copies"], ["code", "--remove-copy", "00000000"]]) {
    for (const off of [{}, { BRAAVO_WORK_COPIES: "true" }] as Record<string, string>[]) expect(braavo(at, args, { ...off, TEST_CONTENT: "work" }).status, args.join(" ")).toBe(EXIT.USAGE);
  }
  expect([at.text(), at.copies()]).toEqual(["original", []]);
  expect(braavo(at, CODE, { TEST_CONTENT: "work" }).status).toBe(0);
  expect(at.text()).toBe("work");
}, 30000);

it("a folder in a printed command is one argument for the shell it is typed into", () => {
  expect(typedFolder("C:\\my app\\it's", "win32")).toBe(`"C:\\my app\\it's"`);
  expect(typedFolder("C:\\a&b", "win32")).toBe(`"C:\\a&b"`);
  expect(typedFolder("C:\\plain-1\\x", "win32")).toBe("C:\\plain-1\\x");
  expect(typedFolder("/plain-1/x", "linux")).toBe("/plain-1/x");
  // A backtick keeps what PowerShell would read in double quotes.
  for (const [name, typed] of [["$(calc)", "`$(calc)"], ["$env:X y", "`$env:X y"], ["a`b", "a``b"], ["a\u201cb\u201dc\u201e", "a`\u201cb`\u201dc`\u201e"], ["it's $5", "it's `$5"], ["it\u2019s", "it\u2019s"], ["$a&b", "`$a&b"]] as const)
    expect(typedFolder(`C:\\${name}`, "win32")).toBe(`"C:\\${typed}"`);
  const names = ["my app", "it's", "it\u2019s", "a&b", "(x)", "a;b,c=d", "50% off", "x^y!z", "plain", "$HOME", "$(1+1)", "a`b", "it's $5", "$\u2018x\u2019", "a\u201cb\u201d", "$a&echo ran"];
  const node = WINDOWS ? `"${process.execPath}"` : `'${process.execPath}'`;
  const show = (folder: string) => `${node} -p "encodeURIComponent(process.argv[1])" -- ${typedFolder(folder)}`;
  const folders = names.map(name => join(tmpdir(), name));
  const read = (out: string) => out.trim().split(/\r?\n/).map(decodeURIComponent);
  if (!WINDOWS) {
    const r = spawnSync("/bin/sh", ["-c", folders.map(show).join("\n")], { encoding: "utf8" });
    return expect(read(r.stdout), r.stderr).toEqual(folders);
  }
  for (const folder of folders.filter(name => !/[$`\u201c-\u201e]/.test(name))) {
    const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `"${show(folder)}"`], { encoding: "utf8", windowsVerbatimArguments: true });
    expect(read(r.stdout), r.stderr).toEqual([folder]);
  }
  // cmd finds no such folder, but runs nothing beside the command.
  const beside = spawnSync("cmd.exe", ["/d", "/s", "/c", `"${show(join(tmpdir(), "$a&echo ran"))}"`], { encoding: "utf8", windowsVerbatimArguments: true });
  expect(read(beside.stdout), beside.stderr).toEqual([join(tmpdir(), "`$a&echo ran")]);
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = folders.map(folder => `& ${show(folder)}`).join("\n");
  const r = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  expect(read(r.stdout), r.stderr).toEqual(folders);
}, 60_000);
