/**
 * Harici Entegrasyon Yapılandırması (config/integrations.config.js)
 *
 * Shopier sipariş bildirimi ve ileride eklenecek diğer entegrasyonların
 * (ör. YouTube) tüm ayarlarını tek merkezde toplar.
 *
 * GÜVENLİK: SHOPIER_TOKEN ve SHOPIER_WEBHOOK_SECRET değerleri yalnızca
 * çalışma zamanında bellek içinde okunur; hiçbir loga veya Discord mesajına yazılmaz.
 */

const rootConfig = require('../config');

/**
 * Ortam değişkeni metnini tırnak ve boşluklardan güvenli biçimde arındırır.
 */
function cleanEnvValue(val) {
  return String(val || '').trim().replace(/^['"]+|['"]+$/g, '');
}

/**
 * Webhook yolunu mutlaka '/' ile başlayan ve sonda '/' olmayan biçime getirir.
 */
function normalizeWebhookPath(rawPath, fallback = '/webhooks/shopier') {
  const s = cleanEnvValue(rawPath) || fallback;
  const withLead = s.startsWith('/') ? s : `/${s}`;
  return withLead.length > 1 ? withLead.replace(/\/+$/, '') : withLead;
}

/**
 * Tam HTTPS webhook URL'sini çözer:
 * 1) SHOPIER_WEBHOOK_URL tanımlıysa doğrudan onu kullanır (sondaki '/' temizlenir).
 * 2) Değilse RAILWAY_PUBLIC_DOMAIN tanımlıysa https://<alan><WEBHOOK_PATH> üretir.
 * 3) İkisi de yoksa null döner (webhook devre dışı, yalnızca yoklama çalışır).
 */
function resolveShopierWebhookUrl(envObj = process.env, webhookPath = '/webhooks/shopier') {
  const explicit = cleanEnvValue(envObj?.SHOPIER_WEBHOOK_URL);
  if (explicit) {
    if (!/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(explicit)) {
      return {
        url: null,
        source: 'INVALID_ENV',
        reason: 'SHOPIER_WEBHOOK_URL geçerli bir https:// adresi değil.',
      };
    }
    return {
      url: explicit.replace(/\/+$/, ''),
      source: 'SHOPIER_WEBHOOK_URL',
      reason: null,
    };
  }

  const railwayDomain = cleanEnvValue(envObj?.RAILWAY_PUBLIC_DOMAIN)
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (railwayDomain) {
    const cleanPath = normalizeWebhookPath(webhookPath);
    return {
      url: `https://${railwayDomain}${cleanPath}`,
      source: 'RAILWAY_PUBLIC_DOMAIN',
      reason: null,
    };
  }

  return {
    url: null,
    source: 'NONE',
    reason: 'SHOPIER_WEBHOOK_URL ve RAILWAY_PUBLIC_DOMAIN tanımlı değil (yalnızca 30 sn yoklama aktif).',
  };
}

/**
 * Shopier ortam değişkenlerini çalışma zamanında çözer (gizli değerleri loglamayın).
 */
function resolveShopierEnv(envObj = process.env, cfg = null) {
  const shopCfg = cfg || SHOPIER;
  const token = cleanEnvValue(envObj?.SHOPIER_TOKEN);
  const webhookSecretOverride = cleanEnvValue(envObj?.SHOPIER_WEBHOOK_SECRET) || null;
  const webhookUrlInfo = resolveShopierWebhookUrl(envObj, shopCfg.WEBHOOK_PATH);
  const explicitlyDisabled = cleanEnvValue(envObj?.SHOPIER_ENABLED).toLowerCase() === 'false';
  const webhookExplicitlyDisabled = cleanEnvValue(envObj?.SHOPIER_WEBHOOK_ENABLED).toLowerCase() === 'false';

  return {
    token,
    hasToken: Boolean(token),
    enabled: Boolean(token) && !explicitlyDisabled,
    webhookEnabled: Boolean(shopCfg.WEBHOOK_ENABLED) && !webhookExplicitlyDisabled && Boolean(webhookUrlInfo.url),
    webhookUrl: webhookUrlInfo.url,
    webhookUrlSource: webhookUrlInfo.source,
    webhookDisabledReason: webhookExplicitlyDisabled
      ? 'SHOPIER_WEBHOOK_ENABLED=false ile kapatıldı.'
      : webhookUrlInfo.reason,
    webhookSecretOverride,
  };
}

const DEFAULT_ALERT_CHANNEL_ID =
  cleanEnvValue(process.env.SHOPIER_ALERT_CHANNEL_ID) ||
  rootConfig.STAFF_CHANNELS?.AUDIT_LOG ||
  '';

const DEFAULT_ALERT_PING_ROLE_IDS = Array.isArray(rootConfig.MANAGEMENT_PING?.ALERT_ROLE_IDS)
  ? rootConfig.MANAGEMENT_PING.ALERT_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
  : [];

const SHOPIER = {
  // SHOPIER_TOKEN tanımlıysa otomatik aktif olur (SHOPIER_ENABLED=false ile kapatılabilir)
  ENABLED: Boolean(cleanEnvValue(process.env.SHOPIER_TOKEN)) && cleanEnvValue(process.env.SHOPIER_ENABLED).toLowerCase() !== 'false',

  // Shopier REST API v1 taban adresi (resmi doküman: https://developer.shopier.com)
  API_BASE: (cleanEnvValue(process.env.SHOPIER_API_BASE) || 'https://api.shopier.com/v1').replace(/\/+$/, ''),
  HTTP_TIMEOUT_MS: 10_000, // Tüm Shopier API istekleri için 10 sn zaman aşımı
  HTTP_MAX_RETRIES: 3,     // 5xx ve geçici ağ hatalarında en çok 3 deneme

  // Sipariş bildirimlerinin düşeceği yönetim sunucusu kanalı (STORE_NOTIFICATIONS)
  CHANNEL_ID: cleanEnvValue(process.env.SHOPIER_CHANNEL_ID) || rootConfig.STAFF_CHANNELS?.STORE_NOTIFICATIONS || '',

  // Yeni sipariş/iade düğme yetkisi için ANA sunucu rolleri (yönetim sunucusunda etiketlenmez; ping MANAGEMENT_PING.STORE_MODE iledir)
  PING_ROLE_IDS: [
    '1575999147834605588',
    '1573063215582023824',
    '1559567065130737664',
    '1568543109720317992',
    '1561777507223601353',
  ],

  // Embed renkleri
  EMBED_COLOR: 0xF1C40F,   // Sarı (yeni sipariş bildirimi)
  REFUND_COLOR: 0xE67E22,  // Turuncu (iade talebi ve sağlık uyarıları)
  DONE_COLOR: 0x2ECC71,    // Yeşil (tamamlandı ve bağlantı düzeldi)

  // Sunucudan dinamik çözümlenecek para emojisi (bulunamazsa 💸 yedeğine düşer)
  EMOJI_NAME: '808643flyingmoney',
  EMOJI_FALLBACK: '💸',
  EMOJI_REFRESH_MS: 60 * 60 * 1000, // Her saat emoji önbelleğini tazele

  // Düzenli yoklama (polling) ayarları — webhook'a ek 2. güvenlik katmanı
  POLL_SEC: Math.max(10, Number(process.env.SHOPIER_POLL_SEC) || 30),
  POLL_LOOKBACK_HOURS: Math.max(1, Number(process.env.SHOPIER_POLL_LOOKBACK_HOURS) || 48),
  POLL_PAGE_LIMIT: 50,     // Shopier API maksimum sayfa boyutu: 50
  POLL_MAX_PAGES: 5,       // En çok 5 sayfa (250 sipariş) taranır
  FIRST_RUN_NOTIFY_WITHIN_MIN: 2, // İlk kurulumda yalnızca son 2 dk siparişleri bildirilir; eskiler sessiz taban olur

  // Webhook ayarları (/api dışında, Bearer API_SECRET gerektirmez, HMAC-SHA256 imza zorunlu)
  WEBHOOK_PATH: normalizeWebhookPath(process.env.SHOPIER_WEBHOOK_PATH, '/webhooks/shopier'),
  WEBHOOK_ENABLED: cleanEnvValue(process.env.SHOPIER_WEBHOOK_ENABLED).toLowerCase() !== 'false',
  // Shopier POST /webhooks tekil event aldığı için her olay ayrı abonelikle kurulur
  WEBHOOK_EVENTS: ['order.created', 'refund.requested'],
  WEBHOOK_ENSURE_INTERVAL_MS: 6 * 60 * 60 * 1000, // Açılışta ve her 6 saatte abonelik doğrula
  WEBHOOK_MAX_BODY_BYTES: 256 * 1024,              // En çok 256 KB ham gövde
  WEBHOOK_RATE_LIMIT_PER_MIN: 120,                 // IP başına dakikada en çok 120 istek
  WEBHOOK_SEEN_ID_TTL_MS: 48 * 60 * 60 * 1000,     // Shopier retry idempotensi kaydı (48 sa)

  // Kişisel veri azlığı ve bildirim biçimlendirme sınırları
  SHOW_CONTACT: cleanEnvValue(process.env.SHOPIER_SHOW_CONTACT).toLowerCase() === 'true', // Varsayılan false
  MAX_ITEMS_SHOWN: 8,
  NOTE_MAX_CHARS: 300,
  CLAIM_BUTTONS: true,
  PING_ON_UNPAID: true,    // Ödeme bekleyen sipariş de ping atar; başarısız/iptal ise ping YOK
  REFUND_PING: true,       // İade talebinde aynı 5 rol etiketlenir

  // Sağlık izleme (watchdog) ve hata uyarı kanalı (yönetim sunucusu AUDIT_LOG)
  ALERT_CHANNEL_ID: DEFAULT_ALERT_CHANNEL_ID,
  ALERT_PING_ROLE_IDS: DEFAULT_ALERT_PING_ROLE_IDS,
  ALERT_PING_ROLE_ID: DEFAULT_ALERT_PING_ROLE_IDS[0] || null,
  WATCHDOG: {
    NO_POLL_ALERT_MIN: 5,  // 5 dk başarılı yoklama yoksa uyarı gönder
    ALERT_COOLDOWN_MIN: 30, // Aynı uyarı en çok 30 dk'da bir gider
    CHECK_INTERVAL_MS: 60 * 1000,
  },
  AUTH_ERROR_BACKOFF_MIN: 5, // 401/403 AuthError sonrası yoklamayı 5 dk aralıkla seyrelt

  // Kalıcı durum temizliği ve gönderim kuyruğu yeniden deneme politikası
  STATE_RETENTION_DAYS: 90,
  RETRY: {
    SEND_ATTEMPTS: 8,
    BACKOFF_MS: [500, 1000, 2000, 4000, 8000, 15000, 30000, 60000],
    PERMANENT_ERROR_RETRY_MS: 24 * 60 * 60 * 1000, // Kalıcı kanal/izin hatasında 24 sa boyunca denemeye devam et
    PERMANENT_RETRY_INTERVAL_MS: 5 * 60 * 1000,    // Kalıcı hata sonrası her 5 dk tekrar kontrol et
  },
};

/**
 * YouTube video duyurusu ayarları (RSS yoklama; anahtar gerekmez).
 * YOUTUBE_API_KEY isteğe bağlıdır: varsa süre ve canlı/prömiyer durumu için kullanılır.
 */
const YOUTUBE = {
  ENABLED: cleanEnvValue(process.env.YOUTUBE_ENABLED).toLowerCase() !== 'false',

  // Piyade World kanalı (açılışta @Piyade_world sayfasından doğrulanır; uyuşmazlıkta çözülen kimlik kullanılır)
  CHANNEL_ID: cleanEnvValue(process.env.YOUTUBE_CHANNEL_ID) || 'UC-EPl_1ZtyhpGoseS404sPw',
  HANDLE: '@Piyade_world',
  CHANNEL_URL: 'https://www.youtube.com/@Piyade_world',

  // Duyurunun düşeceği Discord kanalı
  DISCORD_CHANNEL_ID: cleanEnvValue(process.env.YOUTUBE_DISCORD_CHANNEL_ID) || '1581055280693907627',

  EMBED_COLOR: 0xFF6B6B, // Açık kırmızı

  // Sunucuya ait özel emojiler (açılışta guild.emojis ile doğrulanır; yoksa yedek emoji kullanılır)
  EMOJI_YT: '<:881969youtube:1581059525023371497>',
  EMOJI_PIYADE: '<:Gemini_Generated_Image_aa1vj7aa1:1581062566426181814>',
  EMOJI_YT_FALLBACK: '📺',
  EMOJI_PIYADE_FALLBACK: '👑',

  FEED_BASE: 'https://www.youtube.com/feeds/videos.xml',
  POLL_SEC: Math.max(30, Number(process.env.YOUTUBE_POLL_SEC) || 180),
  HTTP_TIMEOUT_MS: 10_000,
  MAX_AGE_HOURS: 72,          // Bundan eski video ASLA duyurulmaz
  ANNOUNCE_SHORTS: true,
  PING_ROLE_ID: cleanEnvValue(process.env.YOUTUBE_PING_ROLE_ID) || null, // Varsayılan: HİÇ etiket yok (@everyone/@here ASLA)
  BASELINE_ON_FIRST_RUN: true,
  MAX_ANNOUNCE_PER_POLL: 3,
  DESCRIPTION_MAX_CHARS: 180,
  STATE_RETENTION_DAYS: 180,

  // Dayanıklılık
  SEND_MAX_ATTEMPTS: 5,
  SEND_BACKOFF_MS: [2000, 5000, 15000, 60000, 180000],
  FAIL_ALERT_AFTER_MIN: 180,  // 3 saat (180 dk) kesintisiz hata sonrası tek uyarı
  FAIL_ALERT_COOLDOWN_MIN: 720, // En çok 12 saatte bir uyarı
  ALERT_CHANNEL_ID: cleanEnvValue(process.env.SHOPIER_ALERT_CHANNEL_ID) || rootConfig.STAFF_CHANNELS?.AUDIT_LOG || '',
  ALERT_PING_ROLE_IDS: DEFAULT_ALERT_PING_ROLE_IDS,
};

module.exports = {
  SHOPIER,
  YOUTUBE,
  cleanEnvValue,
  normalizeWebhookPath,
  resolveShopierWebhookUrl,
  resolveShopierEnv,
};
