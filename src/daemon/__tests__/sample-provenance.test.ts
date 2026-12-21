import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SAMPLE_PROVENANCE_MAX, type SampleReview, sampleProvenance } from "../sample-provenance";
import { localCatalog } from "../skill-catalog";
import type { RegistryPackage, RevocationList } from "../skill-market";

// Ephemeral key made inside the test. No real registry key or file is read.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const KEY = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const canonical = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
          .join(",")}}`
      : JSON.stringify(v);
const signed = (v: unknown) => {
  const text = canonical(v);
  return { text, signature: sign(null, Buffer.from(text), privateKey).toString("base64") };
};

function sample(name: string, ref = "a".repeat(40)): { row: SampleReview; item: RegistryPackage } {
  const declaration = { access: "free" as const, sourceRef: ref, sourceRepo: `acme/${name}` };
  const files = [
    { path: "SKILL.md", content: `---\nname: ${name}\ndescription: Example.\n---\n\nBody.\n` },
    { path: "catalog.json", content: JSON.stringify(declaration) },
  ];
  const bundle = JSON.stringify({ files, format: 1 });
  const m = signed({
    name,
    version: "1.0.0",
    sha256: sha(bundle),
    publisher: "acme",
    trust: "VERIFIED",
    approvedAt: "2026-11-02T10:00:00.000Z",
    files: files.map((f) => ({ path: f.path, size: Buffer.byteLength(f.content), sha256: sha(f.content) })),
  });
  return {
    row: { ...declaration, name, version: "1.0.0", publisher: "acme", sha256: sha(bundle) },
    item: { name, version: "1.0.0", sha256: sha(bundle), bundle, signedManifest: m.text, signature: m.signature },
  };
}
const list = (entries: RevocationList["entries"] = [], issuedAt = new Date().toISOString()): RevocationList => {
  const s = signed({ version: 1, count: entries.length, issuedAt, entries });
  return { issuedAt, entries, signedList: s.text, signature: s.signature };
};

describe("sample provenance (selected samples only)", () => {
  const a = sample("alpha-report");
  const b = sample("beta-report", "b".repeat(40));

  it("reports the full chain of the named samples and nothing else", () => {
    const l = list();
    const r = sampleProvenance([a.row, b.row], [a.item, b.item], l, KEY);
    expect(r).toMatchObject({ ok: true, scope: "selected-only" });
    if (!r.ok) throw new Error("unreachable");
    expect(r.samples.map((s) => s.name)).toEqual(["alpha-report", "beta-report"]);
    expect(r.samples[0]).toEqual({
      name: "alpha-report",
      version: "1.0.0",
      publisher: "acme",
      trust: "VERIFIED",
      approvedAt: "2026-11-02T10:00:00.000Z",
      sourceRepo: "acme/alpha-report",
      sourceRef: "a".repeat(40),
      bundleSha256: a.item.sha256,
      manifestSha256: sha(a.item.signedManifest),
      signerKeySha256: sha(Buffer.from(KEY, "base64")),
      revocationListSha256: sha(l.signedList),
      revocationListIssuedAt: l.issuedAt,
    });
    expect(JSON.stringify(r)).not.toContain(KEY);
  });

  it("takes the list date from the signed copy, never the unsigned outer field", () => {
    const l = { ...list(), issuedAt: "2030-01-01T00:00:00.000Z" };
    const r = sampleProvenance([a.row], [a.item], l, KEY);
    if (!r.ok) throw new Error("unreachable");
    expect(r.samples[0].revocationListIssuedAt).toBe(JSON.parse(l.signedList).issuedAt);
  });

  it("accepts packages in any order and survives malformed input", () => {
    const r = sampleProvenance([a.row, b.row], [b.item, a.item], list(), KEY);
    expect(r.ok && r.samples.map((x) => x.name)).toEqual(["alpha-report", "beta-report"]);
    expect(sampleProvenance([null as never], [a.item], list(), KEY).ok).toBe(false);
  });

  it("does not open the catalog", () => {
    sampleProvenance([a.row], [a.item], list(), KEY);
    expect(localCatalog).toEqual([]);
  });

  it("is all or nothing, and offers no report for an unselected package", () => {
    const extra = sample("gamma-report");
    expect(sampleProvenance([a.row], [a.item, extra.item], list(), KEY).ok).toBe(false);
    expect(sampleProvenance([a.row, extra.row], [a.item], list(), KEY).ok).toBe(false);
    const tampered = { ...b.item, bundle: `${b.item.bundle} ` };
    expect(sampleProvenance([a.row, b.row], [a.item, tampered], list(), KEY).ok).toBe(false);
  });

  it("refuses an empty or oversized selection, duplicates and a missing key", () => {
    expect(sampleProvenance([], [], list(), KEY)).toMatchObject({ ok: false, reason: "no samples selected" });
    const many = Array.from({ length: SAMPLE_PROVENANCE_MAX + 1 }, (_, i) => sample(`s${"x".repeat(i + 1)}`));
    expect(
      sampleProvenance(
        many.map((m) => m.row),
        many.map((m) => m.item),
        list(),
        KEY,
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("more than") });
    expect(sampleProvenance([a.row, a.row], [a.item, a.item], list(), KEY)).toMatchObject({
      ok: false,
      reason: "duplicate sample",
    });
    expect(sampleProvenance([a.row], [a.item], list(), "")).toMatchObject({ ok: false, reason: "no trusted key" });
  });

  it("fails on a wrong key, a wrong source commit, a revoked sample and a stale list", () => {
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(sampleProvenance([a.row], [a.item], list(), other).ok).toBe(false);
    expect(sampleProvenance([{ ...a.row, sourceRef: "c".repeat(40) }], [a.item], list(), KEY).ok).toBe(false);
    const revoked = list([
      { name: a.row.name, version: a.row.version, sha256: a.row.sha256, reason: "withdrawn", revokedAt: new Date().toISOString() },
    ]);
    expect(sampleProvenance([a.row], [a.item], revoked, KEY).ok).toBe(false);
    expect(sampleProvenance([a.row], [a.item], list([], new Date(0).toISOString()), KEY).ok).toBe(false);
  });
});
