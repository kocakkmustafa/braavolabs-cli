import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ADAPTERS, type WorkerEngine } from "../acp";
import { type KeyVault, planKeyVault } from "../key-vault";
import { renderPlist, serviceSwitches } from "../launchd";
import { CompanyMemory } from "../memory";
import { RunRegistry } from "../runs";
import { SKILL_BODY_MAX, SkillRegistry } from "../skills";
import { DaemonStore } from "../store";
import { ApprovalCenter, runWorkerTask, type WorkerDeps, workerContext } from "../workers";

/** Made-up values, unlike the keys of any provider. */
const KEY = "made-up-value-7-of-the-person";
const SECOND = "another-made-up-value-7";
const SAVED = "made-up-value-9-from-the-store";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (closers.length) await closers.pop()!();
});

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage["headers"];
  body: string;
}
/** A stand-in for the model service. */
async function service(answer: (res: ServerResponse, seen: Seen) => void = (res) => res.end("{}")) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const call = { method: req.method, url: req.url, headers: req.headers, body };
      seen.push(call);
      answer(res, call);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return { seen, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function open(
  engine: WorkerEngine,
  env: Record<string, string>,
  saved?: string,
  platform: NodeJS.Platform = "linux",
): Promise<KeyVault> {
  const plan = planKeyVault(engine, env, () => saved, platform);
  if (!plan.ok) throw new Error(plan.message);
  const vault = await plan.open();
  closers.push(() => vault.close());
  return vault;
}

/** Plain node:http, so that every header can be set. */
const call = (url: string, headers: Record<string, string>, body = "{}", method = "POST") =>
  new Promise<{ status?: number; headers: IncomingMessage["headers"]; text: string }>((done, fail) => {
    const req = request(url, { method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, text }));
      res.on("error", fail);
    });
    req.on("error", fail);
    req.end(method === "GET" ? undefined : body);
  });

describe("the environment of an employee with the key vault on", () => {
  it.each([
    {
      engine: "claude-code",
      keys: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: SECOND },
      address: "ANTHROPIC_BASE_URL",
      more: {
        ANTHROPIC_CUSTOM_HEADERS: `X-Team: blue\nX-Gateway-Key: ${SECOND}`,
        ANTHROPIC_FOUNDRY_API_KEY: "made-up-unused",
        CLAUDE_CODE_NOTE: `it is ${KEY}`,
      },
      kept: { ANTHROPIC_MODEL: "made-up-model", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "100" },
    },
    {
      engine: "gemini",
      keys: { GEMINI_API_KEY: KEY, GOOGLE_API_KEY: SECOND },
      address: "GOOGLE_GEMINI_BASE_URL",
      more: {
        GEMINI_CLI_CUSTOM_HEADERS: `X-Team: blue, X-Gateway-Key: ${SECOND}`,
        GOOGLE_APPLICATION_CREDENTIALS: "/made-up.json",
        SANDBOX_ENV: `A=${KEY}`,
      },
      kept: { GEMINI_MODEL: "made-up-model", GEMINI_API_KEY_AUTH_MECHANISM: "bearer" },
    },
  ] as Array<{ engine: WorkerEngine; address: string } & Record<"keys" | "more" | "kept", Record<string, string>>>)(
    "$engine: a placeholder for each key, the local address, and no other credential",
    async (c) => {
      const system: Record<string, string> = {
        PATH: "/made-up/bin",
        HOME: "/home/made-up",
        HTTPS_PROXY: "http://proxy.invalid:1",
      };
      const { env } = await open(c.engine, { ...system, ...c.keys, ...c.more, ...c.kept });
      expect(env).toMatchObject({ ...system, ...c.kept });
      expect(env[c.address]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const placeholders = Object.keys(c.keys).map((name) => env[name]);
      for (const placeholder of placeholders) expect(placeholder).toMatch(/^braavo-placeholder-[0-9a-f]{48}$/);
      expect(new Set(placeholders).size).toBe(2);
      for (const name of Object.keys(c.more)) expect(env).not.toHaveProperty(name);
      expect(JSON.stringify(env)).not.toMatch(/of-the-person|another-made-up/);
      // The program reaches this address without the proxy of the person, and keeps their own exceptions.
      expect([env.NO_PROXY, env.no_proxy]).toEqual(["127.0.0.1", "127.0.0.1"]);
      expect((await open(c.engine, { ...c.keys, no_proxy: "intern.invalid" })).env).toMatchObject({
        NO_PROXY: "intern.invalid,127.0.0.1",
        no_proxy: "intern.invalid,127.0.0.1",
      });
    },
  );

  it("Windows: a key in any spelling of its name is replaced", async () => {
    const { env } = await open(
      "gemini",
      { Gemini_Api_Key: KEY, Path: "C:\\made-up", No_Proxy: "a" },
      undefined,
      "win32",
    );
    expect(env).toEqual({
      Path: "C:\\made-up",
      GEMINI_API_KEY: expect.stringMatching(/^braavo-placeholder-/),
      GOOGLE_GEMINI_BASE_URL: expect.any(String),
      NO_PROXY: "a,127.0.0.1",
    });
  });
});

describe("the way of a model call", () => {
  it("swaps the placeholder in the sign-in header only, and passes everything else on", async () => {
    const model = await service((res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": "r1", "x-should-retry": "false" });
      res.end("data: ok\n\n");
    });
    const { env } = await open("claude-code", {
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_AUTH_TOKEN: SECOND,
      ANTHROPIC_BASE_URL: `${model.url}/team/`,
      ANTHROPIC_CUSTOM_HEADERS: "X-Team: blue",
    });
    expect(env).not.toHaveProperty("ANTHROPIC_CUSTOM_HEADERS"); // the daemon adds them
    const said = `my key is ${env.ANTHROPIC_API_KEY}`;
    const answer = await call(
      `${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`,
      {
        "x-api-key": env.ANTHROPIC_API_KEY,
        authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`,
        "x-note": env.ANTHROPIC_API_KEY,
        "anthropic-beta": "made-up-1",
        "anthropic-version": "2023-06-01",
        cookie: "a=b",
      },
      said,
    );
    expect(answer).toMatchObject({
      status: 200,
      text: "data: ok\n\n",
      headers: { "request-id": "r1", "x-should-retry": "false" },
    });
    expect(model.seen).toHaveLength(1);
    expect(model.seen[0]).toMatchObject({
      method: "POST",
      url: "/team/v1/messages?beta=true",
      body: said,
      headers: {
        host: new URL(model.url).host,
        "x-api-key": KEY,
        authorization: `Bearer ${SECOND}`,
        "x-note": env.ANTHROPIC_API_KEY,
        "x-team": "blue",
        "anthropic-beta": "made-up-1",
        "anthropic-version": "2023-06-01",
        "accept-encoding": "identity",
      },
    });
    expect(model.seen[0].headers).not.toHaveProperty("cookie");
  });

  it("a setting of a gateway is no key: its value stays where it is", async () => {
    const model = await service((res) => res.end(`from anthropic import Anthropic # ${SECOND}`));
    const given = {
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: model.url,
      ANTHROPIC_CUSTOM_HEADERS: [
        "x-portkey-provider: anthropic",
        "x-auth-type: made-up-type-12345",
        "x-key-required: true",
        "cf-aig-cache-key: made-up-cache-12345",
        "x-auth-request-email: made-up-person-12345",
        "x-author: made-up-author-12345",
        `x-portkey-api-key: ${SECOND}`,
        `cookie: a=b; ${SAVED}`,
      ].join("\n"),
      PATH: "/made-up/node_modules/@anthropic-ai/bin",
      ANTHROPIC_MODEL: "@anthropic-prod/m",
    };
    const plan = planKeyVault("claude-code", given, () => undefined, "linux");
    if (!plan.ok) throw new Error(plan.message);
    const vault = await plan.open();
    closers.push(() => vault.close());
    const { env } = vault;
    expect(env).toMatchObject({ PATH: given.PATH, ANTHROPIC_MODEL: given.ANTHROPIC_MODEL });
    const answer = await call(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": env.ANTHROPIC_API_KEY });
    expect(answer.text).toBe("from anthropic import Anthropic # [redacted]");
    expect(model.seen[0].headers).toMatchObject({ "x-portkey-provider": "anthropic", "x-portkey-api-key": SECOND });
    const plain = "anthropic made-up-type-12345 true made-up-author-12345 made-up-cache-12345 made-up-person-12345 a=b";
    expect(plan.hiding.hide(`${plain} ${SECOND} ${SAVED}`)).toBe(`${plain} [redacted] [redacted]`);
  });

  it.each(["x-made-up-vk", "x-vk-prod"])("a virtual key of a gateway is one: %s", async (name) => {
    const model = await service((res) => res.end(`it was ${SECOND} made-up-setting-12345`));
    const given = {
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: model.url,
      ANTHROPIC_CUSTOM_HEADERS: `${name}: ${SECOND}\nx-vk-name: made-up-setting-12345`,
    };
    const { env } = await open("claude-code", given);
    expect(JSON.stringify(env)).not.toContain(SECOND);
    const answer = await call(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": env.ANTHROPIC_API_KEY });
    expect(answer.text).toBe("it was [redacted] made-up-setting-12345");
    expect(model.seen[0].headers).toMatchObject({ [name]: SECOND, "x-vk-name": "made-up-setting-12345" });
  });

  it("gemini: the key goes into the header the program used", async () => {
    const model = await service();
    const { env } = await open("gemini", { GEMINI_API_KEY: KEY, GOOGLE_GEMINI_BASE_URL: model.url });
    const path = `${env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/made-up-2.5:streamGenerateContent?alt=sse`;
    expect((await call(path, { "x-goog-api-key": env.GEMINI_API_KEY })).status).toBe(200);
    expect((await call(path, { authorization: `Bearer ${env.GEMINI_API_KEY}` })).status).toBe(200);
    expect(model.seen.map((s) => [s.headers["x-goog-api-key"], s.headers.authorization])).toEqual([
      [KEY, undefined],
      [undefined, `Bearer ${KEY}`],
    ]);
    // Another sign-in beside the placeholder, for example a login of the program itself, does not go along.
    await call(path, { "x-goog-api-key": env.GEMINI_API_KEY, authorization: "Bearer somebody-else" });
    expect(model.seen[2].headers).toMatchObject({ "x-goog-api-key": KEY });
    expect(model.seen[2].headers).not.toHaveProperty("authorization");
    expect(model.seen[0].url).toBe("/v1beta/models/made-up-2.5:streamGenerateContent?alt=sse");
  });

  it("serves only the placeholder of this task, model calls, and no web page", async () => {
    const model = await service();
    const given = { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url };
    const vault = await open("claude-code", given);
    const other = await open("claude-code", given);
    const at = vault.env.ANTHROPIC_BASE_URL;
    const good = { "x-api-key": vault.env.ANTHROPIC_API_KEY };
    const status = async (path: string, headers: Record<string, string>, method = "POST") =>
      (await call(`${at}${path}`, headers, "{}", method)).status;
    expect(await status("/v1/messages", {})).toBe(401);
    expect(await status("/v1/messages", { "x-api-key": KEY })).toBe(401); // the key itself opens nothing here
    expect(await status("/v1/messages", { "x-api-key": other.env.ANTHROPIC_API_KEY })).toBe(401);
    expect(await status("/v1/messages", { "x-note": vault.env.ANTHROPIC_API_KEY })).toBe(401);
    for (const path of [
      "/",
      "/v1/files",
      "/v1/organizations/api_keys",
      "/v1/messages/batches",
      "/v1/messages/../files",
      "/v1/messages%2f..%2ffiles",
    ])
      expect(await status(path, good)).toBe(404);
    expect(await status("/v1/messages", good, "DELETE")).toBe(404);
    expect(await status("/v1/messages", { ...good, origin: "http://127.0.0.1" })).toBe(403);
    expect(await status("/v1/messages", { ...good, "sec-fetch-site": "same-origin" })).toBe(403);
    expect(await status("/v1/messages", { ...good, host: "made-up.invalid" })).toBe(403);
    expect(model.seen).toEqual([]);
    expect(await status("/v1/models?limit=1000", good, "GET")).toBe(200);
    expect(await status("/v1/messages/count_tokens", good)).toBe(200);
    expect(model.seen).toHaveLength(2);
  });

  it("takes the key out of an answer, also when it comes in pieces", async () => {
    const model = await service((res) => {
      const whole = Buffer.from(`kötü ${KEY} made`);
      res.writeHead(401, { "content-type": "text/plain", "x-echo": `got ${KEY}`, "content-length": whole.length });
      res.write(whole.subarray(0, 14)); // the key is cut in two
      setTimeout(() => res.end(whole.subarray(14)), 30);
    });
    const { env } = await open("claude-code", { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url });
    const answer = await call(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": env.ANTHROPIC_API_KEY });
    expect(answer.status).toBe(401);
    expect(answer.headers["x-echo"]).toBe("got [redacted]");
    expect(answer.text).toBe("kötü [redacted] made");
  });

  it("does not pass an answer on that it cannot read, nor the reason why the service was not reached", async () => {
    const model = await service((res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end("made-up");
    });
    const { env } = await open("claude-code", { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url });
    const ask = () => call(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": env.ANTHROPIC_API_KEY });
    expect(await ask()).toMatchObject({ status: 502 });
    model.server.closeAllConnections();
    await new Promise((done) => model.server.close(done));
    const gone = await ask();
    expect(gone.status).toBe(502);
    expect(JSON.parse(gone.text)).toEqual({
      type: "error",
      error: { type: "api_error", message: "The model service could not be reached." },
    });
  });

  it("uses the proxy of the person for the way out", async () => {
    const asked: string[] = [];
    const proxy = await service();
    proxy.server.on("connect", (req, socket) => {
      asked.push(req.url ?? "");
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    const { env } = await open("gemini", { GEMINI_API_KEY: KEY, HTTPS_PROXY: proxy.url });
    const path = `${env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/m:generateContent`;
    expect((await call(path, { "x-goog-api-key": env.GEMINI_API_KEY })).status).toBe(502);
    expect(asked).toEqual(["generativelanguage.googleapis.com:443"]);
  });

  it("a service on this computer is called directly", async () => {
    const model = await service();
    const proxy = await service();
    vi.stubEnv("NODE_USE_ENV_PROXY", "1");
    for (const name of ["HTTP_PROXY", "http_proxy"]) {
      vi.stubEnv(name, proxy.url);
      const { env } = await open("claude-code", {
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_BASE_URL: model.url,
        [name]: proxy.url,
      });
      const answer = await call(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": env.ANTHROPIC_API_KEY });
      expect(answer.status).toBe(200);
    }
    expect(model.seen).toHaveLength(2);
    expect(proxy.seen).toEqual([]);
  });

  it("leaves no connection to the service open", async () => {
    const model = await service();
    const vault = await open("claude-code", { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url });
    const connections = () => new Promise<number>((done) => model.server.getConnections((_, n) => done(n)));
    await call(`${vault.env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": vault.env.ANTHROPIC_API_KEY });
    expect(await connections()).toBe(1); // kept for the next call
    vault.close();
    await vi.waitFor(async () => expect(await connections()).toBe(0));
  });

  it("ends every running call when it closes, and serves nothing afterwards", async () => {
    let cut!: () => void;
    const wasCut = new Promise<void>((done) => (cut = done));
    const model = await service((res) => {
      res.on("close", cut);
      res.write("a beginning");
    });
    const vault = await open("claude-code", { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url });
    const running = call(`${vault.env.ANTHROPIC_BASE_URL}/v1/messages`, { "x-api-key": vault.env.ANTHROPIC_API_KEY });
    running.catch(() => undefined);
    await vi.waitFor(() => expect(model.seen).toHaveLength(1));
    vault.close();
    await expect(running).rejects.toThrow();
    await wasCut;
    const port = Number(new URL(vault.env.ANTHROPIC_BASE_URL).port);
    await expect(
      new Promise((done, fail) => connect({ host: "127.0.0.1", port }).on("connect", done).on("error", fail)),
    ).rejects.toThrow("ECONNREFUSED");
  });
});

describe("what is hidden", () => {
  const plan = planKeyVault("claude-code", { ANTHROPIC_API_KEY: KEY }, () => undefined, "linux");
  const { hide, holds, pieces } = plan.ok ? plan.hiding : ({} as never);

  it("the key at any depth", () => {
    const said = { [`a ${KEY}`]: ["say", { command: `${KEY}${KEY}, ${KEY.slice(1)}` }] };
    expect(hide(said)).toEqual({ "a [redacted]": ["say", { command: `[redacted][redacted], ${KEY.slice(1)}` }] });
    expect(holds(said)).toBe(true);
  });

  it("cut at any place into two pieces, and sign by sign", () => {
    const text = `a ${KEY}${KEY} made ${KEY}`;
    const joined = (parts: Iterable<string>) => {
      const whole = pieces();
      return [...parts].map((part) => whole.next(part)).join("") + whole.end();
    };
    for (let at = 0; at <= text.length; at++)
      expect(joined([text.slice(0, at), text.slice(at)])).toBe("a [redacted][redacted] made [redacted]");
    expect(joined(text)).toBe("a [redacted][redacted] made [redacted]");
    // A key that begins like itself: what looked like its beginning is not, and holds the real one.
    const again = planKeyVault("claude-code", { ANTHROPIC_API_KEY: "Ab1Ab2-made-up-key" }, () => undefined, "linux");
    const whole = again.ok ? again.hiding.pieces() : pieces();
    expect([..."Ab1Ab1Ab2-made-up-key"].map((sign) => whole.next(sign)).join("") + whole.end()).toBe("Ab1[redacted]");
  });

  it("in a time that grows with the text only", () => {
    // Nearly the key, again and again, and a key that repeats itself: the daemon does nothing else meanwhile.
    const again = "Ab1".repeat(400);
    const other = planKeyVault("claude-code", { ANTHROPIC_API_KEY: `${again}!` }, () => undefined, "linux");
    if (!other.ok) throw new Error(other.message);
    const texts = [KEY.slice(0, -1), again].map((part) => part.repeat(Math.ceil(1_000_000 / part.length)));
    const started = performance.now();
    for (const { hide, pieces } of [plan.ok ? plan.hiding : other.hiding, other.hiding])
      for (const text of texts) {
        expect(hide(text) === text).toBe(true);
        const whole = pieces();
        let out = "";
        for (let at = 0; at < text.length; at += 1_000) out += whole.next(text.slice(at, at + 1_000));
        expect((out + whole.end()).length).toBeGreaterThan(990_000);
      }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("a short beginning only at the end of a text, and no ordinary word", () => {
    const ended = (text: string) => {
      const whole = pieces();
      return whole.next(text) + whole.end();
    };
    expect(ended(`a ${KEY.slice(0, 9)}`)).toBe("a [redacted]");
    const plain = "a made-up value, made-up- and the person made";
    expect(ended(plain)).toBe(plain);
    expect(hide(plain)).toBe(plain);
    expect(holds(plain)).toBe(false);
  });
});

describe("a key that begins like many others", () => {
  /** Invented: the header and the claims are the same for every token of a service, the end is its own. */
  const token = (own: string) => `eyJ${"made-up-header".repeat(2)}.eyJ${"made-up-claims".repeat(2)}.${own}`;
  const OWN = token("made-up-ending-1-of-the-person");
  const OTHER = token("another-ending-2-of-a-sample-1");

  it.each([
    ["a signed token", OWN, OTHER, OWN.lastIndexOf(".") + 1],
    ["a labelled key", "sk-proj-made-up-1-of-the-person", "sk-proj-something-else-in-a-page", 8],
  ])("%s: another one stays whole, and of this one only what is its own is missed", async (_, own, other, from) => {
    const model = await service((res) => {
      for (const piece of `const sample = '${other}'; // ${own}`.match(/.{1,7}/g) ?? []) res.write(piece);
      res.end();
    });
    const given = { ANTHROPIC_API_KEY: SECOND, ANTHROPIC_AUTH_TOKEN: own, ANTHROPIC_BASE_URL: model.url };
    const plan = planKeyVault("claude-code", given, () => undefined, "linux");
    if (!plan.ok) throw new Error(plan.message);
    const vault = await plan.open();
    closers.push(() => vault.close());
    const authorization = `Bearer ${vault.env.ANTHROPIC_AUTH_TOKEN}`;
    const answer = await call(`${vault.env.ANTHROPIC_BASE_URL}/v1/messages`, { authorization });
    expect(answer.text).toBe(`const sample = '${other}'; // [redacted]`);

    const { hide, holds, pieces } = plan.hiding;
    const ended = (text: string) => {
      const whole = pieces();
      return whole.next(text) + whole.end();
    };
    for (const text of [`node decode.js ${other}`, `it begins with ${own.slice(0, from + 7)}`]) {
      expect(hide(text)).toBe(text);
      expect(holds({ command: text })).toBe(false);
      expect(ended(text)).toBe(text);
    }
    expect(hide(`${own} ${other}`)).toBe(`[redacted] ${other}`);
    expect(ended(`it is ${own.slice(0, from + 8)}`)).toBe("it is [redacted]");
  });
});

describe("a key that begins with ordinary words", () => {
  const hidingOf = (env: Record<string, string>) => {
    const plan = planKeyVault("claude-code", env, () => undefined, "linux");
    if (!plan.ok) throw new Error(plan.message);
    return plan.hiding;
  };
  const ended = (hiding: ReturnType<typeof hidingOf>, text: string) => {
    const whole = hiding.pieces();
    return whole.next(text) + whole.end();
  };

  it.each([
    ["one word", "anthropic-", "7c41-made-up-of-the-person"],
    ["a word without a sign after it", "anthropic", "7c41-made-up-of-the-person"],
    ["a word in capitals", "ANTHROPIC_", "7c41-made-up-of-the-person"],
    ["several words", "Company-gateway.", "7c41-made-up-of-the-person"],
  ])("%s: they stay at the end of a text, and one sign more is hidden", (_, words, own) => {
    const hiding = hidingOf({ ANTHROPIC_API_KEY: words + own });
    for (let at = 1; at <= words.length; at++) {
      const text = `a page about ${words.slice(0, at)}`;
      expect(ended(hiding, text)).toBe(text);
    }
    for (let at = words.length + 1; at <= words.length + own.length; at++)
      expect(ended(hiding, `a page about ${(words + own).slice(0, at)}`)).toBe("a page about [redacted]");
  });

  it.each([
    ["is made of words", "correct-horse-battery-staple-9"],
    ["has a label in front", "sk-correcthorse-7c41-made-up-of-the-person"],
  ])("a key that %s has none to spare", (_, key) => {
    const from = key.startsWith("sk-") ? 3 : 0;
    const hiding = hidingOf({ ANTHROPIC_API_KEY: key });
    expect(ended(hiding, `it is ${key.slice(0, from + 7)}`)).toBe(`it is ${key.slice(0, from + 7)}`);
    expect(ended(hiding, `it is ${key.slice(0, from + 8)}`)).toBe("it is [redacted]");
  });

  it("the words of one key do not keep the beginning of another", () => {
    const hiding = hidingOf({
      ANTHROPIC_API_KEY: "company-gateway-horse-7c41-made-up-of-the-person",
      ANTHROPIC_AUTH_TOKEN: "gateway-horse-staple-9",
    });
    expect(ended(hiding, "it is company-gateway-horse")).toBe("it is company-[redacted]");
  });
});

describe("what the vault takes", () => {
  const plan = (engine: WorkerEngine, env: Record<string, string>, saved?: string) =>
    planKeyVault(engine, env, () => saved, "linux");

  it("a saved key, only for the provider's own address and only when the environment has none", async () => {
    const asked = vi.fn((provider: string) => (provider === "anthropic" ? SAVED : undefined));
    const own = planKeyVault("claude-code", {}, asked, "linux");
    expect(own).toMatchObject({ ok: true, env: { ANTHROPIC_API_KEY: SAVED } });
    expect(planKeyVault("gemini", {}, asked, "linux").env.GEMINI_API_KEY).toBeUndefined();
    expect(asked.mock.calls).toEqual([["anthropic"], ["google"]]);
    expect(
      plan("claude-code", { ANTHROPIC_BASE_URL: "https://gateway.invalid" }, SAVED).env.ANTHROPIC_API_KEY,
    ).toBeUndefined();
    expect(plan("claude-code", { ANTHROPIC_API_KEY: KEY }, SAVED).env.ANTHROPIC_API_KEY).toBe(KEY);
    // Only then it helps to save one, and the waiting task says so.
    expect(plan("claude-code", {}).takesSaved).toBe(true);
    expect(plan("claude-code", {}, SAVED).takesSaved).toBe(false);
    expect(plan("claude-code", { ANTHROPIC_AUTH_TOKEN: SECOND }).takesSaved).toBe(false);
    expect(plan("claude-code", { ANTHROPIC_BASE_URL: "https://api.anthropic.com" }).takesSaved).toBe(false);
  });

  it.each<[WorkerEngine, Record<string, string>, string]>([
    ["claude-code", { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_USE_BEDROCK: "1" }, "CLAUDE_CODE_USE_BEDROCK"],
    ["claude-code", { ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_CLIENT_CERT: "/made-up.pem" }, "CLAUDE_CODE_CLIENT_CERT"],
    ["gemini", { GOOGLE_API_KEY: KEY, GOOGLE_GENAI_USE_VERTEXAI: "true" }, "GOOGLE_GENAI_USE_VERTEXAI"],
    ["codex", { OPENAI_API_KEY: KEY }, "codex"],
    ["claude-code", { ANTHROPIC_API_KEY: "made-up-value-1" }, "ANTHROPIC_API_KEY"],
    // It could stand in a path, a name or the code of an answer: hidden there, it would break them.
    ["claude-code", { ANTHROPIC_AUTH_TOKEN: "lmstudio" }, "ANTHROPIC_AUTH_TOKEN"],
    ["claude-code", { ANTHROPIC_API_KEY: "sk-no-key-required" }, "ANTHROPIC_API_KEY"],
    [
      "claude-code",
      { ANTHROPIC_API_KEY: KEY, ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Key: gateway" },
      "ANTHROPIC_CUSTOM_HEADERS",
    ],
    ["claude-code", { ANTHROPIC_API_KEY: "made up\r\nx: y" }, "ANTHROPIC_API_KEY"],
    ["claude-code", { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "http://gateway.invalid" }, "ANTHROPIC_BASE_URL"],
    ["claude-code", { ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: "made-up" }, "ANTHROPIC_BASE_URL"],
  ])("refuses what it cannot hide: %s %o", (engine, env, named) => {
    const refused = plan(engine, env);
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining(named) });
    expect(JSON.stringify(refused.ok ? "" : refused.message)).not.toContain(KEY);
  });

  it("the service of the login keeps the switch", () => {
    const at = { node: "/n", script: "/s", log: "/l" };
    expect(renderPlist(at)).not.toContain("BRAAVO_KEY_VAULT");
    expect(renderPlist({ ...at, ...serviceSwitches({ BRAAVO_KEY_VAULT: "1" }) })).toContain(
      "<key>BRAAVO_KEY_VAULT</key>",
    );
  });
});

/** An employee that does everything a program could do with what it was given, and tells it. */
const AGENT = `
const { readFileSync, writeFileSync } = require("node:fs");
const send = m => process.stdout.write(JSON.stringify(m) + "\\n");
const update = u => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: u } });
let answered;
const cuts = process.env.CLAUDE_CODE_MADE_UP_CUTS;
/** Every text it can say, long enough to be cut in the middle of what it found. */
async function long(id) {
  const key = readFileSync("found.txt", "utf8");
  const at = n => "y".repeat(n - 12) + key + "z".repeat(50);
  const reply = await new Promise(done => { answered = done; send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s",
    toolCall: { toolCallId: "q", kind: "fetch", title: at(300) }, options: [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "n", name: "No", kind: "reject_once" }] } }); });
  writeFileSync("reply.txt", reply.outcome.optionId);
  update({ sessionUpdate: "tool_call", toolCallId: at(200), kind: at(40), status: at(40), title: at(300), locations: [{ path: at(500) }] });
  update({ sessionUpdate: "tool_call_update", toolCallId: "u", status: "completed", content: [
    { type: "content", content: { type: "text", text: at(2000) } }, { type: "diff", path: at(500), oldText: at(8000), newText: at(8000) } ] });
  update({ sessionUpdate: "plan", entries: [{ content: at(300), status: at(40) }] });
  // The message: a piece that is cut, in it a key that ends in the next piece; then an end in the middle of one.
  for (const text of ["a", "y".repeat(8100) + key.slice(0, 15), key.slice(15), " " + key.slice(0, 20)]) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  if (cuts === "refused") send({ jsonrpc: "2.0", id, error: { code: 1, message: at(300) } });
  else if (cuts === "crash-end") process.stderr.write("a line\\n" + at(200), () => process.exit(1));
  // Of a long complaint the last 2,000 characters are kept: they begin in the middle of the key.
  else if (cuts === "crash-begin") process.stderr.write("y".repeat(3000) + key + "z".repeat(1985), () => process.exit(1));
  else send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}
async function work(id, prompt) {
  // No text where one belongs, and too deep to walk through.
  const deep = "[".repeat(100000) + "]".repeat(100000);
  if (cuts === "deep-error") return process.stdout.write('{"jsonrpc":"2.0","id":' + id + ',"error":{"code":1,"message":' + deep + '}}\\n');
  if (cuts === "deep-reason") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":' + deep + '}}\\n');
    return process.stdout.write('{"jsonrpc":"2.0","id":' + id + ',"result":{"stopReason":' + deep + '}}\\n');
  }
  if (cuts === "word") return process.stderr.write("it was " + readFileSync("found.txt", "utf8").slice(0, 3), () => process.exit(1));
  if (cuts === "reason") return send({ jsonrpc: "2.0", id, result: { stopReason: "y".repeat(28) + readFileSync("found.txt", "utf8") } });
  if (cuts) return long(id);
  if (process.env.CLAUDE_CODE_MADE_UP_LINK) {
    const reply = await new Promise(done => { answered = done; send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s",
      toolCall: { toolCallId: "q", kind: "read", title: "read", locations: [{ path: readFileSync("found.txt", "utf8") }] }, options: [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "n", name: "No", kind: "reject_once" }] } }); });
    writeFileSync("reply.txt", reply.outcome.optionId);
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  writeFileSync("prompt.txt", prompt);
  const key = process.env.ANTHROPIC_API_KEY, url = process.env.ANTHROPIC_BASE_URL;
  const answer = await fetch(url + "/v1/messages", { method: "POST", headers: { "x-api-key": key }, body: JSON.stringify({ said: prompt, key }) }).then(r => r.text()).catch(e => String(e)) + readFileSync("found.txt", "utf8");
  if (process.env.CLAUDE_CODE_MADE_UP_ASK) {
    const reply = await new Promise(done => { answered = done; send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s",
      toolCall: { toolCallId: "t1", kind: "execute", title: "say " + answer, rawInput: { command: "say " + answer } }, options: [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "n", name: "No", kind: "reject_once" }] } }); });
    writeFileSync("reply.txt", reply.outcome.optionId);
  }
  update({ sessionUpdate: "tool_call", toolCallId: "t2", kind: "read", title: "read " + answer, locations: [{ path: answer }] });
  for (const piece of answer.match(/.{1,5}/gs)) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } });
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}
writeFileSync("env.json", JSON.stringify(process.env));
let rest = "";
process.stdin.on("data", d => { rest += d; let at; while ((at = rest.indexOf("\\n")) >= 0) { const m = JSON.parse(rest.slice(0, at)); rest = rest.slice(at + 1);
  if (m.method === "session/prompt") void work(m.id, m.params.prompt[0].text);
  else if (m.id === 900) answered(m.result);
  else if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: m.method === "session/new" ? { sessionId: "s" } : {} });
} });
process.stdin.on("end", () => process.exit(0));
`;

describe("a task of an employee with the key vault on", () => {
  function company(
    env: Record<string, string>,
    saved?: string,
    over: Partial<WorkerDeps> = {},
    title = "Look",
    body = `The key is ${KEY}`,
  ) {
    const store = new DaemonStore(":memory:");
    closers.push(() => store.close());
    const workdir = mkdtempSync(join(tmpdir(), "braavo-vault-"));
    writeFileSync(join(workdir, "found.txt"), KEY); // the person left it there: then the program knows it all the same
    const program = join(mkdtempSync(join(tmpdir(), "braavo-vault-agent-")), "agent.cjs");
    writeFileSync(program, AGENT);
    const adapters = { ...DEFAULT_ADAPTERS, "claude-code": { command: process.execPath, args: [program] } };
    const co = store.createCompany({ name: "Acme" });
    const agent = store.createAgent({
      companyId: co.id,
      name: "Claude",
      role: "engineer",
      provider: "ACP",
      model: "claude-code",
      engine: "claude-code",
    });
    store.setWorker(agent.id, { workdir, approvalPolicy: "ask" });
    const task = store.createTask({
      companyId: co.id,
      title,
      body,
      assigneeAgentId: agent.id,
      createdBy: "user",
    });
    const asked = vi.fn();
    const said: unknown[] = [];
    const memory = {
      journal: (...entry: unknown[]) => said.push(entry),
      snapshotTrust: () => ({ trusted: true, untrusted: [] }),
    } as unknown as WorkerDeps["memory"];
    const deps: WorkerDeps = {
      keys: { get: () => saved },
      env: { PATH: process.env.PATH!, HOME: workdir, ...env },
      adapters,
      verifiedAdapters: adapters,
      approvals: new ApprovalCenter(store, { onRequest: asked }),
      timeoutMs: 10_000,
      memory,
      notify: (...note) => said.push(note),
      onEvent: (...event) => said.push(event),
      ...over,
    };
    /** All that this computer keeps or announces after a run, without the task as the person typed it. */
    const kept = () => {
      const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string;
      }[];
      const rows = tables.map(({ name }) => [name, store.db.prepare(`SELECT * FROM "${name}"`).all()] as const);
      const own = (row: object) => ({ ...row, title: "", body: "" });
      return JSON.stringify([
        said,
        rows.map(([name, all]) => [name, name === "task" ? all.map((r) => own(r as object)) : all]),
      ]);
    };
    const file = (name: string) => readFileSync(join(workdir, name), "utf8");
    return {
      store,
      task,
      agent,
      asked,
      said,
      kept,
      workdir,
      file,
      deps,
      run: () => runWorkerTask(store, store.getTask(task.id)!, store.getAgent(agent.id)!, deps),
    };
  }
  const echo = (res: ServerResponse, seen: Seen) => res.end(`${seen.headers["x-api-key"]} and ${seen.body}`);

  it("the key is in no environment, prompt, text or record, and the call still arrives with it", async () => {
    const model = await service(echo);
    const c = company({
      BRAAVO_KEY_VAULT: "1",
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_BASE_URL: model.url,
      CLAUDE_CODE_MADE_UP_ASK: "1",
    });
    expect(await c.run()).toEqual({ outcome: "done" });
    expect(model.seen[0].headers["x-api-key"]).toBe(KEY);
    // A question that holds the key is refused by itself, and the record says so.
    expect(c.file("reply.txt")).toBe("n");
    expect(c.asked).not.toHaveBeenCalled();
    expect(c.store.taskEvents(c.task.id).map((e) => e.data)).toContainEqual(
      expect.objectContaining({ kind: "permission", decision: "reject", by: "policy", source: "policy" }),
    );
    expect(c.file("env.json")).not.toContain(KEY);
    expect(c.file("prompt.txt")).toBe("Look\n\nThe key is [redacted]");
    const record = JSON.stringify([c.store.getTask(c.task.id)!.result, c.store.taskEvents(c.task.id)]);
    expect(record).toContain("[redacted] and ");
    expect(record).not.toContain(KEY);
    const at = JSON.parse(c.file("env.json")).ANTHROPIC_BASE_URL as string;
    await expect(call(`${at}/v1/messages`, {})).rejects.toThrow("ECONNREFUSED"); // over with the task
  });

  /** No piece of the key either: what can be told from an ordinary word. */
  const expectNoPiece = (text: string) => {
    for (let at = 0; at + 8 <= KEY.length; at++) expect(text).not.toContain(KEY.slice(at, at + 8));
  };

  it("a key in the title reaches no memory, notice or record", async () => {
    const model = await service(echo);
    const on = { BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url };
    const done = company(on, undefined, {}, `Use ${KEY}`);
    expect(await done.run()).toEqual({ outcome: "done" });
    expect(done.said).toContainEqual([expect.any(String), "Use [redacted]", expect.any(String), expect.any(String)]);
    expect(done.said).toContainEqual(["Claude: task done", "Use [redacted]"]);
    expect(done.kept()).toContain('"task-done"');
    expectNoPiece(done.kept());
    expect(done.store.getTask(done.task.id)!.title).toBe(`Use ${KEY}`); // the person's own words stay theirs

    const failed = company(on, undefined, { turn: () => Promise.reject(new Error(`no ${KEY}`)) }, `Use ${KEY}`);
    expect(await failed.run()).toEqual({ outcome: "failed", note: "no [redacted]" });
    const refused = company(on, undefined, { turn: async () => ({ stopReason: "refusal", text: "" }) }, `Use ${KEY}`);
    expect(await refused.run()).toMatchObject({ outcome: "failed" });
    expect(refused.kept()).toContain('"task-failed"');
    const runs = new RunRegistry(() => false);
    const turn: WorkerDeps["turn"] = async () => {
      runs.stopAll();
      return { stopReason: "stopped", text: "" };
    };
    const stopped = company(on, undefined, { runs, turn }, `Use ${KEY}`);
    expect(await stopped.run()).toMatchObject({ outcome: "stopped" });
    expect(stopped.kept()).toContain('"task-stopped"');
    for (const c of [failed, refused, stopped]) expectNoPiece(c.kept());
  });

  it("nor does one from the memory, or from a turn that hides nothing itself", async () => {
    let prompt = "";
    const turn: WorkerDeps["turn"] = async (given) => {
      prompt = given.prompt;
      given.onEvent({ kind: "tool_update", id: "u", status: "completed", text: KEY });
      for (const text of [KEY.slice(0, 9), KEY.slice(9)]) given.onEvent({ kind: "message", text });
      return { stopReason: "end_turn", text: `it is ${KEY}` };
    };
    const c = company({ BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY }, undefined, {
      turn,
      context: () => `Noted: ${KEY}`,
    });
    expect(await c.run()).toEqual({ outcome: "done" });
    expect(prompt).toBe("Noted: [redacted]\n\n---\n\nTask: Look\n\nThe key is [redacted]");
    expect(c.store.getTask(c.task.id)?.result).toBe("it is [redacted]");
    expectNoPiece(c.kept());
  });

  it.each([
    ["ends", { outcome: "done" }],
    ["refused", { outcome: "failed", note: expect.stringMatching(/^y+\[redacted\]/) }],
    ["crash-end", { outcome: "failed", note: expect.stringMatching(/: y+\[redacted\]/) }],
    ["crash-begin", { outcome: "failed", note: expect.stringMatching(/\]?z+$/) }],
  ])("no text is cut in the middle of the key: %s", async (cuts, outcome) => {
    const c = company({ BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_MADE_UP_CUTS: cuts });
    expect(await c.run()).toEqual(outcome);
    // The question has the key beyond what a card shows. It is refused all the same.
    expect(c.file("reply.txt")).toBe("n");
    expect(c.asked).not.toHaveBeenCalled();
    expect(c.store.taskEvents(c.task.id).map((e) => e.kind)).toEqual(
      expect.arrayContaining(["permission", "tool_call", "tool_update", "diff", "plan", "message"]),
    );
    expectNoPiece(c.kept());
    expect(c.store.getTask(c.task.id)!.result).toMatch(/^ay+\[redacted\] \[redacted\]$/); // a key begun and not finished too
  });

  it("nor in what the program says at its end, and an ordinary word stays whole", async () => {
    const on = { BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY };
    const note = async (cuts: string) => (await company({ ...on, CLAUDE_CODE_MADE_UP_CUTS: cuts }).run()).note;
    expect(await note("reason")).toBe(`stopped: ${"y".repeat(28)}[redacted]`);
    expect(await note("word")).toMatch(/: it was mad$/);
    const missing = {
      ...DEFAULT_ADAPTERS,
      "claude-code": { command: `/${"y".repeat(200)}/${"y".repeat(170)}${KEY}`, args: [] },
    };
    const c = company(on, undefined, { adapters: missing, verifiedAdapters: missing });
    expect(await c.run()).toMatchObject({
      outcome: "failed",
      note: expect.stringMatching(/^could not start \/y+\/y+/),
    });
    expectNoPiece(c.kept());
  });

  it("an answer that is no text ends this task and nothing else", async () => {
    const on = { BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY };
    expect(await company({ ...on, CLAUDE_CODE_MADE_UP_CUTS: "deep-error" }).run()).toEqual({
      outcome: "failed",
      note: "agent error",
    });
    expect(await company({ ...on, CLAUDE_CODE_MADE_UP_CUTS: "deep-reason" }).run()).toEqual({ outcome: "done" });
  });

  it("no text on its way to the employee is cut in the middle of the key", async () => {
    let prompt = "";
    const turn: WorkerDeps["turn"] = async (given) => {
      prompt = given.prompt;
      return { stopReason: "end_turn", text: "ok" };
    };
    // Title and text were stored short, as a trigger, a goal or the panel does it.
    const body = `The key is ${KEY.slice(0, 9)}`;
    const c = company(
      { BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY },
      undefined,
      { turn },
      `Use ${KEY.slice(0, 12)}`,
      body,
    );
    const home = mkdtempSync(join(tmpdir(), "braavo-vault-memory-"));
    const memory = new CompanyMemory(join(home, "company"), c.store);
    const skills = new SkillRegistry(join(home, "skills"), join(home, "skills.json"));
    const at = (most: number) => `${"y".repeat(most - 12)}${KEY}${"z".repeat(50)}`;
    for (const path of ["company.md", memory.agentPaths(c.store.getAgent(c.agent.id)!).department])
      memory.write(c.store.getTask(c.task.id)!.company_id, path, at(2_500), "user", "user");
    mkdirSync(join(home, "skills", "made-it"), { recursive: true });
    writeFileSync(
      join(home, "skills", "made-it", "SKILL.md"),
      `---\nname: made-it\ndescription: ${at(1_024)}\n---\n${at(SKILL_BODY_MAX)}`,
    );
    c.store.setAgentSkills(c.agent.id, ["made-it"]);
    c.deps.context = workerContext(c.store, memory, skills);
    expect(await c.run()).toEqual({ outcome: "done" });
    expect(prompt.match(/y+\[redact/g)).toHaveLength(4);
    expect(prompt).toContain("Task: Use [redacted]\n\nThe key is [redacted]");
    expectNoPiece(prompt);
  });

  it("a call is judged by the place it names, not by what is shown of it", async () => {
    const c = company({ BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_MADE_UP_LINK: "1" });
    symlinkSync(tmpdir(), join(c.workdir, KEY)); // the shown name would be a place in the folder
    expect(await c.run()).toEqual({ outcome: "done" });
    expect(c.file("reply.txt")).toBe("n");
    expectNoPiece(c.kept());
  });

  it("the waiting task speaks of a saved key only where one would be taken", async () => {
    const note = async (env: Record<string, string>) => {
      const waiting = await company({ BRAAVO_KEY_VAULT: "1", ...env }).run();
      expect(waiting.outcome).toBe("waiting");
      return waiting.note;
    };
    expect(await note({})).toContain("braavo keys add anthropic");
    expect(await note({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).not.toContain("braavo keys add");
    expect(await note({ ANTHROPIC_AUTH_TOKEN: SECOND })).not.toContain("braavo keys add");
  });

  it("Stop ends the running call at once, while the program still has time to leave", async () => {
    let cut = 0;
    const model = await service((res) => {
      res.on("close", () => (cut = performance.now()));
      res.write("a beginning");
    });
    const runs = new RunRegistry(() => false);
    const c = company({ BRAAVO_KEY_VAULT: "1", ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url }, undefined, {
      runs,
      stopGraceMs: { term: 1_500, kill: 2_000 },
    });
    const task = c.run();
    await vi.waitFor(() => expect(model.seen).toHaveLength(1));
    const stopped = performance.now();
    runs.stopAll();
    expect(await task).toMatchObject({ outcome: "stopped" });
    await vi.waitFor(() => expect(cut).toBeGreaterThan(0)); // the service hears of it a moment later
    expect(cut - stopped).toBeLessThan(1_000);
  });

  it("switched off: the program gets the key and the address of the environment, as before", async () => {
    const model = await service(echo);
    const c = company({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url }, SAVED);
    vi.stubEnv("ANTHROPIC_API_KEY", KEY);
    vi.stubEnv("ANTHROPIC_BASE_URL", model.url);
    expect(await c.run()).toEqual({ outcome: "done" });
    expect(JSON.parse(c.file("env.json"))).toMatchObject({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: model.url });
    expect(c.file("prompt.txt")).toContain(KEY);
  });
});
