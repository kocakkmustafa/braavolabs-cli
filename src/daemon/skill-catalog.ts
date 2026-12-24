import { z } from "zod";
import { isRevoked, MarketError, registryKey, type Revocation, verifyPackage, verifyRevocations, verifySignature, type RegistryPackage, type RevocationList } from "./skill-market";
import { t } from "../forge/locale";
import { isSkillName } from "./skills";

// Nothing is built in: the store is what the registry signs (openCatalog), and it is off.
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

/** The general skill store is off until BRAAVO_SKILL_STORE=1. */
export const skillStoreEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_SKILL_STORE === "1";
export const CATALOG_MAX = 500;
const listed = review.extend({ license: z.string().regex(/^[A-Za-z0-9.+-]{1,40}$/) });
export type CatalogSkill = z.infer<typeof listed>;
const signedCatalog = z.strictObject({
  version: z.literal(1),
  kind: z.literal("skill-catalog"),
  issuedAt: z.string(),
  count: z.number().int(),
  skills: z.array(listed).max(CATALOG_MAX),
});

/** The registry's signed catalog without what was revoked since. No valid, fresh signature: nothing is shown. */
export function openCatalog(answer: unknown, revoked: Revocation[], key = registryKey(), now = Date.now()): { issuedAt: string; skills: CatalogSkill[] } {
  const closed = () => new MarketError(t("The catalog of the registry does not verify, so nothing is shown."));
  const { signedCatalog: text, signature } = (answer ?? {}) as { signedCatalog?: unknown; signature?: unknown };
  if (!key || typeof text !== "string" || typeof signature !== "string" || !verifySignature(text, signature, key)) throw closed();
  let data: z.infer<typeof signedCatalog>;
  try { data = signedCatalog.parse(JSON.parse(text)); } catch { throw closed(); }
  const issued = Date.parse(data.issuedAt);
  if (!Number.isFinite(issued) || issued > now + 60_000 || now - issued > 60 * 60_000 || data.count !== data.skills.length ||
      new Set(data.skills.map((s) => s.name)).size !== data.count) throw closed();
  return { issuedAt: new Date(issued).toISOString(), skills: data.skills.filter((s) => !isRevoked(revoked, s)) };
}

/** Does this package carry the registry's signature and the source that the catalog names? */
export function checkCatalogSkill({ license: _license, ...row }: CatalogSkill, pkg: RegistryPackage, list: RevocationList, key = registryKey()): boolean {
  return previewCatalog([row], [pkg], list, key).length === 1;
}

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
