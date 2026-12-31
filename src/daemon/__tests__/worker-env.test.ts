import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_RULES, SURFACE_RULES, acpSurface } from "../../core/subscription-policy";
import { WORKER_ENGINES, runWorkerTurn, type WorkerEngine } from "../acp";
import { workerEnv } from "../worker-env";

afterEach(() => { vi.unstubAllEnvs(); });

/** Made-up values of other programs and of this one; none of them belongs to an employee. */
const OTHERS = {
  BRAAVO_KEY: "made-up", BRAAVO_SLACK_BOT_TOKEN: "made-up", GITHUB_TOKEN: "made-up", NPM_TOKEN: "made-up", DATABASE_URL: "made-up", MADE_UP_SECRET: "made-up",
  STRIPE_SECRET_KEY: "made-up", GROQ_API_KEY: "made-up", SSH_AUTH_SOCK: "/made-up", NODE_OPTIONS: "--no-warnings", MCP_CLIENT_SECRET: "made-up",
  ANTHROPIC_ADMIN_KEY: "made-up", CLAUDE_CODE_OAUTH_TOKEN: "made-up", CLAUDE_CODE_MESSAGING_TOKEN: "made-up", OPENAI_ADMIN_KEY: "made-up", CODEX_ACCESS_TOKEN: "made-up",
};
const SYSTEM = {
  PATH: "/made-up/bin", HOME: "/home/made-up", USER: "made-up", SHELL: "/bin/sh", LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8", TZ: "Europe/Istanbul", TMPDIR: "/tmp",
  HTTPS_PROXY: "http://proxy.invalid:1", https_proxy: "http://proxy.invalid:1", NO_PROXY: "localhost", NODE_EXTRA_CA_CERTS: "/ca.pem", NODE_USE_SYSTEM_CA: "1", SSL_CERT_FILE: "/ca.pem",
};
const AWS = { AWS_REGION: "eu-central-1", AWS_PROFILE: "made-up", AWS_ACCESS_KEY_ID: "made-up", AWS_SECRET_ACCESS_KEY: "made-up", AWS_SESSION_TOKEN: "made-up", AWS_BEARER_TOKEN_BEDROCK: "made-up" };
const GOOGLE = { GOOGLE_APPLICATION_CREDENTIALS: "/made-up.json", GOOGLE_CLOUD_PROJECT: "made-up" };
const AZURE = { AZURE_TENANT_ID: "made-up", AZURE_CLIENT_ID: "made-up", AZURE_CLIENT_SECRET: "made-up" };

const OWN: Record<WorkerEngine, Record<string, string>> = {
  "claude-code": {
    ANTHROPIC_API_KEY: "made-up", ANTHROPIC_AUTH_TOKEN: "made-up", ANTHROPIC_BASE_URL: "https://gateway.invalid", ANTHROPIC_MODEL: "made-up", ANTHROPIC_FOUNDRY_API_KEY: "made-up",
    CLAUDE_CONFIG_DIR: "/made-up", CLAUDE_CODE_EXECUTABLE: "/made-up/claude", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1", CLAUDE_CODE_CLIENT_KEY: "/key.pem", CLAUDE_CODE_GIT_BASH_PATH: "/made-up/bash.exe",
    DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", DISABLE_ERROR_REPORTING: "1",
  },
  codex: { OPENAI_API_KEY: "made-up", CODEX_API_KEY: "made-up", CODEX_HOME: "/made-up", CODEX_CA_CERTIFICATE: "/ca.pem" },
  gemini: { GEMINI_API_KEY: "made-up", GOOGLE_API_KEY: "made-up", GOOGLE_GENAI_USE_VERTEXAI: "true", GOOGLE_CLOUD_LOCATION: "made-up", GEMINI_CLI_HOME: "/made-up", GEMINI_MODEL: "made-up", ...GOOGLE },
};

/** Starts a real child through the default launch and returns the environment it saw. */
async function seenByChild(engine: WorkerEngine): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "braavo-worker-env-"));
  const script = join(dir, "agent.cjs");
  writeFileSync(script, `require("node:fs").writeFileSync("seen.json", JSON.stringify(process.env));`);
  await runWorkerTurn({ engine, command: process.execPath, args: [script], cwd: dir, prompt: "p", policy: "ask", onEvent: () => {}, ask: async () => ({ decision: "reject", by: "user" }), timeoutMs: 10_000 })
    .catch(() => undefined); // it ends without an answer; only what it saw matters
  return JSON.parse(readFileSync(join(dir, "seen.json"), "utf8"));
}

describe("the environment of a CLI employee", () => {
  it.each(WORKER_ENGINES)("%s: the started program sees its own variables and the system's, nothing else", async engine => {
    const given = { ...SYSTEM, ...OTHERS, ...AWS, ...OWN["claude-code"], ...OWN.codex, ...OWN.gemini };
    for (const [name, value] of Object.entries(given)) if (name !== "TMPDIR") vi.stubEnv(name, value);
    const seen = await seenByChild(engine);
    expect(seen).toMatchObject({ ...OWN[engine], HOME: SYSTEM.HOME, PATH: SYSTEM.PATH, LANG: SYSTEM.LANG, HTTPS_PROXY: SYSTEM.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: SYSTEM.NODE_EXTRA_CA_CERTS });
    const wanted = new Set([...Object.keys(SYSTEM), ...Object.keys(OWN[engine])]);
    expect(Object.keys(given).filter(name => !wanted.has(name) && name in seen)).toEqual([]);
  });

  it.each(WORKER_ENGINES)("%s: every variable that opens the own-key gate also reaches the program", engine => {
    const rule = PROVIDER_RULES[SURFACE_RULES[acpSurface(engine)].provider];
    const source = Object.fromEntries([...rule.keyEnv, ...rule.providerFlags].map(name => [name, "1"]));
    expect(workerEnv(engine, source, "linux")).toEqual(source);
  });

  it("claude-code: a cloud credential goes along only while its flag selects that cloud", () => {
    const clouds = [
      { flags: ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS"], names: AWS },
      { flags: ["CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"], names: { ...GOOGLE, CLOUD_ML_REGION: "global", VERTEX_REGION_CLAUDE_HAIKU_4_5: "made-up" } },
      { flags: ["CLAUDE_CODE_USE_FOUNDRY"], names: AZURE },
    ];
    const all = Object.assign({}, ...clouds.map(cloud => cloud.names)) as Record<string, string>;
    expect(workerEnv("claude-code", { ...all, ANTHROPIC_API_KEY: "made-up" }, "linux")).toEqual({ ANTHROPIC_API_KEY: "made-up" });
    for (const cloud of clouds) for (const flag of cloud.flags) {
      expect(workerEnv("claude-code", { ...all, [flag]: "1" }, "linux")).toEqual({ ...cloud.names, [flag]: "1" });
      expect(workerEnv("claude-code", { ...all, [flag]: "0" }, "linux")).toEqual({ [flag]: "0" });
    }
  });

  it("claude-code: nothing of another running session, and nothing that takes a question away", () => {
    const names = ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID", "CLAUDE_JOB_DIR", "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS"];
    expect(workerEnv("claude-code", Object.fromEntries(names.map(name => [name, "1"])), "linux")).toEqual({});
  });

  it("Windows: names have no case, and the system's own variables go along", () => {
    const system = { Path: "C:\\made-up", SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\cmd.exe", PATHEXT: ".EXE;.CMD", USERPROFILE: "C:\\Users\\made-up", APPDATA: "C:\\made-up", "ProgramFiles(x86)": "C:\\made-up", Https_Proxy: "http://proxy.invalid:1" };
    expect(workerEnv("gemini", { ...system, gemini_api_key: "made-up", Made_Up_Secret: "made-up" }, "win32")).toEqual({ ...system, gemini_api_key: "made-up" });
    expect(workerEnv("gemini", { gemini_api_key: "made-up", SystemRoot: "made-up" }, "linux")).toEqual({});
  });
});
