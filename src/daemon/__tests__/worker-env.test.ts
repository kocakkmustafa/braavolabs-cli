import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_RULES, SURFACE_RULES, acpSurface } from "../../core/subscription-policy";
import { WORKER_ENGINES, runWorkerTurn, type WorkerEngine } from "../acp";
import { workerEnv } from "../worker-env";
import { WINDOWS } from "../../test-support/platform";

afterEach(() => { vi.unstubAllEnvs(); });

/** Made-up values of other programs and of this one; none of them belongs to an employee. */
const OTHERS = {
  BRAAVO_KEY: "made-up", BRAAVO_SLACK_BOT_TOKEN: "made-up", GITHUB_TOKEN: "made-up", NPM_TOKEN: "made-up", DATABASE_URL: "made-up", MADE_UP_SECRET: "made-up",
  STRIPE_SECRET_KEY: "made-up", GROQ_API_KEY: "made-up", SSH_AUTH_SOCK: "/made-up", MCP_CLIENT_SECRET: "made-up",
  ANTHROPIC_ADMIN_KEY: "made-up", CLAUDE_CODE_OAUTH_TOKEN: "made-up", CLAUDE_CODE_MESSAGING_TOKEN: "made-up", OPENAI_ADMIN_KEY: "made-up", CODEX_ACCESS_TOKEN: "made-up",
};
const SYSTEM = {
  PATH: "/made-up/bin", HOME: "/home/made-up", USER: "made-up", SHELL: "/bin/sh", LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8", TZ: "Europe/Istanbul", TMPDIR: "/tmp",
  HTTPS_PROXY: "http://proxy.invalid:1", https_proxy: "http://proxy.invalid:1", NO_PROXY: "localhost", NODE_EXTRA_CA_CERTS: "/ca.pem", NODE_USE_SYSTEM_CA: "1", SSL_CERT_FILE: "/ca.pem",
  NODE_OPTIONS: "--no-warnings", // set here, because a machine's own --use-openssl-ca may not stand beside NODE_USE_SYSTEM_CA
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

/** Windows has one variable for HTTPS_PROXY and https_proxy, under the name it was first given. */
const named = (name: string) => (WINDOWS ? name.toUpperCase() : name);

/** Starts a real child through the default launch and returns the environment it saw. */
async function seenByChild(engine: WorkerEngine): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "braavo-worker-env-"));
  const script = join(dir, "agent.cjs");
  writeFileSync(script, `require("node:fs").writeFileSync("seen.json", JSON.stringify(process.env));`);
  await runWorkerTurn({ engine, command: process.execPath, args: [script], cwd: dir, prompt: "p", policy: "ask", onEvent: () => {}, ask: async () => ({ decision: "reject", by: "user" }), timeoutMs: 10_000 })
    .catch(() => undefined); // it ends without an answer; only what it saw matters
  const seen = JSON.parse(readFileSync(join(dir, "seen.json"), "utf8")) as Record<string, string>;
  return Object.fromEntries(Object.entries(seen).map(([name, value]) => [named(name), value]));
}

describe("the environment of a CLI employee", () => {
  it.each(WORKER_ENGINES)("%s: the started program sees its own variables and the system's, nothing else", async engine => {
    const given = { ...SYSTEM, ...OTHERS, ...AWS, ...OWN["claude-code"], ...OWN.codex, ...OWN.gemini };
    for (const [name, value] of Object.entries(given)) if (name !== "TMPDIR") vi.stubEnv(name, value);
    const seen = await seenByChild(engine);
    expect(seen).toMatchObject({ ...OWN[engine], HOME: SYSTEM.HOME, PATH: SYSTEM.PATH, LANG: SYSTEM.LANG, HTTPS_PROXY: SYSTEM.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: SYSTEM.NODE_EXTRA_CA_CERTS, NODE_OPTIONS: SYSTEM.NODE_OPTIONS });
    const wanted = new Set([...Object.keys(SYSTEM), ...Object.keys(OWN[engine])].map(named));
    expect(Object.keys(given).filter(name => !wanted.has(named(name)) && named(name) in seen)).toEqual([]);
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

  it.each([
    ["Azure managed identity", "CLAUDE_CODE_USE_FOUNDRY", ["IDENTITY_ENDPOINT", "IDENTITY_HEADER", "IDENTITY_SERVER_THUMBPRINT", "IMDS_ENDPOINT", "MSI_ENDPOINT", "MSI_SECRET", "AZURE_POD_IDENTITY_AUTHORITY_HOST", "AZURE_CLIENT_ID"]],
    ["Azure workload identity", "CLAUDE_CODE_USE_FOUNDRY", ["AZURE_FEDERATED_TOKEN_FILE", "AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_KUBERNETES_TOKEN_PROXY", "AZURE_KUBERNETES_CA_FILE", "AZURE_KUBERNETES_CA_DATA", "AZURE_KUBERNETES_SNI_NAME"]],
    ["Azure command line and choice of credential", "CLAUDE_CODE_USE_FOUNDRY", ["AZURE_CONFIG_DIR", "AZURE_TOKEN_CREDENTIALS", "AZURE_ADDITIONALLY_ALLOWED_TENANTS", "AZURE_USERNAME", "AZURE_PASSWORD"]],
    ["AWS container and web identity", "CLAUDE_CODE_USE_BEDROCK", ["AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_WEB_IDENTITY_TOKEN_FILE"]],
    ["AWS instance role, own endpoint, own certificate", "CLAUDE_CODE_USE_BEDROCK", ["AWS_EC2_METADATA_SERVICE_ENDPOINT", "AWS_EC2_METADATA_DISABLED", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_STS", "AWS_USE_FIPS_ENDPOINT", "AWS_CA_BUNDLE"]],
    ["Google federation and metadata server", "CLAUDE_CODE_USE_VERTEX", ["GOOGLE_APPLICATION_CREDENTIALS", "google_application_credentials", "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "GOOGLE_API_CERTIFICATE_CONFIG", "CLOUDSDK_CONFIG", "GCE_METADATA_HOST", "METADATA_SERVER_DETECTION"]],
    ["AWS retries and the choice of the signing scheme", "CLAUDE_CODE_USE_BEDROCK", ["AWS_RETRY_MODE", "AWS_DEFAULTS_MODE", "AWS_AUTH_SCHEME_PREFERENCE", "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "AWS_DISABLE_CLOCK_SKEW_CORRECTION"]],
    ["Azure developer command line", "CLAUDE_CODE_USE_FOUNDRY", ["AZD_CONFIG_DIR"]],
    ["the active gcloud configuration", "CLAUDE_CODE_USE_VERTEX", ["CLOUDSDK_ACTIVE_CONFIG_NAME", "CLOUDSDK_CORE_PROJECT", "DETECT_GCP_RETRIES"]],
  ])("claude-code: a sign-in without a stored key keeps its variables: %s", (_way, flag, names) => {
    const source = Object.fromEntries(names.map(name => [name, "made-up"]));
    expect(workerEnv("claude-code", { ...source, [flag]: "1" }, "linux")).toEqual({ ...source, [flag]: "1" });
    expect(workerEnv("claude-code", source, "linux")).toEqual({});
  });

  it("gemini: Vertex AI keeps its variables without a stored key", () => {
    const names = ["GOOGLE_APPLICATION_CREDENTIALS", "google_application_credentials", "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "GOOGLE_API_CERTIFICATE_CONFIG", "CLOUDSDK_CONFIG", "GCE_METADATA_HOST", "METADATA_SERVER_DETECTION", "GOOGLE_CLOUD_UNIVERSE_DOMAIN", "GEMINI_API_KEY_AUTH_MECHANISM"];
    const source = Object.fromEntries(names.map(name => [name, "made-up"]));
    expect(workerEnv("gemini", source, "linux")).toEqual(source);
  });

  it("a name that sounds like a credential goes along only when it is listed, wherever the word stands", () => {
    const unknown = { ANTHROPIC_API_KEY_OLD: "made-up", ANTHROPIC_ADMIN_KEY: "made-up", CLAUDE_SECRET_NOTE: "made-up", GEMINI_API_KEY_BACKUP: "made-up", GEMINI_TOKEN: "made-up" };
    const known = { CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "1", CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS: "made-up", CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER: "made-up", CLAUDE_GATEWAY_KEY_EXCHANGES: "P-384:P-256", CLAUDE_CODE_DISABLE_EARLY_KEY_GUARD: "1", ANTHROPIC_IDENTITY_TOKEN_FILE: "/made-up", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1" };
    expect(workerEnv("claude-code", { ...unknown, ...known }, "linux")).toEqual(known);
    expect(workerEnv("gemini", unknown, "linux")).toEqual({});
  });

  it("a switch or a number is no credential, whatever its name speaks about", () => {
    const switches = { CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK: "1", CLAUDE_CODE_IDLE_TOKEN_THRESHOLD: "100000", CLAUDE_CODE_ENABLE_TOKEN_USAGE_ATTACHMENT: "true", ANTHROPIC_KEY_NOT_YET_KNOWN: "off" };
    expect(workerEnv("claude-code", switches, "linux")).toEqual(switches);
    expect(workerEnv("gemini", { GEMINI_CLI_TOKEN_NOT_YET_KNOWN: "1" }, "linux")).toEqual({ GEMINI_CLI_TOKEN_NOT_YET_KNOWN: "1" });
    // A name that ends like a credential is one, even with a number; and a handle of the parent process is of no use to a child.
    expect(workerEnv("claude-code", { CLAUDE_MADE_UP_PASSWORD: "123456", CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3", CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3" }, "linux")).toEqual({});
  });

  it.each(WORKER_ENGINES)("%s: the person's settings of Node.js itself go along", engine => {
    const node = { NODE_OPTIONS: "--use-openssl-ca", NODE_TLS_REJECT_UNAUTHORIZED: "0" };
    expect(workerEnv(engine, node, "linux")).toEqual(node);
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
