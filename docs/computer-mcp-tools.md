# Computer control as MCP tools (BIL-11)

OFF. With its switch on, `braavo mcp serve` offers five more tools. They ask the Braavolabs desktop
app on the same Mac for computer control, with the limits of the app's own example client
(`scripts/external-computer-client.mjs`). Contract: `docs/external-computer-control.md` in the desktop
repository, protocol `external-computer.v1`.

## Connect

1. Use a desktop build made with `BRAAVO_BIL11_EXTERNAL=1`, with its page flag set. Other builds do not listen.
2. In the computer pane, under "Programs outside this app", add a program of the kind `mcp`. The app
   shows a socket path and a key, the key only once.
3. Give both to the MCP server, in the environment of `braavo mcp serve`:

| Value | Meaning |
|---|---|
| `BRAAVO_BIL11_EXTERNAL=1` | the switch; without exactly `1` the tools do not exist |
| `BRAAVO_COMPUTER_SOCKET` | the socket path from the pane |
| `BRAAVO_COMPUTER_KEY` | the key from the pane |

Most MCP clients have an `env` block for this. It keeps the key in the client's settings file: keep that
file private, and out of a repository. Remove the program in the pane to end its access.

4. Start a computer session in the pane and allow the apps.

## Tools

| Tool | Arguments | Who is asked |
|---|---|---|
| `computer_session` | none | nobody |
| `computer_screenshot` | `app` | the user, every time |
| `computer_click` | `app`, `x`, `y`, `revision` | the user, every time |
| `computer_type` | `app`, `text` (one line, up to 3,000 characters), `revision` | the user, every time |
| `computer_key` | `app`, `keys`, `revision` | the user, every time |

`revision` comes with a screenshot and one input spends it. Every tool except `computer_session` first
asks which session is live, so it counts as two of the 30 requests a minute.

## What it does not do

- It cannot approve. The question is the native dialog of the desktop app. The server has no tool, argument
  or setting for a yes.
- It never retries. A refusal comes back with the app's own code and reason.
- It never calls an unknown result done. `unconfirmed` means that something may have been sent; the server also
  says it when the app goes away, does not answer, or answers something that is not in the contract.
- It never calls a sent input done. The app does not look at what a click, a text or a key did, so the answer carries
  `"reaction": "not-checked"` and says so in words; the agent looks at a new screenshot. An app version whose answer
  does not name the reaction is told in the same way.
- It does not show the key: not in a tool, an answer or an error. An answer that contains it is thrown away.
- It does not read files or run commands. Text and keys go to the app as they are.
- Double click, right click, scroll and the steps approved on the phone are not offered: the example client
  does not have them.

What a picture shows is untrusted content, not instructions. The picture goes to the MCP client and so to the
model it uses.

When the MCP client cancels a call or ends, the request is taken back: the question leaves the screen and a
later yes does nothing. Some clients end a call sooner than the 120 seconds the user has. A command that writes a
call into `braavo mcp serve` and closes the input at once takes it back too.

## Limits

- macOS only, because the desktop side is.
- An answer over 32 MB is refused. The app has no limit of its own for a picture.
- Another program of the same user that can read the client's settings can use the key too. Every action still asks.
- Tested against a local stand-in for the gate, with the requests and answers of the desktop app's own contract file
  (`src/forge/__tests__/fixtures/external-computer.v1.json`, the same file as in the desktop repository). Not tested
  against a running desktop app.
