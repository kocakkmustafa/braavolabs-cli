# Key vault: a CLI employee works with a placeholder (ONY-08)

A CLI employee (Claude Code, Gemini CLI) signs in to its model service with your API key. With the key vault on, the
program gets a placeholder instead. The daemon keeps the key and puts it into a model call at the moment the call leaves.

Off by default. `BRAAVO_KEY_VAULT=1` for the daemon switches it on; `braavo daemon install` keeps the switch in the
LaunchAgent. Off means: the program gets its variables as described in [worker-environment.md](worker-environment.md).

## Where the key comes from

1. The daemon's environment, as without the vault: `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` (also `ANTHROPIC_AUTH_TOKEN`
   beside it, `GOOGLE_API_KEY`).
2. If none of them is there: the key saved with `braavo keys add anthropic` or `braavo keys add google` (the keychain on
   macOS, an owner-only file elsewhere). This is the better place: then the key stands in no environment at all. A saved
   key is used only for the provider's own address, never for another one set in the environment.

## What happens during a task

- The daemon opens an address on this computer (`127.0.0.1`, a free port) and makes a random placeholder. Both are new for
  every task and end with it. A Stop ends the running calls at once.
- The program finds them in its own settings: the placeholder in the key variable, the address in `ANTHROPIC_BASE_URL` or
  `GOOGLE_GEMINI_BASE_URL`. An address of yours in that variable stays the place the call goes to.
- The placeholder is replaced in the sign-in header (`x-api-key`, `x-goog-api-key`, `Authorization: Bearer`) and nowhere
  else. Written into a text it stays a placeholder.
- Only model calls pass: messages, token count and the list of models (Claude Code); generate, count, embed and the list of
  models (Gemini CLI). Every other path is answered with 404.
- If an answer repeats the key, `[redacted]` stands in its place. The same holds for the task text the program gets, and
  for the record, the result, the memory, the activity list and the notifications of the run. The task itself keeps the
  text as you typed it. A question of the employee that holds the key is refused by itself. The key is
  taken out before a text is shortened. A beginning of it at the very end of a text counts too: 8 characters, without what
  many keys have in common (a label like `sk-ant-api03-`, or the header and the claims of a signed token). Ordinary words in
  front of a key (`company-gateway-...`) stay readable there, as long as at least 16 characters of the key follow them.
- Headers in `ANTHROPIC_CUSTOM_HEADERS` or `GEMINI_CLI_CUSTOM_HEADERS` are added by the daemon; the program does not get the
  variable. The name of a header says whether it is a credential (`x-portkey-api-key`) and is hidden like the key, or a
  setting (`x-portkey-provider`). Other variables that are a credential, or hold the key, are left out.
- An https call takes the proxy of the daemon's environment (`HTTPS_PROXY`, `NO_PROXY`; not `ALL_PROXY`), which passes it
  on encrypted. A service on this computer without https is called directly. For the program `127.0.0.1` is added to
  `NO_PROXY`.

## What does not start

The task waits and says why:

- a cloud sign-in (`CLAUDE_CODE_USE_BEDROCK` and the other cloud flags, `GOOGLE_GENAI_USE_VERTEXAI`): there the program
  itself signs each call;
- a client certificate for Claude Code (`CLAUDE_CODE_CLIENT_CERT`, `CLAUDE_CODE_CLIENT_KEY`);
- an address of the model service without https that is not on this computer;
- a key shorter than 16 characters, without a digit and without both capital and small letters, or with a character a
  header cannot carry; the same for a credential in the headers of your own. A word like `lmstudio` also stands in paths,
  names and code, where hiding it would break them. For a local service that asks for no real key, set a longer one or
  leave the vault off.

## What it does not do

- While the task runs, the employee and the commands you approve can make model calls on your key; they cannot take the key
  with them.
- The program's own settings come first: a key or an address in `~/.claude/settings.json`, in the project's settings or in
  a `.env` that the program reads is used by the program itself. The placeholder is worth nothing at another address.
- It is no wall between programs of the same user. A program with your user rights and without a sandbox can read your
  files, and on some systems the environment of your other programs. So save the key with `braavo keys add` and start the
  daemon without it in the environment.
- A password inside a proxy address still goes along: the program needs the proxy for its other connections.
- Gemini CLI in a container (`GEMINI_SANDBOX=docker`) will not reach the address of this computer (not tried).
- Claude Code treats the local address like the gateway of a company
  ([what that changes](https://code.claude.com/docs/en/llm-gateway-protocol)). A managed computer whose settings allow only
  Anthropic's own address (`allowedProviders`) refuses it.
- It finds the key as it is. A piece of it that stands in a text from elsewhere, or a key that the program itself shortens,
  splits or encodes, is not recognised.
- The answer of the model service is read on its way. The daemon asks for it uncompressed; one that comes compressed all the
  same is refused (502).
- `braavo spawn` starts a program in your own terminal with your own environment; the vault is not in between.

Tried on 2026-12-31 on Linux with invented keys and a local stand-in for the model service:
`@zed-industries/claude-code-acp` 0.16.2 (with its own Claude Code and with 2.1.358) and `@google/gemini-cli` 0.74.1, with
and without a proxy. Not tried: a real key, macOS, Windows.
