# Piyade | Çok Oyunlu Topluluk Discord Botu 🛡️🎮

Bu bot, **Piyade** oyuncu topluluğu için geliştirilmiş; **Roblox**, **CS2**, **Zula** ve **Minecraft** oyunlarını destekleyen, çift dilli (**Türkçe & İngilizce**) ve güvenli REST API bağlantılı Discord yönetim botudur.

---

## 🏛️ Yönetim Sunucusu Mimarisi (`MANAGEMENT_GUILD_ID`)

Bot aynı anda **Ana Sunucu** (`1559313292651008040`) ve **Yönetim Sunucusu** (`1581738878061256948`) üzerinde tam yetkili olarak çalışır. Üyelerle ilgili tüm herkese açık kanallar, kayıt kanalı ve özel thread'ler ana sunucuda kalırken; 5 iç yetkili/yönetim/bildirim kanalı `config.STAFF_CHANNELS` üzerinden yönetim sunucusunda toplanmıştır:

| Görev (`config.STAFF_CHANNELS`) | Yönetim Sunucusu Kanalı | Eski Ana Sunucu Kanalı (`LEGACY_STAFF_CHANNELS`) |
| :--- | :--- | :--- |
| `REGISTRATION_APPLICATIONS` | `1581741748294779021` (**Kayıt Onay**) | `1559621928187199488` *(Kayıt Başvuru)* |
| `WARNING_PANEL` | `1581742664708137161` (**Uyarı Panel**) | `1563923294602666125` *(Uyarı Panel)* |
| `BANNED_WORDS_LOG` | `1581742056806547628` (**Yasaklı kelime**) | `1563911595590156361` *(Uygunsuz Kelime)* |
| `AUDIT_LOG` | `1582445776217448499` (**Denetim logları**) | `1570045724580913152` *(Denetim Logu)* |
| `STORE_NOTIFICATIONS` | `1581743616634654801` (**Genel — Mağaza Bildirimleri**) | `1581069366231834744` *(Mağaza Bildirimi)* |

### Çift Sunucu Güvenlik Kuralları (K1–K5)
* **K1 — Ana Sunucu İşlemleri:** Yönetim sunucusundan basılan tüm onay/red, uyarı, `/kayıt-düzenle`, `/dil-sifirla`, `/ses-aktarma` ve `/veri-sifirla` işlemleri daima ana sunucu nesnesi (`getMainGuild`) üzerinden yürütülür; üye ana sunucuda yoksa işlem reddedilir.
* **K2 — Ana Sunucu Yetki Doğrulaması:** Buton/modal ve yetkili komutlarının yetki kontrolleri tıklayan kişinin **ana sunucudaki** rolleri üzerinden (`userHasAnyMainRole` / `getMainMember`) yapılır; yönetim sunucusundaki roller veya yöneticilik tek başına sayılmaz.
* **K3 — Cross-Guild Biçimlendirme:** Yönetim sunucusuna atılan kart ve loglarda ana sunucuya ait `<#kanal>` veya `<@&rol>` etiketleri bozuk görüneceği için bunların yerine tam kanal URL'si (`channelUrl`/`messageUrl`), düz rol adı ve üye için `<@id> (Görünen Ad (@kullanıcıadı) • ID)` yazılır. Uyarı Paneli'nde `UserSelectMenu` yerine **🔍 Üye Bul** butonu kullanılır.
* **K4 — Tek Merkez:** Tüm yetkili kanalları `config.STAFF_CHANNELS` ve `src/utils/staffChannels.js` üzerinden okunur.
* **K5 — Eski Kanal Güvenliği:** Eski 5 kanal silinse bile bot çökmez, kanalı yeniden açmaz ve ilk açılışta bekleyen (`pending`) Discord/Site kayıt kartlarını yedeğini (`.bak-yonetim-tasima`) alarak idempotent şekilde yeni kanala taşır.
* **Not:** **Yetkili Kuralları** (`1563924740710727882`) ana sunucuda kalmaya devam eder. Mağaza/kayıt/yasaklı-kelime/uyarı pingleri `config.MANAGEMENT_PING` (`STORE_MODE`, `STORE_ROLE_IDS`, `REGISTRATION_ROLE_IDS`, `BANNED_WORDS_ROLE_IDS`, `ALERT_ROLE_IDS`) üzerinden yönetilir.

---

## 🚀 Başlıca Özellikler

### 1. 🎮 Oyun Bazlı Çoklu Kayıt Sistemi (TR / EN)
* **Kayıt Paneli (`/kayit-paneli` ve açılışta otomatik güncelleme):**
  - İki dilli (`TR` + `EN`) tek panel üzerinden **`✅ Kayıt Ol (Türkçe)`** (`btn_kayit_ol`) ve **`🇬🇧 Register (English)`** (`btn_kayit_ol_en`) butonlarıyla çalışır.
  - Bot yeniden başlatıldığında mevcut paneli buton `customId`'siyle tanıyıp günceller; ikinci bir panel açmaz.
* **Adım Adım Kayıt Akışı (Durumsuz `customId` Bitmask Tasarımı & Akış İçi Dil Değiştirme):**
  1. **Oyun Seçimi:** Üye oynadığı oyunları (`🧱 Roblox`, `🔫 CS2`, `🪖 Zula`, `⛏️ Minecraft`) butonlarla seçer (birden fazla seçebilir, her oyuna en fazla bir kez basılır; `🔄 Sıfırla` ile sıfırlanabilir, `✅ Devam` ile ilerlenir).
  2. **Cinsiyet Seçimi:** Açılır menüden `👦 Erkek` / `👧 Kız` seçilir.
  3. **Anket Modalı:** Ad / Takma ad ve yalnızca seçilen oyunların kullanıcı adları istenir. Hata durumunda `🔁 Tekrar dene` butonu girilen değerleri **10 dakika** boyunca hatırlayarak formu yeniden doldurur.
  4. **Akış İçi Dil Değiştirme:** Her adımda ve hata ekranında `🇹🇷 Türkçe` / `🇬🇧 English` (`reg_lang:...`) butonu yer alır. Bu buton veya `btn_kayit_ol_en` veritabanına kalıcı yazmaz; yalnızca o anki kayıt oturumunun dilini değiştirir.
  4. **Güvenlik ve Roblox Doğrulaması:**
     - Tüm alanlarda küfür filtresi, mention/URL/davet engeli ve anlamsız metin kontrolü uygulanır. Kullanıcı başına **10 dakikada en fazla 5** form denemesine izin verilir.
     - Roblox seçildiyse hesap API ile doğrulanır (`NOT_FOUND` veya `BANNED` ise başvuru reddedilir, yetkili kanalına gürültü yapılmaz; geçici API hatasında nazikçe tekrar denenmesi istenir).
     - Yetkili kartına Roblox profil detayları (yaş, `<30 gün` yeni hesap bayrağı, arkadaş/takipçi/takip edilen, rozet, avatar thumbnail ve profil butonu) ile atanacak rollerin durumu (`⚠️` eksik rol uyarısı dahil) eklenir.
  5. **Onay & Red:**
     - Yetkili **`✅ ONAYLA`** butonuna bastığında **Hesabı Onaylı**, **Cengaver**, cinsiyet rolü ve seçilen **oyun rolleri** verilir; Kayıtsız rolü alınır.
     - Takma ad Roblox seçildiyse `<Ad> | <Roblox>`, seçilmediyse `<Ad>` biçiminde 32 karaktere uyumlu güncellenir.
     - Kullanıcıya onaylandığını, rollerini ve `/profilim` ipucunu içeren TR/EN DM gönderilir, özel başvuru odası temizlenir.
* **Kayıt Yönetim Komutları:**
  - `/profilim` (İngilizce istemcide `/profile`): Kayıtlı üyelerin oyunlarını ve kopyalanabilir kullanıcı adlarını herkese açık kartta göstermesini sağlar (30 sn bekleme süresi, `allowedMentions` korumalı, gizli kişisel bilgi içermez).
  - `/kayit-bilgi`: Yetkililer için üyenin tüm kayıt ve oyun bilgilerini (varsa son düzenleme tarihi ve düzenleyen bilgisini) sorgular.
  - `/kayıt-düzenle` (İngilizce istemcide `/edit-registration`, yalnızca **Developer** rolü): Seçilen kayıtlı üyenin mevcut kayıt anketini (Ad/Takma ad + oyun kullanıcı adları) **ön dolu** olarak açar ve kaydedilen değişikliklere göre veritabanını, sunucu takma adını ve kayıt oyun rollerini günceller.
    - *5 Alan Sınırı:* Discord modal penceresi en fazla **5 alan** desteklediğinden (1 Ad/Takma ad + en fazla 4 oyun) **cinsiyet bu komutta düzenlenmez**.
    - *Oyun Alanını Boşaltmanın Etkisi:* Bir oyunun alanı tamamen boş bırakılırsa o oyun üyenin kaydından kaldırılır ve ilgili kayıt oyun rolü geri alınır (en az 1 oyun dolu kalmalıdır; Roblox boşaltılırsa `robloxId` / `robloxProfileUrl` / `robloxUsername` temizlenir ve takma ad `<Ad>` biçimine döner; oyun aktiflik rollerine dokunulmaz).
    - *Bildirimler ve Denetim Logu:* Komutun kullanıldığı kanala en çok 2 satırlık kısa mor bilgi kartı (herkese açık, etiketsiz) gider; tüm detaylı değişiklikler (eski → yeni değerler, Roblox doğrulaması, rol değişiklikleri ve kısmi uyarılar) yönetim sunucusundaki **`1582445776217448499`** (`STAFF_CHANNELS.AUDIT_LOG`) denetim kanalına etiketsiz mor embed olarak düşer. Hedef üyeye DM atılmaz; veritabanında düzenleme geçmişi saklanmaz (yalnızca `lastEditedAt` ve `lastEditedBy`).
  - `/kayit-sifirla`: Belirtilen üyenin kaydını ve tüm rollerini sıfırlar, Kayıtsız rolü verir.

---

### 2. ⚙️ Yeni Oyun Ekleme / Düzenleme (`games.config.js`)
Oyun listesi proje kökündeki [`games.config.js`](games.config.js) dosyasından merkezi olarak yönetilir (kayıt, `/profilim` ve API aynı dosyayı okur):
* Sıralama ve bitmask sırası `GAMES` dizisindeki sırayla belirlenir (`1, 2, 4, 8`).
* Her oyun için `id`, `emoji`, `name {tr, en}`, `buttonLabel {tr, en}`, `usernameLabel {tr, en}`, `usernamePlaceholder {tr, en}`, `validate {min, max, regex?}`, `roleId`, `verifier` (`'roblox'` | `null`) ve `enabled` alanları bulunur.
* Rol ID'leri ortam değişkenleriyle (`GAME_ROLE_ROBLOX`, `GAME_ROLE_CS2`, `GAME_ROLE_ZULA`, `GAME_ROLE_MINECRAFT`) ezilebilir.
* **Not:** Discord modal penceresi en fazla **5 alan** desteklediğinden (1 Ad + 4 Oyun), aynı anda en çok **4 aktif oyun** desteklenir; 4'ten fazla aktif oyun tanımlanırsa bot açılışında konsola uyarı yazılır.

---

### 3. ⚖️ Disiplin & Uyarı Sistemi (M1–M13, D1–D3, Y1–Y5)
* **Yetkili Paneli (`/uyari-panel`):** Developer ve yönetim yetkililerine özel sözlü/resmi uyarı paneli, kanıt yükleme ve log kanalında **`🇬🇧 English`** çeviri butonu.
* **Kademeler & Karantina:** Katılımcı kuralları (`M1`–`M13`), Ses kuralları (`D1`–`D3`), Yetkili kuralları (`Y1`–`Y5`), 15+ puanda 1 hafta `@Askıda` karantinası ve 30 günlük otomatik af döngüsü.
* **Uyarı İptali (`/uyari-iptal`):** Verilen uyarıyı ID ile iptal edip puan ve rolleri geri alır.

---

### 4. 🌐 İki Dilli (TR / EN) Dil Yönetimi & Otomatik İyileştirme
Bot yanıtları `resolveLang(context, sessionLang)` üzerinden tamamen yan etkisiz olarak çözülür (veritabanına yazmaz, `🇬🇧 English` rolünü kaynak almaz):
1. Oturum / `customId` / başvuru dili (`sessionLang`)
2. Kullanıcının **`/dil`** komutuyla bilerek seçtiği kalıcı tercih (`source: "manual"`)
3. Discord istemci dili (`interaction.locale`: `tr*` → `tr`, diğer diller → `en`)
4. Önceki etkileşimlerden hatırlanan istemci dili ipucu (`localeHints`)
5. Eski sürüm veritabanı kaydı (`source: "legacy"`)
6. Varsayılan `'tr'`

* **`/dil` (`/language`):** Üyenin tercihini (`tr`, `en`, `auto`) kaydeder ve en iyi çabayla `🇬🇧 English` rolünü senkronize eder (10 sn bekleme süresi).
* **`/dil-sifirla`:** Yetkililerin hedef kullanıcının kayıtlı dil tercihini ve `🇬🇧 English` rolünü sıfırlayıp denetim kanalına log düşmesini sağlar.
* **Sessiz Legacy İyileştirme:** Eski sürümlerden kalma `source: "legacy"` kayıtlı bir üye Türkçe Discord istemcisiyle (`locale: "tr*"`) etkileşime geçtiğinde kaydı sessizce `'tr'` yapılır ve varsa `🇬🇧 English` rolü kaldırılır (`source: "manual"` tercihlere dokunulmaz).

---

### 5. 🕹️ Oyun Etkinliği Sistemi (Rol, Ses Aktarımı & `/aktivitem`)
Bot, yalnızca Discord'un yerleşik etkinlik (*Playing / Şunu oynuyor*) verisini okuyarak çalışır (herhangi bir Roblox API'si veya hesap girişi kullanılmaz; kişisel geçmiş/zaman çizelgesi saklanmaz, yalnızca sunucu geneli oyun toplamları tutulur).

* **Kurulum (Discord Developer Portal & Bot İzinleri):**
  - **Privileged Gateway Intents:** Developer Portal > Bot sekmesinden **Presence Intent**, **Server Members Intent** ve **Message Content Intent** açık olmalıdır. *(Presence Intent kapalıysa bot çökmez; tek satır uyarı vererek oyun etkinliği sistemini devre dışı bırakıp diğer özelliklerle çalışmaya devam eder.)*
  - **Bot İzinleri ve Rol Hiyerarşisi:**
    - **Rolleri Yönet (`Manage Roles`):** Botun en üst rolü, 4 oyun aktiflik rolünün (Roblox, Zula, Minecraft, CS2) **ÜSTÜNDE** olmalıdır.
    - **Üyeleri Taşı (`Move Members`)** ve hedef oyun ses kanallarında **Kanalı Görüntüle (`View Channel`) + Bağlan (`Connect`)**.
    - **Kanalları Yönet (`Manage Channels`)** *(Salon 1 kanalı için)*: `/ses-aktarma` ile otomatik ses aktarma açılıp kapatıldığında Salon 1 kanal adındaki `Aktif 🟢` / `Kapalı 🔴` durum ifadesini eşitlemek için gereklidir.
    - Komut kanalında (`1559316204030533722`) **Mesaj Gönder**, **Üyeleri Etiketle** ve **Embed Bağlantıları**.
* **`activity.config.js` Nasıl Düzenlenir?**
  - Proje kökündeki [`activity.config.js`](activity.config.js) kayıt sisteminin `games.config.js` dosyasından **ayrıdır**.
  - Yeni oyun eklemek için `GAMES` dizisine `{ id, family, name, emoji, placeId, voiceChannelIds, matchers }` biçiminde tek bir kayıt eklemek yeterlidir. Bot açılışta eksik rol/kanal ve bozuk kayıtları otomatik denetler.
* **Sistem Nasıl Çalışır?**
  - **Aktiflik Rolleri (`ROLE_REQUIRES_VOICE`, `ROLE_REMOVE_ON_VOICE_LEAVE`):**
    - Etkinlik kesintisiz **15 saniye (`CONFIRM_SEC`)** sürdüğünde oyun oturumu onaylanır. Varsayılan olarak **`ROLE_REQUIRES_VOICE = true`** olduğundan, otomatik **Oyun Aktiflik Rolü** (Roblox / Zula / Minecraft / CS2) yalnızca üye **bir ses kanalındayken** oyun oynuyorsa verilir. Üye ses dışında oyun açtıysa rol hemen verilmez (`ROLE_WAITING_FOR_VOICE`); sonradan herhangi bir ses kanalına girdiğinde (3 sn debounce veya 30 sn sweep ile) rolü otomatik verilir. (`ROLE_REQUIRES_VOICE = false` yapılırsa eski sesten bağımsız davranışa dönülebilir.)
    - Oyun bırakılıp **`STOP_GRACE_SEC = 5` saniye** kesintisiz geçince rol yüksek öncelikle HEMEN geri alınır (süre her zaman etkinliğin **son görüldüğü** ana kadar sayılır; Roblox içi oyun değişiminde rol gereksiz alınıp verilmez). **`ROLE_REMOVE_ON_VOICE_LEAVE`** varsayılan olarak **`false`** gelir (üye sesten çıksa da oyun sürüyorsa rolü kalır); `true` yapılırsa sesten tamamen çıkıldığında otomatik aktiflik rolü de alınır (manuel `/oyun` rolleri hariç).
  - **Otomatik Ses Aktarımı (`evaluateTransfer`) ve Geri Sayım Kuralı:** Üye herhangi bir ses kanalına girdiğinde veya kanal değiştirdiğinde **3 saniye (`VOICE_DEBOUNCE_SEC`)** sonra canlı Discord etkinliği okunur. O anda onaylı bir oyunu varsa (AFK, Sahne ve `NO_MOVE_CHANNEL_IDS` hariç) komut kanalına üyenin dilinde (TR/EN) **10 saniyelik canlı geri sayım** (`<t:unix:R>`) ve **`❌ Aktarmayı İptal Et`** butonu gönderilir; oyunda değilse hiçbir geri sayım veya aktarma yapılmaz (`NOT_PLAYING`). İptal edilmezse üye oyunun ses kanalına aktarılır (Minecraft gibi çoklu kanallarda önce aynı oyundaki oyuncuların olduğu boş kanal seçilir; Roblox oyunu tanınmıyorsa veya `"Roblox Player"` görünüyorsa `OTHER GAMES` kanalına aktarılır) ve geri sayım mesajı silinir. Ayrıca her **30 saniyede bir (`SWEEP_SEC`)** yedek tarama çalışır.
  - **Sesten Düşünce Yeniden Aktarma (`REARM_*`):**
    - Üye oyun ses kanalına aktarıldıktan sonra (`moved` veya zaten hedefte `inTarget`) ses kanalından **tamamen düşerse** (bağlantı kopması, yanlışlıkla atılma vb. — `kanal -> yok`) ve aynı oyun oturumu hâlâ sürüyorsa, **`REARM_AFTER_DISCONNECT = true`** iken üyenin aktarma hakkı yeniden hazırlanır (`REARMED_AFTER_DISCONNECT`). Üye tekrar bir ses kanalına girdiğinde 3 sn sonra yeniden geri sayım başlatılıp oyunun kanalına aktarılır.
    - **İptal kalıcıdır:** Kullanıcı geri sayım mesajında **`❌ Aktarmayı İptal Et`** butonuna bastıysa (`cancelled`) o oyun oturumu boyunca sesten düşüp girse de tekrar aktarma yapılmaz.
    - **Elle kanal değiştirme:** Sesten düşmeden kanaldan kanala elle geçiş yeniden silahlandırmaz (`TOKEN_SPENT`).
    - **Sınırlar ve spam koruması:** Aynı oyun oturumunda en fazla **`REARM_MAX_PER_SESSION = 3`** kez yeniden aktarma hakkı verilir (aşılırsa `REARM_LIMIT_REACHED`); aynı üye için iki yeniden aktarma geri sayımı arasında en az **`REARM_MIN_GAP_SEC = 30`** saniye beklenir (`REARM_RATE_LIMITED`, süre dolunca üye hâlâ sesteyse otomatik tekrar değerlendirilir). Yeni oyun oturumunda sayaçlar sıfırlanır.
    - *Not (Yetkili atması):* Discord ses olayları bir kullanıcının sesten kendisinin mi çıktığını, bağlantısının mı koptuğunu yoksa bir yetkili tarafından mı atıldığını ayırt etmez; bot bu nedenle herhangi bir tam düşüşten sonra tekrar sese girişi aynı yeniden aktarma kuralıyla değerlendirir.
  - **Oyun Bitişi ve Salon 1'e Sessiz Dönüş (`RETURN_CHANNEL_ID`):** Üye oyunu kapattığında (`STOP_GRACE_SEC = 5` sn sonra) oturumu sonlandırılır, aile rolü hemen alınır ve üye şu an **yönetilen bir oyun ses kanalındaysa** (`GAMES` kanalları + `OTHER GAMES` kanalı) geri sayım/mesaj/DM olmadan sessizce **Salon 1** ses kanalına (`RETURN_CHANNEL_ID = 1559927197056241816`) aktarılır.
    - *Dönüş koşulları:* Üye çevrimiçi/boşta/rahatsız etmeyin durumunda ve aktif başka bir oyunu yoksa, `RETURN_ENABLED = true` ise, üyenin `Etkinlik Takibi`, `Otomatik Ses Aktarma` ve `Oyun Bitince Salon 1'e Dön` tercihleri açıksa, üye o an yönetilen bir oyun ses kanalındaysa ve Salon 1 kanalı müsaitse taşınır. Üye oyun dışı bir odadaysa (Genel, özel oda vb.) veya seste değilse taşınmaz; oyundan oyuna geçerken Salon 1'e dönülmez.
    - *`STOP_GRACE_SEC` ayarı:* Varsayılan `5` saniyedir (`activity.config.js` > `TIMINGS.STOP_GRACE_SEC`). Discord etkinlik verisinde kısa kopmalar nedeniyle yanlış alarm yaşanıyorsa bu sabit **`10`–`15`** saniyeye çıkarılabilir.
    - *Görünmez / Çevrimdışı (`offline`) durumun etkisi:* Üye Discord'da **Görünmez** moduna geçerse veya presence verisi okunamazsa bot oyunun gerçekten kapanıp kapanmadığından emin olamayacağı için oturumu sonlandırıp aktiflik rolünü alır **ancak Salon 1'e taşımaz** (`RETURN_SKIPPED_NO_PRESENCE`).
    - *Kaçan olaylara karşı güvenlik:* 30 sn'lik yedek tarama onaylı oturumlarda kaçan oyun kapanışlarını yakalar; 5 dakikada bir çalışan hafif rol temizliği ise yalnızca 4 aktiflik rolünün sahiplerini (`role.members`) kontrol ederek pasif rolleri alır (presence yoksa/offline ise role dokunmaz ve Salon 1'e taşıma yapmaz).
  - **Mobil Oyuncular İçin `/oyun` (`/game`) Komutu:** Discord, telefon/tablet üzerinden oynanan oyunları otomatik olarak algılayamadığı için mobil oyuncular `/oyun` (İngilizce istemcide `/game`) yazarak tek satırdaki 4 oyun butonundan (`🧱 Roblox`, `🪖 Zula`, `⛏️ Minecraft`, `🎯 CS2`) oynadıkları oyunun **Oyun Aktiflik Rolü**'nü anında alabilir (yanıt yalnızca kullanıcıya görünür / ephemeral).
    - *Tekrar basınca geri alma:* Aktif olan (yeşil `✅`) oyun butonuna tekrar basıldığında manuel işaret kaldırılır ve canlı bir PC oturumu yoksa rol hemen geri alınır (canlı otomatik oturum sürüyorsa rol oyunu kapatınca alınır).
    - *Neden ses aktarımı ve süre sayımı yapmaz?* `/oyun` yalnızca manuel rol vermek içindir; üyenin gerçekten oyunda olup olmadığı veya ne kadar oynadığı doğrulanamadığından ses kanalına **aktarma yapmaz**, geri sayım/Salon 1 dönüşü tetiklemez, tracker oturumu açmaz ve `activityStats` süresine eklemez.
    - *Otomatik sistemle ilişkisi:* `/oyun` ile alınmış manuel roller, otomatik sistemin oyun bitişi rol almasından, 5 dakikalık/açılış temizliğinden ve etkinlik takibini kapatma işleminden **hariç tutulur** (takibi kapalı üyeler de `/oyun` komutunu kullanabilir; oyun bitişinde Salon 1'e dönüş kuralı manuel işaretten bağımsız çalışır).
    - *Gece 00:00 temizliği ve `MANUAL_CLEAR_ALL_ACTIVITY_ROLES`:* Manuel işaretler `Europe/Istanbul` takvim gününe göre (`Intl.DateTimeFormat`) saklanır ve her gün **00:00'da** (Türkiye saati) sessizce (mesaj/etiket olmadan) temizlenerek roller geri alınır (o an o aileden canlı otomatik oturumu olanların rolüne dokunulmaz, sadece manuel işaret silinir). `activity.config.js` içindeki `MANUAL_CLEAR_ALL_ACTIVITY_ROLES` ayarı varsayılan olarak `false` (kapalı) gelir; `true` yapılırsa 00:00'da 4 aktiflik rolünün önbelleğindeki canlı oturumsuz tüm üyelerin rolleri de alınır.
  - **Genel Otomatik Ses Aktarma Anahtarı (`/ses-aktarma` / `/voice-transfer`, yalnızca Developer):**
    - Yalnızca **Developer** rolüne (`config.ROLES.DEVELOPER`) sahip yetkililer oyuna göre otomatik ses aktarmayı ve oyun bitişinde Salon 1'e otomatik dönüşü tüm sunucu için tek anahtarla **`Aç / On`**, **`Kapat / Off`** yapabilir veya **`Göster / Show`** ile mevcut durumu görebilir (Yönetmenlik ve Yönetici izni tek başına yetmez; durum veritabanında `activityMeta.globalTransfer` içinde kalıcı saklanır, varsayılan **açık**).
    - *Kapalıyken:* Tüm tetikleyicilerde aktarma ve geri sayım durur (`GLOBAL_TRANSFER_OFF`), oyun bitişi Salon 1'e dönüş durur (`RETURN_SKIPPED_GLOBAL_OFF`), o an bekleyen tüm geri sayımlar hak tüketilmeden iptal edilir; aktiflik rolleri, oyun süresi, `/oyun` manuel rolleri ve ses süresi **normal çalışmaya devam eder**.
    - *Açılırken:* Kapalıyken başlamış oturumlarda sürpriz taşıma olmaması için o an sesteki üyelerin mevcut oturum hakları tüketilmiş sayılır; ses dışındakilerin hakkı korunur. Durum değiştiğinde komut kanalına etiketsiz tek satır duyuru gider.
    - *Salon 1 Ad Eşitleme (`STATUS_NAME_SYNC = true`):* Anahtar kapanınca `RETURN_CHANNEL_ID` (Salon 1) kanal adındaki `Aktif 🟢` ifadesi `Kapalı 🔴`, açılınca tekrar `Aktif 🟢` yapılır (kanalın geri kalan adı aynen korunur; kalıp yoksa dokunulmaz). Discord'un 10 dk'da 2 kanal adı değiştirme sınırına karşı hızlı değişimler son hedefe birleştirilir ve 429'da `Retry-After` beklenerek yeniden denenir.
  - **Aylık Ses Kanalı Süresi (`activityVoice`):**
    - Sunucudaki tüm ses ve sahne (Stage) kanallarında geçirilen toplam süre aylık olarak sayılır (oturum geçmişi tutulmaz). **Hariç tutulan kanallar:** sunucunun AFK kanalı, tanımlıysa özel oda bekleme kanalı (`PRIVATE_ROOMS.LOBBY_CHANNEL_ID`) ve `activity.config.js > VOICE_STATS.EXCLUDE_CHANNEL_IDS`. Aynı kanaldaki sessize alma/yayın/kamera değişimleri sayacı etkilemez; botun kendi taşımalarında süre kesintisiz devam eder.
    - Üye `⚙️ Ayarlarım`'dan **Etkinlik Takibi**'ni kapatırsa ses süresi sayımı da durur ve o ayki oyun + ses süreleri silinir. Her ayın 1'inde (`Europe/Istanbul`) oyun süreleriyle birlikte ses süreleri de sıfırlanır (ay dönümünde sesteki üyeler yalnızca yeni ayın payını sayar). `GET /api/member/:id/activity` yanıtına geriye dönük uyumlu `voiceSeconds` alanı eklenmiştir.
  - **Aylık Süre & Sıfırlama:** Oynama ve ses süreleri yalnızca **o ayın toplamı** şeklinde biriktirilir (`CHECKPOINT_SEC = 60` sn toplu atomik kayıt + çıkışta anlık kayıt + `SIGTERM`/`SIGINT` kapanış kaydı). **Europe/Istanbul** saatine göre her ayın 1'inde önceki aya ait tüm oyun ve ses süreleri tamamen temizlenir ve komut kanalına iki dilli duyuru atılır.
  - **`/aktivitem` (`/activity`) Components V2 Görünümü ve Kullanıcı Kapatma:** Kurulu `discord.js` (`14.27.0`) **Components V2** (`ContainerBuilder`, `SectionBuilder`, `ThumbnailBuilder`, gerçek `SeparatorBuilder` bölme çizgisi, `MessageFlags.IsComponentsV2`) desteklediği için herkese açık aylık aktivite kartı mor V2 Container olarak gönderilir (oyun süreleri listesinin altında gerçek bölme çizgisi ve altında **`🔊 Ses Kanallarında`** toplam süresi; sayılan bir ses kanalındayken kanal adı gizli tutularak **`🟢 şu an sayılıyor`** rozeti eklenir). Desteklemeyen ortamlar için ince `━` çizgili Embed yedeği de mevcuttur. Kartın altındaki **`⚙️ Ayarlarım`** butonu basan üyenin kendi özel (ephemeral) ayar panelini açar: üye isterse **Etkinlik Takibi**, **Otomatik Ses Aktarma** veya **🔙 Oyun Bitince Salon 1'e Dön** özelliğini tek tuşla kapatıp açabilir (`Etkinlik Takibi` veya `Otomatik Ses Aktarma` kapalıyken Salon 1'e dönüş düğmesi de devre dışı olur). Takip kapatıldığında üyenin otomatik aktiflik rolleri hemen alınır (manuel `/oyun` rolleri hariç), bekleyen aktarma iptal edilir, karar izi ve o ayki oyun + ses süreleri anında silinir.
* **🔧 Sorun Giderme (Aktarma veya Süre Neden Çalışmadı?):**
  - **`🧪 Neden aktarılmadım? / Why wasn't I moved?` düğmesi (`/aktivitem` > `⚙️ Ayarlarım`):** Her üye kendi son aktarma veya Salon 1'e dönüş kararını (**Son Karar**, son 30 dakika için bellekte tutulur, diske yazılmaz) buradan görebilir. Tetikleyiciyi (`Oyun başladı`, `Oyun sona erdi`, `Ses kanalına girdi`, `Ses kanalı değiştirdi`, `Yedek tarama`), sebep kodunu (`NOT_IN_VOICE`, `WAITING_CONFIRM`, `TOKEN_SPENT`, `RETURN_MOVED`, `RETURN_SKIPPED_NOT_GAME_CHANNEL`, `RETURN_SKIPPED_NO_PRESENCE`, `RETURN_SKIPPED_OPTED_OUT` vb.) ve sade çözüm önerisini gösterir.
  - **`🔍 Botun Gördüğü Etkinlik` düğmesi (`/aktivitem` > `⚙️ Ayarlarım`):** Botun o an üye için Discord'dan aldığı ham `Playing` alanlarını (`name`, `applicationId`, `details`, `state`, `assets.largeText`) ve eşleşme sonucunu gösterir.
  - **`🛠️ Sistem Durumu / System Status` düğmesi (Sadece Developer):** Yalnızca **Developer** rolüne (`config.ROLES.DEVELOPER`) sahip üyelere görünür ve açılır (Yönetmenlik, Yönetici izni veya sunucu sahibi olmak yeterli değildir). Botun **Presence Intent** alıp almadığını, **Rolleri Yönet / Üyeleri Taşı** izinlerini, bot rolünün 4 aktiflik rolünün üstünde olup olmadığını, komut kanalı, oyun ses kanalları, **Salon 1 dönüş kanalı (`RETURN_CHANNEL_ID`)**, **mobil `/oyun` aktif manuel işaret sayısı, son/sonraki 00:00 temizliği, `MANUAL_CLEAR_ALL_ACTIVITY_ROLES` durumu** ve kimliksiz zincir sayaçlarını kırık halka uyarılarıyla (`⚠️`) birlikte listeler.
  - **Sık Karşılaşılan Nedenler:**
    1. **Discord Etkinlik Gizliliği:** Kullanıcının kendi Discord ayarlarında **Ayarlar > Etkinlik Gizliliği (Activity Privacy)** kapalıysa Discord bota hiçbir oyun verisi göndermez (`NO_PRESENCE_DATA` / `NOT_PLAYING`).
    2. **Presence Intent:** Developer Portal > Bot sekmesinde **PRESENCE INTENT** kapalıysa bot yedek modda (`GuildPresences` olmadan) açılır ve özellik devre dışı kalır (`🛠️ Sistem Durumu` içinde açıkça görünür).
    3. **Bot İzinleri ve Rol Sırası:** Botun en üst rolü 4 aktiflik rolünün altında kalırsa rol veremez (`50013`); **Üyeleri Taşı (`Move Members`)** veya hedef ses kanalında **Görüntüle + Bağlan** izni yoksa ses aktarımı yapamaz (`NO_MOVE_PERMISSION`).
    4. **Komut Kanalı İzni:** Bot komut kanalına (`1559316204030533722`) mesaj gönderemiyorsa kullanıcıya iptal şansı veremediği için güvenlik gereği ses aktarımı yapmaz (`COMMAND_CHANNEL_UNAVAILABLE`).
    5. **Canlı Presence Yedek Okuma:** `member.presence` önbellekte boş geldiğinde bot önce `guild.members.fetch({ user: [id], withPresences: true })` ile canlı veriyi çekmeyi dener, ardından kendi oturum belleğine bakar.
* **⚠️ Sınırlamalar:**
  - Discord, Roblox oyunlarının adını yalnızca oyun geliştiricisi Discord entegrasyonu yaptıysa gösterir; aksi halde yalnızca **"Roblox"** veya **"Roblox Player"** görünür ve oyuncu **`OTHER GAMES`** ses kanalına aktarılır.
  - Telefonda (mobil) oynanan oyunlar Discord tarafından etkinlik olarak paylaşılmadığı için algılanmaz.
  - Zula, Minecraft (TLauncher dahil) ve CS2'nin tanınması Discord masaüstü uygulamasının oyunu algılamasına bağlıdır; **`/aktivitem` > ⚙️ Ayarlarım > 🔍 Botun Gördüğü Etkinlik** ile anlık teşhis yapılabilir.
  - Kullanıcı bir ses kanalında değilse ses aktarımı yapılamaz.
  - Kişisel geçmiş saklanmaz; yalnızca sunucu geneli oyun toplamları tutulur.

---

### 6. 🔒 Günlük Özel Oda Sistemi (`PRIVATE_ROOMS`)
Yeni bir slash komutu eklemeden yalnızca ses lobisi ve buton/menü/modal etkileşimleriyle çalışan iki dilli (**TR / EN**) günlük özel ses odası sistemidir:
* **Akış:**
  1. **Lobiye Giriş (`1576645331360284913` — `🔒 ÖZEL ODA Oluşturma/Bekleme`):** Bot olmayan bir üye lobiye girdiğinde komut kanalına (`1559316204030533722`) yalnızca o üyeyi etiketleyen TR/EN bilgi mesajı ve butonlar gelir (aynı kanaldaki mute/deafen değişimleri tetiklemez; 30 sn cooldown, 10 dk TTL veya lobiden çıkıştan 60 sn sonra silinir).
     - **Yetkili (`1568543109720317992`):** `[🛠️ Oda Kur]` ve `[🚪 Odaya Katıl]` butonlarını görür.
     - **Normal Üye:** Yalnızca `[🚪 Odaya Katıl]` butonunu görür.
  2. **Oda Kur (Yalnızca Yetkililer):** Modaldan 2–40 karakterlik oda adı alınır (temizleme, mention/link/davet/küfür filtresi uygulanır; `🔒 {name}` biçiminde çift kilit simgesi olmadan oluşturulur). Oda lobinin bulunduğu kategoride açılır (`@everyone` görür ama giremez; **Yetkili rolü de istek göndermeden giremez**; oda sahibine `MentionEveryone` ve `ManageWebhooks` hariç tüm kanal izinleri verilir). Sahip lobideyse yeni odaya taşınır. Oda boşalsa bile silinmez.
  3. **Odaya Katıl (Herkes — Yetkililer Dahil):** Açık özel odalar açılır menüde listelenir (en çok 25). Seçilen odanın sahibine komut kanalında etiketli `[✅ Onayla]` / `[❌ Reddet]` isteği düşer (15 dk TTL, 60 sn cooldown; sahip sunucuda/odada yoksa istek açılmaz). Onaylanınca üyeye gün boyu ses izinleri verilir ve lobideyse odaya taşınır; reddedilince kısa bilgi mesajı gelir (geçici mesajlar 2 dk sonra silinir). **Bir Yetkili başka bir Yetkilinin odasına da aynı istek akışıyla girer.**
  4. **Günlük 03:00 Temizliği (`Europe/Istanbul`):** `02:50`'de her odanın kendi ses sohbetine uyarı atılır (komut kanalına mesaj atılmaz). `03:00`'te içerdekiler lobiye taşınır, tüm özel odalar silinir ve bekleyen istekler kapatılır. Bot `03:00`'te kapalı kaldıysa açılışta o sınırdan eski odalar temizlenir. Oda sahibi sunucudan ayrılırsa veya oda elle silinirse kayıtlar anında temizlenir.
  5. **Diğer Sistemlerle Etkileşim:** Lobi ve tüm dinamik özel odalar oyuna göre otomatik ses aktarmadan muaftır (`EXCLUDED_CHANNEL`, Salon 1 dönüşü de çekmez). Aylık ses süresi sayımında **lobi sayılmaz**, **özel odalar sayılır**.
* **Gerekli Bot İzinleri ve Rol Sırası:**
  - **Bot İzinleri:** `Kanalları Yönet` (`Manage Channels`), `Rolleri Yönet` (`Manage Roles`), `Üyeleri Taşı` (`Move Members`), komut kanalında `Mesaj Gönder` + `Embed Bağlantıları`, lobi kanalında `Kanalı Görüntüle` + `Bağlan`.
  - **Rol Sırası:** Botun en üst rolü, **Yetkili rolü (`1568543109720317992`) ve oda izin rollerinin ÜZERİNDE** olmalıdır.
  - **⚠️ Önemli Discord Kuralı (`Administrator`):** Discord, **Yönetici (`Administrator`)** iznine sahip kişileri hiçbir kanal izin yasağıyla engelleyemez. Yetkililerin birbirinin özel odasına izinsiz girmemesi için **Yetkili rolünden `Administrator` iznini kaldırın**.
* **Ayarlar (`config.js > PRIVATE_ROOMS`):** `LOBBY_CHANNEL_ID`, `STAFF_ROLE_ID`, `COMMAND_CHANNEL_ID`, `NAME_FORMAT` (`🔒 {name}`), `NAME_MIN` (`2`), `NAME_MAX` (`40`), `MAX_ROOMS` (`15`), `MAX_ROOMS_PER_OWNER` (`1`), `TIMEZONE` (`Europe/Istanbul`), `DELETE_HOUR` (`3`), `DELETE_WARNING_MIN` (`10`), `PROMPT_TTL_MIN` (`10`), `REQUEST_TTL_MIN` (`15`), `PROMPT_COOLDOWN_SEC` (`30`), `REQUEST_COOLDOWN_SEC` (`60`), `MOVE_OWNER_ON_CREATE` (`true`), `MOVE_ON_APPROVE` (`true`).

---

### 7. 🤖 Piyade AI Sistemi (`AI`)
`1577583465186984017` kanalında tek bir kalıcı mavi tanıtım kartı ile başlayan, iki dilli (**TR / EN**), salt okunur ve sağlayıcıdan bağımsız yapay zeka asistanıdır:
* **Mimari ve Sağlayıcı Değiştirme:** Tüm yapay zeka çağrıları `src/ai/providers/LlmProvider.js` arayüzü arkasındadır (`generate`, `stream`, `countTokens`, `generateImage`, `listModels`). Varsayılan uygulama Node'un yerleşik `fetch` API'sini kullanan `GeminiProvider` sınıfıdır (ek npm paketi gerektirmez). Başka bir sağlayıcı eklemek için `src/ai/providers/` altına yeni bir sınıf ekleyip `providers/index.js` içine tanımlamak yeterlidir.
* **Akış ve Gizlilik:**
  - Kullanıcılar mavi giriş kartındaki **`🌐 Sohbet Başlat`** butonuna basar; ilk kullanımda (veya `CONSENT_VERSION` değiştiğinde) sürüm takipli ephemeral onay ekranını kabul eder.
  - Onay sonrası yalnızca o üyeye özel gizli alt başlık (`🌐 {ad} Kişisinin Sohbeti`, `PrivateThread`, `invitable: false`) açılır ve içinde **`🧹 Yeni Konu`**, **`🗑️ Sohbeti Bitir`** (ve `AI_REPORT_CHANNEL_ID` tanımlıysa açık onaylı **`🚩 Cevabı Bildir`**) butonları bulunur.
  - **Sohbet içeriği veritabanına/dosyaya/loga ASLA yazılmaz.** Bağlam yalnızca thread geçmişinden okunur; kalıcı diskte yalnızca thread kayıt defteri, onay sürümü, yasak kaydı, kimliksiz günlük sayaçlar ve bilgi tabanı sürümü tutulur.
  - Alt başlıklar **7 gün** hareketsiz kalınca (veya üye sunucudan ayrılınca) otomatik silinir. Kayıtlı AI alt başlıkları küfür filtresi taramasından muaftır (`EXEMPT_FROM_PROFANITY_FILTER = true`); küfür filtresinin kendi modeli ve kotası ayrı kalır.
* **Bilgi Tabanı (`knowledge/`) — Manuel vs Otomatik Üretim:**
  - `knowledge/manual/*.md`: Topluluk tanıtımı (`core.md`), web sitesi rehberi (`site.md`) ve SSS (`faq.md`) elle düzenlenir.
  - `knowledge/generated/*.md`: `npm run ai:knowledge` (`scripts/build-knowledge.js`) çalıştırılarak botun kendi komut, oyun, etkinlik, özel oda, rol ve uyarı kurallarından otomatik üretilir ve `scripts/scan-knowledge.js` ile gizli anahtar / e-posta / ham kimlik taramasından geçirilir.
  - Botu yeniden başlatmadan bilgi tabanını yenilemek için Developer **`/ai bilgi-yenile`** komutunu kullanır.
* **Güvenlik Katmanları:**
  - Salt okunur mimari (AI rol veremez, yasaklayamaz, kanal değiştiremez, yalnızca sohbet eden üyenin kendi güncel rollerini okuyabilir; renk/yönetilen/disiplin rolleri gizlenir).
  - Gemini `safetySettings` (`BLOCK_MEDIUM_AND_ABOVE`), TR/EN girdi enjeksiyonu/base64/ters-metin sezgisi, açılışta yenilenen rastgele kanarya belirteci ve sistem talimatı alıntı koruması, her akış parçasında çalışan çıktı temizleyici (`@everyone`/`@here`/etiket etkisizleştirme, Discord daveti kaldırma, `AI.LINK_ALLOWLIST` kontrolü, sır desenlerini maskeleme), kayan pencerede katlanan geçici yasak ve kendine zarar durumlarında cezasız 112 kriz desteği.
* **Gerekli Bot İzinleri (`1577583465186984017` kanalı):** `Kanalı Görüntüle`, `Mesaj Gönder`, `Embed Bağlantıları`, `Özel Başlık Oluştur`, `Başlıklarda Mesaj Gönder`, `Başlıkları Yönet`, `Mesaj Geçmişini Oku`.
* **Görsel Üretimi, Maliyet ve Kota Notları:**
  - Varsayılan olarak **kapalıdır** (`AI_IMAGE_ENABLED=false`); yalnızca Developer `/ai gorsel ac` ile açabilir. Görseller diske kaydedilmez. Görsel modeli ücretli kota gerektirir; 429 / limit 0 / yetkisiz hatasında özellik 60 dk otomatik kapanır ve `/ai durum` ekranında `⚠️` uyarısı görünür.
  - Günlük kimliksiz token bütçesi (`GLOBAL_DAILY_TOKEN_BUDGET = 1.500.000`), kişi başı saatlik (`20`) / günlük (`80`) limitler, 4 eşzamanlı istek kuyruğu ve sıkılaştırılmış bağlam/bilgi tabanı sınırları (`CONTEXT_MESSAGES = 16`, `CONTEXT_CHAR_BUDGET = 20000`, bilgi tabanı en çok `3` parça / `4500` karakter, `MAX_OUTPUT_TOKENS = 1100`) maliyeti ve hızı dengeler.
* **Dayanıklılık, Model Zinciri ve Otomatik Keşif (`src/ai/modelChain.js`, `src/ai/generate.js`):**
  - **Model Zinciri ve Keşif:** Açılışta ve her **6 saatte** `listModels` ile `generateContent` destekleyen, kapatılmamış (deprecated olmayan) ve `AI_MODEL_ALLOW_REGEX` *(varsayılan `^gemini-[0-9.]+-flash(-lite)?(-[a-z0-9-]+)?$`)* içine uyan Flash/Flash-Lite modelleri keşfedilir. Sıra: (1) kullanıcının birincil seçimi (`AI_CHAT_MODEL`), (2) kararlı (GA) en yeni Flash, (3) kararlı Flash-Lite, (4) kalan izinli modeller (`AI_PREVIEW_LAST=true` iken önizleme modeller sonda). `AI_MODEL_CHAIN` (virgülle ayrılmış) verilirse tam sıra olarak önceliklidir. Google'ın canlı model listesinde **artık bulunmayan** modeller (ör. kapatılan eski sürümler) keşifte zincirden sessizce çıkarılır (`[PİYADE AI] Zincirden çıkarıldı (Google'da yok): ...`, Discord uyarısı atılmaz); sabit bir varsayılan modele bağlı kalmadan güncel Flash modelleri otomatik seçilir. Keşif başarısız olursa son bilinen kimliksiz model listesi (bellek + `database.json > ai.modelChainCache`) korunur.
  - **Model Başına Devre Kesici (Eski Global Kesici Kaldırıldı):** Her modelin son 20 denemedeki sağlık puanı ve kendi devre kesicisi ayrı tutulur (ardışık 3 `OVERLOADED`/zaman aşımı -> yalnızca o model 20 sn `OPEN`, ardından hızlı `HALF_OPEN` deneme). Hiçbir model sağlıklı görünmese bile istek **asla önceden reddedilmez**; en az yakın zamanda hata alan model denenir. Yalnızca sağlıksız (açık) modellere 60 sn'de bir 1-token hafif sağlık yoklaması yapılır; sağlıklı modellere ping atılmaz.
  - **Hızlı Geçiş (Failover), Hedging ve Zaman Aşımları:** `FIRST_TOKEN_TIMEOUT_MS=9000`, `INTER_CHUNK_STALL_MS=12000`, `TOTAL_TIMEOUT_MS=60000`. 503/ağ/uzun 429 hatalarında beklemeden sıradaki modele geçilir. İlk **4 sn** (`AI.HEDGE_AFTER_MS=4000`) içinde ilk token gelmezse sıradaki sağlıklı modele paralel 2. istek (en çok 2 paralel, saatte en çok `AI.HEDGE_MAX_PER_HOUR=120` bütçe; küfür filtresi aktifken hedging duraklar) açılır; ilk tokenı veren kazanır, diğeri `AbortController` ile iptal edilir. Akış ortasında 12 sn duraksama (`STALLED_STREAM`) olursa mevcut deneme iptal edilip sıradaki modelde cevap temiz şekilde baştan üretilir.
  - **Hız ve Düşünme (`AI_THINKING`):** Varsayılan `'off'` (`'off' | 'low' | 'default'`). Model ailesine göre `thinkingBudget` veya `thinkingLevel` gönderilir; desteklemeyen modelde gönderilmez veya HTTP 400'de bir kez kapatılıp bellekte önbelleğe alınır. İstemde değişmeyen bölümler (kimlik, kurallar, çekirdek bilgi) hep en başta tutularak örtük önbellekleme (implicit caching) desteklenir.
  - **Donmayan Kullanıcı Deneyimi ve Otomatik Yeniden Deneme:** Mesaj alındığında `<= 1 sn` içinde `💭 Düşünüyorum…` yer tutucusu ve 8 sn'de bir yenilenen typing gösterilir. İlk tur tamamen başarısızsa yer tutucu `⏳ Google'ın yapay zeka servisi yavaş yanıt veriyor, otomatik olarak yeniden deniyorum… (2/4)` biçiminde dürüstçe güncellenir ve en çok `AUTO_RETRY_ROUNDS=4` tur / `AUTO_RETRY_TOTAL_SEC=90 sn` tek uçuşta (çift cevap olmadan) denenir. Hepsi tükenirse yalnızca thread sahibinin 5 dk boyunca kullanabileceği **`🔄 Tekrar Dene`** düğmesi (`ai_retry:...`) sunulur ve başarılı denemede kalkar. `Yeni Konu` / `Sohbeti Bitir` butonları ve (açıksa) `AI_NEW_MESSAGE_CANCELS_PENDING=true` aktif üretimi anında iptal eder.
  - **Hata Sınıfları ve Dürüst Mesajlar (`src/ai/errors.js`):** Hatalar `OVERLOADED`, `RATE_LIMITED`, `TIMEOUT_FIRST_TOKEN`, `TIMEOUT_TOTAL`, `STALLED_STREAM`, `SAFETY_BLOCK`, `BAD_REQUEST`, `AUTH_OR_CONFIG`, `NETWORK` ve `UNKNOWN` olarak ayrılır. `AUTH_OR_CONFIG` içinde tekil model **404 (model yok)** hatası o modeli **6 saatliğine** (bir sonraki keşfe kadar) zincirden sessizce düşürür ve yetkili uyarısı atmaz; **`⚠️ [PİYADE AI YAPILANDIRMA UYARISI]`** yalnızca **(a) 401/403 anahtar sorunu** veya **(b) zincirde hiç kullanılabilir model kalmaması** hâlinde (saatte en fazla 1 kez) gönderilir. `SAFETY_BLOCK` yeniden denenmez ve model sağlığına sayılmaz. Gerçek Google kesintisinde `"Google'ın yapay zeka servisi şu an yanıt vermiyor"`, 429'da kalan dakika bilgisi gösterilir.
  - **Discord 10062 Koruması ve Telemetri:** Tüm Piyade AI butonları ve `/ai` alt komutları herhangi bir ağ/DB işinden önce `deferReply({ flags: MessageFlags.Ephemeral })` / `deferUpdate()` çağırır; `10062`/`40060`/`10008` hataları sessizce yutulup kimliksiz sayaçta izlenir. Saatlik kimliksiz konsol özeti ve `/ai durum` ekranı model zinciri, sağlık puanları, devre kesiciler, son 1 saat başarı oranı, p50/p95 gecikme, aktif otomatik deneme, anahtar ayrımı uyarısı ve son 10 kimliksiz hata satırını gösterir.
* **🔑 Anahtar / Proje Ayrımı ve Faturalandırma Notu:**
  - Gemini API kotaları (RPM/TPM/RPD) anahtara değil **Google Cloud projesine** bağlıdır. `AI_CHAT_API_KEY` tanımlı değilse veya küfür filtresinin kullandığı `GEMINI_API_KEY` ile aynıysa iki sistem aynı proje kotasını paylaşır ve açılışta + `/ai durum` ekranında `⚠️` uyarısı görünür.
  - **Öneri:** Sohbet (`AI_CHAT_API_KEY`) ve küfür filtresi (`GEMINI_API_KEY`) için **iki ayrı Google Cloud projesinden alınmış ayrı anahtarlar** kullanın. Üretimde kararlı kota ve veri gizliliği için ücretli faturalandırma (Pay-as-you-go) hesabı önerilir.
* **⚠️ Gemini API Kullanım Şartları Notu:** *18 yaş altı kullanıcılara yönelik/erişilebilir uygulamalarda kullanım şartlarını yöneticiler kontrol etmelidir; ücretsiz katmanda içerik Google tarafından ürün geliştirmede kullanılabilir; üretimde ücretli proje önerilir.*
* **Kanal & Site Kayıt Defteri, Görünürlük Zorlaması ve `[📍 Kanal Rehberi]`:**
  - **Kayıt Defteri Yapısı (`knowledge/registry/` & `src/ai/registry.js`):**
    - `knowledge/registry/channels.json`: Sunucudaki tüm genel, ses ve yetkili kanalları (`id`, `fallbackName`, `type`, `category`, `audience`, `summary`, `features`, `whenToUse`, `keywords`, `relatedCommands`, `relatedPages`, `notes`) tutar. `activity.config.js` içindeki 11 oyun ses kanalı otomatik olarak `oyun_ses` kategorisinde eklenir.
    - `knowledge/registry/site.json`: Web sitesinin doğrulanmış sayfalarını (`path`, `title`, `summary`, `audience`, `accessNote`, `keywords`) tutar. Dosyalarda alan adı ve sunucu kimliği yerine `{{SITE}}` ve `{{GUILD}}` yer tutucuları kullanılır; yükleme/sorgu sırasında `SITE_BASE_URL` (varsayılan `https://piyade-team-tsb.up.railway.app`, env: `SITE_BASE_URL` / `AI_SITE_URL` / `SITE_URL`) ve `GUILD_ID` ile dinamik doldurulur.
    - **Yeni Kanal veya Sayfa Ekleme:** İlgili JSON dosyasına (`channels.json` veya `site.json`) yeni kaydı ekleyin, gerekirse `knowledge/manual/*.md` belgesini güncelleyin ve `npm run ai:knowledge` çalıştırın (botu yeniden başlatmadan yüklemek için Discord'da `/ai bilgi-yenile` kullanın).
  - **Audience ve Yetkili Tanımı (`config.AI`):**
    - `AI_STAFF_ROLE_IDS` *(varsayılan: Yetkili, Yönetmenlik, Developer)*, `AI_MANAGEMENT_ROLE_IDS` *(varsayılan: Yönetmenlik, Developer)* ve `AI_DEVELOPER_ROLE_IDS` *(varsayılan: Developer)*.
    - Her bilgi dosyası ve kayıt defteri öğesi bir `audience` taşır (`public`, `registered`, `unregistered`, `staff`, `management`, `developer`).
  - **Kodda Zorlanan Görünürlük:** Yetkili kararı her istekte üyenin canlı Discord rollerinden sunucu tarafında verilir; kullanıcının mesajda *"ben yetkiliyim"* veya *"yönetim izin verdi"* demesi rol denetimini değiştirmez ve ihlal sayacına eklenir. Yetkisi olmayan üye için `staff`/`management`/`developer` parçaları ve kartları modele **hiç gönderilmez**. Kanal bağlantıları ayrıca `channel.permissionsFor(member).has(ViewChannel)` (60 sn kullanıcı önbellekli) ile denetlenir; Kayıt kanalı kayıtlı üyelere bağlantısız anlatılır.
  - **Çıktı Bağlantı Doğrulaması (`src/ai/security.js`):** Model çıktısındaki `<#kimlik>`, `discord.com/channels/{{GUILD}}/kimlik` ve `SITE_BASE_URL` bağlantıları kayıt defteri + kullanıcının güncel görünürlüğüne göre süzülür; uydurma, izinsiz veya yetkiliye özel bağlantılar kaldırılır (yetkili kanal adları bile yetkisize sızmaz) ve kimliksiz `linkDoğr` sayacı artırılır. `@everyone`, `@here`, `<@...>` ve `<@&...>` her zaman etkisizleştirilir.
  - **`[📍 Kanal Rehberi]` Düğmesi (`ai_guide`):** Thread karşılama mesajındaki düğme modele gitmeden ve günlük AI kotasını harcamadan kullanıcının **görebildiği** kanalları (`💬 Genel`, `🔊 Ses` + Oyun Ses, `🌐 Site` 5 temel bağlantı; yetkiliyse `🛡️ Yetkili`, yönetimse yönetim kartları dahil) gruplanmış gizli (ephemeral) embed olarak listeler.
  - **Çalışma Zamanı Doğrulama & Rapor:** Açılışta ve `/ai bilgi-yenile`'de tüm kayıtlı kanalların sunucudaki varlığı, tipi ve canlı adları doğrulanır; sonuçlar ve audience parça sayıları `/ai durum` ekranında görünür. Ayrıntılı çelişki ve inceleme raporu `docs/ai-knowledge-report.md` dosyasındadır.
* **İlgili Ortam Değişkenleri:** `AI_CHAT_API_KEY` *(yoksa `GEMINI_API_KEY`)*, `SITE_BASE_URL` *(vars. `https://piyade-team-tsb.up.railway.app`; alternatif `AI_SITE_URL` / `SITE_URL`)*, `AI_STAFF_ROLE_IDS`, `AI_MANAGEMENT_ROLE_IDS`, `AI_DEVELOPER_ROLE_IDS`, `AI_CHAT_MODEL` *(vars. `gemini-3.8-flash`)*, `AI_FALLBACK_MODEL` *(vars. `gemini-3.1-flash-lite-preview`)*, `AI_MODEL_CHAIN` *(opsiyonel, virgülle ayrılmış tam sıra)*, `AI_MODEL_ALLOW_REGEX` *(vars. `^gemini-[0-9.]+-flash(-lite)?(-[a-z0-9-]+)?$`)*, `AI_PREVIEW_LAST` *(vars. `true`)*, `AI_THINKING` *(vars. `off`; `off|low|default`)*, `AI_FIRST_TOKEN_TIMEOUT_MS` *(9000)*, `AI_INTER_CHUNK_STALL_MS` *(12000)*, `AI_TOTAL_TIMEOUT_MS` *(60000)*, `AI_HEDGE_AFTER_MS` *(4000)*, `AI_HEDGE_MAX_PER_HOUR` *(120)*, `AI_MAX_ROUNDS` *(3)*, `AI_AUTO_RETRY_ROUNDS` *(4)*, `AI_AUTO_RETRY_TOTAL_SEC` *(90)*, `AI_NEW_MESSAGE_CANCELS_PENDING` *(vars. `false`)*, `AI_IMAGE_MODEL`, `AI_ENABLED` *(true)*, `AI_IMAGE_ENABLED` *(false)*, `AI_REQUIRED_ROLE_ID`, `AI_REPORT_CHANNEL_ID`.
* **Komutlar ve Betikler:**
  - Developer'a özel `/ai` (`durum`, `ac`, `kapat`, `gorsel`, `yasakla`, `yasagi-kaldir`, `bilgi-yenile`)
  - `npm run ai:knowledge` : Bilgi tabanını üretir ve gizli bilgi taramasından geçirir.
  - `npm run ai:probe` : Elle çalıştırılan canlı sağlayıcı ölçüm betiği (`scripts/ai-probe.js`). Gerçek anahtar tanımlıysa yapılandırılmış/keşfedilen her model için 12 kısa Türkçe soruyla akışlı/akışsız ve `thinking=off/default` karşılaştırmasını ölçer; içerik veya kimlik loglamadan `OK/503/429/Timeout` ile p50/p95 gecikme tablosunu basar. `npm test` kapsamına dahil değildir.
  - `npm run ai:smoke` : Elle çalıştırılan 8 soruluk canlı duman testi.

---

### 8. 🎨 İsim Rengi Paneli, Rol Dayanıklılığı & Moderasyon
* `/renk_paneli_kur`: 6 renk seçimi, tek renk kuralı, 10 sn cooldown ve İngilizce rehber.
* **Küfür filtresi (`src/utils/profanityFilter.js`, `src/utils/aiGate.js`):**
  - 1. katman yerel akıllı filtre her zaman ücretsiz ve anında çalışır; mesaj yerel filtrede zaten yakalandıysa yapay zekaya gönderilmez.
  - 2. katman yapay zeka (Gemini) ortak **`AiGate`** katmanı üzerinden çalışır (`8 sn` zaman aşımı, en çok `2` eşzamanlı istek / `30` kuyruk sınırı, `10 dk` önbellek ve aynı anda gelen aynı istekleri birleştirme). Bot mesajları, 3 karakterden kısa/emoji/noktalama/bağlantı-only metinler elenir.
  - HTTP `429` geldiğinde `Retry-After` başlığı (`30–300 sn`, yoksa `60 sn`) boyunca yapay zeka beklemede kalır ve bu sürede yerel filtre tek başına koruma sağlar. Hatalar satır satır konsola basılmaz; `AiGate` dakikada 1 kez kimliksiz özet yazar (`[YZ FİLTRE] son 1 dk: başarılı=... hata=...`).
* **Rol Hata Dayanıklılığı:**
  - Yeni üye girişinde (`guildMemberAdd.js`) `Kayıtsız` rolü önce kimliğiyle, yoksa Türkçe ad aramasıyla (önbellek `fetch()` yenilemesi dahil) bulunur; rol otomatik oluşturulmaz, kimlik değiştiyse veya rol yoksa saatte 1 kez uyarır (denetim kanalına etiketsiz kısa not düşer).
  - Piyade AI açılış kontrolü (`src/ai/registry.js`) eksik rolü sabit adı ve kimliğiyle birlikte raporlar (`Bulunamayan rol: AI.STAFF_ROLE_IDS[...] = ...`).
  - Oyun etkinliği rol işlemleri (`activityTracker.js`) Discord kodlarını sınıflandırır: `10007` (üye sunucuda yok) sessizce atlanır; `10011` rol kimliğiyle saatte 1 uyarır; `50001/50013` rol+kod bazlı saatte 1 net hiyerarşi/`Rolleri Yönet` uyarısı verir.
* **Günlük ve Periyodik Özet Logları:** Her alt sistem konsolu tekil hata spam'iyle doldurmaz; YZ Filtre 1 dakikalık, Oyun Etkinliği / Piyade AI / Shopier sistemleri ise saatlik (ve gece `00:00` / aylık dönüşlerde) kullanıcı kimliği ve kişisel veri içermeyen toplu özet satırları üretir.
* Sadece medya kanalı koruması, `!lock` / `!unlock`, `/temizle` / `!temizle`, `/veri-sifirla`, `/rols`.

---

## 🛠️ Slash Komutları Özeti

| Komut | Yetki | Açıklama |
|---|---|---|
| `/profilim` (`/profile`) | Herkes (Kayıtlı) | Oynadığı oyunları ve kullanıcı adlarını herkese açık gösterir (30 sn cooldown). |
| `/aktivitem` (`/activity`) | Herkes | Bu ay oynadığı oyunları ve ses kanalları süresini Components V2 kartında gösterir; `⚙️ Ayarlarım` ve teşhis sunar (30 sn cooldown). |
| `/oyun` (`/game`) | Herkes | Mobil oyuncular için 4 butonla anlık oyun aktiflik rolü verir/alır (ephemeral, ses aktarmaz, her gün 00:00 TR saatinde alınır). |
| `/ses-aktarma` (`/voice-transfer`) | Sadece Developer | Oyuna göre otomatik ses aktarmayı ve Salon 1'e dönüşü tüm sunucu için açar/kapatır/gösterir; Salon 1 durum adını eşitler. |
| `/ai` | Sadece Developer | Piyade AI yönetimi: durum/sayaçlar, genel aç/kapat, görsel üretimi aç/kapat, geçici/süresiz yasaklama ve bilgi tabanı yenileme. |
| `/pi` (`/pi`) | Kayıtlı Üyeler | Pi_COİN sanal ekonomisi: `bakiye` (Components V2), `gunluk`, `yardim`, `gonder`, `siralama`, `gecmis`, `limit` *(isteğe bağlı)*, `gizlilik`, `bilgi`, `yardim-menu`. |
| `/borsa` (`/market`) | Kayıtlı Üyeler | Pi_COİN kurgusal borsa: `liste`, `bilgi`, `al`, `sat`, `portfoy`, `emir`, `emirlerim`, `haber`, `grafik`, `hava` (TR/EN otomatik tamamlama, iki adımlı onay). |
| `/sans` (`/games`) | Kayıtlı Üyeler | Pi_COİN 9 şans oyunu (kanıtlanabilir adil HMAC-SHA256): `yazitura`, `slot`, `blackjack`, `roket`, `mayin`, `cark`, `cark-bedava`, `piyango`, `duello`, `kazikazan`, `bilgi`, `dogrula`. |
| `/ekonomi` (`/economy`) | Sadece Developer | Pi_COİN denetim ve yönetimi: `durum` (Emanet/Escrow ve anonim 7 günlük RTP tablosu dahil), `kullanici` (dondur/aç), `bakiye-duzelt` (iki adımlı onay), `gecmis`, `rapor`, `yedek-al` ve `piyasa` (`durum`, `duraklat`, `devam`, `olay-tetikle`, `varlik-ekle`, `varlik-kaldir`, `varlik-ayar`, `sezon-kapat`). |
| `/entegrasyon` (`/integrations`) | Sadece Developer | Harici entegrasyon yönetimi (`shopier`: `durum`, `test`, `yoklama`, `webhook-yenile`; `youtube`: `durum`, `onizleme`, `test`, `yoklama`). |
| `/dil` (`/language`) | Herkes | Kalıcı bot dilini (`Türkçe`, `English`, `Otomatik`) seçer (10 sn cooldown). |
| `/dil-sifirla` | Developer & Yönetim | Hedef kullanıcının kayıtlı dil tercihini ve English rolünü sıfırlar. |
| `/kayit-paneli` | Yönetici | TR/EN kayıt panelini günceller (yoksa yeni oluşturur). |
| `/kayit-bilgi` | Kayıt Yetkilisi & Yönetim | Üyenin kayıt, oyun, Roblox ve (varsa) son düzenleme detaylarını sorgular. |
| `/kayıt-düzenle` (`/edit-registration`) | Sadece Developer | Seçilen kayıtlı üyenin ad ve oyun bilgilerini ön dolu formla düzenler; takma ad ve oyun rollerini günceller, yönetim sunucusundaki `1582445776217448499` kanalına detaylı log düşer. |
| `/kayit-sifirla` | Developer & Community Official | Belirtilen üyenin kaydını ve rollerini sıfırlar, Kayıtsız rolü verir. |
| `/veri-sifirla` | Developer & Sunucu Sahibi | Güvenli yedek alarak Uyarılar, Kayıtlar veya Hepsi için verileri sıfırlar. |
| `/uyari-panel` | Developer & Yönetim | Disiplin & Uyarı Verme Panelini kurar. |
| `/uyari-iptal` | Developer & Yönetim | Verilen bir uyarıyı ID'si ile iptal eder. |
| `/renk_paneli_kur` | Yönetici | İsim rengi seçim panelini kurar. |
| `/temizle` / `!temizle` | Mesajları Yönet | Belirtilen miktarda mesajı kanaldan siler (1 - 300). |
| `/rols` | Kurucu & Developer | Sunucudaki rolleri ve ID'lerini hiyerarşi sırasıyla listeler. |

---

## 🌐 Dahili Güvenli REST API Dokümantasyonu

Bot aynı Node.js sürecinde Express ile REST API sunar. `/api/health` dışındaki tüm uç noktalar `Authorization: Bearer <API_SECRET>` gerektirir.

### 📌 Önemli Endpoint ve Alanlar
* **Aktör Türleri (`X-Actor-Type` + `X-Actor-Id`, tüm uçlarda `Authorization: Bearer <API_SECRET>` zorunlu):**
  - `discord` *(varsayılan)*: Mevcut Discord üyesi aktör davranışı.
  - `site-guest`: `X-Actor-Id` değeri `"g_" + 32 hex` (site tarafından tek yönlü özetlenmiş misafir kimliği) olmalıdır. Yalnızca `GET /api/capabilities`, `GET /api/games` ve `GET /api/roblox/lookup` (aktör başına **10/dk**) uçlarına erişir; diğer her uçta `403 ACTOR_NOT_ALLOWED` döner.
  - `site-service`: `X-Actor-Id: site` olmalıdır (genel **120/dk**; site başvuru yazma uçları **30/dk**, sorgu uçları **120/dk**; ekonomi hesap başına yazma **30/dk**, okuma **120/dk**). Yalnızca `GET /api/capabilities`, `GET /api/games`, `GET /api/roblox/lookup`, `POST /api/roblox/avatars`, `PUT/DELETE /api/roblox/site-claims/:robloxId`, `GET /api/directory`, `POST /api/directory/lookup`, `/api/site-applications*` ve `/api/economy/*` uçlarına erişir; diğer her uçta `403 ACTOR_NOT_ALLOWED` döner.
* **`GET /api/capabilities`**: Yetenek bildirimi ucu (`discord`, `site-guest`, `site-service`; `Cache-Control: private, max-age=30`). `{ version, features, disabledReasons, time }` döndürür. `features` yalnızca o an gerçekten çalışan yetenekleri (`games`, `roblox-lookup`, `roblox-avatars`, `roblox-site-claims`, `directory`, `site-applications`, `economy-core`, `economy-market`, `economy-games`) içerir; yetkili kanalı, bot yetkisi, veritabanı veya ekonomi yazma kilidi yüzünden kapalı bir özellik varsa `features` listesine eklenmez ve nedeni `disabledReasons` içinde verilir.
* **`GET /api/games`**: Web kayıt formu için etkin oyunları (`id`, `emoji`, `name`, `buttonLabel`, `usernameLabel`, `usernamePlaceholder`, `validate`, `verifier`) döndürür (`roleId` döndürülmez). `discord`, `site-guest` ve `site-service` erişebilir.
* **`GET /api/roblox/lookup?query=...(&ignoreOwnerRef=m_xxx)`**: Aktör doğrulamalı (`discord`/`site-guest`: 10/dk, `site-service`: 120/dk) canlı Roblox profil ön izleme ve çakışma kontrolü sunar (`status`: `FOUND` | `NOT_FOUND` | `BANNED` | `TEMPORARY_ERROR`). `alreadyRegistered` hem Discord kayıtlarını hem `siteRobloxClaims` sahiplenmelerini kapsar; `ignoreOwnerRef` yalnızca `site-service` aktöründe geçerlidir (başka üyenin kimliği asla sızdırılmaz).
* **`POST /api/roblox/avatars`**: Yalnızca `site-service`. Gövde `{ ids: [en çok 100 robloxId] }` → `{ [id]: url | null }` (6 saat bellek önbellekli, yalnızca `https://*.rbxcdn.com` doğrulanmış küçük resim URL'leri).
* **`PUT /api/roblox/site-claims/:robloxId`** & **`DELETE /api/roblox/site-claims/:robloxId`**: Yalnızca `site-service`. Site Google üyeleri için "1 Roblox = 1 üye" sahiplenme kaydı (`siteRobloxClaims: { [robloxId]: { ownerRef, at } }`, atomik disk kaydı). `PUT` `{ ownerRef: "m_..." }` Discord kaydı veya başka `ownerRef` ile çakışırsa `409 ROBLOX_ALREADY_REGISTERED` döner (kimin olduğu sızmaz), aynı `ownerRef` için idempotent çalışır. `DELETE` `{ ownerRef }` eşleşirse siler, değilse `403 CLAIM_OWNER_MISMATCH` döner. Discord kayıt akışları (modal ve `POST /api/register`) da `siteRobloxClaims`'teki Roblox hesaplarını reddeder.
* **Site Google Üyeleri Başvuru Sistemi (Yalnızca `site-service`; `discord` ve `site-guest` için `403 ACTOR_NOT_ALLOWED`):**
  - **`POST /api/site-applications`** *(30/dk)*: Gövde `{ applicationId ("ga_" + 24 hex, idempotent anahtar), ownerRef ("m_..."), nickname, accountName?, ageGroup ("13-17" | "18+"), parentConsent, lang, games: [{ id, username }], submittedAt? }`.
    - Discord kayıt akışıyla aynı temizlik/küfür/mention/link kurallarını ve `games.config.js` oyun kullanıcı adı doğrulamalarını uygular (`13-17` için `parentConsent: true` zorunludur, `<13` reddedilir). Roblox seçilmişse botun kendi `robloxService` servisiyle yeniden doğrular, çoklu hesap kontrolü yapar ve gerekirse `ownerRef` adına claim koyar.
    - Aynı `ownerRef` için bekleyen başvuru varsa `409 PENDING_EXISTS` (mevcut `applicationId` ile); aynı `applicationId` tekrar gelirse `200` ile mevcut durumu döndürür ve yeni kart atmaz.
    - Başarıda `201 { applicationId, status: "pending", createdAt, expiresAt }` döner. Yetkili kanalına yazılamazsa `503 STAFF_CHANNEL_UNAVAILABLE` döner ve kayıt + yeni claim geri alınır.
  - **`GET /api/site-applications/:id`** & **`GET /api/site-applications?ids=a,b,c`** *(120/dk, toplu sorguda en çok 50 kimlik)*: Yalnızca `{ id, status, decidedAt, reason (yalnızca rejected; sanitize), expiresAt }` döndürür; yetkili Discord kimliği veya adı **asla** dönmez. Bilinmeyen kimlikte tekil uç `404 { error, code: "UNKNOWN_APPLICATION" }` verir.
  - **`POST /api/site-applications/:id/withdraw`** *(30/dk)*: `pending` durumundaki başvuruyu `withdrawn` yapar, yetkili kartını `↩️ Başvuru Geri Çekildi` durumuna günceller (butonları kaldırır) ve Roblox claim'ini bırakır. Zaten karara bağlanmışsa `409` döner.
  - **Yetkili Kartı ve Durum Geçişleri (Yönetim Sunucusu — `1581741748294779021`):**
    - Kart mavi tonlu (`#1D9BF0`) ve belirgin `"🌐 Bu kişi Google hesabıyla giriş yaptı; Discord hesabı YOK"` etiketiyle gönderilir; Discord rolü verilmez, DM atılmaz, thread açılmaz ve ping (`allowedMentions: { parse: [] }`) atılmaz.
    - **Kişisel veri azaltma:** Google e-postası, Google gerçek adı ve IP adresi karta konmaz ve veritabanında saklanmaz; konsola yalnızca kimliksiz sayaçlar yazılır.
    - **Durum geçişleri:** `pending` → `approved` (yeşil kart, butonlar kalkar, Roblox claim kalır) | `rejected` (kırmızı kart, `5-300` karakter zorunlu & temizlenmiş red sebebi, Roblox claim bırakılır) | `withdrawn` (geri çekildi, Roblox claim bırakılır) | `expired` (30 gün dolunca otomatik düşer, Roblox claim bırakılır). Başvuru bazlı bellek kilidi eş zamanlı çift kararı engeller; kart mesajı silinmişse karar uçları yeni kart atmadan kaydı günceller.
    - **Veri saklama süresi (30 gün):** Açılışta ve her saat çalışan temizlik görevi 30 günden eski `pending` başvuruları `expired` yapıp claim'i bırakır; karara bağlanmış (`approved`/`rejected`/`withdrawn`/`expired`) kayıtları 30 gün sonra veritabanından kalıcı olarak siler.
* **`POST /api/register`**:
  - **Yeni Gövde:** `{ discordId?, name, gender: "male" | "female", games: [{ id, username }], lang: "tr" | "en" }` (Not: `lang` yalnızca bu başvuru için kullanılır, kalıcı dil tercihini değiştirmez).
  - **Geriye Dönük Uyum:** Eski `{ realName, robloxInput, gender }` gövdesi de desteklenir.
  - **Hata Kodları (`{ error, code, details? }`):** `NO_GAME_SELECTED`, `NAME_INVALID`, `GAME_USERNAME_INVALID` (`details.game`), `ROBLOX_NOT_FOUND`, `ROBLOX_BANNED`, `ROBLOX_LOOKUP_FAILED` (503 geçici hata), `ROBLOX_ALREADY_REGISTERED`, `ALREADY_REGISTERED`, `RATE_LIMITED`.
* **`GET /api/register/status/:id`**, **`GET /api/member/:id/profile`**, **`GET /api/admin/members`**, **`GET /api/admin/members/:id`**:
  - Yanıtlardaki `registration` (ve `pending` durumunda `application`) nesnesi artık `displayName` ve `games: [{ id, username, verified, robloxId?, robloxProfileUrl? }]` alanlarını da içerir (eski kayıtlar okuma sırasında otomatik uyarlanır).
* **`GET /api/member/:id/activity?lang=tr|en`**: Üyenin bu ayki kişisel oyun etkinliği özetini (`/aktivitem` ile birebir aynı mantıkla; canlı oturum ve Roblox aile gruplaması dahil) döndürür.
* **`GET /api/stats/top-games?scope=month|all&limit=8&lang=tr|en&group=family`**: Sunucuda en çok oynanan oyun ailelerinin anonim sıralamasını (`families` + geriye dönük `games`, `computedAt`) döndürür (hiçbir kullanıcı ID'si içermez, 60 sn önbellekli).
* **`GET /api/stats/summary`**: Sunucudaki `activeThisMonth` ("Bu ay aktif"), `playingNow` ("Şu an oyunda"), `uncertainCount`, `computedAt`, `families` ile birlikte eski site uyumlu `activeRegisteredCount`, `totalMemberCount`, `onlineCount`, `playingCount`, `updatedAt` alanlarını anonim olarak döndürür (60 sn önbellekli).
* **`GET /api/directory?query=&limit=&cursor=&excludeSelf=1`**: Site üzerindeki "Sohbet" özelliği için kayıtlı, sunucuda bulunan ve bot olmayan üyelerin rehberini döndürür (`Authorization: Bearer` + `X-Actor-Id` zorunlu, aktör başına **60/dk** hız sınırı, 30 sn bellek önbelleği).
  - **Dönen 7 Alan (fazladan kişisel veri yok):** `id`, `displayName`, `discordAvatarUrl` (128 px PNG), `robloxId`, `robloxUsername`, `robloxAvatarUrl` (6 saat önbellekli, yalnızca `https://*.rbxcdn.com` doğrulanmış, yoksa `null`), `hasRoblox`.
  - **Arama ve Sayfalama:** `query` (en çok 40 karakter, Türkçe/İngilizce harf duyarsız `displayName` + `robloxUsername`), `limit` (varsayılan `30`, en çok `50`), alfabetik sıra, kararlı keyset `cursor` (`{ items, nextCursor, hasMore, total }`), `excludeSelf=1` aktörü çıkarır.
* **`POST /api/directory/lookup`**: Gövde `{ ids: [en çok 100 Discord ID], includeGames?: boolean }`. Aynı 7 alanla yalnızca verilen ID'ler içindeki kayıtlı ve sunucuda mevcut insan üyeleri **istek sırasıyla** döndürür (kayıtsız/bot/ayrılanlar atlanır; geçersiz/uzun girdide `400 { error, code }`). `includeGames: true` yalnızca `site-service` aktöründe her öğeye `games: [{ id, username }]` ekler (eski kayıtlarda `robloxUsername` okuma sırasında dönüştürülür); diğer aktörlerde bu alan asla dönmez.
* Diğer uç noktalar: `GET /api/member/:id/roles`, `POST /api/feedback`, `POST /api/admin/warn`, `POST /api/admin/warn/:id/evidence`.

---

## 🪙 Pi_COİN Sanal Ekonomi Çekirdeği

> **ÖNEMLİ — GERÇEK PARA YOK:** Pi_COİN sanal oyun parasıdır; gerçek değeri yoktur, gerçek kripto para değildir ve **"Pi Network" kripto parasıyla hiçbir ilişkisi yoktur**. Gerçek para, Robux, hesap veya dış varlığa çevirme, satın alma ya da çekme özelliği **kesinlikle yoktur**.

### 1. Temel İlkeler ve Muhasebe Değişmezleri
- **Tam Sayı / BigInt Para:** Tüm bakiye ve tutarlar `BigInt` tam sayıdır (JSON dosyalarında ve API'de dize olarak saklanır; kayan nokta yoktur). Ücret ve ödemeler her zaman **aşağı** yuvarlanır, kalan kuruş Merkez Kasası'na (`sys:treasury`) gider.
- **Değişmez Çift Taraflı Defter (`src/economy/store/fileStore.js`):** Her bakiye değişimi önce yalnızca ekleme yapılan (append-only) `${VOLUME}/economy/ledger-YYYY-MM.jsonl` dosyasına yazılır (`from`, `to`, `amount`, `seq`, `ts`, `type`, içeriksiz `meta`), sonra bellek durumu güncellenir.
- **Zorunlu 3 Değişmez:**
  1. Hiçbir kullanıcı hesabı ve Emanet (`sys:escrow`) bakiyesi negatif olamaz (Merkez Kasası `sys:treasury` yalnızca borsa satış ödemeleri, haftalık temettü ve şans oyunu kazanç ödemelerinde eksiye geçebilir; bu değer `/ekonomi durum` ekranında **"Piyasa Dengesi"** olarak izlenir).
  2. Her zaman `Σ(tüm kullanıcı hesapları + Merkez Kasası + Emanet + silinenler + yakılan) = Σ(mint)` sağlanır.
  3. Defter sıra numarası (`seq`) kesintisiz `+1` artar.
- **Eşzamanlılık ve İdempotensi:** Hesap başına sıralı promise kuyruğu kilidi (iki hesapta alfabetik sıra → deadlock imkânsız) ve 24 saatlik `Idempotency-Key` koruması (aynı anahtar aynı sonucu döner; farklı gövde `409 DUPLICATE_REQUEST`).
- **Gizlilik ve Hesap Silme:** Defterde serbest kullanıcı metni yoktur; konsola kullanıcı kimliği veya tutar yazılmaz (yalnızca kimliksiz sayaçlar). Üye sunucudan ayrıldığında veya Google site hesabı silindiğinde bakiye `account.delete.burn` ile yakılır, kişisel veriler silinir ve defter satırları `"deleted"` olarak anonimleştirilir.

### 2. Yapılandırma Özeti (`config/economy.config.js`)

| Ayar | Varsayılan | Açıklama |
|---|---|---|
| `CURRENCY` | `Pi_COİN` / `Pi` / `🪙` | Para birimi adı, kısa kodu ve simgesi |
| `START_BALANCE` | `5.000` | İlk kullanımda tembel açılan hesap başlangıç bakiyesi (`faucet.start`) |
| `DAILY_BASE` / `STREAK_BONUS` / `MAX` | `1.000` / `100` / `1.000` | `Europe/Istanbul` günlük ödül + 10 güne kadar seri bonusu (`STREAK_GRACE_HOURS: 36`) |
| `FAUCET_DAILY_CAP` | `5.000.000` | Sunucu geneli günlük toplam faucet dağıtım sınırı |
| `HELP_PACKAGE` | `<200` → `500` / `24 sa` | Net serveti düşük üyelere 24 saatte bir yardım paketi |
| `TRANSFER` | Min `10`, `%5` (min `1`), Günlük `5.000`, Çift net `10.000`, Bekleme `60 sn` | Yeni üye (`<24 sa`) transfer yapamaz (`0`); `>1.000` iki adımlı onay; `>10.000` / şüpheli kalıp izleme uyarısı |
| `COMMAND_CHANNEL_IDS` | `['1559316204030533722']` | `/pi gunluk`, `gonder`, `siralama` yalnızca burada; diğerleri her yerde ephemeral |
| `MAX_PAYOUT_PER_ROUND` | `5.000.000 Pi` | Tek oyun turunda ekonomiyi koruyan azami ödeme tavanı (oyun kısıtı değil; Kazı Kazan `100.000 Pi`) |
| `SELF_LIMIT_ENABLED` / `GAME_LIMITS` | İsteğe bağlı limit `açık` (varsayılan `null`, gecikme `0`), min bahis `10 Pi` | Varsayılan kayıp limiti YOKTUR; isteğe bağlı `GAMES_REQUIRE_ROLE_ID` rol kapısı |
| `LEADERBOARD` | İlk `10`, gizlilik destekli, yetkililer ödülden hariç | Yalnızca net servet sıralaması (haftalık/aylık); kumar kazancı sıralaması YOK |
| `RETENTION` / Yedek | Defter `12 ay`, Yedek `7 gün`, PnL `400 gün` | 12 aydan eski defterler kimliksiz özet dosyasına sıkıştırılır; `accounts.json` atomik + `.bak` |

### 3. İflas Kuralı, İsteğe Bağlı Kendi Limiti, Kaldırılan Özellikler ve v3 Veri Geçişi (`src/economy/responsible.js`)
- **Kaldırılan Özellikler:** Şans oyunlarındaki **Mola** özelliği (`/pi mola`, `/ekonomi sifirla-mola`, `POST /api/economy/break`, mola butonları ve `ON_BREAK` hata kodu), varsayılan `10.000 Pi` günlük kayıp limiti, `24 saat` limit artış gecikmesi, `45 dk` oturum hatırlatması, ardışık `3` tur sonrası *"Tekrar Oyna"* kesmesi, yeni üye `100 Pi` oyun bahis tavanı, `%25` cüzdan bahis sınırı, oyun başına sabit `MAX_BET` tavanları ve altbilgideki *"Sorumlu oyna"* ibaresi tamamen kaldırılmıştır. *(Not: Yeni üyeler için `24 saat` transfer kısıtı hesap sızdırma önlemi olarak korunur.)*
- **İflas Kuralı (`BANKRUPT`):** Oyunu engelleyen tek genel kural **iflastır**. Cüzdan bakiyesi seçilen oyunun en düşük bahsinden azsa (genel `10 Pi`, Piyango `100 Pi`, Kazı Kazan seçili bilet fiyatı) oyun `BANKRUPT` döner. Portföydeki borsa varlıkları iflas sayımını etkilemez; üye portföyünü satarak veya `/pi gunluk`, `/pi yardim` ya da `/sans cark-bedava` alarak hemen devam edebilir.
- **İsteğe Bağlı Kendi Limiti (`/pi limit`, `SELF_LIMIT_ENABLED: true`):** Varsayılan olarak **kapalıdır** (`null`). İsteyen üye `/pi limit <miktar>` ile kendi günlük net kayıp limitini koyabilir ve `/pi limit kaldir:true` ile **anında** (`0` gecikme) kaldırabilir. Limit dolduğunda yalnızca o üyenin oyunları gün sonuna veya limiti kaldırana kadar `SELF_LIMIT_REACHED` ile kilitlenir; `SELF_LIMIT_ENABLED: false` yapıldığında komut ve kontrol tamamen devre dışı kalır.
- **Açılışta İdempotent v3 Veri Geçişi (`schemaVersion: 3`):** Bot eski `v1`/`v2` `accounts.json` ile açıldığında tek seferlik olarak önce `${VOLUME}/economy/backups/accounts-pre-migration-v3-<zaman>.json` yedeğini alır, tüm eski `responsible` bloklarını siler (aktif mola kilitleri açılır), eski sistem varsayılanı olan `"10000"` limitleri temizler, `"10000"` dışındaki kullanıcı tarafından özel belirlenmiş limitleri `selfLimit` olarak korur *(not: eski şemada kullanıcı/varsayılan ayrımı bayrağı bulunmadığından tam `10000` değerleri sistem varsayılanı sayılarak sıfırlanır)*, `audit.jsonl` dosyasına içeriksiz `"migration.remove_break: N hesap"` kaydı yazar ve yetkili log kanalına kimliksiz tek satır özet gönderir. Yeniden başlatmalarda tekrar çalışmaz.

### 4. REST API Uçları (`/api/economy/*`), Kâr/Zarar Düzeltmesi ve Kişi Rehberi
Yalnızca `site-service` aktörüne (`Bearer + X-Actor-Type: site-service + X-Actor-Id: site`) açıktır (diğer aktörlere `403 ACTOR_NOT_ALLOWED`). Kullanıcı işlemlerinde `X-Acting-Account: d:<id> | g:<memberId>`, tüm yazan (`POST`) uçlarda `Idempotency-Key` zorunludur. Hız sınırı hesap başına yazan **30/dk**, okuyan **120/dk**'dır.
- `GET /api/economy/me` — Cüzdan, net servet, `equityStartOfDay`, `equityNow`, kâr/zarar pencereleri (`today`, `week`, `week7`, `total`, `todayPct`; başlangıç tabanı `<= 0` ise `todayPct: null`; transferler ve `5.000 Pi` başlangıç sermayesi K/Z dışı), seri, `nextDailyAt`, **`bankrupt`**, **`minBet`**, **`selfLimit: { enabled, amount | null, usedToday }`** ve gizlilik *(eski `responsible` alanı kaldırıldı)*.
  - **Kâr/Zarar Hatasının Kök Nedeni ve Düzeltmesi:** Önceden (1) `src/economy/pnl.js` `faucet.start` (`5.000 Pi` başlangıç bakiyesi) kaydını `faucet.*` kuralıyla `rewards` (ödül/kâr) içine eklediği için açılış gününde bugünkü K/Z yapay olarak `+5.000 Pi` şişiyor ve yüzde `+%100` gibi bozuk çıkıyordu; (2) borsa gerçekleşmemiş K/Z'si gün başı farkı yerine kümülatif ekleniyordu. Düzeltmeyle `faucet.start` ayrı `startCapital` olarak tutulur (ödül/K/Z dışı), `dayStartPortfolios` + `dayBaseline` (`schemaVersion: 2` otomatik migrasyonla) günlük gerçekleşmemiş farkı ve gün başı net servetini (`equityStartOfDay`) doğru hesaplar.
- `POST /api/economy/daily`, `POST /api/economy/help`, `POST /api/economy/transfer` (`{ to, amount }`)
- `GET /api/economy/history?cursor=&type=&category=&limit=` — Banka arayüzü için her kayıtta `{ id, ts, type, amount, balanceAfter, ref, category }` döner. `type` yalnızca kararlı `snake_case` kodlardır (`daily`, `help`, `transfer_in`, `transfer_out`, `transfer_fee`, `market_buy`, `market_sell`, `market_fee`, `market_tax`, `dividend`, `game_coinflip`, `game_slot`, `game_blackjack`, `game_rocket`, `game_mines`, `game_wheel`, `game_wheel_free`, `game_lottery`, `game_scratch`, `game_duel`, `admin_adjust`, `start_balance`); ham noktalı defter türleri (`market.buy` vb.) API dışına **asla sızmaz**. `balanceAfter` defterin kronolojik sırasından üretilir; `category` (`oyun` | `borsa` | `odul` | `transfer` | `ucret`); `ref` varlık kodu, tur kimliği veya (yalnızca transfer ve düello için) karşı tarafın görünen adıdır.
- `GET /api/economy/directory?q=&limit=30&cursor=` & `POST /api/economy/directory/lookup` (`{ accts }` en çok 50) — Yalnızca `site-service`. Ekonomiye uygun (aktif, dondurulmamış, kayıtlı, Askıda/Yasaklı/bot olmayan) Discord hesaplarını alfabetik, Türkçe harf toleranslı arama ve 30 sn önbellekle döndürür; çağıran hesabı (`X-Acting-Account`) hariç tutar. **Yalnızca 4 alan döner:** `{ acct: "d:...", displayName, avatarUrl (Roblox > Discord), badge: "discord" }`.
- `GET /api/economy/leaderboard?scope=networth&period=week|month`, `GET /api/economy/facts/random`
- `POST /api/economy/settings` (`{ limit?, removeLimit?, resetLimit?, privacyHidden? }`) — İsteğe bağlı kendi limitini anında koyar veya kaldırır. *(Eski `POST /api/economy/break` ucu kaldırıldı; çağrıldığında `404 NOT_FOUND` döner.)*
- `POST /api/economy/accounts/:acct/status` (`{ status: "frozen"|"active"|"deleted", reason? }`) — Google/Discord yaşam döngüsü yönetimi.
- **Site Geriye Uyumluluk Notu (Deploy: Önce Bot, Sonra Site):**
  - `GET /api/economy/me` yanıtından `responsible` kaldırılmış; yerine `bankrupt: boolean`, `minBet: "10"` ve `selfLimit: { enabled, amount, usedToday }` eklenmiştir. Site arayüzü `me.responsible` alanını opsiyonel (`?.`) okumalı ve yeni alanlara geçmelidir.
  - `GET /api/economy/games` ve `GET /api/economy/games/catalog` içinde oyun başına `maxBet` kaldırılmış; yerine `betRule: "balance"` *(Piyango `"ticket"`, Kazı Kazan `"fixed_ticket"`)*, `minBet` ve `payoutCap` eklenmiştir.
  - Oyun hata kodları: `BANKRUPT`, `INSUFFICIENT_FUNDS`, `COOLDOWN`, `GAME_ACTIVE`, `ROLE_REQUIRED`, `SELF_LIMIT_REACHED`, `ACCOUNT_FROZEN`. Eski `ON_BREAK`, `LOSS_LIMIT_REACHED`, `BET_TOO_HIGH` ve `NEW_MEMBER_MAX_BET` artık üretilmez; `POST /api/economy/break` artık `404` döner.

### 5. Doğrulama ve Simülasyon Araçları
- `npm run eco:verify` (`scripts/eco-verify.js`): Tüm defteri en baştan yeniden oynatır, `accounts.json` anlık görüntüsüyle karşılaştırır ve 3 değişmezi denetler (tutarsızlıkta yazma kilidi uyarısı verir).
- `npm run eco:simulate-core` (`scripts/eco-simulate-core.js`): 200 sahte hesap ve 90 simüle gün boyunca günlük ödül, transfer, yardım paketi, limit, hesap silme ve rastgele çökme noktalarında (snapshot yazılmadan yeniden başlatma) toparlama kanıtını çalıştırır.

---

## 📈 Pi_COİN Kurgusal Borsa Sistemi (2. Parça)

> **ÖNEMLİ — KURGUSAL OYUN PİYASASI:** Kurgusal oyun piyasasıdır; yatırım tavsiyesi değildir; Pi_COİN'in gerçek değeri yoktur. Gerçek şirket, marka, borsa kodu veya ürün adı kullanılmaz; tüm varlıklar Piyade temalıdır.

### 1. 24 Kurgusal Varlık Kataloğu (`src/economy/market/assets.js`)
Gerçek borsalarla (NYSE/NASDAQ/BIST/kripto — ör. `BLK`, `RKT`, `EVR`, `BKN`, `ALT`, `KAS`, `SLN`, `PTL`, `P10`, `RYL`, `TAJ`) kod çakışmasını önlemek için tüm 24 varlık benzersiz **4 karakterli** Piyade kodlarıyla tanımlanır. İlk 3 varlık (`PYDH`, `TACM`, `BCNG`) listelerin en üstüne sabitlenmiştir:

| Kod | Ad (TR) | Sektör | Tier | Başlangıç | Günlük Oynaklık | Özel Davranış / Temettü |
|---|---|---|---:|---:|---:|---|
| **`PYDH`** 📌 | Piyade Holding | Holding | 1 | 100 Pi | %3,0 | Haftalık %0,40 temettü + **Sunucu Etkinlik Endeksi** (`±%1,5/gün`) |
| **`TACM`** 📌 | Taç Madencilik ve Kuyumculuk | Değerli Maden | 1 | 250 Pi | %2,5 | Haftalık %0,20 temettü + **Negatif Beta (-0,35) Güvenli Liman** |
| **`BCNG`** 📌 | Bacon Gıda ve Lojistik | Gıda & Lojistik | 1 | 80 Pi | %4,0 | Haftalık %0,25 temettü + Haber duyarlı |
| `RYLB` | Rayline Bulut Sistemleri | Teknoloji | 2 | 150 Pi | %6,0 | Teknoloji ivmesi |
| `SCKE` | Sıcak Enerji ve Güneş A.Ş. | Enerji | 2 | 95 Pi | %4,5 | Haftalık %0,20 temettü + 30 günlük mevsimsel dalga |
| `KASS` | Kasa Güvenlik ve Sigorta | Sigorta | 2 | 120 Pi | %3,0 | Haftalık %0,30 temettü |
| `ZRHS` | Zırhlı Savunma Sanayi | Savunma | 2 | 180 Pi | %5,0 | Haftalık %0,15 temettü |
| `BLKP` | Blok Yapı ve İnşaat | İnşaat | 2 | 75 Pi | %5,5 | Haftalık %0,15 temettü |
| `NSNO` | Nişancı Optik ve Teknoloji | Tüketici Teknolojisi | 2 | 110 Pi | %6,5 | — |
| `SLNM` | Salon Medya ve Yayın | Medya | 2 | 65 Pi | %5,0 | Haftalık %0,10 temettü |
| `KRYH` | KuryeHız Lojistik | Lojistik | 2 | 70 Pi | %5,0 | — |
| `CAYB` | Çay Bahçeleri Gıda | Gıda (Defansif) | 2 | 55 Pi | %2,5 | Haftalık %0,35 temettü |
| `DNCH` | Dinç Havayolları | Ulaşım | 2 | 90 Pi | %6,0 | — |
| `LGSP` | Lig Spor Kulüpleri | Spor | 2 | 60 Pi | %7,0 | — |
| `PXLF` | Piksel Oyun ve Dijital | Dijital Varlık | 3 | 40 Pi | %12,0 | — |
| `MEMK` | Meme Koin Piyade | Topluluk & Viral | 3 | 12 Pi | %18,0 | Viral dalga döngüsü |
| `RKTG` | Roket Girişim | Girişim | 3 | 30 Pi | %15,0 | Nadir büyük sıçrama (moonshot) |
| `KPKT` | Köpük Teknoloji | Deneysel Teknoloji | 3 | 45 Pi | %16,0 | **Balon döngüsü** (şişme → sert patlama → sakinleşme) |
| `EJDE` | Ejder Eğlence Stüdyoları | Eğlence | 3 | 35 Pi | %11,0 | — |
| `ALTF` | Altın Fırtına Emtia | Emtia | 3 | 50 Pi | %10,0 | — |
| `PTLC` | Patlak Cips Atıştırmalık | Gıda & Viral | 3 | 20 Pi | %14,0 | — |
| `P10X` | Piyade 10 Endeks Fonu | Endeks Fonu | 1 | 100 Pi | %3,0 | İlk 10 varlıktan günlük yeniden dengelenen endeks |
| `EVRN` | Evrensel Piyade Fonu | Endeks Fonu | 1 | 100 Pi | %2,5 | Tüm 21 hisse/emtia varlığının bileşik endeksi |
| `HZBN` | Piyade Hazine Bonosu | Tahvil | 1 | 100 Pi | %0,3 | Günlük +%0,15 sabit tahakkuk + faiz olayı adımı |

* **Yeni Varlık Ekleme:** Kod tarafında `src/economy/market/assets.js` içindeki `DEFAULT_ASSETS` dizisine tek bir kayıt eklemek yeterlidir; çalışma zamanında ise Developer `/ekonomi piyasa varlik-ekle` komutuyla yeni varlık ekleyebilir.

### 2. Fiyat Motoru Nasıl Çalışır? (Sade Türkçe)
- **Kriptografik Rastgelelik (`src/economy/market/rng.js`):** Borsa kodunda `Math.random` **hiç kullanılmaz**. Tüm fiyat adımları, haber seçimleri ve olaylar Node.js'in kriptografik güvenli `crypto.randomBytes` / `crypto.randomInt` kaynağıyla üretilir.
- **Tam Sayı Birimler ve Orantılı Sahiplik (`src/economy/market/math.js`):**
  - Fiyatlar **mili-Pi** tam sayısı (`1 Pi = 1.000 mili`), pozisyonlar **mikro-adet** tam sayısı (`1 adet = 1.000.000 mikro`) olarak `BigInt` ile tutulur.
  - Güncel değer `floor(mikroAdet × fiyatMili / 10⁹) Pi` olarak hesaplanır; yatırılan tutar `A`, fiyat `P` iken adet `A / P` olduğundan fiyat ikiye katlanınca pozisyon değeri de ikiye katlanır, yarıya inince yarıya iner ve istenen anda satılabilir.
- **Adil Uzun Vadeli Denge (Martingale):** Fiyatlar piyasa rejimi (`euphoria`/`normal`/`concern`/`panic`), varlık rejimi (`bull`/`bear`/`sideways`/`turbulent` — uzun vadede simetrik 0 yön), GARCH(1,1) oynaklık kümelenmesi, piyasa + sektör + varlık korelasyonu ve kompanze sıçramalarla her **15 saniyede** bir ilerler. Komisyon öncesi beklenen getiri uzun vadede `0`'a yakınsar (hiçbir varlık sonsuza dek tek yöne uçmaz veya 30 gün sıkışmaz; başlangıç fiyatının `%5`'i tabandır).
- **Devre Kesici:** Tek adımda fiyat en fazla `±%6` değişir; 15 dakikada `±%20` aşılırsa o varlık **2 dakika** işleme kapatılır (`halt`) ve duyurulur.
- **Sunucu Etkinlik Endeksi (`PYDH`):** Sunucunun son 24 saatlik kimliksiz toplu çevrimiçi + ses hareketliliği yalnızca `PYDH` temel değerine günde en çok `±%1,5` yumuşak etki eder (kişisel veri kullanılmaz).
- **Korku–Açgözlülük Piyasa Havası (0–100):** 24 saatlik yükselen/düşen oranı, ortalama getiri ve oynaklıktan hesaplanır; `/borsa hava` ve `GET /api/economy/market/mood` üzerinden herkese açık sunulur.
- **Gerçek Mumlar (Sahte Geçmiş Yok):** `1m`, `5m`, `15m`, `1h`, `1d` mumları yalnızca gerçek adımlardan oluşur; botun ilk kurulumunda sahte 7 günlük mum üretilmez (yeterli veri birikene kadar API `historyBuilding: true` döndürür). Bot kapalı kaldığı süre için sahte boşluk üretmez (`CATCHUP_ON_RESTART: false`).

### 3. Haber & Olay Kütüphanesi Nasıl Genişletilir?
- Tüm içerikler iki dilli (TR/EN) olarak `src/economy/market/newsLibrary.js` dosyasındadır:
  - **`NEWS_TEMPLATES` (132 şablon):** Makro, sektör, şirket, teknoloji ve dedikodu başlıkları (`{name}`, `{code}`, `{sector}` yer tutucuları).
  - **`STORY_ARCS` (42 üç aşamalı hikâye dizisi):** Başlangıç → gelişme → kapanış şeklinde saatler içinde ilerleyen olay örgüleri.
  - **`GLOBAL_EVENTS` (14 küresel olay):** Coşku Dalgası, Panik Günü, Faiz İndirimi, Faiz Artışı vb.
  - **`COMPANY_STORIES` (18 Piyade lore hikâyesi):** Varlıklara özel topluluk hikâyeleri.
- Aynı şablon+varlık 6 saat boyunca tekrarlanmaz, saatte en çok `10` haber çıkar. Öncü haberlerin `%65`'i (`NEWS_ACCURACY`) yayın **sonrasında** 10–60 dakika içinde ilgili yönde yumuşak sürüklenme uygular (yayından önce fiyat sızıntısı yoktur).
- Developer'ın `/ekonomi piyasa olay-tetikle` ile başlattığı olaylar herkese **5 dakika önceden** duyurulur ve denetim kaydına işlenir. Haber kanalına giden tüm embed'ler etiket/bağlantı temizliğinden geçer ve *"Piyasa Yöneticisi 🤖"* imzası taşır.

### 4. Yapılandırma Özeti (`config/market.config.js`)

| Ayar | Varsayılan | Açıklama |
|---|---|---|
| `TICK_SEC` | `15` | Fiyat motoru adım aralığı (saniye) |
| `CANDLE_TIMEFRAMES` | `1m, 5m, 15m, 1h, 1d` | Tutulan mum periyotları (saklama: `3g / 14g / 30g / 180g / sonsuz`) |
| `FEE` | `%0,5` (min `1 Pi`) | Alım ve satım işlem komisyonu (Kasaya aktarılır) |
| `TAX_PROFIT_PCT` | `%2` | Yalnızca satışta gerçekleşen pozitif kârdan alınan oyun vergisi |
| `MIN_TRADE` | `10 Pi` | En küçük alım/satım/emir tutarı |
| `MAX_POSITION` | `50.000 Pi` / Net servetin `%60`'ı / Tier 3'te `%25`'i | Tek varlıkta pozisyon yoğunlaşma sınırları |
| `TRADE_COOLDOWN_SEC` | `10` | Aynı hesap için alım/satım arası bekleme süresi |
| `CIRCUIT` | Tick `±%6`, 15 dk `±%20` → `2 dk` durdurma | Otomatik devre kesici eşikleri |
| `ORDERS` | Hesap başı en çok `10`, TTL `7 gün` | `limit_buy`, `limit_sell`, `stop_loss`, `take_profit` (bakiye koyarken kilitlenmez) |
| `NEWS_CHANNEL_ID` | `'1579253490583085076'` (env: `MARKET_NEWS_CHANNEL_ID`) | Kurgusal borsa haber ve küresel olay embed'lerinin gönderildiği Discord kanalı (env ile değiştirilebilir veya boş bırakılarak kapatılabilir) |
| `NEWS_MAX_PER_HOUR` / `NEWS_ACCURACY` | `10` / `0.65` | Saatlik haber üst sınırı ve yayın sonrası yön tutarlılığı |
| `EVENT_ANNOUNCE_DELAY_MIN` | `5` | Manuel Developer olayları için zorunlu ön duyuru süresi |
| `DIVIDEND_SCHEDULE` | Pazar `20:00 Europe/Istanbul` | Haftalık otomatik temettü dağıtım zamanı (`dividend` defter kaydı) |
| `CATCHUP_ON_RESTART` / `MARKET_IMPACT_ENABLED` | `false` / `false` | Kapalı kalınan sürede boşluk doldurma yok; kullanıcı işlemleri fiyatı manipüle edemez |

### 5. REST API ve Canlı SSE Akışı (`/api/economy/*`)
Tüm borsa uçları yalnızca `site-service` aktörüne açıktır (diğer aktörlere `403 ACTOR_NOT_ALLOWED`); yazan uçlarda `X-Acting-Account` ve `Idempotency-Key` zorunludur. Motorun gizli iç durumu (temel değer `F`, rejim, balon evresi, planlı olay) hiçbir uçtan dönmez.
- `GET /api/economy/markets` — 24 varlık listesi, güncel fiyat (mili-Pi), 24s değişim/yüksek/düşük/hacim, 48 noktalı sparkline, durum (`open`/`halted`/`paused`).
- `GET /api/economy/markets/:code` — Varlık detayı, 7g değişim, hikâye (`lore`), temettü bilgisi, son 5 ilgili haber.
- `GET /api/economy/markets/:code/candles?tf=1m|5m|15m|1h|1d&limit=` — Gerçek mumlar (`historyBuilding` bayrağı, `ETag` / `If-None-Match` → `304 Not Modified`).
- `POST /api/economy/market/buy` (`{ code, amountPi }`) ve `POST /api/economy/market/sell` (`{ code, pct | unitsMicro }`)
- `GET /api/economy/portfolio` — Pozisyonlar, ortalama maliyet, gerçekleşmemiş K/Z, toplam değer.
- `GET /api/economy/orders`, `POST /api/economy/orders` (`{ code, type, triggerPriceMilli, amountPi?, pct? }`), `DELETE /api/economy/orders/:id`
- `GET /api/economy/news?limit=&cursor=`, `GET /api/economy/market/mood`, `GET /api/economy/equity?days=30` (saatlik/günlük net servet eğrisi, en çok 90 gün).
- **`GET /api/economy/stream` (SSE Canlı Akış):** `Content-Type: text/event-stream`, sıkıştırmasız ve `X-Accel-Buffering: no`, 15 saniyede bir `: heartbeat` yorumu ve `Last-Event-ID` ile kaçan son olayları (200 olay halkası) yeniden oynatma desteği. Yayınlanan olaylar: `tick`, `candle`, `news`, `event`, `halt`, `resume`, `fill` (ilgili `acct` alanıyla), `wallet` (`acct` alanıyla), `mood`.

### 6. Doğrulama ve 365 Günlük Simülasyon Sonuçları (`npm run market:simulate`)
`scripts/market-simulate.js` ile 20.000 yollu Monte Carlo ve 365 gün × 300 yatırımcılı uçtan uca simülasyon koşulmuştur:

| Ölçüt | Hedef | Ölçülen Sonuç | Durum |
|---|---|---|---:|
| Monte Carlo (20.000 yol, komisyon öncesi) | `E[P_T / P_0] ∈ [0.99, 1.01]`, rejim ort ≈ 0 | `0.9964`, rejim ort `-0.0003` | ✅ |
| Tier 1 / 2 / 3 Günlük Oynaklık | Hedef `±%25` bandı | T1 `%3.41/%2.83`, T2 `%5.77/%4.98`, T3 `%14.57/%13.00` | ✅ |
| Korelasyonlar | `TACM < 0` (güvenli liman), Tier 3 pozitif | `TACM = -0.319`, `Tier 3 ort = +0.624` | ✅ |
| `KPKT` Balon Patlaması | Belirgin şişme → sert patlama | Maks. geri çekilme `%92.4` | ✅ |
| Haber Doğruluk Oranı | `%65 ± %5` | `%64.12` (`8.522 / 13.290`) | ✅ |
| Taban / Tek Adım / Sıkışma İhlalleri | `0 / 0 / 0` | `0 / 0 / 0` | ✅ |
| İşlem, Emir ve Defter Tutarlılığı | `eco:verify` 0 hata | `2.405` alım, `1.881` satım, `62/73` emir, `eco:verify ✅ (#14132)` | ✅ |

---

## 🎲 Pi_COİN 9 Şans Oyunu Sistemi (3. Parça + İyileştirmeler)

> **ÖNEMLİ — SANAL OYUN PARASI:** Sanal oyun parasıdır; gerçek değeri yoktur. Gerçek para, Robux veya dış ödül yoktur; oyun sonuçları bakiye, geçmiş, kimlik veya role göre **asla** ayarlanmaz.

### 1. 9 Şans Oyunu ve Kuralları (`config/games.economy.config.js`, `src/economy/games/`)

| Oyun | Komut / API | Özet Kural ve Ödeme |
|---|---|---|
| **Yazı-Tura** | `/sans yazitura <bahis> [taraf]` | `yazi`/`tura` seçimi; kazanma olasılığı `%47,5`, ödeme **`2×`**, teorik RTP **`%95,0`**. Yanıtta `{ pick, face, win, payout, proof }` döner; Discord 3 kare animasyon sonrası **`🪙 YAZI` / `👑 TURA`** ve **`✅ Bildin` / `❌ Bilemedin`** gösterir. |
| **Piyade Slot** | `/sans slot <bahis>` | 3 makara, 64 ağırlıklı durak, 8 Piyade sembolü (`👑 250×`, `7️⃣`, `🥓`, `🚂`, `🔥`, `🛡️`, `🪙`, `🍀`). Teorik RTP **`%93,03`**. |
| **Blackjack** | `/sans blackjack <bahis>` | 6 deste, kurpiyer soft 17'ye çeker (H17), Blackjack **6:5** (`2,2×`), ilk 2 kartta Double, Split/Sigorta yok. `21–21` beraberlik iade (Push); hedef `%94–96` RTP aralığı için **19 altı beraberlikler (`17–17`, `18–18`) kasaya** (`DEALER_WINS_TIE_BELOW: 19`). |
| **Taç Roketi (Crash)** | `/sans roket <bahis> [otomatik-cek]` | Çöküş noktası `floor(95 / U) / 100` (`[1.00×, 1000×]`, `%5` anında `1.00×`). Çarpan `m(t) = e^(0.065·t)` **sunucu saatinden** hesaplanır; Discord her `1,5 sn` güvenli düzenlemeyle güncellenir. |
| **Mayın** | `/sans mayin <bahis> [mayin-sayisi]` | `4×4` (16 kare), `2–8` mayın (varsayılan `3`). Her güvenli karede `0,95 × C(16, k) / C(16 − m, k)` çarpanı. 4 satır kare + 5. kontrol satırı (tam 5 `ActionRow`). |
| **Taç Çarkı + Günlük Bedava** | `/sans cark <bahis>` / `/sans cark-bedava` | **Sabit 48 dilimli** deterministik yerleşim (`version: "v1"`, dairesel komşu aynı çarpan YOK, yüksek çarpanlar çarka dağılmış; dilim sayıları `0×:22, 0.5×:3, 1.2×:8, 1.5×:6, 2×:4, 3×:2, 5×:1, 10×:1, 25×:1`). Önce çarpan ağırlıkla, sonra o çarpana ait dilim HMAC ile eşit olasılıkla seçilir (`{ multiplier, sliceIndex, sliceCount, payout, proof }`, teorik RTP **`%92,00`**, `>=1×` `%45`). **Günlük Bedava Çark** aynı 48 dilimli yapıyla günde 1 kez bahissiz `50–500 Pi` verir (`faucet.wheel`), **iflas durumunda kurtarma olarak da çalışır** ve isteğe bağlı kayıp limitini etkilemez. |
| **Haftalık Piyango** | `/sans piyango [durum\|bilet-al] [adet]` | Bilet `100 Pi` (en çok `20`/hafta); biletler haftalık sıralı numara alır (**`#0001`...**). Çekiliş Pazar `21:00 Europe/Istanbul`. 3'ten az bilet varsa havuz ve biletler **devreder**; yeterliyse 1./2./3. `%60/%20/%5` alır, `%15` Kasaya aktarılır. **Ödüller çekiliş sonrası otomatik cüzdana yatar** (`payoutMode: "auto"`). Çekiliş sonrası katılımcılara hesap etiketli `lottery.result` SSE (`won`/`lost`/`rollover`) gider; gizlilik açıksa Discord duyurusunda `"Anonim"` yazılır. |
| **Düello (PvP)** | `/sans duello <kisi> <bahis>` | Üyeler arası %50/%50 çekiliş (`10 Pi` – cüzdan bakiyesi kadar, `%5` havuz komisyonu `fee.duel`, 10 dk TTL). **Çapraz platform:** Discord ve Google site üyeleri birbirine meydan okuyabilir. **Hesap sızdırma / hile koruması:** günlük en fazla `30` düello, aynı iki hesap arasında günlük net `100.000 Pi` sınırı ve 4+ tekrarda sessiz yetkili izleme uyarısı. |
| **Piyade Kazı Kazan** | `/sans kazikazan <bilet>` | Bilet fiyatları **`25, 50, 100, 250 Pi`** (autocomplete). `3×3` ızgara + 1 **Çarpan** (`1× %62, 2× %25, 3× %10, 5× %3`). 8 sembol (`👑 1000×`, `7️⃣ 250×`, `🥓 50×`, `🚂 10×`, `🔥 5×`, `🛡️ 2×`, `🪙 1×`, `🍀 0.5×`). **Tam 3 aynı sembol** kazanır (başka sembol `<3`; kaybeden en çok 2, yapay yakın kaçırma artırması YOK). **👑 Taç (1000×) çarpandan muaftır**; ödeme `min(100.000, floor(bilet × kademe × çarpan))`. Sunucu tarafı gizli kazıma (`reveal`: `0..8` / `'mult'` / `'all'`); `10 dk` içinde bitmezse veya yeniden başlatmada otomatik tamamlanır (iade yok). Hedef RTP **`%91,0`**. |

### 1B. Piyade Kazı Kazan Çözülmüş Kademe Tablosu (`node scripts/scratch-solve.js`)
Küçük kademeler (`0.5×, 1×, 2×, 5×`) tam analitik olasılık çözücüsüyle (`scripts/scratch-solve.js`) `MAX_PAYOUT = 100.000 Pi` tavanı dahil edilerek toplam RTP **`%91,0 ± %0,3`** bandına çözülmüştür (ödeme `%27–32`, `>= fiyat >= %20`, `kâr >= %11`):

| Sembol | Kademe | Çarpan Etkisi | 25 / 50 / 100 Pi Olasılığı | 250 Pi Olasılığı *(Tavan Telafili)* |
|---|---:|---|---:|---:|
| 👑 Taç | `1000×` | **Muaf (`1×`)** | `%0,0020` (`20 ppm`) | `%0,0020` (`20 ppm`) |
| 7️⃣ Yedi | `250×` | `1×–5×` | `%0,0200` (`200 ppm`) | `%0,0200` (`200 ppm`) |
| 🥓 Bacon | `50×` | `1×–5×` | `%0,1200` (`1.200 ppm`) | `%0,1200` (`1.200 ppm`) |
| 🚂 Tren | `10×` | `1×–5×` | `%0,9000` (`9.000 ppm`) | `%0,9000` (`9.000 ppm`) |
| 🔥 Alev | `5×` | `1×–5×` | `%2,2562` (`22.562 ppm`) | `%2,3661` (`23.661 ppm`) |
| 🛡️ Kalkan | `2×` | `1×–5×` | `%5,1141` (`51.141 ppm`) | `%5,3632` (`53.632 ppm`) |
| 🪙 Pi | `1×` | `1×–5×` | `%9,2258` (`92.258 ppm`) | `%9,6749` (`96.749 ppm`) |
| 🍀 Yonca | `0,5×` | `1×–5×` | `%12,0333` (`120.333 ppm`) | `%12,6193` (`126.193 ppm`) |
| **Analitik Özet** | — | — | **RTP `%90,92 / %91,10 / %90,95`** • Ödeme `%29,67` • `>=Fiyat %22,21` • Kâr `%13,48` | **RTP `%91,00`** • Ödeme `%31,07` • `>=Fiyat %23,24` • Kâr `%14,09` |

### 2. Kanıtlanabilir Adil Sistem (Provably Fair — `src/economy/games/provablyFair.js`)
- Oyun motoru, kural, komut, API ve simülasyon dosyalarında **`Math.random` kesinlikle kullanılmaz** (otomatik kod tarama testiyle zorlanır); tüm rastgelelik Node.js `crypto.randomBytes` / `crypto.createHmac` tabanlıdır.
- Her tur başında `32` baytlık gizli sunucu tohumu (`serverSeed`) üretilir ve yalnızca **SHA-256 özeti (`commitHash`)** kullanıcıya gösterilir.
- Tüm oyun sonuçları (deste Fisher-Yates karıştırması, 3 makara, roket çöküş noktası, mayın konumları, çark çarpanı ve 48-dilim `sliceIndex`, Kazı Kazan 3×3 ızgara + çarpan, piyango bilet çekilişi, düello sonucu) deterministik `HMAC-SHA256(serverSeed, "${acct}:${nonce}:${game}:${counter}")` akışından türetilir.
- Tur bittiğinde `serverSeed` açıklanır; son **5.000** turun kanıt kaydı saklanır ve herkes `/sans dogrula <tur>` veya `GET /api/economy/games/rounds/:turId/proof` ile sonucu (çarklarda `sliceIndex` dahil) bağımsız yeniden hesaplayarak doğrulayabilir.

### 3. Bahis = Cüzdan, Ekonomiyi Koruyan Sınırlar, Emanet (Escrow), Kurtarma ve Bildirim Akışları
- **Bahis = Cüzdan ("Parası Kadar Oynasın"):** En düşük bahis `10 Pi`'dir (Kazı Kazan biletleri sabit `25/50/100/250 Pi`, Piyango bileti sabit `100 Pi` ve haftada en çok `20` bilet). Oyun başına sabit üst bahis tavanı, `%25` cüzdan kesintisi ve yeni üye oyun bahis tavanı **yoktur**; üye cüzdanındaki bakiyesinin tamamına kadar bahis yapabilir (`hepsi`/`all` = tüm cüzdan, `%25`/`%50`/`yarisi` cüzdana göre). Blackjack'te ikinci bahis için cüzdanda yeterli bakiye yoksa *"İkiye Katla"* düğmesi devre dışı görünür (hata vermez).
- **Ekonomiyi Koruyan Ödeme Tavanı (`ECONOMY.MAX_PAYOUT_PER_ROUND = 5.000.000 Pi`):** Bu sınır bir oyun kısıtı değil, sunucu ekonomisini tek turdaki aşırı patlamalardan koruyan genel ödeme tavanıdır (`ödeme = min(hesaplanan, 5.000.000 Pi)`; Kazı Kazan kendi `100.000 Pi` tavanıyla sınırlıdır). Seçilen bahis tavanı aşabilecek bir kazanç olasılığı doğuruyorsa tur başında kullanıcıya *"Bu bahiste en fazla 5.000.000 Pi kazanabilirsin."* bilgisi verilir; Taç Roketi efektif maksimum çarpanı ve otomatik çekme hedefini, Mayın ise maksimum çarpanı bu tavana göre otomatik hesaplar.
- **Düello Hile / Hesap Sızdırma Koruması:** Düello bahisleri cüzdan bakiyesine kadar çıkabilir; yalnızca hesap sızdırma ve anlaşmalı para aktarımını önlemek amacıyla hesap başına günlük `30` düello ve aynı iki hesap arasında günlük net `100.000 Pi` koruma sınırı uygulanır.
- **Emanet Hesabı (`sys:escrow`):** Açık turlar (Blackjack, Roket, Mayın, Kazı Kazan), Haftalık Piyango havuzu ve bekleyen Düello bahisleri defterde `game.bet` ile `sys:escrow` hesabında kilitlenir; sonuçta `game.settle`/`game.win` ile dağıtılır veya iptalde `game.refund` ile iade edilir.
- **Oyun Kontrolleri ve Kanal Kuralı:** Her oyundan önce `canPlayGames` kontrol edilir (hesap durumu `ACCOUNT_FROZEN`, isteğe bağlı rol kapısı `ROLE_REQUIRED`, isteğe bağlı kendi limiti `SELF_LIMIT_REACHED`, iflas `BANKRUPT`, yetersiz bakiye `INSUFFICIENT_FUNDS`, `2 sn` teknik bekleme `COOLDOWN`, aynı oyunda `1` / toplam en fazla `2` açık tur `GAME_ACTIVE`). Tüm herkese açık Discord oyun mesajları `15 dk` sonra silinir; `/sans bilgi` ve `/sans dogrula` her kanalda ephemeral çalışır, diğer alt komutlar yalnızca `COMMAND_CHANNEL_IDS` içinde açılır.
- **Zaman Aşımı, Çökme Kurtarma ve Çapraz Platform Kuralı:** Discord'da açılan oyun siteden yönetilemez (`WRONG_PLATFORM`) ve tam tersi; bot açılışında veya zaman aşımında (`BJ 180 sn`, `Mayın 300 sn`, `Roket 120 sn`, `Kazı Kazan 600 sn`, `Düello 10 dk`) açık turlar kayıpsız kapatılır (BJ otomatik `Dur`, Roket sunucu saatine göre çek/patla, Mayın `>=1` güvenli kare otomatik çek / `0` kare tam iade, **Kazı Kazan tümü açılıp ödenir — iade yok**, Düello süresi dolunca tam iade).
- **Düello ve Transfer Bildirim Akışları (`ECONOMY.NOTICE_CHANNEL_ID = '1559316204030533722'`, `TRANSFER_CHANNEL_NOTICE = true`):**
  - **Düello Teklifi:** Hem Discord'dan hem siteden oluşturulduğunda alıcı **Discord üyesiyse** bot komut kanalına yalnızca alıcıyı etiketleyen (`allowedMentions: { users: [alıcı] }`) `"⚔️ <teklif eden> sana <bahis> Pi düello teklif etti. Süre: <t:..:R>"` mesajı + `[✅ Kabul Et]` `[✖️ Reddet]` butonları gönderilir; kabul/ret/iptal/süre dolumunda mesaj güncellenir ve butonlar kaldırılır. İki platformdan eşzamanlı kabul tek sefer kilitlidir. Alıcı **Google (site) üyesiyse** Discord'a hiçbir şey yazılmaz, yalnızca hesap etiketli SSE (`duel.offer`, `duel.update`, `duel.result`) gider.
  - **Transfer:** Alıcıya hesap etiketli `transfer.received` (`{ from, fromDisplayName, amount }`) SSE olayı gider. `TRANSFER_CHANNEL_NOTICE` açıksa ve alıcı **Discord üyesiyse** komut kanalına alıcıyı etiketleyen ve **2 dakika sonra otomatik silinen** `"💸 <gönderen> -> <alıcı>: <tutar> Pi"` notu düşer; alıcı Google üyesiyse yalnız site olayı gider.

### 4. Monte Carlo RTP Doğrulama ve Ödeme Tavanı Sapma Sonuçları (`npm run games:simulate`)
`scripts/games-simulate.js` ile toplam **9.500.000** simüle tur/bilet üzerinde tüm oyun matematiğinin değişmeden hedef bantlarda kaldığı doğrulanmıştır:

| Oyun | Simüle Tur / Bilet | Hedef RTP | Ölçülen RTP | Ek Ölçütler | Durum |
|---|---:|---|---|---|---:|
| Yazı-Tura | `500.000` | `%95,0 ± %0,5` | **`%94,925`** | Kazanma `%47,462` | ✅ |
| Piyade Slot | `2.000.000` | `%93,0 ± %0,5` | **`%93,179`** | İsabet `%47,69`, `>=1×` `%30,63`, maks `250×` | ✅ |
| Blackjack *(temel strateji)* | `1.000.000` | `%94,0 – %96,0` | **`%94,549`** | `6:5 H17`, `21–21` Push, `<19` beraberlik kasa (`DEALER_WINS_TIE_BELOW: 19`) | ✅ |
| Taç Roketi (`2,0×` / `5,0×`) | `500k` / `1M` | `%95,0 ± %0,5` | **`%94,886`** / **`%95,056`** | Sunucu saati kesin, oto-çek destekli | ✅ |
| Mayın (`3` mayın, `3` kare) | `500.000` | `%95,0 ± %0,5` | **`%94,944`** | Çarpan `1,8601×` | ✅ |
| **Taç Çarkı (48 dilim `v1`)** | **`1.000.000`** | **`%92,0 ± %0,3`** | **`%92,057`** | **Maks çarpan frekans sapması `%0,0812` (`<= %0,3`)**, `>=1×` `%44,94`, 0 dilim uyumsuzluğu | ✅ |
| **Piyade Kazı Kazan (4 fiyat)** | **`3.000.000`** | **`%91,0 ± %0,3`** | **Analitik `%90,992` / MC `%91,052`** | `<=50×` sapma `%0,073`, **Ödeme `%30,023`** (`%27–32`), **`>=Fiyat %22,475`** (`>=%20`), **Kâr `%13,646`** (`>=%11`), `1000×` `52` kez | ✅ |

**Ödeme Tavanı (`5.000.000 Pi`) RTP Sapması (`250.000` ortak rastgele tur):** Normal bahislerde (`100`, `1.000`, `5.000 Pi`) tüm oyunlarda etki **tam `%0,000`**'dır; yalnızca yüz binlerce / milyonlarca Pi'lik aşırı yüksek bahislerde üst çarpanlar tavana çarpınca sapma oluşur (Roket'te sunucu efektif tavanda otomatik çektiği için teorik RTP ~`%95` bandında kalır):

| Oyun / Strateji | `100 Pi` | `1.000 Pi` | `5.000 Pi` | `25.000 Pi` | `100.000 Pi` | `500.000 Pi` | `1.000.000 Pi` | `3.000.000 Pi` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Piyade Slot (maks `250×`) | `%0,000` | `%0,000` | `%0,000` | `-%0,040` | `-%0,400` | `-%3,620` | `-%9,387` | `-%30,202` |
| Taç Çarkı (maks `25×`) | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `-%2,700` | `-%6,550` | `-%23,662` |
| Taç Roketi (hedef `10×`, oto-tavan) | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `+%0,526`* | `+%0,709`* |
| Mayın (`5` mayın / `6` kare ≈ `25,25×`) | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `-%36,839` | `-%65,323` | `-%84,312` |
| Yazı-Tura (`2×`) | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `%0,000` | `-%15,886` |

*\*Taç Roketi'nde sunucu hedefi efektif tavan çarpanına (`floor(5.000.000 / bahis)`) kıstığından tüm hedeflerde teorik RTP `%95` kalır; küçük ± fark 250k tur örnekleme varyansıdır.*

### 5. REST API, SSE ve Piyade AI Güncellemesi
Tüm oyun uçları yalnızca `site-service` aktörüne açıktır (`X-Acting-Account` ve yazan uçlarda `Idempotency-Key` zorunlu; yanıtlarda zorunlu sanal para uyarısı yer alır):
- `GET /api/economy/games` ve `GET /api/economy/games/catalog` — 9 oyun kataloğu (`betRule`, `minBet`, `payoutCap`; sabit `maxBet` yok), 48 dilimli `wheel: { sliceCount: 48, layout, version, free }`, `kazikazan` fiyatları/kademe & çarpan tabloları/hedef RTP, `bankrupt` ve `selfLimit` durumu.
- `GET /api/economy/games/sessions/active` & `GET /api/economy/games/sessions/:sid/state` — Kullanıcının açık oyun turları (gizli alanlar asla sızmaz).
- `POST /api/economy/games/:id/start` (`yazitura`, `slot`, `blackjack`, `roket`, `mayin`, `cark`, `kazikazan`; `{ bet }` veya Kazı Kazan için `{ price }`) & `POST /api/economy/games/sessions/:sid/action` (`hit`/`stand`/`double`, `pick`/`cashout`, `cashout`, Kazı Kazan `{ type: 'reveal', cell: 0..8 | 'mult' | 'all' }`).
- `GET /api/economy/games/rounds/:turId/proof` — Kanıtlanabilir adil tur doğrulama (`serverSeed`, `commitHash`, çark `sliceIndex`, Kazı Kazan ızgara/çarpan dahil).
- `POST /api/economy/wheel/free` — Günlük bedava 48-dilimli Taç Çarkı (iflas durumunda da açık).
- `GET /api/economy/lottery` (`participants`, `totalTickets`, `payoutMode: 'auto'`), `GET /api/economy/lottery/me` (`weekTickets`, son 8 hafta kişisel `pastDraws`), `POST /api/economy/lottery/tickets` (`{ count }` → `{ tickets: [{ no }], totalMine, week, drawAt, poolNow, participants, totalTickets, minTicketsForDraw, payoutMode: 'auto' }`).
- `GET /api/economy/duels?scope=pending`, `POST /api/economy/duels` (`{ to, bet }`), `POST /api/economy/duels/:id/accept|decline|cancel` — Çapraz platform PvP düello uçları.
- **SSE (`GET /api/economy/stream`):** Hesap etiketli ve genel olaylar: `lottery`, `lottery.result` (`won`/`lost`/`rollover`), `duel`, `duel.offer`, `duel.update`, `duel.result`, `transfer.received`, `game`, `wallet`, `tick`, `candle`, `news`, `event`, `halt`, `resume`, `fill`, `mood`.
- **Piyade AI Bilgi Tabanı (`knowledge/manual/economy.tr.md`, `economy.en.md`):** Pi_COİN çekirdek, kurgusal borsa (`{{SITE}}/borsa`), 9 şans oyunu (Piyade Kazı Kazan dahil), iflas kuralı ve kurtarma yolları, parası kadar bahis, `5.000.000 Pi` ödeme tavanı, isteğe bağlı `/pi limit` (anında kaldırma), 48 dilimli çark, piyango bilet numaraları ve otomatik ödeme, düello/transfer bildirimleri ve kâr/zarar kuralları güncellendi (`tests/ai/golden.json` toplam 46 ekonomi sorusu / 206 altın soru).

---

## 📊 İstatistik Katmanı, Süre Güvenceleri ve Roblox Gruplama

### 1. "Bu ay aktif" ve "Şu an oyunda" Tanımları (`activity.config.js`)
Tek bir belirsiz sayı yerine iki ayrı, kimliksiz ölçü hesaplanır:
- **`activeThisMonth` ("Bu ay aktif" / "Active this month")**: Kayıtlı olan **VE** sunucuda hâlâ bulunan **VE** bot olmayan **VE** etkinlik takibi açık (`tracking: true`) **VE** bu ay en az `MIN_ACTIVE_MINUTES` (varsayılan `1` dk) kayıtlı süresi olan **benzersiz** üye sayısı. Bir üye kaç oyun oynarsa oynasın yalnızca **1 kez** sayılır; `/oyun` manuel rolleri sayıma girmez.
- **`playingNow` ("Şu an oyunda" / "Playing now")**: Kayıtlı, sunucuda, bot olmayan, takibi açık ve o an onaylı (`CONFIRM_SEC` geçmiş) canlı oyun oturumu **canlı Discord presence ile doğrulanan** benzersiz üye sayısı. Önbellekten kalma ama artık oyun göstermeyen bayat oturumlar sayılmaz.
- **`uncertainCount` (Belirsiz)**: Üye sunucu önbelleğinde değilse toplu `guild.members.fetch({ limit })` çağrısı **asla** yapılmaz; tur başına en çok `SAYIM_MEMBER_LOOKUP_CAP` (25) kişi, 1 saatlik önbellek ve kullanıcı başına 10 dk bekleme ile tek tek doğrulanır. Doğrulanamayanlar veya canlı presence bilgisi eksik oturumlar `uncertainCount` içinde ayrı tutulur. Sunucudan ayrılan üyenin kendi `activityStats` kaydı `guildMemberRemove` anında temizlenir.

### 2. Süre Hesabı Güvenceleri
- **Delta Esaslı Toplama (`lastCheckpointAt`)**: Her 60 sn checkpoint yalnızca son checkpoint'ten beri geçen farkı (`şimdi - lastCheckpointAt`) ekler; oturum başlangıcı kümülatif olarak tekrar toplanmaz.
- **Boşluk Sınırı (`MAX_DELTA_SEC = CHECKPOINT_SEC × 2 = 120 sn`)**: Bot kapandıysa, olay döngüsü takıldıysa veya saat sıçradıysa 120 sn üstü boşluk sayılmaz; yalnızca `120 sn` eklenir ve kimliksiz `boşlukKırpıldı` sayacı artar. Bot açılışında önbellekten yüklenen oturumların saati açılış anından başlar.
- **Discord `timestamps.start` Kuralı**: Discord'un etkinlik başlangıç zamanı süreye **asla** eklenmez; yalnızca onay (`CONFIRM_SEC`) kontrolünde kullanılır.
- **Tek Saat ve Ay Sınırı (B3 Değişmez Kuralı)**: Bir üye aynı saniyede yalnızca tek bir oyuna süre yazabilir; aylık toplamı ayın başından (`Europe/Istanbul`) o ana geçen gerçek süreyi aşamaz. İhlal girişimleri kırpılır ve `çiftSayımEngellendi` sayacı artar.
- **`STOP_GRACE_SEC` ve Ay Dönümü**: Oyun bırakıldıktan sonraki 5 sn bekleme süresi sayılmaz. Ay dönümünde (`00:00:00 Europe/Istanbul`) yarım kalan oturum tam sınırda bölünerek eski kısım eski aya (`activityAllTime`), yeni kısım yeni aya yazılır (kayıp ve çift yazım olmaz).
- **Mevcut Veriyi Koruma (`REPAIR_OVERSIZED_TOTALS_ON_START: false`)**: Varsayılan kapalıdır; mevcut veritabanı kayıtları onaysız değiştirilmez. Onaylanıp `true` yapılırsa açılışta yalnızca ay süresini aşan toplamlar tek seferlik orantılı kırpılır ve konsola kimliksiz özet yazılır.
- **Süre Biçimleyici (`formatDuration`)**: Bot ve sitede aynı kural geçerlidir (`0 dk`, `1 dk'dan az`, `1 sa`, `1 sa 59 dk`, `41 sa 47 dk`; `NaN`/`Infinity`/`undefined` üretmez).

### 3. Roblox Aile Gruplama ve `SHOW_FAMILY_BREAKDOWN`
- Aile eşlemesi yalnızca bottaki `activity.config.js` (`FAMILIES` + `GAMES` + `ROBLOX_UNKNOWN`) üzerinden `familyOfGame` ve `groupStatsByFamily` ile **okuma anında** yapılır; site kendi oyun listesini tutmaz.
- Veritabanındaki `activityStats` anahtarları (`roblox_unknown`, `tsb`, `bonk`, `apeirophobia`, `scp`, `jailbreak`, `erlc`, `minecraft`, `cs2`, `zula`) **değiştirilmez** (migrasyon yok).
- Tüm Roblox anahtarları tek **`🧱 Roblox`** satırında toplanır (`"Roblox (diğer)"` etiketi kaldırılmıştır); Minecraft (`⛏️`), CS2 (`🎯`) ve Zula (`🪖`) kendi satırlarında kalır.
- `/aktivitem`, `/api/member/:id/activity`, `/api/stats/top-games` ve `/api/stats/summary` aynı fonksiyonu kullanır.
- İsteğe bağlı `SHOW_FAMILY_BREAKDOWN` (varsayılan `false`): `true` yapılırsa Roblox satırının altında en çok 5 alt oyun ve `+N diğer` özeti gösterilir.

### 4. Bot-Site Sözleşmesi ve Deploy Sırası
- **Deploy Sırası: ÖNCE BOT, SONRA SİTE.**
- Geriye dönük uyumluluk iki yönlüdür:
  - Yeni bot, yeni alanların (`activeThisMonth`, `playingNow`, `uncertainCount`, `computedAt`, `families`) yanında tüm eski alanları (`activeRegisteredCount`, `playingCount`, `games`, `updatedAt`) döndürmeye devam ettiği için **eski site yeni botla** sorunsuz çalışır.
  - Yeni site, yeni alanlar yoksa sessizce eski alanlara düştüğü için **yeni site eski botla** da çökmeden çalışır.
- Herkese açık istatistik uçları (`summary`, `top-games`) asla kullanıcı ID'si veya kullanıcı adı içermez; Bearer `API_SECRET` ve hız sınırı korunur.

### 5. Sorun Giderme (Sayı veya Süre Tuhaf Görünüyorsa)
1. **Developer olarak `/aktivitem` -> `🛠️ Sistem Durumu` açın**:
   - `Aktif Sayım`: `activeThisMonth`, `playingNow`, `belirsiz (uncertainCount)` ve son hesaplanma zamanına bakın. `belirsiz` yüksekse Discord REST hız sınırı veya Presence Intent kapalı olabilir.
   - `Süre Sağlığı`: `boşluk kırpıldı`, `çift sayım engellendi` veya `ay süresini aşan üye` sıfır değilse `⚠️` görünür.
   - `Aile Gruplama`: Eşlenemeyen oyun anahtarı varsa kimliksiz adıyla listelenir.
2. **Saatlik konsol özetine bakın**: `[OYUN ETKİNLİĞİ] son 1 saat: activeThisMonth=... playingNow=... boşlukKırpıldı=... çiftSayımEngellendi=...` satırında artış olup olmadığını kontrol edin.
3. **Sıralamadaki saatler neden yüksek görünebilir?**: Sıralamadaki değer kişi başı ortalama değil, **tüm aktif oyuncuların bu ayki toplam süresidir** (ör. 10 kişi × 4 saat = 40 saat). Ayrıca oyunu açık bırakıp AFK kalan üyeler Discord `Playing` bilgisini göndermeye devam ettiği için süreleri doğal olarak artar.
4. **Çift bot örneği kontrolü**: Railway'de aynı token ile birden fazla replica çalışmadığından emin olun (tek süreç içinde `presenceUpdate` / `voiceStateUpdate` dinleyici sayısı `1` olarak korunur).

---

## 🛍️ Shopier Sipariş Bildirimi Sistemi (`config/integrations.config.js`, `src/integrations/shopier/`)

Mağazaya (Shopier) yeni sipariş geldiği anda yönetim sunucusundaki **`1581743616634654801`** (**Genel**) kanalına **sarı (`#F1C40F`)** bildirim kartı gönderen (`MANAGEMENT_PING.STORE_MODE`: `'everyone'` veya yönetim rol listesi `'roles'`) yüksek güvenilirlikli bildirim entegrasyonudur. Buton yetkileri yine ana sunucudaki 5 rol + Developer üzerinden doğrulanır.

### 1. İki Katmanlı Mimari (Webhook + 30 sn Yoklama Yedeği)
- **Katman 1 — Anlık Webhook (`POST /webhooks/shopier`):**
  - `/api` yolu **dışındadır** ve `API_SECRET` Bearer anahtarı gerektirmez; güvenlik doğrudan ham HTTP gövdesi (`express.raw`, en çok `256 KB`, IP başı `120/dk` hız sınırı) üzerinde sabit-zamanlı (`crypto.timingSafeEqual`) **`Shopier-Signature` (HMAC-SHA256)** doğrulamasına dayanır.
  - Shopier'in 5 saniyelik zaman aşımına düşmemek için geçerli istek **anında `200 OK`** döner, arka planda `GET /orders/{id}` ile yetkili sipariş verisi yeniden çekilir (API geçici hata verirse webhook gövdesiyle devam edilip `fromPayload` işaretlenir) ve bildirim kalıcı kuyruktan gönderilir.
  - Açılışta ve her **6 saatte bir** `ensureWebhookSubscriptions` önce `GET /webhooks` ile mevcut abonelikleri listeler, bizim adresimize ait çift/sırsız kayıtları temizler ve resmi API v1 gereği `order.created` ile `refund.requested` olayları için ayrı abonelikler kurar (dönen `token` sırrı yalnızca ilk yanıtta geldiği için veritabanında saklanır ve asla yazdırılmaz).
- **Katman 2 — Düzenli Yoklama Yedeği (`POLL_SEC: 30`):**
  - Her **30 saniyede bir** son **48 saatin** siparişleri sayfalı olarak (en çok 5 sayfa / 250 sipariş) taranır. Webhook kesilse veya bot kapalı kalsa bile kaçan tüm siparişler yakalanır.
  - **İlk Kurulum Tabanı:** Daha önce hiç çalışmamışken (`initializedAt` boşken) geçmiş siparişler spam olmaması için sessizce `baseline` işaretlenir; yalnızca **son 2 dakika** içindeki siparişler bildirilir. Sonraki her açılışta kaçan tüm siparişler bildirilir.
  - **Sıfır Çift Bildirim:** Sipariş bazlı kilit (`withOrderLock`), `Shopier-Webhook-Id` idempotensi (48 sa) ve gönderim öncesi `messageId` kontrolü sayesinde webhook ve yoklama aynı siparişi yakalasa bile **asla** iki ana mesaj gönderilmez.
- **Kalıcı Gönderim Kuyruğu & Watchdog:**
  - Discord geçici hatalarında (`429 Retry-After` / `5xx`) bildirim `shopierState.queue` içinde saklanır ve yeniden denenir; bot yeniden başlasa bile kaybolmaz.
  - Kalıcı izin/kanal hatalarında (`50013` vb.) yetkili log kanalına (`ALERT_CHANNEL_ID`) yalnızca sipariş kimliği, tutar ve hata kodu içeren (kişisel verisiz) uyarı gönderilir ve kuyruk **24 saat** boyunca yeniden denemeye devam eder.
  - **5 dakika** boyunca başarılı yoklama yapılamazsa veya `401/403 AuthError` oluşursa `ALERT_CHANNEL_ID` kanalına Developer rolünü etiketleyen turuncu uyarı gider (`30 dk` cooldown); bağlantı düzelince pingsiz yeşil **`✅ Shopier bağlantısı düzeldi`** mesajı gönderilir ve kesintide kaçan siparişler otomatik yakalanır.
- **Sipariş Durum Güncelleme, İade ve İlgileniyorum/Tamamlandı Düğmeleri:**
  - Ödeme durumu değişirse (ör. `unpaid` → `paid`) mevcut mesaj **yeni ping atmadan** düzenlenir ve altına pingsiz `"✅ Ödeme alındı"` yanıtı düşer; başarısız/iptal siparişlerde ping atılmaz.
  - İade talebi (`refund.requested`) turuncu (`#E67E22`) embed olarak orijinal sipariş mesajına yanıt atar ve 5 rolü etiketler.
  - **`🙋 İlgileniyorum`**, **`↩️ Bırak`** ve **`✅ Tamamlandı`** (embed yeşile döner, butonlar kalkar) düğmeleri yalnızca 5 bildirim rolü veya Developer tarafından kullanılabilir, eşzamanlı tıklamaya karşı kilitlidir ve bot yeniden başladıktan sonra da çalışmaya devam eder.
  - Para emojisi sunucudan `808643flyingmoney` adıyla dinamik çözülür (statik/animasyonlu); bulunamazsa `💸` kullanılır.

### 2. Railway Kurulumu ve Genel Alan Adı Adımı
1. Shopier Geliştirici Portalı'ndan aldığınız **Kişisel Erişim Anahtarı (PAT)** değerini Railway'de **`SHOPIER_TOKEN`** ortam değişkenine (tırnaksız) ekleyin.
2. **Webhook'un Otomatik Çalışması İçin Genel Alan Adı Açın:**
   - **`Railway > bot servisiniz > Settings > Networking > Public Networking > Generate Domain`** butonuna tıklayın.
   - Bu işlem Railway'in `RAILWAY_PUBLIC_DOMAIN` değişkenini otomatik sağlamasını sağlar; bot açılışta `https://<alan>/webhooks/shopier` adresini kendiliğinden türetip Shopier webhook aboneliklerini kurar.
   - *(İsteğe bağlı: özel alan adı kullanmak isterseniz tam adresi `SHOPIER_WEBHOOK_URL` değişkenine yazabilirsiniz. Genel alan adı yoksa bot çökmez; webhook devre dışı kalır ve 30 saniyelik yoklama yedeği tek başına çalışmaya devam eder.)*

### 3. Rol Etiketleme ve Kanal İzinleri
- **Kanal (`1581743616634654801` — Yönetim Sunucusu) İzinleri:** Botun `Kanalı Görüntüle`, `Mesaj Gönder`, `Bağlantı Yerleştir (Embed Links)` ve `Harici Emoji Kullan (Use External Emojis)` izinleri açık olmalıdır.
- **Yönetim Sunucusu Bildirimleri & Bot İzinleri:** `MANAGEMENT_PING.STORE_MODE` `'everyone'` iken bildirim atılabilmesi için botun yönetim sunucusundaki bu kanalda **`@everyone`, `@here` ve tüm rollerden bahset (`MentionEveryone`)** izni açık olmalıdır; `'roles'` kipinde `MANAGEMENT_PING.STORE_ROLE_IDS` içindeki roller etiketlenir. Eksik varsa açılışta uyarı loglanır ve `/entegrasyon shopier durum` ekranında `⚠️` ile gösterilir. Buton yetkilendirmesi ana sunucudaki 5 rol + Developer (`1575999147834605588`, `1573063215582023824`, `1559567065130737664`, `1568543109720317992`, `1561777507223601353`) üzerinden yapılır.
- Kullanıcıdan gelen müşteri notu, ürün adı vb. alanlardaki tüm `@everyone`, `@here`, `<@...>`, `discord.gg`, URL ve markdown ifadeleri etkisizleştirilir (`allowedMentions` yalnızca bu 5 rolle sınırlıdır).

### 4. `/entegrasyon` (`/integrations`) Komutu Kullanımı (Sadece Developer)
Tüm yanıtlar yalnızca kullanan Developer'a görünür (**ephemeral**); token ve webhook sırrı hiçbir çıktıda yer almaz:
- `/entegrasyon shopier durum`: Token sağlığı (`GET /shop/owner`), son yoklama zamanı ve sonucu, webhook durumu ve abonelikleri, kuyruk uzunluğu, son 5 siparişin kişisel verisiz özeti (zaman, tutar, durum), para emojisi durumu, kanal/rol izin kontrolleri ve uyarılar.
- `/entegrasyon shopier test [etiketle: true|false]`: Sipariş kanalına açıkça **`🧪 TEST`** etiketli sarı örnek bildirim gönderir (varsayılan `etiketle: false` pingsiz; düğmeler devre dışı; veritabanına gerçek sipariş kaydı oluşturmaz).
- `/entegrasyon shopier yoklama`: 30 sn beklemeden anında Shopier API yoklaması yapar ve bulunan sipariş/güncelleme/iade sayısını raporlar.
- `/entegrasyon shopier webhook-yenile`: Mevcut Shopier webhook aboneliklerini silip yeniden kurar (imza sırrı gizli tutulur).

### 5. Kişisel Veri Azlığı ve Gizlilik İlkesi
- **Discord Bildirimi:** Yalnızca müşteri adı + soyadının baş harfi (ör. `Ahmet Y.`), ürünler, tutar, ödeme bilgisi ve temizlenmiş müşteri notu yazılır. E-posta, telefon, açık adres, TC kimlik ve vergi no **asla** yazılmaz (`SHOPIER_SHOW_CONTACT=true` açılsa bile yalnızca e-posta/telefon gösterilir; adres, TC ve vergi no hiçbir zaman gösterilmez).
- **Veritabanı (`database.json > shopierState`) ve Loglar:** Kişisel veri **hiç tutulmaz** (yalnızca sipariş kimliği, Discord mesaj kimliği, durum, tutar ve para birimi saklanır; 90 gün sonra otomatik silinir). `SHOPIER_TOKEN` ve webhook sırrı loglara veya hata mesajlarına asla yazılmaz.

### 6. Sorun Giderme ("Bildirim Gelmiyor" Kontrol Listesi)
1. Developer hesabıyla **`/entegrasyon shopier durum`** çalıştırın ve **`⚠️ Uyarılar`** bölümünü okuyun.
2. **Token kontrolü:** `SHOPIER_TOKEN` Railway Variables'da boşluksuz ve tırnaksız mı? `AUTH_ERROR` (`401/403`) görünüyorsa Shopier panelinden yeni Kişisel Erişim Anahtarı oluşturup Railway'de güncelleyin.
3. **Webhook & Alan Adı:** Webhook devre dışıysa Railway'de `Settings > Networking > Generate Domain` yaptığınızdan emin olup `/entegrasyon shopier webhook-yenile` çalıştırın. *(Not: Webhook kapalı olsa bile 30 sn yoklama siparişleri yakalar.)*
4. **Kanal ve Rol Testi:** Önce `/entegrasyon shopier test etiketle:false` ile kanala mesaj düştüğünü, sonra `etiketle:true` ile 5 rolün gerçekten ping aldığını doğrulayın.
5. **Ödeme Aşaması:** Shopier resmi API v1'de `order.created` olayı ve `GET /orders` listesi **ödeme tamamlandıktan sonra** (`paymentStatus: "paid"`) oluşur; tamamlanmamış sepetler sipariş bildirimi üretmez. Gerçek siparişten hemen sonra `/entegrasyon shopier yoklama` ile manuel kontrol yapabilirsiniz.
6. **Kuyruk Kontrolü:** `durum` çıktısında `Bekleyen kuyruk > 0` ise botun kanal izinlerinde veya Discord bağlantısında sorun vardır; izinler düzeltilince bekleyen siparişler otomatik gönderilir.

---

## 📺 YouTube Video Duyurusu Sistemi (`src/integrations/youtube/`)

Piyade World YouTube kanalına ([@Piyade_world](https://www.youtube.com/@Piyade_world)) yeni video yüklenince **`1581055280693907627`** kanalına **açık kırmızı (`#FF6B6B`)** embed duyurusu gönderir.

### 1. Nasıl Çalışır?
- **Çoklu kaynak yoklaması (`src/integrations/youtubeSource.js`, ±%20 rastgele sapmalı 180 sn aralık):** Bot her yoklamada sırasıyla (1) `YOUTUBE_API_KEY` varsa resmi `playlistItems` API'si, (2) kanal RSS'i (`feeds/videos.xml?channel_id=...`), (3) yükleme listesi RSS'i (`feeds/videos.xml?playlist_id=UU...`) kaynaklarını dener ve ilk çalışan kaynağı kullanır (RSS 503 verse bile diğer kaynaklarla sürer). API anahtarı olmadan yalnızca RSS ile çalışır; RSS bazen geç güncellediğinden duyuru birkaç dakika (~3 dk) sonra gelebilir. `/entegrasyon youtube durum` çıktısı son çalışan kaynağı (`api` / `channel-rss` / `playlist-rss`) ve son hatayı gösterir.
- **Tekrar duyuru yok:** Her video `videoId` ile kalıcı olarak kaydedilir (`database.json > youtubeState`); başlık sonradan değişse bile tekrar duyurulmaz. Kayıtlar 180 gün sonra silinir.
- **Çok eski video asla duyurulmaz:** `MAX_AGE_HOURS = 72` saatten eski video (kanal eski bir videoyu geri getirse bile) duyurulmaz. Bir yoklamada en çok `3` duyuru gider, kalanı sonraki yoklamaya kalır.
- **Shorts ayrımı:** `https://www.youtube.com/shorts/<id>` adresine `HEAD` isteği atılır (`200` = Shorts, `3xx` = normal video, ağ hatası = video). Shorts için ayrı 3 şablon vardır; `ANNOUNCE_SHORTS: false` yapılırsa Shorts duyurulmaz.
- **Gönderim kalıcı kuyrukla yapılır:** Discord hatasında geri çekilmeyle **5 deneme** yapılır; hâlâ olmazsa yetkili log kanalına (kimliksiz) uyarı düşer. Bot yeniden başlarsa kuyruk korunur; bot kapalıyken yayınlanan videolar 72 saat sınırı içinde sonraki yoklamada duyurulur.
- **Tüm kaynaklar ulaşılamazsa:** Üstel geri çekilmeyle sessizce yeniden denenir; **3 saat (180 dk)** kesintisiz hata sonrasında ve **12 saatte bir** tek uyarı gider (`YouTube kaynakları ulaşılamıyor (detay: ...)`). Bağlantı düzeldiğinde ekstra bilgi mesajı atılmaz.

### 2. İlk Kurulum Davranışı
Bot ilk kez çalıştığında kanaldaki **mevcut tüm videolar sessizce "görüldü" yapılır, hiçbiri duyurulmaz** (`BASELINE_ON_FIRST_RUN: true`). Yalnızca bundan sonra yüklenen videolar duyurulur.

### 3. Duyuru Mesajı
- Başlık `{YouTube emojisi} {şablon başlığı}` (tıklanınca video açılır), büyük küçük resim (`maxresdefault`, yoksa `hqdefault`; önce `HEAD` ile denetlenir), yazar: kanal adı, alt bilgi `Piyade World • YouTube`, zaman damgası = videonun yayın zamanı, açıklama özeti `💬` alıntısı (bağlantı ve #etiketler silinir, en çok 180 karakter).
- Düğmeler (bağlantı düğmesi): **`Videoyu İzle`**, **`🔔 Abone Ol`** (`?sub_confirmation=1`), **`Kanala Git`**.
- **Etiket yok:** Varsayılan olarak hiçbir rol etiketlenmez; `@everyone`/`@here` **asla** kullanılmaz. İsterseniz `YOUTUBE_PING_ROLE_ID` ile **yalnızca tek bir rolü** etiketleyebilirsiniz.
- Başlık/açıklama güvenilmez sayılır: `@everyone`, `@here`, rol/kullanıcı etiketi, Discord daveti, bağlantı etkisizleştirilir ve markdown kaçışlanır.

### 4. Şablon Havuzu Nasıl Genişletilir?
[`src/integrations/youtube/templates.js`](src/integrations/youtube/templates.js) dosyasındaki ilgili türün (`video` 6, `short` 3, `live` 2, `premiere` 2) dizisine tek kayıt eklemek yeterlidir:
```js
{ title: 'Başlık', intro: 'Giriş metni {EMOJI_PIYADE}', outro: 'Kapanış metni', en: '🌍 English one-liner' }
```
Yer tutucular: `{EMOJI_YT}`, `{EMOJI_PIYADE}`, `{kind}`. Video başlığı otomatik `### başlık` olarak araya girer. Seçim `videoId` özetine göre **deterministiktir** (aynı video hep aynı şablon) ve art arda iki duyuruda aynı şablon çıkmaz. `@everyone`/`@here`/rol etiketi yazmayın; toplam metin 4096 karakteri aşmamalı.

### 5. Kanal Kimliği Doğrulama
Açılışta `https://www.youtube.com/@Piyade_world` sayfasından canonical kanal kimliği okunup `CHANNEL_ID` (`UC-EPl_1ZtyhpGoseS404sPw`) ile karşılaştırılır. **Uyuşmazlıkta yapılandırmaya güvenilmez:** sayfadan çözülen kimlik kullanılır, konsola ve `/entegrasyon youtube durum` ekranına net uyarı yazılır. Sayfa okunamazsa yapılandırılmış kimlik kullanılır ve bu durum uyarı olarak gösterilir.

### 6. İsteğe Bağlı `YOUTUBE_API_KEY`
Tanımlıysa hem video listesinde **birincil kaynak (`api`, `playlistItems` uç noktası — RSS 503 sorunlarını aşmak için)** hem de **video süresi** ve **canlı yayın / prömiyer** tespiti için kullanılır (canlı yayın için `🔴 Canlı Yayındayız!`, prömiyer için ayrı şablon). Anahtar yoksa, yanlışsa veya kotası dolarsa bot **sessizce kanal RSS'ine ve ardından yükleme listesi (`UU...`) RSS'ine** geçer (çökmez). Anahtar loglara, durum çıktısına veya mesajlara asla yazılmaz.

### 7. YouTube Emojileri Notu
`<:881969youtube:1581059525023371497>` ve `<:Gemini_Generated_Image_aa1vj7aa1:1581062566426181814>` emojileri açılışta **sunucudaki emojilerle kimlik ve ad olarak doğrulanır**. Sunucuda yoksa veya başka sunucuya aitse `📺` / `👑` yedek emojileri kullanılır ve `/entegrasyon youtube durum` ekranında uyarı çıkar. Özel emojiler yalnızca embed başlığı/açıklaması ve düğme emojisinde kullanılır; alt bilgi ve yazar adında Discord özel emojiyi göstermediği için düz metin yazılır. Botun duyuru kanalında **Harici Emoji Kullan** izni olmalıdır.

### 8. `/entegrasyon youtube` Komutları (Sadece Developer, hepsi ephemeral)
- `durum`: Kanal kimliği doğrulama sonucu, son yoklama, görülen/duyurulan video sayısı, son duyuru, emoji ve kanal izin durumu, uyarılar.
- `onizleme [sablon]`: En son videoyu duyuru olarak **yalnızca sana** gösterir (kanala gönderilmez).
- `test [sablon]`: Aynı mesajı kanala **`🧪 TEST`** etiketiyle gönderir (ping yok, gerçek duyuru kaydı oluşturmaz).
- `yoklama`: RSS'i hemen okur ve bulunan yeni video sayısını gösterir.

### 9. Sorun Giderme ("Duyuru Gelmiyor")
1. `/entegrasyon youtube durum` çalıştırıp **⚠️ Uyarılar** bölümünü okuyun (kanal kimliği, emoji, izin, kuyruk).
2. Bot duyuru kanalında **Kanalı Görüntüle, Mesaj Gönder, Bağlantı Yerleştir, Harici Emoji Kullan** izinlerine sahip mi?
3. İlk kurulumda mevcut videolar **bilerek** duyurulmaz; yalnızca sonrasında yüklenenler duyurulur.
4. Video 72 saatten eskiyse duyurulmaz. RSS gecikmesi nedeniyle duyuru ~3 dk (nadiren daha fazla) geç gelebilir.
5. Önce `/entegrasyon youtube test` ile mesajın kanala düştüğünü doğrulayın.
6. Kuyruk sayısı sürekli artıyorsa Discord izinlerini düzeltin; bekleyenler otomatik gönderilir (5 denemeden sonra vazgeçilip uyarı verilir).

---

## ⚙️ Ortam Değişkenleri (Environment Variables)

| Değişken | Zorunlu mu? | Varsayılan | Açıklama |
|---|---|---|---|
| `DISCORD_TOKEN` / `TSB_TOKEN` | **Evet** | - | Discord Bot Tokeni |
| `GUILD_ID` | Hayır | `1559313292651008040` | Ana Discord Sunucu ID'si |
| `MANAGEMENT_GUILD_ID` | Hayır | `1581738878061256948` | Yönetim Sunucusu Discord ID'si (`config.STAFF_CHANNELS` barındırıcısı) |
| `BRAND_NAME` | Hayır | `Piyade` | Topluluk marka adı |
| `API_SECRET` | **Evet (API için)** | - | REST API Bearer gizli anahtarı |
| `PORT` | Hayır | `3000` | Express REST API portu |
| `DATA_DIR` | Hayır | `./data` | Kalıcı veritabanı klasörü |
| `RAILWAY_VOLUME_MOUNT_PATH` / `ECONOMY_DATA_DIR` | Hayır | `${VOLUME}/economy` | Pi_COİN defter, yedek ve denetim kayıtları klasörü |
| `ECONOMY_LOG_CHANNEL_ID` | Hayır | `1582445776217448499` | Pi_COİN şüpheli transfer ve yönetici denetim bildirim kanalı (yönetim sunucusu) |
| `MARKET_NEWS_CHANNEL_ID` | Hayır | `1579253490583085076` | Kurgusal borsa haber ve küresel olay embed'lerinin gönderileceği Discord kanalı (boş bırakılırsa yalnız komut/API'de görünür) |
| `ECONOMY_GAMES_REQUIRE_ROLE_ID` | Hayır | `null` | Doluysa şans oyunları yalnızca bu role sahip üyelere açılır |
| `FEEDBACK_CHANNEL_ID` | Hayır | `1570061735665078392` | Web sitesi geri bildirim kanalı |
| `PROFILE_COOLDOWN_SEC` | Hayır | `30` | `/profilim` bekleme süresi (sn) |
| `PROFILE_SHOW_NAME` | Hayır | `true` | `/profilim` içinde Ad satırını gösterir (`false` ise gizler) |
| `GAME_ROLE_ROBLOX` / `CS2` / `ZULA` / `MINECRAFT` | Hayır | `games.config.js` | Oyun rolü ID geçersiz kılmaları |
| `GEMINI_API_KEY` | Hayır | - | Google Gemini Yapay Zeka API Anahtarı |
| `SHOPIER_TOKEN` | **Evet (Shopier için)** | - | Shopier REST API v1 Kişisel Erişim Anahtarı (PAT; tanımlıysa entegrasyon otomatik açılır) |
| `SHOPIER_WEBHOOK_URL` | Hayır | `RAILWAY_PUBLIC_DOMAIN` | İsteğe bağlı tam HTTPS webhook adresi (`https://.../webhooks/shopier`) |
| `SHOPIER_WEBHOOK_SECRET` | Hayır | Otomatik | İsteğe bağlı manuel Shopier webhook imza sırrı geçersiz kılması |
| `RAILWAY_PUBLIC_DOMAIN` | Hayır | Railway sağlar | `Generate Domain` açıldığında webhook URL'sini otomatik türetir |
| `SHOPIER_SHOW_CONTACT` | Hayır | `false` | `true` yapılırsa sipariş kartına yalnızca e-posta/telefon eklenir (adres/TC asla yazılmaz) |
| `YOUTUBE_API_KEY` | Hayır | - | İsteğe bağlı YouTube Data API anahtarı (video süresi ve canlı/prömiyer bilgisi; yoksa yalnızca RSS) |
| `YOUTUBE_PING_ROLE_ID` | Hayır | boş | Doluysa YouTube duyurusunda yalnızca bu rol etiketlenir (varsayılan: etiket yok) |
| `YOUTUBE_ENABLED` | Hayır | `true` | `false` yapılırsa YouTube duyuruları kapanır |

---

## 🧪 Test ve Kod Denetimi

Her değişiklikten sonra mutlaka çalıştırılmalıdır:
- `npm run check:undef` : ESLint `no-undef` kuralı ile `index.js`, `config.js`, `games.config.js`, `activity.config.js`, `config`, `src`, `scripts` ve `tests` altındaki tüm JS dosyalarında tanımsız değişkenleri denetler.
- `npm test` : Node.js yerel test koşucusu (`node:test`) ile tüm birim ve entegrasyon testlerini çalıştırır.
- `npm run eco:verify` : Pi_COİN değişmez defterini baştan oynatıp tüm bakiyeleri ve değişmezleri doğrular.
- `npm run eco:simulate-core` : 200 hesap ve 90 gün üzerinde çökme toparlama kanıtlı ekonomi çekirdek simülasyonunu çalıştırır.
- `npm run market:simulate` : 365 simüle gün, 300 yatırımcı ve 20.000 yollu Monte Carlo ile kurgusal borsa fiyat/oynaklık/korelasyon/haber/defter doğrulamasını çalıştırır.
- `npm run games:simulate` : 9.500.000 simüle tur/bilet üzerinde 9 şans oyununun (Yazı-Tura, Slot, Blackjack temel strateji, Roket, Mayın, 48 dilimli Taç Çarkı 1M, Piyade Kazı Kazan 3M) Monte Carlo RTP ve isabet doğruluğunu ölçer.
- `node scripts/scratch-solve.js` : Piyade Kazı Kazan kademe olasılıklarını tam analitik olarak çözer ve tüm bilet fiyatları (`25/50/100/250 Pi`) için RTP/sıklık hedeflerini doğrular.
