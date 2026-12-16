/**
 * Pi_COİN Ekonomi Çekirdeği Merkezi Yapılandırması (config/economy.config.js)
 *
 * Tüm ekonomi sabitleri, sınırlar, sorumlu oyun kuralları ve saklama politikaları
 * tek bir noktadan yönetilir.
 *
 * KESİN İLKE: Pi_COİN yalnızca sunucu içi sanal bir oyun birimidir.
 * Gerçek para, Robux, hesap veya gerçek değerli herhangi bir varlığa çevrilmez.
 */

const path = require('path');
const fs = require('fs');
const rootConfig = require('../config');

/**
 * Ekonomi kalıcı disk dizinini çözer.
 * Öncelik: ECONOMY_DATA_DIR -> RAILWAY_VOLUME_MOUNT_PATH/economy -> DATA_DIR/economy -> /app/data/economy -> ./data/economy
 */
function resolveEconomyDataDir(env = process.env) {
  if (env.ECONOMY_DATA_DIR && String(env.ECONOMY_DATA_DIR).trim()) {
    return path.resolve(String(env.ECONOMY_DATA_DIR).trim());
  }
  if (env.RAILWAY_VOLUME_MOUNT_PATH && String(env.RAILWAY_VOLUME_MOUNT_PATH).trim()) {
    return path.join(path.resolve(String(env.RAILWAY_VOLUME_MOUNT_PATH).trim()), 'economy');
  }
  if (env.DATA_DIR && String(env.DATA_DIR).trim()) {
    return path.join(path.resolve(String(env.DATA_DIR).trim()), 'economy');
  }
  if (fs.existsSync('/app/data')) {
    return path.join('/app/data', 'economy');
  }
  return path.join(__dirname, '..', 'data', 'economy');
}

// Yetkili / yönetim rol listesi: Piyade AI ile aynı kaynak (config.AI.STAFF_ROLE_IDS)
const STAFF_ROLE_IDS = Array.isArray(rootConfig.AI?.STAFF_ROLE_IDS)
  ? [...rootConfig.AI.STAFF_ROLE_IDS]
  : [
      rootConfig.ROLES?.STAFF_GENERAL,
      rootConfig.ROLES?.TRYOUT_STAFF,
      rootConfig.ROLES?.DEVELOPER,
    ].filter(Boolean);

module.exports = {
  // Para birimi görünüm ve kimlik bilgileri (kapalı devre sanal oyun parası)
  CURRENCY: {
    NAME: 'Pi_COİN',   // Görünür ad
    SHORT: 'Pi',       // Kısa gösterim
    EMOJI: '🪙',       // Para birimi simgesi
  },

  // Sistem hesap kimlikleri (defterdeki çift taraflı muhasebe için)
  SYSTEM_ACCOUNTS: {
    MINT: 'sys:mint',          // Yeni arz üretim kaynağı (yalnızca açık mint türlerinde)
    BURN: 'sys:burn',          // Arz yakım hedefi (silinen hesap, ceza/düzeltme yakımı)
    TREASURY: 'sys:treasury',  // Merkez Kasası (ücretler, vergiler, piyasa/oyun kasa dengesi)
    ESCROW: 'sys:escrow',      // Oyun emanet (escrow) hesabı (açık turlar, piyango havuzu, düello bahisleri)
  },

  // Başlangıç ve günlük ödül parametreleri (tümü tam sayı)
  START_BALANCE: 5000,            // Hesap ilk açıldığında verilen başlangıç bakiyesi
  DAILY_BASE: 1000,               // Günlük ödül taban tutarı
  DAILY_STREAK_BONUS: 100,        // Seri gün başına ek bonus (seri × DAILY_STREAK_BONUS)
  DAILY_STREAK_MAX_BONUS: 1000,   // En fazla seri bonusu (10. günden itibaren sabitlenir)
  STREAK_GRACE_HOURS: 36,         // İki günlük alım arası en fazla süre (aşılırsa seri 1'e döner)
  FAUCET_DAILY_CAP: 5_000_000,    // Tüm sunucu için günlük toplam faucet üst sınırı

  // Net serveti düşük üyeler için yardım paketi (/pi yardim)
  HELP_PACKAGE: {
    THRESHOLD_NETWORTH: 200,      // Net servet bu değerin ALTINDAYSA alınabilir
    AMOUNT: 500,                  // Verilecek yardım tutarı
    COOLDOWN_HOURS: 24,           // İki yardım paketi arası bekleme süresi (saat)
  },

  // Üyeler arası transfer kuralları (/pi gonder ve API)
  TRANSFER: {
    MIN: 10,                      // Tek seferde gönderilebilecek en az tutar
    FEE_PCT: 5,                   // Transfer ücreti yüzdesi (aşağı yuvarlanır, kasaya gider)
    MIN_FEE: 1,                   // En düşük transfer ücreti
    DAILY_CAP: 5000,              // Bir üyenin bir günde gönderebileceği toplam tutar
    NEW_MEMBER_DAILY_CAP: 0,      // Yeni üyelerin günlük transfer sınırı (0 = transfer kapalı)
    PAIR_DAILY_NET_CAP: 10000,    // İki hesap arasındaki günlük net akış sınırı (sızdırma koruması)
    COOLDOWN_SEC: 60,             // İki transfer arasındaki bekleme süresi (saniye)
    FLAG_ABOVE: 10000,            // Bu tutarın üstü yetkili loguna izleme uyarısı düşer (engellemez)
    CONFIRM_ABOVE: 1000,          // Bu tutarın üstünde Discord'da "Onayla" düğmeli önizleme açılır
    SUSPICIOUS_PAIR_REPEAT: 3,    // Aynı gün aynı çifte bu kadar veya daha fazla tekrar -> uyarı
    SUSPICIOUS_NEW_RECIPIENT: 2,  // Yeni üyelere ardışık gönderim sayısı eşiği -> uyarı
  },

  // Yeni üye koruma süresi (kayıt onayından itibaren saat)
  NEW_MEMBER_HOURS: 24,

  // Ekonomi komutlarının herkese açık / aktif çalışabileceği bot komut kanalları
  COMMAND_CHANNEL_IDS: ['1559316204030533722'],

  // Düello teklifi ve transfer bildirimlerinin gideceği bot komut kanalı
  NOTICE_CHANNEL_ID: (process.env.ECONOMY_NOTICE_CHANNEL_ID || '1559316204030533722').trim(),
  TRANSFER_CHANNEL_NOTICE: true,

  // Ekonomiyi koruyan tur başı en yüksek ödeme tavanı (oyun kısıtı değil, arz koruması)
  MAX_PAYOUT_PER_ROUND: Math.max(
    100_000,
    Math.floor(Number(process.env.ECONOMY_MAX_PAYOUT_PER_ROUND) || 5_000_000)
  ),

  // İsteğe bağlı kullanıcı kendi limiti (varsayılan KAPALI / null; üye isterse /pi limit ile koyar ve anında kaldırır)
  SELF_LIMIT_ENABLED: process.env.ECONOMY_SELF_LIMIT_ENABLED !== 'false',

  // Oyun uygunluğu ve isteğe bağlı kullanıcı limiti ayarları
  GAME_LIMITS: {
    GENERAL_MIN_BET: 10,                // Genel iflas eşiği (cüzdan < 10 Pi ise genel iflas)
    MIN_SELF_LIMIT: 100,                // Üyenin isteğe bağlı koyabileceği en düşük günlük kayıp limiti
    MAX_SELF_LIMIT: 100_000_000,        // Üyenin isteğe bağlı koyabileceği en yüksek günlük kayıp limiti
    LIMIT_INCREASE_DELAY_HOURS: 0,      // Gecikme yok: koyma, değiştirme ve kaldırma anında geçerlidir
    GAMES_REQUIRE_ROLE_ID: (process.env.ECONOMY_GAMES_REQUIRE_ROLE_ID || '').trim() || null, // Doluysa şans oyunları yalnızca bu role açıktır
  },

  // Liderlik tablosu ayarları (yalnızca net servet; kumar kazancı sıralaması YOK)
  LEADERBOARD: {
    TOP: 10,                            // Sıralamada gösterilecek üye sayısı
    OPT_OUT_DEFAULT: false,             // Varsayılan gizlilik (false = sıralamada görünür)
    EXCLUDE_STAFF_FROM_REWARDS: true,   // Yetkili/Developer hesapları ödül ve ünvanlardan hariçtir
  },

  // Yetkili / yönetim rolleri (AI.STAFF ile aynı kaynak)
  STAFF_ROLE_IDS,

  // Yalnızca /ekonomi komutu yetkisi (sıkı Developer rolü)
  DEVELOPER_ROLE_ID: rootConfig.ROLES?.DEVELOPER || '1561777507223601353',

  // Denetim ve şüpheli transfer bildirim kanalı (yönetim sunucusunda AUDIT_LOG; isterse ECONOMY_LOG_CHANNEL_ID ile ayrılabilir)
  LOG_CHANNEL_ID:
    (process.env.ECONOMY_LOG_CHANNEL_ID || rootConfig.STAFF_CHANNELS?.AUDIT_LOG || '').trim(),

  // Yönetici bakiye düzeltme sınırları
  ADMIN: {
    MAX_ADJUST_AMOUNT: 1_000_000,       // Tek işlemde ±1.000.000 Pi üst sınırı
    CONFIRM_TTL_MS: 120_000,            // İki adımlı onay düğmesi geçerlilik süresi (2 dk)
  },

  // Depolama, yedekleme ve önbellek süreleri
  STORAGE: {
    FLUSH_INTERVAL_MS: 15_000,          // Kirli anlık görüntüyü en çok 15 sn'de bir diske yaz
    IDEMPOTENCY_TTL_HOURS: 24,          // İşlenmiş idempotency anahtarı saklama süresi (saat)
    BACKUP_RETENTION_DAYS: 7,           // Günlük anlık görüntü yedeği saklama süresi (gün)
    PNL_RETENTION_DAYS: 400,            // Hesap başına günlük kâr/zarar özet saklama süresi (gün)
    SUSPICIOUS_LOG_MAX: 50,             // Bellekte/raporda tutulan son şüpheli transfer kaydı sayısı
  },

  // Defter saklama süresi (ay)
  RETENTION: {
    LEDGER_MONTHS: 12,                  // 12 aydan eski aylık defterler kimliksiz özet satırına sıkıştırılır
  },

  // Zaman dilimi (günlük sıfırlama, seri ve kâr/zarar pencereleri için)
  TIMEZONE: 'Europe/Istanbul',

  // Hız sınırları (API için hesap başına)
  API_RATE_LIMITS: {
    WRITE_PER_MIN: 30,                  // Yazan uçlar (POST) hesap başına dakikada 30
    READ_PER_MIN: 120,                  // Okuyan uçlar (GET) hesap başına dakikada 120
  },

  // Zorunlu kapalı devre sanal para bildirimleri (tüm kullanıcı çıktılarında kullanılır)
  DISCLAIMERS: {
    TR: 'Pi_COİN sanal oyun parasıdır; gerçek değeri yoktur, gerçek kripto para değildir.',
    EN: 'Pi_COİN is virtual game currency; it has no real-world value and is not a real cryptocurrency.',
    PI_NETWORK_TR:
      'Pi_COİN yalnızca Piyade topluluğunun sanal oyun birimidir; "Pi Network" kripto parasıyla hiçbir ilişkisi yoktur.',
    PI_NETWORK_EN:
      'Pi_COİN is exclusively a virtual game unit of the Piyade community and has no affiliation with the "Pi Network" cryptocurrency.',
  },

  resolveEconomyDataDir,
};
