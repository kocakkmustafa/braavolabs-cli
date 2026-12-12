import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SESSION_KEYCHAIN_SERVICE } from "../forge/config";
import { getSecretBackend } from "../forge/secret-store";

/**
 * The session as the CLI sees it: config.json plus the tokens held in the
 * keychain. Lock-free and write-free, so tests can inspect state at any point.
 */
export function effectiveConfig(path: string): Record<string, unknown> {
  const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  for (const field of ["token", "refreshToken"]) {
    if (typeof file[field] === "string") continue;
    const v = getSecretBackend().get(SESSION_KEYCHAIN_SERVICE, `${resolve(path)}:${field}`);
    if (v) file[field] = v;
  }
  return file;
}
