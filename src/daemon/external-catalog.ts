import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "./real-place";
import { redact } from "../forge/relay-redaction";
import { projectText } from "./project-formats";
import { isSkillName } from "./skills";

const folder = "external-catalogs";
const invalid = () => new Error("Invalid external catalog");
const nameOk = (value: unknown): value is string => isSkillName(value) && redact(value) === value;
function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

// Keep the local inventory distinct from signed manifests, locks and executable
// skills. Never follow a source, even a relative path, or import a trust claim.
function normalize(source: unknown, catalog: unknown, entries: unknown, incoming: boolean) {
  if ((source !== "claude" && source !== "codex") || !nameOk(catalog) ||
      !Array.isArray(entries) || !entries.length || entries.length > 500) throw invalid();
  const seen = new Set<string>();
  const plugins = entries.map(entry => {
    const { name, version, source: origin } = object(entry);
    if (!nameOk(name) || seen.has(name)) throw invalid();
    seen.add(name);
    if (incoming) {
      if (source === "codex") {
        const ref = object(origin);
        if (ref.source !== "local" || typeof ref.path !== "string" || !ref.path.startsWith("./")) throw invalid();
      } else if (typeof origin === "string" ? !origin.trim() : typeof object(origin).source !== "string") throw invalid();
    }
    if (version === undefined) return { name };
    if (typeof version !== "string" || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version)) throw invalid();
    return { name, version };
  });
  return { source, catalog, trust: "external-unverified" as const, plugins };
}

export function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function readCatalog(store: string, id: string) {
  if (!/^[a-f0-9]{64}$/.test(id) || !lstatSync(store).isDirectory()) throw invalid();
  const text = projectText(realPath(store), [folder], id + ".json", true);
  if (!text || digest(text) !== id) throw invalid();
  const data = object(JSON.parse(text));
  const inventory = normalize(data.source, data.catalog, data.plugins, false);
  if (JSON.stringify(inventory) !== text) throw invalid();
  return { id, ...inventory };
}

export function importCatalog(root: string, store: string, source: string) {
  if (source !== "claude" && source !== "codex") throw invalid();
  const parts = source === "claude" ? [".claude-plugin"] : [".agents", "plugins"];
  const text = projectText(realPath(root), parts, "marketplace.json");
  if (!text) throw invalid();
  const data = object(JSON.parse(text));
  const inventory = normalize(source, data.name, data.plugins, true);
  const content = JSON.stringify(inventory);
  const id = digest(content);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  if (!lstatSync(store).isDirectory()) throw invalid();
  const dir = join(realPath(store), folder);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw invalid();
  const path = join(dir, id + ".json");
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    // Publish only complete files. A racing or modified snapshot is never replaced.
    const temp = join(dir, "." + randomUUID());
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    try { linkSync(temp, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { unlinkSync(temp); }
  }
  return readCatalog(store, id);
}
