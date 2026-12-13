import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, connect as netConnect, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseHookNetwork, startHookProxy } from "../hook-proxy";

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
});

const PUBLIC = "93.184.216.34";

/** A local TCP echo server standing in for the "internet"; the proxy's connect hook is pointed at it. */
async function echoServer(): Promise<{ port: number; server: Server }> {
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.on("data", (d) => s.write(d));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(
    () =>
      new Promise((r) => {
        server.close(() => r(undefined));
        for (const s of sockets) s.destroy();
      }),
  );
  return { port: (server.address() as { port: number }).port, server };
}

async function setup(allow: string[], dns: Record<string, string[]>) {
  const echo = await echoServer();
  const dialed: Array<{ host: string; port: number }> = [];
  const looked: string[] = [];
  const proxy = await startHookProxy({
    allow,
    lookup: async (h) => {
      looked.push(h);
      if (!dns[h]) throw new Error("ENOTFOUND");
      return dns[h];
    },
    connect: ({ host, port }) => {
      dialed.push({ host, port });
      return netConnect(echo.port, "127.0.0.1");
    },
  });
  closers.push(() => proxy.close());
  return { proxy, dialed, looked, echo };
}

/** Send a raw request to the proxy and read the reply head (and optionally a tunnelled echo). */
async function raw(port: number, head: string, then?: (s: Socket) => void): Promise<string> {
  const s = netConnect(port, "127.0.0.1");
  s.on("error", () => {});
  let out = "";
  s.on("data", (d) => {
    out += d.toString();
  });
  await once(s, "connect");
  s.write(head);
  then?.(s);
  await new Promise((r) => setTimeout(r, 150));
  s.destroy();
  return out;
}
const connectLine = (t: string) => `CONNECT ${t} HTTP/1.1\r\nHost: ${t}\r\n\r\n`;

describe("startHookProxy · CONNECT", () => {
  it("tunnels an allowed host and dials the checked IP, not the name", async () => {
    const { proxy, dialed } = await setup(["registry.npmjs.org"], { "registry.npmjs.org": [PUBLIC] });
    const out = await raw(proxy.port, connectLine("registry.npmjs.org:443"), (s) =>
      setTimeout(() => s.write("ping"), 60),
    );
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    expect(out).toContain("ping");
    expect(dialed).toEqual([{ host: PUBLIC, port: 443 }]);
  });

  it("allows subdomains of an allowed name", async () => {
    const { proxy, dialed } = await setup(["npmjs.org"], { "registry.npmjs.org": [PUBLIC] });
    expect(await raw(proxy.port, connectLine("registry.npmjs.org:443"))).toMatch(/^HTTP\/1\.1 200/);
    expect(dialed).toHaveLength(1);
  });

  it("refuses a host that is not on the list with 403 and never resolves or dials it", async () => {
    const { proxy, dialed, looked } = await setup(["registry.npmjs.org"], { "evil.example": [PUBLIC] });
    expect(await raw(proxy.port, connectLine("evil.example:443"))).toMatch(/^HTTP\/1\.1 403/);
    expect(looked).toEqual([]);
    expect(dialed).toEqual([]);
  });

  it("refuses an allowed name that resolves to a private address", async () => {
    const { proxy, dialed } = await setup(["registry.npmjs.org"], { "registry.npmjs.org": ["10.0.0.5"] });
    expect(await raw(proxy.port, connectLine("registry.npmjs.org:443"))).toMatch(/^HTTP\/1\.1 403/);
    expect(dialed).toEqual([]);
  });

  it("refuses when any one of several resolved addresses is private", async () => {
    const { proxy, dialed } = await setup(["registry.npmjs.org"], { "registry.npmjs.org": [PUBLIC, "127.0.0.1"] });
    expect(await raw(proxy.port, connectLine("registry.npmjs.org:443"))).toMatch(/^HTTP\/1\.1 403/);
    expect(dialed).toEqual([]);
  });

  it("refuses ports other than 443 and 80", async () => {
    const { proxy, dialed } = await setup(["registry.npmjs.org"], { "registry.npmjs.org": [PUBLIC] });
    for (const port of [22, 8080, 6379])
      expect(await raw(proxy.port, connectLine(`registry.npmjs.org:${port}`))).toMatch(/^HTTP\/1\.1 403/);
    expect(dialed).toEqual([]);
  });

  it("refuses an IP-literal target even when it looks public", async () => {
    const { proxy, dialed } = await setup(["registry.npmjs.org"], {});
    for (const t of [`${PUBLIC}:443`, "127.0.0.1:443", "[2606:4700::1111]:443"])
      expect(await raw(proxy.port, connectLine(t))).toMatch(/^HTTP\/1\.1 403/);
    expect(dialed).toEqual([]);
  });

  it("answers 502 when the name does not resolve", async () => {
    const { proxy } = await setup(["registry.npmjs.org"], {});
    expect(await raw(proxy.port, connectLine("registry.npmjs.org:443"))).toMatch(/^HTTP\/1\.1 502/);
  });
});

describe("startHookProxy · plain HTTP", () => {
  it("forwards an allowed host to the checked IP", async () => {
    const dialed: Array<{ host: string; port: number }> = [];
    const origin = createHttpServer((req, res) => {
      res.setHeader("x-seen-host", String(req.headers.host));
      res.end(`hello ${req.url}`);
    });
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    closers.push(() => {
      origin.close();
      origin.closeAllConnections();
    });
    const originPort = (origin.address() as { port: number }).port;
    const proxy = await startHookProxy({
      allow: ["example.org"],
      lookup: async () => [PUBLIC],
      connect: ({ host, port }) => {
        dialed.push({ host, port });
        return netConnect(originPort, "127.0.0.1");
      },
    });
    closers.push(() => proxy.close());
    const res = await fetch(`http://127.0.0.1:${proxy.port}/`, { method: "GET", headers: {} }).catch(() => null);
    expect(res).not.toBeNull(); // direct (non-proxy) request to the proxy itself is refused, not forwarded
    expect(res?.status).toBe(403);
    const out = await raw(
      proxy.port,
      "GET http://example.org/a/b?c=1 HTTP/1.1\r\nHost: example.org\r\nConnection: close\r\n\r\n",
    );
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    expect(out).toContain("hello /a/b?c=1");
    expect(dialed).toEqual([{ host: PUBLIC, port: 80 }]);
  });

  it("refuses a plain HTTP host that is not allowed, resolves private, or uses another port", async () => {
    const { proxy, dialed } = await setup(["example.org"], {
      "example.org": [PUBLIC],
      "intranet.example.org": ["192.168.1.9"],
      "other.test": [PUBLIC],
    });
    const get = (u: string) => raw(proxy.port, `GET ${u} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    expect(await get("http://other.test/")).toMatch(/^HTTP\/1\.1 403/);
    expect(await get("http://intranet.example.org/")).toMatch(/^HTTP\/1\.1 403/);
    expect(await get("http://example.org:8080/")).toMatch(/^HTTP\/1\.1 403/);
    expect(await get(`http://${PUBLIC}/`)).toMatch(/^HTTP\/1\.1 403/);
    expect(dialed).toEqual([]);
  });
});

describe("startHookProxy · Host pinning", () => {
  it("rewrites the Host header from the request URL (no domain fronting)", async () => {
    const seen: string[] = [];
    const origin = createHttpServer((req, res) => {
      seen.push(String(req.headers.host));
      res.end("ok");
    });
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    closers.push(() => {
      origin.close();
      origin.closeAllConnections();
    });
    const originPort = (origin.address() as { port: number }).port;
    const proxy = await startHookProxy({
      allow: ["example.com"],
      lookup: async () => [PUBLIC],
      connect: () => netConnect(originPort, "127.0.0.1"),
    });
    closers.push(() => proxy.close());
    const out = await raw(
      proxy.port,
      "GET http://example.com/x HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n",
    );
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    expect(seen).toEqual(["example.com"]);
  });
});

describe("startHookProxy · strict CONNECT parsing", () => {
  it("refuses malformed names and ports without resolving them", async () => {
    const { proxy, dialed, looked } = await setup(["example.com"], { "x.example.com": [PUBLIC] });
    for (const t of [
      "user@x.example.com:443",
      "*.example.com:443",
      "evil.com/.example.com:443",
      "x.example.com :443",
      "x..example.com:443",
      "-x.example.com:443",
      "x.example.com:0443",
      "x.example.com:00",
      "x.example.com:99999",
    ])
      expect(await raw(proxy.port, connectLine(t)), t).toMatch(/^HTTP\/1\.1 40[03]/); // 400 = the HTTP parser itself rejects the line
    expect(looked).toEqual([]);
    expect(dialed).toEqual([]);
  });
});

describe("startHookProxy · close race", () => {
  it("does not open an upstream connection for a CONNECT that was waiting on DNS when close() ran", async () => {
    let release: (v: string[]) => void = () => {};
    const gate = new Promise<string[]>((r) => {
      release = r;
    });
    let asked: () => void = () => {};
    const askedP = new Promise<void>((r) => {
      asked = r;
    });
    const dialed: Array<{ host: string; port: number }> = [];
    const proxy = await startHookProxy({
      allow: ["example.com"],
      lookup: () => {
        asked();
        return gate;
      },
      connect: (t) => {
        dialed.push(t);
        return netConnect(1, "127.0.0.1");
      },
    });
    const pending = raw(proxy.port, connectLine("x.example.com:443"));
    await askedP;
    const closing = proxy.close();
    release([PUBLIC]);
    await pending;
    await closing;
    await new Promise((r) => setTimeout(r, 100));
    expect(dialed).toEqual([]);
  });
});

describe("startHookProxy · lifecycle", () => {
  it("listens on loopback on a random port and stops accepting after close()", async () => {
    const proxy = await startHookProxy({ allow: ["example.org"], lookup: async () => [PUBLIC] });
    expect(proxy.port).toBeGreaterThan(0);
    await proxy.close();
    await expect(raw(proxy.port, connectLine("example.org:443"))).rejects.toBeTruthy();
  });
});

describe("parseHookNetwork", () => {
  it("returns the valid names, lowercased and de-duplicated", () => {
    expect(
      parseHookNetwork({
        allow: ["Registry.NPMJS.org", " github.com ", "github.com", "objects.githubusercontent.com."],
      }),
    ).toEqual(["registry.npmjs.org", "github.com", "objects.githubusercontent.com"]);
  });

  it("drops IPs, localhost, wildcards, local suffixes, ports, URLs and non-strings", () => {
    const bad = [
      "127.0.0.1",
      "93.184.216.34",
      "::1",
      "[::1]",
      "localhost",
      "foo.localhost",
      "*",
      "*.npmjs.org",
      "npmjs.*",
      "printer.local",
      "db.internal",
      "singlelabel",
      "host:443",
      "https://npmjs.org",
      "npmjs.org/x",
      "a b.com",
      "",
      "  ",
      "-bad.com",
      "bad-.com",
      "a..b.com",
      42,
      null,
      {},
    ];
    expect(parseHookNetwork({ allow: [...bad, "ok.example.com"] })).toEqual(["ok.example.com"]);
  });

  it("returns an empty list for missing or malformed settings", () => {
    for (const v of [
      undefined,
      null,
      "registry.npmjs.org",
      5,
      [],
      {},
      { allow: "x.com" },
      { allow: null },
      { allow: [] },
    ])
      expect(parseHookNetwork(v)).toEqual([]);
  });
});
