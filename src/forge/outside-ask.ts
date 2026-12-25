/**
 * OTO-02: an outside program (n8n, Make or any program that signs its requests) asks a person for an approval.
 * Its words are foreign text: every line of them on the screen carries a mark, no sign in them can repaint the terminal,
 * and nobody says yes to an ask that is not here whole. The same rule as on the web, the phone and the desktop.
 */
import { t } from "./locale";

type Row = Record<string, unknown> & { id: string };
type Read = (path: string) => Promise<unknown>;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What this version has words for. A kind it does not know gets no yes; an older server names no kind at all. */
const KNOWN = new Set(["SPEND", "INPUT", "EXTERNAL_CONTROL", "HANDOFF", "SANDBOX_ESCAPE", "OUTSIDE_ASK"]);
/** Platform names are not translated. */
const PLATFORMS = new Map([["N8N", "n8n"], ["MAKE", "Make"], ["ZAPIER", "Zapier"], ["GENERIC", "REST"]]);

// Every control, turning, unseen or space-like sign is written out. A line break and the joins of emoji and of scripts stay.
const UNSEEN = /(?!\n| |‌|‍|️)[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}⠀]/gu;
export const seen = (text: string): string =>
  text.replace(UNSEEN, sign => `⟦U+${sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`);
/** A value on one line. */
const line = (value: unknown): string => seen(String(value ?? "").replace(/\s+/g, " ").trim());

const isOutside = (row: Row): boolean => row.type === "OUTSIDE_ASK";
const unknownKind = (row: Row): boolean => row.type !== undefined && row.type !== null && !(typeof row.type === "string" && KNOWN.has(row.type));

/** Who asks and what. Null for every other approval, and for an ask that did not arrive whole. */
export function outsideAsk(row: Row): { program: string; platform: string; text: string } | null {
  const raw = isOutside(row) ? row.outsideAsk : null;
  if (!isObj(raw)) return null;
  const { program, platform, text } = raw;
  if (typeof program !== "string" || !program.trim() || typeof platform !== "string" || typeof text !== "string" || !text.trim()) return null;
  return { program: line(program), platform: line(PLATFORMS.get(platform) ?? platform), text: seen(text) };
}

/** Nothing is approved that this version cannot read. */
export const noYes = (row: Row): boolean => unknownKind(row) || (isOutside(row) && !outsideAsk(row));

/** The room of the screen. A pipe has no width of its own, but the other stream may still be the same screen. */
const columns = (first: NodeJS.WriteStream, second: NodeJS.WriteStream): number =>
  first.columns || second.columns || Number(process.env.COLUMNS) || 80;
/** Cells of one sign, never too few: terminals draw parts of a joined sign apart, and the screen must not break a line itself. */
const cellsOf = (sign: string): number => sign === "\uFE0F" ? 1 /* © and ® with it are drawn two cells wide */ : /\p{Mn}/u.test(sign) ? 0 : sign.codePointAt(0)! >= 0x1100 ? 2 : 1;
const cells = (text: string): number => [...text].reduce((sum, sign) => sum + cellsOf(sign), 0);

/** The foreign text with a mark before every line on the screen, also where the terminal would break a long one. */
export function quoted(text: string, width = columns(process.stderr, process.stdout)): string {
  const room = Math.max(20, width) - 5;
  const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
  return text.split("\n").flatMap(whole => {
    const parts: string[] = [];
    let part = "", used = 0;
    for (const { segment } of graphemes.segment(whole)) {
      for (const piece of cells(segment) > room ? segment : [segment]) {
        const size = cells(piece);
        if (part && used + size > room) { parts.push(part); part = ""; used = 0; }
        part += piece; used += size;
      }
    }
    return [...parts, part].map((piece, i) => `  >${i ? "+" : " "}${piece}`);
  }).join("\n");
}

/** What is shown before a yes. Our own lines first; the foreign text comes last and is marked. */
export function cardText(row: Row, width?: number): string {
  if (!isOutside(row)) return t("This version of braavo does not know this kind of approval, so it cannot be approved here. You can still deny it.");
  const ask = outsideAsk(row);
  const head = [t("An outside program asks for an approval"), t("This is not a step of an agent.")];
  if (!ask) return [...head, t("It did not arrive here who asks or what. So it cannot be approved here. You can still deny it.")].join("\n");
  return [...head, t("Nothing happens here. The program reads your answer and goes on by itself."),
    `${t("Outside program")}: ${ask.program} (${ask.platform})`, `${t("Its own words, not checked")}:`, quoted(ask.text, width)].join("\n");
}

/** One waiting approval in the list. */
export function shownRow(row: Row): Record<string, unknown> {
  const ask = outsideAsk(row);
  return { id: line(row.id), runId: line(row.runId), type: line(row.type), readable: !noYes(row),
    ...(isOutside(row) ? ask ? { outsideAsk: ask } : {} : { description: seen(typeof row.description === "string" ? row.description : "") }) };
}
const MAX_LINE = 100;
export function listText(rows: Row[], more: boolean, width?: number): string {
  if (!rows.length) return more ? t("More approvals are waiting than this list shows.") : t("No approvals waiting.");
  return [...rows.map(row => {
    const ask = outsideAsk(row), id = line(row.id);
    if (ask) return `${id}  ${t("An outside program asks for an approval")}: ${ask.program} (${ask.platform})\n  ${t("Its own words, not checked")}:\n${quoted(ask.text, width ?? columns(process.stdout, process.stderr))}`;
    if (noYes(row)) return `${id}  ${cardText(row).split("\n").join("\n  ")}`;
    const words = [...line(row.description)];
    return `${id}  ${line(row.type)}  ${words.length > MAX_LINE ? words.slice(0, MAX_LINE - 1).join("") + "…" : words.join("")}`;
  }), ...(more ? [t("More approvals are waiting than this list shows.")] : [])].join("\n");
}

const MAX_PAGES = 20;
type Page = { rows: Row[]; next: string | null; whole: boolean };
/** One page. With groupBy=run the next page is named in the body. Null: not an answer this version can read. */
async function page(read: Read, status?: string, cursor?: string): Promise<Page | null> {
  const body = await read(`/approvals?groupBy=run&limit=100${status ? `&status=${status}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  const good = (rows: unknown[]): rows is Row[] => rows.every(r => isObj(r) && typeof r.id === "string");
  // A server without groups answers with the rows alone and does not say in the body whether more follow.
  if (Array.isArray(body)) return good(body) ? { rows: body, next: null, whole: false } : null;
  const groups = isObj(body) ? body.groups : null;
  if (!Array.isArray(groups) || !groups.every(g => isObj(g) && Array.isArray(g.approvals))) return null;
  const rows: unknown[] = groups.flatMap(g => (g.approvals as unknown[]).map(a => isObj(a) ? { runId: g.runId, ...a } : a));
  if (!good(rows)) return null;
  const next = (body as Record<string, unknown>).nextCursor;
  return next === null || next === undefined || typeof next === "string" ? { rows, next: next || null, whole: !next } : null;
}

/** Pages until `enough` or the end. `whole`: the end was reached; `more`: it is known that more follow. Null: an answer this version cannot read. */
async function pages(read: Read, enough: (rows: Row[]) => boolean = () => false): Promise<{ rows: Row[]; whole: boolean; more: boolean } | null> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < MAX_PAGES; n++) {
    const got = await page(read, undefined, cursor);
    if (!got) return null;
    rows.push(...got.rows);
    if (!got.next || enough(got.rows)) return { rows, whole: got.whole, more: !!got.next };
    if (got.next === cursor) break;
    cursor = got.next;
  }
  return { rows, whole: false, more: true };
}

/** The waiting approval with this id. `complete`: the whole list was read, so an id that is missing does not wait. */
export async function findWaiting(id: string, read: Read): Promise<{ row?: Row; complete: boolean; error?: unknown }> {
  try {
    const got = await pages(read, rows => rows.some(r => r.id === id));
    const row = got?.rows.find(r => r.id === id);
    return row ? { row, complete: true } : { complete: got?.whole ?? false };
  } catch (error) { return { complete: false, error }; }
}

/** Why an id that does not wait does not: the words of the server's own conflict, "unknown" when no list has it, null when that is not certain. */
export async function whyNotWaiting(id: string, read: Read): Promise<"expired" | "closed" | "taken_back" | "already_decided" | "unknown" | null> {
  try {
    let all = true;
    for (const status of ["EXPIRED", "REJECTED", "APPROVED"]) {
      const got = await page(read, status);
      const row = got?.rows.find(r => r.id === id);
      if (status === "REJECTED" && (row?.outsideAsk as { withdrawn?: unknown } | undefined)?.withdrawn === true) return "taken_back";
      if (row) return status === "EXPIRED" ? "expired" : status === "REJECTED" && row.decidedBy === null ? "closed" : "already_decided";
      all &&= got?.whole ?? false;
    }
    return all ? "unknown" : null;
  } catch { return null; }
}

export async function listWaiting(read: Read): Promise<{ rows: Row[]; more: boolean }> {
  const got = await pages(read);
  if (!got) throw new Error(t("The waiting approvals could not be read. Nothing was approved."));
  return { rows: got.rows, more: got.more };
}
