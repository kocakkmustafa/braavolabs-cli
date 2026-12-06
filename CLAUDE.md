# CLAUDE.md — Braavolabs CLI

Ortak şirket/ürün/servis/durum bağlamı için önce [YULAlab ortak girişini](../../../AGENTS.md) oku. Teknik yöntemi model seçer; bu dosya işlem yetkisi üretmez. Yerel ürün ve güvenlik bilgileri aşağıdadır.

Tek `braavo` komutu: çok-modelli council (ask/cascade/savings, BYOK) + pipeline kontrolü (runs, steer, connections). Config: `~/.braavo`. Vizyon/durum: `../VENTURE.md` + `../workspace/` defterleri.


## Bilinmesi gerekenler
- **İç modül dizini hâlâ `src/forge/`** — KASITLI (rebrand 2026-07-18'de kullanıcı-görünür yüzeyler değişti, iç adlandırma korundu). Bu mevcut iç adlandırmadır; kullanıcı-görünür markayla karıştırılmaz.
- Mevcut CLI az bağımlılıklı tasarıma sahiptir; gerekli teknik değişimin yöntemi modele aittir.
- npm-publish ve native-signing adımları yalnız açık görev emriyle yapılır; hangi işlerin söz istediği ortak girişte (Anayasa §3) yazılıdır, bu dosya yeni kapı eklemez.
- Ana dal `main`; değişiklik PR akışıyla gider, birleştirme ortak girişteki ve yönetimdeki kurallara göre yapılır.
