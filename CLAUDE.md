# CLAUDE.md — Braavolabs CLI

Ortak şirket/ürün/servis/durum bağlamı depo dışı yönetim belgelerindedir; gerekirse oradan oku. Teknik yöntemi model seçer; bu dosya işlem yetkisi üretmez. Yerel ürün ve güvenlik bilgileri aşağıdadır.

Tek `braavo` komutu: çok-modelli council (ask/cascade/savings, BYOK) + pipeline kontrolü (runs, steer, connections). Config: `~/.braavo`. Vizyon/durum: depo dışı yönetim belgeleri.


## Bilinmesi gerekenler
- **İç modül dizini hâlâ `src/forge/`** — KASITLI (rebrand 2026-07-18'de kullanıcı-görünür yüzeyler değişti, iç adlandırma korundu). Bu mevcut iç adlandırmadır; kullanıcı-görünür markayla karıştırılmaz.
- Mevcut CLI az bağımlılıklı tasarıma sahiptir; gerekli teknik değişimin yöntemi modele aittir.
- npm-publish ve native-signing adımları yalnız açık görev emriyle yapılır; hangi işlerin söz istediği depo dışı yönetim belgelerinde yazılıdır, bu dosya yeni kapı eklemez.
- npm trusted-publisher ayarı ve 2FA onayı npmjs.com'da npm hesap sahibinin adımlarıdır; ajanlar yapamaz; bu depoda npm jetonu saklanmaz; `npm publish` yine yalnız açık görev emriyle çalışır.
- Ana dal `main`; değişiklik PR akışıyla gider, birleştirme ortak girişteki ve yönetimdeki kurallara göre yapılır.
