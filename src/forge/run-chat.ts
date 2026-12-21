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

export function validDraft(text: string) {
  const content = text.trim();
  return (
    content.length > 0 &&
    content.length <= 4000 &&
    !content.includes("\0") &&
    !SECRET_PATTERNS.some((pattern) => pattern.test(content))
  );
}

export function runChat(runId: string, request: Request) {
  const path = "/runs/" + runId + "/chat";
  async function page(cursor = "") {
    if (!identifier.test(runId)) throw new Error("run");
    const data = (await request(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""))) as {
      messages: (Message & { role: string; mine: boolean })[];
      nextCursor: string | null;
    };
    const messages = data.messages.filter(
      (m) =>
        m.mine === true &&
        m.role === "USER" &&
        typeof m.id === "string" &&
        identifier.test(m.id) &&
        typeof m.content === "string" &&
        Number.isSafeInteger(m.revision) &&
        m.revision > 0 &&
        m.revision < Number.MAX_SAFE_INTEGER,
    );
    return { messages, next: typeof data.nextCursor === "string" ? data.nextCursor : "" };
  }

  async function latest(original: Message) {
    let cursor = "";
    const visited = new Set<string>();
    do {
      visited.add(cursor);
      const result = await page(cursor);
      const match = result.messages.find((m) => m.id === original.id && m.revision > original.revision);
      if (match) return match;
      cursor = result.next;
    } while (cursor && !visited.has(cursor));
    throw new Error("unavailable");
  }

  async function save(original: Awaited<ReturnType<typeof page>>["messages"][number], draft: string) {
    if (
      original.mine !== true ||
      original.role !== "USER" ||
      !identifier.test(runId) ||
      !identifier.test(original.id) ||
      !Number.isSafeInteger(original.revision) ||
      original.revision < 1 ||
      original.revision >= Number.MAX_SAFE_INTEGER ||
      !validDraft(draft)
    )
      throw new Error("invalid");
    const content = draft.trim();
    try {
      const result = (await request(path + "/" + original.id, { content, revision: original.revision })) as {
        messageId: string;
        revision: number;
      };
      if (result.messageId !== original.id || result.revision !== original.revision + 1) throw new Error("receipt");
      return { saved: true as const, message: { ...original, content, revision: result.revision } };
    } catch (error) {
      if ((error as { status?: number })?.status !== 409) throw error;
      try {
        return { saved: false as const, message: await latest(original) };
      } catch {
        return { saved: false as const, message: null };
      }
    }
  }
  return { page, latest, save };
}

export type OwnMessage = Awaited<ReturnType<ReturnType<typeof runChat>["page"]>>["messages"][number];

export function chatLabels(locale: string) {
  return locale === "tr"
    ? {
        open: "Sohbet · Mesajlarım",
        note: "Yalnızca kayıt değişir. İş yeniden çalışmaz. Gizli bilgi yazmayın.",
        empty: "Bu sayfada mesajınız yok.",
        next: "Sonraki",
        save: "Kaydet",
        close: "Kapat",
        cancel: "Vazgeç",
        conflict: "Mesaj değişti. Taslağınızı güncel metinle karşılaştırın.",
        replace: "Güncel metni taslağımla değiştir",
        reload: "Günceli getir",
        failed: "İşlem tamamlanamadı.",
        saved: "Kaydedildi",
        draft: "Taslak",
        invalid: "Gizli bilgi içermeyen 1–4000 karakter girin.",
      }
    : {
        open: "Chat · My messages",
        note: "Transcript only. No rerun. Do not include secrets.",
        empty: "No messages of yours on this page.",
        next: "Next",
        save: "Save",
        close: "Close",
        cancel: "Cancel",
        conflict: "Message changed. Compare your draft with the latest text.",
        replace: "Replace latest with my draft",
        reload: "Reload latest",
        failed: "Could not complete request.",
        saved: "Saved",
        draft: "Draft",
        invalid: "Enter 1–4000 characters without secrets.",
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

  constructor(
    private chat: ReturnType<typeof runChat>,
    readonly labels: ReturnType<typeof chatLabels>,
  ) {}

  select(row?: OwnMessage) {
    if (this.busy) return;
    this.original = row;
    this.conflict = undefined;
    this.draft = row?.content ?? "";
    this.status = "";
  }

  private updateConflict(latest: OwnMessage | null) {
    this.conflict = latest;
    if (latest) this.rows = this.rows.map((row) => (row.id === latest.id ? latest : row));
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
        const base =
          action === "replace"
            ? this.conflict
            : action === "save" && this.conflict === undefined
              ? this.original
              : null;
        if (!base) return;
        if (!validDraft(this.draft)) {
          this.status = this.labels.invalid;
          return;
        }
        const result = await this.chat.save(base, this.draft);
        if (!result.saved) {
          this.original = base;
          this.updateConflict(result.message);
          if (!result.message) this.status = this.labels.failed;
          return;
        }
        this.rows = this.rows.map((row) => (row.id === base.id ? result.message : row));
        this.original = undefined;
        this.conflict = undefined;
        this.draft = "";
        this.status = this.labels.saved;
      }
    } catch {
      this.status = this.labels.failed;
    } finally {
      this.busy = false;
    }
  }
}
