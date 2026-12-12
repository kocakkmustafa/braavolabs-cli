/**
 * OS credential store access (macOS Keychain, Windows Credential Manager,
 * Secret Service on Linux) through @napi-rs/keyring. Secrets cross the native
 * API in-process: they are never placed in a child-process argument list, where
 * any local user could read them from the process table.
 *
 * The backend is injectable so tests use an in-memory fake and never touch a
 * real keychain. A backend that cannot load or throws (e.g. headless Linux with
 * no Secret Service) surfaces as an Error; each caller decides its own explicit
 * fallback.
 */
import { createRequire } from "node:module";

export interface SecretBackend {
  /** Returns null when no item exists; throws when the store itself is unusable. */
  get(service: string, account: string): string | null;
  set(service: string, account: string, secret: string): void;
  /** Returns false when there was nothing to delete; throws when the store is unusable. */
  delete(service: string, account: string): boolean;
}

/** Raised when the user opted out with BRAAVO_NO_KEYCHAIN=1 (CI, containers, tests). Not warned about. */
export class KeychainDisabledError extends Error {
  constructor() {
    super("OS keychain disabled by BRAAVO_NO_KEYCHAIN");
    this.name = "KeychainDisabledError";
  }
}

function keyringBackend(): SecretBackend {
  const load = () => {
    if (process.env.BRAAVO_NO_KEYCHAIN === "1") throw new KeychainDisabledError();
    return load2();
  };
  const load2 = () => createRequire(__filename)("@napi-rs/keyring") as typeof import("@napi-rs/keyring");
  return {
    get: (service, account) => new (load().Entry)(service, account).getPassword() ?? null,
    set: (service, account, secret) => new (load().Entry)(service, account).setPassword(secret),
    delete: (service, account) => new (load().Entry)(service, account).deletePassword(),
  };
}

let backend: SecretBackend | undefined;

export function getSecretBackend(): SecretBackend {
  return (backend ??= keyringBackend());
}

/** Test seam. Pass undefined to restore the real OS backend. */
export function setSecretBackend(next: SecretBackend | undefined): void {
  backend = next;
}
