import "../../test-support/no-real-keychain";
import { memorySecrets } from "../../test-support/memory-secrets";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as configApi from "../../forge/config";
import * as registry from "../runs";
import { DaemonStore } from "../store";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { executeGithubAction } from "../github";

const load = createRequire(resolve("package.json"));
const readline = load("node:readline/promises");
// Run the same contract on emitted CommonJS after pnpm build.
const execute: typeof executeGithubAction = process.env.TEST_GITHUB_DIST === "1"
  ? load("./dist/daemon/github.js").executeGithubAction : executeGithubAction;
const dist = process.env.TEST_GITHUB_DIST === "1";
if (dist) load("./dist/forge/secret-store.js").setSecretBackend(memorySecrets().backend);
const cfg: typeof configApi = dist ? load("./dist/forge/config.js") : configApi;
const daemon: typeof registry = dist ? load("./dist/daemon/runs.js") : registry;
const cleanup: (() => void)[] = [];
const Store: typeof DaemonStore = dist ? load("./dist/daemon/store.js").DaemonStore : DaemonStore;
const original = [process.stdin.isTTY, process.stderr.isTTY];

afterEach(() => {
  [process.stdin.isTTY, process.stderr.isTTY] = original;
  for (const close of cleanup.splice(0)) close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fake() {
  process.stdin.isTTY = process.stderr.isTTY = true;
  const input = { action: "create-branch" as const, repo: "team/demo", branch: "test/code", commit: "b".repeat(40) };
  const credentials = { login: "person", token: "fake-private-value" };
  const stop = new AbortController();
  const dir = mkdtempSync(resolve(tmpdir(), "github-host-"));
  const configPath = resolve(dir, "config.json");
  const config = { apiUrl: cfg.DEFAULT_API, token: "fake-local-session", refreshToken: "fake-local-refresh" };
  cfg.saveConfig(config, configPath);
  const store = new Store(":memory:");
  const runs = new daemon.RunRegistry(() => store.stoppedAt() !== null);
  const keys = { secure: true, get: (key: string): string | undefined => key === "github-oauth"
    ? JSON.stringify({ login: credentials.login, access: credentials.token, refresh: "fake-github-refresh" }) : undefined };
  const session = { config, configPath, store, runs, keys, signal: stop.signal };
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    expect(runs.size).toBe(0);
  });
  const viewer = { login: credentials.login, id: "A1" };
  const repository = { nameWithOwner: input.repo, id: "R2", viewerPermission: "WRITE", ref: null as unknown,
    object: { __typename: "Commit", oid: input.commit }, isArchived: false };
  const reads: unknown[] = [];
  const writes: unknown[] = [];
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.github.com/graphql");
    expect(init.redirect).toBe("error");
    const { query, variables } = JSON.parse(String(init.body));
    if (query.startsWith("mutation")) {
      writes.push(variables);
      return Response.json({ data: { createRef: { ref: { prefix: "refs/heads/", name: input.branch, target: repository.object } } } });
    }
    reads.push(variables);
    return Response.json({ data: { viewer, repository } });
  });
  vi.stubGlobal("fetch", request);
  const question = vi.fn(async (message: string) => message.match(/approve [\da-f-]+/)![0]);
  const terminal = Object.assign(new EventEmitter(), { question, close() {} });
  vi.spyOn(readline, "createInterface").mockReturnValue(terminal);
  return { reads, terminal, input, credentials, viewer, repository, session, stop, question, writes, request, run: () => execute(input, session) };
}

describe("GitHub local approval", () => {
  it("shows exact effects and creates only the reviewed ref once", async () => {
    const f = fake();
    await f.run();
    const message = f.question.mock.calls[0][0];
    for (const value of ["person", "team/demo", "create-branch", "refs/heads/test/code", f.input.commit, "deployments"]) expect(message).toContain(value);
    expect(message).not.toContain(f.credentials.token);
    expect(f.request).toHaveBeenCalledTimes(3);
    const expected = { owner: "team", name: "demo", ref: "refs/heads/test/code", oid: f.input.commit };
    expect(f.reads).toEqual([expected, expected]);
    expect(f.writes).toEqual([{ input: { repositoryId: "R2", name: "refs/heads/test/code", oid: f.input.commit } }]);
    f.question.mockResolvedValueOnce(await f.question.mock.results[0].value);
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.writes).toHaveLength(1);
  });

  const changes: Record<string, (f: ReturnType<typeof fake>) => void> = {
    stop: f => f.stop.abort(),
    stopped: f => { f.session.store.setStopped("local"); },
    resume: f => {
      daemon.stopEverything(f.session, "phone");
      f.session.store.clearStopped();
    },
    logout: f => { cfg.clearConfig(f.session.configPath); },
    relogin: f => {
      cfg.clearConfig(f.session.configPath);
      cfg.saveConfig({ ...f.session.config }, f.session.configPath);
    },
    switch: f => { cfg.saveConfig({ ...f.session.config, token: "other-user" }, f.session.configPath); },
    githubLogout: f => { f.session.keys.get = () => undefined; },
    login: f => { f.credentials.login = "other"; },
    credentials: f => { f.credentials.token = "other"; },
    account: f => { f.viewer.id = "A2"; },
    repo: f => { f.repository.id = "R3"; },
    renamed: f => { f.repository.nameWithOwner = "team/other"; },
    permission: f => { f.repository.viewerPermission = "READ"; },
    collision: f => { f.repository.ref = { id: "existing" }; },
    sha: f => { f.repository.object.oid = "a".repeat(40); },
    branch: f => { f.input.branch = "changed"; },
    action: f => { Object.assign(f.input, { action: "merge" }); },
    expiry: () => { vi.setSystemTime(Date.now() + 60_001); },
  };
  it.each(Object.keys(changes))("blocks changes during review: %s", async key => {
    vi.useFakeTimers();
    const f = fake();
    f.question.mockImplementationOnce(async text => {
      changes[key](f);
      return text.match(/approve [\da-f-]+/)![0];
    });
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.question).toHaveBeenCalledOnce();
    expect(f.writes).toEqual([]);
  });
  it.each(["push", "delete", "merge", "release", "workflow", "deploy", "secret", "security", "access"])("rejects unsupported %s", async action => {
    const f = fake();
    Object.assign(f.input, { action });
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.request).not.toHaveBeenCalled();
  });
  it("rejects denial, event fields, unauthorized users and piped approval", async () => {
    const f = fake();
    f.question.mockResolvedValueOnce("no");
    await expect(f.run()).rejects.toThrow(/refused/);
    await expect(execute({ ...f.input, ...{ approved: true } }, f.session)).rejects.toThrow(/refused/);
    f.viewer.login = "other";
    await expect(f.run()).rejects.toThrow(/refused/);
    f.viewer.login = "person";
    process.stdin.isTTY = false;
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.question).toHaveBeenCalledOnce();
    expect(f.writes).toEqual([]);
  });
  it.each(["SIGINT", "close"])("cancels immediately on %s", async event => {
    const f = fake();
    f.question.mockImplementationOnce(() => {
      f.terminal.emit(event);
      return new Promise(() => {});
    });
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.writes).toEqual([]);
  });
  it.each(["fake-local-session", "fake-local-refresh", "fake-github-refresh", "fake-private-value"])(
    "blocks credential echoes before any request and in provider IDs (%s)", async secret => {
      const f = fake();
      f.input.branch = "topic/" + secret;
      await expect(f.run()).rejects.toThrow(/refused/);
      expect(f.request).not.toHaveBeenCalled();
      f.input.branch = "topic";
      f.viewer.id = secret;
      await expect(f.run()).rejects.toThrow(/refused/);
      expect(f.question).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
    },
  );
  it("never previews credentials in resource names or provider metadata", async () => {
    const f = fake();
    f.input.branch = "topic/" + f.credentials.token;
    await expect(f.run()).rejects.toThrow(/refused/);
    f.input.branch = "topic";
    f.repository.id = f.credentials.token;
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.question).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  });
  it("rejects a late successful target read after Stop and resume", async () => {
    const f = fake();
    const respond = f.request.getMockImplementation()!;
    f.request.mockImplementationOnce(respond).mockImplementationOnce(async (...args) => {
      const response = await respond(...args);
      daemon.stopEverything(f.session, "local");
      f.session.store.clearStopped();
      return response;
    });
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.reads).toHaveLength(2);
    expect(f.writes).toEqual([]);
  });

  it("latches daemon Stop during a stalled prompt even after immediate resume", async () => {
    const f = fake();
    let ready!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    f.question.mockImplementationOnce(() => {
      ready();
      return new Promise(() => {});
    });
    const result = expect(f.run()).rejects.toThrow(/refused/);
    await started;
    expect(daemon.stopEverything(f.session, "local").runs).toBe(1);
    f.session.store.clearStopped();
    await result;
    expect(f.writes).toEqual([]);
  });

  it("refuses a closed gate, missing session, expired OAuth and insecure storage before network", async () => {
    const f = fake();
    f.session.store.setStopped("local");
    await expect(f.run()).rejects.toThrow(/refused/);
    f.session.store.clearStopped();
    f.session.keys.secure = false;
    await expect(f.run()).rejects.toThrow(/refused/);
    f.session.keys.secure = true;
    const get = f.session.keys.get;
    f.session.keys.get = key => JSON.stringify({ ...JSON.parse(get(key)!), expiresAt: "2020-01-01" });
    await expect(f.run()).rejects.toThrow(/refused/);
    f.session.keys.get = get;
    cfg.clearConfig(f.session.configPath);
    await expect(f.run()).rejects.toThrow(/refused/);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("expires a stalled prompt", async () => {
    vi.useFakeTimers();
    const f = fake();
    f.question.mockReturnValueOnce(new Promise(() => {}));
    const result = expect(f.run()).rejects.toThrow(/refused/);
    await vi.advanceTimersByTimeAsync(60000);
    await result;
    expect(f.writes).toEqual([]);
  });
});

describe("interactive daemon client", () => {
  const bearer = "local-fake-daemon-token-".repeat(2);
  async function fixture() {
    const f = fake();
    const Server: typeof import("../server").Daemon = dist
      ? load("./dist/daemon/server.js").Daemon : (await import("../server")).Daemon;
    const { runs, store, keys, config, configPath } = f.session;
    const host = new Server({ runs, store, token: bearer, version: "test", interactiveGithub: { keys, config, configPath } });
    const port = await host.listen();
    const client = cfg.loadConfig(configPath);
    const bind = (token = bearer) => host.interactiveGithub("Bearer " + token, client, f.input);
    const post = async (path: string) => {
      const { request } = await import("node:http");
      return new Promise<number | undefined>((resolve, reject) => {
        request({ host: "127.0.0.1", port, path: "/v1" + path, method: "POST", headers: { Authorization: "Bearer " + bearer } },
          res => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
      });
    };
    return { ...f, host, bind, client, post };
  }

  it("authenticates and consumes one client even under concurrent replay", async () => {
    const f = await fixture();
    try {
      expect(() => f.bind("x".repeat(bearer.length))).toThrow("refused");
      expect(await f.post("/github/create-ref")).toBe(404);
      const execute = f.bind();
      const first = execute(f.host);
      await expect(execute(f.host)).rejects.toThrow("refused");
      await first;
      expect(f.writes).toHaveLength(1);
      expect(f.question).toHaveBeenCalledOnce();
    } finally { await f.host.close(); }
  });

  it("burns a client presented to another daemon with the same token", async () => {
    const f = await fixture();
    const other = await fixture();
    try {
      const execute = f.bind();
      await expect(execute(other.host)).rejects.toThrow("refused");
      await expect(execute(f.host)).rejects.toThrow("refused");
      expect(other.request).not.toHaveBeenCalled();
    } finally { await other.host.close(); await f.host.close(); }
  });

  it.each(["session", "credential", "stop", "close"])("rejects stale binding after %s", async change => {
    const f = await fixture();
    try {
      const execute = f.bind();
      if (change === "session") cfg.saveConfig({ ...f.session.config }, f.session.configPath);
      if (change === "credential") f.credentials.token += "-changed";
      if (change === "stop") {
        expect(await f.post("/stop")).toBe(200);
        expect(await f.post("/resume")).toBe(200);
      }
      if (change === "close") await f.host.close();
      await expect(execute(f.host)).rejects.toThrow("refused");
      expect(f.request).not.toHaveBeenCalled();
    } finally { if (f.host.server.listening) await f.host.close(); }
  });

  it.each(["client", "target", "credential"])("rechecks %s during confirmation", async change => {
    const f = await fixture();
    try {
      const execute = f.bind();
      f.question.mockImplementationOnce(async message => {
        if (change === "client") f.client.token = "";
        if (change === "target") f.input.branch = "changed";
        if (change === "credential") f.credentials.token += "-rotated";
        return message.match(/approve [\da-f-]+/)![0];
      });
      await expect(execute(f.host)).rejects.toThrow("refused");
      expect(f.question).toHaveBeenCalledOnce();
      expect(f.writes).toEqual([]);
    } finally { await f.host.close(); }
  });

  it("authenticated Stop aborts the active terminal even after resume", async () => {
    const f = await fixture();
    try {
      const execute = f.bind();
      f.question.mockImplementationOnce(() => new Promise(() => {}));
      const refused = expect(execute(f.host)).rejects.toThrow("refused");
      await vi.waitFor(() => expect(f.question).toHaveBeenCalledOnce());
      expect(await f.post("/stop")).toBe(200);
      expect(await f.post("/resume")).toBe(200);
      await refused;
      expect(f.writes).toEqual([]);
    } finally { await f.host.close(); }
  });
});
