import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { permissionReport } from "../permission-contract";
import { t } from "../forge/locale";
import { MarketError, registryKey, registryLine, verifySignature } from "./skill-market";

// EK3-06: a micro-app package that the platform signed when it was exported (docs/signed-bundles.md).
// The signature proves that nothing was changed since then. It is no review and grants nothing.

/** Signed packages are off until BRAAVO_SIGNED_BUNDLES=1. */
export const signedBundlesEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_SIGNED_BUNDLES === "1";

const MAX_FILE = 1024 * 1024;
const envelope = z.strictObject({ signedBundle: z.string().max(256 * 1024), signature: z.string().max(200) });
export type SignedBundle = z.infer<typeof envelope>;
const statement = z.strictObject({
  version: z.literal(1), kind: z.literal("micro-app-bundle"), issuedAt: z.iso.datetime(), manifest: z.record(z.string(), z.unknown()),
});
type Report = Extract<ReturnType<typeof permissionReport>, { schemaVersion: "2" }>;

/** A small regular file, read through one handle; a link, a pipe or a device is refused. */
export function readJsonFile(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE) throw new Error("not a small file");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

/** Never writes over a file that is there. */
export const writeBundle = (path: string, bundle: SignedBundle): void =>
  writeFileSync(path, JSON.stringify(bundle) + "\n", { mode: 0o600, flag: "wx" });

/** The package inside, only with the registry's signature over exactly this text. */
export function openSignedBundle(value: unknown, key = registryKey(), now = Date.now()): { bundle: SignedBundle; issuedAt: string; name: string; version: string; report: Report } {
  const refused = () => new MarketError(t("The signature of this package is not valid, or the package is damaged. Do not use it."));
  const parsed = envelope.safeParse(value);
  if (!parsed.success || !key || !verifySignature(parsed.data.signedBundle, parsed.data.signature, key)) throw refused();
  try {
    const { issuedAt, manifest } = statement.parse(JSON.parse(parsed.data.signedBundle));
    const report = permissionReport(JSON.stringify(manifest));
    if (report.schemaVersion !== "2" || Date.parse(issuedAt) > now + 5 * 60_000) throw refused();
    return { bundle: parsed.data, issuedAt, name: registryLine(manifest.name), version: registryLine(manifest.version), report };
  } catch { throw refused(); }
}

/** What the package asks for, one line for each skill, plugin, connector and agent. */
export function requestLines(report: Report): string[] {
  const label = { skill: "Skill {0}: {1}", plugin: "Plugin {0}: {1}", connector: "Connection {0}: {1}", agent: "Agent {0}: {1}" } as const;
  if (!report.scopes.length) return [t("The package asks for no access.")];
  return [t("The package asks for:"), ...report.scopes.map(row =>
    "  " + t(label[row.kind], registryLine(row.version ? `${row.target}@${row.version}` : row.target), registryLine(row.permissions.join(", ")) || "-"))];
}

const applied = z.object({
  companyId: z.string().max(200), status: z.literal("DRAFT"),
  skills: z.array(z.object({ name: z.string().max(100), version: z.string().max(100) })).max(50),
  unboundConnectors: z.array(z.object({ provider: z.string().max(100), scopes: z.array(z.string().max(100)).max(50) })).max(50),
});
/** The platform's answer to an apply, or an error when it is not one. */
export function appliedLines(answer: unknown): string[] {
  const { companyId, skills, unboundConnectors } = applied.parse(answer);
  return [
    t("Created as draft company {0}. Every step waits for your approval, and its jobs stay off until you turn them on.", registryLine(companyId)),
    ...(skills.length ? [t("Still to install: {0}", skills.map(s => registryLine(`${s.name}@${s.version}`)).join(", "))] : []),
    ...(unboundConnectors.length ? [t("Not connected: {0}", unboundConnectors.map(c => registryLine(`${c.provider} (${c.scopes.join(", ")})`)).join(", "))] : []),
  ];
}
