import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { pipeline, Transform } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { t } from "../forge/locale";
import type { Hiding, WorkerEngine } from "./acp";
import { isOn, soundsLikeCredential, workerEnv } from "./worker-env";

/**
 * ONY-08: a CLI employee works with a placeholder instead of the person's API key (docs/key-vault.md).
 * OFF unless BRAAVO_KEY_VAULT=1.
 *
 * For one task the daemon opens an address on this computer and gives it to the program as the address of its model
 * service, together with a random placeholder. A model call that carries the placeholder in its sign-in header gets the
 * real key there and goes on to the service; nowhere else is a placeholder ever replaced. The address closes with the task.
 */

type Env = Readonly<Record<string, string | undefined>>;

export const keyVaultOn = (env: Env = process.env) => env.BRAAVO_KEY_VAULT === "1";

interface Route {
  /** The variables the program takes an API key from; the first one also carries a key saved with `braavo keys add`. */
  keys: readonly string[];
  /** Name of the provider in the local key store. */
  saved: string;
  /** The program's setting for the address of its model service, and that address without the setting. */
  address: string;
  home: string;
  /** The program's setting for headers of the person's own, which may hold a credential: they are added here instead. */
  headers: { name: string; between: RegExp };
  /** What an employee needs of the service: model calls. Everything else a key could open stays closed. */
  paths: ReadonlyArray<{ method: string; path: RegExp }>;
  /** Another way to sign in, where the program itself needs the credential: switched on by a flag, or by being there. */
  otherWays: { flags: readonly string[]; names: readonly string[] };
  /** Settings of this sign-in whose name sounds like a credential and whose value is none. */
  settings: readonly string[];
  problem(status: number, message: string): object;
}

const ROUTES: Readonly<Partial<Record<WorkerEngine, Route>>> = {
  "claude-code": {
    keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    saved: "anthropic",
    address: "ANTHROPIC_BASE_URL",
    home: "https://api.anthropic.com",
    headers: { name: "ANTHROPIC_CUSTOM_HEADERS", between: /\r?\n/ },
    paths: [
      { method: "POST", path: /^\/v1\/messages(?:\/count_tokens)?$/ },
      { method: "GET", path: /^\/v1\/models(?:\/[\w.@:-]+)?$/ },
    ],
    otherWays: {
      flags: [
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_MANTLE",
        "CLAUDE_CODE_USE_ANTHROPIC_AWS",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
        "CLAUDE_CODE_USE_FOUNDRY",
      ],
      names: ["CLAUDE_CODE_CLIENT_CERT", "CLAUDE_CODE_CLIENT_KEY"],
    },
    settings: [], // those that worker-env.ts names belong to other ways to sign in
    problem: (_status, message) => ({ type: "error", error: { type: "api_error", message } }),
  },
  gemini: {
    keys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    saved: "google",
    address: "GOOGLE_GEMINI_BASE_URL",
    home: "https://generativelanguage.googleapis.com",
    headers: { name: "GEMINI_CLI_CUSTOM_HEADERS", between: /,(?=\s*[\w!#$%&'*+.^`|~-]+\s*:)/ },
    paths: [
      {
        method: "POST",
        path: /^\/v1[a-z0-9]*\/models\/[\w.@-]+:(?:generateContent|streamGenerateContent|countTokens|embedContent|batchEmbedContents)$/,
      },
      { method: "GET", path: /^\/v1[a-z0-9]*\/models(?:\/[\w.@-]+)?$/ },
    ],
    otherWays: { flags: ["GOOGLE_GENAI_USE_VERTEXAI"], names: [] },
    settings: ["GEMINI_API_KEY_AUTH_MECHANISM"], // `bearer`: which header the key goes into
    problem: (status, message) => ({ error: { code: status, message, status: "UNAVAILABLE" } }),
  },
};

/** Where a program puts its key. */
const SIGN_IN = ["x-api-key", "x-goog-api-key", "authorization"];
/** Of one connection only, or decided anew for the next one. */
const NOT_PASSED = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
  "cookie",
  "set-cookie",
  "accept-encoding",
]);
const LOCAL = "127.0.0.1";
const HIDDEN = "[redacted]";
/**
 * What can be hidden: signs a header can carry, and nothing that could stand in a text as an ordinary word. A shorter or
 * plainer one would be taken out of code, names and paths as well, so nothing starts with it.
 */
const LONG = 16;
const isKey = (text: string) =>
  text.length >= LONG && /^[\x21-\x7e]+$/.test(text) && (/\d/.test(text) || (/[a-z]/.test(text) && /[A-Z]/.test(text)));
/** So much of what is a key's own shows that a beginning was cut from it; at the end of a text that is enough. */
const CUT = 8;
/**
 * Where the part begins that is the key's own. Before it stands what many keys share: the label of a provider, or the
 * header and the claims of a signed token (JWT), which open nothing without the signature.
 */
const ownFrom = (secret: string) =>
  /^(?:eyJ[\w-]*\.[\w-]*\.(?=[\w-]+$)|sk-(?:ant-(?:[a-z]+\d*-)?|(?:proj|svcacct|admin)-|or-(?:v\d-)?)?)/.exec(
    secret,
  )?.[0].length ?? 0;
/** Ordinary words in front, as in `company-gateway-...`: letters only, with a sign between two of them. */
const WORDS = /^(?:(?:[A-Z]?[a-z]+|[A-Z]+)[-_.]+)*(?:[A-Z]?[a-z]+|[A-Z]+)?/;
/**
 * From how many signs on a beginning of the key is told from an ordinary text. Words in front of it need one sign more, as
 * long as what follows them could be a key by itself: a key that is made of words has none to spare.
 */
const toldFrom = (secret: string) => {
  const own = ownFrom(secret);
  const words = own ? 0 : (WORDS.exec(secret)?.[0].length ?? 0);
  return Math.max(own + CUT, isKey(secret.slice(words)) ? words + 1 : 0);
};

/** Puts `[redacted]` in the place of each whole secret. */
const taker = (secrets: Iterable<string>) => {
  const longestFirst = [...new Set(secrets)].sort((a, b) => b.length - a.length);
  return (text: string) => longestFirst.reduce((rest, secret) => rest.split(secret).join(HIDDEN), text);
};

/** How much of the end of `text` may be the beginning of the secret (Knuth, Morris and Pratt: each sign is read once). */
function begun(secret: string): (text: string) => number {
  const back = [0];
  const step = (n: number, sign: string): number => {
    let at = n;
    while (at > 0 && sign !== secret[at]) at = back[at - 1];
    return sign === secret[at] ? at + 1 : at;
  };
  for (let i = 1; i < secret.length; i++) back.push(step(back[i - 1], secret[i]));
  return (text) => {
    let n = 0;
    for (let i = Math.max(0, text.length - secret.length + 1); i < text.length; i++) n = step(n, text[i]);
    return n;
  };
}

/**
 * The same for a text that arrives in pieces: an end that may be the beginning of a secret waits for the next piece. When
 * no other piece comes, a beginning long enough to be told from an ordinary word is taken out too.
 */
function inPieces(secrets: readonly string[]): ReturnType<Hiding["pieces"]> {
  const take = taker(secrets);
  const beginnings = secrets.map((secret) => ({ length: begun(secret), told: toldFrom(secret) }));
  let held = "";
  return {
    next(piece) {
      const text = take(held + piece);
      const keep = Math.max(0, ...beginnings.map(({ length }) => length(text)));
      held = text.slice(text.length - keep);
      return text.slice(0, text.length - keep);
    },
    end() {
      const cut = Math.max(
        0,
        ...beginnings.map(({ length, told }) => {
          const found = length(held);
          return found >= told ? found : 0;
        }),
      );
      const rest = cut ? held.slice(0, held.length - cut) + HIDDEN : held;
      held = "";
      return rest;
    },
  };
}

function takeOut(secrets: readonly string[]): Transform {
  const text = inPieces(secrets);
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      done(null, Buffer.from(text.next(chunk.toString("latin1")), "latin1"));
    },
    flush(done) {
      done(null, Buffer.from(text.end(), "latin1"));
    },
  });
}

export interface KeyVault {
  /** The environment of the program: placeholders and the local address, no key. */
  env: Record<string, string>;
  /** Ends the address and every call that runs through it. */
  close(): void;
}

export type VaultPlan = {
  env: Env;
  /** No key is there, and one saved with `braavo keys add` would be taken. */
  takesSaved: boolean;
} & ({ ok: true; hiding: Hiding; open(): Promise<KeyVault> } | { ok: false; message: string });

/**
 * What the vault would do for this employee, before anything starts. `env` is the environment with a saved key in it, for
 * the sign-in gate. The saved key belongs to the provider's own address and is never sent to another one.
 */
export function planKeyVault(
  engine: WorkerEngine,
  source: Env,
  savedKey: (provider: string) => string | undefined,
  platform: NodeJS.Platform = process.platform,
): VaultPlan {
  const route = ROUTES[engine];
  if (!route) return { ok: false, env: source, takesSaved: false, message: otherWay(engine) };
  const nameOf = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const given = Object.fromEntries(
    Object.entries(source).flatMap(([name, value]) => (value?.trim() ? [[nameOf(name), value.trim()]] : [])),
  );
  let takesSaved = !route.keys.some((name) => given[name]) && !given[route.address];
  const saved = takesSaved ? savedKey(route.saved)?.trim() : undefined;
  if (saved) {
    given[route.keys[0]] = saved;
    takesSaved = false;
  }
  const env = { ...source, ...Object.fromEntries(route.keys.map((name) => [name, given[name]])) };
  const refuse = (message: string): VaultPlan => ({ ok: false, env, takesSaved, message });

  const other =
    route.otherWays.flags.find((name) => isOn(given[name])) ?? route.otherWays.names.find((name) => given[name]);
  if (other) return refuse(otherWay(other));
  const keys = route.keys.filter((name) => given[name]);
  const bad = keys.find((name) => !isKey(given[name]));
  if (bad) return refuse(noKey(bad));
  const service = serviceAddress(given[route.address] ?? route.home);
  if (!service)
    return refuse(
      t(
        "The key vault needs an https address of the model service, or one on this computer. Check {0}.",
        route.address,
      ),
    );
  const own = ownHeaders(given[route.headers.name], route.headers.between);
  const more = own.filter(isCredential).map((header) => header.value.split(/[\s;]+/).filter(isKey));
  if (more.some((found) => !found.length)) return refuse(noKey(route.headers.name));
  const secrets = [...new Set([...keys.map((name) => given[name]), ...more.flat()])];
  return {
    ok: true,
    env,
    takesSaved,
    hiding: hidingOf(secrets),
    open: () => openVault(engine, route, source, given, keys, own, secrets, service, platform),
  };
}

const otherWay = (name: string) =>
  t(
    "The key vault (BRAAVO_KEY_VAULT) can only hold an API key, and this employee would sign in another way ({0}). Use your own API key, or switch the vault off.",
    name,
  );

const noKey = (name: string) =>
  t(
    "The key vault cannot use the key in {0}. It needs at least {1} characters, with digits or with capital and small letters, and no spaces: a shorter or plainer one cannot be told from ordinary words.",
    name,
    LONG,
  );

function hidingOf(secrets: readonly string[]): Hiding {
  const take = taker(secrets);
  const hide = <T>(value: T): T => hideIn(value, take) as T;
  return { hide, holds: (value) => !isDeepStrictEqual(hide(value), value), pieces: () => inPieces(secrets) };
}

/** The key leaves this computer encrypted or not at all. */
function serviceAddress(text: string): URL | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  const here = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return (url.protocol === "https:" || (url.protocol === "http:" && here)) && !url.username && !url.password
    ? url
    : undefined;
}

async function openVault(
  engine: WorkerEngine,
  route: Route,
  source: Env,
  given: Readonly<Record<string, string>>,
  names: readonly string[],
  own: ReturnType<typeof ownHeaders>,
  secrets: readonly string[],
  service: URL,
  platform: NodeJS.Platform,
): Promise<KeyVault> {
  const placeholders = names.map((name) => ({
    name,
    key: given[name],
    placeholder: `braavo-placeholder-${randomBytes(24).toString("hex")}`,
  }));
  const { hide } = hidingOf(secrets);

  const secure = service.protocol === "https:";
  // Node.js 24.5: the proxy of the person's environment, as the program itself would use it. It only passes an encrypted
  // call on. A plain one goes to this computer (serviceAddress) and straight there.
  const proxyEnv = Object.fromEntries(Object.entries(source).filter(([name]) => /^(?:https?|no)_proxy$/i.test(name)));
  const throughProxy = { keepAlive: true, proxyEnv };
  const agent = secure ? new HttpsAgent(throughProxy) : new HttpAgent({ keepAlive: true });
  const send = secure ? httpsRequest : httpRequest;
  let port = 0;

  const server = createServer((req, res) => {
    req.on("error", () => {});
    const refuse = (status: number, message: string) => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(status, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify(route.problem(status, message)));
    };
    // Not for web pages: a browser names itself, and another name for this address is somebody else's.
    if (
      req.headers.host !== `${LOCAL}:${port}` ||
      req.headers.origin !== undefined ||
      req.headers["sec-fetch-site"] !== undefined
    )
      return refuse(403, "This address does not serve web pages.");
    const signIn = signInHeaders(req, placeholders);
    if (!signIn) return refuse(401, "This address needs the placeholder of a running employee.");
    const asked = URL.canParse(req.url ?? "", "http://local") ? new URL(req.url ?? "", "http://local") : undefined;
    if (!asked || !route.paths.some((p) => p.method === req.method && p.path.test(asked.pathname)))
      return refuse(404, "Only model calls pass here.");
    forward(req, res, `${service.pathname.replace(/\/+$/, "")}${asked.pathname}${asked.search}`, signIn, refuse);
  });

  function forward(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    signIn: Record<string, string>,
    refuse: (status: number, message: string) => void,
  ) {
    const headers = {
      ...passed(req, (name) => !SIGN_IN.includes(name)),
      ...signIn,
      ...Object.fromEntries(own.map(({ name, value }) => [name, value])),
      "accept-encoding": "identity", // the answer is read on its way
      host: service.host,
    };
    const upstream = send(
      {
        agent,
        hostname: service.hostname.replace(/^\[|\]$/g, ""),
        port: service.port || undefined,
        method: req.method,
        path,
        headers,
      },
      (answer) => {
        const encoding = answer.headers["content-encoding"];
        if (encoding && encoding !== "identity") {
          answer.destroy();
          return refuse(502, "The model service sent an answer that cannot be read.");
        }
        const back = passed(answer, (name) => name !== "content-length");
        for (const [name, value] of Object.entries(back)) back[name] = hide(value);
        res.writeHead(answer.statusCode ?? 502, back);
        res.flushHeaders();
        pipeline(answer, takeOut(secrets), res, () => {});
      },
    );
    upstream.on("error", () => refuse(502, t("The model service could not be reached.")));
    res.on("close", () => upstream.destroy()); // the program left, or the vault closed
    req.pipe(upstream);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOCAL, resolve);
  });
  port = (server.address() as AddressInfo).port;

  return {
    env: {
      ...withoutKeys(engine, route, source, secrets, platform),
      ...Object.fromEntries(placeholders.map((p) => [p.name, p.placeholder])),
      [route.address]: `http://${LOCAL}:${port}`,
    },
    close() {
      server.close();
      server.closeAllConnections();
      agent.destroy();
    },
  };
}

/** The program's environment without its keys, and without any other variable that is or holds a credential. */
function withoutKeys(
  engine: WorkerEngine,
  route: Route,
  source: Env,
  secrets: readonly string[],
  platform: NodeJS.Platform,
): Record<string, string> {
  const nameOf = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const replaced = new Set([...route.keys, route.address, route.headers.name]);
  const env = Object.fromEntries(
    Object.entries(workerEnv(engine, source, platform)).filter(
      ([name, value]) =>
        !replaced.has(nameOf(name)) &&
        (route.settings.includes(nameOf(name)) || !soundsLikeCredential(nameOf(name), value)) &&
        !secrets.some((secret) => value.includes(secret)),
    ),
  );
  // The way to this address leads through no proxy. Both spellings: programs read one or the other first.
  const set = (name: string) => Object.keys(env).find((given) => nameOf(given) === name);
  const [upper, lower] = [set("NO_PROXY"), set("no_proxy")];
  const before = { NO_PROXY: env[upper ?? lower ?? ""], no_proxy: env[lower ?? upper ?? ""] };
  for (const name of [upper, lower]) if (name) delete env[name];
  for (const [name, value] of Object.entries(before))
    if (platform !== "win32" || name === "NO_PROXY")
      env[name] = value?.trim() === "*" ? "*" : [value?.trim(), LOCAL].filter(Boolean).join(",");
  return env;
}

/** The sign-in headers of a call with the real key in the place of each placeholder; undefined when none is there. */
function signInHeaders(
  req: IncomingMessage,
  placeholders: ReadonlyArray<{ key: string; placeholder: string }>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const name of SIGN_IN) {
    const value = req.headers[name];
    if (typeof value !== "string") continue;
    const bearer = name === "authorization";
    const said = bearer ? (/^Bearer +(\S+)$/i.exec(value)?.[1] ?? "") : value.trim();
    const known = placeholders.find((p) => same(p.placeholder, said));
    if (known) out[name] = bearer ? `Bearer ${known.key}` : known.key;
  }
  return Object.keys(out).length ? out : undefined;
}

const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/** The headers that go on to the other side. */
function passed(message: IncomingMessage, wanted: (name: string) => boolean): Record<string, string> {
  const ofConnection = (message.headers.connection ?? "").toLowerCase().split(/\s*,\s*/);
  return Object.fromEntries(
    Object.entries(message.headers).flatMap(([name, value]) =>
      value === undefined || NOT_PASSED.has(name) || ofConnection.includes(name) || !wanted(name)
        ? []
        : [[name, String(value)]],
    ),
  );
}

/** `Name: value` entries of the person's own headers. */
function ownHeaders(text: string | undefined, between: RegExp): Array<{ name: string; value: string }> {
  return (text ?? "").split(between).flatMap((entry) => {
    const at = entry.indexOf(":");
    const header = { name: entry.slice(0, at).trim().toLowerCase(), value: entry.slice(at + 1).trim() };
    return at > 0 && /^[\w!#$%&'*+.^`|~-]+$/.test(header.name) && /^[\t\x20-\x7e]+$/.test(header.value) ? [header] : [];
  });
}

/** Does its name say that such a header is a credential? `x-portkey-provider`, `x-auth-type` and `x-key-id` are settings. */
function isCredential({ name, value }: { name: string; value: string }): boolean {
  const words = name.split(/[^a-z0-9]+/).filter(Boolean);
  return (
    words.some((word) =>
      /^(?:authorization|auth|(?:api|access|auth|secret)?(?:key|token)|jwt|vk|secret|password|passphrase|credentials?|cookie)$/.test(
        word,
      ),
    ) &&
    !/^(?:type|mode|scheme|provider|config|name|id|version|region|host|url|limit|user|email)$/.test(
      words.at(-1) ?? "",
    ) &&
    !words.includes("cache") &&
    !/^(?:\d+|true|false|yes|no|on|off)$/i.test(value)
  );
}

function hideIn(value: unknown, take: (text: string) => string): unknown {
  if (typeof value === "string") return take(value);
  if (Array.isArray(value)) return value.map((part) => hideIn(part, take));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, part]) => [take(name), hideIn(part, take)]));
  return value;
}
