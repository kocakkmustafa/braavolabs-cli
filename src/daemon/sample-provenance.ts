import { createHash } from "node:crypto";
import { previewCatalog } from "./skill-catalog";
import { type RegistryPackage, type RevocationList, verifyRevocations } from "./skill-market";

/** At most this many samples per report. The report is evidence for a hand-picked
 * few, never a listing of a catalog. */
export const SAMPLE_PROVENANCE_MAX = 5;

export interface SampleReview {
  name: string;
  publisher: string;
  version: string;
  sha256: string;
  sourceRepo: string;
  sourceRef: string;
  access: "free";
}

/** One selected sample's chain: source commit, bundle hash, signed manifest hash, who
 * signed it (key fingerprint, not the key), and the revocation list it was checked against. */
export interface SampleChain {
  name: string;
  version: string;
  publisher: string;
  trust: string;
  approvedAt: string;
  sourceRepo: string;
  sourceRef: string;
  bundleSha256: string;
  manifestSha256: string;
  signerKeySha256: string;
  revocationListSha256: string;
  revocationListIssuedAt: string;
}

export type SampleReport =
  | { ok: true; scope: "selected-only"; samples: SampleChain[] }
  | { ok: false; scope: "selected-only"; reason: string };

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/**
 * Offline report of the source and signature chain of explicitly selected samples
 * (EK3-03, BRA-480). Verification is exactly previewCatalog's (EK3-01): the ed25519
 * signature (checked against the caller-supplied key; the caller must pass the pinned registry key) over each manifest, bundle and file hashes, a signed `catalog.json`
 * that repeats the curator's source repository and 40-hex commit, publisher and trust,
 * and the signed revocation list. All or nothing: one failing sample fails the report.
 *
 * It proves the chain of the named samples only. It is not a catalog, grants no
 * installation authority, reads no key from the environment (the trusted key is an
 * argument) and makes no network call. Nothing is claimed for any other package.
 */
export function sampleProvenance(
  selected: readonly SampleReview[],
  packages: readonly RegistryPackage[],
  list: RevocationList,
  trustedKey: string,
): SampleReport {
  const scope = "selected-only" as const;
  const fail = (reason: string): SampleReport => ({ ok: false, scope, reason });
  if (!trustedKey) return fail("no trusted key");
  if (selected.length === 0) return fail("no samples selected");
  if (selected.length > SAMPLE_PROVENANCE_MAX) return fail(`more than ${SAMPLE_PROVENANCE_MAX} samples`);
  try {
    if (new Set(selected.map((s) => s.name)).size !== selected.length) return fail("duplicate sample");
    const verified = previewCatalog(selected, packages, list, trustedKey);
    if (verified.length !== selected.length) return fail("a selected sample does not verify");
    verifyRevocations(list, trustedKey);
    // Only the signed copy of issuedAt is evidence; the outer field is unsigned.
    const issuedAt = (JSON.parse(list.signedList) as { issuedAt: string }).issuedAt;
    const keyDigest = sha(Buffer.from(trustedKey, "base64"));
    const byName = new Map(packages.map((p) => [p.name, p]));
    const samples = verified.map((row): SampleChain => {
      const pkg = byName.get(row.name) as RegistryPackage;
      const manifest = JSON.parse(pkg.signedManifest) as { trust: string; approvedAt: string };
      return {
        name: row.name,
        version: row.version,
        publisher: row.publisher,
        trust: manifest.trust,
        approvedAt: manifest.approvedAt,
        sourceRepo: row.sourceRepo,
        sourceRef: row.sourceRef,
        bundleSha256: pkg.sha256,
        manifestSha256: sha(pkg.signedManifest),
        signerKeySha256: keyDigest,
        revocationListSha256: sha(list.signedList),
        revocationListIssuedAt: issuedAt,
      };
    });
    return { ok: true, scope, samples };
  } catch {
    return fail("report could not be built (malformed input or revocation list)");
  }
}
