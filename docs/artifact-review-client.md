# Plan and spec review on the phone (KOD-07, BRA-434), OFF

`src/forge/artifact-review-client.ts` and `src/forge/draft-review.ts` are the CLI side of the platform's `artifact-review.v1`
(platform: `packages/api/src/modules/approval/artifact-review.md`). Needs `BRAAVO_ARTIFACT_REVIEW=true` and `BRAAVO_PAIRING_OWNER=1`,
a terminal, and `ARTIFACT_REVIEW` on the platform.

```bash
braavo code --draft-review  feature . PLAN "$REVISION" "$WORKFLOW" plan.txt
braavo code --draft-outcome feature "$REVISION" "$APPROVAL" "$DIGEST"   # printed while the draft waits
```

- **`--draft-review`** checks the file against the local ready draft (`--track-draft`), reads the workflow the review hangs on, asks for
  the password, links the phone (PAIR or LINK, as in `daemon run --relay --pair-owner`), sends the complete text once and waits. The phone
  shows the whole text and signs. Nobody decided until shortly before the session ends (at most five minutes), or Ctrl+C: the draft is
  withdrawn here and on the platform, then the outcome is read once more, because a signature that arrived first stands. Ctrl+C before
  the draft was sent sends nothing. `unsent` means refused or withdrawn; when neither is certain the state is `unknown`.
- **`--draft-outcome`** reads the answer after a new sign-in, without the phone. It names the draft by revision, digest and its name
  and does not need the local draft   (the draft's name is the signed work session). The platform refuses it once the publishing session was revoked (sign-out, password change).
- The answer is one JSON line on standard output (`state`: `decided`, `withdrawn`, `unsent`, `unknown`), text for the person on standard
  error. Exit code 0 only for APPROVED, 130 after Ctrl+C, else 1.
- A revision is sent once. After a withdrawal create a new draft. At most 32768 characters. Before the password a text is refused that
  looks like it holds a password or key, or that has direction signs or broken characters the phone never shows; the file must be a regular file.
- Any malformed answer, redirect, oversized body, ended session or HTTP 403 reads as `denied`, shown as `unknown`.
- **An approval starts nothing.** Every result carries `authorizes: false` / `authorized: false`; nothing here resumes, dispatches or
  continues a run.
