import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./config";
import { makeKeyStore, type KeyStoreDeps } from "./keys";

/** What `braavo setup` may say about the stored keys: names only. A key file that cannot be
 * read is named, never counted as empty. */
export function readSetupKeys(deps: Partial<KeyStoreDeps> = {}):
  { names: string[]; unreadable: string[] } | { badFile: string } {
  const mac = (deps.platform ?? process.platform) === "darwin";
  const path = join(deps.dir ?? CONFIG_DIR, mac ? "keys-index.json" : "keys.json");
  try {
    if (existsSync(path)) {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      const sound = mac ? Array.isArray(value) && value.every(v => typeof v === "string")
        : typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(v => typeof v === "string");
      if (!sound) return { badFile: path };
    }
    const entries = makeKeyStore(deps).list();
    // "(missing)": the name is listed, the keychain gives no key for it.
    return {
      names: entries.filter(e => e.masked !== "(missing)").map(e => e.provider),
      unreadable: entries.filter(e => e.masked === "(missing)").map(e => e.provider),
    };
  } catch {
    return { badFile: path };
  }
}
