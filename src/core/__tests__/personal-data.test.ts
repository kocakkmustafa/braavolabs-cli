import { describe, expect, it, vi } from "vitest";
import { personalDataMask } from "../personal-data";

/** The cases are the platform's (packages/api/src/lib/personal-data.test.ts). The same file stands in the command line and the desktop app. */
const one = (text: string) => personalDataMask([text]).mask(text);

/** Every value the text gives up, in its order: a mark with a cut value would send a model's letter to somebody else. */
function valuesOf(text: string): string[] {
  const mask = personalDataMask([text]);
  const masked = mask.mask(text);
  expect(mask.restore(masked)).toBe(text);
  return [...masked.matchAll(/\[(?:EMAIL|PHONE|IBAN|CARD|ID)_\w+\]/g)].map((m) => mask.restore(m[0]));
}

describe("what is found", () => {
  it.each<[string, string[]]>([
    ["Write to ada.l+x@mail.example.co.uk.", ["ada.l+x@mail.example.co.uk"]],
    ["<şule@örnek.com>;b@x.io,_c_d@x.io _e@x.io_ şule@x.com ada@x.xn--p1ai", ["şule@örnek.com", "b@x.io", "_c_d@x.io", "e@x.io", "şule@x.com", "ada@x.xn--p1ai"]],
    ["ada@x.com'a yaz, mailto:b@x.io?x=1, name=c@x.io", ["ada@x.com", "b@x.io", "c@x.io"]],
    ["+90 532 123 45 67, 0532 123 45 67 or 05321234567", ["+90 532 123 45 67", "0532 123 45 67", "05321234567"]],
    ["+90 532 123 45 67 10:00", ["+90 532 123 45 67"]],
    ["0532 123 45 67 2 adet", ["0532 123 45 67"]],
    ["2026-02-01 05321234567, 2026-12-01 0532 123 45 67", ["05321234567", "0532 123 45 67"]],
    ["+90 532 123 45 67 532 987 65 43", ["+90 532 123 45 67", "532 987 65 43"]],
    ["+90 532 123 45 67den, +44 20 7946 0958x12, +44 (0)20 7946 0958", ["+90 532 123 45 67", "+44 20 7946 0958", "+44 (0)20 7946 0958"]],
    ["(0532) 123 45 67 / 532 123 45 67", ["(0532) 123 45 67", "532 123 45 67"]],
    ["05321234567 05329876543", ["05321234567", "05329876543"]],
    ["(415) 555-2671, 415-555-2671, +1 (415) 555-2671 2", ["(415) 555-2671", "415-555-2671", "+1 (415) 555-2671"]],
    ["020 7946 0958; 06 12 34 56 78; 07911 123456; +49 30 1234567; +4915112345678", ["020 7946 0958", "06 12 34 56 78", "07911 123456", "+49 30 1234567", "+4915112345678"]],
    ["IBAN TR33 0006 1005 1978 6457 8413 26 AND DE89370400440532013000.", ["TR33 0006 1005 1978 6457 8413 26", "DE89370400440532013000"]],
    ["card 4111 1111 1111 1111 123 12/27, 5500005555555559, 3782-822463-10005, 3056 930902 5904", ["4111 1111 1111 1111", "5500005555555559", "3782-822463-10005", "3056 930902 5904"]],
    ["TC 10000000146.", ["10000000146"]],
    // In brackets, also when the number has its own.
    ["(0532 123 45 67) (4111 1111 1111 1111) (10000000146) (905321234567) (+90 532 123 45 67)", ["0532 123 45 67", "4111 1111 1111 1111", "10000000146", "905321234567", "+90 532 123 45 67"]],
    ["f(05321234567), ((532) 123 45 67)", ["05321234567", "(532) 123 45 67"]],
    // Lists: CSV, JSON, paths.
    ["1,05321234567,3 [1,10000000146,4111111111111111] 7/10000000146", ["05321234567", "10000000146", "4111111111111111", "10000000146"]],
    // A changed line of a diff; an unclear foreign number ends where the next one begins.
    ["+05321234567\n+0532 123 45 67", ["05321234567", "0532 123 45 67"]],
    ["+49 30 1234 5678 +90 532 123 45 67", ["+90 532 123 45 67"]],
    ["__ada@x.com__ wait...bob@x.com &lt;c@x.com&gt; &nbsp;d@x.com&amp;e=1 x|f@x.com|", ["ada@x.com", "bob@x.com", "c@x.com", "d@x.com", "f@x.com"]],
    ["\u200bada@x.com **bob@x.com**", ["ada@x.com", "bob@x.com"]],
    ["+ada@x.com,1 -bob@x.com", ["ada@x.com", "bob@x.com"]],
    ["&ldquo;ada@x.com&rdquo; &bull;bob@x.com&hellip; &apos;c@x.com&apos; &#39;d@x.com&#39; \\email{e@x.com}", ["ada@x.com", "bob@x.com", "c@x.com", "d@x.com", "e@x.com"]],
    ["ada@x.com\\u200b, bob@x.com\u200b.", ["ada@x.com", "bob@x.com"]],
    ["(+1 (415) 555-2671) (+90 (532) 123 45 67) (0 (532) 123 45 67)", ["+1 (415) 555-2671", "+90 (532) 123 45 67", "0 (532) 123 45 67"]],
    ["+90 444 1 234 / 0532 123 45 67, +49 89 1234 5678 - 01711234567", ["0532 123 45 67", "01711234567"]],
    ["902121234567 90 212 123 45 67 0850 123 45 67", ["902121234567", "90 212 123 45 67", "0850 123 45 67"]],
    ["0532 123 45 67-0533 123 45 68", ["0532 123 45 67", "0533 123 45 68"]],
    ["----------ada@x.com it&rsquo;s bob@x.com&rsquo; &dash;c@x.com", ["ada@x.com", "bob@x.com", "c@x.com"]],
    [String.raw`{\"a\":\"ada@x.com\",\\nbob@x.com\\n}`, ["ada@x.com", "bob@x.com"]],
    ["+905321234567@x.com, 905321234567@x.com", ["+905321234567@x.com", "905321234567@x.com"]],
    // Near an unclear value, and still a whole one.
    [String.raw`\_ada@x.com, CORP\ada@x.com\\n \*bob@x.com\* \- c@x.com`, ["_ada@x.com", "ada@x.com", "bob@x.com", "c@x.com"]],
    ["\u202aada@x.com\u202c \u2067bob@x.com\u2069. \u2018c@x.com\u2019 \u2013 d@x.com \u2013 e@x.com\u2014f@x.com", ["ada@x.com", "bob@x.com", "c@x.com", "d@x.com", "e@x.com", "f@x.com"]],
    ["ada@x.com\u3002bob@x.com\u3001", ["ada@x.com", "bob@x.com"]],
    ["\u202a+49 30 1234567\u202c, +49 30 1234567\n12, +49 30 1234567 (home)", ["+49 30 1234567", "+49 30 1234567", "+49 30 1234567"]],
    ["0212 123 45 67 10:00, 0212 123 45 67 24.12.2026, 0212 123 45 67-68, 0532 123 45 67 12 adet", ["0212 123 45 67", "0212 123 45 67", "0212 123 45 67", "0532 123 45 67"]],
    ["0532 123 45 67-+90 533 123 45 68", ["0532 123 45 67", "+90 533 123 45 68"]],
    ["8:00 06 12 34 56 78, 10:00 0532 123 45 67, 9:00 90 532 123 45 67, 5,00 4111 1111 1111 1111", ["06 12 34 56 78", "0532 123 45 67", "90 532 123 45 67", "4111 1111 1111 1111"]],
    ["09:00\u20130532 123 45 67, Suite 200\u2014212-555-1234, 24.12.2026\u20130532 123 45 67", ["0532 123 45 67", "212-555-1234", "0532 123 45 67"]],
    ["020 7946 0958\u2013020 7946 0959, 415-555-2671\u2013415-555-2672, 0301234567\u20130532 123 45 67", ["020 7946 0958", "020 7946 0959", "415-555-2671", "415-555-2672", "0301234567", "0532 123 45 67"]],
    ["+90 532 123 456 7, +7 912 345 678 9, 0532 1234567", ["+90 532 123 456 7", "+7 912 345 678 9", "0532 1234567"]],
    ["TO=ADAM@X.COM a=bob@x.com ===\u0438\u0432\u0430\u043d1@x.com", ["ADAM@X.COM", "bob@x.com", "\u0438\u0432\u0430\u043d1@x.com"]],
    ["01234 567890 10:00, 06 12 34 56 78 2 x, +44 800 123 4567", ["01234 567890", "06 12 34 56 78", "+44 800 123 4567"]],
    ["0532 123 45 67\u20130533 123 45 68, +90 444 1 234 \u2013 0534 123 45 67", ["0532 123 45 67", "0533 123 45 68", "0534 123 45 67"]],
  ])("%s", (text, values) => {
    expect(valuesOf(text)).toEqual(values);
  });

  it.each([
    "Revenue 5368709120 of 1234567890 on 01.02.2024 15:30, 2026-12-24 10:00, 01-02-2024",
    "2026-01-05 2026-01-12, 2026-01-24 103000, icon@2x.png, git@github.com:a/b",
    "3.14159265358979, 0.5321234567, 12 345 678 901, v1.2.3, 192.168.10.200, 1700000000000",
    "9f8b7c6d-1234-4234-8234-0532abcdef12, 4111111111111112, 12345678901, TR34 0006 1005 1978 6457 8413 26",
    "@ada, name@host, a @ b.com, order 20241224001",
  ])("not a value of a person: %s", (text) => {
    expect(one(text)).toBe(text);
  });

  // Whoever reads code or a diff has to see it as it is: hashes, line numbers, versions and times are nobody's number.
  it.each([
    "diff --git a/x.ts b/x.ts\nindex ab508cd80a5febab83e4417009ff5b4d1b7b65ed..03290821040d15b88e6dfe3fafdb07b31778fb49 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -415,55 +2671,532 @@ f(0532)\n-const a = 1;\n+const a = 2;\n same",
    "index 0123456789..0321234567 100644\nindex 0532123456..abcdef0123 100644",
    ":100644 100644 00657724191ffd33d38ce193490416466b9f96dc 002485821164198e13de55fc961c9c778429cfad M\ta.ts",
    "commit 00885904867a90850e8b4c312106ebc3c66a0081\n+05321234567fd33d38ce193490416466b9f96dc0\n+905321234567e13de55fc961c9c778429cfad3a2\n-905321234567abcdefab",
    "90532123-4567-4123-8123-123456789012 00331234-5678-4abc-9123-abcdefabcdef {00331234-5678-4123-9123-123456789012}",
    "20261224000400_phone_key, migration 20261224000400, 20261221000700.sql, 20261219171000123, -- 20261224000400:",
    "2026-12-24T10:00:00.123456789Z, 2026-12-24 10:00:01,123 +0300, 1798148594 1798148594123 1798148594123456",
    "@@ -532,123 +45,67 @@ @@ -1 +1,2 @@ x.ts:415:26 v18.20.4 5.0.0-rc.1 foo@1.2.3-canary.beta 1.20.300 #532 L415-L555",
    "sha1:05321234567abcde0532123456abcdef05321234 0x05321234567 05321234567E13DE55FC961C9C778429CFAD3A25",
    "index dfde7fe0..00657724 100644\nindex 00657724..dfde7fe0 100644\n> index 0123456789,0321234567..0532123456\n+index 0123456789..0532123456",
    "abcdef01-2345-4abc-9abc-905321234567 abcdef01-2345-4abc-9abc-05321234567a +90532123-4567-4123-8123-123456789012",
    "uses: a/b@v1.2.3-rc.beta foo@1.2.3.beta this@MainActivity.finish() super@Outer.onCreate(b)",
  ])("code stays character for character: %s", (text) => {
    expect(one(text)).toBe(text);
  });

  it("a value inside a diff is found, and every sign around it stays", () => {
    const diff = (a: string, b: string, c: string, d: string) =>
      `index 0321234567..0123456789 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,5 @@\n-${a}\n+${b}\n+(a) => 1 // ${c}, ${d}e, ${d}den\n same`;
    const text = diff("05321234568", "ada@x.com", "+905321234567", "05321234567");
    expect(valuesOf(text)).toEqual(["05321234568", "ada@x.com", "+905321234567", "05321234567", "05321234567"]);
    expect(one(text).replace(/_[0-9a-f]{8}_/g, "_")).toBe(diff("[PHONE_1]", "[EMAIL_1]", "[PHONE_2]", "[PHONE_3]"));
  });

  it("the word index before a number, a line of equal signs and a dash with a number behind it hide nothing", () => {
    expect(valuesOf("index 05321234567\nindex 0532 123 45 67")).toEqual(["05321234567", "0532 123 45 67"]);
    expect(valuesOf("Contact\n=======\nada@x.com")).toEqual(["ada@x.com"]);
    expect(valuesOf("0231 1234567-0532 123 45 67")).toEqual(["0231 1234567", "0532 123 45 67"]);
    expect(valuesOf("3b93e3ab-0006-4504-8804-995281030107) 05475627513, 00331234-5678-4123-9123-123456789012 0532 123 45 67")).toEqual(["05475627513", "0532 123 45 67"]);
    for (const text of ["0231 1234567-01", "0231 1234567-00", "0231 1234567-0123", "0211 123 4567-012", "(0231) 1234567-01", "0231 1234567\u201301", "0231 1234567-0123 44137 Dortmund",
      "0231 1234567-01 2024-12-25 10:00", "0231 1234567-01 01.02.2024", "0231 1234567-01 0172 1234567", "0231 1234567-123 0172 1234567"]) expect(one(text)).toBe(text);
  });

  it("a second line or a time behind any dash ends a Turkish number in pairs", () => {
    const dashes = ["-", "\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212", "&ndash;", "&mdash;", "&horbar;", "&#8211;", String.raw`\u2013`, "\u2060\u2013\u2060"];
    for (const dash of dashes) {
      for (const number of ["0212 123 45 67", "(0212) 123 45 67", "0212.123.45.67", "90 212 123 45 67", "0532 123 45 67"])
        for (const rest of ["68", "68 / 69", "18:00", "9:00", "9:00 10 kişi"]) expect(valuesOf(`Tel ${number}${dash}${rest}`), `${number}${dash}${rest}`).toEqual([number]);
      expect(valuesOf(`0212 123 45 67${dash}0533 123 45 68`)).toEqual(["0212 123 45 67", "0533 123 45 68"]);
      expect(valuesOf(`0212 123 45 67${dash}05331234568 0212 123 45 67\u20604111111111111111`)).toEqual(["0212 123 45 67", "05331234568", "0212 123 45 67", "4111111111111111"]);
      // One more pair behind the very same sign may be a longer German number.
      expect(valuesOf(`0212-123-45-67${dash}68`)).toEqual(dash === "-" ? [] : ["0212-123-45-67"]);
      expect(valuesOf(`0212 123 45 67${dash}12345`)).toEqual(["0212 123 45 67"]);
      // An extension: the number does not end there.
      for (const text of ["0212 123 45 67", "0231 1234567"].flatMap((number) => ["0", "9", "123", "0123"].map((rest) => `${number}${dash}${rest}`))) expect(one(text)).toBe(text);
      expect(one(`0231 1234567${dash}12`)).toBe(`0231 1234567${dash}12`);
    }
  });

  it("no hash gives a mark, also one of nearly only digits", () => {
    let state = 7; // the same hashes in every run
    const hash = () => Array.from({ length: 40 }, () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      const n = (state >>> 16) % 100;
      return n < 90 ? String(n % 10) : "abcdef"[n % 6];
    }).join("");
    let looked = 0;
    for (let i = 0; i < 3_000; i++) {
      const [a, b] = [hash(), hash()];
      if (!/[a-f]/.test(a.slice(0, 30)) || !/[a-f]/.test(b.slice(0, 30))) continue;
      looked++;
      const text = `index ${a}..${b} 100644\n+${a} ${b}\n:100644 100644 ${a} ${b} M`;
      expect(one(text)).toBe(text);
    }
    expect(looked).toBeGreaterThan(2_500);
  });

  it.each([
    "o'brien@x.com", "ada&amp;bob@x.com", "ada&bob@x.com", "%20ada@x.com", "a".repeat(70) + "@x.com", "ada@x.com1", "ada@x.com-1",
    "+49 30 1234 5678", "+49 30 123456 10", "+49 532 123 45 67", "49 532 123 45 67", "+90 532 123",
    String.raw`ay\u015fe@x.com`, String.raw`o\u0027brien@x.com`, String.raw`ada@x.co\u015f`, String.raw`ada@x.co\u00adm`, "ay&#351;e@x.com", "ay&#x15F;e@x.com",
    "m&uuml;ller@x.com", "m&uuml;l@x.com", "ada@x.co&ouml;m", "ay\u200be@x.com", "ay\u00ade@x.com", "ada\u2011bob@x.com", "ada@x.co\u00adm",
    "a!b@x.com", "a#b@x.com", "a$b@x.com", "a*b@x.com", "a~b@x.com", "a^b@x.com", "a}b@x.com", "ada@example.com.Please", "ada..b@x.com",
    "o''brien@x.com", String.raw`o\'brien@x.com`, "a!!b@x.com", String.raw`ay\xc5e@x.com`, "ada@x.fir&#351;.com", "ada@x.com&#46;tr", String.raw`ada@x.com\u002etr`,
    "ada@x.com\u200b.tr", "ada@x.co&#109;", "_ada@x.com writes_", "ada@x.com-bob@y.org", "(49) 532 123 45 67", "49  532 123 45 67", "ADA@EXAMPLE.COM.Please",
    "49 (532) 123 45 67", "1(532 123 45 67)", "90/532 123 45 67", "+90 444 0 332 12 34", "+31 800 123 4567", "+61 1300 123 456",
    "o&rsquo;brien@x.com", "ayd&imath;n@x.com", "ay&lrm;e@x.com", "ada@x.co&imath;m", "a&NoBreak;b@x.com", "a&plus;b@x.com", "a&lowbar;b@x.com", "a&num;b@x.com",
    "__ada@x.com writes__", String.raw`o\\'brien@x.com`, String.raw`o\\u0027brien@x.com`, String.raw`ay\\u200be@x.com`, "Ada@Firma.Com.Tr", "@ada@x.com",
    // A backslash of Markdown, also in JSON text; a sign of a name that is written as a code or has a hidden character beside it.
    String.raw`mary\_ann@x.com`, String.raw`mary\.ann@x.com`, String.raw`mary\-ann@x.com`, String.raw`mary\+ann@x.com`, String.raw`mary\_ann\_b@x.com`,
    String.raw`mary\\_ann@x.com`, String.raw`a\*b@x.com`, String.raw`_mary\_ann@x.com_`, String.raw`mary\+90532@x.com`, String.raw`ada@mail.xy\.com`, String.raw`ada@x.com\-y.org`,
    "john&#95;doe@x.com", "john&#x5f;doe@x.com", String.raw`john\u005fdoe@x.com`, String.raw`john\x5fdoe@x.com`, "&#95;ada@x.com", "john_\u200bdoe@x.com",
    "ay\u202de@x.com", "ay\u061ce@x.com", "ay\u2066e@x.com", "ay\u2069e@x.com", "ay\u2064e@x.com", "ada@x.co\u202em", "ada@x.com\u2067.tr", String.raw`ay\u202ae@x.com`, "ay&ZeroWidthSpace;e@x.com",
    "o\u00b4brien@x.com", "o\u2018brien@x.com", "ada\u2013bob@x.com", "ada\u2212bob@x.com", "ada\uff0ebob@x.com", "ada\uff3fbob@x.com", "o&#0000039;brien@x.com", "ada&#0000046;bob@x.com",
    "ada@x.com\uff0etr", "ada@x.com&#0000046;tr", "ada@x.com&#x000002e;tr",
    // A number that may go on.
    "+49 30 1234567\u201312", "+49 30 1234567\t12", "+49 30 1234567\u200912", "+49 30 1234567\u202f12", "+49 30 1234567 \u2013 12", "+49 30 1234567\u200b12",
    String.raw`+49 30 1234567\u201312`, String.raw`+49 30 1234567\t12`, "+49 30 1234567&ndash;12", "+49 30 1234567&mdash;12", "+49 30 1234567&nbsp;12", "0301234567\u201312", "0301234567\u200b12",
    "06 07 12 34 56 10 h", "01 02 03 04 05 06 07", "0231 1234567-0", "0211 123 4567-12", "0231 1234567\u20130", "+39&nbsp;347 123 4567", "+90&nbsp;532 123 45 67", String.raw`+39\u00a0347 123 4567`, "+39 **347 123 4567**",
    "ada@x.com\uc73c\ub85c", "\u9023\u7d61\u306fada@x.com", "\u0648ada@x.com", "ada@x.com\u0648", "ada.love=\nlace@x.com", "ada@x.co=\r\nm", "m=C3=BCller@x.com", "email=3Dada@x.com",
    "0231 1234567-0 44137 Dortmund", "0231 1234567-0 10-18 Uhr", "0231 1234567-12 2. OG", "0231 123 45 67-0", "0221 123 45 67-890",
    "\u90ae\u7bb1123456789@x.com", String.raw`ada.love=\r\nlace@x.com`, String.raw`ada@x.co=\r\nm`, "m=FCller@x.com", "=20ada@x.com", "ada.<wbr>love@x.com", "ada@x.com<wbr>.tr", "01 02 03 04 05 06 07 08 09 10 11 12 ".repeat(9),
    "0211 123 45 67 89", "0211-123-45-67-89", "(0211) 123 45 67 89", "01512 345678 90", "+44 800 123456 5", "+44 (0)800 123456 5", "49\u2013532 123 45 67", "49\u2009532 123 45 67",
  ])("no mark for a value whose begin or end is unclear: %s", (text) => expect(one(text)).toBe(text));

  it("in JSON text, also in JSON inside JSON, an escape is never part of the value", () => {
    let text = "to:\nada@x.com\t05321234567\r+905321234567\n0532 123 45 67\n+90 532 123 45 67\nTR330006100519786457841326 é05321234568 \u0001b@x.io";
    const values = ["ada@x.com", "05321234567", "+905321234567", "0532 123 45 67", "+90 532 123 45 67", "TR330006100519786457841326", "b@x.io"];
    for (let depth = 0; depth < 4; depth++) {
      expect(valuesOf(text)).toEqual(values);
      text = JSON.stringify({ text });
    }
    expect(valuesOf(String.raw`CORP\ada@x.com CORP\bob@x.com`)).toEqual(["ada@x.com", "bob@x.com"]);
  });

  it("a sum, a date and a decimal stay", () => {
    for (const text of ["1,234,567.89", "3,14159265358979", "12/05/2024 24/12/2026", "1/2, 3/4", "f(x) = (1) + (2)", "(2024)"]) expect(one(text)).toBe(text);
  });

  it("the tag of the marks is one for the process, no function of the text, and a new one when it stands in it", () => {
    const tagOf = (masked: string) => /_([0-9a-f]{8})_/.exec(masked)![1]!;
    const tag = tagOf(one("ada@x.com"));
    expect(tagOf(one("another text, b@x.com"))).toBe(tag);
    const next = tagOf(one(`ada@x.com ${tag.toUpperCase()}`));
    expect(next).not.toBe(tag);
  });

  it("only a whole mark comes back, also inside a web address", () => {
    const mask = personalDataMask([]);
    const mark = mask.mask("a+b@x.com");
    expect(mask.restore(`https://x.io/?to=${encodeURIComponent(mark)}&n=%5BEMAIL_1%5D`)).toBe("https://x.io/?to=a%2Bb%40x.com&n=%5BEMAIL_1%5D");
    for (const text of ["rows[email_1]", "[EMAIL_1]", mark.slice(0, -1), mark.replace("_1]", "_2]")]) expect(mask.restore(text)).toBe(text);
  });

  it("a mark that already stands in the text keeps its own meaning, and an unknown one stays", () => {
    const text = "[EMAIL_1] [email_7] is not ada@x.com";
    const mask = personalDataMask([text]);
    const masked = mask.mask(text);
    const mark = /\[EMAIL_[0-9a-f]{8}_1\]/.exec(masked)![0];
    expect(masked).toBe(`[EMAIL_1] [email_7] is not ${mark}`);
    expect(mask.restore(`[EMAIL_1] [EMAIL_2] ${mark} ${mark.toLowerCase()}`)).toBe("[EMAIL_1] [EMAIL_2] ada@x.com ada@x.com");
    expect(personalDataMask([text]).mask(text)).toBe(masked);
  });

  it("another program has another tag, so nobody can try values against it", async () => {
    vi.resetModules();
    const other = (await import("../personal-data")).personalDataMask([]).mask("ada@x.com");
    expect(other).toMatch(/^\[EMAIL_[0-9a-f]{8}_1\]$/);
    expect(other).not.toBe(one("ada@x.com"));
  });

  it("long hostile text stays small, and twice the text takes about twice the time", () => {
    const run = (part: string, size: number) => {
      const text = part.repeat(size / part.length) + "!";
      const start = performance.now();
      expect(one(text).length).toBeLessThan(size * 5);
      return performance.now() - start;
    };
    for (const part of ["a", "a@", "1", "1 ", "+(1", "+1 ", "a.", "TR33 ", "\\", "a@a.", "a@a.co ", "0532 ", "_", "'", "[EMAIL_1]", "(1", "((", "\\u200b", "\u200b", "&#8203;", "a@a.co\u00ad", "1,", "1/", "_@", "...a@a.co ", "(+0(", "'", "!", "''a@a.co", "&#46;"]) {
      run(part, 100_000);
      // A busy machine slows one measurement down, not three in a row.
      let small = 0, large = 0;
      for (let i = 0; i < 3; i++) {
        small = run(part, 200_000);
        large = run(part, 800_000);
        if (large < 200 + 16 * small && large < 5_000) break;
      }
      expect(large, part).toBeLessThan(200 + 16 * small);
      expect(large, part).toBeLessThan(5_000);
    }
  }, 60_000);
});

