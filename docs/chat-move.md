# Moving the chats to a new computer

Off: the commands exist only with `BRAAVO_CHAT_MOVE=1`.

```
braavo chat export --all --out <file> [--json]
braavo chat import <file> [--yes] [--json]
```

Both work on files of this computer only: no sign-in, no network, no model.

## Export

- Writes every chat of `~/.braavo/braavo.db` into one new file, readable by you
  alone. A file that exists is never written over. The daemon may run meanwhile; the
  file holds one moment of the database.
- After writing, the file is read back and checked. If that fails, it is deleted and
  the command says so.
- The file is **not encrypted**. Keep it somewhere safe and delete it after the move.

What a chat brings along: title, provider, model, effort, its times, the summary of a
long chat, and its messages with role, text, time and how they ended.

What is not in the file: agents, companies, memory, skills, schedules, costs, settings
and keys.

Keys in the text: the saved keys and tokens of this computer are replaced by
`[redacted]`, and so is everything that looks like a secret: a value after a name such
as password, token or key, a password in an address or in an option of a command, text
with the beginning of a well-known key, a private key, and any long run of capitals,
small letters and digits. A title or summary that was cut inside one is covered too.
This replaces rather too much than too little: `token = getToken()` in a piece of code
is replaced as well. The chats on this computer stay as they are. The command says how
many places it replaced. A secret that stands in a sentence without a name is not
recognised.

## Import

- Stop the daemon first (`braavo daemon stop`) and quit the desktop app. While it runs
  the command refuses.
- It reads and checks the whole file, says how many chats are here already and how many
  are missing, and asks. In a script, `--yes` answers; without it nothing is added.
- It only adds, all missing chats or none. A chat that is here already stays as it is,
  also when the file has more messages of it; the command says how many such chats there
  are. Running it twice adds nothing twice.
- A chat that was with an agent arrives as an ordinary chat, because its agent is not on
  the new computer. You choose a model before you go on with it if it has none.
- A chat that was held with the phone arrives as an ordinary chat too. The phone does
  not go on with it by itself.
- A file that was cut off, changed, or written by a newer version is refused as a whole.

## The file

One JSON record per line: `{"format":"braavo-chats","version":1,...}`, then for each chat
`{"chat":{...}}` followed by its `{"message":{...}}` lines, then
`{"end":{"chats":n,"messages":n,"sha256":"..."}}` with the SHA-256 of all bytes before
that line. The sum shows damage. It does not prove who wrote the file, so import only
files of your own.
