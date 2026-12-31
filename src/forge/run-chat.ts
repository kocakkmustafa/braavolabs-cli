type Message = { id: string; content: string; revision: number };
type Request = (path: string, edit?: { content: string; revision: number }) => Promise<unknown>;
const identifier = /^[a-zA-Z0-9_-]+$/;

// Mirror the run chat rejection rules before sending a draft off device.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\b(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bwhsec_[A-Za-z0-9]{8,}/,
  /\bglpat-[A-Za-z0-9_-]{10,}/,
  /\bnpm_[A-Za-z0-9]{20,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i,
  /(?:^|[^A-Za-z0-9])["']?[A-Za-z0-9_-]{0,40}(?:api[_-]?key|secret|token|password|passwd)[A-Za-z0-9_-]{0,20}["']?\s*[:=]\s*["']?[^\s"',}]{8,}/i,
];

export const containsLikelySecret = (text: string) => SECRET_PATTERNS.some(pattern => pattern.test(text));

/** Words that describe a password or token in a plan ("Token: opaque") and are none. */
const DESCRIBES = /^(?:string|number|boolean|varchar|bearer|opaque|oauth2?|base64(?:url)?|sha-?\d+|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|ed25519|hashed|encrypted|encoded|masked|redacted|hidden|required|optional|mandatory|missing|invalid|expired|expires|rotated|refreshed|revoked|stored|unchanged|undefined|unknown|pending|disabled|enabled|supported|unsupported|allowed|forbidden|generated|random|environment|keychain|header|cookie|text|hash|none|null|true|false|same|empty|unset|todo|done|later|placeholder|example|changeme)$/i;
/** `$NAME`, `{{name}}`, `<name>`, `%NAME%`, `***`: a place for a value; `256-bit`: a size. */
const STANDS_FOR = /^(?:[${<[%]|[*•.x_-]+$|\d+[-a-z%]*$)/i;
/** `db.password`, `/reset`, `clientSecret`, `API_KEY`: a name in code. */
const NAMES_CODE = /^[A-Za-z_-]*[./\\[\]][A-Za-z_./\\[\]-]*$|(?:^|[a-z])(?:Key|Secret|Token|Password)$|(?:^|_)(?:key|secret|token|password|KEY|SECRET|TOKEN|PASSWORD)$/;
const NAMED_VALUE = /(api[_-]?key|secret|token|password|passwd)([A-Za-z0-9_-]{0,20})["'*]{0,3}([ \t]*[:=]\*{0,2}[ \t]*)(["'`]?)([^\s"'`,}()]{1,200})["'`]?/gi;
/** An ending that belongs to the name (`password_staging`, `passwordProd`), and one that makes it the name of something else (`password_hash`, `TOKEN_TTL`). */
const NAME_GOES_ON = /^(?:s?$|[_-]|[A-Z0-9])/;
const NAMES_OTHER = /(?:type|hash|salt|length|len|min|max|count|limit|size|ttl|age|days|hours|minutes|seconds|expiry|expires|expiration|policy|rule|field|name|label|id|url|uri|path|file|format|status|state|strategy|algorithm|rotation|reset|provider|store|manager)$/i;

/**
 * Is what follows a name such as "password:" a value of its own? It is when it holds digits or signs, or stands alone in its line, its
 * quotes or a setting, or before a remark or the next setting. A word of letters in the middle of a sentence is not: nothing tells it from prose.
 */
const namesValue = (line: string) => [...line.matchAll(NAMED_VALUE)].some(found => {
  const [whole, name, ending, gap, quote, raw] = found as unknown as [string, string, string, string, string, string];
  if (!NAME_GOES_ON.test(ending) || NAMES_OTHER.test(ending)) return false;
  const value = (quote ? raw : raw.replace(/[.;!?]{1,3}$/, "")).replace(/^\*{1,2}(?=[^*])|\b\*{1,2}$/g, "");
  if (/^\d{4,}$/.test(value)) return /^pass/i.test(name);
  if (value.length < (/^pass/i.test(name) ? 4 : 6) || DESCRIBES.test(value) || STANDS_FOR.test(value) || NAMES_CODE.test(value)) return false;
  const after = line.slice(found.index! + whole.length, found.index! + whole.length + 60);
  if (!quote && (/^\s*(?:(?:export\s+)?(?:const|let|var)\s|return\b|if\s*\()/.test(line) || after.startsWith("("))) return false; // code
  if (/[\d@#$%^&*!?~]/.test(value) || quote || gap === "=") return true;
  return !/;\s*$/.test(line) && /^\s*(?:$|#|\/\/|--|\(|[,;|]\s*["']?[\w-]{1,30}["']?\s*[:=])/.test(after);
});

/** For a plan or spec, which often speaks of passwords and tokens: real key formats, and a named value only when it looks like one. */
export const draftHoldsSecret = (text: string) => SECRET_PATTERNS.slice(0, -1).some(pattern => pattern.test(text)) ||
  /(?:api[_-]?key|secret|token|password|passwd)[A-Za-z0-9_-]{0,20}["']?[ \t]*[:=][ \t]*["']?(?=[^\s"',}]*[0-9])(?=[^\s"',}]*[A-Za-z])[^\s"',}()]{10,}/i.test(text) ||
  text.split(/\r?\n/).some(namesValue);

export function validDraft(text: string) {
  const content = text.trim();
  return content.length > 0 && content.length <= 4000 && !content.includes("\0") && !containsLikelySecret(content);
}

export function runChat(runId: string, request: Request) {
  const path = "/runs/" + runId + "/chat";
  async function page(cursor = "") {
    if (!identifier.test(runId)) throw new Error("run");
    const data = await request(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : "")) as
      { messages: (Message & { role: string; mine: boolean })[]; nextCursor: string | null };
    const messages = data.messages.filter(m => m.mine === true && m.role === "USER" &&
      typeof m.id === "string" && identifier.test(m.id) && typeof m.content === "string" &&
      Number.isSafeInteger(m.revision) && m.revision > 0 && m.revision < Number.MAX_SAFE_INTEGER);
    return { messages, next: typeof data.nextCursor === "string" ? data.nextCursor : "" };
  }

  async function latest(original: Message) {
    let cursor = "";
    const visited = new Set<string>();
    do {
      visited.add(cursor);
      const result = await page(cursor);
      const match = result.messages.find(m => m.id === original.id && m.revision > original.revision);
      if (match) return match;
      cursor = result.next;
    } while (cursor && !visited.has(cursor));
    throw new Error("unavailable");
  }

  async function save(original: Awaited<ReturnType<typeof page>>["messages"][number], draft: string) {
    if (original.mine !== true || original.role !== "USER" || !identifier.test(runId) ||
      !identifier.test(original.id) || !Number.isSafeInteger(original.revision) ||
      original.revision < 1 || original.revision >= Number.MAX_SAFE_INTEGER || !validDraft(draft)) throw new Error("invalid");
    const content = draft.trim();
    try {
      const result = await request(path + "/" + original.id, { content, revision: original.revision }) as
        { messageId: string; revision: number };
      if (result.messageId !== original.id || result.revision !== original.revision + 1) throw new Error("receipt");
      return { saved: true as const, message: { ...original, content, revision: result.revision } };
    } catch (error) {
      if ((error as { status?: number })?.status !== 409) throw error;
      try { return { saved: false as const, message: await latest(original) }; }
      catch { return { saved: false as const, message: null }; }
    }
  }
  return { page, latest, save };
}

export type OwnMessage = Awaited<ReturnType<ReturnType<typeof runChat>["page"]>>["messages"][number];

export function chatLabels(locale: string) {
  return locale === "tr" ? {
    open: "Sohbet · Mesajlarım", note: "Yalnızca kayıt değişir. İş yeniden çalışmaz. Gizli bilgi yazmayın.",
    empty: "Bu sayfada mesajınız yok.", next: "Sonraki", save: "Kaydet", close: "Kapat", cancel: "Vazgeç",
    conflict: "Mesaj değişti. Taslağınızı güncel metinle karşılaştırın.", replace: "Güncel metni taslağımla değiştir",
    reload: "Günceli getir", failed: "İşlem tamamlanamadı.", saved: "Kaydedildi", draft: "Taslak", invalid: "Gizli bilgi içermeyen 1–4000 karakter girin."
  } : {
    open: "Chat · My messages", note: "Transcript only. No rerun. Do not include secrets.",
    empty: "No messages of yours on this page.", next: "Next", save: "Save", close: "Close", cancel: "Cancel",
    conflict: "Message changed. Compare your draft with the latest text.", replace: "Replace latest with my draft",
    reload: "Reload latest", failed: "Could not complete request.", saved: "Saved", draft: "Draft", invalid: "Enter 1–4000 characters without secrets."
  };
}

export class ChatEditor {
  rows: OwnMessage[] = [];
  next = "";
  original?: OwnMessage;
  conflict?: OwnMessage | null;
  busy = false;
  status = "";
  draft = "";

  constructor(private chat: ReturnType<typeof runChat>, readonly labels: ReturnType<typeof chatLabels>) {}

  select(row?: OwnMessage) {
    if (this.busy) return;
    this.original = row;
    this.conflict = undefined;
    this.draft = row?.content ?? "";
    this.status = "";
  }

  private updateConflict(latest: OwnMessage | null) {
    this.conflict = latest;
    if (latest) this.rows = this.rows.map(row => row.id === latest.id ? latest : row);
  }

  async act(action: "page" | "reload" | "save" | "replace", shown?: OwnMessage | null) {
    if (this.busy || (action === "replace" && shown !== this.conflict)) return;
    this.busy = true;
    this.status = "";
    try {
      if (!this.original) {
        if (action !== "page") return;
        const page = await this.chat.page(this.next);
        this.rows = page.messages;
        this.next = page.next;
      } else if (action === "reload") {
        this.updateConflict(await this.chat.latest(this.original));
      } else {
        const base = action === "replace" ? this.conflict : action === "save" && this.conflict === undefined ? this.original : null;
        if (!base) return;
        if (!validDraft(this.draft)) { this.status = this.labels.invalid; return; }
        const result = await this.chat.save(base, this.draft);
        if (!result.saved) {
          this.original = base;
          this.updateConflict(result.message);
          if (!result.message) this.status = this.labels.failed;
          return;
        }
        this.rows = this.rows.map(row => row.id === base.id ? result.message : row);
        this.original = undefined;
        this.conflict = undefined;
        this.draft = "";
        this.status = this.labels.saved;
      }
    } catch { this.status = this.labels.failed; }
    finally { this.busy = false; }
  }
}
