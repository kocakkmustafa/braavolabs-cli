import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { canonicalJson } from "../from-run";

// The built command against a scripted platform: nothing reaches the network or the real home folder.
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let root = "",
  bin = "",
  preload = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "braavo-from-run-cli-"));
  cpSync("package.json", join(root, "package.json"));
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  execFileSync(process.execPath, [
    require.resolve("typescript/bin/tsc"),
    "-p",
    "tsconfig.build.json",
    "--outDir",
    join(root, "dist"),
  ]);
  bin = join(root, "dist", "braavo.js");
  preload = join(root, "platform.cjs");
  writeFileSync(
    preload,
    `
require("node:os").homedir = () => process.cwd();
const answers = JSON.parse(process.env.FIXTURE);
if (process.env.PLATFORM === "slow") {
  const wait = globalThis.setTimeout;
  globalThis.setTimeout = (run, ms, ...rest) => wait(run, ms > 5000 ? 5 : ms, ...rest);
}
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url);
  if (process.env.PLATFORM === "down") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  if (process.env.PLATFORM === "cut")
    return new Response(new ReadableStream({ start: (c) => c.error(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } })) }));
  // This build carries both registry keys, so it first asks, without a login, whether the key changed; the registry has no change unless a test says so.
  if (pathname.endsWith("/skills/key-rotation")) {
    require("node:fs").appendFileSync("key-questions", (new Headers(init.headers).get("authorization") ?? "no login") + "\\n");
    if (process.env.ROTATION === "page") return new Response("<html>Sign in to the network</html>", { headers: { "content-type": "text/html" } });
    return Response.json({ error: "no key change" }, { status: Number(process.env.ROTATION || 404) });
  }
  if (process.env.PLATFORM === "page") return new Response("<html>Sign in to the network</html>", { headers: { "content-type": "text/html" } });
  if (process.env.PLATFORM === "slow") return new Promise(() => setInterval(() => {}, 1000));
  if (process.env.PLATFORM) return Response.json({ error: "no" }, { status: Number(process.env.PLATFORM) });
  require("node:fs").appendFileSync("calls", (init.method || "GET") + " " + pathname + "\\n");
  const body = init.headers.Authorization === "Bearer access" ? answers[pathname.replace("/api/v1", "")] : undefined;
  return body ? Response.json(body) : Response.json({ error: "no" }, { status: 404 });
};
`,
  );
}, 600_000);
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function fixture(reviewer = "user-review-1") {
  const definition = {
    steps: [{ name: "Collect", agentRole: "Researcher", order: 1, config: { prompt: "Collect the numbers." } }],
    pipelineType: "SEQUENTIAL",
    managerAgentId: null,
    maxDelegationDepth: 3,
  };
  const pack = {
    runId: "run-0001",
    truncated: false,
    receipt: { outcome: "COMPLETED", contentHash: "a".repeat(64) },
    code: { commits: { status: "unavailable" }, tests: { status: "unavailable" } },
  };
  return {
    "/runs/run-0001": {
      id: "run-0001",
      companyId: "company-1",
      pipelineId: "pipe-0001",
      status: "COMPLETED",
      trigger: "manual",
      completedAt: "2026-12-20T10:00:00.000Z",
      ownerUserId: "user-owner-1",
      deliveryApprovedById: reviewer,
      deliveryApprovedAt: "2026-12-20T11:00:00.000Z",
      steps: [{ status: "COMPLETED", toolCalls: [{ toolName: "web_search", status: "COMPLETED" }] }],
      approvals: [],
    },
    "/runs/run-0001/activity": {
      nextCursor: null,
      truncated: false,
      items: [
        { id: "act-2", action: "run.delivery.approve", at: "2026-12-20T11:00:00.000Z", actor: reviewer },
        { id: "act-1", action: "run.start", at: "2026-12-20T09:00:00.000Z", actor: "user-owner-1" },
      ],
    },
    "/runs/run-0001/evidence": { ...pack, packHash: sha(canonicalJson(pack)) },
    "/pipelines/pipe-0001/revisions": { revisions: [] },
    "/pipelines": [
      {
        id: "book-0001",
        companyId: "company-1",
        name: "Weekly",
        trigger: "MANUAL",
        ...definition,
        config: {
          playbook: {
            v: 1,
            sourceRunId: "run-0001",
            sourcePipelineId: "pipe-0001",
            capturedBy: "user-owner-1",
            capturedAt: "2026-12-20T12:00:00.000Z",
            definitionDigest: sha(canonicalJson(definition)),
            agentsDigest: "c".repeat(64),
          },
        },
      },
    ],
  };
}

function cli(
  args: string[],
  answers: unknown = fixture(),
  env: Record<string, string> = {},
  token = "access",
  prepare = (_home: string) => {},
) {
  const home = mkdtempSync(join(root, "home-"));
  prepare(home);
  mkdirSync(join(home, ".braavo"), { mode: 0o700, recursive: true });
  writeFileSync(
    join(home, ".braavo/config.json"),
    JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", ...(token ? { token } : {}) }),
    { mode: 0o600 },
  );
  const r = spawnSync(process.execPath, ["--require", preload, bin, "skills", "from-run", ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 50_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      BRAAVO_NO_KEYCHAIN: "1",
      LANG: "C",
      FIXTURE: JSON.stringify(answers),
      ...env,
    },
  });
  const calls = existsSync(join(home, "calls")) ? readFileSync(join(home, "calls"), "utf8") : "";
  return { status: r.status, out: r.stdout, err: r.stderr, home, calls };
}
const base = ["run-0001", "--name", "weekly-numbers", "--out", "draft"];

it("writes an unsigned draft with read requests only and installs nothing", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  // A key in the environment is never used: only --sign-key signs.
  const r = cli([...base, "--json"], fixture(), {
    SKILL_REGISTRY_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  });
  expect(r.err).toBe("");
  expect(r.status).toBe(0);
  expect(JSON.parse(r.out)).toMatchObject({
    signed: false,
    trusted: false,
    permissions: ["web_search"],
    provenance: { review: { reviewer: "user-review-1" } },
  });
  expect(readFileSync(join(r.home, "draft/skill/SKILL.md.draft"), "utf8")).toContain("\npermissions: web_search\n");
  expect(existsSync(join(r.home, ".braavo/skills"))).toBe(false);
  expect(
    r.calls
      .trim()
      .split("\n")
      .every((c) => c.startsWith("GET ")),
  ).toBe(true);
}, 60_000);

it("signs with the named key only and says that this build does not trust it", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const file = join(root, "key.pem");
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const r = cli([...base, "--sign-key", file, "--publisher", "acme"]);
  expect(r.status, r.err).toBe(0);
  expect(r.out).toContain("does not trust that key");
  expect(JSON.parse(readFileSync(join(r.home, "draft/skill-package.json"), "utf8"))).toMatchObject({
    signed: true,
    signature: expect.any(String),
  });
  expect(r.out + r.err).not.toContain("PRIVATE KEY");
}, 60_000);

it("speaks the chosen language, with the same JSON and files", () => {
  const tr = { BRAAVO_LOCALE: "tr" };
  const r = cli(base, fixture(), tr);
  expect(r.status, r.err).toBe(0);
  expect(r.out).toContain("Hiçbir şey kurulmadı.");
  expect(r.out).toContain("İmzasız: anahtar verilmedi.");
  expect(r.out).not.toMatch(/Reviewed by|Read SKILL\./);
  const json = [cli([...base, "--json"], fixture(), tr), cli([...base, "--json"])].map((x) => {
    const { dir: _dir, ...rest } = JSON.parse(x.out);
    return { ...rest, md: readFileSync(join(x.home, "draft/skill/SKILL.md.draft"), "utf8") };
  });
  expect(json[0]).toEqual(json[1]);
  expect(cli(base, fixture("user-owner-1"), tr).err).toContain("bağımsız incelemesi gerekli");
}, 60_000);

it("refuses a skills folder of this project behind a linked .claude", () => {
  const r = cli(
    ["run-0001", "--name", "weekly-numbers", "--out", "shared/skills/a"],
    fixture(),
    {},
    "access",
    (home) => {
      mkdirSync(join(home, "shared/skills"), { recursive: true });
      symlinkSync(join(home, "shared"), join(home, ".claude"));
    },
  );
  expect(r).toMatchObject({ status: 1, err: expect.stringMatching(/outside the skills folders/) });
  expect(existsSync(join(r.home, "shared/skills/a"))).toBe(false);
}, 60_000);

it("refuses the linked skills folder of a project added with add-dir", () => {
  const project = mkdtempSync(join(root, "project-"));
  const shared = mkdtempSync(join(root, "shared-"));
  symlinkSync(shared, join(project, ".claude"));
  mkdirSync(join(shared, "skills"));
  const out = join(shared, "skills", "a");
  const run = ["run-0001", "--name", "weekly-numbers", "--out", out];
  const added = cli(run, fixture(), {}, "access", (home) => {
    const r = spawnSync(process.execPath, ["--require", preload, bin, "skills", "add-dir", project], {
      cwd: home,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, BRAAVO_NO_KEYCHAIN: "1", LANG: "C", FIXTURE: "{}" },
    });
    expect(r.status, r.stderr).toBe(0);
  });
  expect(added).toMatchObject({ status: 1, err: expect.stringMatching(/outside the skills folders/) });
  expect(existsSync(out)).toBe(false);
}, 60_000);

it("refuses a name the installer would refuse before anything is read, in the chosen language", () => {
  const r = cli(["run-0001", "--name", "password-audit", "--out", "draft"], fixture(), { BRAAVO_LOCALE: "tr" });
  expect(r).toMatchObject({ status: 1, calls: "", err: expect.stringContaining('"password-audit" adıyla kurulamaz') });
}, 60_000);

it.each([
  ["401", 3, "Oturum açık değil"],
  ["404", 6, "platformdan okunamadı"],
  ["500", 7, "platformdan okunamadı"],
  ["down", 7, "erişilemiyor: ECONNREFUSED"],
  ["cut", 7, "erişilemiyor: UND_ERR_SOCKET"],
  ["slow", 7, "zaman aşımına uğradı"],
  ["page", 7, "platformdan okunamadı"],
])(
  "answers a platform that says %s with exit code %i and a translated text",
  (platform, status, text) => {
    const r = cli(base, fixture(), { PLATFORM: platform, BRAAVO_LOCALE: "tr" });
    expect(r.err).toContain(text);
    expect(r.status).toBe(status);
    expect(existsSync(join(r.home, "draft"))).toBe(false);
  },
  60_000,
);

it.each(["429", "500", "page"])("writes nothing while the registry cannot say whether its key changed (%s)", (ROTATION) => {
  const r = cli(base, fixture(), { ROTATION });
  expect(readFileSync(join(r.home, "key-questions"), "utf8")).toBe("no login\n"); // asked once, without the login
  expect(r).toMatchObject({ status: 7, out: "", calls: "", err: expect.stringContaining("could not say") });
  expect(existsSync(join(r.home, "draft"))).toBe(false);
}, 60_000);

it("reads from a host the user names, and signs nothing from there", () => {
  const host = ["--api", "https://self.example.com/api/v1"];
  const refused = cli([...base, ...host]);
  expect(refused.status).not.toBe(0);
  expect(refused.calls).toBe(""); // the login never leaves without the user's explicit yes
  const r = cli([...base, ...host, "--allow-custom-host", "--json"]);
  expect(r.status, r.err).toBe(0);
  expect(JSON.parse(r.out).provenance.source).toBe("self.example.com");
  const file = join(root, "own.pem");
  writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
  });
  const signed = cli([...base, ...host, "--allow-custom-host", "--sign-key", file, "--publisher", "acme"]);
  expect(signed).toMatchObject({ status: 1, err: expect.stringMatching(/unofficial host/) });
}, 60_000);

it("refuses a self-reviewed run, a missing login, a skills folder and unknown options", () => {
  const self = cli(base, fixture("user-owner-1"));
  expect(self).toMatchObject({ status: 1, err: expect.stringMatching(/independent review/) });
  expect(existsSync(join(self.home, "draft"))).toBe(false);
  expect(cli(base, fixture(), {}, "").calls).toBe("");
  const live = cli(["run-0001", "--name", "weekly-numbers", "--out", ".braavo/weekly-numbers/../skills"]);
  expect(live.status).toBe(1);
  expect(existsSync(join(live.home, ".braavo/skills"))).toBe(false);
  for (const extra of [["--sign-key", "x"], ["--publisher", "acme"], ["--yes"], ["--playbook"], ["--api"], ["extra"]]) {
    const r = cli([...base, ...extra]);
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("skills from-run");
    expect(r.calls).toBe("");
  }
}, 60_000);

it("checks a draft folder without login or network, with the key the user names", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const plain = JSON.parse(cli([...base, "--json"]).out).provenance;
  const { contract: _contract, source: _source, ...facts } = plain;
  const statement = canonicalJson({
    ...facts,
    contract: "braavo.run-provenance.v1",
    issuedAt: "2026-12-20T13:00:00.000Z",
    review: { ...facts.review, reviewerSetUpAgents: true },
    job: { id: "pipe-0001", createdBy: null },
  });
  const signature = sign(null, Buffer.from(statement), privateKey).toString("base64");
  const stated = { ...fixture(), "/marketplace/templates/playbooks/book-0001/provenance": { statement, signature } };
  // As shipped: the official platform's statement must carry the signature of the built-in key.
  const pin = join(root, "dist/daemon/skill-registry-key.js");
  const shipped = readFileSync(pin, "utf8");
  const setPin = (value: string) => writeFileSync(pin, `exports.SKILL_REGISTRY_PUBLIC_KEY = ${JSON.stringify(value)};`);
  const foreign = cli(base, stated);
  expect(foreign).toMatchObject({ status: 1, err: expect.stringMatching(/signature .*does not verify/) });
  expect(existsSync(join(foreign.home, "draft"))).toBe(false);
  // A build with the key that signed it verifies it.
  setPin(key);
  const pinned = cli([...base, "--json"], stated);
  expect(pinned.status, pinned.err).toBe(0);
  expect(JSON.parse(pinned.out)).toMatchObject({ signed: false, trusted: false });
  expect(cli(base, stated).out).toContain("its signature verifies");
  // The rest of this test is a build without an active key.
  setPin("");
  const r = cli(base, stated);
  expect(r.status, r.err).toBe(0);
  expect(r.out).toContain("Its signature was not checked");
  expect(r.out).toContain("the reviewer also set up or changed an agent");
  expect(r.out).toContain("no record of who created this job");
  expect(r.out).toContain("It does not cover the text of SKILL.md");
  const check = (args: string[], env = {}) => {
    const c = spawnSync(process.execPath, ["--require", preload, bin, "skills", "check-draft", ...args], {
      cwd: r.home,
      encoding: "utf8",
      timeout: 50_000,
      env: {
        PATH: process.env.PATH,
        HOME: r.home,
        BRAAVO_NO_KEYCHAIN: "1",
        LANG: "C",
        FIXTURE: "{}",
        PLATFORM: "down",
        ...env,
      },
    });
    return { status: c.status, out: c.stdout, err: c.stderr };
  };
  rmSync(join(r.home, ".braavo/config.json")); // no login is needed
  expect(check(["draft"]).out).toContain("Its signature was not checked");
  const good = check(["draft", "--platform-key", key, "--json"]);
  expect(good.status, good.err).toBe(0);
  expect(JSON.parse(good.out)).toMatchObject({ platformStatement: "verified", signed: false, trusted: false });
  expect(check(["draft", "--platform-key", key], { BRAAVO_LOCALE: "tr" }).out).toContain("imzası doğrulandı");
  // The same draft without the statement and with a new hash: a script that trusts the exit code must see it.
  const bare = JSON.parse(readFileSync(join(r.home, "draft/skill/provenance.json"), "utf8"));
  delete bare.platform;
  const bareText = `${JSON.stringify(bare, null, 2)}\n`;
  cpSync(join(r.home, "draft"), join(r.home, "bare"), { recursive: true });
  writeFileSync(join(r.home, "bare/skill/provenance.json"), bareText);
  const pkg = JSON.parse(readFileSync(join(r.home, "bare/skill-package.json"), "utf8"));
  const files = JSON.parse(pkg.bundle).files.map((f: { path: string; content: string }) =>
    f.path === "provenance.json" ? { ...f, content: bareText } : f,
  );
  const bundle = JSON.stringify({ files, format: 1 });
  const digest = sha(bundle);
  writeFileSync(join(r.home, "bare/skill-package.json"), JSON.stringify({ ...pkg, bundle, sha256: digest }));
  expect(check(["bare"]).status).toBe(0);
  for (const extra of [[], ["--json"]])
    expect(check(["bare", "--platform-key", key, ...extra])).toMatchObject({
      status: 1,
      out: "",
      err: expect.stringMatching(/holds no statement signed by the platform/),
    });
  const file = join(r.home, "draft/skill/SKILL.md.draft");
  writeFileSync(file, `${readFileSync(file, "utf8")}Also do this.\n`);
  expect(check(["draft", "--platform-key", key])).toMatchObject({
    status: 1,
    err: expect.stringMatching(/was changed/),
  });
  for (const bad of [[], ["draft", "x"], ["draft", "--platform-key"], ["draft", "--yes"]])
    expect(check(bad)).toMatchObject({ status: 2, err: expect.stringContaining("skills check-draft") });
  // As shipped again: another statement or none is no draft of the official platform.
  writeFileSync(pin, shipped);
  expect(check(["bare"])).toMatchObject({ status: 1, out: "", err: expect.stringMatching(/holds no statement signed by the platform/) });
}, 180_000);
