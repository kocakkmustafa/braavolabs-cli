/**
 * EK1-06: finds personal data in free text, for text that goes to a model without the server (model-text.ts).
 * MIRROR of the platform's detector (packages/api/src/lib/personal-data.ts at 381857ca), byte-identical in the command line
 * (src/core/personal-data.ts) and the desktop app (src/personal-data.ts). Change it on the platform first, then in both.
 * Other than there: this header, where the chance comes from, no hasPersonalData; the switch is in model-text.ts.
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
/** The version of a package, not a domain: next@15.0.0-canary.beta */
const PACKAGE = /@v?\d+\.\d+\.\d+[+.-]/;
/** A label of Kotlin code: this@MainActivity.finish() */
const LABEL = /^(?:this|super|return)@[A-Z]/;

/** Characters nobody sees: an address with one inside looks whole and is not. */
const HIDDEN = String.raw`\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff`;
const HIDDEN_END = new RegExp(`[${HIDDEN}]+$`);
const DASH = String.raw`\-\u2010-\u2015\u2212`;
/** May stand in the name of an address, though EMAIL does not read it: behind a letter the name began earlier. */
const GLUE = /['’&.+\-\u2010-\u2013\u2212!#$*~^}\u00b4\u2018\u201b\uff07\uff0b\uff0d\uff0e\uff3f]/;
/** Stands for "a part of a word" where the text has a code of which only that is known. */
const LETTER = "a";
/** HTML names of letters and of characters nobody sees; any other name (&lt; &rdquo; &hellip;) ends a word. */
const NAMED_LETTER = /(?:uml|acute|grave|circ|cedil|tilde|ring|slash|caron|breve|lig|nodot|ogon|strok|dot)$|^(?:eth|thorn|shy|zwn?j|lrm|rlm|imath|nobreak|zerowidthspace)$/i;
const NAMED: Readonly<Record<string, string>> = { amp: "&", apos: "'", period: ".", commat: "@", rsquo: "’", lsquo: "‘", plus: "+", hyphen: "-", dash: "-",
  ndash: "–", mdash: "—", horbar: "―", minus: "−", sol: "/", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", lowbar: LETTER, excl: "!", num: "#", percnt: "%", ast: "*", dollar: "$" };
const named = (name: string) => NAMED[name.toLowerCase()] ?? (NAMED_LETTER.test(name) ? LETTER : "");
const point = (code: number) => (code <= 0x10ffff ? String.fromCodePoint(code) : "");
const coded = (hex: string) => point(parseInt(hex, 16));

/** The character that ends at `end`, read as text: codes of JSON and HTML count as their character, a line end as none. */
function readBack(text: string, end: number, depth = 0): { char: string; from: number } {
  if (end <= 0) return { char: "", from: 0 };
  const near = text.slice(Math.max(0, end - 28), end);
  const view = near.replace(HIDDEN_END, "");
  if (!view || depth > 7) return { char: end > near.length ? LETTER : "", from: 0 };
  const from = end - (near.length - view.length);
  const code = /\\{1,16}(?:[nrt"/]|(')|(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})))$|&(?:#(\d{1,9})|#[xX]([0-9a-fA-F]{1,8})|([a-zA-Z][a-zA-Z0-9]{1,14}));$/.exec(view);
  if (!code) return { char: view.slice(-1), from: from - 1 };
  const at = from - code[0].length;
  const hex = code[2] ?? code[3] ?? code[5];
  const char = code[1] ?? (hex ? coded(hex) : code[4] ? point(Number(code[4])) : code[6] ? named(code[6]) : "");
  return HIDDEN_END.test(char) ? readBack(text, at, depth + 1) : { char, from: at };
}

/** The same behind a sign: a backslash there is the one of Markdown (mary\_ann@, mary\.ann@) and counts as none. */
function readBehind(text: string, end: number) {
  let next = readBack(text, end);
  for (let i = 0; next.char === "\\" && i < 16; i++) next = readBack(text, next.from);
  return next;
}

/** Whether the name of the address may have begun before `start`: o'brien@, o''brien@, ayşe@, %20ada@, a@b-ada@ or a very long one. */
function beganEarlier(text: string, start: number): boolean {
  let line = start; // before the signs of _ada@…_, which are not part of the name
  while (text[line - 1] === "_") line--;
  if (line < start && text[line - 1] === "\\") return true; // _mary\_ann@…_
  let { char, from } = line === start && /[_+]/.test(text[start]!) ? readBehind(text, start) : readBack(text, start);
  // Only a sign that stands there as it is was looked at before: john&#95;doe@ is one name.
  if (char === "%" || char === "@" || (WORD.test(char) && !(char === "_" && line < start))) return true;
  for (let i = 0; GLUE.test(char); i++) {
    if (i > 63) return true;
    ({ char, from } = readBehind(text, from));
    if (WORD.test(char)) return true;
  }
  return false;
}

const AHEAD = new RegExp(String.raw`^(?:([${HIDDEN}]+)|\\{1,16}u([0-9a-fA-F]{4})|\\{1,16}x([0-9a-fA-F]{2})|&#(\d{1,9});|&#[xX]([0-9a-fA-F]{1,8});|&([a-zA-Z][a-zA-Z0-9]{1,14});|\\{1,16}(t))`);
/** The character that begins at `at`, read as text; `hidden` for one nobody sees. */
function readOn(text: string, at: number): { char: string; to: number; hidden: boolean } {
  const view = text.slice(at, at + 24);
  const code = AHEAD.exec(view);
  if (!code) return { char: view.slice(0, 1), to: at + 1, hidden: false };
  const hex = code[2] ?? code[3] ?? code[5];
  const char = hex ? coded(hex) : code[4] ? point(Number(code[4])) : code[6] ? named(code[6]) : code[7] ? "\t" : "";
  return { char, to: at + code[0].length, hidden: !!code[1] || HIDDEN_END.test(char) };
}

/** Whether the address may go on behind `end`: with a letter, or a point or hyphen and a letter, that is written as a code or stands behind a hidden character or a backslash of Markdown. */
function goesOn(text: string, end: number): boolean {
  let at = end;
  let joint = false;
  for (let i = 0; i < 8; i++) {
    at += /^\\{1,16}(?=[.\-])/.exec(text.slice(at, at + 17))?.[0].length ?? 0;
    const { char, to, hidden } = readOn(text, at);
    if (/[\p{L}\p{M}\p{N}]/u.test(char)) return true;
    if (!hidden && (joint || !/[.\-\u2010\u2011\uff0e]/.test(char))) return false;
    joint ||= !hidden;
    at = to;
  }
  return true;
}

/** Text without spaces between two scripts: the name or the ending has taken words along (連絡はada@…, …@x.com으로). */
const mixed = (value: string) => {
  const name = value.slice(0, value.indexOf("@"));
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(name) && /[A-Za-z\d]/.test(name) || (/[A-Za-z]/.test(name) && /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(name)) || /\.[A-Za-z][A-Za-z\d-]*[^\p{ASCII}][^.]*$/u.test(value);
};
/** Inside the address a <wbr>, or, in raw mail (quoted-printable), a line broken with = or a sign written as =C3=BC. */
const broken = (text: string, start: number, end: number) =>
  /<wbr ?\/?>$/i.test(text.slice(Math.max(0, start - 7), start)) || /^<wbr/i.test(text.slice(end, end + 4)) ||
  /(?<!=)=(?:\r?\n|(?:\\{1,16}[rn]){1,2})$|=[\dA-F]{2}=$/.test(text.slice(Math.max(0, start - 36), start)) || /^=(?:\r?\n|\\{1,16}[rn])/.test(text.slice(end, end + 18))
  || (text[start - 1] === "=" && /^(?:3D|[2-7C-F][\dA-F](?=[a-z]))/.test(text.slice(start, start + 3)));

function emails(text: string, found: Found[]) {
  if (!text.includes("@")) return;
  for (const m of text.matchAll(EMAIL)) {
    const end = m.index + m[0].length;
    let start = m.index;
    if (text[start - 1] === "\\") start += /^(?:[nrt]|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})?/.exec(m[0])![0].length;
    for (let i = end; text[start] === "_" && text[i] === "_"; i++) start++; // _ada@…_ and __ada@…__ in Markdown
    const dots = /^.*\.{3}/.exec(text.slice(start, end))?.[0].length ?? 0; // wait...ada@…: the name begins behind them
    start += dots;
    if (text[start - 1] === "+" && !WORD.test(text[start - 2] ?? "") && /^\d+@/.test(m[0])) start--; // +90532…@…, not a changed line
    const value = text.slice(start, end);
    // Two dots stand in no address. ada@x.com.Please may be an address and the next sentence.
    if (!/^[\p{L}\p{N}_+]/u.test(value) || value.includes("..") || /\.\p{L}{2,}\.\p{Lu}\p{Ll}+$/u.test(value)) continue;
    // _ada@x.com writes_: the first sign belongs to the phrase, not to the name.
    if (value.startsWith("_") && /^[^_\n]{0,200}[^\s_]_+(?![\p{L}\p{N}_])/u.test(text.slice(end, end + 204))) continue;
    if (/^git@/i.test(value) || PACKAGE.test(value) || LABEL.test(value) || FILE.test(value) || (!dots && beganEarlier(text, start)) || goesOn(text, end) || mixed(value) || broken(text, start, end)) continue;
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

/** 20261224000400, also with milliseconds: the name of a migration or a log. No card of this length begins with 20. */
const MOMENT = /^20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:[01]\d|2[0-3])[0-5]\d[0-5]\d(?:\d{3})?$/;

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
/** Service numbers in those countries, which are shorter or have more than one length. */
const SERVICE = /^(?:90444|31[89]00|611[38]|4416977)/;
/** The other countries: code, at most one short area code, one block, and nothing behind it that could belong to it. */
const OTHER_COUNTRY = /^\(?(?:\+|00)[1-9]\d{0,2}\)?[ -]?(?:\(?\d{1,5}\)?[ \-/]?)?\d{4,10}(?![ ().\-/ ]{0,3}\d)/;

const DASHES = new RegExp(`[${DASH}]`);
const JOINT = new RegExp(String.raw`[^\S\r\n]|[().${DASH}/]`);
/** Whether more digits may belong to the number that ends at `end`: behind up to `room` signs that `joint` allows, or behind a hidden character. */
function moreDigits(text: string, end: number, joint: RegExp, room: number): boolean {
  let at = end;
  for (let i = 0, signs = 0; i < 8; i++) {
    const { char, to, hidden } = readOn(text, at);
    if (/\d/.test(char)) return true;
    if (!hidden && (!joint.test(char) || ++signs > room)) return false;
    at = to;
  }
  return true;
}

/** Length of the international number at the start of `text`, or 0. */
function international(text: string): number {
  const ends: number[] = [];
  let digits = "";
  let gap = 0;
  for (let at = /^\(?(?:\+|00)/.exec(text)![0].length; at < text.length && digits.length < 15; at++) {
    const char = text[at]!;
    if (/\d/.test(char)) { digits += char; ends.push(at + 1); gap = 0; } else if (++gap > 3 || !/[ ().\-/ ]/.test(char)) break;
  }
  if (SERVICE.test(digits)) return 0;
  for (const size of [3, 2, 1]) {
    const national = NATIONAL[digits.slice(0, size)];
    if (!national) continue;
    const need = size + national + (digits[size] === "0" ? 1 : 0); // +44 (0)20 …
    const end = ends[need - 1];
    // +44 800 123456 5: that number has a digit less, and the next word is a 5.
    const single = size === 2 && digits.startsWith("44") && end! - ends[need - 2]! > 1 && ends[need - 2]! - ends[need - 3]! === 1;
    return end && !single && !/\d/.test(text[end] ?? "") ? end : 0;
  }
  const other = OTHER_COUNTRY.exec(text)?.[0] ?? "";
  const count = other.replace(/^\(?00/, "").replace(/\D/g, "").length;
  return count >= 8 && count <= 13 && !moreDigits(text, other.length, JOINT, 3) ? other.length : 0;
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
const TURKISH = [
  shape(String.raw`\(?0[ \-]?\(?(?:[2-5]\d|85)\d\)?${S}?${TAIL}`), // Turkish
  shape(String.raw`90[ \-]?\(?(?:[2-5]\d|85)\d\)?${S}?${TAIL}`), // the same as many systems store it
];
const PHONES = [
  ...TURKISH,
  shape(String.raw`0\d(${S})\d{2}(?:\1\d{2}){3}${ALONE}`), // French
  shape(String.raw`(?:0\d{2} \d{4} \d{4}|0\d{3} \d{3} \d{4}|0\d{4} \d{6}|0\d{4} \d{3} \d{3})${ALONE}`), // British
  shape(String.raw`0[1-9]\d{8,9}${ALONE}`),
];
/** Without a leading 0: not right behind another group of digits, which could be the country code. */
const SHORT_PHONES = [
  shape(String.raw`\(?5\d{2}\)?${S}${TAIL}`), // Turkish mobile; plain ten digits are more often a quantity
  shape(String.raw`(?:1${S})?\(?[2-9]\d{2}(?:\) ?|${S})\d{3}[ .\-]\d{4}${ALONE}`), // North American
];

/**
 * German numbers look like these and can be longer: 0211 123 45 67 89, 01512 345678 90. A Turkish mobile number cannot. The
 * length of all of it, or 0: what is left of it would read as another number.
 */
function pairsMore(text: string, value: string): number {
  const sign = /([ .\-\u00a0])\d+$/.exec(value)?.[1];
  if (!sign || !value.startsWith("0", value[0] === "(" ? 1 : 0) || /^\(?0[ \-]?\(?5\d{2}/.test(value)) return 0;
  let at = value.length;
  while (text[at] === sign && /^\d{2}(?![\p{L}\p{N}_]|[:.,/\-]\d)/u.test(text.slice(at + 1, at + 5))) at += 3;
  return at > value.length ? at : 0;
}

/** What stands behind the one dash at `end`, whichever sign or code it is written with; "" when none stands there. */
function behindDash(text: string, end: number): string {
  let at = end;
  for (let i = 0, dash = false; i < 8; i++) {
    const { char, to, hidden } = readOn(text, at);
    if (!hidden && (dash || !DASHES.test(char))) return dash ? text.slice(at, at + 40) : "";
    dash ||= !hidden;
    at = to;
  }
  return "";
}

/** An extension behind a dash: …4567-12, …4567-01. Five digits or a whole number of its own are the next number. */
function extended(text: string, end: number): boolean {
  if (!moreDigits(text, end, DASHES, 1)) return false;
  const next = behindDash(text, end) || text.slice(end + 1, end + 40); // a hidden character alone between two numbers
  return !/^[1-9]\d{4}/.test(next) && ![...PHONES, ...SHORT_PHONES].some((phone) => phone.test(next));
}

/** The value at the start of `text`; without a kind it is unclear, and all of it is passed over. */
function numberAt(text: string, afterDigits: () => boolean): { length: number; kind?: PersonalKind } | null {
  if (/^[2-6]/.test(text)) {
    for (const card of text.startsWith("62") ? [...CARDS].reverse() : CARDS) { // most cards of 19 digits begin with 62
      const m = card.exec(text)?.[0];
      if (m && !MOMENT.test(m) && luhn(m.replace(/\D/g, ""))) return { length: m.length, kind: "CARD" };
    }
  }
  const id = /^[1-9]\d{10}(?![\p{L}\p{N}_])/u.exec(text)?.[0];
  if (id && turkishId(id)) return { length: id.length, kind: "ID" };
  for (const phone of [...PHONES, ...SHORT_PHONES]) {
    const m = phone.exec(text)?.[0];
    if (!m) continue;
    if (SHORT_PHONES.includes(phone) && afterDigits()) return null;
    const all = pairsMore(text, m);
    if (all) return { length: all };
    // 0212 123 45 67-68 are two Turkish lines and 0212 123 45 67-9:00 has a time behind it, 0231 1234567-0 is a German one.
    const line = /\d{3}[ .\-\u00a0]\d{2}[ .\-\u00a0]\d{2}$/.test(m) && /^(?:\d{2}(?!\d)|\d:[0-5]\d(?!\d))/.test(behindDash(text, m.length));
    if (!line && !/^\(?0?[ \-]?\(?5\d{2}/.test(m) && extended(text, m.length)) return { length: m.length };
    return { length: m.length, kind: "PHONE" };
  }
  return null;
}

const GAP = String.raw` \u00a0\u2000-\u200a\u202f\u205f()/`;
const BETWEEN = new RegExp(`[${GAP}*]`);
/** Whether a group of digits stands right before `at`, also with brackets or a short dash between: it could be the country code. A value that ends at `lastEnd` is none. */
function digitsBefore(text: string, at: number, lastEnd: number): boolean {
  if (/[\u2010-\u2013\u2212]/.test(text[at - 1] ?? "")) return /\d/.test(text[at - 2] ?? "") && lastEnd !== at - 1;
  for (let i = 0, end = at; i < 4 && end > lastEnd; i++) {
    const { char, from } = readBack(text, end);
    if (/\d/.test(char)) return true;
    if (!BETWEEN.test(char)) return false;
    end = from;
  }
  return false;
}
/** What is left of an unclear foreign number, up to the next plus or to a number with its own 0 behind a stroke. */
const ABROAD = new RegExp(String.raw`\+?(?:(?! [/${DASH}] \(?[0+])[\d.${GAP}${HIDDEN}${DASH}]){0,400}`, "y");

const UUID = /(?<![\p{L}\p{N}_])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\p{L}\p{N}_])/giu;
/** Behind digits that are only the begin of a hash: 03290821040d15b8…, not 05321234567den. */
const HASH_REST = /^(?:[a-f]+\d|[\da-f]{8}|[A-F]+\d|[\dA-F]{8})/;
/** The head line of a diff, with short hashes that may be digits only: index 0123456789..0321234567, of a merge index a,b..c */
const DIFF_INDEX = /(?:^|\n)[+\-> ]{0,8}index (?:[\da-f]{7,64}(?:\.\.|,))*$/;
/** Where the UUID around `at` ends, or 0. */
function uuidEnd(text: string, at: number): number {
  const from = Math.max(0, at - 37);
  for (const m of text.slice(from, at + 40).matchAll(UUID)) {
    const end = from + m.index + m[0].length;
    if (from + m.index <= at + 1 && end > at) return end; // a plus or a bracket may stand before it
  }
  return 0;
}
/** What was read at `start` belongs to a hash. */
function hashed(text: string, start: number, end: number): boolean {
  if (/^\+?\d+$/.test(text.slice(start, end)) && HASH_REST.test(text.slice(end, end + 12))) return true;
  const line = DIFF_INDEX.exec(text.slice(Math.max(0, start - 220), start))?.[0];
  return !!line && (/[.,]$/.test(line) || /^[\da-f]{7,64}(?:\.\.|,)[\da-f]{7}/.test(text.slice(start, start + 80)));
}

function numbers(text: string, found: Found[]) {
  const start = /\(?\+?\d/g;
  let lastEnd = -1;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const at = m.index;
    if (/\\u$/.test(text.slice(Math.max(0, at - 2), at)) && /^[0-9a-fA-F]{4}/.test(text.slice(at, at + 4))) { start.lastIndex = at + 4; continue; }
    // No country code begins with 0: this plus is the one of a changed line (+0532 …) or of a sum.
    if (/^\+0/.test(text.slice(at, at + 2))) { start.lastIndex = at + 1; continue; }
    const last = before(text, at);
    const joined = WORD.test(last) || (last === "+" && text[at] !== "0") || (/[-.]/.test(last) && text[at] !== "+" && /\d/.test(text[at - 2] ?? "") && lastEnd !== at - 1);
    const view = text.slice(at, at + 80);
    // 10:00 0532 … and 5,00 0532 …: that 00 is no prefix.
    if (/^00(?!\d)/.test(view) && /\d[:,]\d?$/.test(text.slice(Math.max(0, at - 3), at))) { start.lastIndex = at + 2; continue; }
    const abroad = /^\(?(?:\+|00)/.test(view);
    const length = !joined && abroad ? international(view) : 0;
    const inside = last === "(";
    const read = length ? { length, kind: "PHONE" as const } : joined || abroad ? null : numberAt(view, () => digitsBefore(text, at, lastEnd));
    const uuid = read || abroad ? uuidEnd(text, at) : 0;
    if (uuid) { start.lastIndex = uuid; continue; }
    const hit = read && hashed(text, at, at + read.length) ? null : read;
    if (hit && !hit.kind) {
      let end = at + hit.length; // a long list of pairs goes on behind the part that was looked at
      for (const sign = text[end]; sign && /^[ .\-\u00a0]\d{2}(?!\d)/.test(text.slice(end, end + 4)) && text[end] === sign;) end += 3;
      start.lastIndex = end;
      continue;
    }
    const value = hit ? text.slice(at, at + hit.length) : "";
    // 532) 123 45 67 behind a bracket is a part of something else.
    if (hit && !(inside && value.includes(")") && !value.includes("("))) {
      // The bracket of (532) … belongs to the number, the one of (0532 123 45 67) does not.
      found.push({ start: value.startsWith("(") && value.split("(").length > value.split(")").length ? at + 1 : at, end: at + hit.length, kind: hit.kind! });
      start.lastIndex = lastEnd = at + hit.length;
      continue;
    }
    if (text[at] === "(") { start.lastIndex = at + 1; continue; }
    // What is left of an unclear foreign number would read as another person's national one: skip it.
    const skip = abroad && !joined ? ABROAD : /\(?\+?\d+/y;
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
  const strong = found.filter((one) => one.kind === "EMAIL" || one.kind === "IBAN").sort((a, b) => a.start - b.start);
  const all = [...strong];
  let near = 0;
  for (const one of found) { // the numbers stand in their order
    if (one.kind === "EMAIL" || one.kind === "IBAN") continue;
    while (near < strong.length && strong[near]!.end <= one.start) near++;
    if (near === strong.length || strong[near]!.start >= one.end) all.push(one);
  }
  all.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Found[] = [];
  for (const one of all) if (!kept.length || one.start >= kept[kept.length - 1]!.end) kept.push(one);
  return kept;
}

/** A mark as it is given out, and as a model writes it into a web address. */
const MARK = /(?:\[|%5B)((?:EMAIL|PHONE|IBAN|CARD|ID)_[0-9a-f]{8}_\d{1,7})(?:\]|%5D)/gi;

export interface PersonalDataMask {
  /** The first mark given out; undefined while no value became one. */
  readonly example: string | undefined;
  mask(text: string): string;
  /** Marks back to values. A mark of no value stays as it is. */
  restore(text: string): string;
}

/**
 * In every mark, so that text or code that looks like one (`rows[email_1]`) is none. Pure chance, never made from the text: whoever
 * knows the rest of a text could try values until such a tag fits. One for the whole process, so the same texts give the same
 * marks: the hold is measured on them before they are sent, and a provider can reuse its cache of a conversation.
 */
let current = "";
const chance = () => [...crypto.getRandomValues(new Uint8Array(4))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** `texts`: everything that will be masked with it; a mark that already stands in there gets no second meaning. */
export function personalDataMask(texts: readonly string[]): PersonalDataMask {
  const plain = texts.filter((text) => typeof text === "string").map((text) => text.toLowerCase());
  while (!current || plain.some((text) => text.includes(current))) current = chance();
  const tag = current;
  const marks = new Map<string, string>();
  const values = new Map<string, string>();
  const count: Partial<Record<PersonalKind, number>> = {};
  return {
    get example() { return values.keys().next().value; },
    mask(text) {
      if (typeof text !== "string") return text; // a transport may carry something else; it is no text
      let out = "";
      let at = 0;
      for (const { start, end, kind } of scan(text)) {
        const value = text.slice(start, end);
        let mark = marks.get(value);
        if (!mark) {
          mark = `[${kind}_${tag}_${(count[kind] = (count[kind] ?? 0) + 1)}]`;
          marks.set(value, mark);
          values.set(mark, value);
        }
        out += text.slice(at, start) + mark;
        at = end;
      }
      return at ? out + text.slice(at) : text;
    },
    restore: (text) => (values.size && typeof text === "string" ? text.replace(MARK, (mark, name: string) => {
      const [kind, chance, count] = name.split("_");
      const value = values.get(`[${kind!.toUpperCase()}_${chance!.toLowerCase()}_${count}]`);
      return value === undefined ? mark : mark.startsWith("%") ? encodeURIComponent(value) : value;
    }) : text),
  };
}
