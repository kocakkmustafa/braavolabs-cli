/**
 * OTO-02: an outside program (n8n, Make or any program that signs its requests) asks a person for an approval.
 * Its words are foreign text: every line of them on the screen carries a mark, no sign in them can repaint the terminal,
 * and nobody says yes to an ask that is not here whole. The same rule as on the web, the phone and the desktop.
 */
import { dateText, moneyText, t } from "./locale";
import { waits } from "./approval-open";

type Row = Record<string, unknown> & { id: string };
type Read = (path: string) => Promise<unknown>;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** What this version has words for. A kind it does not know gets no yes; an older server names no kind at all. */
const KNOWN = new Map([["SPEND", "Spend"], ["INPUT", "Question"], ["EXTERNAL_CONTROL", "External control"], ["HANDOFF", "Handoff"],
  ["SANDBOX_ESCAPE", "Outside the sandbox"], ["OUTSIDE_ASK", "An outside program asks for an approval"]]);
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

/** The kind in the person's language; what has no word here is shown as it came. */
const kindText = (row: Row): string => { const key = KNOWN.get(String(row.type)); return key ? t(key) : line(row.type); };

/** Who asks and what. Null for every other approval, and for an ask that did not arrive whole. */
export function outsideAsk(row: Row): { program: string; platform: string; text: string } | null {
  const raw = isOutside(row) ? row.outsideAsk : null;
  if (!isObj(raw)) return null;
  const { program, platform, text } = raw;
  if (typeof program !== "string" || !program.trim() || typeof platform !== "string" || typeof text !== "string" || !text.trim()) return null;
  return { program: line(program), platform: line(PLATFORMS.get(platform) ?? platform), text: seen(text) };
}

const CONTROLS = new Map([["PAUSE", "Pause this automation?"], ["RESUME", "Resume this automation?"], ["RETRY", "Repeat this execution?"], ["STOP", "Stop this execution?"], ["TRIGGER", "Run this automation once?"]]);
/**
 * ENT-10: what the server's line of an n8n or Make control says ("PAUSE N8N · connection · target · run", "PAUSE MAKE
 * webhook id", 'PAUSE MAKE automation "name"'), in the words of the web and the desktop. Null for every other approval, for
 * a line that was cut and for a form that is not known here: then the line itself is shown.
 */
export function externalControl(row: Row): { title: string; target: string } | null {
  if (row.type !== "EXTERNAL_CONTROL" || typeof row.description !== "string" || row.descriptionCut) return null;
  const [, action, platform, rest] = /^([A-Z]+) ([A-Z0-9]+) (.+)$/s.exec(row.description) ?? [];
  const question = CONTROLS.get(action ?? ""), name = PLATFORMS.get(platform ?? "");
  if (!rest || !question || !name) return null;
  const webhook = /^webhook (.+)$/s.exec(rest)?.[1];
  // The run is left out only when it is the run of this very approval; anything else at the end is shown.
  const end = ` · ${row.runId}`, exact = rest.startsWith("· ") && row.runId && rest.endsWith(end) ? rest.slice(2, -end.length) : "";
  const target = (exact.includes(" · ") ? exact : undefined) ?? webhook ?? /^automation (".+")$/s.exec(rest)?.[1];
  return target ? { title: `${t(action === "TRIGGER" && webhook ? "Call this webhook?" : question)} · ${name}`, target } : null;
}

const words = (v: unknown): string | null => typeof v === "string" && v.trim() ? v : null;
const cutBehind = (v: unknown, length: number) => typeof v === "string" && v.length > length && v.endsWith("…");
/** The content of the approval itself. A draft that the server only guesses to belong to it is not. */
const ownContent = (row: Row) => isObj(row.artifact) && !row.artifact.guessed && row.artifact.source !== "draft" ? row.artifact : null;
const escapeTarget = (row: Row): string | null => {
  const s = isObj(row.details) ? row.details.dataTransferStructured : null;
  return isObj(s) && s.kind === "sandbox_escape" ? words(s.target) : null;
};
/** Only the beginning of what would be approved is here. The same rule as on the web, the phone and the desktop. */
function contentCut(row: Row): boolean {
  const own = ownContent(row);
  return !isOutside(row) && (!!row.descriptionCut || (row.type === "SANDBOX_ESCAPE" && !escapeTarget(row)) || cutBehind(row.additionalText, 2_000) ||
    (!!own && (!!own.cut || (!own.shows && (cutBehind(own.body, 8_000) || cutBehind(own.title, 300))))));
}
/** Input fields whose values the server keeps to itself; `more`: how many it does not even name. */
function hiddenFields(row: Row): { names: string[]; more: number } {
  const s = isObj(row.details) ? row.details.dataTransferStructured : null;
  const named = isObj(s) && s.kind === "input_fields" && Array.isArray(s.fields) ? s.fields.filter((f): f is string => typeof f === "string" && !!f) : [];
  const own = ownContent(row), shows = own && Array.isArray(own.shows) ? own.shows.filter((f): f is string => typeof f === "string" && !!f) : [];
  const unlisted = isObj(row.details) && typeof row.details.unlistedFields === "number" ? row.details.unlistedFields : 0;
  return { names: named.filter(f => !shows.includes(f)), more: Math.max(0, unlisted - shows.filter(f => !named.includes(f)).length) };
}

/** Nothing is approved that this version cannot read. A card that waits is shown here, so it must also be here whole. */
export const noYes = (row: Row): boolean => unknownKind(row) || (isOutside(row) && !outsideAsk(row)) || (waits(row) && contentCut(row));

/** Since when a card without an end waits; only the end an outside program set itself is named. Empty for every other card. */
export function waitingLines(row: Row): string[] {
  if (!waits(row)) return [];
  const at = (key: string, v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) ? [t(key, dateText(v))] : [];
  return [...at("Waiting since {0}", row.createdAt), ...(isOutside(row) ? at("The program waits until {0}", row.expiresAt) : [])];
}

/** Why a question that was answered stands here again. Empty for every other card. */
export function againLines(row: Row): string[] {
  const code = words(row.askedAgain);
  if (!code) return [];
  return [code === "approver_right_lost" ? t("This was approved before, but the person, or the device they used, may no longer approve here. Nothing was done, so it is asked again.")
    : t("This is asked again. The server gives a reason this version does not know: {0}", line(code))];
}

/** A card of our own agents: everything a person decides on. Every line that is not ours carries the mark. */
function waitingText(row: Row, width?: number, kind = kindText(row)): string {
  const control = externalControl(row);
  const own = ownContent(row), hidden = hiddenFields(row), tool = isObj(row.metadata) ? words(row.metadata.toolName) : null;
  const amount = row.amountUsd === null || row.amountUsd === undefined ? null : Number(row.amountUsd);
  const said = (v: unknown) => words(v) ? [quoted(seen(v as string), width)] : [];
  const named = (label: string, v: unknown) => words(v) ? [`${label}:`, ...said(v)] : [];
  return [...[control?.title ?? [kind, tool && line(tool)].filter(Boolean).join("  ")].filter(Boolean), ...againLines(row), ...waitingLines(row),
    ...(amount === null ? [] : [t("Amount: {0}", Number.isFinite(amount) ? moneyText(amount) : line(row.amountUsd))]),
    ...(control ? [] : said(row.description)), ...said(own?.title), ...said(own?.body),
    ...named(t("Full target"), control?.target ?? escapeTarget(row)), ...named(t("Text from the agent"), row.additionalText),
    ...(hidden.names.length ? [`${t("Not shown here are the values of these fields:")} ${hidden.names.map(line).join(", ")}`] : []),
    ...(hidden.more ? [t("Further input values that are not shown here: {0}", hidden.more)] : []),
    ...(waits(row) && contentCut(row) ? [t("This text is longer than what is shown here, so it cannot be approved here. You can still reject it and ask for a shorter text.")] : []),
  ].join("\n");
}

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
export function cardText(row: Row, width?: number, kind?: string): string {
  if (!isOutside(row) && !unknownKind(row)) return waitingText(row, width, kind);
  if (!isOutside(row)) return t("This version of braavo does not know this kind of approval, so it cannot be approved here. You can still deny it.");
  const ask = outsideAsk(row);
  const head = [t("An outside program asks for an approval"), t("This is not a step of an agent.")];
  if (!ask) return [...head, t("It did not arrive here who asks or what. So it cannot be approved here. You can still deny it.")].join("\n");
  return [...head, t("Nothing happens here. The program reads your answer and goes on by itself."), ...againLines(row), ...waitingLines(row),
    `${t("Outside program")}: ${ask.program} (${ask.platform})`, `${t("Its own words, not checked")}:`, quoted(ask.text, width)].join("\n");
}

/** The text of the card inside a JSON document: unbroken lines, and the kind as the server names it. */
export const jsonCardText = (row: Row): string => cardText(row, Infinity, line(row.type));

/** One waiting approval in the list. */
export function shownRow(row: Row): Record<string, unknown> {
  const ask = outsideAsk(row);
  const waiting = waits(row) ? { openEnded: true, createdAt: line(row.createdAt), expiresAt: isOutside(row) && typeof row.expiresAt === "string" ? line(row.expiresAt) : null } : {};
  return { id: line(row.id), runId: line(row.runId), type: line(row.type), readable: !noYes(row), ...waiting, ...(words(row.askedAgain) ? { askedAgain: line(row.askedAgain) } : {}),
    ...(isOutside(row) ? ask ? { outsideAsk: ask } : {} : { description: seen(typeof row.description === "string" ? row.description : "") }) };
}
const MAX_LINE = 100;
export function listText(rows: Row[], more: boolean, width?: number): string {
  if (!rows.length) return more ? t("More approvals are waiting than this list shows.") : t("No approvals waiting.");
  return [...rows.map(row => {
    const ask = outsideAsk(row), id = line(row.id), since = [...againLines(row), ...waitingLines(row)].map(said => `\n  ${said}`).join("");
    if (ask) return `${id}  ${t("An outside program asks for an approval")}: ${ask.program} (${ask.platform})${since}\n  ${t("Its own words, not checked")}:\n${quoted(ask.text, width ?? columns(process.stdout, process.stderr))}`;
    if (noYes(row)) return `${id}  ${cardText(row).split("\n").join("\n  ")}`;
    // The title stands alone here, so it names the target: two controls must not read alike.
    // For the same reason the target is not cut; the server bounds it.
    const control = externalControl(row), words = [...line(row.description)];
    if (control) return `${id}  ${control.title} · ${line(control.target)}${since}`;
    return `${id}  ${kindText(row)}  ${words.length > MAX_LINE ? words.slice(0, MAX_LINE - 1).join("") + "…" : words.join("")}${since}`;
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
export async function whyNotWaiting(id: string, read: Read): Promise<"expired" | "closed" | "taken_back" | "already_decided" | "unknown" | `gone:${string}` | null> {
  try {
    let all = true;
    for (const status of ["EXPIRED", "REJECTED", "APPROVED"]) {
      const got = await page(read, status);
      const row = got?.rows.find(r => r.id === id);
      if (status === "REJECTED" && (row?.outsideAsk as { withdrawn?: unknown } | undefined)?.withdrawn === true) return "taken_back";
      if (status === "REJECTED" && row && (row.decidedBy ?? null) === null && words(row.gone)) return `gone:${line(row.gone)}`;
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
