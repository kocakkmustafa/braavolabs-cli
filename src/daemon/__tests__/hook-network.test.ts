import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHooks, runHookNet, sandboxArgv, seatbeltProfile } from "../coder";

// The sandbox of macOS, which no other system has: Windows has none, and there the coder starts no command and no hook.
const hasSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const PUBLIC = "93.184.216.34";
const closers: Array<() => unknown> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
  vi.restoreAllMocks();
});

const root = () => realpathSync(mkdtempSync(join(tmpdir(), "braavo-hn-")));

/** A local TCP server in this process: the "outside world" a hook must not reach directly. */
async function localServer(): Promise<{ port: number; hits: () => number }> {
  let n = 0;
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    n++;
    sockets.add(s);
    s.on("error", () => {});
    s.on("data", (d) => s.write(d));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => {
    server.close();
    for (const s of sockets) s.destroy();
  });
  return { port: (server.address() as { port: number }).port, hits: () => n };
}

describe("seatbelt profile and argv", () => {
  it("has no network rule by default and only a loopback rule for the proxy port", () => {
    expect(seatbeltProfile()).not.toContain("network");
    const p = seatbeltProfile(undefined, 4321);
    expect(p).toContain('(allow network-outbound (remote tcp4 "localhost:4321"))');
    expect(p.match(/network/g)?.length).toBe(1);
    expect(p).not.toContain("(allow network*");
  });
  it("Linux argv is unchanged by a proxy port and keeps the network namespace unshared", () => {
    const base = sandboxArgv("/tmp/p", "true", "linux", "/nonexistent-home", () => true);
    const withPort = sandboxArgv("/tmp/p", "true", "linux", "/nonexistent-home", () => true, 4321);
    expect(withPort).toEqual(base);
    expect(withPort).toContain("--unshare-all");
    expect(withPort).not.toContain("--share-net");
  });
});

describe("loadHooks · network setting", () => {
  it("reads network.allow only from the user's file and ignores the project's with one warning", () => {
    const dir = root();
    const user = join(dir, "user.json");
    const project = join(dir, "project.json");
    writeFileSync(
      user,
      JSON.stringify({ postWrite: ["echo u"], network: { allow: ["Registry.npmjs.org", "127.0.0.1", "*"] } }),
    );
    writeFileSync(project, JSON.stringify({ postWrite: ["echo p"], network: { allow: ["evil.example"] } }));
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const hooks = loadHooks([user, project], { userFile: user });
    expect(hooks.postWrite).toEqual(["echo u", "echo p"]);
    expect(hooks.network).toEqual(["registry.npmjs.org"]);
    loadHooks([user, project], { userFile: user });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("network")).length).toBe(1);
  });
  it("a project-only network setting grants nothing", () => {
    const dir = root();
    const project = join(dir, "project.json");
    writeFileSync(project, JSON.stringify({ postWrite: ["echo p"], network: { allow: ["evil.example"] } }));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const hooks = loadHooks([join(dir, "missing-user.json"), project], { userFile: join(dir, "missing-user.json") });
    expect(hooks.network ?? []).toEqual([]);
  });
  it("no setting means no network key at all", () => {
    expect(loadHooks([])).toEqual({ preWrite: [], postWrite: [] });
  });
});

describe("hooks without a network setting (real sandbox-exec)", () => {
  it.runIf(hasSandbox)("cannot reach a local server directly", async () => {
    const srv = await localServer();
    const r = await runHookNet(
      `/usr/bin/nc -z -w 2 127.0.0.1 ${srv.port} && echo REACHED || echo BLOCKED`,
      root(),
      "a.ts",
      "darwin",
      { allow: [] },
    );
    expect(r.output).toContain("BLOCKED");
    expect(srv.hits()).toBe(0);
  });
});

describe("hooks with a network setting (real sandbox-exec, fake lookup/connect)", () => {
  async function run(command: string, allow: string[], dns: Record<string, string[]>) {
    const upstream = await localServer();
    const direct = await localServer();
    const dialed: Array<{ host: string; port: number }> = [];
    const r = await runHookNet(command.replace("$DIRECT", String(direct.port)), root(), "a.ts", "darwin", {
      allow,
      lookup: async (h) => {
        if (!dns[h]) throw new Error("ENOTFOUND");
        return dns[h];
      },
      connect: (t) => {
        dialed.push(t);
        return netConnect(upstream.port, "127.0.0.1");
      },
    });
    return { r, dialed, direct, upstream };
  }
  const viaProxy = (target: string) =>
    `p=\${HTTPS_PROXY##*:}; printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n' | /usr/bin/nc -w 2 127.0.0.1 $p | head -1`;

  it.runIf(hasSandbox)(
    "cannot connect directly, can reach the proxy, and the allowed target is dialed at its checked IP",
    async () => {
      const { r, dialed, direct } = await run(
        `/usr/bin/nc -z -w 2 127.0.0.1 $DIRECT && echo DIRECT-OK || echo DIRECT-BLOCKED; ${viaProxy("registry.example.com:443")}`,
        ["example.com"],
        { "registry.example.com": [PUBLIC] },
      );
      expect(r.output).toContain("DIRECT-BLOCKED");
      expect(direct.hits()).toBe(0);
      expect(r.output).toContain("HTTP/1.1 200");
      expect(dialed).toEqual([{ host: PUBLIC, port: 443 }]);
    },
  );

  it.runIf(hasSandbox)("a target that is not on the list is refused by the proxy and never dialed", async () => {
    const { r, dialed } = await run(viaProxy("other.test:443"), ["example.com"], { "other.test": [PUBLIC] });
    expect(r.output).toContain("HTTP/1.1 403");
    expect(dialed).toEqual([]);
  });

  it.runIf(hasSandbox)("sets all four proxy variables", async () => {
    const { r } = await run('echo "$HTTPS_PROXY|$HTTP_PROXY|$https_proxy|$http_proxy"', ["example.com"], {});
    const [a, b, c, d] = r.output.split("|");
    expect(a).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect([b, c, d.trim()]).toEqual([a, a, a]);
  });

  it.runIf(hasSandbox)("the proxy is closed once the hook ends", async () => {
    const { r } = await run('echo "$HTTPS_PROXY"', ["example.com"], {});
    const port = Number(r.output.trim().split(":").pop());
    const outcome = await new Promise<string>((resolve) => {
      const s = netConnect(port, "127.0.0.1");
      s.on("error", () => resolve("refused"));
      s.on("connect", () => {
        s.destroy();
        resolve("open");
      });
    });
    expect(outcome).toBe("refused");
  });
});

describe("hook timeout and output cap (real sandbox-exec)", () => {
  it.runIf(hasSandbox)(
    "a timeout kills the whole process group: a background child never writes later",
    async () => {
      const dir = root();
      const marker = join(dir, "leaked.txt");
      const r = await runHookNet(`(sleep 3; echo leaked > "${marker}") & sleep 25`, dir, "a.ts", "darwin", {
        allow: ["example.com"],
        timeoutMs: 1000,
      });
      expect(r.ok).toBe(false);
      await new Promise((res) => setTimeout(res, 4500));
      expect(existsSync(marker)).toBe(false);
    },
    15_000,
  );

  it.runIf(hasSandbox)(
    "a hook with a background child returns near the time limit and the proxy is closed",
    async () => {
      const t0 = Date.now();
      const r = await runHookNet("echo $HTTPS_PROXY; sleep 15 & sleep 25", root(), "a.ts", "darwin", {
        allow: ["example.com"],
        timeoutMs: 1500,
      });
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(r.ok).toBe(false);
      const port = Number(r.output.split("\n")[0].split(":").pop());
      const outcome = await new Promise<string>((resolve) => {
        const s = netConnect(port, "127.0.0.1");
        s.on("error", () => resolve("refused"));
        s.on("connect", () => {
          s.destroy();
          resolve("open");
        });
      });
      expect(outcome).toBe("refused");
    },
  );
  it.runIf(hasSandbox)("exceeding the output cap kills the process group too", async () => {
    const t0 = Date.now();
    const r = await runHookNet("yes", root(), "a.ts", "darwin", { allow: ["example.com"], maxBytes: 50_000 });
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.ok).toBe(false);
  });
});

describe("Linux", () => {
  it("does not apply the network setting: one note, no proxy variables, hook runs as before", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const r = await runHookNet("echo hi", root(), "a.ts", "linux", { allow: ["example.com"] }, () => false);
    expect(r).toEqual({ ok: false, output: "no OS sandbox available; hook not run" });
    const notes = write.mock.calls.map((c) => String(c[0])).filter((t) => t.includes("macOS only"));
    expect(notes).toEqual(["network for hooks is supported on macOS only; this hook runs without network\n"]);
  });
});
