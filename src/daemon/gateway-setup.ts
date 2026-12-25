import type { FetchLike } from "../forge/client";
import { loadConfig, loadConfigStrict, type Config } from "../forge/config";
import { localAddressEnabled } from "../forge/local-access-syntax";
import { t } from "../forge/locale";
import type { SecretBackend } from "../forge/secret-store";
import { apiExecutorRequest, executorKeyStore } from "./executor-key-store";
import { LOCAL_ADDRESS_PORT, LocalAddress } from "./gateway";
import { systemConfirm, type Confirm } from "./gateway-confirm";
import { PersonCheck } from "./gateway-person";
import { AccessStore, accessFile } from "./gateway-store";
import type { ProviderDeps, UsageSink } from "./provider";
import type { RunRegistry } from "./runs";
import { daemonHolds } from "./spend-holds";
import type { DaemonStore } from "./store";
import { accountOf, type UsageLink } from "./usage-outbox";

export interface SetupOptions {
  store: DaemonStore; runs: RunRegistry; keys: ProviderDeps["keys"]; dir: string;
  usageFor(companyId: string): UsageSink | undefined;
  link(companyId: string): UsageLink | null | undefined;
  notify?(title: string, body: string): void;
  onChange?(companyId: string): void;
  log(line: string): void;
  env?: NodeJS.ProcessEnv; load?: () => Config; fetchImpl?: FetchLike; providerFetch?: typeof fetch; confirm?: Confirm; port?: number; backend?: SecretBackend;
}

/** Opens the address, or answers undefined: switched off (nothing is made or opened), or it cannot be opened (the daemon works on). */
export async function openLocalAddress(o: SetupOptions): Promise<LocalAddress | undefined> {
  const env = o.env ?? process.env; const load = o.load ?? (() => loadConfig());
  const strict = o.load ?? (() => loadConfigStrict()); // where "nobody is signed in" would end or loosen something
  if (!localAddressEnabled(env)) return undefined;
  const port = o.port ?? LOCAL_ADDRESS_PORT;
  const linked = (companyId: string) => {
    const account = accountOf(strict()); const to = o.link(companyId);
    return to && account && to.apiUrl === account.apiUrl && to.owner === account.owner ? to.platformCompanyId : undefined;
  };
  let access: AccessStore | undefined;
  try {
    access = new AccessStore(accessFile(o.dir));
    const person = new PersonCheck(strict, { fetchImpl: o.fetchImpl });
    const address = new LocalAddress({
      store: o.store, access, runs: o.runs, person, confirm: o.confirm ?? systemConfirm(), keys: o.keys, account: () => accountOf(load()),
      // The reservation on the platform is part of this feature, not of its own switch: two ways out must not share one budget unseen.
      gateFor: daemonHolds(load, o.link, { env: { ...env, BRAAVO_SPEND_HOLDS: "1" }, ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}) }),
      usageFor: o.usageFor, platformCompany: linked, notify: o.notify, onChange: o.onChange, port,
      ...(o.providerFetch ? { fetchImpl: o.providerFetch } : {}),
      computerId: async () => {
        const cfg = load(); const account = accountOf(cfg);
        // Whether steps may run here is another switch: an installed service does not even know it, the enrolment stands all the same.
        if (!account) return undefined;
        const [tenantId, userId] = account.owner.split(":");
        const own = executorKeyStore({ apiUrl: cfg.apiUrl, actor: { tenantId, userId }, request: apiExecutorRequest(cfg, o.fetchImpl), backend: o.backend }).open();
        if (!own) return undefined;
        // Bound to a computer the platform lists; removing it there then ends the access.
        const listed = await person.listsComputer(own.computerId);
        if (listed === undefined) throw new Error("computers unreadable");
        return listed === true ? own.computerId : undefined;
      },
    });
    await address.listen();
    return address;
  } catch (error) {
    try { access?.close(); } catch { /* it was never open */ }
    o.log((error as { code?: unknown }).code === "EADDRINUSE"
      ? t("The local address for other tools is not open: port {0} is used by another program.", port)
      : t("The local address for other tools is not open: its file or port cannot be used."));
    return undefined;
  }
}
