# Plan and spec review on the phone (KOD-07, BRA-434), OFF

`src/forge/artifact-review-client.ts` and `src/forge/draft-review.ts` are the CLI side of the platform's `artifact-review.v1`
(platform: `packages/api/src/modules/approval/artifact-review.md`). Needs `BRAAVO_ARTIFACT_REVIEW=true` and `BRAAVO_PAIRING_OWNER=1`,
a terminal, and `ARTIFACT_REVIEW` on the platform.

```bash
braavo code --draft-review  feature . PLAN "$REVISION" "$WORKFLOW" plan.txt
braavo code --draft-outcome feature "$REVISION" "$APPROVAL" "$DIGEST"   # printed while the draft waits
```

- **`--draft-review`** checks the file against the local ready draft (`--track-draft`), reads the workflow the review hangs on, asks for
  the password, links the phone (PAIR or LINK, as in `daemon run --relay --pair-owner`), sends the complete text and waits. The phone
  shows the whole text and signs.
- **Nobody answered.** The question has no time limit, but it is there only as long as the command runs: the text stays on this computer
  and the platform keeps one publishing for at most five minutes. Shortly before that the publishing is withdrawn, the local draft stays,
  and the command asks for a new sign-in (password and phone). Then the same draft is published again: same name, kind, text and digest,
  a new revision for the sending. A person signs in each time, so nothing is published while nobody is there or the computer sleeps, and
  one sign-in publishes once. After a refusal the pause grows (10 seconds, doubled, at most 10 minutes). The command waits at the password
  prompt without a limit.
- **One answer.** The next one is published only when the earlier one was withdrawn, closed, or can no longer be signed. Every publishing
  that may still hold an answer is read, by revision, digest and name; the first answer counts and what still waits is withdrawn.
- **Ctrl+C** withdraws the draft here and on the platform, then the outcome is read once more, because a signature that arrived first
  stands. Ctrl+C before the draft was sent sends nothing. `unsent` means refused or withdrawn; when neither is certain the state is `unknown`.
- **`--draft-outcome`** reads the answer after a new sign-in, without the phone. It names the draft by revision, digest and its name
  and does not need the local draft (the draft's name is the signed work session). The platform refuses it once the publishing session was revoked (sign-out, password change).
- The answer is one JSON line on standard output (`state`: `decided`, `withdrawn`, `unsent`, `unknown`), text for the person on standard
  error. Exit code 0 only for APPROVED, 130 after Ctrl+C, else 1.
- The platform takes each revision once. `publishedRevision` in the answer names the sending when it is not the local one. After Ctrl+C create a new draft. At most 32768 characters. Before the password a text is refused that
  looks like it holds a password or key, or that has direction signs or broken characters the phone never shows; the file must be a regular file.
- Any malformed answer, redirect, oversized body, ended session or HTTP 403 reads as `denied`, shown as `unknown`.
- **An approval starts nothing.** Every result carries `authorizes: false` / `authorized: false`; nothing here resumes, dispatches or
  continues a run.

## Words with a rejection, OFF

`BRAAVO_ARTIFACT_REVIEW_WORDS=true` beside `BRAAVO_ARTIFACT_REVIEW=true`. Turn it on only after the platform has version 2 of the contract:
an older platform refuses a request that names it. With it off every request, answer and file is as above.

- **Asked for.** `--draft-review` and `--draft-outcome` name `artifact-review.v2`. Only then does a phone that knows it offer a field for words.
  Only a rejection can carry them; any other answer in version 2 reads as `denied`.
- **Checked.** The words are shown and used only when their SHA-256 is the signed `wordsDigest` and they keep the platform's rule (1 to 1000
  characters, no control characters but tab and line feed, no direction signs). Otherwise the rejection stands and the words are not shown.
- **Once.** The platform gives the words once. They are written down on this computer before the session ends, and shown with `  | ` before every line.
- **To the agent.** The next `braavo code ... --track-draft <name>` of the same folder, name and kind gives them to the local model in the
  person's message, after the task: marked as the person's own text, with the rejected draft, every line behind `> `. The run stays
  read-only, and nothing starts by itself. When the new draft is finished, they are erased; a run that fails leaves them for the next one.
- **Kept** in `~/.braavo/draft-remarks-v1.sqlite`, readable only by the person: the draft from the moment it is sent, the words from the
  answer. An answer without words erases the draft there. `--draft-cancel` of the draft erases both, and nothing stays longer than seven
  days (looked at whenever the file is opened, also with the switch off again).
- `words` in the JSON line: `kept`, `shown` (they could not be kept: add them to the next task yourself), `gone` (they can no longer be
  read) or `unproven`. The words themselves stand only in the text for the person.
- Vectors: `src/forge/__tests__/fixtures/artifact-review-vectors.json`, the platform's file unchanged.
