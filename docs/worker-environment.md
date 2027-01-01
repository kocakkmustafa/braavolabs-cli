# What a CLI employee gets from the environment

A CLI employee (Claude Code, Gemini CLI) is a separate program that the daemon starts in the employee's working folder. It gets the variables it needs to run and to sign in, chosen by name. Every other variable stays with the daemon. With `BRAAVO_KEY_VAULT=1` a placeholder stands in the place of the API key: [key-vault.md](key-vault.md). Code: `src/daemon/worker-env.ts`, used by the launch in `src/daemon/acp.ts`. Keep this page and that file in step.

Names were read on 2026-12-31 from the programs' own documentation or source, listed below.

## Every employee

| What | Variables |
|---|---|
| System | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `TMPDIR`, `TMP`, `TEMP`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR` |
| Language and time | `LANG`, `LANGUAGE`, `LC_*`, `TZ` |
| Proxy | `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms, `NODE_USE_ENV_PROXY` |
| Certificates and Node.js | `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_OPTIONS` (for example `--use-openssl-ca`), `SSL_CERT_FILE`, `SSL_CERT_DIR` |
| Windows (names without case) | `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `PATHEXT`, `OS`, `PROCESSOR_ARCHITECTURE`, `NUMBER_OF_PROCESSORS`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `COMPUTERNAME`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ALLUSERSPROFILE`, `PUBLIC`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432`, `CommonProgramFiles`, `CommonProgramFiles(x86)`, `CommonProgramW6432`, `PSModulePath` |

## Per program

A program's own settings go along by their prefix. A name with a word for a credential in it (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSPHRASE`, `CREDENTIAL`) goes along only when it is listed here, or when the word stands inside the name and the value is a plain switch or number (`1`, `true`, `off`, `100000`): such a name is a setting that only speaks about a credential.

| Program | Own settings | Sign-in and other names |
|---|---|---|
| Claude Code | `ANTHROPIC_*`, `CLAUDE_*`, `_CLAUDE_*` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_AWS_API_KEY`, `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`, `CLAUDE_CODE_CLIENT_KEY`, `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`; `CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS`, `CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK`, `CLAUDE_CODE_HOST_GATEWAY_KEY_HELPER`, `CLAUDE_GATEWAY_KEY_EXCHANGES`; `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `DISABLE_ERROR_REPORTING`, `DISABLE_GROWTHBOOK`, `DISABLE_AUTOUPDATER`, `DISABLE_UPDATES`, `DISABLE_PROMPT_CACHING`; `API_TIMEOUT_MS`, `MAX_THINKING_TOKENS`, `MAX_MCP_OUTPUT_TOKENS`, `MCP_TIMEOUT`, `MCP_TOOL_TIMEOUT`, `BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`, `BASH_MAX_OUTPUT_LENGTH`, `USE_BUILTIN_RIPGREP` |
| Gemini CLI | `GEMINI_*` | `GEMINI_API_KEY`, `GEMINI_API_KEY_AUTH_MECHANISM`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT` (also in lowercase), `GOOGLE_CLOUD_QUOTA_PROJECT`, `GOOGLE_CLOUD_UNIVERSE_DOMAIN`, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, `GOOGLE_API_CERTIFICATE_CONFIG`, `CLOUDSDK_CONFIG`, `CLOUDSDK_ACTIVE_CONFIG_NAME`, `CLOUDSDK_CORE_PROJECT`, `GCE_METADATA_HOST`, `GCE_METADATA_IP`, `METADATA_SERVER_DETECTION`, `DETECT_GCP_RETRIES`, `GOOGLE_CLOUD_PROJECT_ID`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_GENAI_API_VERSION`, `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_VERTEX_BASE_URL`, `OTLP_GOOGLE_CLOUD_PROJECT`, `SEATBELT_PROFILE`, `BUILD_SANDBOX`, `BUILD_SANDBOX_FLAGS`, `SANDBOX_FLAGS`, `SANDBOX_MOUNTS`, `SANDBOX_PORTS`, `SANDBOX_ENV`, `SANDBOX_SET_UID_GID` |
| Codex (not available yet, see `subscription-policy.md`) | none | `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_HOME`, `CODEX_CA_CERTIFICATE`, `OPENAI_ORGANIZATION`, `OPENAI_PROJECT` |

Claude Code with the customer's own cloud credential: the names of a cloud go along only while its flag is on in the daemon's environment.

| Flag | Names |
|---|---|
| `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_MANTLE`, `CLAUDE_CODE_USE_ANTHROPIC_AWS` | `AWS_*`; of the names with a credential word: `AWS_BEARER_TOKEN_BEDROCK`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_CREDENTIAL_EXPIRATION`, `AWS_CREDENTIAL_SCOPE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`, `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` |
| `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` | `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT` (also in lowercase), `GOOGLE_CLOUD_QUOTA_PROJECT`, `GOOGLE_CLOUD_UNIVERSE_DOMAIN`, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, `GOOGLE_API_CERTIFICATE_CONFIG`, `CLOUDSDK_CONFIG`, `CLOUDSDK_ACTIVE_CONFIG_NAME`, `CLOUDSDK_CORE_PROJECT`, `GCE_METADATA_HOST`, `GCE_METADATA_IP`, `METADATA_SERVER_DETECTION`, `DETECT_GCP_RETRIES`, `CLOUD_ML_REGION`, `VERTEX_REGION_CLAUDE_*` |
| `CLAUDE_CODE_USE_FOUNDRY` | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PATH`, `AZURE_CLIENT_CERTIFICATE_PASSWORD`, `AZURE_CLIENT_SEND_CERTIFICATE_CHAIN`, `AZURE_USERNAME`, `AZURE_PASSWORD`, `AZURE_AUTHORITY_HOST`, `AZURE_REGIONAL_AUTHORITY_NAME`, `AZURE_ADDITIONALLY_ALLOWED_TENANTS`, `AZURE_IDENTITY_DISABLE_MULTITENANTAUTH`, `AZURE_TOKEN_CREDENTIALS`, `AZURE_CONFIG_DIR`, `AZD_CONFIG_DIR`, `AZURE_IDENTITY_POWERSHELL_TENANT_ID`, `AZURE_IDENTITY_POWERSHELL_RESOURCE`, `AZURE_LOG_LEVEL`; workload identity: `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_KUBERNETES_TOKEN_PROXY`, `AZURE_KUBERNETES_CA_FILE`, `AZURE_KUBERNETES_CA_DATA`, `AZURE_KUBERNETES_SNI_NAME`; managed identity: `IDENTITY_ENDPOINT`, `IDENTITY_HEADER`, `IDENTITY_SERVER_THUMBPRINT`, `IMDS_ENDPOINT`, `MSI_ENDPOINT`, `MSI_SECRET`, `AZURE_POD_IDENTITY_AUTHORITY_HOST` |

Not passed to Claude Code, although the names begin with `CLAUDE_`: what a running session sets for its own children (`CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_REMOTE`, `CLAUDE_CODE_REMOTE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_EFFORT`, `CLAUDE_JOB_DIR`, `CLAUDE_PID`), handles of the parent process (`CLAUDE_CODE_*_FILE_DESCRIPTOR`), the subscription token (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`; this route needs the customer's own key, see `subscription-policy.md`) and `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` (the employee's approvals decide).

Not passed to Gemini CLI: `GOOGLE_GENAI_USE_GCA` and `GOOGLE_CLOUD_ACCESS_TOKEN`, the sign-in with a Google account (this route needs the customer's own key or Vertex AI).

## An employee needs another variable

Give it to the program itself, in its own settings in your home folder. The daemon's environment does not help here: a name that is not on this page stays with the daemon.

| Who needs it | Claude Code | Gemini CLI |
|---|---|---|
| A command the employee runs (for example `SSH_AUTH_SOCK`, `GITHUB_TOKEN`), or the program itself | `env` in `~/.claude/settings.json` | `~/.gemini/.env`, under the two conditions below |
| An MCP server | `env` of that server in `~/.claude.json`, which `claude mcp add <name> -s user -e NAME=value -- <command>` writes. Write the value itself: with the Claude Code that the adapter brings along, `env` in `settings.json` does not reach an MCP server and does not fill a `${NAME}` (2.1.358, chosen with `CLAUDE_CODE_EXECUTABLE`, does both) | `env` of that server in `~/.gemini/settings.json`: the value itself, or `${NAME}`, which is filled from `~/.gemini/.env`. Names such as `GITHUB_TOKEN` reach an MCP server only this way |

Gemini CLI has two conditions:

1. **The employee's folder is trusted.** That is not so by default; without it Gemini CLI skips `~/.gemini/.env` and starts no MCP server, and says nothing about it. Start `gemini` once in that folder and choose "Trust folder" (kept in `~/.gemini/trustedFolders.json`), or set `GEMINI_CLI_TRUST_WORKSPACE=true` in the daemon's environment, which trusts the folder of every Gemini employee. Trust also lets the folder's own settings, commands, hooks and MCP servers load: give it only to a folder whose content you know.
2. **No other `.env` is nearer.** Gemini CLI reads one file only: the first `.gemini/.env` or `.env` it finds from the working folder upwards, and `~/.gemini/.env` last. If the project has a `.env` of its own, set `"advanced": { "ignoreLocalEnv": true }` in `~/.gemini/settings.json`; a `.gemini/.env` in the project still comes first.

More about Claude Code:

- A variable that the command in `awsAuthRefresh` needs: `env` in `settings.json`. `apiKeyHelper` does not sign an employee in: an employee starts only with `ANTHROPIC_API_KEY` or a cloud flag, and that is what Claude Code then uses.
- `AWS_*` names when Google credentials are federated from AWS: `env` in `settings.json`.
- Some names are ignored in `settings.json` ([list](https://code.claude.com/docs/en/settings-reference#variables-claude-code-ignores-in-env)). `CLAUDE_CODE_SKIP_GOOGLE_CREDENTIAL_CHECK` does not work there either; set it in the daemon's environment, it goes along.

Every way in this section was tried on 2026-12-31 on Linux with the real programs and invented values: `@zed-industries/claude-code-acp` 0.16.2 (with its own Claude Code and with 2.1.358) and `@google/gemini-cli` 0.74.1, started by the launch in `src/daemon/acp.ts`. macOS and Windows were not tried.

## A tool server of `braavo mcp`

A server added with `braavo mcp add` is no employee. It gets the variables under "Every employee" and the ones its entry names: `braavo mcp add <name> --env GITHUB_TOKEN -- <command>` (or `"env": ["GITHUB_TOKEN"]` in `~/.braavo/mcp.json`). Names only, never a value.

## Sources

- Claude Code: https://code.claude.com/docs/en/env-vars, /network-config, /authentication, /amazon-bedrock, /google-vertex-ai, /microsoft-foundry, /claude-platform-on-aws; https://platform.claude.com/docs/en/manage-claude/wif-reference; the package `@zed-industries/claude-code-acp` 0.16.2 (`CLAUDE_CODE_EXECUTABLE`, `CLAUDE_CONFIG_DIR`, `MAX_THINKING_TOKENS`).
- Gemini CLI: `docs/reference/configuration.md`, `docs/get-started/authentication.mdx`, `docs/resources/troubleshooting.md`, `docs/cli/sandbox.md`, `docs/cli/trusted-folders.md` in https://github.com/google-gemini/gemini-cli.
- Codex: `codex-rs/login/src/auth/manager.rs`, `codex-rs/utils/home-dir/src/lib.rs`, `codex-rs/http-client/src/custom_ca.rs`, `codex-rs/model-provider-info/src/lib.rs` in https://github.com/openai/codex.
- Cloud credentials: the published packages of the official libraries: the credential providers of https://github.com/aws/aws-sdk-js-v3 (with `@smithy/credential-provider-imds`), `google-auth-library` and `gcp-metadata`, `@azure/identity` and `@azure/msal-node`; and the names that Claude Code 2.1.358, `@anthropic-ai/claude-agent-sdk` and `@google/gemini-cli` 0.74.1 themselves read.
- System names: `DEFAULT_INHERITED_ENV_VARS` in `src/client/stdio.ts` of https://github.com/modelcontextprotocol/typescript-sdk (v1.x), extended by the folders and names Windows sets for every process; Node.js 24 `cli.md` and `child_process.md` (certificates, proxy, names without case on Windows); the XDG Base Directory specification.
