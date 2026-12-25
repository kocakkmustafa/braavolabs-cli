/**
 * OTO-02: an approval waits until a person decides. A yes opens the card first (`POST /approvals/:id/open`): the server says how it
 * stands now and gives a short window for exactly this yes. On the command line "what stood on the screen" is the value `--seen`
 * carries: it is printed below the card that was read, and without it nothing that waits is approved.
 * A no and an answer to a question never come through here. The web, the phone and the desktop carry the same rules.
 */
import { t } from "./locale";

type Row = Record<string, unknown> & { id: string };
export type Reply = { status: number; body: unknown };
export type Opened = { card: Row; shown: string; changed: boolean; window: string | null; blocked: string | null };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const SHOWN = /^[0-9a-f]{64}$/;

/** A card that waits without an end. The mark is absent on every other card and from an older server. */
export const waits = (row: Row): boolean => row.openEnded === true;

/** The answer of `/open`. Null: not one this version can read. */
export function parseOpened(id: string, body: unknown): Opened | null {
  if (!isObj(body) || !isObj(body.card) || body.card.id !== id || typeof body.changed !== "boolean" || typeof body.shown !== "string" || !SHOWN.test(body.shown)) return null;
  const blocked = body.blocked ?? null;
  if (blocked !== null && (typeof blocked !== "string" || !blocked)) return null;
  return { card: { ...body.card, id, openEnded: true, shown: body.shown }, shown: body.shown, changed: body.changed, blocked,
    window: typeof body.window === "string" && body.window ? body.window : null };
}

/** Null: the server has no such way for this card (older, switched off, another kind), so the decision goes as it always did. */
export async function openCard(id: string, shown: unknown, post: (path: string, body: object) => Promise<Reply>): Promise<Opened | Reply | null> {
  const reply = await post(`/approvals/${encodeURIComponent(id)}/open`, typeof shown === "string" && SHOWN.test(shown) ? { shown } : {});
  if (reply.status === 404) return null;
  return reply.status === 200 ? parseOpened(id, reply.body) ?? { status: 502, body: null } : reply;
}

/** The server closes the card itself: what it asked about is gone. */
const GONE = new Map([
  ["run_over", "The run is over. Nobody needs to decide this any more."],
  ["workspace_gone", "The company is archived. Nobody needs to decide this any more."],
  ["connection_gone", "The connection was deleted. Nobody needs to decide this any more."],
  ["step_gone", "This step is no longer in the plan. Nobody needs to decide this any more."],
  ["takeover_gone", "Taking this over is no longer possible. Nobody needs to decide this any more."],
]);
const STAYS = new Map([
  ["plan_changed", "The plan has changed since this was asked. Only a no is possible now."],
  ["connection_changed", "The connection or its rights have changed since this was asked. Only a no is possible now."],
  ["asks_off", "Requests from outside programs are switched off. Only a no is possible now."],
  ["not_yours", "Only the person this was asked for can say yes. A no is possible."],
]);
export const isGone = (value: string): boolean => GONE.has(value);
export const blockedText = (value: string): string => t(GONE.get(value) ?? STAYS.get(value) ?? "Only a no is possible now.");
/** Why the server closed a card that nobody decided. */
export const goneText = (value: string): string => t(value === "program_deadline" ? "The program has stopped waiting. Nobody needs to decide this any more."
  : GONE.get(value) ?? "What this asked about is gone. Nobody needs to decide this any more.");

/** Answers (409) after which the card is still open and nothing was sent. */
const STILL_OPEN = new Map([
  ["APPROVAL_CHANGED", ["changed", "This has changed. Read it again, then decide. Nothing was sent."]],
  ["APPROVAL_WINDOW_OVER", ["window_over", "Nothing was sent. Read it once more and approve it again."]],
  ["APPROVAL_OPEN_AGAIN", ["open_again", "Nothing was sent. Read it once more and approve it again."]],
  ["RUN_BUDGET_NO_ROOM", ["budget_no_room", "There is no room in the budget for this now. It keeps waiting; raise the limit or try later."]],
  ["RUN_BUDGET_UNREADABLE", ["budget_unreadable", "Nothing was sent. Read it once more and approve it again."]],
]);
export function stillOpen(code: unknown): { reason: string; message: string } | null {
  const found = typeof code === "string" ? STILL_OPEN.get(code) : undefined;
  return found ? { reason: found[0], message: t(found[1]) } : null;
}
