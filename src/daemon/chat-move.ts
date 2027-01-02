import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_EFFORTS } from "../core/effort";
import { isAIProvider } from "../core/providers";
import { DaemonStore, inspectDatabase, type ConversationRow, type MessageRow } from "./store";

/**
 * The chats of the local database in one file, for a move to a new computer (docs/chat-move.md).
 *
 * One JSON record per line: a head, then each chat followed by its messages, then an end with the counts and the SHA-256 of
 * everything before it, so a file that was cut off or changed is refused as a whole. Only the fields named here are written:
 * no agent, company, memory or settings. Chats that an agent had arrive as ordinary chats, because that agent is not on the
 * new computer. An import only adds: a chat that is there already is never touched.
 */
const FORMAT = "braavo-chats";
const VERSION = 1;
const MAX_LINE = 128 * 1024 * 1024;
const HIDDEN = "[redacted]";

export type MoveProblem = "exists" | "damaged" | "newer" | "database" | "running" | "no-file";
export class ChatMoveError extends Error {
  constructor(readonly problem: MoveProblem, detail: string = problem) { super(detail); }
}
const damaged = (why: string) => new ChatMoveError("damaged", why);

// ─── Keys in the text ────────────────────────────────────────────────────
/** Well-known shapes of keys; the saved keys of this computer are replaced by their exact value before. */
const SHAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]{1,256}:)[^\s@/]{1,512}@/gi, `$1${HIDDEN}@`],
  [/\b(?:sk|csk|xai|pplx)-[A-Za-z0-9_-]{16,}/g, HIDDEN],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, HIDDEN],
  [/\bwhsec_[A-Za-z0-9+/=]{8,}/g, HIDDEN],
  [/\bglpat-[A-Za-z0-9_-]{10,}/g, HIDDEN],
  [/\b(?:npm|gsk|hf|gh[pousr])_[A-Za-z0-9]{20,}/g, HIDDEN],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, HIDDEN],
  [/\b(?:xox[abeprs]|xapp)-[A-Za-z0-9-]{10,}/g, HIDDEN],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, HIDDEN],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, HIDDEN],
  [/\b(Bearer\s{1,8})[A-Za-z0-9._~+/=-]{16,}/gi, `$1${HIDDEN}`],
  // name = value; a name of an environment variable is no value.
  [/((?:api[_-]?key|secret|token|password|passwd)[A-Za-z0-9_-]{0,20}["']?[ \t]{0,8}[:=][ \t]{0,8})(?!\[redacted\]|process\.env\.|\$\{?[A-Z_]+\b)(?:"[^"\n]{8,}"|'[^'\n]{8,}'|[^\s"',}]{8,})/gi, `$1${HIDDEN}`],
];

/** Replaces the given secrets and everything that looks like a key; counts the places. */
export function keyMask(secrets: Iterable<string>) {
  // The longest first: a secret that holds another one goes as a whole.
  const exact = [...new Set([...secrets].map(s => s.trim()))].filter(s => s.length >= 8).sort((a, b) => b.length - a.length);
  const state = { hidden: 0 };
  const mask = (text: string) => {
    for (const secret of exact) {
      const parts = text.split(secret);
      state.hidden += parts.length - 1;
      text = parts.join(HIDDEN);
    }
    for (const [shape, by] of SHAPES) text = text.replace(shape, (...m) => {
      state.hidden++;
      return by.replace("$1", () => m[1] as string);
    });
    return text;
  };
  return { mask, state };
}

// ─── Records ─────────────────────────────────────────────────────────────
interface ChatRecord {
  id: string; title: string; provider: string | null; model: string | null; effort: string | null;
  source: string | null; externalId: string | null; createdAt: string; updatedAt: string;
  summary: string | null; summaryUpto: string | null;
  /** The chat was with an agent, whose name and settings are not in the file. */
  agent: boolean;
}
interface MessageRecord { id: string; role: string; content: string; at: string; stopReason: string | null }

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CHAT_ID = new RegExp(`^cv_${UUID}$`), MESSAGE_ID = new RegExp(`^ms_${UUID}$`);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const isText = (v: unknown): v is string | null => v === null || typeof v === "string";

/** Only known fields go on, each checked; a provider or effort this version does not know is left empty. */
function chatOf(v: any): ChatRecord {
  if (!v || typeof v !== "object" || typeof v.id !== "string" || !CHAT_ID.test(v.id) || typeof v.title !== "string" || ![v.provider, v.model, v.effort, v.source,
    v.externalId, v.summary, v.summaryUpto].every(isText) || !isTime(v.createdAt) || !isTime(v.updatedAt) || typeof v.agent !== "boolean" ||
    (v.source === null) !== (v.externalId === null) || (v.summary === null) !== (v.summaryUpto === null)) throw damaged("chat");
  return {
    id: v.id, title: v.title, provider: isAIProvider(v.provider) ? v.provider : null, model: v.model,
    effort: (AGENT_EFFORTS as readonly unknown[]).includes(v.effort) ? v.effort : null, source: v.source, externalId: v.externalId,
    createdAt: v.createdAt, updatedAt: v.updatedAt, summary: v.summary, summaryUpto: v.summaryUpto, agent: v.agent,
  };
}
function messageOf(v: any): MessageRecord {
  if (!v || typeof v !== "object" || typeof v.id !== "string" || !MESSAGE_ID.test(v.id) || (v.role !== "user" && v.role !== "assistant") ||
    typeof v.content !== "string" || !isTime(v.at) || !isText(v.stopReason)) throw damaged("message");
  return { id: v.id, role: v.role, content: v.content, at: v.at, stopReason: v.stopReason };
}

// ─── Export ──────────────────────────────────────────────────────────────
export interface ExportResult { chats: number; messages: number; hidden: number }

/** Writes every chat of the database into a new file. The database is only read; a file that exists is never written over. */
export function exportChats(dbPath: string, file: string, secrets: Iterable<string>, now = () => new Date().toISOString()): ExportResult {
  const found = inspectDatabase(dbPath);
  if (found.state === "none") return { chats: 0, messages: 0, hidden: 0 };
  if (found.state !== "current") throw new ChatMoveError("database");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const { mask, state } = keyMask(secrets);
  let out: number | undefined;
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN"); // one moment of the database, also while the daemon writes on
    const result = { chats: 0, messages: 0, hidden: 0 };
    if (!db.prepare("SELECT 1 FROM conversation LIMIT 1").get()) return result;
    try { out = openSync(file, "wx", 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new ChatMoveError("exists");
      throw error;
    }
    const sum = createHash("sha256");
    const write = (record: unknown, last = false) => {
      const line = Buffer.from(`${JSON.stringify(record)}\n`);
      if (!last) sum.update(line);
      for (let at = 0; at < line.length;) at += writeSync(out!, line, at);
    };
    write({ format: FORMAT, version: VERSION, createdAt: now() });
    const messages = db.prepare("SELECT * FROM message WHERE conversation_id = ? ORDER BY at, rowid");
    const inChat = db.prepare("SELECT 1 FROM message WHERE id = ? AND conversation_id = ?");
    for (const c of db.prepare("SELECT * FROM conversation ORDER BY created_at, rowid").iterate() as Iterable<unknown> as Iterable<ConversationRow>) {
      // Where a chat came from counts only with its name there. Without one it says which device goes on with it, and that is this computer's.
      const from = c.source !== null && c.external_id !== null && mask(c.external_id) === c.external_id;
      const folded = c.summary !== null && c.summary_upto !== null && !!inChat.get(c.summary_upto, c.id);
      const chat: ChatRecord = {
        id: c.id, title: mask(c.title), provider: c.provider, model: c.model === null ? null : mask(c.model), effort: c.effort,
        source: from ? c.source : null, externalId: from ? c.external_id : null, createdAt: c.created_at, updatedAt: c.updated_at,
        summary: folded ? mask(c.summary!) : null, summaryUpto: folded ? c.summary_upto : null, agent: c.agent_id !== null || c.company_id !== null,
      };
      write({ chat });
      result.chats++;
      for (const m of messages.iterate(c.id) as Iterable<unknown> as Iterable<MessageRow>) {
        const message: MessageRecord = { id: m.id, role: m.role, content: mask(m.content), at: m.at, stopReason: m.stop_reason };
        write({ message });
        result.messages++;
      }
    }
    write({ end: { chats: result.chats, messages: result.messages, sha256: sum.digest("hex") } }, true);
    fsyncSync(out);
    closeSync(out);
    // The other computer may be the only one left: what was written is read back before anybody relies on it.
    readMove(file);
    out = undefined;
    return { ...result, hidden: state.hidden };
  } catch (error) {
    if (out !== undefined) {
      try { closeSync(out); } catch { /* closed already */ }
      rmSync(file, { force: true }); // only ever the file made here
    }
    throw error;
  } finally { db.close(); }
}

// ─── Import ──────────────────────────────────────────────────────────────
/** The lines of a file as bytes. A line ends at a line feed only: chats hold other characters that count as line ends elsewhere. */
function* linesOf(fd: number): Generator<Buffer> {
  const chunk = Buffer.allocUnsafe(1 << 16);
  let parts: Buffer[] = [], held = 0;
  for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) {
    let from = 0;
    for (let end = chunk.indexOf(10); end >= 0 && end < n; end = chunk.indexOf(10, from)) {
      yield Buffer.concat([...parts, chunk.subarray(from, end + 1)]);
      parts = []; held = 0; from = end + 1;
    }
    if (from < n) { parts.push(Buffer.from(chunk.subarray(from, n))); held += n - from; }
    if (held > MAX_LINE) throw damaged("line too long");
  }
  if (held) throw damaged("no line end");
}

export interface MoveReport {
  chats: number; messages: number;
  /** Chats that are here already, and how many of those lack messages the file has. */
  here: number; differ: number;
  missing: number; missingMessages: number; missingWithAgent: number;
  sha256: string;
}

/** Reads and checks the whole file, compares it with `db`, and with `add` also adds the chats that are missing. */
export function readMove(file: string, db?: DatabaseSync, add = false): MoveReport {
  let fd: number;
  try { fd = openSync(file, "r"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ChatMoveError("no-file");
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw damaged("no file");
    const report: MoveReport = { chats: 0, messages: 0, here: 0, differ: 0, missing: 0, missingMessages: 0, missingWithAgent: 0, sha256: "" };
    const sum = createHash("sha256");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const chatHere = db?.prepare("SELECT 1 FROM conversation WHERE id = ? OR (source = ? AND external_id = ?)");
    const messageChat = db?.prepare("SELECT conversation_id AS chat FROM message WHERE id = ?");
    const addChat = add ? db!.prepare(`INSERT INTO conversation(id, title, provider, model, effort, source, external_id, summary, summary_upto, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`) : undefined;
    const addMessage = add ? db!.prepare("INSERT INTO message(id, conversation_id, role, content, at, stop_reason) VALUES (?, ?, ?, ?, ?, ?)") : undefined;
    const ids = new Set<string>();
    const once = (id: string) => { if (ids.has(id)) throw damaged("twice"); ids.add(id); };
    let head = false, ended = false;
    let now: { chat: ChatRecord; here: boolean; differs: boolean; summaryEnd: boolean } | undefined;
    const closeChat = () => {
      if (!now) return;
      if (!now.summaryEnd) throw damaged("summary");
      if (now.differs) report.differ++;
    };
    for (const line of linesOf(fd)) {
      if (ended) throw damaged("text after the end");
      let record: any;
      try { record = JSON.parse(text.decode(line)); } catch { throw damaged("line"); }
      if (!record || typeof record !== "object") throw damaged("line");
      if (!head) {
        if (record.format !== FORMAT || !Number.isSafeInteger(record.version) || record.version < 1) throw damaged("head");
        if (record.version > VERSION) throw new ChatMoveError("newer");
        head = true;
      } else if (record.chat) {
        closeChat();
        const chat = chatOf(record.chat);
        once(chat.id);
        if (chat.externalId !== null) once(JSON.stringify([chat.source, chat.externalId]));
        const here = !!chatHere?.get(chat.id, chat.source, chat.externalId);
        now = { chat, here, differs: false, summaryEnd: chat.summaryUpto === null };
        report.chats++;
        if (here) report.here++;
        else {
          report.missing++;
          if (chat.agent) report.missingWithAgent++;
          addChat?.run(chat.id, chat.title, chat.provider, chat.model, chat.effort, chat.source, chat.externalId, chat.summary, chat.summaryUpto, chat.createdAt, chat.updatedAt);
        }
      } else if (record.message) {
        if (!now) throw damaged("message without a chat");
        const m = messageOf(record.message);
        once(m.id);
        if (m.id === now.chat.summaryUpto) now.summaryEnd = true;
        report.messages++;
        const there = messageChat?.get(m.id) as { chat: string } | undefined;
        if (now.here) { if (!there) now.differs = true; }
        else {
          if (there) throw damaged("message of another chat");
          report.missingMessages++;
          addMessage?.run(m.id, now.chat.id, m.role, m.content, m.at, m.stopReason);
        }
      } else if (record.end) {
        closeChat();
        report.sha256 = sum.digest("hex");
        if (record.end.sha256 !== report.sha256 || record.end.chats !== report.chats || record.end.messages !== report.messages) throw damaged("end");
        ended = true;
        continue;
      } else throw damaged("line");
      sum.update(line);
    }
    if (!ended) throw damaged("cut off");
    return report;
  } finally { closeSync(fd); }
}

/** What an import would do. Changes nothing, and makes no database where there is none. */
export function checkMove(dbPath: string, file: string): MoveReport {
  const found = inspectDatabase(dbPath);
  if (found.state === "none") return readMove(file);
  if (found.state !== "current") throw new ChatMoveError("database");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return readMove(file, db); } finally { db.close(); }
}

/**
 * Adds the missing chats, all or none. `checked` is the report the person said yes to: another file under the same name is refused.
 * The daemon must not run: it could not save an answer while a long import holds the database.
 */
export function importChats(dbPath: string, file: string, checked: MoveReport, running: () => boolean): MoveReport {
  if (running()) throw new ChatMoveError("running");
  if (!existsSync(dbPath)) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const before = process.umask(0o077); // like the daemon: the database and its side files are the owner's only
  try {
    const store = new DaemonStore(dbPath);
    try {
      store.db.exec("BEGIN IMMEDIATE");
      try {
        if (running()) throw new ChatMoveError("running");
        const done = readMove(file, store.db, true);
        if (done.sha256 !== checked.sha256) throw damaged("another file");
        store.db.exec("COMMIT");
        return done;
      } catch (error) {
        if (store.db.isTransaction) store.db.exec("ROLLBACK");
        throw error;
      }
    } finally { store.close(); }
  } finally { process.umask(before); }
}
