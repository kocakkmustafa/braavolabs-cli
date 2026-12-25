# Models for other tools on this computer (EK1-06)

Another tool on your computer (an editor, a script, a chat window) can use the models
of your company through an address on this computer. It gets a token of its own. The
token can do only what you gave it, and the tool never sees the provider key.

Off by default. `BRAAVO_LOCAL_ADDRESS=1` for the daemon and for the command switches it
on. Off means: no port is opened, no file is made, the command and the daemon's routes
do not exist; only a sign-out still ends what an earlier file holds. `braavo daemon install` keeps the switch in the LaunchAgent.

## Giving, seeing, taking back

```
braavo local-access give "My editor" --models ANTHROPIC/claude-sonnet-5-5 --limit 5 --days 30
braavo local-access list
braavo local-access calls <id>
braavo local-access take-back <id>|all
```

- The token is shown once. Only its SHA-256 digest is kept, in
  `~/.braavo/daemon/local-address.db` (owner-only).
- One token per tool: a name, 1 to 10 models, a spending limit for its whole life
  (5 USD unless you say otherwise), 1 to 90 days (30), and the company that pays.
- An access is never changed. Give a new one and take the old one back.
- Taking back works at once, also in the middle of an answer.

The address is `http://127.0.0.1:47318`. If another program uses the port, the daemon says so
and the address stays closed; it never moves to another port. The list then says that it is not open;
`take-back all` works all the same.

| Path | Format |
|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions, whole or streamed |
| `POST /v1/messages` | Anthropic Messages, whole or streamed |
| `GET /v1/models` | the models of this token, in the format of the caller |

Tools of the OpenAI format take `http://127.0.0.1:47318/v1` as base address, tools of the
Anthropic format `http://127.0.0.1:47318`. The token goes where the API key goes.
A model is named `PROVIDER/model`; the bare model name works when only one given model has it.

## What holds for every call

The call goes through the same code as a chat or a task, so nothing here is a second way:

1. **This computer only.** Loopback; the exact host and port; no `Origin` and no
   `Sec-Fetch-Site` header, so no web page can use it, even with the token.
2. **The token**: known, not taken back, not expired, and the model is one of its models.
3. **The person**: still signed in to the same account, may start work in the workspace, has
   a seat where seats are on, no Stop of the workspace or the company, and this computer is
   still enrolled if it was when the token was given. A yes counts for 15 seconds. When the
   platform does not answer, nothing new is sent.
4. **Money**, before the send: the worst case of the call must fit the tool's limit, the
   company's monthly budget here, and the reservation on the platform. That reservation is
   always asked for here, whatever `BRAAVO_SPEND_HOLDS` says. The worst case is the one of
   [spend-holds.md](spend-holds.md): one token per byte. It is replaced by the real cost
   after the answer; a cut call keeps it, since nobody knows what was billed. So a small limit
   can refuse a long text that would have cost less. A model whose price is not known cannot
   be given (`~/.braavo/prices.json` sets prices).
5. **Masking** of personal data, when `BRAAVO_MODEL_TEXT_MASKING=1`
   ([model-text-masking.md](model-text-masking.md), also for what it leaves as it is: definitions of tools).
6. **Stop** (`braavo company stop`, the desktop, the phone) ends running answers at once and
   holds new ones until a person resumes. A Stop on the platform is seen within about 15 seconds.

Signing out and revoking this computer end every token for good, also when no daemon runs.
So does signing in as somebody else.

The log has the time, the tool, the model, the token counts and the cost. Never the text,
never the token.

A token opens nothing else: the address has the three paths above, and the daemon's own API
has another port and another token.

## Who can give a token

The daemon asks the system for the person: Touch ID or the password of the computer
(LocalAuthentication on macOS). The question names the tool, the models, the limit and the day.
Only the system's yes makes a token. So a program that runs commands, or that holds the token
of the daemon's API, can at most make the question appear. Linux and Windows have no such
question here yet, so no token can be given there.

What this does **not** prevent: a program that runs with your user rights and without a sandbox
can read and write your files. It could change the access file or this program itself, or ask the
keychain. This feature does not make such a program safer. The commands of `braavo code` run
in a sandbox without network and without `~/.braavo`; CLI employees ask for approval.

## What is refused

The shared provider client carries text, function tools, `temperature`, `top_p` and the choice
of tool. Everything else is refused with its name, not dropped: images, sound and files, more
than one answer (`n`), `stop`, JSON modes, thinking settings, tools of the provider. Reasoning
text of a model is not passed on. A streamed answer runs a fixed number of characters behind, and tool calls come at its end:
the pieces then say nothing about the provider key. Cache marks are accepted and have no effect. A failed tool
result in the Anthropic format reaches the model as text that starts with `Error:`. Without
`max_tokens` an answer has at most 4,096 tokens. At most 8 calls of one tool run at the same time.
