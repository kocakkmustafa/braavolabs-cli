import { ApiError } from "./client";
import type { Config } from "./config";
import { t } from "./locale";
import { RelayPhones } from "./relay-phones";
import type { SealedTransportOptions } from "./relay-sealed-transport";
import type { SecretBackend } from "./secret-store";

const phonesFile = (configDir: string) => `${configDir}/relay-phones.json`;

/** This computer's enrolled key and the phones the owner allowed for this account. */
async function account(cfg: Config, configDir: string, o: { fetchImpl?: SealedTransportOptions["fetchImpl"]; backend?: SecretBackend } = {}) {
  const { apiExecutorRequest, executorKeyStore, sessionActor } = await import("../daemon/executor-key-store");
  const actor = await sessionActor(cfg, o.fetchImpl);
  const identity = executorKeyStore({ apiUrl: cfg.apiUrl, actor, request: apiExecutorRequest(cfg, o.fetchImpl), backend: o.backend }).open();
  return { identity, phones: new RelayPhones(phonesFile(configDir), JSON.stringify([cfg.apiUrl.replace(/\/+$/, ""), actor.tenantId, actor.userId])) };
}

/**
 * What a sealed session needs (ONY-15). Throws a readable error when it cannot
 * be sealed: the caller must then not start the relay at all.
 */
export async function openSealedRelay(cfg: Config, configDir: string, say: (line: string) => void,
  o: { fetchImpl?: SealedTransportOptions["fetchImpl"]; backend?: SecretBackend } = {}): Promise<SealedTransportOptions> {
  const { identity, phones } = await account(cfg, configDir, o);
  if (!identity) throw new Error(t("A sealed relay needs this computer enrolled first. Run: {0}", "BRAAVO_EXECUTOR=1 braavo executor enroll --yes"));
  say(t("Sealed relay: the server cannot read this session. This computer: {0}", RelayPhones.mark(identity)));
  return {
    cfg, identity, fetchImpl: o.fetchImpl,
    allowed: kid => phones.allowed(kid),
    onOldServer: () => say(t("This server is too old for sealed sessions on a phone. No phone can read this session. Stop and No still work.")),
    onUnknownPhone(peer, live) {
      phones.ask(peer, live); // when the list cannot be written the phone stays out and is told again
      const mark = RelayPhones.mark(peer);
      say(t("A paired phone asks to read this computer's sessions: {0}. Only if the phone shows the same letters, run: {1}", mark, `braavo relay-phones allow ${mark}`));
    },
  };
}

const unreachable = (error: unknown) => error instanceof ApiError
  ? error.status >= 500 || error.status === 408 || error.status === 429
  : error instanceof Error && (error.message === "fetch failed" || error.name === "TimeoutError" || error.name === "RequestTimeoutError" || error.name === "AbortError");

/** For the daemon: a server that does not answer is asked again; any other problem is thrown. Null when `signal` ended the wait. */
export async function openSealedRelayWhenReachable(cfg: Config, configDir: string, say: (line: string) => void, retrying: (delayS: number) => void,
  signal: AbortSignal, o: Parameters<typeof openSealedRelay>[3] & { firstDelayS?: number } = {}): Promise<SealedTransportOptions | null> {
  for (let delayS = o.firstDelayS ?? 30; !signal.aborted; delayS = Math.min(delayS * 2, 300)) {
    try { return await openSealedRelay(cfg, configDir, say, o); } catch (error) { if (!unreachable(error)) throw error; }
    retrying(delayS);
    if (signal.aborted) break;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, delayS * 1000);
      signal.addEventListener("abort", done);
    });
  }
  return null;
}

/** `braavo relay-phones [allow|remove <fingerprint>]`. Returns the exit code. */
export async function relayPhonesCommand(cfg: Config, configDir: string, args: string[], print: (line: string) => void,
  o: { fetchImpl?: SealedTransportOptions["fetchImpl"]; backend?: SecretBackend } = {}): Promise<number> {
  const [action, ...rest] = args;
  const mark = rest.join("").replace(/\s/g, "");
  if (action !== undefined && !((action === "allow" || action === "remove") && /^[0-9A-Fa-f]{20}$/.test(mark))) {
    print(t("Usage: {0}", "braavo relay-phones [allow|remove <fingerprint>]"));
    return 2;
  }
  const { identity, phones } = await account(cfg, configDir, o);
  if (action === "allow" || action === "remove") {
    const done = action === "allow" ? phones.allow(mark) : phones.remove(mark);
    print(!done ? t("No phone with this fingerprint has asked.")
      : action === "allow" ? t("This phone may now read the sealed sessions of this computer.")
        : t("This phone can no longer read the sealed sessions of this computer."));
    return done ? 0 : 1;
  }
  if (identity) print(t("This computer: {0}", RelayPhones.mark(identity)));
  const rows = phones.list();
  if (!rows.length) print(t("No phone has asked to read this computer's sealed sessions."));
  for (const row of rows) print(`${RelayPhones.mark(row)} · ${row.state === "allowed" ? t("may read") : t("asks to read")}`);
  return 0;
}
