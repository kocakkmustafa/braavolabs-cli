import { ApiError, apiFetch, type RawResult } from "./client";
import type { Config } from "./config";
import { dateText, t } from "./locale";
import { emit, requireConfirmation, type Flags } from "./output";
import { sanitize } from "./tui/theme";

// EK1-06: which model each of a person's own connected apps may use.
// Reachable only with BRAAVO_CALLER_IDENTITY=1, inside `braavo media-key`.
export const CALLER_GRANTS_SYNTAX =
  "braavo media-key grants [--json] | grant <applicationId> <FAL|ELEVENLABS|GOOGLE_TTS> <model> [--voice <name>] [--json] | revoke <grantId> --yes [--json]";

const BASE = "/media/caller-grants";

export async function callerGrantsCommand(cfg: Config, args: string[], flags: Flags, usage: (message: string) => never): Promise<void> {
  const [sub, id, providerArg, model] = args;
  const call = (path: string, method = "GET", body?: unknown): Promise<RawResult> => apiFetch(BASE + path, { cfg, method, body, raw: true });
  const failed = (r: RawResult) => new ApiError(r.status, r.body?.error ?? r.body?.message ?? r.statusText);
  const read = async (path: string): Promise<any> => {
    const r = await call(path);
    if (r.status === 404) throw new ApiError(404, t("Model grants are not available on this server."));
    if (r.status !== 200) throw failed(r);
    return r.body;
  };
  // A 404 to a change means an unknown id, or that the server has no grants at all.
  const missing = async (message: string) => { await read("/installations"); return new ApiError(404, message); };

  if (sub === "grants" && args.length === 1) {
    const { installations } = await read("/installations");
    const { grants } = await read("");
    const line = (...parts: unknown[]) => "  " + parts.filter(p => p !== null && p !== undefined && p !== "").map(sanitize).join(" · ");
    const list = (rows: string[]) => rows.length ? rows : [`  ${t("none registered")}`];
    return emit(flags, { installations, grants }, () => [
      `── ${t("connected apps")} ──`,
      ...list(installations.map((i: any) => line(i.applicationId, i.app, i.name, dateText(i.enrolledAt)))),
      `── ${t("model grants")} ──`,
      ...list(grants.map((g: any) => line(g.id, g.applicationId, g.provider, g.model, g.voice, g.userId, dateText(g.grantedAt)))),
    ].join("\n"));
  }
  if (sub === "grant" && args.length === 4) {
    const provider = providerArg.toUpperCase();
    // Google has no model of its own: the voice is the model.
    const voice = flags.voice ?? (provider === "GOOGLE_TTS" ? model : undefined);
    const valid = provider === "FAL" ? voice === undefined
      : provider === "ELEVENLABS" ? typeof voice === "string" : provider === "GOOGLE_TTS" && voice === model;
    if (!valid) usage("usage: " + CALLER_GRANTS_SYNTAX);
    const r = await call("", "POST", { applicationId: id, operation: "media.generate", provider, model, voice });
    if (r.status === 404) throw await missing(t("No connected app of yours has this id: {0}", id));
    if (r.body?.code === "CALLER_GRANT_EXISTS") throw new ApiError(r.status, t("This app may already use this model."));
    if (r.body?.code === "CALLER_GRANT_LIMIT") throw new ApiError(r.status, t("The limit of model grants is reached. Revoke one first."));
    if (r.status !== 201) throw failed(r);
    return emit(flags, r.body, () => t("Granted: {0}", sanitize(r.body?.id)));
  }
  if (sub === "revoke" && args.length === 2) {
    requireConfirmation(flags, `revoke model grant ${id}`);
    const r = await call(`/${encodeURIComponent(id)}`, "DELETE");
    if (r.status === 404) throw await missing(t("No such model grant: {0}", id));
    if (r.status !== 204) throw failed(r);
    return emit(flags, { id, revoked: true }, () => t("Revoked for good: {0}", id));
  }
  usage("usage: " + CALLER_GRANTS_SYNTAX);
}
