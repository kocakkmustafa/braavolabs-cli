import { z } from "zod";
import { apiFetch } from "./forge/client";
import { isConfigOwnerCurrent, type Config } from "./forge/config";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const floor = z.enum(["BALANCED", "SUPERVISED"]);
const revision = z.union([z.literal("initial"), z.string().uuid()]);
const response = z.object({ tenantId: id, companyId: id, floor: floor.nullable(), revision }).strict();

export async function teamDefaults(cfg: Config, args: string[]) {
  const [tenantId, companyId, action, version, confirm] = args;
  id.parse(tenantId);
  id.parse(companyId);
  const read = action === "show";
  if (read ? args.length !== 3 : args.length !== 5 || confirm !== "--confirm") throw Error();
  const body = read ? undefined : {
    tenantId, revision: revision.parse(version), floor: action === "revoke" ? null : floor.parse(action),
  };
  if (!cfg.token || !isConfigOwnerCurrent(cfg)) throw Error();
  const session = { apiUrl: cfg.apiUrl, token: cfg.token, allowCustomHost: cfg.allowCustomHost };
  const result = response.parse(await apiFetch("/companies/" + companyId + "/team-defaults", {
    cfg: session, method: read ? "GET" : "PUT", body,
  }));
  if (!isConfigOwnerCurrent(cfg) || result.tenantId !== tenantId || result.companyId !== companyId ||
      (body && (result.floor !== body.floor || result.revision === version))) throw Error();
  return result;
}
