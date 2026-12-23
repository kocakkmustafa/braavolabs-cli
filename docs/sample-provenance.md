# Source and signature chain of selected samples (EK3-03, BRA-480)

Scope rule: this document and `src/daemon/sample-provenance.ts` cover only the
samples named in a report. Nothing here is evidence for the rest of the catalog.
`localCatalog` stays empty; no install authority. The report is reached with
`braavo skills store <name>`, which is off by default (`docs/skill-catalog.md`).

## The chain, link by link

For a signed skill sample the chain is checked offline by `sampleProvenance()`
(it reuses `previewCatalog`, EK3-01) and returns, per sample:

| Link | Evidence in the report | Checked against |
| --- | --- | --- |
| Source | `sourceRepo`, 40-hex `sourceRef` | the curator's record AND the `catalog.json` inside the signed bundle (exact match) |
| Bundle | `bundleSha256` | the signed manifest's `sha256`, every file's path, size, hash |
| Manifest | `manifestSha256`, `publisher`, `trust` (OFFICIAL/VERIFIED), `approvedAt` | ed25519 signature checked against the caller-supplied key (callers must pass the pinned registry key; the report does not itself prove the key is the registry's) |
| Signer | `signerKeySha256` (fingerprint, never the key) | the trusted key passed in by the caller |
| Revocation | `revocationListSha256`, `revocationListIssuedAt` | the signed, fresh (at most 1 hour old) revocation list; a revocation matches only when the name matches AND the version or the hash matches; `revocationListIssuedAt` is the signed date |

Rules: at most 5 samples, no duplicates, the trusted key is an argument (never
read from the environment), all-or-nothing, no network, no file write.

## Candidate samples today (not reportable yet)

1. **Weekly customer e-mail draft pilot** (platform `template-pilot`,
   `pilot-scenario.ts`, pinned by `pilot-scenario.test.ts`, platform commit
   `fdce586f`). Source link: deterministic builder plus fixed seed, synthetic data
   only (no tenant or company ids, credentials, URLs, e-mail; records carry synthetic `syn-NNN` ids). Signature link: **none exists**. The
   micro-app package is unsigned. Status: source documented, signature NOT
   present. The platform commit and files were not re-verified from this repo.

No signed skill sample exists yet: the registry key in
`skill-registry-key.ts` is empty (key custody is a founder decision, deferred
2026-12-20) and no signed sample is known to this repo. The tests prove the chain with
an ephemeral key made inside the test only.

## What is not claimed

- No claim for any package other than the named ones; no catalog statement.
- No real signing, no real registry, no real key, no device or live run.
- A passing report is not an installation grant (ENT-03, ENT-02 still own that).

## To extend a report later

Add a sample only after its bundle is signed with the independently authenticated
registry key; keep each added sample as its own named entry with its own source
commit.
