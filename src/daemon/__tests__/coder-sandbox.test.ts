import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mayAutoApply, runCoder, sandboxArgv, scrubbedEnv, seatbeltProfile } from "../coder";
import { policyDecision } from "../acp";
import { isProtectedPath } from "../protected-paths";
import type { StreamEvent } from "../../core/providers";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "braavo-sbx-"))); dirs.push(d); return d; };

function scripted(turns: StreamEvent[][]) {
  const sent: any[] = [];
  let i = 0;
  const call = {
    ok: true as const,
    async *stream(request: any) { sent.push(JSON.parse(JSON.stringify(request))); for (const ev of turns[i++] ?? [{ type: "done", stopReason: "end_turn" }]) yield ev as StreamEvent; },
  };
  return { call: call as never, sent };
}
const tool = (id: string, name: string, args: unknown): StreamEvent => ({ type: "tool_call", call: { id, name, argumentsJson: JSON.stringify(args) } });
const toolResults = (sent: any[]) => sent[1].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content as string);
// The sandbox of macOS, which no other system has: Windows has none, and there the coder starts no command and no hook.
const hasSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

describe("sandbox profile", () => {
  it("is deny-by-default and never allow-default", () => {
    const profile = seatbeltProfile();
    expect(profile).toContain("(deny default)");
    expect(profile).not.toContain("(allow default)");
    expect(profile).not.toMatch(/\(allow network/);
  });

  it.runIf(hasSandbox)("really refuses writes outside the project (real sandbox-exec)", () => {
    const root = tmp(); const home = tmp();
    mkdirSync(join(root, ".github"));
    const outside = join(homedir(), `.braavo-sandbox-probe-${process.pid}`);
    const script = `echo in > inside.txt; (echo out > "${outside}") 2>/dev/null || echo denied-outside; (echo g > .github/x) 2>/dev/null || echo denied-github`;
    const argv = sandboxArgv(root, script, "darwin", home)!;
    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(r.stdout).toContain("denied-outside");
    expect(r.stdout).toContain("denied-github");
    expect(readFileSync(join(root, "inside.txt"), "utf8")).toBe("in\n");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(root, ".github", "x"))).toBe(false);
  });
});

describe("hook environment and sandbox", () => {
  it("scrubs the environment to an allowlist", () => {
    const env = scrubbedEnv({ PATH: "/x/bin", LANG: "tr_TR.UTF-8", GITHUB_TOKEN: "t", OPENAI_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "s", BRAAVO_SESSION: "b", FOO_KEY: "k" }, "/home/u");
    expect(env).toMatchObject({ PATH: "/x/bin", LANG: "tr_TR.UTF-8", HOME: "/home/u" });
    expect(Object.keys(env).join(" ")).not.toMatch(/TOKEN|KEY|SECRET|BRAAVO/);
  });

  it.runIf(hasSandbox)("gives hooks no secret variables but keeps allowlisted ones (inside the sandbox)", async () => {
    const root = tmp(); const cp = tmp();
    const saved = process.env.LANG;
    Object.assign(process.env, { GITHUB_TOKEN: "ghp-leak", MY_API_KEY: "key-leak", DB_SECRET: "sec-leak", BRAAVO_SESSION: "sess-leak", LANG: "en_US.UTF-8" });
    try {
      const { call, sent } = scripted([[tool("1", "write_file", { path: "a.ts", content: "export {};\n" }), { type: "done", stopReason: "tool_use" }], [{ type: "text", text: "ok" }, { type: "done", stopReason: "end_turn" }]]);
      const hook = 'echo "t=${GITHUB_TOKEN:-none} k=${MY_API_KEY:-none} s=${DB_SECRET:-none} b=${BRAAVO_SESSION:-none} f=$BRAAVO_FILE lang=$LANG path=${PATH:+set} home=${HOME:+set}"';
      await runCoder({ root, task: "t", call, hooks: { preWrite: [], postWrite: [hook] }, checkpointDir: cp, sessionId: "e" });
      const out = toolResults(sent)[0];
      expect(out).toContain("t=none k=none s=none b=none f=a.ts lang=en_US.UTF-8 path=set home=set");
      expect(out).not.toMatch(/leak/);
    } finally {
      for (const k of ["GITHUB_TOKEN", "MY_API_KEY", "DB_SECRET", "BRAAVO_SESSION"]) delete process.env[k];
      if (saved === undefined) delete process.env.LANG; else process.env.LANG = saved;
    }
  });

  it.runIf(hasSandbox)("runs hooks in the sandbox: no write outside the project", async () => {
    const root = tmp(); const cp = tmp();
    const outside = join(homedir(), `.braavo-hook-probe-${process.pid}`);
    const { call, sent } = scripted([[tool("1", "write_file", { path: "a.ts", content: "export {};\n" }), { type: "done", stopReason: "tool_use" }], [{ type: "text", text: "ok" }, { type: "done", stopReason: "end_turn" }]]);
    await runCoder({ root, task: "t", call, hooks: { preWrite: [], postWrite: [`(echo x > "${outside}") 2>/dev/null && echo escaped || echo contained`] }, checkpointDir: cp, sessionId: "e2" });
    expect(toolResults(sent)[0]).toContain("contained");
    expect(existsSync(outside)).toBe(false);
  });
});

describe("fail closed without an OS sandbox", () => {
  const write = () => scripted([[tool("1", "write_file", { path: "a.ts", content: "export {};\n" }), { type: "done", stopReason: "tool_use" }], [{ type: "text", text: "ok" }, { type: "done", stopReason: "end_turn" }]]);

  it("refuses to start a Linux coding run without bwrap: no model call, no write", async () => {
    const root = tmp(); const cp = tmp();
    const { call, sent } = write();
    const result = await runCoder({ root, task: "t", call, checkpointDir: cp, sessionId: "f1", sandbox: { platform: "linux", has: () => false } });
    expect(result.stopReason).toBe("sandbox_unavailable");
    expect(result.text).toMatch(/install bubblewrap \(bwrap\)/i);
    expect(sent).toHaveLength(0);
    expect(result.changes).toEqual([]);
    expect(existsSync(join(root, "a.ts"))).toBe(false);
  });

  it("refuses hooks where no sandbox exists (win32): hook never runs, nothing written", async () => {
    const root = tmp(); const cp = tmp();
    const side = join(root, "side-effect.txt");
    const { call, sent } = write();
    const result = await runCoder({ root, task: "t", call, hooks: { preWrite: [`echo x > "${side}"`], postWrite: [] }, checkpointDir: cp, sessionId: "f2", sandbox: { platform: "win32", has: () => false } });
    expect(result.stopReason).toBe("sandbox_unavailable");
    expect(result.text).toMatch(/hooks need an OS sandbox/i);
    expect(sent).toHaveLength(0);
    expect(existsSync(side)).toBe(false);
    expect(existsSync(join(root, "a.ts"))).toBe(false);
  });

  it("still runs without hooks on a platform that has no sandbox", async () => {
    const root = tmp(); const cp = tmp();
    const { call } = write();
    const result = await runCoder({ root, task: "t", call, approve: async () => true, checkpointDir: cp, sessionId: "f3", sandbox: { platform: "win32", has: () => false } });
    expect(result.stopReason).not.toBe("sandbox_unavailable");
    expect(existsSync(join(root, "a.ts"))).toBe(true);
  });
});

describe("protected paths", () => {
  it("--yes style auto-apply never covers git, CI or package files", async () => {
    expect(["src/a.ts", "README.md"].map(p => mayAutoApply({ path: p }))).toEqual([true, true]);
    for (const p of [".git/config", ".github/workflows/x.yml", "package.json", "sub/package.json", "pnpm-lock.yaml", ".gitlab-ci.yml", ".circleci/config.yml", "Jenkinsfile"]) {
      expect(isProtectedPath(p), p).toBe(true);
      expect(mayAutoApply({ path: p }), p).toBe(false);
    }
    const root = tmp(); const cp = tmp();
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "package.json"), "{}\n");
    const yes = async (c: any) => mayAutoApply(c); // exactly what --yes does
    const { call, sent } = scripted([
      [tool("1", "write_file", { path: ".git/config", content: "x" }), tool("2", "write_file", { path: ".github/workflows/x.yml", content: "on: push\n" }), tool("3", "write_file", { path: "package.json", content: '{"scripts":{}}\n' }), tool("4", "write_file", { path: "src/ok.ts", content: "export {};\n" }), { type: "done", stopReason: "tool_use" }],
      [{ type: "text", text: "ok" }, { type: "done", stopReason: "end_turn" }],
    ]);
    const result = await runCoder({ root, task: "t", call, approve: yes, checkpointDir: cp, sessionId: "y" });
    expect(existsSync(join(root, ".git", "config"))).toBe(false);
    expect(existsSync(join(root, ".github", "workflows", "x.yml"))).toBe(false);
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{}\n");
    expect(existsSync(join(root, "src", "ok.ts"))).toBe(true);
    expect(result.changes.map(c => c.path)).toEqual([join("src", "ok.ts")]);
    expect(toolResults(sent).slice(0, 3).every((m: string) => m.startsWith("error:"))).toBe(true);
    // No approver at all: protected files are refused too.
    const bare = scripted([[tool("1", "write_file", { path: "package.json", content: '{"a":1}\n' }), { type: "done", stopReason: "tool_use" }]]);
    await runCoder({ root, task: "t", call: bare.call, checkpointDir: cp, sessionId: "y2" });
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{}\n");
  });

  it("makes the ACP edits policy ask for protected paths", () => {
    const root = tmp();
    expect(policyDecision("edits", "edit", [join(root, "src/a.ts")], root)).toBe("allow");
    for (const p of [".git/config", ".github/workflows/x.yml", "package.json", "pnpm-lock.yaml"]) expect(policyDecision("edits", "edit", [join(root, p)], root), p).toBe("ask");
  });
});
