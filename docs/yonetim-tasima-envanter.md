# Yönetim Sunucusu Kanal Taşıma Envanteri

- **Ana Sunucu (`GUILD_ID`):** `1559313292651008040` *(değişmez; tüm üye/rol/takma ad/kayıt/uyarı verisi burada kalır)*
- **Yönetim Sunucusu (`MANAGEMENT_GUILD_ID`):** `1581738878061256948` *(yetkili kartları, paneller, loglar ve mağaza bildirimleri)*

## 1. Taşınan Yetkili Kanalları Eşlemesi

| Özelliğin Adı | Eski Kanal (Ana Sunucu) | Yeni Anahtar (`STAFF_CHANNELS`) | Yeni Kanal (Yönetim Sunucusu) |
|---|---|---|---|
| Kayıt Başvurusu | `1559621928187199488` (`STAFF_APPROVAL`) | `REGISTRATION_APPLICATIONS` | `1581741748294779021` (Kayıt Onay) |
| Uyarı Paneli | `1563923294602666125` (`WARNING_PANEL`) | `WARNING_PANEL` | `1581742664708137161` (Uyarı Panel) |
| Uygunsuz Kelime Logu | `1563911595590156361` (`PROFANITY_LOG`) | `BANNED_WORDS_LOG` | `1581742056806547628` (Yasaklı kelime) |
| Denetim Logu / Sistem Uyarıları | `1570045724580913152` (`WEB_AUDIT_LOG`, `REGISTRATION_EDIT_LOG`, `ECONOMY_LOG_CHANNEL_ID`, `ALERT_CHANNEL_ID`) | `AUDIT_LOG` | `1582445776217448499` (Denetim logları) |
| Mağaza Bildirimi (Shopier) | `1581069366231834744` (`SHOPIER.CHANNEL_ID`) | `STORE_NOTIFICATIONS` | `1581743616634654801` (Genel) |

> **Dokunulmayan Kanal:** **"Yetkili Kuralları"** (`1563924740710727882`) yalnızca `knowledge/manual/staff.tr.md`, `knowledge/manual/staff.en.md`, `knowledge/registry/channels.json` ve `tests/aiKnowledgeAndVisibility.test.js` içinde geçer; taşınmıyor ve değiştirilmiyor.  
> **Site Reposu (`..\piyade.team.site`):** Eski 5 kanal ID'sinden hiçbiri site reposunda **yok** (`0` eşleşme). Yalnızca yasal metinlerde genel `WARNING_LOG` / `REGISTRATION_EDIT_LOG` / `WEB_AUDIT_LOG` kavram adları geçiyor; somut kanal ID'si barındırmıyor.

---

## 2. Eski Kanal Kimliği ve Sabit Referans Envanteri

| Dosya : Satır | Ne Yapıyor? | Hangi Adımda Değişecek? |
|---|---|---|
| `config.js:25,29,31,35,37` | `CHANNELS` içinde 5 eski yetkili/log/panel kanal kimliği | Adım 1 (`MANAGEMENT_GUILD_ID`, `STAFF_CHANNELS`, `LEGACY_STAFF_CHANNELS`, `MANAGEMENT_PING`) |
| `config/economy.config.js:132-133` | Ekonomi şüpheli transfer / yönetici denetim `LOG_CHANNEL_ID` | Adım 2d |
| `config/integrations.config.js:96-100,112,217` | Shopier `CHANNEL_ID`, Shopier `ALERT_CHANNEL_ID`, YouTube `ALERT_CHANNEL_ID` | Adım 2d, 2e |
| `src/services/registrationService.js:765-766` | Discord kayıt başvurusu yetkili kartı gönderimi (`STAFF_APPROVAL`) | Adım 2a, 3, 4 |
| `src/services/siteApplicationService.js:408-413` | Google/Site kayıt başvurusu yetkili kartı & durum denetimi | Adım 2a, 3, 4 |
| `src/events/interactionCreate.js` *(onay/ret/panel/düğme)* | Kayıt onay/ret buton ve modalı; `guild` kullanımları | Adım 2a, 3, 4 |
| `src/api/routes/capabilities.js:79` | Site başvuru yetenek kontrolü (`STAFF_APPROVAL`) | Adım 2a |
| `src/commands/uyariPanel.js:34-35` | `/uyari-panel` komutu hedef kanal seçimi (`WARNING_PANEL`) | Adım 2b, 3, 4 |
| `src/utils/warningManager.js:367,1181-1872,1993,2040-2043` | Uyarı paneli kurma/güncelleme, hedef üye seçimi, yetki & ceza uygulaması, log/uyarılar (`WARNING_LOG` ana sunucuda kalır) | Adım 2b, 3, 4 |
| `src/utils/moderationManager.js:230,271-275` | Küfür / yasaklı kelime tespit logu (`PROFANITY_LOG`) | Adım 2c, 3 |
| `src/commands/kayitDuzenle.js:9,593,735-742,1304-1306` | `/kayıt-düzenle` detaylı denetim logu (`REGISTRATION_EDIT_LOG`) | Adım 2d |
| `src/api/utils/auditLogger.js:5,10` | Web sitesi yönetim denetim logları (`WEB_AUDIT_LOG`) | Adım 2d |
| `src/commands/dilSifirla.js:68` | `/dil-sifirla` denetim logu gönderimi | Adım 2d |
| `src/commands/ai.js:43` | `/ai` Developer komutları denetim logu | Adım 2d |
| `src/ai/aiManager.js:2305` | Piyade AI saatlik yapılandırma uyarısı | Adım 2d |
| `src/economy/economyService.js:377` | Ekonomi yönetim ve şüpheli transfer log kanalı | Adım 2d |
| `src/events/guildMemberAdd.js:33` | `Kayıtsız` rolü eksik uyarısı | Adım 2d |
| `src/integrations/youtube/index.js:374` | YouTube RSS/gönderim sistem sağlık uyarısı | Adım 2d |
| `src/integrations/shopier/index.js:558,596,615` + `notifier.js:8,145,157` + `commands/entegrasyon.js` | Shopier sipariş/iade/uyarı kanalı, para emojisi ve ping modu (`STORE_NOTIFICATIONS`, `AUDIT_LOG`) | Adım 2d, 2e, 3, 4 |
| `src/integrations/shopier/format.js` | Sipariş embed'inde etiket/kanal/yönetim rolü biçimi | Adım 2e |
| `src/events/channelDelete.js` & `src/utils/privateRoomManager.js` | Kanal silinme olayı (eski kanallar silinirse uyarı/yeniden kurma yok) | Adım 6 |
| `src/events/ready.js` | Açılış doğrulamaları + bekleyen kartların taşınması | Adım 1c, 5 |
| `knowledge/registry/channels.json`, `knowledge/manual/staff.*.md`, `knowledge/manual/management.*.md`, `knowledge/generated/*`, `src/ai/registry.js`, `src/ai/security.js`, `scripts/*` | Piyade AI bilgi tabanı, `guildId: 1581738878061256948`, tam URL görünürlük ve çıktı izin listesi | Adım 7 |
| `README.md`, `tests/*.test.js` (`aiKnowledgeAndVisibility`, `kayitDuzenle`, `shopierIntegration`, `siteApplications`, `googleMemberApi`, `multiGameRegistration`, `piyadeAi`, `aiResilience`, `i18nLanguage`, `errorFixes`, `apiSmoke`, `economy*`) | Dokümantasyon ve test ortamı sahte kanal kimlikleri / iki sunucu testleri | Adım 7, 8 |

---

## 3. Adım 3 & Adım 4 Uygulama Değişiklik İzi *(Adım 3 sırasında doldurulacaktır)*

*(Bu bölüm Adım 3 ve Adım 4 uygulandıkça güncellenir.)*


## Adım 3 — Ana Sunucu İşlemleri (K1) Değişiklik Kaydı

| Dosya:Satır | Eski Kullanım | Yeni Kullanım (K1) | Açıklama |
| --- | --- | --- | --- |
| `src/events/interactionCreate.js:1100-1335` (`handleApprove`) | `interaction.guild.members.fetch`, `interaction.guild.roles.cache`, `interaction.guild.channels.fetch` | `mainGuild = resolveMainGuildForInteraction(interaction)` (`getMainGuild`), `mainGuild.members.fetch` (`"Bu üye ana sunucuda bulunamadı."`), `mainGuild.roles.cache`, `mainGuild.channels.fetch` | Onay rolleri, takma ad, DM ve başvuru thread silme işlemleri her zaman ana sunucuda çalışır; onaylayan yetkili K3 biçimindedir |
| `src/events/interactionCreate.js:1395-1505` (`handleRejectModalSubmit`) | `interaction.guild.members.fetch`, `interaction.guild.channels.fetch(staffChannelId \| threadId)` | `mainGuild.members.fetch`, kart için `interaction.client.channels.fetch` + thread için `mainGuild.channels.fetch` | Reddedilen üye DM/thread işlemleri ana sunucuda, yetkili kartı güncellemesi yönetim kanalında yapılır |
| `src/commands/kayitDuzenle.js:811-1515` | `interaction.guild.members.fetch`, `interaction.guild.roles.cache`, `interaction.guild.id` | `mainGuild = resolveMainGuildForEdit(interaction)` (`getMainGuild`), `mainGuild.members.fetch`, `mainGuild.roles.cache`, `mainGuild.id` | `/kayıt-düzenle` ve `ke_retry` işlemleri ana sunucu üyesi ve rolleri üzerinde yürütülür |
| `src/commands/dilSifirla.js:46` | `interaction.guild` | `getMainGuild(interaction.client, config.GUILD_ID) \|\| interaction.guild` | `/dil-sifirla` English rol kaldırma ve üye arama ana sunucuda yapılır |
| `src/commands/sesAktarma.js:144-169` | `interaction.guild` | `mainGuild = getMainGuild(interaction.client, config.GUILD_ID) \|\| interaction.guild` | `/ses-aktarma` Kanal 1 adı ve durum duyurusu ana sunucuda çalışır |
| `src/services/siteApplicationService.js:112` | `interaction.member.displayName` | `getMainMember(interaction.client, config.GUILD_ID, uid)` öncelikli ad çözümleme | Site Google başvurusunu onaylayan/reddeden yetkilinin görünen adı ana sunucu üyesinden okunur |
| `src/utils/warningManager.js:289-1885` (Adım 2b) | `interaction.guild.members`, `interaction.guild.roles`, `WARNING_LOG` | `resolveMainGuildFromInteraction`, `mainGuild.members`, `mainGuild.roles`, `mainGuild` `WARNING_LOG` | Uyarı verme, kanıt ekleme ve `/uyari-iptal` ana sunucuda işlenir |
| `src/integrations/shopier/notifier.js:110-120` (Adım 2e) | `this._guild.members` | `getMainGuild` ile `_resolveMemberDisplayName` ve `mainMember` | Shopier kartında ilgilenen/tamamlayan üye adı ana sunucudan okunur |


## Adım 4 — Ana Sunucu Yetki Kontrolü (K2) Değişiklikleri

| Dosya | Eski Kontrol | Yeni K2 Kontrolü |
| :--- | :--- | :--- |
| `src/events/interactionCreate.js` | `hasRegistrationStaffPermission(interaction.member)` | `hasMainRegistrationStaffPermission` (`getMainMember` + `userHasAnyMainRole`, `handleRejectModalSubmit` dahil) |
| `src/services/siteApplicationService.js` | `hasSiteApplicationStaffPermission(interaction.member)` | `hasMainSiteApplicationStaffPermission` (`getMainMember` + `userHasAnyMainRole`, onay/red butonları ve modal) |
| `src/commands/kayitDuzenle.js` | `hasDeveloperRole(interaction.member)` | `hasMainDeveloperRole` (`userHasAnyMainRole` ile ana sunucudan sıkı Developer kontrolü) |
| `src/commands/ai.js` | `isStrictDeveloper(interaction)` | `isMainStrictDeveloper` + `mainGuild` panel/kayıt defteri aktarımı |
| `src/commands/ekonomi.js` | `isStrictEconomyDeveloper(interaction.member)` | `isMainStrictEconomyDeveloper` + `mainGuild` aktarımları |
| `src/economy/ui.js` | `isStrictEconomyDeveloper(interaction.member)` | `userHasAnyMainRole` ile ana sunucu Developer kontrolü (`eco_adm_ok:`) |
| `src/commands/entegrasyon.js` | `isStrictDeveloper(interaction.member)` | `isMainStrictDeveloper` (`userHasAnyMainRole` ile ana sunucu Developer kontrolü) |
| `src/commands/sesAktarma.js` | `hasSesAktarmaAuthority(interaction.member)` | `hasMainSesAktarmaAuthority` (`userHasAnyMainRole` ile ana sunucu Developer kontrolü) |
| `src/commands/dilSifirla.js` | `hasLanguageResetAuthority(interaction.member)` | `hasMainLanguageResetAuthority` (`getMainMember` + `userHasAnyMainRole`) |
| `src/commands/veriSifirla.js` | `isDeveloper(interaction.member, interaction.guild)` | `isMainVeriSifirlaDeveloper` (ana sunucu sahibi veya ana sunucu Developer + `mainGuild` sıfırlama) |
| `src/commands/kayitBilgi.js` | `interaction.member.roles.cache` / `permissions` | `getMainMember` + `userHasAnyMainRole` ile ana sunucudan yetkili kontrolü |


## Adım 5 — Bekleyen Kayıt Kartlarının Yönetim Sunucusuna Taşınması

| Dosya | Değişiklik | Açıklama |
| :--- | :--- | :--- |
| `src/utils/database.js` | `getDbPath()`, `getAllActiveApplications()` eklendi | Tek seferlik `.bak-yonetim-tasima` yedeği ve bekleyen Discord başvurularını okuma yardımcıları |
| `src/services/managementMigration.js` | `migratePendingCardsToManagement` oluşturuldu | Yalnızca yeni kanala geçmemiş `pending` Discord ve Site kartlarını taşır, kimlikleri günceller, eski kartı sessizce siler |
| `src/events/ready.js` | Açılış akışına bağlandı | `siteApplicationService.initForGuild` bakımından hemen sonra idempotent taşıma çalışır |


## Adım 6 — Eski Kanalların Silinmesine Karşı Koruma (K5) ve Kod Taraması

- `src/events/channelDelete.js` yalnızca `privateRoomManager.handleChannelDelete(channel)` çağırır; bu işlev de yalnızca `this.db.isPrivateRoomChannel(channelId)` doğruysa çalışır. Eski 5 yetkili kanalından biri silinse bile hiçbir panel yeniden kurma, kanal oluşturma veya uyarı tetiklenmez.
- `index.js`, `config.js`, `config/` ve `src/` taramasında 5 eski kanal kimliğinin yalnızca `config.js` içindeki `LEGACY_STAFF_CHANNELS` tanımında kaldığı doğrulandı (sıfır başka eşleşme).
- Eski kanal veya mesaj silinmiş olsa dahi `warningManager.js`, `moderationManager.js`, `auditLogger.js`, `siteApplicationService.js`, `shopier/notifier.js` ve `managementMigration.js` sessizce hata yakalayıp çökmeden çalışmaya devam eder.


## Adım 7 — Bilgi Tabanı, Kayıt Defteri, Çıktı Temizleme ve Dokümantasyon

- `knowledge/registry/channels.json`: 4 taşınmış kanal yeni yönetim sunucusu kimlikleri + `guildId: "1581738878061256948"` ile güncellendi, 5. taşınan kanal (`1581743616634654801`, `Genel — Mağaza Bildirimleri`) eklendi; **Yetkili Kuralları** (`1563924740710727882`) değiştirilmedi.
- `knowledge/manual/{staff,management}.{tr,en}.md`: Eski `<#...>` ve eski kimlikler kaldırıldı, `https://discord.com/channels/{{MGMT_GUILD}}/<id>` tam bağlantıları ve yönetim sunucusu açıklaması yazıldı.
- `src/ai/knowledgeBase.js`, `src/ai/registry.js`, `src/ai/security.js`, `src/ai/aiManager.js`, `scripts/scan-knowledge.js`: `{{MGMT_GUILD}}` yer tutucusu, çift sunuculu `validateWithGuild`/`resolveMemberChannelVisibility`, yönetim kanalları için `<#id>` yerine tam bağlantı zorunluluğu ve `scan-knowledge.js` çift sunucu desteği eklendi.
- `README.md`, `.env.example`, `tests/aiKnowledgeAndVisibility.test.js` güncellendi; `npm run ai:knowledge` ve `node scripts/scan-knowledge.js` 25/25 temiz geçti.
- Yerel web sitesi deposu (`..\piyade.team.site`) tarandı: üretim kodunda eski Discord kanal kimliği veya taşınan Discord kanal bağlantısı bulunmadığı için site reposunda değişiklik gerekmedi.


## Adım 8 — Çift Sunucu Testleri (`tests/managementGuild.test.js`)

- `tests/managementGuild.test.js`: Ana sunucu (`1559313292651008040`) + Yönetim sunucusu (`1581738878061256948`) sahte ortamlarıyla 8 uçtan uca test eklendi:
  1. `config.MANAGEMENT_GUILD_ID`, 5 `STAFF_CHANNELS` kimliği, kaldırılan `CHANNELS` anahtarları, `crossGuild.js` / `staffChannels.js` SHA-256 doğrulaması ve kod taraması (`index.js`, `config/`, `src/`).
  2. `validateManagementChannelsOnStartup` ve eksik kanal uyarı sınırı (saatte 1).
  3. Discord ve Google Site kayıt onay/red K1 + K2 + K3 + ana sunucudan çıkan üye durumu.
  4. `/uyari-panel` tek kopya, `🔍 Üye Bul` modalı (tek eşleşme + çoklu `StringSelect`), K2 reddi.
  5. `moderationManager` yönetim sunucusu muafiyeti + K3 tam URL logu, `resolveManagementAlertMentions`, `/ses-aktarma`, `/dil-sifirla`, `/kayıt-düzenle` K1/K2 doğrulaması.
  6. Shopier `STORE_MODE` (`everyone`/`roles`/`none`), ana sunucu buton yetkisi ve silinmiş eski kanal toleransı.
  7. `migratePendingCardsToManagement` tek seferlik `.bak-yonetim-tasima` yedeği ve idempotent taşıma.
  8. `channelDelete` koruması ve Piyade AI çift sunucu görünürlük + URL/tag temizliği.
