# What a CLI employee gets from the environment

A CLI employee (Claude Code, Gemini CLI) is a separate program that the daemon starts in the employee's working folder. It gets the variables it needs to run and to sign in, chosen by name. Every other variable stays with the daemon. Code: `src/daemon/worker-env.ts`, used by the launch in `src/daemon/acp.ts`. Keep this page and that file in step.

Names were read on 2026-12-31 from the programs' own documentation or source, listed below.

## Every employee

| What | Variables |
|---|---|
| System | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `COLORTERM`, `NO_COLOR`, `TMPDIR`, `TMP`, `TEMP`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR` |
| Language and time | `LANG`, `LANGUAGE`, `LC_*`, `TZ` |
| Proxy | `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms, `NODE_USE_ENV_PROXY` |
| Certificates | `NODE_EXTRA_CA_CERTS`, `NODE_USE_SYSTEM_CA`, `SSL_CERT_FILE`, `SSL_CERT_DIR` |
| Windows (names without case) | `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `PATHEXT`, `OS`, `PROCESSOR_ARCHITECTURE`, `NUMBER_OF_PROCESSORS`, `USERPROFILE`, `USERNAME`, `USERDOMAIN`, `COMPUTERNAME`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ALLUSERSPROFILE`, `PUBLIC`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramW6432`, `CommonProgramFiles`, `CommonProgramFiles(x86)`, `CommonProgramW6432`, `PSModulePath` |

## Per program

A program's own settings go along by their prefix. A name that ends like a credential (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSPHRASE`, `CREDENTIAL`) goes along only when it is listed here.

| Program | Own settings | Sign-in and other names |
|---|---|---|
| Claude Code | `ANTHROPIC_*`, `CLAUDE_*` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_IDENTITY_TOKEN`, `ANTHROPIC_AWS_API_KEY`, `ANTHROPIC_FOUNDRY_API_KEY`, `ANTHROPIC_FOUNDRY_AUTH_TOKEN`, `CLAUDE_CODE_CLIENT_KEY`, `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`; `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `DISABLE_ERROR_REPORTING`, `DISABLE_GROWTHBOOK`, `DISABLE_AUTOUPDATER`, `DISABLE_UPDATES`, `DISABLE_PROMPT_CACHING`; `API_TIMEOUT_MS`, `MAX_THINKING_TOKENS`, `MAX_MCP_OUTPUT_TOKENS`, `MCP_TIMEOUT`, `MCP_TOOL_TIMEOUT`, `BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`, `BASH_MAX_OUTPUT_LENGTH`, `USE_BUILTIN_RIPGREP` |
| Gemini CLI | `GEMINI_*` | `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_PROJECT_ID`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_CLOUD_QUOTA_PROJECT`, `GOOGLE_GENAI_API_VERSION`, `GOOGLE_GEMINI_BASE_URL`, `GOOGLE_VERTEX_BASE_URL`, `OTLP_GOOGLE_CLOUD_PROJECT`, `SEATBELT_PROFILE`, `BUILD_SANDBOX` |
| Codex (not available yet, see `subscription-policy.md`) | none | `OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_HOME`, `CODEX_CA_CERTIFICATE`, `OPENAI_ORGANIZATION`, `OPENAI_PROJECT` |

Claude Code with the customer's own cloud credential: the names of a cloud go along only while its flag is on in the daemon's environment.

| Flag | Names |
|---|---|
| `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_MANTLE`, `CLAUDE_CODE_USE_ANTHROPIC_AWS` | `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_PROFILE`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_LOGIN_CACHE_DIRECTORY`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_CREDENTIAL_EXPIRATION`, `AWS_CREDENTIAL_SCOPE`, `AWS_ACCOUNT_ID`, `AWS_ROLE_ARN`, `AWS_ROLE_SESSION_NAME`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`, `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` |
| `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD` | `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`, `GOOGLE_CLOUD_QUOTA_PROJECT`, `CLOUD_ML_REGION`, `VERTEX_REGION_CLAUDE_*` |
| `CLAUDE_CODE_USE_FOUNDRY` | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PATH`, `AZURE_CLIENT_CERTIFICATE_PASSWORD`, `AZURE_CLIENT_SEND_CERTIFICATE_CHAIN`, `AZURE_AUTHORITY_HOST` |

Not passed to Claude Code, although the names begin with `CLAUDE_`: what a running session sets for its own children (`CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_REMOTE`, `CLAUDE_CODE_REMOTE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_EFFORT`, `CLAUDE_JOB_DIR`, `CLAUDE_PID`), the subscription token (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`; this route needs the customer's own key, see `subscription-policy.md`) and `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` (the employee's approvals decide).

## An employee needs another variable

Give it to the program itself, in its own settings: Claude Code reads the `env` block of `~/.claude/settings.json`, Gemini CLI reads `~/.gemini/.env`. That also holds for a variable that a command or an MCP server of the employee needs, for example `SSH_AUTH_SOCK` or a package registry token.

## Sources

- Claude Code: https://code.claude.com/docs/en/env-vars, /network-config, /authentication, /amazon-bedrock, /google-vertex-ai, /microsoft-foundry, /claude-platform-on-aws; https://platform.claude.com/docs/en/manage-claude/wif-reference; the package `@zed-industries/claude-code-acp` 0.16.2 (`CLAUDE_CODE_EXECUTABLE`, `CLAUDE_CONFIG_DIR`, `MAX_THINKING_TOKENS`).
- Gemini CLI: `docs/reference/configuration.md`, `docs/get-started/authentication.mdx`, `docs/resources/troubleshooting.md` in https://github.com/google-gemini/gemini-cli.
- Codex: `codex-rs/login/src/auth/manager.rs`, `codex-rs/utils/home-dir/src/lib.rs`, `codex-rs/http-client/src/custom_ca.rs`, `codex-rs/model-provider-info/src/lib.rs` in https://github.com/openai/codex.
- Cloud credentials: the credential providers of https://github.com/aws/aws-sdk-js-v3, `src/auth/googleauth.ts` of https://github.com/googleapis/google-auth-library-nodejs, `sdk/identity/identity/README.md` of https://github.com/Azure/azure-sdk-for-js.
- System names: `DEFAULT_INHERITED_ENV_VARS` in `src/client/stdio.ts` of https://github.com/modelcontextprotocol/typescript-sdk (v1.x), extended by the folders and names Windows sets for every process; Node.js 24 `cli.md` and `child_process.md` (certificates, proxy, names without case on Windows); the XDG Base Directory specification.
