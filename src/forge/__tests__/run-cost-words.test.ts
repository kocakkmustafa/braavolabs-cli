import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "../client";
import { catalogue, LOCALES, setLocale, type Locale } from "../locale";
import { explainStartRefusal, obtainCostConsent, parseCostQuote, renderOffer } from "../run-cost-consent";
import { wrapWords } from "../terminal-text";

/** MAL-02: the whole cost question in the person's language. The value to type, amounts and ids stay as they are. */
const ID = "a".repeat(64);
const PIPELINE = "cmf0a1b2c3d4e5f6g7h8i9j0k";
const quote = (over: object = {}) => ({
  status: "verified", upperBoundUsd: "1.500000", taskBudgetUsd: "1.500000", unverifiedReasons: [], quoteId: ID, ...over,
});
const unverified = quote({
  status: "unverified", upperBoundUsd: null, taskBudgetUsd: "2.500000", unverifiedReasons: ["spend-cap-off", "provider-brand-new"],
});
const unbounded = quote({ status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null });
const KNOWN = [
  "spend-cap-off", "provider-google-price-unconfirmed", "provider-deepseek-output-may-exceed-max-tokens",
  "provider-custom-endpoint-unmetered", "provider-local-remote-base-url", "provider-unknown", "provider-proxy-base-url",
];
const plain = (s: string) => s.replace(/[⁦-⁩]/g, "");
const flat = (s: string) => plain(s).replace(/\s+/g, " ").trim();
/** Everything the person sees for one answer, and how it ended. */
async function ask(q: unknown, answer: string | undefined, approveFlag?: string | boolean, width?: number) {
  const seen: string[] = [];
  let end: unknown;
  try {
    end = await obtainCostConsent({
      pipelineId: PIPELINE, fetchQuote: async () => ({ quote: q }), print: line => seen.push(line), approveFlag, width, askWidth: width,
      ...(answer === undefined ? {} : { ask: async (question: string) => { seen.push(question); return answer; } }),
    });
  } catch (error) { end = error; }
  return { raw: seen.join("\n"), text: flat(seen.join("\n")), end, said: end instanceof Error ? flat(end.message) : "" };
}
afterEach(() => { setLocale("en"); });

const WORDS = {
  de: { offer: "Angebot für das Kostenlimit der Pipeline", most: "höchstens", unknown: "unbekannt (NICHT geprüft)", without: "ohne bekannte Obergrenze",
    reason: "Das Ausgabenlimit ist aus", noBudget: "kein Aufgabenbudget", other: "Jede andere Eingabe bricht ab", differs: "stimmt nicht mit dem Angebot", nothing: "Es wurde nichts gestartet" },
  tr: { offer: "maliyet sınırı teklifi", most: "En fazla", unknown: "bilinmiyor (DOĞRULANMADI)", without: "bilinen bir üst sınır olmadan",
    reason: "Harcama sınırı kapalı", noBudget: "görev bütçesi belirlenmemiş", other: "Başka her yanıt iptal eder", differs: "eşleşmiyor", nothing: "Hiçbir şey başlatılmadı" },
  ar: { offer: "عرض حد التكلفة للمسار", most: "كحد أقصى", unknown: "غير معروف (لم يُتحقق منه)", without: "دون حد أقصى معروف",
    reason: "سقف الإنفاق متوقف", noBudget: "لم تُحدَّد ميزانية للمهمة", other: "أي إجابة أخرى تلغي العملية", differs: "لا تطابق العرض", nothing: "لم يبدأ أي شيء" },
} as const;
const ENGLISH = /\b(Cost|limit|offer|Upper|verified|Task|budget|Reasons?|Type|approve|cancels|Nothing|started|match|needs|value)\b/;

describe.each(Object.entries(WORDS))("the cost question in %s", (locale, w) => {
  it("offer, wrong word, no, yes", async () => {
    setLocale(locale);
    for (const answer of ["1.5", "no", ""]) {
      const r = await ask(quote(), answer);
      for (const words of [w.offer, PIPELINE, "$1.500000", w.most, w.other]) expect(r.text).toContain(words);
      expect(r.text).not.toMatch(ENGLISH);
      for (const words of [w.differs, "1.500000", w.nothing]) expect(r.said).toContain(words);
      expect(r.said).not.toMatch(ENGLISH);
    }
    expect((await ask(quote(), "1.500000")).end).toEqual({ quoteId: ID, upperBoundUsd: "1.500000" });
  });
  it("a limit that is not known is said, with the reasons; the word to type stays", async () => {
    setLocale(locale);
    const u = await ask(unverified, "unknown");
    for (const words of [w.unknown, "$2.500000", w.reason, "provider-brand-new", w.without]) expect(u.text).toContain(words);
    expect(u.text).not.toContain("spend-cap-off");
    expect(u.text).not.toContain(w.most);
    expect(u.end).toEqual({ quoteId: ID, upperBoundUsd: null });
    const b = await ask(unbounded, "unknown");
    for (const words of [w.unknown, w.noBudget, "unknown-unbounded", w.without]) expect(b.text).toContain(words);
    expect(b.said).toContain(w.nothing);
    expect((await ask(unbounded, "unknown-unbounded")).end).toEqual({ quoteId: ID, upperBoundUsd: null });
  });
  it("without a terminal, a bare flag, an answer that cannot be read, and the 409 after the yes", async () => {
    setLocale(locale);
    for (const r of [await ask(quote(), undefined), await ask(quote(), undefined, true)]) {
      expect(r.said).toContain("--approve-cost");
      expect(r.said).toContain("1.500000");
      expect(r.said).toContain(w.nothing);
      expect(r.said.replace("--approve-cost", "")).not.toMatch(ENGLISH);
    }
    const bad = await ask({ ...quote(), quoteId: "x" }, "1.500000");
    expect(bad.said).toContain(w.nothing);
    expect(bad.said).not.toMatch(ENGLISH);
    const stale = explainStartRefusal(new ApiError(409, "Confirm the run's cost limit before starting."));
    expect(flat(stale.message)).toContain(w.nothing);
    expect(stale.message).not.toMatch(ENGLISH);
  });
});

describe("in every language", () => {
  it("no sentence of the question is left in English", async () => {
    const all = ["verified", "unverified", "unbounded"].map(status =>
      status === "verified" ? quote() : status === "unverified" ? { ...unverified, unverifiedReasons: KNOWN } : unbounded);
    setLocale("en");
    const english = new Set((await Promise.all(all.map(q => ask(q, "no")))).flatMap(r => [...r.raw.split("\n"), r.said]).map(flat).filter(s => s && s !== ">"));
    for (const locale of LOCALES.filter(l => l !== "en")) {
      setLocale(locale);
      for (const q of all) {
        const r = await ask(q, "no");
        for (const line of [...r.raw.split("\n"), r.said].map(flat)) expect(english.has(line), `${locale}: ${line}`).toBe(false);
      }
    }
  });
  it("a reason this version does not know is shown as it is, all of them, without its control signs", () => {
    const codes = Array.from({ length: 18 }, (_, i) => `new-reason-${i}`);
    for (const locale of LOCALES) {
      setLocale(locale);
      const text = renderOffer(parseCostQuote({ quote: { ...unverified, unverifiedReasons: [...codes, "constructor", "a\u001b[2Jb"] } }), PIPELINE).join("\n");
      for (const code of [...codes, "constructor", "a?[2Jb"]) expect(text).toContain(code);
    }
  });
  it("signs nobody can see do not pass, and very many reasons do not push the limit away: the rest is counted", () => {
    const lines = renderOffer(parseCostQuote({ quote: { ...unverified, unverifiedReasons: ["a\u061cb\u00adc\u2060d", ...Array.from({ length: 5_000 }, (_, i) => `r-${i}`)] } }), PIPELINE);
    expect(lines).toContain("  - a?b?c?d");
    expect(lines.length).toBeLessThan(30);
    expect(lines.at(-1)).toContain("4981");
  });
  // One case per language: together they take most of a case's time limit on a busy machine.
  it.each(LOCALES as readonly Locale[])("%s: an option is never parted from its value, and nothing is lost, at any width", async locale => {
    setLocale(locale);
    for (const [q, value] of [[quote(), "1.500000"], [unverified, "unknown"], [unbounded, "unknown-unbounded"]] as const) {
      const said = ((await ask(q, undefined)).end as Error).message;
      for (let width = 34; width <= 200; width++) {
        const shown = wrapWords(said, width);
        expect(plain(shown).split("\n").some(line => line.includes(`--approve-cost ${value}`)), `${locale} ${width} ${value}`).toBe(true);
        expect(shown.replace(/\s/g, "")).toBe(said.replace(/\s/g, ""));
      }
    }
  });
  it("spaces between words stay when the text fits", () => {
    expect(wrapWords("a  b --yes  c", 60)).toBe("a  b --yes  c");
  });
  it("the question follows the width of its own stream, not that of the offer", async () => {
    const seen: string[] = [];
    await obtainCostConsent({ pipelineId: PIPELINE, fetchQuote: async () => ({ quote: unbounded }), print: () => {}, approveFlag: undefined, askWidth: 60,
      ask: async question => { seen.push(question); return "unknown-unbounded"; } });
    for (const line of seen[0]!.split("\n")) expect(line.length).toBeLessThanOrEqual(60);
  });
  it("at 60 columns no line is wider, and values and ids stand whole on one line", async () => {
    for (const locale of LOCALES as readonly Locale[]) {
      setLocale(locale);
      const cases = [
        { r: await ask(quote(), "no", undefined, 60), whole: [PIPELINE, "$1.500000", "1.500000"] },
        { r: await ask({ ...unverified, unverifiedReasons: KNOWN }, "no", undefined, 60), whole: [PIPELINE, "$2.500000", "unknown"] },
        { r: await ask(unbounded, "no", undefined, 60), whole: [PIPELINE, "unknown-unbounded"] },
        { r: await ask(unbounded, undefined, undefined, 60), whole: ["--approve-cost unknown-unbounded"] },
      ];
      for (const { r, whole } of cases) {
        const lines = plain(`${r.raw}\n${wrapWords((r.end as Error).message, 58)}`).split("\n");
        for (const value of whole) expect(lines.some(line => line.includes(value)), `${locale}: ${value}`).toBe(true);
        for (const line of lines) expect([...line].reduce((n, c) => n + (/\p{Mn}/u.test(c) ? 0 : c.codePointAt(0)! >= 0x2e80 ? 2 : 1), 0), `${locale}: ${line}`).toBeLessThanOrEqual(60);
      }
    }
  });
  it("the English text is the one the translations are compared with", () => {
    for (const key of ["Type {0} to approve at most this amount and start the run. Anything else cancels.", "Type {0} to start the run without a known upper limit. Anything else cancels."]) {
      for (const locale of LOCALES) expect(catalogue[locale][key], locale).toContain("{0}");
    }
  });
});
