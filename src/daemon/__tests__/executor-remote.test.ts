import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { catalogue, LOCALES, setLocale } from "../../forge/locale";
import { executorRows } from "../../forge/locale-executor";
import type { SecretBackend } from "../../forge/secret-store";
import type { Work } from "../executor-client";
import { marked, executorCommand, localCompletion, type ExecutorCommandOptions } from "../executor-command";
import { DISPATCH_PINS } from "../executor-dispatch-pins";
import { remoteArgs, remoteEffects, remoteEnv, remoteOutcome, spawnRemote, type RemoteRun, type RunResult } from "../executor-remote";
import { RemoteExecGate } from "../remote-exec-authority";
import { executorStub, token, type ExecutorStub } from "./executor-stub";

// No real ssh or docker: the program lookup and the runner are always replaced.
const COMPUTER = "11111111-1111-8111-8111-111111111111", EFFECT = "22222222-2222-4222-8222-222222222222";
const ok: RunResult = { started: true, code: 0, digests: ["a", "b"], stderr: "", output: "up 3 days\u001b[31m\n" };
const ssh = { kind: "computer.remote-exec", remote: "ssh", target: "deploy@build.example", operations: ["uptime"], command: "ssh deploy@build.example uptime" };
const docker = { kind: "computer.remote-exec", remote: "docker", target: "web", operations: ["docker run web ls /app"], command: "docker run web ls /app" };
const work = (input: unknown) => ({ effectId: EFFECT, effectHash: "ab".repeat(32), computerId: COMPUTER, step: { stepIndex: 0, name: "s", input } }) as unknown as Work;

describe("remote effect", () => {
  let started: { bin: string; args: readonly string[]; env: Record<string, string> }[];
  const run: RemoteRun = async (bin, args, env) => { started.push({ bin, args, env }); return ok; };
  beforeEach(() => { started = []; });
  const prepare = (input: unknown, targets = ["ssh:deploy@build.example", "docker-run:web"], over = {}) =>
    remoteEffects({ computerId: COMPUTER, gate: new RemoteExecGate(COMPUTER), targets, run, find: k => "/usr/bin/" + k, ...over })(work(input), { startBefore: Date.now() + 10_000 });
  const reason = (p: ReturnType<typeof prepare>) => (p.ok ? "ALLOW" : p.reason);

  it("starts nothing until told, then exactly the granted ssh command without a user config", async () => {
    const p = prepare(ssh);
    expect(started).toEqual([]);
    expect(p.ok && await p.start()).toMatchObject({ outcome: "succeeded", resultHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(started).toHaveLength(1);
    expect(started[0].bin).toBe("/usr/bin/ssh");
    expect(started[0].args.slice(0, 2)).toEqual(["-F", "none"]);
    expect(started[0].args.slice(-2)).toEqual(["deploy@build.example", "uptime"]);
    expect(started[0].args).toContain("StrictHostKeyChecking=yes");
  });

  it("pins docker to the local default context and never pulls", () => {
    expect(remoteArgs("docker", ["docker", "run", "alpine", "id"])).toEqual(["--context", "default", "run", "--pull=never", "alpine", "id"]);
  });

  it("does not hand the caller's environment on", () => {
    const env = remoteEnv({ DOCKER_HOST: "tcp://evil", DOCKER_CONTEXT: "evil", SECRET: "x", PATH: "/evil", SSH_AUTH_SOCK: "/s" });
    expect(Object.keys(env).sort()).toEqual(["HOME", "LC_ALL", "PATH", "SSH_AUTH_SOCK"]);
    expect(env.PATH).not.toContain("evil");
  });

  it("refuses everything the user, the format or the gate does not allow", () => {
    expect(reason(prepare(ssh, ["ssh:root@build.example"]))).toBe("target_not_allowed_here");
    expect(reason(prepare(ssh, ["docker-run:deploy@build.example"]))).toBe("target_not_allowed_here");
    expect(reason(prepare(docker))).toBe("ALLOW");
    expect(reason(prepare(docker, ["ssh:web"]))).toBe("target_not_allowed_here");
    // An image and a container may share a name: each is its own target.
    const exec = { ...docker, operations: ["docker exec web ls"], command: "docker exec web ls" };
    expect(reason(prepare(exec, ["docker-run:web"], { socket: () => "/s" }))).toBe("target_not_allowed_here");
    expect(reason(prepare(docker, ["docker-exec:web"]))).toBe("target_not_allowed_here");
    expect(reason(prepare(exec, ["docker-exec:web"], { socket: () => undefined }))).toBe("docker_missing");
    expect(reason(prepare(exec, ["docker-exec:web"], { socket: () => "/s" }))).toBe("ALLOW");
    // What the phone could not show as itself is no input of this format.
    for (const command of ["ssh deploy@build.example uptime\n", "ssh deploy@build.example up\u202etime", "ssh deploy@build.example up\ttime"]) {
      expect(reason(prepare({ ...ssh, command }))).toBe("unsupported_step");
    }
    expect(reason(prepare({ ...ssh, command: "ssh deploy@build.example reboot" }))).toBe("operation_not_granted");
    expect(reason(prepare({ ...ssh, command: "ssh root@build.example uptime" }))).toBe("target_not_granted");
    expect(reason(prepare({ ...ssh, command: "ssh deploy@build.example uptime; id" }))).toBe("compound");
    expect(reason(prepare({ ...ssh, command: "uptime" }))).toBe("not_a_remote_command");
    expect(reason(prepare({ ...ssh, command: docker.command }))).toBe("wrong_kind");
    expect(reason(prepare({ ...docker, operations: ["podman run web ls"], command: "podman run web ls" }))).toBe("unsupported_program");
    expect(reason(prepare({ ...ssh, mode: "execute" }))).toBe("unsupported_step");
    expect(reason(prepare("ssh deploy@build.example uptime"))).toBe("unsupported_step");
    expect(reason(prepare(ssh, undefined, { find: () => undefined }))).toBe("program_missing");
    expect(started).toEqual([]);
  });

  // The platform tests the same file, so nobody is asked on the phone for a command that this check refuses.
  it("takes and refuses the same commands as the platform", () => {
    const examples = JSON.parse(readFileSync("src/daemon/__tests__/fixtures/remote-command.v1.json", "utf8")) as { accepted: any[]; refused: Record<string, any> };
    const check = (i: any) => reason(prepare(i, [`ssh:${i.target}`, `docker-run:${i.target}`, `docker-exec:${i.target}`], { socket: () => "/s" }));
    for (const good of examples.accepted) expect(check(good), good.command).toBe("ALLOW");
    for (const [name, bad] of Object.entries(examples.refused)) expect(check(bad), name).not.toBe("ALLOW");
  });

  it("runs docker exec through the daemon's API only, and takes the end from the daemon's record", async () => {
    const seen: unknown[] = [];
    const input = { ...docker, operations: ["docker exec web ls -l /app"], command: "docker exec web ls -l /app" };
    const outcome = async (r: Partial<RunResult>) => {
      const p = prepare(input, ["docker-exec:web"], { socket: () => "/s", exec: async (...a: unknown[]) => { seen.push(a); return { ...ok, ...r }; } });
      return p.ok ? (await p.start()).outcome : p.reason;
    };
    expect(await outcome({})).toBe("succeeded");
    expect(seen).toEqual([["/s", "web", ["ls", "-l", "/app"], expect.any(Function)]]);
    expect((seen[0] as (() => boolean)[])[3]()).toBe(true);
    expect(await outcome({ code: 1, stderr: "ls: no such file" })).toBe("failed");
    expect(await outcome({ code: 137 })).toBe("failed");
    expect(await outcome({ code: null })).toBe("unknown");
    expect(await outcome({ started: false, code: null })).toBe("failed");
    expect(started).toEqual([]); // never the docker client
  });

  it("consumes the gate once per effect", () => {
    const decide = remoteEffects({ computerId: COMPUTER, gate: new RemoteExecGate(COMPUTER), targets: ["docker-run:web"], run, find: () => "/usr/bin/docker" });
    const deadline = { startBefore: Date.now() + 10_000 };
    expect(decide(work(docker), deadline).ok).toBe(true);
    expect(decide(work(docker), deadline)).toEqual({ ok: false, reason: "already_used" });
    expect(remoteEffects({ computerId: COMPUTER, gate: new RemoteExecGate(COMPUTER), targets: ["docker-run:web"], run, find: () => "/x" })(work(docker), { startBefore: Date.now() - 1 }))
      .toEqual({ ok: false, reason: "expired" });
  });

  // A harmless local program stands in for ssh and docker.
  // Windows has no process groups, no `ps` to ask for them and no signals: an ended program shows an ordinary exit code there.
  it.skipIf(process.platform === "win32")("starts the program outside the terminal's process group and tells a kill from a missing program", async () => {
    const group = await spawnRemote(process.execPath, ["-e", "const p=require('child_process').execFileSync('ps',['-o','pgid=','-p',String(process.pid)]);console.log(process.pid+' '+String(p).trim());process.exit(3)"], remoteEnv());
    const [pid, pgid] = group.output.trim().split(" ");
    expect(pgid).toBe(pid);
    expect(group).toMatchObject({ started: true, code: 3 });
    expect(await spawnRemote(process.execPath, ["-e", "process.kill(process.pid,'SIGKILL')"], remoteEnv())).toMatchObject({ started: true, code: null });
    expect(await spawnRemote("/nonexistent/ssh", [], remoteEnv())).toMatchObject({ started: false, code: null });
  });

  it("calls a lost connection or a kill unknown, never failed", () => {
    const r = (over: Partial<RunResult>) => ({ ...ok, ...over });
    expect(remoteOutcome("ssh", r({ code: 255 }))).toBe("unknown");
    expect(remoteOutcome("ssh", r({ code: null }))).toBe("unknown");
    expect(remoteOutcome("ssh", r({ code: 1 }))).toBe("failed");
    expect(remoteOutcome("ssh", r({ started: false, code: null }))).toBe("failed");
    for (const code of [125, 130, 143, 255]) expect(remoteOutcome("docker", r({ code }))).toBe("unknown");
    expect(remoteOutcome("docker", r({ code: 1, stderr: "error during connect: EOF" }))).toBe("unknown");
    for (const stderr of ["error from daemon in stream: x", "unrecognized stream: 103", "ls: no such file"]) {
      expect(remoteOutcome("docker", r({ code: 1, stderr }))).toBe("unknown");
    }
    expect(remoteOutcome("docker", r({ code: 1 }))).toBe("failed"); // the client never fails without a message
    expect(remoteOutcome("docker", r({ code: 2, stderr: "ls: no such file" }))).toBe("failed");
  });
});

describe("executor command, end to end against the stub", () => {
  let stub: ExecutorStub, dir: string, backend: SecretBackend, lines: string[], ran: number;
  beforeEach(async () => { stub = await executorStub(); dir = mkdtempSync(join(tmpdir(), "executor-cmd-")); backend = memorySecrets().backend; lines = []; ran = 0; });
  afterEach(async () => { setLocale("en"); await stub.close(); rmSync(dir, { recursive: true, force: true }); });
  const cmd = (args: string[], over: Partial<ExecutorCommandOptions> = {}) => executorCommand({
    cfg: { apiUrl: stub.url, token }, configDir: dir, args, yes: true, print: l => lines.push(l), env: { BRAAVO_EXECUTOR: "1" }, backend,
    pins: stub.pins, run: async () => { ran++; return ok; }, find: () => "/usr/bin/ssh", offerWaitMs: 0, ...over,
  });
  const target = "ssh:deploy@build.example";

  it("is off without the flag and ships without a dispatch key", async () => {
    expect(await cmd(["enroll"], { env: {} })).toBe(1);
    expect(stub.calls).toEqual([]);
    expect(DISPATCH_PINS).toEqual({});
  });

  it("needs --yes to change the enrollment and exact arguments", async () => {
    expect(await cmd(["enroll"], { yes: false })).toBe(4);
    expect(await cmd(["revoke"], { yes: false })).toBe(4);
    for (const args of [[], ["enroll", "x"], ["run"], ["run", "run_1"], ["run", "run_1", "build.example"], ["run", "run_1", "podman-exec:web"], ["run", "../x", target]]) expect(await cmd(args)).toBe(2);
    expect(stub.calls).toEqual([]);
  });

  it("revoking this computer ends what other tools were given on it (EK1-06), and makes no file where there is none", async () => {
    const { AccessStore, accessFile } = await import("../gateway-store"); const own = join(dir, "daemon");
    expect(await cmd(["enroll"])).toBe(0); expect(await cmd(["revoke"])).toBe(0); expect(existsSync(own)).toBe(false);
    mkdirSync(own); const access = new AccessStore(accessFile(own));
    access.create({ name: "x", companyId: "c", models: ["GROQ/m"], limitMicros: 1, expiresAt: "2999-01-01T00:00:00.000Z", account: { apiUrl: "a", owner: "t:u" } });
    expect(await cmd(["revoke"])).toBe(0);
    expect(access.list()[0]).toMatchObject({ endedWhy: "computer-removed" }); access.close();
    // A file nobody can read must not keep the computer enrolled; the command says so.
    expect(await cmd(["enroll"])).toBe(0); writeFileSync(accessFile(own), "no database");
    expect(await cmd(["revoke"])).toBe(1); expect([...stub.computers.values()].every(c => c.revoked)).toBe(true);
  });

  it("enrolls, runs one step of the named run and prints clean output", async () => {
    expect(await cmd(["run", "run_1", target])).toBe(1); // not enrolled
    expect(await cmd(["enroll"])).toBe(0);
    expect(await cmd(["run", "run_1", target])).toBe(0);
    expect(ran).toBe(1);
    expect(stub.effect!.settled!.outcome).toBe("succeeded");
    expect(lines.join("\n")).toContain("Running: ssh deploy@build.example uptime");
    expect(lines).toContain("| up 3 days[31m");
    expect(lines.join("")).not.toContain("\u001b");
    expect(await cmd(["run", "run_1", target])).toBe(1); // nothing offered any more
    expect(ran).toBe(1);
  });

  it("asks the phone through the daemon, with one request id however often an answer is lost", async () => {
    await cmd(["enroll"]);
    stub.grantAfter = 9;
    const asks: string[][] = [], answers = ["unavailable", "lost", "refused", "sent"] as const;
    let clock = 0;
    const mono = vi.spyOn(performance, "now").mockImplementation(() => (clock += 700));
    try {
      expect(await cmd(["run", "run_1", target], { offerWaitMs: 1e9, ask: async (...a) => {
        asks.push(a);
        const x = answers[asks.length - 1];
        if (x === "lost") throw new Error("lost");
        return x ?? "sent";
      } })).toBe(0);
    } finally { mono.mockRestore(); }
    expect(new Set(asks.map(a => a[0]))).toEqual(new Set([stub.assignment!.id]));
    expect(new Set(asks.map(a => a[1])).size).toBe(1);
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(lines.filter(l => l.includes("no phone link is open"))).toHaveLength(1);
    expect(lines.filter(l => l.includes("closes 5 minutes"))).toHaveLength(1);
    expect(lines.filter(l => l.includes("did not send the request to your phone"))).toHaveLength(0);
    expect(lines.join("\n")).toContain("BRAAVO_PAIRING_OWNER=1 braavo daemon run --relay --pair-owner");
  }, 30_000);

  it("says once that the server keeps refusing to ask the phone, and goes on trying", async () => {
    await cmd(["enroll"]);
    stub.grantAfter = 9;
    let clock = 0, asks = 0;
    const mono = vi.spyOn(performance, "now").mockImplementation(() => (clock += 700));
    try {
      expect(await cmd(["run", "run_1", target], { offerWaitMs: 1e9, ask: async () => { asks++; return "refused"; } })).toBe(0);
    } finally { mono.mockRestore(); }
    expect(asks).toBeGreaterThanOrEqual(3);
    expect(lines.filter(l => l.includes("did not send the request to your phone"))).toHaveLength(1);
  }, 30_000);

  it("asks for no yes after Ctrl-C, and stops at a step no terminal can ask for", async () => {
    await cmd(["enroll"]);
    stub.grantAfter = 1e9;
    let clock = 0;
    const mono = vi.spyOn(performance, "now").mockImplementation(() => (clock += 700));
    const stop = new AbortController();
    try {
      expect(await cmd(["run", "run_1", target], { offerWaitMs: 1e9, signal: stop.signal, ask: async () => { stop.abort(); return "sent"; } })).toBe(1);
      expect(lines.join("\n")).not.toContain("Your phone was asked");
      expect(lines.slice(-2)).toEqual([expect.stringContaining("Giving the step back"), expect.stringContaining("(stopped)")]);
      stub.assignment = undefined; stub.effect = undefined;
      expect(await cmd(["run", "run_1", target], { offerWaitMs: 1e9, ask: async () => "unsupported" })).toBe(1);
      expect(lines.at(-1)).toContain("(unsupported_step)");
      expect(stub.effect!.abandoned).toBe(true);
    } finally { mono.mockRestore(); }
  }, 30_000);

  it("does not exit 0 for an unknown result, and says so again on recover", async () => {
    await cmd(["enroll"]);
    expect(await cmd(["run", "run_1", target], { run: async () => { ran++; return { ...ok, code: 255 }; } })).toBe(1);
    expect(lines.at(-2)).toMatch(/UNKNOWN/);
    expect(lines.at(-1)).toContain("braavo executor release run_1 --yes");
    expect(await cmd(["recover"])).toBe(1);
    expect(stub.effect!.settled).toBeUndefined();
    expect(ran).toBe(1);
  });

  it("takes no attempt with this release's empty key list or a target the user did not name", async () => {
    await cmd(["enroll"]);
    expect(await cmd(["run", "run_1", target], { pins: undefined })).toBe(1);
    expect(stub.assignment).toBeUndefined();
    expect(await cmd(["run", "run_1", "ssh:other@build.example"])).toBe(1);
    expect(lines.at(-1)).toContain("target_not_allowed_here");
    expect(ran).toBe(0);
  });

  it("leaves a step alone whose program is not here, and a step that belongs to the desktop", async () => {
    await cmd(["enroll"]);
    expect(await cmd(["run", "run_1", target], { find: () => undefined })).toBe(1);
    expect(lines.at(-1)).toContain("program_missing");
    expect(await cmd(["run", "run_1", "docker-exec:web"], { socket: () => undefined })).toBe(1);
    expect(lines.at(-1)).toContain("docker_missing");
    stub.supervised = { app: "com.apple.Notes", op: "click" };
    expect(await cmd(["run", "run_1", target])).toBe(1);
    expect(lines.at(-1)).toContain("no_offer");
    expect(stub.calls).not.toContain("claim");
  });

  it("reports a result it knows instead of releasing it", async () => {
    await cmd(["enroll"]);
    stub.fault.settle = ["500", "500", "500"];
    await cmd(["run", "run_1", target]);
    expect(ran).toBe(1);
    expect(lines.at(-2)).toMatch(/UNKNOWN/);
    stub.assignment!.ended = true; // the server stopped waiting
    stub.fault.settle = ["500", "500", "500"];
    expect(await cmd(["release", "run_1"])).toBe(1);
    expect(lines.at(-1)).toContain("this computer knows the result");
    stub.fault.settle = ["500", "500", "500"];
    expect(await cmd(["release", "run_1"], { yes: false })).toBe(1); // no word that --yes would help
    expect(lines.at(-1)).toContain("this computer knows the result");
    expect(stub.effect!.abandoned).toBeUndefined();
    expect(await cmd(["release", "run_1"])).toBe(0); // the server answers again
    expect(stub.effect!.settled).toMatchObject({ outcome: "succeeded" });
    expect(lines.at(-1)).toBe("This computer holds no open step of this run.");
    expect(ran).toBe(1);
  }, 30_000);

  it("marks every line of the output, also where the terminal breaks it", () => {
    expect(marked("ab\n\ncd")).toBe("| ab\n| \n| cd");
    expect(marked("x".repeat(18) + "The command succeeded", 20)).toBe(`| ${"x".repeat(18)}\n| The command succee\n| ded`);
    expect(marked("漢".repeat(10), 20).split("\n")).toEqual(["| " + "漢".repeat(9), "| 漢"]);
    expect(marked("\t".repeat(5), 20).split("\n").every(l => l.startsWith("| ") && l.length <= 20)).toBe(true);
  });

  it("releases an unknown step only after a second, explicit yes", async () => {
    await cmd(["enroll"]);
    expect(await cmd(["release", "run_1"])).toBe(0);
    expect(lines.at(-1)).toBe("This computer holds no open step of this run.");
    await cmd(["run", "run_1", target], { run: async () => ({ ...ok, code: 255 }) });
    expect(lines.at(-1)).toContain("braavo executor release run_1 --yes");
    expect(await cmd(["release", "run_1"], { yes: false })).toBe(4);
    expect(lines.slice(-2).join("\n")).toMatch(/result unknown: .*\n.*may already have run/);
    expect(await cmd(["release", "run_1"])).toBe(1); // the server still counts on this computer
    expect(lines.at(-1)).toContain("Not released.");
    stub.assignment!.ended = true;
    expect(await cmd(["release", "run_1"])).toBe(0);
    expect(stub.effect!.abandoned).toBe(true);
    expect(await cmd(["recover"])).toBe(0); // nothing left to report
    for (const args of [["release"], ["release", "../x"], ["release", "run_1", "x"]]) expect(await cmd(args)).toBe(2);
    stub.fault.open = ["500"];
    expect(await cmd(["release", "run_1"])).toBe(1);
    expect(lines.at(-1)).toContain("could not be read");
  });

  it("signs coding completions with the enrolled key, only behind its own flag", async () => {
    const root = join(dir, "project");
    mkdirSync(root);
    const o = { cfg: { apiUrl: stub.url, token }, folder: join(dir, "sessions"), root, id: "local", backend };
    expect(await localCompletion({ ...o, env: {} })).toBeUndefined();
    expect(stub.calls).toEqual([]);
    const env = { BRAAVO_CODING_COMPLETION: "1" };
    await expect(localCompletion({ ...o, env })).rejects.toThrow(/enrolled/);
    await cmd(["enroll"]);
    const first = (await localCompletion({ ...o, env }))!.current();
    expect(first).toMatchObject({ account: "user-synthetic", device: [...stub.computers.keys()][0], run: "local" });
    expect((await localCompletion({ ...o, env }))!.current()).toEqual(first); // stable for a resume
    expect((await localCompletion({ ...o, env, root: dir }))!.current().attempt).not.toBe(first.attempt);
    if (process.platform !== "win32") {
      symlinkSync(root, join(dir, "link")); // the same folder under another name is the same attempt
      expect((await localCompletion({ ...o, env, root: join(dir, "link") }))!.current()).toEqual(first);
    }
  });

  it("shows every message in the chosen language and keeps codes, ids and commands as they are", async () => {
    setLocale("tr");
    expect(await cmd(["status"])).toBe(0);
    expect(await cmd([])).toBe(2);
    await cmd(["enroll"]);
    expect(await cmd(["run", "run_1", "ssh:other@build.example"])).toBe(1);
    expect(lines).toEqual([
      "Bu bilgisayar kayıtlı değil. Çalıştırın: braavo executor enroll --yes",
      expect.stringMatching(/: braavo executor status \| enroll --yes/),
      `Bu bilgisayar kayıtlı: ${[...stub.computers.keys()][0]}`,
      "Adım bekleniyor. Sorulduğunda telefonunuzdan onaylayın.",
      "Hiçbir şey çalıştırılmadı. Adım sunucuya geri veriliyor.",
      "Hiçbir şey çalıştırılmadı: adımın hedefi burada belirttiğiniz hedeflerden değil. (target_not_allowed_here)",
    ]);
    await expect(cmd(["enroll"], { backend: { ...backend, get: () => { throw new Error("locked"); } } })).rejects.toThrow(/güvenli bir kimlik bilgisi deposu yok/);
  });

  it("has every message a person reads in all locale tables, and no fixed English beside them", () => {
    const used = new Set<string>();
    for (const file of ["executor-command", "executor-client", "executor-key-store", "executor-journal"]) {
      const source = readFileSync(`src/daemon/${file}.ts`, "utf8");
      for (const m of source.matchAll(/\bt\("([^"]+)"/g)) used.add(m[1]);
      expect(source.match(/(?:print\(|ExecutorError\()["`](?!\$\{t\()/g), file).toBeNull();
    }
    const keys = executorRows.map(row => row[0] as string);
    for (const key of used) for (const locale of LOCALES) expect(catalogue[locale][key], `${locale}: ${key}`).toBeTruthy();
    expect(keys.filter(key => !used.has(key) && !key.startsWith("Local session finished."))).toEqual([]);
    expect(executorRows.filter(row => row.length !== LOCALES.length)).toEqual([]);
  });
});
