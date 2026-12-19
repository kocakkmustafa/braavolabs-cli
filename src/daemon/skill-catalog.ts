import { z } from "zod";
import { isRevoked, verifyPackage, verifyRevocations, type RegistryPackage, type RevocationList } from "./skill-market";
import { isSkillName } from "./skills";

// No public listing, even on builds with a registry pin. Installation policy,
// independently reviewed sources and production trust still require handoff.
export const localCatalog = Object.freeze([] as const);

// Trusted curator input only. Never derive this from registry search, package
// fields, environment or user configuration. One reviewed release per name.
const review = z.strictObject({
  name: z.string().refine(isSkillName),
  publisher: z.string().refine(isSkillName),
  version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceRepo: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  sourceRef: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .refine((ref) => !/^0+$/.test(ref)),
  access: z.literal("free"),
});

/** Offline rehearsal only. Returns inert metadata or rejects the entire snapshot.
 * No command, network, installation authority, environment key or cached fallback.
 */
export function previewCatalog(
  reviews: readonly z.input<typeof review>[],
  packages: readonly RegistryPackage[],
  list: RevocationList,
  trustedKey: string,
) {
  try {
    if (!trustedKey || reviews.length !== packages.length) return [];
    const revoked = verifyRevocations(list, trustedKey);
    const candidates = new Map(packages.map((pkg) => [pkg.name, pkg]));
    const result = [];
    for (const input of reviews) {
      const row = review.parse(input);
      const pkg = candidates.get(row.name);
      if (!pkg || isRevoked(revoked, row)) return [];
      candidates.delete(row.name);
      const { manifest, files } = verifyPackage(pkg, row, trustedKey);
      if (
        manifest.sha256 !== row.sha256 ||
        manifest.publisher !== row.publisher ||
        !["OFFICIAL", "VERIFIED"].includes(manifest.trust)
      )
        return [];
      const approved = new Date(manifest.approvedAt);
      if (approved.toISOString() !== manifest.approvedAt || approved.getTime() > Date.now()) return [];

      // Require the same provenance and access declaration inside the signed
      // bundle. Exact encoding rejects extra fields and duplicate JSON keys.
      const declarations = files.filter((file) => file.path.toLowerCase() === "catalog.json");
      const expected = JSON.stringify({ access: row.access, sourceRef: row.sourceRef, sourceRepo: row.sourceRepo });
      if (declarations.length !== 1 || declarations[0].path !== "catalog.json" || declarations[0].content !== expected)
        return [];
      result.push(row);
    }
    return result;
  } catch {
    return [];
  }
}
