import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { catalogue } from "../locale";

/** Turkish product text speaks to the reader as "siz" . */

const PRONOUNS = ["sen", "seni", "sana", "senin", "sende", "senden", "kendin", "kendine", "kendini", "kendinden"];

/** Second person singular verb and condition endings. */
const ENDINGS = /(yorsun|abilirsin|ebilirsin|m[ae]zsin|ys[ae]n|[ıiuü]rs[ae]n|[ae]rs[ae]n|m[ae]zs[ae]n|m[ae]d[ıi]n)$/;

/** Words the product used to address one person with, which have no other reading in its texts. */
const WORDS = `aboneliklerinden aboneliklerine aboneliklerini abonesin adresin adımların akışına alabilirsin almaların almalarından alman altyapında alırsın anahtarların anahtarlarında anahtarlarınla anlattığın anlatırsın aramanla arkadaşınla ayarla açabilirsin açtığın açışında bahset bas bastığında bağlantını bağlayabilirsin bağlıyorsan başla başlatamazsın başlattıysan başlattığın başlayasın bekle belgelerine bilgilendirileceğini bilgilerini bilgisayarlarının bilgisayarındaki bilgisayarındakiyle bilgisayarından bilgisayarının bul bununla bütçen bütçenden cevabın cevabını cevabının demeden denediysen denediğini deneyebilirsin deneyini dersen devret değilsin değişebilir değiştirebilirsin dokun donanımında dondur düzelt düzenle edebilirsin edeceğini ediyorsun ekibinde eklediğin ekleyebilirsin engellediğin faturanı fikrini filtrelerini geldin gidecek girdiğin gördün gördüğün göreceksin göremediğin görseller güncelle güvendiğin harmanla hatırladın hatırlamak hatırlayabilir hazırsın hesabın hesabını ihtiyacın ihtiyacına imzalamanı imzan incelemeni incelersin inceleyebilirsin indir istedin istediğin istediğini istemediysen istersen isteyebilirsin istiyorsun izleyebileceğin işini kanallarını kapatabilirsin kararın kararınla kararını kararının kaybedersen kaydettiğin kaydolmadıysan kaydır kendin kendinden kimliğin kitleni kodların koltuğun kopyala koydun kutunu listendeyse mesajların misin modelinle modellerin modellerine modellerini modellerinle nişini okuyabilirsin olduğun onayladın onayladıysan onayladığından onaylarsan onaylarsın onaylarını onayını otomasyonların otomasyonlarını otomasyonunun oturumlarından parolanı paylaşma postanı reddedebilirsin reddedersen reddettin saatinle sakla sakladığın sana sayabilirsin sağlayıcın sağlayıcına sektörün sen senden seni senin sesler seçeneğin seçimin seçtiğin seçtiğinde silebilirsin sohbetinden sonlandırabilirsin soruların söyleyebilirsin sözlerinle sıfırlayabilirsin sınırın takımın tanımla tarayıcında tekrarla telefonunda telefonundaki telefonunu temizle tercihin tercihini tercihlerini terminalinde tıkla ulaştın uygulamaların uygulaman uygulamandaki uygulamanı verdin verdiğin verdiğinden verebileceğin verebilirsin verilerin verini verirsen verirsin vermezsin yanıtın yanıtının yaparsın yapmadıysan yapmaman yapman yaptın yapılandır yapılandırdığın yapılandırmanı yapıştır yazabilirsin yazdığın yerleştir yetkin yetkini yineleyebilirsin yöneticinle yükleyebilirsin yüzünle çalışmalarına çalıştırdığın çalıştırmalarına çekebilirsin çevirebilirsin çevrimdışısın çevrimiçisin çıktıların öde ödememen özelleştirebilirsin şifren şifreni şirketini`.split(/\s+/);

/** A bare imperative that ends a sentence ("Tekrar dene."). A button label has no full stop. */
const IMPERATIVE = /(?<![\p{L}])(aç|al|ara|ayarla|bağla|bak|başla|başlat|bekle|belirt|bul|çalıştır|çıkar|değiştir|dene|devret|doğrula|dokun|dön|durdur|düzelt|düzenle|ekle|eşleştir|et|gir|git|gönder|güncelle|imzala|incele|indir|iste|izle|kaldır|kapat|kaydet|kopyala|kullan|kur|oku|oluştur|onayla|paylaş|reddet|sakla|seç|sil|sıfırla|sor|söyle|tanımla|tara|temizle|tıkla|tut|ver|yap|yapıştır|yapılandır|yanıtla|yaz|yenile|yönet|yükle|yükselt)(?=[.!;](\s|$))/iu;

const lower = (text: string) => text.toLocaleLowerCase("tr");

/** Possessives that only a phrase tells apart from a third person ("its"). */
const PHRASES = [
  "ajanlarının onayınızı", "program yanıtını okur", "bilgisayarını kullanmasına", "çalıştırmaların arasında",
  "yanıtına ihtiyaç", "girdine ihtiyacı", "kararına ihtiyacı", "cihazının apns", "çalıştırmalarını ve onaylarınızı",
  "anahtarlarını ve yerel", "kuruluşun imzaladı", "^telefonunda$",
];

function addressesWithSen(text: string): string | undefined {
  const words = lower(text).match(/\p{L}+/gu) ?? [];
  const word = words.find((w) => !NOT_ADDRESS.has(w) && (PRONOUNS.includes(w) || WORDS.includes(w) || ENDINGS.test(w)));
  return word ?? lower(text).match(IMPERATIVE)?.[0] ?? PHRASES.find((p) => new RegExp(p, "u").test(lower(text)));
}

const NOT_ADDRESS = new Set<string>([]);

// Names of what a command or a confirmation does, in the short label form.
const EXCEPT = new Set<string>([
  "Web sayfalarındaki değişiklikleri izle; model yalnız bir şey değiştiğinde çalışır",
  "“{0}” aracının {2} tarihine kadar en çok {1} harcamasına izin ver; modeller: {3}",
]);

type Found = [string, string];
const isText = (n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);

/** Every literal part of the text under a node. */
function literals(node: ts.Node, out: string[] = []): string[] {
  if (isText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
  ts.forEachChild(node, (child) => { literals(child, out); });
  return out;
}

/** The Turkish texts written beside the catalogue: `tr` entries and `tr ? …` branches. */
function turkishTexts(name: string): Found[] {
  const code = readFileSync(`src/${name}`, "utf8");
  // Only these words lead to a text below; a file without them need not be parsed, which is most of the time this test takes.
  if (!/locale/.test(name) && !/\b(?:tr|turkish)\b/.test(code)) return [];
  const source = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
  const out: Found[] = [];
  const add = (node: ts.Node) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    for (const text of literals(node)) out.push([`${name}:${line}`, text]);
  };
  (function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === "tr") add(node.initializer);
    else if (ts.isConditionalExpression(node) && /^(tr|turkish|(language\.)?locale === "tr")$/.test(node.condition.getText(source))) add(node.whenTrue);
    // A locale table row: one text per locale, Turkish second.
    else if (/locale/.test(name) && ts.isArrayLiteralExpression(node) && node.elements.length >= 8 && isText(node.elements[0]!) && isText(node.elements[1]!)) add(node.elements[1]!);
    ts.forEachChild(node, visit);
  })(source);
  return out;
}

const sources = (readdirSync("src", { recursive: true }) as string[])
  .filter((name) => name.endsWith(".ts") && !name.includes("__tests__") && !/\.test\./.test(name));

describe("Turkish texts say siz", () => {
  const found = (texts: Found[]) => texts.flatMap(([where, text]) => {
    const word = EXCEPT.has(text) ? undefined : addressesWithSen(text);
    return word ? [`${where}: ${word}`] : [];
  });

  it("in the catalogue", () => {
    expect(found(Object.entries(catalogue.tr))).toEqual([]);
  });

  it("in texts outside the catalogue", () => {
    const texts = sources.flatMap(turkishTexts);
    expect(texts.length).toBeGreaterThan(100);
    expect(found(texts)).toEqual([]);
  });
});
