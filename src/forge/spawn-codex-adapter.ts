/**
 * Codex app-server adapter (MOB-07 b / BRA-231): official thread and Turn ids for a spawned run.
 *
 * `codex app-server` speaks JSON-RPC (one JSON object per line) on stdout. Its server notifications
 * `thread/started` {thread:{id}} and `turn/started` {threadId, turn:{id}} (checked against the schema of
 * codex-cli 0.169.0, `codex app-server generate-json-schema`) and the responses to `thread/start` / `turn/start`
 * carry the OFFICIAL ids. This adapter reads those lines and reports each id once, verbatim, to the run record
 * (`RunTurns.report`), which accepts it only for program `codex` with the documented source.
 *
 * It never invents an id: a line that is not JSON, has another shape, or carries an id outside the accepted
 * character set is ignored (the output still reaches the terminal untouched; the adapter only reads a copy). Only
 * the ids are kept, no text of the conversation. The program's own claim is not proof (see spawn-turns.ts, trust model).
 */
import type { IdSource } from "./spawn-turns";

export interface CodexIdReport { kind: "session" | "turn"; id: string; source: IdSource }

const MAX_LINE = 1024 * 1024; // a longer line is dropped whole, never buffered without bound
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const idOf = (v: unknown): string | null => { const o = obj(v); return o && typeof o.id === "string" && ID.test(o.id) ? o.id : null; };

/** The official ids one JSON-RPC line carries (none for any other line). */
export function codexIdsFromLine(line: string): CodexIdReport[] {
  const t = line.trim();
  if (!t.startsWith("{")) return [];
  let msg: Record<string, unknown> | null;
  try { msg = obj(JSON.parse(t)); } catch { return []; }
  if (!msg) return [];
  const out: CodexIdReport[] = [];
  const thread = (id: string | null) => { if (id) out.push({ kind: "session", id, source: "codex-app-server-thread-id" }); };
  const turn = (id: string | null) => { if (id) out.push({ kind: "turn", id, source: "codex-app-server-turn-id" }); };
  if (typeof msg.method === "string") {
    const p = obj(msg.params);
    if (msg.method === "thread/started" && p) thread(idOf(p.thread));
    else if (msg.method === "turn/started" && p) { if (typeof p.threadId === "string" && ID.test(p.threadId)) thread(p.threadId); turn(idOf(p.turn)); }
  } else if ("result" in msg) {
    const r = obj(msg.result); // responses to thread/start and turn/start; other results have neither field
    if (r) { thread(idOf(r.thread)); turn(idOf(r.turn)); }
  }
  return out;
}

/** Line-buffered reader of the app-server's stdout. `report` receives each id; an error in it never reaches the stream. */
export class CodexAppServerAdapter {
  private buf = "";
  private dropping = false;
  private readonly last: Record<CodexIdReport["kind"], string | undefined> = { session: undefined, turn: undefined };
  constructor(private readonly report: (r: CodexIdReport) => void) {}

  feed(text: string): void {
    this.buf += text;
    for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
      if (this.dropping) { this.dropping = false; continue; } // tail of an oversized line
      this.line(line);
    }
    if (this.buf.length > MAX_LINE) { this.buf = ""; this.dropping = true; }
  }
  private line(line: string) {
    for (const r of codexIdsFromLine(line)) {
      if (this.last[r.kind] === r.id) continue; // the notification and the response carry the same id: report it once
      this.last[r.kind] = r.id;
      try { this.report(r); } catch { /* the program's output is never affected */ }
    }
  }
}
