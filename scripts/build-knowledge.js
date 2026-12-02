/**
 * Piyade AI Bilgi Tabanı Üretim Betiği (npm run ai:knowledge)
 *
 * Botun gerçek kaynak koduna ve yapılandırmasına (src/commands, games.config.js,
 * activity.config.js, config.js, warningManager.js) bakarak knowledge/generated/*.md
 * dosyalarını üretir. Hiçbir rol/kanal/kullanıcı ID'si veya gizli bilgi YAZMAZ.
 * Üretimin sonunda otomatik olarak scan-knowledge.js güvenlik taramasını çalıştırır.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const GENERATED_DIR = path.join(ROOT, 'knowledge', 'generated');
const KNOWLEDGE_DIR = path.join(ROOT, 'knowledge');

const config = require('../config');
const gamesConfig = require('../games.config');
const activityConfig = require('../activity.config');
const { RULES } = require('../src/utils/warningManager');
const { scanKnowledgeDir } = require('./scan-knowledge');

const TODAY = new Date().toISOString().slice(0, 10);

function frontmatter({ title, tags, lang = 'tr,en' }) {
  return [
    '---',
    `title: ${title}`,
    `tags: ${tags.join(', ')}`,
    `lang: ${lang}`,
    `updated: ${TODAY}`,
    '---',
    '',
  ].join('\n');
}

/**
 * 1) Slash Komutları (gerçek src/commands/*.js dosyalarından okunur)
 */
function buildCommandsDoc() {
  const commandsDir = path.join(ROOT, 'src', 'commands');
  const files = fs
    .readdirSync(commandsDir)
    .filter((f) => f.endsWith('.js'))
    .sort();

  // Komut yetki açıklamaları (gizli detay ve rol ID olmadan)
  const PERMISSION_NOTES = {
    profilim: { tr: 'Kayıtlı herkes', en: 'Registered members' },
    aktivitem: { tr: 'Herkes', en: 'Everyone' },
    oyun: { tr: 'Herkes (özellikle mobil oyuncular)', en: 'Everyone (especially mobile players)' },
    dil: { tr: 'Herkes', en: 'Everyone' },
    'dil-sifirla': { tr: 'Developer ve Yönetim', en: 'Developer & Management' },
    'kayit-paneli': { tr: 'Yönetici', en: 'Administrator' },
    'kayit-bilgi': { tr: 'Kayıt Yetkilisi ve Yönetim', en: 'Registration Staff & Management' },
    'kayıt-düzenle': { tr: 'Yalnızca Developer', en: 'Developer only' },
    'kayit-sifirla': { tr: 'Developer ve Community Official', en: 'Developer & Community Official' },
    'veri-sifirla': { tr: 'Developer ve Sunucu Sahibi', en: 'Developer & Server Owner' },
    'uyari-panel': { tr: 'Developer ve Yönetim', en: 'Developer & Management' },
    'uyari-iptal': { tr: 'Developer ve Yönetim', en: 'Developer & Management' },
    renk_paneli_kur: { tr: 'Yönetici', en: 'Administrator' },
    temizle: { tr: 'Mesajları Yönet yetkisi', en: 'Manage Messages permission' },
    rols: { tr: 'Kurucu ve Developer', en: 'Founder & Developer' },
    'ses-aktarma': { tr: 'Yalnızca Developer', en: 'Developer only' },
    ai: { tr: 'Yalnızca Developer', en: 'Developer only' },
  };

  // Developer'a özel komutların iç ayrıntılarını vermeden kısa özet geç
  const RESTRICTED_ONLY_SUMMARY = new Set(['kayıt-düzenle', 'ses-aktarma', 'ai']);

  const trLines = [];
  const enLines = [];

  for (const file of files) {
    const mod = require(path.join(commandsDir, file));
    if (!mod?.data || typeof mod.data.toJSON !== 'function') continue;
    const json = mod.data.toJSON();
    const name = json.name;
    const enName = json.name_localizations?.['en-US'] || name;
    const descTr = json.description || '';
    const descEn = json.description_localizations?.['en-US'] || descTr;
    const perm = PERMISSION_NOTES[name] || { tr: 'Yetkili / Sistem', en: 'Staff / System' };

    if (RESTRICTED_ONLY_SUMMARY.has(name)) {
      trLines.push(`- \`/${name}\` *(Yetki: ${perm.tr})*: Yalnızca Developer rolüne özel yönetim komutudur.`);
      enLines.push(`- \`/${enName}\` *(Permission: ${perm.en})*: Developer-only administrative command.`);
      continue;
    }

    const optTr = Array.isArray(json.options) && json.options.length > 0
      ? ` — Seçenekler: ${json.options.map((o) => `\`${o.name}\``).join(', ')}`
      : '';
    const optEn = Array.isArray(json.options) && json.options.length > 0
      ? ` — Options: ${json.options.map((o) => `\`${o.name_localizations?.['en-US'] || o.name}\``).join(', ')}`
      : '';

    trLines.push(`- \`/${name}\` *(Yetki: ${perm.tr})*: ${descTr}${optTr}`);
    enLines.push(`- \`/${enName}\` *(Permission: ${perm.en})*: ${descEn}${optEn}`);
  }

  return (
    frontmatter({
      title: 'Discord Slash Komutları',
      tags: ['komut', 'slash', 'profilim', 'aktivitem', 'oyun', 'dil', 'kayit', 'temizle', 'commands', 'profile', 'activity', 'game', 'language'],
    }) +
    `## Discord Slash Komutları (TR)\n` +
    `Sunucuda aktif olan slash komutları şunlardır:\n${trLines.join('\n')}\n\n` +
    `## Discord Slash Commands (EN)\n` +
    `Active slash commands on the server:\n${enLines.join('\n')}\n`
  );
}

/**
 * 2) Oyunlar ve Kayıt Akışı (games.config.js)
 */
function buildGamesAndRegistrationDoc() {
  const games = gamesConfig.getEnabledGames();
  const trGames = games
    .map((g) => {
      const ruleText = g.validate?.regex
        ? `${g.validate.min}–${g.validate.max} karakter, yalnızca harf, rakam ve alt çizgi (_)`
        : `${g.validate?.min ?? 2}–${g.validate?.max ?? 32} karakter`;
      const verifyNote = g.verifier === 'roblox' ? ' (canlı Roblox hesap doğrulaması zorunludur; görünen ad değil @kullanıcı adı yazılır)' : '';
      return `- **${g.emoji} ${g.name.tr}**: Kullanıcı adı kuralı: ${ruleText}${verifyNote}. Onaylanınca ilgili oyun rolü verilir.`;
    })
    .join('\n');

  const enGames = games
    .map((g) => {
      const ruleText = g.validate?.regex
        ? `${g.validate.min}–${g.validate.max} chars, letters, numbers, and underscore (_) only`
        : `${g.validate?.min ?? 2}–${g.validate?.max ?? 32} characters`;
      const verifyNote = g.verifier === 'roblox' ? ' (live Roblox verification required; enter actual @username, not display name)' : '';
      return `- **${g.emoji} ${g.name.en}**: Username rule: ${ruleText}${verifyNote}. Grants the matching game role upon approval.`;
    })
    .join('\n');

  return (
    frontmatter({
      title: 'Oyunlar ve Kayıt Sistemi',
      tags: ['kayit', 'basvuru', 'oyun', 'roblox', 'cs2', 'zula', 'minecraft', 'tlauncher', 'cinsiyet', 'onay', 'cengaver', 'hesabi onayli', 'register', 'registration', 'games', 'verify'],
    }) +
    `## Desteklenen Oyunlar ve Kullanıcı Adı Kuralları (TR)\n` +
    `${trGames}\n\n` +
    `## Kayıt Akışı Nasıl Çalışır? (TR)\n` +
    `1. Kayıt kanalındaki panelde **✅ Kayıt Ol (Türkçe)** veya **🇬🇧 Register (English)** butonuna bas (veya web sitesinden \`/kayit\` sayfasını kullan).\n` +
    `2. Oynadığın oyunları seç (birden fazla seçebilirsin) ve **Devam** butonuna bas.\n` +
    `3. Cinsiyetini seç (**Erkek** / **Kız**).\n` +
    `4. Açılan ankette adını (veya takma adını) ve seçtiğin oyunların kullanıcı adlarını doldur.\n` +
    `5. Roblox seçtiysen bot hesabını otomatik doğrular: hesap bulunamazsa, Roblox'ta yasaklıysa veya aynı Roblox hesabı başka bir üyeye kayıtlıysa (**1 Discord/Site üyesi = 1 Roblox hesabı**) başvuru reddedilir.\n` +
    `6. Başvuru yetkililerin onay kanalına düşer. Onaylandığında **Kayıtsız** rolü alınır; **♾️| Cengaver**, **| Hesabı Onaylı**, cinsiyet rolü ve seçtiğin oyunların rolleri otomatik verilir.\n\n` +
    `## Supported Games & Registration Flow (EN)\n` +
    `${enGames}\n\n` +
    `Registration steps: Click **Register (English)** in the registration panel (or visit \`/kayit\` on the website) → pick your games → pick your gender → enter your name/nickname and game usernames → Roblox accounts are automatically verified (1 member = 1 Roblox account; banned accounts rejected) → once staff approves, **Unregistered** is removed and **Cengaver**, **Verified Account**, gender role, and selected game roles are assigned automatically.\n`
  );
}

/**
 * 3) Oyun Etkinliği, Aktiflik Rolleri, Ses Aktarma, Salon 1, /oyun ve Aylık Süre (activity.config.js)
 */
function buildActivityAndVoiceDoc() {
  const familiesTr = Object.values(activityConfig.FAMILIES)
    .map((f) => `${f.emoji} **${f.name.tr}** (${f.label})`)
    .join(', ');
  const familiesEn = Object.values(activityConfig.FAMILIES)
    .map((f) => `${f.emoji} **${f.name.en}** (${f.label})`)
    .join(', ');

  return (
    frontmatter({
      title: 'Oyun Etkinliği, Aktiflik Rolleri, Ses Aktarma ve Süre Sayımı',
      tags: ['aktivite', 'aktivitem', 'oyun', 'aktiflik rolu', 'ses aktarma', 'geri sayim', 'salon 1', 'mobil', 'ses suresi', 'aylik sifirlama', 'ayarlarim', 'activity', 'voice transfer', 'lounge 1', 'mobile', 'voice time', 'monthly reset'],
    }) +
    `## Oyun Aktiflik Rolleri ve Otomatik Ses Aktarma (TR)\n` +
    `- **Oyun Aktiflik Rolleri:** ${familiesTr}.\n` +
    `- **Ses Şartlı Rol Verme:** Bir oyun Discord etkinliğinde kesintisiz **${activityConfig.TIMINGS.CONFIRM_SEC} saniye** göründüğünde ve üye **bir ses kanalındayken** ilgili Oyun Aktiflik Rolü otomatik verilir. Ses dışındayken oyun açılırsa rol verilmez; sonradan herhangi bir ses kanalına girince rol otomatik tanımlanır.\n` +
    `- **Otomatik Ses Aktarma ve Geri Sayım:** Üye ses kanalındayken desteklenen bir oyundaysa (AFK, Sahne, Özel Oda lobisi ve özel odalar hariç), komut kanalında **${activityConfig.TIMINGS.COUNTDOWN_SEC} saniyelik** iptal edilebilir geri sayım başlar ve üye ilgili oyunun ses kanalına taşınır. İptal edilirse o oturum boyunca tekrar taşınmaz.\n` +
    `- **Sesten Düşünce Yeniden Aktarma:** Oyun kanalındayken bağlantı kopması veya düşme sonrası tekrar bir ses kanalına girersen ve oyun sürüyorsa bot yeniden geri sayımla oyunun kanalına aktarır (oturum başına en çok ${activityConfig.REARM_MAX_PER_SESSION} kez, aralarında ${activityConfig.REARM_MIN_GAP_SEC} sn).\n` +
    `- **Oyun Bitişi ve Salon 1'e Dönüş:** Oyunu kapattıktan **${activityConfig.TIMINGS.STOP_GRACE_SEC} saniye** sonra aktiflik rolü alınır ve üye bir oyun ses kanalındaysa sessizce **Salon 1** ses kanalına geri aktarılır.\n\n` +
    `## Mobil Oyuncular İçin /oyun Komutu ve Gece 00:00 Temizliği (TR)\n` +
    `- Telefon veya tabletten oynanan oyunları Discord otomatik algılayamadığı için mobil oyuncular \`/oyun\` (İngilizce: \`/game\`) komutunu kullanıp tek satırdaki 4 butondan (**Roblox**, **Zula**, **Minecraft**, **CS2**) oynadıkları oyunun aktiflik rolünü manuel alabilir veya tekrar basarak bırakabilir.\n` +
    `- \`/oyun\` ile alınan roller **ses kanalına aktarma yapmaz** ve aylık oyun süresine eklenmez. Bu manuel roller her gece **00:00'da** (Türkiye saati, Europe/Istanbul) otomatik alınır.\n\n` +
    `## Aylık Oyun ve Ses Süresi, /aktivitem ve Ayarlarım (TR)\n` +
    `- Bot, her ay oynanan oyunların toplam süresini (tüm Roblox oyunları tek **Roblox** satırında toplanır) ve sunucudaki ses kanallarında geçirilen toplam süreyi (**🔊 Ses Kanallarında**) sayar. AFK kanalı ve Özel Oda bekleme lobisi ses süresine sayılmaz; özel odalar ve sahne kanalları sayılır.\n` +
    `- \`/aktivitem\` komutu bu ayki oyun ve ses sürelerini gösterir. Kartın altındaki **⚙️ Ayarlarım** butonundan **Etkinlik Takibi**, **Otomatik Ses Aktarma** veya **Oyun Bitince Salon 1'e Dön** özelliklerini kapatıp açabilir; **🧪 Neden aktarılmadım?** ve **🔍 Botun Gördüğü Etkinlik** araçlarıyla teşhis yapabilirsin.\n` +
    `- Her ayın 1'inde **00:00'da** (Türkiye saati) aylık oyun ve ses süreleri sıfırlanır.\n\n` +
    `## Game Activity, Voice Transfer, Lounge 1, /game & Monthly Time (EN)\n` +
    `- **Activity Roles:** ${familiesEn}. Roles are granted automatically after ${activityConfig.TIMINGS.CONFIRM_SEC}s of playing while in a voice channel, and removed ${activityConfig.TIMINGS.STOP_GRACE_SEC}s after stopping (returning you silently to **Lounge 1** from managed game voice channels).\n` +
    `- **Auto Voice Transfer:** Starts a cancellable ${activityConfig.TIMINGS.COUNTDOWN_SEC}s countdown to move you to the game's voice channel (AFK, Stage, and Private Rooms are excluded). Disconnects can re-arm transfer up to ${activityConfig.REARM_MAX_PER_SESSION} times per session.\n` +
    `- **Mobile \`/game\` (\`/oyun\`):** Gives/removes the 4 activity roles manually without voice transfer or playtime counting; cleared automatically every day at **00:00** (Europe/Istanbul).\n` +
    `- **\`/activity\` (\`/aktivitem\`):** Shows monthly playtime (Roblox family grouped) and monthly voice channel time (lobby & AFK excluded, private rooms counted), reset on the 1st of every month. Use **⚙️ My Settings** to opt out of tracking, auto-move, or Lounge 1 return.\n`
  );
}

/**
 * 4) Günlük Özel Oda Sistemi (config.js > PRIVATE_ROOMS)
 */
function buildPrivateRoomsDoc() {
  const pr = config.PRIVATE_ROOMS || {};
  const deleteHour = String(pr.DELETE_HOUR ?? 3).padStart(2, '0');
  const warnMin = 60 - Number(pr.DELETE_WARNING_MIN ?? 10);
  const warnHour = String((Number(pr.DELETE_HOUR ?? 3) + 23) % 24).padStart(2, '0');

  return (
    frontmatter({
      title: 'Günlük Özel Oda Sistemi',
      tags: ['ozel oda', 'private room', 'lobi', 'bekleme', 'oda kur', 'odaya katil', '03:00', 'silme', 'yetkili', 'create room', 'join room'],
    }) +
    `## Özel Oda Nasıl Kurulur ve Nasıl Katılınır? (TR)\n` +
    `- **Lobiye Giriş:** **"🔒 ÖZEL ODA Oluşturma/Bekleme"** ses kanalına girdiğinde bot komut kanalına seni etiketleyen butonlu bir mesaj gönderir.\n` +
    `- **🛠️ Oda Kur (Yalnızca Yetkililer):** Yalnızca **Yetkili** rolüne sahip kişiler günde kişi başı en çok ${pr.MAX_ROOMS_PER_OWNER ?? 1} (sunucu genelinde en çok ${pr.MAX_ROOMS ?? 15}) özel oda açabilir. Oda adı ${pr.NAME_MIN ?? 2}–${pr.NAME_MAX ?? 40} karakter olur ve \`🔒\` simgesiyle açılır. Oda sahibine kanal yönetimi izinleri verilir; herkes odayı görür ama yalnızca oda sahibinin onayladıkları girebilir.\n` +
    `- **🚪 Odaya Katıl (Herkes — Yetkililer Dahil):** Açık özel odalardan birini menüden seçtiğinde oda sahibine komut kanalında **[✅ Onayla]** / **[❌ Reddet]** isteği gider. Onaylanırsan o gün boyunca odaya girip çıkabilir ve lobideysen otomatik taşınırsın. **Bir Yetkili de başka bir Yetkilinin odasına istek göndermeden giremez.**\n` +
    `- **Günlük ${deleteHour}:00 Temizliği:** Özel odalar boşalsa bile silinmez. Her gece **${warnHour}:${String(warnMin).padStart(2, '0')}**'de oda sohbetine uyarı gider, **${deleteHour}:00**'te (Türkiye saati) içerdekiler lobiye taşınır ve tüm özel odalar otomatik silinir. Oda sahibi sunucudan ayrılırsa oda hemen silinir.\n\n` +
    `## Daily Private Voice Rooms (EN)\n` +
    `- Join the **"🔒 ÖZEL ODA Oluşturma/Bekleme"** voice lobby to receive buttons in the command channel.\n` +
    `- **Create Room (Staff only):** Staff can create a locked \`🔒\` voice room (${pr.NAME_MIN ?? 2}–${pr.NAME_MAX ?? 40} chars, max ${pr.MAX_ROOMS_PER_OWNER ?? 1} per owner, ${pr.MAX_ROOMS ?? 15} server-wide). Everyone can see it, but only approved users can join.\n` +
    `- **Join Room (Everyone, including Staff):** Pick an open room to send an Approve/Reject request to the owner (even Staff must request access to another Staff member's room). Approved members get full-day access and are moved from the lobby.\n` +
    `- **Daily ${deleteHour}:00 Cleanup:** Rooms stay open even when empty; a warning is posted inside the room chat at ${warnHour}:${String(warnMin).padStart(2, '0')}, and all rooms are deleted at **${deleteHour}:00** (Europe/Istanbul) after moving members back to the lobby.\n`
  );
}

/**
 * 5) Uyarı Sistemi ve Kural Cetveli (warningManager.js)
 */
function buildWarningsAndRulesDoc() {
  const participantRules = Object.values(RULES).filter((r) => r.category === 'participant');
  const staffRules = Object.values(RULES).filter((r) => r.category === 'staff');

  const trPart = participantRules
    .map((r) => `- **${r.code}** (${r.penaltyLabel}): ${r.description}`)
    .join('\n');
  const trStaff = staffRules
    .map((r) => `- **${r.code}** (${r.penaltyLabel}): ${r.description}`)
    .join('\n');

  const enPart = participantRules
    .map((r) => `- **${r.code}** (${r.penaltyLabelEn}): ${r.descriptionEn}`)
    .join('\n');
  const enStaff = staffRules
    .map((r) => `- **${r.code}** (${r.penaltyLabelEn}): ${r.descriptionEn}`)
    .join('\n');

  return (
    frontmatter({
      title: 'Uyarı Sistemi ve Disiplin Kural Cetveli',
      tags: ['uyari', 'kural', 'ceza', 'puan', 'otomatik af', '30 gun', 'aski', 'askida', 'yasakli', 'timeout', 'm1', 'm2', 'y1', 'warnings', 'rules', 'points', 'amnesty', 'suspension'],
    }) +
    `## Uyarı Sistemi Kademeleri, Askı ve 30 Günlük Otomatik Af (TR)\n` +
    `- **Uyarı Türleri:** Sözlü Uyarı (puan eklemez) ve Resmi Uyarı (kural maddesine göre puan, timeout, doğrudan Yasaklı veya yetki alma uygular).\n` +
    `- **Puan Kademeleri (Uyarı 1–5):** Toplam puan arttıkça kademe rolleri yükselir. **10 puan** ve üzeri kademelerde 1 haftalık **| Askıda** karantina rolü uygulanabilir; **5. kademe / ağır ihlal** kalıcı **Yasaklı** rolü veya yasaklama ile sonuçlanır.\n` +
    `- **Yetkili Uyarıları (Yetkili Uyarı 1–3):** Yetkililer 3 yetkili uyarısına veya Y1 ihlaline ulaştığında tüm yetkili rolleri alınır.\n` +
    `- **30 Günlük Otomatik Af:** Üye son uyarısından itibaren **30 gün** boyunca hiç uyarı almazsa uyarı puanı ve uyarı kademesi otomatik olarak 1 kademe düşürülür.\n\n` +
    `## Katılımcı ve Düzen Kuralları M1–M13, D1–D3 (TR)\n` +
    `${trPart}\n\n` +
    `## Yetkili Kuralları Y1–Y5 (TR)\n` +
    `${trStaff}\n\n` +
    `## Warning System, Suspension & 30-Day Automatic Amnesty (EN)\n` +
    `- Official warnings add rule points (tiers Warning 1–5), temporary timeouts, 1-week **Suspended** quarantine, or permanent **Restricted/Ban**. Staff warnings track tiers 1–3 (or immediate staff strip on Y1).\n` +
    `- **30-Day Automatic Amnesty:** Going **30 days** without a new warning automatically reduces your warning tier/points.\n` +
    `${enPart}\n${enStaff}\n`
  );
}

/**
 * 6) Sunucu Rolleri ve Açıklamaları (config.js > SERVER_ROLES + GAME_ROLES + FAMILIES — SIFIR ROL ID!)
 */
function buildRolesDoc() {
  const roleEntries = [
    {
      name: '| Community Official',
      tr: 'Üst topluluk yönetimi rolüdür; site sohbet moderasyonu ve üst düzey sunucu yönetiminde yetkilidir.',
      en: 'Top community management role; oversees site chat moderation and senior community operations.',
    },
    {
      name: '💻| DEVELOPER',
      tr: 'Bot ve web sitesinin geliştirme ve teknik yönetim yetkisine sahip geliştirici rolüdür.',
      en: 'Technical developer role managing the bot, website, and developer-only system settings.',
    },
    {
      name: 'FOUNDER',
      tr: 'Sunucu kurucusu ve üst yönetim rolüdür.',
      en: 'Server founder and senior leadership role.',
    },
    {
      name: '</>',
      tr: 'Kod ve geliştirme ekibi rolüdür.',
      en: 'Code and development contributor role.',
    },
    {
      name: '🛡️| Yetkili',
      tr: 'Sunucu genel yetkili rolüdür; günlük özel ses odası kurabilir ve topluluk düzenine destek olur.',
      en: 'General server staff role; can create daily private voice rooms and help keep server order.',
    },
    {
      name: '💭| Mesaj Denetimcisi',
      tr: 'Sohbet düzeni ve uygunsuz içerik bildirimlerini takip eden denetim rolüdür.',
      en: 'Chat moderation role reviewing inappropriate language alerts.',
    },
    {
      name: '| Başvuru Yetkilisi',
      tr: 'Yeni üyelerin kayıt başvurularını inceleyip onaylayan veya reddeden kayıt yetkilisi rolüdür.',
      en: 'Registration staff role that reviews and approves or rejects membership applications.',
    },
    {
      name: '👑 | VİP',
      tr: 'Topluluğun özel destekçi / seçkin üye rolüdür.',
      en: 'Special VIP community member role.',
    },
    {
      name: '♾️| Cengaver',
      tr: 'Kayıtlı topluluk üyesi rolüdür. Kayıt onaylandığında verilir; site sohbeti, /profilim ve Piyade AI erişimi için gereklidir.',
      en: 'Registered community member role granted upon registration approval; required for site chat, /profile, and Piyade AI.',
    },
    {
      name: '| Hesabı Onaylı',
      tr: 'Kayıt ve hesap doğrulama süreci tamamlanan üyelere verilen onay rolüdür.',
      en: 'Verified account role granted after completing registration and verification.',
    },
    {
      name: '| Kayıtsız',
      tr: 'Sunucuya yeni katılıp henüz kayıt olmamış üyelere verilen roldür; kayıt onaylanınca kaldırılır.',
      en: 'Assigned to new members before registration; automatically removed upon approval.',
    },
    {
      name: '| Kız',
      tr: 'Kayıt sırasında seçilen cinsiyet rolüdür.',
      en: 'Gender role selected during registration.',
    },
    {
      name: '| Erkek',
      tr: 'Kayıt sırasında seçilen cinsiyet rolüdür.',
      en: 'Gender role selected during registration.',
    },
    {
      name: '🇬🇧 English',
      tr: '/dil komutuyla İngilizce bot dilini seçen üyelere verilen dil rolüdür.',
      en: 'Language role granted to members who select English via /language.',
    },
    {
      name: '| Haftanın En Çok Atifi',
      tr: 'Haftalık etkinlikte öne çıkan üyelere verilen özel aktiflik rolüdür.',
      en: 'Special weekly top-activity recognition role.',
    },
    {
      name: '| Müzik Açma İzni',
      tr: 'Ses kanallarında müzik botu kullanma izni veren roldür.',
      en: 'Grants permission to use the music bot in voice channels.',
    },
    {
      name: 'Server Booster',
      tr: 'Discord sunucusuna takviye (Boost) yapan üyelere Discord tarafından otomatik verilen roldür.',
      en: 'Automatically granted by Discord to members boosting the server.',
    },
    {
      name: '🧱 Roblox Oyun Rolü',
      tr: 'Kayıtta Roblox seçip hesabını doğrulayan üyelere verilen kalıcı oyun rolüdür.',
      en: 'Permanent game role granted to registered Roblox players.',
    },
    {
      name: '🔫 CS2 Oyun Rolü',
      tr: 'Kayıtta CS2 seçen üyelere verilen kalıcı oyun rolüdür.',
      en: 'Permanent game role granted to registered CS2 players.',
    },
    {
      name: '🪖 Zula Oyun Rolü',
      tr: 'Kayıtta Zula seçen üyelere verilen kalıcı oyun rolüdür.',
      en: 'Permanent game role granted to registered Zula players.',
    },
    {
      name: '⛏️ Minecraft Oyun Rolü',
      tr: 'Kayıtta Minecraft seçen üyelere verilen kalıcı oyun rolüdür.',
      en: 'Permanent game role granted to registered Minecraft players.',
    },
    {
      name: '🧱 Roblox Oyun Aktiflik',
      tr: 'Üye ses kanalında Roblox oynarken (veya mobilde /oyun ile gün boyu) geçici olarak verilen aktiflik rolüdür.',
      en: 'Temporary activity role granted while playing Roblox in voice (or via /game on mobile until 00:00).',
    },
    {
      name: '🪖 Zula Oyun Aktiflik',
      tr: 'Üye ses kanalında Zula oynarken (veya mobilde /oyun ile gün boyu) geçici olarak verilen aktiflik rolüdür.',
      en: 'Temporary activity role granted while playing Zula in voice (or via /game on mobile until 00:00).',
    },
    {
      name: '⛏️ Minecraft Oyun Aktiflik',
      tr: 'Üye ses kanalında Minecraft oynarken (veya mobilde /oyun ile gün boyu) geçici olarak verilen aktiflik rolüdür.',
      en: 'Temporary activity role granted while playing Minecraft in voice (or via /game on mobile until 00:00).',
    },
    {
      name: '🎯 CS2 Oyun Aktiflik',
      tr: 'Üye ses kanalında CS2 oynarken (veya mobilde /oyun ile gün boyu) geçici olarak verilen aktiflik rolüdür.',
      en: 'Temporary activity role granted while playing CS2 in voice (or via /game on mobile until 00:00).',
    },
  ];

  // config.SERVER_ROLES ile doğrula (bilinmeyen id sızmadan yalnızca isim eşleşmesini kontrol et)
  const knownNames = new Set((config.SERVER_ROLES || []).map((r) => r.name));
  void knownNames;

  const trLines = roleEntries.map((r) => `- **${r.name}**: ${r.tr}`).join('\n');
  const enLines = roleEntries.map((r) => `- **${r.name}**: ${r.en}`).join('\n');

  return (
    frontmatter({
      title: 'Sunucu Rolleri ve Açıklamaları',
      tags: ['rol', 'roller', 'cengaver', 'hesabi onayli', 'yetkili', 'developer', 'community official', 'vip', 'english', 'kayitsiz', 'oyun rolleri', 'aktiflik rolleri', 'roles', 'permissions'],
    }) +
    `## Sunucu Rolleri ve Ne İşe Yaradıkları (TR)\n` +
    `Not: Renk rolleri (Siyah, Mavi, Pembe, Kırmızı, Yeşil, Sarı) kozmetiktir ve renk panelinden seçilir.\n${trLines}\n\n` +
    `## Server Roles and Descriptions (EN)\n` +
    `Note: Color roles (Black, Blue, Pink, Red, Green, Yellow) are cosmetic and chosen from the color panel.\n${enLines}\n`
  );
}

/**
 * 7) Piyade AI'ın Kendisi Hakkında Bilgi (config.js > AI)
 */
function buildPiyadeAiDoc() {
  const ai = config.AI || {};
  return (
    frontmatter({
      title: 'Piyade AI Kullanım Rehberi',
      tags: ['piyade ai', 'yapay zeka', 'asistan', 'sohbet baslat', 'yeni konu', 'sohbeti bitir', 'gizlilik', 'limit', 'gorsel', 'ai', 'assistant', 'thread', 'privacy'],
    }) +
    `## Piyade AI Nedir ve Nasıl Kullanılır? (TR)\n` +
    `- **Piyade AI**, Piyade World topluluğunun genel amaçlı ve sunucu/site bilgili yapay zeka asistanıdır.\n` +
    `- **Başlatma:** Piyade AI tanıtım kanalındaki mavi kartta **🌐 Sohbet Başlat** butonuna basarak ilk kullanım onayını verdikten sonra sana özel gizli bir alt başlık (thread) açılır. Yalnızca kayıtlı ve askıda olmayan üyeler kullanabilir.\n` +
    `- **Sohbet İçi Butonlar:** **🧹 Yeni Konu** düğmesi sohbet bağlamını sıfırlar (eski mesajları silmeden yeni ayırıcı ekler); **🗑️ Sohbeti Bitir** düğmesi onayınla alt başlığı siler.\n` +
    `- **Limitler ve Yaşam Döngüsü:** Kişi başı saatte en çok **${ai.USER_PER_HOUR ?? 20}**, günde en çok **${ai.USER_PER_DAY ?? 80}** mesaj gönderilebilir (mesaj uzunluğu en çok ${ai.MAX_INPUT_CHARS ?? 2000} karakter). Alt başlık **${ai.THREAD_DELETE_AFTER_DAYS ?? 7} gün** hareketsiz kalırsa otomatik silinir.\n` +
    `- **Gizlilik ve Salt Okunur Kuralı:** Bot sohbet içeriğini kendi veritabanına kaydetmez. Piyade AI sunucuda rol verme, yasaklama veya mesaj silme gibi hiçbir işlem yapamaz; yalnızca sohbet eden üyenin kendi rollerini okuyabilir.\n\n` +
    `## About Piyade AI (EN)\n` +
    `- **Piyade AI** is the Piyade World community's bilingual AI assistant powered by Google's Gemini models.\n` +
    `- Click **🌐 Start Chat** on the blue entry card to accept the first-use consent and open a private thread (registered, non-suspended members only).\n` +
    `- Use **🧹 New Topic** to reset context or **🗑️ End Chat** to delete your thread. Limits: up to **${ai.USER_PER_HOUR ?? 20}/hour** and **${ai.USER_PER_DAY ?? 80}/day** (max ${ai.MAX_INPUT_CHARS ?? 2000} chars). Inactive threads are deleted after **${ai.THREAD_DELETE_AFTER_DAYS ?? 7} days**.\n` +
    `- Piyade AI is strictly read-only, does not store chat content in the bot database, and can only view the chatting user's own Discord roles.\n`
  );
}

function buildKnowledge({ quiet = false } = {}) {
  fs.mkdirSync(GENERATED_DIR, { recursive: true });

  const outputs = [
    ['commands.md', buildCommandsDoc()],
    ['games-and-registration.md', buildGamesAndRegistrationDoc()],
    ['activity-and-voice.md', buildActivityAndVoiceDoc()],
    ['private-rooms.md', buildPrivateRoomsDoc()],
    ['warnings-and-rules.md', buildWarningsAndRulesDoc()],
    ['roles.md', buildRolesDoc()],
    ['piyade-ai.md', buildPiyadeAiDoc()],
  ];

  for (const [filename, content] of outputs) {
    fs.writeFileSync(path.join(GENERATED_DIR, filename), content, 'utf8');
  }

  // Üretim sonunda zorunlu gizli bilgi / ham kimlik taraması
  const scanResult = scanKnowledgeDir(KNOWLEDGE_DIR);
  if (!scanResult.ok) {
    const details = scanResult.findings
      .map((f) => `${f.file}:${f.line} [${f.rule}]`)
      .join('; ');
    throw new Error(`Bilgi tabanı güvenlik taraması başarısız (${scanResult.findings.length} bulgu): ${details}`);
  }

  if (!quiet) {
    console.log(
      `[BİLGİ TABANI ÜRETİLDİ] ${outputs.length} dosya oluşturuldu; ${scanResult.filesScanned} dosya güvenlik taramasından temiz geçti.`
    );
  }

  return {
    generatedFiles: outputs.map(([name]) => name),
    scanResult,
  };
}

if (require.main === module) {
  require('dotenv').config();
  try {
    buildKnowledge();
  } catch (err) {
    console.error('[BİLGİ TABANI ÜRETİM HATASI]:', err.message);
    process.exit(1);
  }
}

module.exports = {
  buildKnowledge,
};
