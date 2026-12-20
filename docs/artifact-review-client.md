# Artifact review client (KOD-07, BRA-434) — OFF

`src/forge/artifact-review-client.ts` is the CLI side of platform `artifact-review.v1` (platform #740).
Flag: `BRAAVO_ARTIFACT_REVIEW=true` (default off). It is not mounted in any command.

- **Outcome readback** → `POST /artifact-review/v1/outcome` with `{approvalId}`, Bearer token and
  `X-Braavo-Pairing-Handle` of the live owner pairing session. Results: `committed` (decision, receiptRef,
  decidedAtMs), `invalidated` (replaced or cancelled) or `denied`. Any malformed answer, redirect, oversized body,
  ended lease or HTTP 403 is `denied`. An expired but unclosed review is a platform 403, so it reads as denied.
- **Binding**: readback works only while the 5-minute owner pairing session is live (`OwnerLease`). No request is
  sent after it ends. There is no durable origin identity; **recorded gap**: an outcome cannot be read after
  re-authentication until the platform issues one. The CLI does not invent one.
- **Publish / abort**: the platform has no mounted producer route yet (#740 has only /preview, /decide, /outcome;
  the `artifact_drafts` store waits on schema). The client therefore refuses to publish unless a `producer` route
  is supplied explicitly. The body shape (`replaces`, `draft{kind,sessionId,revision,digest,text}`) mirrors the
  platform draft schema and is **provisional** until the platform route exists. Publish requires the text to match
  the local ready draft (`draft-state`), abort cancels the local draft first and unconditionally.
- Every result carries `authorizes: false`. Neither preview nor readback authorizes execution; nothing here
  resumes, dispatches or continues a run.
