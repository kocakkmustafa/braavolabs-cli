import type { SecretBackend } from "../forge/secret-store";

type Op = { op: "get" | "set" | "delete"; service: string; account: string };

/** In-memory SecretBackend for tests; never touches a real OS keychain. */
export function memorySecrets(opts: { broken?: boolean } = {}) {
  const items = new Map<string, string>();
  const log: Op[] = [];
  const k = (s: string, a: string) => `${s}\u0000${a}`;
  const guard = () => {
    if (opts.broken) throw new Error("keychain unavailable");
  };
  const backend: SecretBackend = {
    get: (service, account) => {
      log.push({ op: "get", service, account });
      guard();
      return items.get(k(service, account)) ?? null;
    },
    set: (service, account, v) => {
      log.push({ op: "set", service, account });
      guard();
      items.set(k(service, account), v);
    },
    delete: (service, account) => {
      log.push({ op: "delete", service, account });
      guard();
      return items.delete(k(service, account));
    },
  };
  return { backend, items, log, key: k, values: () => [...items.values()] };
}
