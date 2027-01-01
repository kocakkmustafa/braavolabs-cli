import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";
import { MACH_SERVICES, SECRET_PATHS, insideRoot, runCoder, runHook, sandboxArgv, seatbeltProfile } from "../coder";
import { isProtectedIn, isProtectedPath } from "../protected-paths";
import type { StreamEvent } from "../../core/providers";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "braavo-hard-"))); dirs.push(d); return d; };
// The sandbox of macOS, which no other system has: Windows has none, and there the coder starts no command and no hook.
const hasSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

const EXPECTED_SECRETS = [".claude", ".codex", ".config/gcloud", ".azure", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml", ".vault-token", ".terraform.d/credentials.tfrc.json", ".bash_history", ".zsh_history", ".python_history", ".node_repl_history"];

describe("item 1: bwrap argv", () => {
  it("binds .github read-only like .git and starts a new session", () => {
    const root = tmp(); const home = tmp();
    mkdirSync(join(root, ".git")); mkdirSync(join(root, ".github"));
    const argv = sandboxArgv(root, "true", "linux", home, () => true)!;
    expect(argv).toContain("--new-session");
    for (const d of [".git", ".github"]) {
      const i = argv.findIndex((a, k) => a === "--ro-bind" && argv[k + 1] === join(root, d));
      expect(i, d).toBeGreaterThan(-1);
      expect(argv[i + 2]).toBe(join(root, d));
    }
  });
  it("does not bind a missing .github", () => {
    const root = tmp(); const home = tmp();
    expect(sandboxArgv(root, "true", "linux", home, () => true)!).not.toContain(join(root, ".github"));
  });
});

describe("item 2: secret list", () => {
  it("covers the extended credential and history paths", () => {
    for (const p of EXPECTED_SECRETS) expect(SECRET_PATHS, p).toContain(p);
  });
  it("macOS profile denies every secret path", () => {
    const profile = seatbeltProfile();
    for (const p of EXPECTED_SECRETS) expect(profile, p).toContain(`"/${p}"`);
  });
  it("bwrap masks every existing secret path under HOME", () => {
    const home = tmp(); const root = tmp();
    for (const p of EXPECTED_SECRETS) { mkdirSync(join(home, p, ".."), { recursive: true }); writeFileSync(join(home, p), "x"); }
    const argv = sandboxArgv(root, "true", "linux", home, () => true)!;
    for (const p of EXPECTED_SECRETS) expect(argv, p).toContain(join(home, p));
  });
});

describe("item 3: HOME real path", () => {
  const linked = () => { const real = tmp(); const link = join(tmp(), "home-link"); symlinkSync(real, link); return { real, link }; };
  it("linux masks use the real HOME", () => {
    const { real, link } = linked(); const root = tmp();
    mkdirSync(join(real, ".ssh"));
    const argv = sandboxArgv(root, "true", "linux", link, () => true)!;
    expect(argv).toContain(join(real, ".ssh"));
    expect(argv.some(a => a.startsWith(link))).toBe(false);
  });
  it.runIf(hasSandbox)("macOS argv passes the real HOME", () => {
    const { real, link } = linked(); const root = tmp();
    const argv = sandboxArgv(root, "true", "darwin", link)!;
    expect(argv).toContain(`HOME=${real}`);
    expect(argv.join("\n")).not.toContain(link);
  });
  it.runIf(hasSandbox)("a fake secret is unreadable through a symlinked HOME (real sandbox-exec)", () => {
    const { real, link } = linked(); const root = tmp();
    mkdirSync(join(real, ".ssh")); writeFileSync(join(real, ".ssh", "id"), "TOPSECRET\n");
    const argv = sandboxArgv(root, `cat "${link}/.ssh/id" "${real}/.ssh/id" 2>&1; echo done`, "darwin", link)!;
    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(r.stdout).toContain("done");
    expect(r.stdout).not.toContain("TOPSECRET");
  });
});

describe("item 4: mach-lookup", () => {
  it("has no bare (allow mach-lookup) and no keychain or identity services", () => {
    const profile = seatbeltProfile();
    expect(profile).not.toMatch(/\(allow mach-lookup\s*\)/);
    expect(profile).toMatch(/\(allow mach-lookup \(global-name /);
    const mach = profile.split("\n").filter(l => l.includes("mach-lookup")).join("\n");
    for (const bad of ["SecurityServer", "securityd", "secd", "keychain", "com.apple.security", "trustd.agent", "accountsd", "CloudKeychain", "ocspd"]) expect(mach.toLowerCase(), bad).not.toContain(bad.toLowerCase());
  });
  it("MACH_SERVICES is exactly the reviewed allowlist (adding a service is a deliberate test change)", () => {
    expect([...MACH_SERVICES]).toEqual([
      "com.apple.system.logger", "com.apple.logd", "com.apple.system.notification_center", "com.apple.system.opendirectoryd.libinfo",
      "com.apple.cfprefsd.daemon", "com.apple.cfprefsd.agent", "com.apple.diagnosticd", "com.apple.coreservices.quarantine-resolver",
      "com.apple.FSEvents", "com.apple.fseventsd", "com.apple.system.opendirectoryd.membership", "com.apple.bsd.dirhelper",
      "com.apple.lsd.mapdb", "com.apple.CoreServices.coreservicesd",
    ]);
  });
  it.runIf(hasSandbox)("basic tools still run (real sandbox-exec)", () => {
    const root = tmp(); const home = tmp();
    const script = `"${process.execPath}" -e 'console.log("node-ok")'; git --version; sh -c 'echo sh-ok'`;
    const argv = sandboxArgv(root, script, "darwin", home)!;
    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    expect(r.stdout).toContain("node-ok");
    expect(r.stdout).toMatch(/git version/);
    expect(r.stdout).toContain("sh-ok");
  });
});

describe("YENI-55: hook proxy rule is IPv4 TCP only", () => {
  it("profile uses tcp4, not a bare remote ip", () => {
    const p = seatbeltProfile(undefined, 4321);
    expect(p).toContain('(remote tcp4 "localhost:4321")');
    expect(p).not.toContain("(remote ip");
  });
  it.runIf(hasSandbox)("real sandbox-exec: 127.0.0.1 TCP reaches the proxy port; ::1 TCP and UDP do not", async () => {
    const listen4 = await new Promise<net.Server>((res, rej) => { const s = net.createServer(c => c.destroy()); s.once("error", rej); s.listen(0, "127.0.0.1", () => res(s)); });
    const port = (listen4.address() as net.AddressInfo).port;
    const listen6 = await new Promise<net.Server | null>(res => { const s = net.createServer(c => c.destroy()); s.once("error", () => res(null)); s.listen(port, "::1", () => res(s)); });
    const got: string[] = [];
    const udp = (type: "udp4" | "udp6", addr: string) => new Promise<dgram.Socket | null>(res => {
      const s = dgram.createSocket(type); s.on("message", () => got.push(type)); s.once("error", () => res(null)); s.bind(port, addr, () => res(s));
    });
    const u4 = await udp("udp4", "127.0.0.1"); const u6 = await udp("udp6", "::1");
    const root = tmp(); const home = tmp();
    const probe = `const net=require("net"),dgram=require("dgram");const [k,port]=process.argv.slice(1);const p=+port;
      if(k==="tcp4"||k==="tcp6"){const s=net.connect({host:k==="tcp4"?"127.0.0.1":"::1",port:p});s.on("connect",()=>{console.log("open");process.exit(0)});s.on("error",()=>{console.log("blocked");process.exit(0)});setTimeout(()=>{console.log("blocked");process.exit(0)},1500)}
      else{const s=dgram.createSocket(k);s.send("x",p,k==="udp4"?"127.0.0.1":"::1",()=>setTimeout(()=>process.exit(0),300));s.on("error",()=>process.exit(0))}`;
    const run = (kind: string) => {
      const argv = sandboxArgv(root, `"${process.execPath}" -e '${probe.replace(/'/g, "'\\''")}' ${kind} ${port}`, "darwin", home, undefined, port)!;
      return new Promise<string>(res => execFile(argv[0], argv.slice(1), { cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }, (_e, out) => res(String(out).trim())));
    };
    try {
      expect(await run("tcp4")).toBe("open");
      if (listen6) expect(await run("tcp6")).toBe("blocked");
      await run("udp4"); await run("udp6");
      await new Promise(r => setTimeout(r, 300));
      expect(got).toEqual([]);
    } finally { listen4.close(); listen6?.close(); u4?.close(); u6?.close(); }
  });
});

describe("item 5: more protected paths", () => {
  it.each([".pnpmfile.cjs", ".envrc", ".pre-commit-config.yaml", ".pre-commit-config.yml", "sub/.envrc"])("file %s", p => { expect(isProtectedPath(p)).toBe(true); });
  it.each([".vscode/tasks.json", ".devcontainer/devcontainer.json", ".braavo/hooks.json", "a/.vscode/settings.json"])("dir path %s", p => { expect(isProtectedPath(p)).toBe(true); });
});

describe("item 6: '..foo' is not outside", () => {
  it("isProtectedIn treats ..foo/package.json as inside and protected", () => {
    const root = tmp();
    expect(isProtectedIn(root, "..foo/package.json")).toBe(true);
    expect(isProtectedIn(root, "../package.json")).toBe(false);
  });
  it("insideRoot accepts ..foo/a.ts but still refuses ..", () => {
    const root = tmp();
    expect(insideRoot(root, "..foo/a.ts")).toBe(join(root, "..foo", "a.ts"));
    expect(() => insideRoot(root, "../a.ts")).toThrow(/outside the project/);
  });
});

describe("item 7: no sandbox, no run, no hook", () => {
  const write = () => {
    const sent: unknown[] = []; let i = 0;
    const turns: StreamEvent[][] = [[{ type: "tool_call", call: { id: "1", name: "write_file", argumentsJson: JSON.stringify({ path: "a.ts", content: "export {};\n" }) } }, { type: "done", stopReason: "tool_use" }], [{ type: "done", stopReason: "end_turn" }]];
    const call = { ok: true as const, async *stream(r: unknown) { sent.push(r); for (const ev of turns[i++] ?? []) yield ev; } };
    return { call: call as never, sent };
  };
  it("runCoder with hooks and no bwrap on Linux stops with sandbox_unavailable", async () => {
    const root = tmp(); const cp = tmp(); const side = join(root, "side.txt"); const { call, sent } = write();
    const r = await runCoder({ root, task: "t", call, hooks: { preWrite: [`echo x > "${side}"`], postWrite: [] }, checkpointDir: cp, sessionId: "h1", sandbox: { platform: "linux", has: () => false } });
    expect(r.stopReason).toBe("sandbox_unavailable");
    expect(sent).toHaveLength(0);
    expect(existsSync(side)).toBe(false);
  });
  it("runHook never runs the hook when no sandbox exists", () => {
    const root = tmp(); const side = join(root, "side.txt");
    for (const platform of ["linux", "win32"] as const) {
      const r = runHook(`echo x > "${side}"`, root, "a.ts", platform, () => false);
      expect(r.ok).toBe(false);
      expect(r.output).toMatch(/no OS sandbox/);
      expect(existsSync(side)).toBe(false);
    }
  });
});

describe("YENI-54: linked secret folders", () => {
  const fakeHome = () => {
    const home = tmp();
    mkdirSync(join(home, "dotfiles", "aws"), { recursive: true });
    writeFileSync(join(home, "dotfiles", "aws", "credentials"), "FAKE-LINKED-SECRET\n");
    symlinkSync(join(home, "dotfiles", "aws"), join(home, ".aws"));
    return home;
  };
  const cat = (home: string, path: string) => {
    const root = tmp();
    const argv = sandboxArgv(root, `cat "${path}"`, "darwin", home)!;
    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", timeout: 20_000, env: { PATH: "/usr/bin:/bin", HOME: home } });
    return { r, text: `${r.stdout}${r.stderr}` };
  };

  it.runIf(hasSandbox)("really denies a linked secret folder and its real target (real sandbox-exec)", () => {
    const home = fakeHome();
    for (const p of [join(home, ".aws", "credentials"), join(home, "dotfiles", "aws", "credentials")]) {
      const { r, text } = cat(home, p);
      expect(r.status, p).not.toBe(0);
      expect(text).not.toContain("FAKE-LINKED-SECRET");
    }
  });

  it.runIf(hasSandbox)("denies a secret folder reached through a linked parent (.config -> dotfiles/config)", () => {
    const home = tmp();
    mkdirSync(join(home, "dotfiles", "config", "gh"), { recursive: true });
    writeFileSync(join(home, "dotfiles", "config", "gh", "hosts.yml"), "FAKE-LINKED-SECRET\n");
    symlinkSync(join(home, "dotfiles", "config"), join(home, ".config"));
    for (const p of [join(home, ".config", "gh", "hosts.yml"), join(home, "dotfiles", "config", "gh", "hosts.yml")]) {
      const { r, text } = cat(home, p);
      expect(r.status, p).not.toBe(0);
      expect(text).not.toContain("FAKE-LINKED-SECRET");
    }
  });

  it.runIf(hasSandbox)("macOS argv lists the real target; the profile never embeds the path text", () => {
    const home = tmp();
    const odd = join(home, 'dot"files\\x');
    mkdirSync(join(odd, "aws"), { recursive: true });
    symlinkSync(join(odd, "aws"), join(home, ".aws"));
    const argv = sandboxArgv(tmp(), "true", "darwin", home)!;
    expect(argv).toContain(`SECRET0=${join(odd, "aws")}`);
    const profile = argv[argv.indexOf("-p") + 1];
    expect(profile).not.toContain(odd);
    expect(profile).toContain('(deny file-read*');
    expect(profile).toContain('(deny file-write* (subpath (param "SECRET0"))');
  });

  it("seatbeltProfile without linked targets adds no write deny and no SECRET params", () => {
    const p = seatbeltProfile();
    expect(p).not.toContain("SECRET0");
    expect(p).not.toContain("(deny file-write* (subpath (param");
  });

  it("macOS argv skips a broken link without error", () => {
    if (!hasSandbox) return;
    const home = tmp();
    symlinkSync(join(home, "missing-target"), join(home, ".aws"));
    const argv = sandboxArgv(tmp(), "true", "darwin", home)!;
    expect(argv.some(a => a.startsWith("SECRET"))).toBe(false);
  });

  it("linux argv masks the real target of a linked secret folder", () => {
    const home = fakeHome();
    const argv = sandboxArgv(tmp(), "true", "linux", home, () => true)!;
    const i = argv.findIndex((a, k) => a === "--tmpfs" && argv[k + 1] === join(home, "dotfiles", "aws"));
    expect(i).toBeGreaterThan(-1);
    expect(argv).not.toContain(join(home, ".aws"));
  });

  it("linux argv skips a broken link without error", () => {
    const home = tmp();
    symlinkSync(join(home, "missing-target"), join(home, ".aws"));
    expect(() => sandboxArgv(tmp(), "true", "linux", home, () => true)).not.toThrow();
  });
});
