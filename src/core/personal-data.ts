/**
 * EK1-06: finds personal data in free text, for text that goes to a model without the server (model-text.ts).
 * MIRROR of the platform's detector (packages/api/src/lib/personal-data.ts at 0939e6f4), byte-identical in the command line
 * (src/core/personal-data.ts) and the desktop app (src/personal-data.ts). Change it on the platform first, then in both.
 * Only here: the tag is chance and not a hash of the text; `tagged`; a mark without a tag counts only exactly as it was given out;
 * no hasPersonalData; the switch is in model-text.ts.
 *
 * Found by shape: e-mail addresses, phone numbers, IBANs, payment cards, Turkish identity numbers. The mark table lives in
 * the memory of one request; it is never stored or logged. What it does not find: docs/model-text-masking.md.
 *
 * A mark must stand for the WHOLE value and nothing else: a model that writes to a cut or a longer address writes to somebody
 * else. So where the end of a value is not certain it is left alone, and the document says so.
 */
export type PersonalKind = "EMAIL" | "PHONE" | "IBAN" | "CARD" | "ID";
interface Found { start: number; end: number; kind: PersonalKind }

/**
 * Whether an escape of JSON text ends right before `at`: "\nada@…" is a line break and an address, not "nada@…". Text inside
 * text has more backslashes; the last one decides for all of them.
 */
const afterEscape = (text: string, at: number) => /\\(?:[nrt"/]|u[0-9a-fA-F]{4})$/.test(text.slice(Math.max(0, at - 6), at));
const WORD = /[\p{L}\p{M}\p{N}_]/u;
/** The character before `at`; none when an escape ends there. */
const before = (text: string, at: number) => (at > 0 && !afterEscape(text, at) ? text[at - 1]! : "");

// Every repetition is bounded, so a scan stays linear in the length of the text.
const EMAIL = /[\p{L}\p{N}_][\p{L}\p{M}\p{N}._+-]{0,63}@(?:[\p{L}\p{N}][\p{L}\p{M}\p{N}-]{0,62}\.){1,8}(?:xn--[A-Za-z0-9-]{2,59}|\p{L}[\p{L}\p{M}]{1,23})(?![\p{L}\p{M}\p{N}]|-+[\p{L}\p{N}]|\.[\p{L}\p{N}])/gu;
const FILE = /\.(?:png|jpe?g|gif|webp|svg|js|css|html?|json|pdf)$/i;

function emails(text: string, found: Found[]) {
  if (!text.includes("@")) return;
  for (const m of text.matchAll(EMAIL)) {
    const end = m.index + m[0].length;
    let start = m.index;
    if (text[start - 1] === "\\") start += /^(?:[nrt]|u[0-9a-fA-F]{4})?/.exec(m[0])![0].length;
    if (text[start] === "_" && text[end] === "_") start++; // _ada@…_ in Markdown
    const value = text.slice(start, end);
    if (!/^[\p{L}\p{N}_]/u.test(value) || /^git@/i.test(value) || FILE.test(value)) continue;
    // o'brien@, a&b@, %20ada@ or a name longer than any address: it began earlier.
    const last = before(text, start);
    if (last === "%" || (last !== "_" && WORD.test(last)) || (/['’&.+-]/.test(last) && WORD.test(text[start - 2] ?? "")) ||
        /&(?:amp|apos|#\d+);$/.test(text.slice(Math.max(0, start - 8), start))) continue;
    found.push({ start, end, kind: "EMAIL" });
  }
}

/** Length of an IBAN by country (ISO 13616 registry). */
const IBAN_LENGTH: Readonly<Record<string, number>> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, BY: 28, CH: 21, CR: 22, CY: 28, CZ: 24, DE: 22, DK: 18,
  DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23,
  IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, LY: 25, MC: 27, MD: 24, ME: 22, MK: 19,
  MR: 27, MT: 31, MU: 30, NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19, SK: 24,
  SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

/** Where the IBAN that starts at `start` ends, or -1. Single spaces between its parts are allowed. */
function ibanEnd(text: string, start: number): number {
  const length = IBAN_LENGTH[text.slice(start, start + 2).toUpperCase()];
  if (!length) return -1;
  let compact = "";
  let at = start;
  for (; compact.length < length; at++) {
    const char = text[at];
    if (char !== undefined && /[A-Za-z0-9]/.test(char)) compact += char.toUpperCase();
    else if (char !== " " || text[at - 1] === " ") return -1;
  }
  if (at < text.length && WORD.test(text[at]!)) return -1;
  let rest = 0;
  for (const char of compact.slice(4) + compact.slice(0, 4)) {
    const value = parseInt(char, 36);
    rest = (rest * (value > 9 ? 100 : 10) + value) % 97;
  }
  return rest === 1 ? at : -1;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2) n = n > 4 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

/** The two check digits of a Turkish identity number. */
function turkishId(digits: string): boolean {
  const d = [...digits].map(Number) as number[];
  const odd = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const even = d[1]! + d[3]! + d[5]! + d[7]!;
  return (((odd * 7 - even) % 10) + 10) % 10 === d[9] && d.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === d[10];
}

/** Digits after the country code where that is always the same count: only there the end of a number in groups is certain. */
const NATIONAL: Readonly<Record<string, number>> = {
  1: 10, 7: 10, 30: 10, 31: 9, 33: 9, 34: 9, 40: 9, 41: 9, 44: 10, 45: 8, 47: 8, 48: 9, 52: 10, 61: 9, 90: 10, 91: 10, 351: 9, 380: 9, 420: 9, 421: 9, 966: 9,
};
/** The other countries: code, at most one short area code, one block, and nothing behind it that could belong to it. */
const OTHER_COUNTRY = /^\(?(?:\+|00)[1-9]\d{0,2}\)?[ -]?(?:\(?\d{1,5}\)?[ \-/]?)?\d{4,10}(?![ ().\-/ ]{0,3}\d)/;

/** Length of the international number at the start of `text`, or 0. */
function international(text: string): number {
  const ends: number[] = [];
  let digits = "";
  let gap = 0;
  for (let at = /^\(?(?:\+|00)/.exec(text)![0].length; at < text.length && digits.length < 15; at++) {
    const char = text[at]!;
    if (/\d/.test(char)) { digits += char; ends.push(at + 1); gap = 0; } else if (++gap > 3 || !/[ ().\-/ ]/.test(char)) break;
  }
  for (const size of [3, 2, 1]) {
    const national = NATIONAL[digits.slice(0, size)];
    if (!national) continue;
    const need = size + national + (digits[size] === "0" ? 1 : 0); // +44 (0)20 …
    const end = ends[need - 1];
    return end && !/\d/.test(text[end] ?? "") ? end : 0;
  }
  const other = OTHER_COUNTRY.exec(text)?.[0] ?? "";
  const count = other.replace(/^\(?00/, "").replace(/\D/g, "").length;
  return count >= 8 && count <= 13 ? other.length : 0;
}

const S = String.raw`[ .\- ]`;
const TAIL = String.raw`\d{3}${S}?\d{2}${S}?\d{2}(?!\d)`;
const ALONE = String.raw`(?![\p{L}\p{N}_]|-\d)`;
const shape = (source: string) => new RegExp("^(?:" + source + ")", "u");
const CARDS = [
  shape(String.raw`\d{13,19}${ALONE}`),
  shape(String.raw`\d{4}([ \-])\d{4}\1\d{4}\1\d{4}${ALONE}`),
  shape(String.raw`\d{4}([ \-])\d{4}\1\d{4}\1\d{4}\1\d{3}${ALONE}`),
  shape(String.raw`\d{4}([ \-])\d{6}\1\d{4,5}${ALONE}`),
];
/** Whole numbers with their leading 0 or 90. Each pattern has one possible count of digits, so nothing behind it is taken along. */
const PHONES = [
  shape(String.raw`\(?0[ \-]?\(?[2-5]\d{2}\)?${S}?${TAIL}`), // Turkish
  shape(String.raw`90[ \-]?\(?5\d{2}\)?${S}?${TAIL}`), // the same as many systems store it
  shape(String.raw`0\d(${S})\d{2}(?:\1\d{2}){3}${ALONE}`), // French
  shape(String.raw`(?:0\d{2} \d{4} \d{4}|0\d{3} \d{3} \d{4}|0\d{4} \d{6}|0\d{4} \d{3} \d{3})${ALONE}`), // British
  shape(String.raw`0[1-9]\d{8,9}${ALONE}`),
];
/** Without a leading 0: not right behind another group of digits, which could be the country code. */
const SHORT_PHONES = [
  shape(String.raw`\(?5\d{2}\)?${S}${TAIL}`), // Turkish mobile; plain ten digits are more often a quantity
  shape(String.raw`(?:1${S})?\(?[2-9]\d{2}(?:\) ?|${S})\d{3}[ .\-]\d{4}${ALONE}`), // North American
];

function numberAt(text: string, afterDigits: boolean): { length: number; kind: PersonalKind } | null {
  if (/^[2-6]/.test(text)) {
    for (const card of text.startsWith("62") ? [...CARDS].reverse() : CARDS) { // most cards of 19 digits begin with 62
      const m = card.exec(text)?.[0];
      if (m && luhn(m.replace(/\D/g, ""))) return { length: m.length, kind: "CARD" };
    }
  }
  const id = /^[1-9]\d{10}(?![\p{L}\p{N}_])/u.exec(text)?.[0];
  if (id && turkishId(id)) return { length: id.length, kind: "ID" };
  for (const phone of afterDigits ? PHONES : [...PHONES, ...SHORT_PHONES]) {
    const m = phone.exec(text)?.[0];
    if (m) return { length: m.length, kind: "PHONE" };
  }
  return null;
}

function numbers(text: string, found: Found[]) {
  const start = /\(?\+?\d/g;
  let lastEnd = -1;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const at = m.index;
    if (/\\u$/.test(text.slice(Math.max(0, at - 2), at)) && /^[0-9a-fA-F]{4}/.test(text.slice(at, at + 4))) { start.lastIndex = at + 4; continue; }
    const last = before(text, at);
    const joined = WORD.test(last) || last === "+" || (/[-.,/]/.test(last) && /\d/.test(text[at - 2] ?? ""));
    const view = text.slice(at, at + 40);
    const abroad = /^\(?(?:\+|00)/.test(view);
    const length = !joined && abroad ? international(view) : 0;
    const afterDigits = lastEnd !== at - 1 && /[  )]/.test(last) && /\d/.test(text[at - 2] ?? "");
    const hit = length ? { length, kind: "PHONE" as const } : joined || abroad ? null : numberAt(view, afterDigits);
    if (hit) {
      found.push({ start: at, end: at + hit.length, kind: hit.kind });
      start.lastIndex = lastEnd = at + hit.length;
      continue;
    }
    // What is left of an unclear foreign number would read as another person's national one: skip all of it.
    const skip = abroad && !joined ? /[+\d ().\-/ ]*/y : /\(?\+?\d+/y;
    skip.lastIndex = at;
    skip.exec(text);
    start.lastIndex = Math.max(skip.lastIndex, at + 1);
  }
}

function scan(text: string): Found[] {
  const found: Found[] = [];
  emails(text, found);
  const iban = /[A-Za-z]{2}\d{2}/g;
  for (let m = iban.exec(text); m; m = iban.exec(text)) {
    const end = WORD.test(before(text, m.index)) ? -1 : ibanEnd(text, m.index);
    if (end > 0) { found.push({ start: m.index, end, kind: "IBAN" }); iban.lastIndex = end; }
  }
  numbers(text, found);
  // An address or IBAN wins over digits inside it.
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Found[] = [];
  for (const one of found) if (!kept.length || one.start >= kept[kept.length - 1]!.end) kept.push(one);
  return kept;
}

const MARK = /\[(?:EMAIL|PHONE|IBAN|CARD|ID)_(?:[0-9a-f]{8}_)?\d{1,7}\]/gi;

export interface PersonalDataMask {
  /** The first mark given out; undefined while no value became one. */
  readonly example: string | undefined;
  mask(text: string): string;
  /** Marks back to values. A mark of no value stays as it is. */
  restore(text: string): string;
}

/** Pure chance, never made from the text: a tag made from it would let a provider that knows the rest try values until it fits. */
const chance = () => [...crypto.getRandomValues(new Uint8Array(4))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
/** One for the whole program, so the same texts give the same marks and a provider can reuse its cache of a conversation. */
let current = "";

/**
 * `texts`: everything that will be masked with it; a mark that already stands in there gets no second meaning. `tagged`: for text
 * whose answer can be acted on. A short mark looks like code (`rows[email_1]`), one with a tag does not come about by itself.
 */
export function personalDataMask(texts: readonly string[], tagged = false): PersonalDataMask {
  let tag = "";
  if (tagged || texts.some((text) => text.search(MARK) >= 0)) {
    while (!current || texts.some((text) => text.toLowerCase().includes(current))) current = chance();
    tag = `${current}_`;
  }
  const marks = new Map<string, string>();
  const values = new Map<string, string>();
  const count: Partial<Record<PersonalKind, number>> = {};
  const exact = (mark: string) => mark.toLowerCase().replace(/^\[[a-z]+/, (kind) => kind.toUpperCase());
  return {
    get example() { return values.keys().next().value; },
    mask(text) {
      let out = "";
      let at = 0;
      for (const { start, end, kind } of scan(text)) {
        const value = text.slice(start, end);
        let mark = marks.get(value);
        if (!mark) {
          mark = `[${kind}_${tag}${(count[kind] = (count[kind] ?? 0) + 1)}]`;
          marks.set(value, mark);
          values.set(mark, value);
        }
        out += text.slice(at, start) + mark;
        at = end;
      }
      return at ? out + text.slice(at) : text;
    },
    restore: (text) => (values.size ? text.replace(MARK, (mark) => values.get(tag ? exact(mark) : mark) ?? mark) : text),
  };
}
