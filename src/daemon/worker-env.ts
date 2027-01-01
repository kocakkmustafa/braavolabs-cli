import type { WorkerEngine } from "./acp";

/**
 * The environment of a CLI employee (acp.ts): what its program needs to run and to sign in, chosen by name.
 *
 * The names come from the programs' own documentation, read on 2026-12-31; docs/worker-environment.md lists them with
 * their sources. Keep that page and this file in step. Values are never logged.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** Any program: where things are, who the person is, language, terminal, temporary files, proxy, certificates. */
const SYSTEM = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "NO_COLOR", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_OPTIONS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];
const LOCALE = /^LC_[A-Z]+$/;

/** Windows keeps these for every process; its names have no case. */
const WINDOWS = [
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
  "USERPROFILE", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ALLUSERSPROFILE", "PUBLIC",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "PSMODULEPATH",
];

interface Needs {
  /** Passed by exact name: keys, and settings that do not carry the program's own prefix. */
  names: readonly string[];
  /** The program's own settings. A name that sounds like a credential still has to stand in `names` (soundsLikeCredential). */
  own?: RegExp;
  /** Not passed although `own` would: state of another running session, and what the employee's approvals decide. */
  not?: readonly string[];
  /** The customer's own cloud credential, only while one of the flags selects that cloud. */
  clouds?: ReadonlyArray<{ flags: readonly string[]; names: readonly string[]; own?: RegExp }>;
}

const CREDENTIAL = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIALS?)(?:_|$)/;
const PLAIN = /^(?:\d+|true|false|yes|no|on|off)$/i;
/** `CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK=1` only speaks about one: with the word inside the name, a switch or a number is a setting. */
export function soundsLikeCredential(name: string, value: string): boolean {
  return CREDENTIAL.test(name) && (CREDENTIAL.test(name.slice(name.lastIndexOf("_"))) || !PLAIN.test(value.trim()));
}

/** Google's credential chain, the same library in both programs: key file, federation, the `gcloud` sign-in, metadata server. */
const GOOGLE_CLOUD = [
  "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "google_application_credentials", "google_cloud_project", "gcloud_project",
  "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_CLOUD_UNIVERSE_DOMAIN", "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "GOOGLE_API_CERTIFICATE_CONFIG", "CLOUDSDK_CONFIG",
  "CLOUDSDK_ACTIVE_CONFIG_NAME", "CLOUDSDK_CORE_PROJECT", "GCE_METADATA_HOST", "GCE_METADATA_IP", "METADATA_SERVER_DETECTION", "DETECT_GCP_RETRIES",
];

const NEEDS: Readonly<Record<WorkerEngine, Needs>> = {
  "claude-code": {
    names: [
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_IDENTITY_TOKEN", "ANTHROPIC_IDENTITY_TOKEN_FILE", "ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
      "CLAUDE_CODE_CLIENT_KEY", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      "CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS", "CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK", "CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER", "CLAUDE_GATEWAY_KEY_EXCHANGES",
      "DISABLE_TELEMETRY", "DO_NOT_TRACK", "DISABLE_ERROR_REPORTING", "DISABLE_GROWTHBOOK", "DISABLE_AUTOUPDATER", "DISABLE_UPDATES", "DISABLE_PROMPT_CACHING",
      "API_TIMEOUT_MS", "MAX_THINKING_TOKENS", "MAX_MCP_OUTPUT_TOKENS", "MCP_TIMEOUT", "MCP_TOOL_TIMEOUT",
      "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "BASH_MAX_OUTPUT_LENGTH", "USE_BUILTIN_RIPGREP",
    ],
    own: /^(?:ANTHROPIC|_?CLAUDE)_/,
    not: [
      "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_REMOTE", "CLAUDE_CODE_REMOTE_SESSION_ID",
      "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
      "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR", "CLAUDE_EFFORT", "CLAUDE_JOB_DIR", "CLAUDE_PID", "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS",
    ],
    clouds: [
      {
        flags: ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS"],
        names: [
          "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_CREDENTIAL_EXPIRATION", "AWS_CREDENTIAL_SCOPE",
          "AWS_SHARED_CREDENTIALS_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
          "AWS_CONTAINER_AUTHORIZATION_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
        ],
        own: /^AWS_/,
      },
      {
        flags: ["CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"],
        names: [...GOOGLE_CLOUD, "CLOUD_ML_REGION"],
        own: /^VERTEX_REGION_CLAUDE_/,
      },
      {
        flags: ["CLAUDE_CODE_USE_FOUNDRY"],
        names: [
          "AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_CLIENT_CERTIFICATE_PATH", "AZURE_CLIENT_CERTIFICATE_PASSWORD",
          "AZURE_CLIENT_SEND_CERTIFICATE_CHAIN", "AZURE_USERNAME", "AZURE_PASSWORD", "AZURE_AUTHORITY_HOST", "AZURE_REGIONAL_AUTHORITY_NAME",
          "AZURE_ADDITIONALLY_ALLOWED_TENANTS", "AZURE_IDENTITY_DISABLE_MULTITENANTAUTH", "AZURE_TOKEN_CREDENTIALS", "AZURE_CONFIG_DIR", "AZD_CONFIG_DIR", "AZURE_IDENTITY_POWERSHELL_TENANT_ID", "AZURE_IDENTITY_POWERSHELL_RESOURCE", "AZURE_LOG_LEVEL",
          "AZURE_FEDERATED_TOKEN_FILE", "AZURE_KUBERNETES_TOKEN_PROXY", "AZURE_KUBERNETES_CA_FILE", "AZURE_KUBERNETES_CA_DATA", "AZURE_KUBERNETES_SNI_NAME",
          "IDENTITY_ENDPOINT", "IDENTITY_HEADER", "IDENTITY_SERVER_THUMBPRINT", "IMDS_ENDPOINT", "MSI_ENDPOINT", "MSI_SECRET", "AZURE_POD_IDENTITY_AUTHORITY_HOST",
        ],
      },
    ],
  },
  // Refused before it starts (acpLaunchGate); the list is what the route will need once it is proven.
  codex: { names: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "CODEX_CA_CERTIFICATE", "OPENAI_ORGANIZATION", "OPENAI_PROJECT"] },
  gemini: {
    names: [
      "GEMINI_API_KEY", "GEMINI_API_KEY_AUTH_MECHANISM", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", ...GOOGLE_CLOUD, "GOOGLE_CLOUD_PROJECT_ID",
      "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_API_VERSION", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_VERTEX_BASE_URL",
      "OTLP_GOOGLE_CLOUD_PROJECT", "SEATBELT_PROFILE", "BUILD_SANDBOX", "BUILD_SANDBOX_FLAGS", "SANDBOX_FLAGS", "SANDBOX_MOUNTS", "SANDBOX_PORTS", "SANDBOX_ENV", "SANDBOX_SET_UID_GID",
    ],
    own: /^GEMINI_/,
  },
};

export const isOn = (v: string | undefined) => typeof v === "string" && /^(?:1|true|yes|on)$/i.test(v.trim());

/** Windows knows a variable in any case. */
const nameOn = (platform: NodeJS.Platform) => (key: string) => (platform === "win32" ? key.toUpperCase() : key);

/** The system names and the ones given: for a program that is no employee, as a configured MCP server (forge/mcp.ts). */
export function systemEnv(also: readonly string[] = [], source: Env = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const nameOf = nameOn(platform);
  const names = new Set([...SYSTEM, ...(platform === "win32" ? WINDOWS : []), ...also.map(nameOf)]);
  return Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && (names.has(nameOf(entry[0])) || LOCALE.test(nameOf(entry[0])))));
}

/** The part of `source` that the program of this engine gets. Every other variable stays with the daemon. */
export function workerEnv(engine: WorkerEngine, source: Env = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const windows = platform === "win32";
  const nameOf = nameOn(platform);
  const needs = NEEDS[engine];
  const on = new Set(Object.keys(source).filter(key => isOn(source[key])).map(nameOf));
  const clouds = (needs.clouds ?? []).filter(cloud => cloud.flags.some(flag => on.has(flag)));
  const names = new Set([...SYSTEM, ...(windows ? WINDOWS : []), ...needs.names, ...clouds.flatMap(cloud => cloud.names)]);
  const own = [LOCALE, needs.own, ...clouds.map(cloud => cloud.own)];
  const passes = (name: string, value: string) => names.has(name) || (!needs.not?.includes(name) && !soundsLikeCredential(name, value) && own.some(pattern => pattern?.test(name)));
  return Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined && passes(nameOf(entry[0]), entry[1])));
}
