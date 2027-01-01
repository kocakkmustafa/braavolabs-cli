// Why a paused run waits, from its detail (GET /runs/:id). The list and the status alone do not say it.
import { t } from "./locale";
import { seen } from "./outside-ask";

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
/** The server's words on one line; what could repaint the terminal is written out. */
const said = (v: unknown): string => typeof v === "string" ? seen(v.replace(/\s+/g, " ").trim()).slice(0, 160) : "";

/** Null: the run is not paused, or the server names no reason. */
export function pauseReason(run: unknown): string | null {
  const wait = record(run) && run.status === "PAUSED" && record(run.waitingFor) ? run.waitingFor : null;
  if (!wait) return null;
  if (wait.kind === "milestone") {
    const name = said(wait.name);
    return name ? t("Paused: waits for an independent check of a milestone: {0}", name) : t("Paused: waits for an independent check of a milestone.");
  }
  const own = said(wait.text) || said(wait.name) || said(wait.kind);
  return own ? t("Paused. The server gives a reason this version does not know: {0}", own) : null;
}

/** The reasons of the paused rows of a list. A run that cannot be read gets none: the list is still shown. */
export async function pauseReasons<T extends { id?: unknown; status?: unknown }>(rows: readonly T[], read: (id: string) => Promise<unknown>): Promise<Map<T, string>> {
  const found = new Map<T, string>();
  await Promise.all(rows.map(async row => {
    if (row.status !== "PAUSED" || typeof row.id !== "string") return;
    const why = pauseReason(await read(row.id).catch(() => null));
    if (why) found.set(row, why);
  }));
  return found;
}
