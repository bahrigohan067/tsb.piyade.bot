# Piyade AI Bilgi Tabanı İnceleme ve Çelişki Raporu

**Tarih:** 2026-12-04  
**Kapsam:** `tsb.piyade.bot` mevcut bilgi tabanı, kod sabitleri ve yerel web sitesi deposu (`..\piyade.team.site`) ile yöneticinin sağladığı kanal/kural/site verilerinin karşılaştırılması.  
**Kaynak Önceliği:** Piyade AI'ın bilgi tabanında yönetici tarafından verilen kanal ve `#kurallar` metni **esas kaynak** kabul edilmiştir; botun veya web sitesinin mevcut çalışma kodlarına (`warningManager.js`, `piyade.team.site`) dokunulmamıştır.

---

## 1. İnceleme Özeti (Değişiklik Öncesi Durum)

- **Mevcut `knowledge/` Yapısı:** 3 manuel dosya (`manual/core.md`, `manual/site.md`, `manual/faq.md`) ve 7 otomatik üretilen dosya (`generated/activity-and-voice.md`, `commands.md`, `games-and-registration.md`, `piyade-ai.md`, `private-rooms.md`, `roles.md`, `warnings-and-rules.md`) vardı.
- **Tespit Edilen Sızıntı Riskleri (Düzeltildi):**
  1. `knowledge/generated/warnings-and-rules.md` herkese açık bir dosya olmasına rağmen yetkili kurallarını (**Y1–Y5**) ve yetkili uyarı kademelerini içeriyordu -> `scripts/build-knowledge.js` içinden kaldırılarak yalnızca `audience: staff` dosyalarına (`manual/staff.tr.md`, `manual/staff.en.md`) taşındı.
  2. `knowledge/manual/site.md` (satır 54) herkese açık bir dosya olmasına rağmen tüm `/yonetim/*` ve `/sohbet/moderasyon` yollarını listeliyordu -> herkese açık `site.md` dosyasından çıkarıldı ve yalnızca `site.json` + `audience: staff` / `audience: management` dosyalarına sınırlandı.
- **Arama ve Süzme Eksikleri (Düzeltildi):** `knowledgeBase.js` dosyasında `audience` ön-bilgisi desteği, `{{SITE}}`/`{{GUILD}}` yer tutucu çözümü ve tam-kural bütçesi yoktu. `security.js` tüm `<#kanalId>` etiketlerini koşulsuz etkisizleştiriyordu; artık kayıt defteri (`src/ai/registry.js`) ve canlı kullanıcı görünürlüğüyle doğrulanıyor.
- **Yerel Web Sitesi Deposu (`..\piyade.team.site`):** Başarıyla okundu (`server.js`, `config/roles.config.js`, `config/rules.config.js`, `config/menu.config.js`, `config/warnings.config.js`, `config/legal.config.js`, `routes/*.js`, `middlewares/auth.js`).

---

## 2. Tespit Edilen Çelişkiler ve Farklılıklar

### 2.1. Web Sitesi `/yonetim/*` Rol Erişimi Farkı (Kritik)
- **Yönetici Verisi (1f):** `/yonetim/uyari` ve `/yonetim/uyeler` sayfaları **"yetkili"** başlığı altında belirtilmiştir.
- **Web Sitesi Gerçek Kodu (`..\piyade.team.site`):**
  - `config/roles.config.js:35-38`: `MANAGEMENT_ROLES = [DEVELOPER (1561777507223601353), YONETMENLIK (1559614111128490044)]` olarak tanımlıdır.
  - `middlewares/auth.js`, `routes/admin.js:58,98`, `routes/galleryAdmin.js:108`, `config/menu.config.js:118-236`: `/yonetim/uyari`, `/yonetim/uyeler`, `/yonetim/anilar` ve `/yonetim/bildirimler` rotalarının tamamı `requireManagement` ile korunur.
  - **`🛡️| Yetkili` (`1568543109720317992`) rolü mevcut web sitesi kodunda `/yonetim/uyari` veya `/yonetim/uyeler` sayfalarına ERİŞEMEZ.**
  - Ek olarak `/yonetim/sunucular` ve `/yonetim/kvkk` **yalnızca Developer**, `/sohbet/moderasyon` ise **Community Official** rolüne açıktır.
  - Discord botu tarafında da `config.js:194-199` içindeki `WARNING_AUTHORITIES` dizisi `[DEVELOPER, FOUNDER, COMMUNITY_OFFICIAL, YONETMENLIK]` şeklindedir (`🛡️| Yetkili` burada da yoktur).
- **Bilgi Tabanında Uygulanan Çözüm:** `site.json` ve `staff.tr/en.md` dosyalarında `/yonetim/uyari` ve `/yonetim/uyeler` yetkili (`audience: staff`) erişiminde tutulurken `accessNote` alanına site kodundaki gerçek `Yönetmenlik / Developer` kısıtı açıkça yazılmıştır.

### 2.2. 15 Puan (Uyarı 5) Cezası: `Yasaklı` Rolü vs `| Askıda` Rolü
- **Yönetici Verisi (1d — Kurallar Kanalı, AI için esas):** `Uyarı 5 = 15 puan ve ek olarak 1 hafta Yasaklı rolü.`
- **Bot Kodu (`src/utils/warningManager.js:988-1002`):** Toplam 15 puana ulaşıldığında 1 hafta süreyle **`| Askıda`** (`1563922256525000895`) rolünü verir; `Yasaklı` (`1563926973707853884`) rolünü vermez.
- **Web Sitesi Kodu (`..\piyade.team.site\config\warnings.config.js:65-72`):** 15 puanda `7 Gün Hesap Askıya Alma (Discord: 1 Hafta @Askıda)` yazar.
- **Uygulanan Çözüm:** Bot/site koduna dokunulmadı; AI bilgi tabanında (`rules.tr/en.md`) Kurallar kanalındaki metin birebir (**1 hafta Yasaklı rolü**) kullanıldı.

### 2.3. M13 Tekrarında Kalıcı Yasak Otomasyonu
- **Yönetici Verisi (1d — Ek Not 5):** Etkinliklerde/kapışmalarda 3. taraf yazılım kullanımı **tekrarlanırsa** sunucudan kalıcı yasak.
- **Bot & Site Kodu (`warningManager.js:146-156`, `rules.config.js:200-215`):** Kodda yalnızca ilk ihlaldeki `1 Gün Timeout` otomatik tanımlıdır; tekrarında otomatik kalıcı yasak uygulaması yoktur (yetkili tarafından manuel uygulanır).

### 2.4. 1 Ay Kuralı (Otomatik Af) Ayrıntısı
- **Yönetici Verisi (1d — Ek Not 1):** `1 ay boyunca herhangi bir uyarı almazsa uyarı geçmişi sıfırlanır (otomasyonla takip edilir).`
- **Bot Kodu (`warningManager.js:1617-1655`):** Son uyarıdan **30 gün** sonra aktif `points = 0`, `tier = 0` yapılır ve `Uyarı 1–5` rolleri kaldırılır; ancak arşiv geçmiş kayıtları (`history`), `totalWarnings` ve `staffWarnings` silinmez.
- **Eski Üretilen Dosya Hatası (Düzeltildi):** Önceki `scripts/build-knowledge.js:252` yanlış şekilde *"1 kademe düşürülür"* yazıyordu -> *"1 ay (30 gün) boyunca uyarı alınmazsa uyarı geçmişi/puanı sıfırlanır"* olarak düzeltildi.

### 2.5. Web Sitesi `/anilar` Rotası
- **Site Kodundaki Durum:** Ayrı bir `/anilar` HTML sayfası **yoktur**. Anılarımız şeridi doğrudan anasayfada (`{{SITE}}/`) yer alır (`/anilar/api/liste` yalnızca JSON veri ucudur; yönetim sayfası `{{SITE}}/yonetim/anilar`dır). `site.json` ve `site.md` buna göre yalnızca gerçek rotalarla oluşturuldu.

---

## 3. `activity.config.js` Kaynaklı Oyun Ses Kanalları (11 Kanal)

Yönetici listesinde oyun ses kanalları verilmediği için `activity.config.js` dosyasından okunarak `"oyun ses kanalları"` alt grubuyla `src/ai/registry.js` içine otomatik eklendi:

| Oyun / Aile | Kanal Adı | Kanal Kimliği | Çalışma Zamanı Durumu |
| --- | --- | --- | --- |
| Roblox (Genel) | OTHER GAMES | `1571913882707165216` | *Denenmedi (canlı Discord gerekli)* |
| Roblox / TSB | The Strongest Battlegrounds | `1571912346773885050` | *Denenmedi (canlı Discord gerekli)* |
| Roblox / B&B | Bonk & Block | `1571912742116401266` | *Denenmedi (canlı Discord gerekli)* |
| Roblox / Apeirophobia | Apeirophobia | `1571920790918664324` | *Denenmedi (canlı Discord gerekli)* |
| Roblox / SCP | SCP Roleplay | `1572944084899733727` | *Denenmedi (canlı Discord gerekli)* |
| Roblox / Jailbreak | Jailbreak | `1571913130684973177` | *Denenmedi (canlı Discord gerekli)* |
| Roblox / ER:LC | ER:LC | `1571913477302390834` | *Denenmedi (canlı Discord gerekli)* |
| Zula | Zula | `1571914184860504074` | *Denenmedi (canlı Discord gerekli)* |
| Minecraft | Minecraft 1 | `1571914836248363169` | *Denenmedi (canlı Discord gerekli)* |
| Minecraft | Minecraft 2 | `1571914899569778698` | *Denenmedi (canlı Discord gerekli)* |
| CS2 | CS2 | `1571915418728271973` | *Denenmedi (canlı Discord gerekli)* |

> **Not:** Bot canlı sunucuda başladığında veya `/ai bilgi-yenile` çalıştırıldığında bu 11 oyun ses kanalı ve kayıt defterindeki diğer 25 kanal otomatik olarak sunucuda doğrulanır; silinmiş veya erişilemeyen bir kanal varsa konsola tek satır uyarı düşülür ve `/ai durum` ekranında raporlanır.

---

## 4. Doğrulanamayan Maddeler (Canlı Ortam Gerekli)

- Tüm 36 kayıtlı kanal kimliğinin canlı Discord sunucusunda (`1559313292651008040`) varlığı, kanal tipi uyumu (`text`/`forum`/`voice`), güncel kanal adları ve botun `ViewChannel` izni **yerel ortamda denenmedi** (bot çalıştırıldığında otomatik doğrulanacak).
- `AI_STAFF_ROLE_IDS`, `AI_MANAGEMENT_ROLE_IDS`, `AI_DEVELOPER_ROLE_IDS` rollerinin canlı sunucuda mevcut olup olmadığı **yerel ortamda denenmedi** (açılışta otomatik kontrol eklendi).
- Gerçek Discord thread ortamında `[📍 Kanal Rehberi]` butonunun mobil/masaüstü görünümü ve gerçek Gemini API ile canlı cevap üretimi **denenmedi** (tüm akışlar sahte sağlayıcı ve birim testleriyle doğrulandı).

---

## 5. Yönetimden Netleştirilmesi İstenen Bilgiler

1. **Web Sitesi `/yonetim/uyari` ve `/yonetim/uyeler` Erişimi:** Genel `🛡️| Yetkili` rolüne sitedeki `/yonetim/uyari` ve `/yonetim/uyeler` sayfalarını açmayı planlıyor musunuz, yoksa yalnızca `Yönetmenlik` ve `Developer` erişiminde mi kalacak?
2. **Ek Yönetim / Yardımcı Roller:** `FOUNDER` (`1559567065130737664`), `Community Official` (`1570767625188016259`), `Başvuru Yetkilisi` (`1559625308737507358`) ve `Mesaj Denetimcisi` (`1563914587273953363`) rollerinin `AI_STAFF_ROLE_IDS` veya `AI_MANAGEMENT_ROLE_IDS` içine eklenmesini ister misiniz? (İsterseniz `.env` dosyasında bu iki değişkeni güncelleyerek kod değiştirmeden ayarlayabilirsiniz.)
3. **15 Puan Cezası Uyumu (`Yasaklı` vs `| Askıda`):** İleride botun `warningManager.js` kodunu `#kurallar` metnindeki `1 hafta Yasaklı` rolüne mi çekelim, yoksa `#kurallar` metni `| Askıda` olarak mı güncellenecek?
4. **Kodda Geçen Diğer İki Kanal:** `config.js` içinde tanımlı olan bot sabit ses kanalı (`1574115652443316365`) ve web geri bildirim log kanalı (`1570061735665078392`) bilerek kayıt defterine eklenmedi; bunların AI bilgi tabanında yer almasını ister misiniz?
