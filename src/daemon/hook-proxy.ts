import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, connect as netConnect, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { hostMatches, isPrivateAddress } from "./browse";

/**
 * Allowlisting egress proxy for hooks (YENI-53). A hook runs without network by default; when the
 * user's own settings list hosts, the hook gets a loopback proxy that only reaches those names,
 * only on ports 443/80, and only at addresses that are not private. The name is resolved here,
 * every answer is checked, and the connection is pinned to the checked IP (no second lookup).
 */

export interface HookProxyDeps {
  /** Names (and their subdomains) the hook may reach. */
  allow: string[];
  /** DNS lookup (all addresses); injectable for tests. */
  lookup?: (host: string) => Promise<string[]>;
  /** Opens the upstream TCP connection to an already-checked address; injectable for tests. */
  connect?: (target: { host: string; port: number }) => Duplex;
}

export interface HookProxy {
  port: number;
  close(): Promise<void>;
}

const PORTS = new Set([80, 443]);
const defaultLookup = async (host: string) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);
const defaultConnect = ({ host, port }: { host: string; port: number }): Duplex => netConnect({ host, port });
const HOP = new Set([
  "proxy-connection",
  "proxy-authorization",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
]);

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const HOST_LABEL = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;

/** True for a plain DNS name a user may allow: no IP, no localhost/local suffixes, no wildcard, no port. */
function validName(name: string): boolean {
  if (!name || name.length > 253 || isIP(name.replace(/^\[|\]$/g, ""))) return false;
  const labels = name.split(".");
  if (labels.length < 2 || !labels.every((l) => HOST_LABEL.test(l))) return false;
  const last = labels[labels.length - 1];
  return !["localhost", "local", "internal"].includes(last) && !/^\d+$/.test(last);
}

/** Validate the `network` setting: `{ allow: string[] }` → clean lower-case names; invalid entries are dropped. */
export function parseHookNetwork(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const allow = (raw as { allow?: unknown }).allow;
  if (!Array.isArray(allow)) return [];
  const out: string[] = [];
  for (const item of allow.slice(0, 200)) {
    if (typeof item !== "string") continue;
    const name = item.trim().toLowerCase().replace(/\.$/, "");
    if (validName(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

export async function startHookProxy(deps: HookProxyDeps): Promise<HookProxy> {
  const allow = parseHookNetwork({ allow: deps.allow });
  const lookup = deps.lookup ?? defaultLookup;
  const connect = deps.connect ?? defaultConnect;
  const sockets = new Set<Duplex>();
  let closed = false;
  const track = <T extends Duplex>(s: T): T => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {});
    return s;
  };

  /** Policy + resolution: throws Refused, otherwise the one address the connection is pinned to. */
  async function check(rawHost: string, port: number): Promise<string> {
    const host = rawHost
      .replace(/^\[|\]$/g, "")
      .toLowerCase()
      .replace(/\.$/, "");
    if (isIP(host)) throw new Refused(403, "IP addresses are not allowed");
    if (!validName(host)) throw new Refused(403, "not a plain DNS name");
    if (!PORTS.has(port)) throw new Refused(403, `port ${port} is not allowed`);
    if (!allow.some((p) => hostMatches(host, p)))
      throw new Refused(403, `${host} is not on the hook network allow list`);
    let addresses: string[];
    try {
      addresses = await lookup(host);
    } catch {
      throw new Refused(502, `could not resolve ${host}`);
    }
    if (!addresses.length) throw new Refused(502, `could not resolve ${host}`);
    if (addresses.some(isPrivateAddress)) throw new Refused(403, `${host} resolves to a private address`);
    if (closed) throw new Refused(503, "proxy is closed");
    return addresses[0];
  }

  const server: Server = createServer((req, res) => {
    void forward(req, res);
  });
  server.on("connection", (s) => track(s));

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (e: unknown) => {
      const status = e instanceof Refused ? e.status : 502;
      if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain", connection: "close" });
      res.end(e instanceof Refused ? e.message : "upstream error");
    };
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "");
      } catch {
        throw new Refused(403, "only proxy requests with an absolute URL are served");
      }
      if (url.protocol !== "http:") throw new Refused(403, "only http URLs go through this path");
      if (url.username || url.password) throw new Refused(403, "URLs with credentials are not forwarded");
      const port = url.port ? Number(url.port) : 80;
      const address = await check(url.hostname, port);
      const headers = {
        ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k) && k !== "host")),
        host: url.host,
      };
      const upstream = httpRequest(
        {
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers,
          host: address,
          port,
          createConnection: () => track(connect({ host: address, port })) as Socket,
        },
        (r) => {
          const h = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !HOP.has(k)));
          res.writeHead(r.statusCode ?? 502, h);
          r.pipe(res);
        },
      );
      upstream.on("error", fail);
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch (e) {
      fail(e);
    }
  }

  server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    const reply = (status: number, text: string) => {
      client.end(`HTTP/1.1 ${status} ${text}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    void (async () => {
      try {
        const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):([1-9]\d{0,4})$/.exec(req.url ?? "");
        if (!m) throw new Refused(403, "bad CONNECT target");
        const address = await check(m[1], Number(m[2]));
        const upstream = track(connect({ host: address, port: Number(m[2]) }));
        upstream.once("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on("error", () => {
          if (!client.destroyed) client.destroy();
        });
        client.on("close", () => upstream.destroy());
        upstream.on("close", () => client.destroy());
      } catch (e) {
        reply(
          e instanceof Refused ? e.status : 502,
          e instanceof Refused && e.status === 403 ? "Forbidden" : "Bad Gateway",
        );
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        closed = true;
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
      }),
  };
}
