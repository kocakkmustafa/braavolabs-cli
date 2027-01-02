# A skill from another folder

Off unless `BRAAVO_SKILL_IMPORT=1`. Brings one chosen skill out of a Claude or Codex folder of this computer.

```bash
braavo skills bring <name> --from claude|codex --dir <folder>
braavo skills bring --accept <id> [--yes]      # switch on a copy that waits
braavo skills bring --discard <id>             # delete it
```

`--dir` is the folder that holds `.claude/skills`, `.agents/skills`, `.codex/skills` or `skills`. The skill is the folder
`<name>` in it.

1. **Copy.** The texts of the skill go into one file, `~/.braavo/skills-waiting/<sha256>.json`. It is no skill folder, so
   no agent reads it. A later look at a skill of the same name replaces it.
2. **Scan.** The rules the registry runs at publishing run over the copy, on this computer (`src/daemon/skill-scan.ts`).
   "block" refuses and keeps nothing. "review" is shown finding by finding. The command shows the whole text of every file that comes along, hidden signs made visible. Without a finding the command says that the
   rules found nothing, which proves nothing.
3. **Yes.** In a terminal the command asks. Anywhere else the copy waits, and `--accept <id> --yes` switches it on. The id is
   the digest of the copy, so the yes is for exactly these files: the folder may change meanwhile, a changed copy is
   refused. `--yes` without the id is not taken.

What comes along: `SKILL.md` and ordinary text files (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.csv`, `LICENSE`), at most 64
files, 64 KB each and 256 KB together. What stays behind is named: scripts, hooks, connections (MCP), settings, links, hidden
files, and every line of the head of `SKILL.md` except name, description and license. So permission lines and the skill's own
words about trust do not come along either.

A side file stays behind as soon as a word for a permission, tool, hook, connection or script list stands anywhere in it,
whatever is around it. That holds for JSON and YAML files and for every text that does not begin like ordinary words (a
heading, or a line without a name and its colon). A text of ordinary words may speak of tools; it stays behind for a name that
says nothing else and is written as one, such as `allowed-tools` or `mcpServers`, and for control signs. A LICENSE that begins
with a word counts as ordinary words. Broken JSON stays behind too. Each file that
stays behind is named, also when it would have been harmless.

A brought skill carries the mark `.braavo-external.json` with the trust "external-unverified". `skills list`, `skills show` and
the daemon's list of skills name it. It never gets the lock, signature or badge of a skill from the registry, and it never
replaces a skill that is there. `braavo skills remove <name>` deletes it; this and the mark work while the switch is off too, and
a skill that was switched on stays in use.

Nothing is downloaded or sent. The shared examples of the rules are in
`src/daemon/__tests__/fixtures/skill-scan-examples.json`; a change of a rule raises `SCAN_RULES` and changes the examples on both
sides.
