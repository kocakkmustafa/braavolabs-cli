import { z } from "zod";
import { apiFetch, SessionChangedError, type RequestOpts } from "../forge/client";
import { classifyApiHost, isConfigOwnerCurrent } from "../forge/config";
import type { RevocationList } from "./skill-market";

/** Exactly the body of the platform's POST /decisions (skill-install contract). */
export interface InstallTarget {
  operation: "install" | "update" | "recover";
  target: string;
  version: string;
  sha256: string;
  manifestHash: string;
  /** The `permissions:` line of the signed SKILL.md, as the user reviewed it. */
  permissions: string[];
}

/** The signed-in account that asks. `fetchImpl` and `save` are injected in tests. */
export type IssuerSession = Pick<RequestOpts, "cfg" | "fetchImpl" | "save">;

// Only a trusted issuer may supply current policy and a separately approved
// snapshot. It must atomically recheck both and spend the id across processes.
// Never populate from CLI flags, preferences or files.
export interface InstallAuthority {
  current: unknown;
  approval: unknown;
  revocations: RevocationList;
  consume(id: string): Promise<boolean>;
}

const BASE = "/skill-install/v1";
const issued = z.object({
  current: z.record(z.string(), z.unknown()),
  approval: z.record(z.string(), z.unknown()),
  revocations: z.object({
    issuedAt: z.string(), entries: z.array(z.any()), signedList: z.string().min(1), signature: z.string().min(1),
  }),
});
const consumed = z.strictObject({ consumed: z.literal(true) });

/** Stricter than the general credential gate: no loopback, no opted-in custom host, no odd port. */
function officialHost(apiUrl: string): boolean {
  if (classifyApiHost(apiUrl).kind !== "official") return false;
  const url = new URL(apiUrl);
  return !url.port && !url.username && !url.password && !url.search && !url.hash;
}

/**
 * Ask the platform issuer for the current decision and a single-use approval of
 * exactly this target. Undefined without a signed-in session on an official
 * host, and for every answer but 201 (404 while the issuer is off or has no
 * store, 409 refused). Network errors propagate; the caller denies on both.
 * A sign-out or account change by another process stops both requests.
 * Neither request is retried after a network error, so a lost /consume answer
 * never installs.
 */
export async function installAuthority(target: InstallTarget, session?: IssuerSession): Promise<InstallAuthority | undefined> {
  if (!session?.cfg.token || !officialHost(session.cfg.apiUrl)) return undefined;
  const post = async (path: string, body: unknown) => {
    // The user may have signed out in another terminal while this command waited.
    if (!isConfigOwnerCurrent(session.cfg)) throw new SessionChangedError();
    return apiFetch(BASE + path, { ...session, method: "POST", body, raw: true });
  };
  const res = await post("/decisions", target);
  const answer = issued.safeParse(res.body);
  if (res.status !== 201 || !answer.success) return undefined;
  const { current, approval, revocations } = answer.data;
  return {
    current, approval, revocations,
    async consume(id) {
      const spent = await post("/consume", { id, decision: current, signedList: revocations.signedList });
      return spent.status === 200 && consumed.safeParse(spent.body).success;
    },
  };
}
