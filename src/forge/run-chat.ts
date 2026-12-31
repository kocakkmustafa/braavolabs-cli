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
const DESCRIBES = /^(?:string|number|integer|int|boolean|varchar|chars?|characters?|bytes?|bits?|digits?|uuid|aes(?:-?\d+)?|rsa(?:-?\d+)?|iso-?\d+|rfc-?\d+|bearer|opaque|oauth2?|jwt|base64(?:url)?|sha-?\d+|hs256|rs256|es256|md5|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|hkdf|hmac|ed25519|hashed|encrypted|encoded|masked|redacted|hidden|required|optional|mandatory|missing|invalid|expired|expires|rotated|refreshed|revoked|stored|unchanged|undefined|unknown|pending|disabled|enabled|supported|unsupported|allowed|forbidden|generated|random|environment|keychain|header|cookie|text|hash|input|field|column|reset|rotation|(?:read|write)-only|(?:short|long)-lived|one-time|single-use|none|null|true|false|same|empty|unset|todo|done|later|placeholder|example|changeme)$/i;
/** And which one it is, for a key, secret or token only: as a password these are words like any other. */
const WHICH_ONE = /^(?:access|refresh|session|personal|temporary|static|public|private|shared|signed)$/i;
/** `256-bit`, `15min`, `8-64`, `>=12`, `100%`: a number, alone or with one of these units, and nothing else. */
const SIZE = /^[<>=≤≥~]{0,2}(\d{1,9})(?:-\d{1,3})?\+?(?:-?(?:bits?|bytes?|[kmg]i?b|k|ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|months?|y|years?|chars?|characters?|letters?|digits?|words?|times|x|%))?$/i;
/** `$NAME`, `$dbPassword`, `{{name}}`, `<name>`, `%NAME%`, `your-key-here`, `***`: a place for a value. */
const STANDS_FOR = /^(?:\{\{[ \w.-]*\}\}$|\$[{(]|\$[A-Z_][A-Z0-9_]*$|\$[A-Za-z_]*(?:[Kk]ey|[Ss]ecret|[Tt]oken|[Pp]assword|[Pp]asswd|[Pp]ass|[Pp]wd)$|[Yy](?:our|OUR)[-_][A-Za-z_-]+$|<[A-Za-z_-]+>?$|\[[A-Za-z_-]+\]?$|%\w+%$|%s$|[*•.xX_-]+$)/;
/** A whole place for a value inside braces: `{name}`, `{ name }`, `{{ vault "db" }}`. In quotes only a whole one counts, not every `{`. A lookup or a call counts with names of letters only. */
const BRACED = /\{\{[^{}]*\}\}|\$?\{[ \t]?(?:[\w.$:-]*|[A-Za-z_]+(?:\??\.[A-Za-z_]+|\(\)|\[(?:'[A-Za-z_]+(?:[.-][A-Za-z_]+)*'|"[A-Za-z_]+(?:[.-][A-Za-z_]+)*")\])*(?:![rsa])?)[ \t]?\}/g;
/**
 * A sign stuck to the outer end of a braced word (`_{word}`) is part of a value. Not so a template sign in front (`$`, `$$`, `#`, `%`),
 * one sentence mark or dots behind, and `/`, which begins a path.
 */
const MARKED = /(?:^|\s)(?!(?:\$\$?|#|%)\{)[-_@:!#$%^&*?~=+.,;]+\{|\}(?!(?:[,;:!?]|\.+)(?:\s|$))[-_@:!#$%^&*?~=+.,;]+(?=\s|$)/;
/** A braced word standing apart, with what is stuck to it (`**{token}**`, `=${password}`), before one sentence mark at most. */
const DRESSED = /(?<=^|\s)(\*\*|[@=])?(?:\$?\{\{[ \t]?([\w.]+)[ \t]?\}\}|\$?\{[ \t]?([\w.]+)[ \t]?\})(\*\*|%)?(?=(?:[,;:!?]|\.+)?(?:\s|$))/g;
/** Bold, `@` or `=` in front and `%` behind leave a place a place only when its word itself names a secret (NAMES_ONE). */
const undressed = (value: string) => value.replace(DRESSED, (all, front = "", double, single, back = "") =>
  ["** **", "@ ", "= ", " %"].includes(front + " " + back) && NAMES_ONE.test(double ?? single) ? " " : all);
/** Nothing but signs: what may stand between such places (`{user}@{host}`). */
const SIGNS = /^[^\p{L}\p{N}]*$/u;
/** The signs that join such a place to what stands beside it, without and with the `/` that also begins a path. */
const JOINED = /^[-_.:@]+|[-_.:@]+$/g, JOINED_OR_WAY = /^[-_.:@/]+|[-_.:@/]+$/g;
/** `clientSecret`, `API_KEY`, `db.password`: ends in such a name itself, so it names where the value stands. */
const NAMES_ONE = /^(?:[A-Za-z_]\w*\??\.)*(?:(?:[A-Za-z_]\w*)?(?:Key|Secret|Token|Password)|(?:[A-Za-z_]\w*_)?(?:key|secret|token|password|KEY|SECRET|TOKEN|PASSWORD))$/;
/** `process.env.DB2`, `req.body.pass`: read from a place that programs read from. */
const READ_FROM = /^(?:(?:process\.env|import\.meta\.env|os\.environ|env|secrets|vault)[.[][\w.[\]-]*|(?:this|self|req|request|res|response|body|config|settings|options|opts|args|params|props|state|ctx|context|input|form|data|session|user)\??\.[A-Za-z_][A-Za-z_.?]*)$/;
/** `/reset`, `./auth/login`, `docs/auth.md`: a way or a file. */
const WAY = /^(?:(?:\.{1,2}|~)?\/[A-Za-z_./-]*|[\w./-]*\.(?:md|txt|tsx?|jsx?|json|ya?ml|toml|env|pem))$/;
/** The name, how it goes on, `:` or `=` or a comparison (before a quoted value also with a type: `password: string = "..."`), the value. */
const NAMED_VALUE = /(api[_-]?key|secret|token|password|passwd)([A-Za-z0-9_-]{0,20})["'*`?!]{0,3}(?:[ \t]?\([^()]{1,40}\))?([ \t]*(?:(?::[ \t]*[\w.<>[\]]{1,40}(?:[ \t]?\|[ \t]?[\w.<>[\]]{1,40}){0,3}|[ \t]string)[ \t]*=[ \t]*(?=["'`“‘])|[=!]==?|:=|=>|[:=])\*{0,2}[ \t]*)(?:"([^"]{1,200})"|'([^']{1,200})'|`([^`]{1,200})`|“([^”]{1,200})”|‘([^’]{1,200})’|(["'`“‘]?)((?:[^\s"'`“”‘’,;}()]|[,;](?=\S)(?![\w-]{1,30}["']?[ \t]{0,5}[:=])){1,200}))/gi;
/** An ending that belongs to the name (`password_staging`, `passwordProd`), and a last word that makes it the name of something else (`password_hash`, `TOKEN_TTL`). */
const NAME_GOES_ON = /^(?:s?$|[_-]|[A-Z0-9])/;
const NAMES_OTHER = /^(?:type|hash|salt|length|len|min|max|count|limit|size|ttl|age|days|hours|minutes|seconds|expiry|expires|expiration|policy|rule|field|name|label|id|url|uri|path|file|format|status|state|strategy|algorithm|rotation|reset|provider|store|manager)$/i;
/** A line of code in which a bare word is the name of something. */
const CODE_LINE = /^\s*(?:(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*[:=]|return\s*[{([]|return\s+[\w.]+\s*[;:=(])/;
const CONDITION = /^\s*(?:\}\s*)?(?:else\s+)?(?:if|while)\s*\([^)]*$/;
/** What may follow a value that stands alone: nothing, a closing sign, a remark, the next setting. */
const STANDS_ALONE = /^\s*(?:$|[)}\]|;]+\s*(?:$|[)}\],;|#])|#|\/\/|\/\*|<!--|--|[-–—]\s|\(|[\w-]{1,30}=(?!=)|[,;|]\s*["']?[\w-]{1,30}["']?\s*[:=])/;

const isPlain = (value: string, name: string, quoted: boolean) => (!quoted && value.startsWith("{")) || value.split(/[,/|+-]/).every(part => DESCRIBES.test(part)) || DESCRIBES.test(value) ||
  (!/^pass/i.test(name) && WHICH_ONE.test(value)) || STANDS_FOR.test(value) || NAMES_ONE.test(value) || READ_FROM.test(value) || WAY.test(value) ||
  // Only digits, or many of them, is how a password may look; for a token it is a limit or a time.
  (SIZE.exec(value)?.[1].length ?? 99) <= (/^pass/i.test(name) ? 3 : /^secret/i.test(name) ? 5 : 9);

/**
 * Is what follows a name such as "password:" a value of its own? Everything is that does not say otherwise (isPlain) and holds digits or
 * signs, or stands alone in its line, its quotes or a setting. A word of letters in the middle of a sentence is not held: nothing tells
 * it from prose. Nor is a value under 4 characters (password) or 6 (key, secret, token), or one that is itself such a name.
 */
const namesValue = (line: string) => [...line.matchAll(NAMED_VALUE)].some(found => {
  const whole = found[0], name = found[1]!, ending = found[2]!, gap = found[3]!;
  const quoted = found.slice(4, 9).find(text => text !== undefined)?.trim(), quote = quoted !== undefined || !!found[9];
  const last = ending.replace(/([a-z])([A-Z])/g, "$1_$2").split(/[_-]/).filter(Boolean).at(-1) ?? "";
  if (!NAME_GOES_ON.test(ending) || NAMES_OTHER.test(last)) return false;
  const value = quoted ?? (quote ? found[10]! : found[10]!.replace(/[.;!?]{1,3}$/, "")).replace(/^\*{1,2}(?=[^*])|\b\*{1,2}$/g, "");
  const rest = quoted === undefined ? value : value.replace(BRACED, " "), cut = rest !== value;
  if (value.length < (/^pass/i.test(name) ? 4 : 6) || STANDS_FOR.test(value) ||
    !(cut && MARKED.test(undressed(value))) && rest.split(/\s+/).every(word => (cut ? [word, word.replace(JOINED, ""), word.replace(JOINED_OR_WAY, "")] : [word])
      .some(part => (cut && SIGNS.test(part)) || isPlain(part, name, quoted !== undefined)))) return false;
  const after = line.slice(found.index! + whole.length, found.index! + whole.length + 60);
  if (!quote && (CODE_LINE.test(line) || CONDITION.test(line.slice(0, found.index)) || (after.startsWith("(") && !/\d/.test(value)))) return false;
  return /[\d@#$%^&*!?~]/.test(value) || quote || gap === "=" || STANDS_ALONE.test(after);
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
