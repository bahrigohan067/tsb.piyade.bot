/**
 * Pi_COİN Kurgusal Borsa Merkezi Yapılandırması (config/market.config.js)
 *
 * Tamamen otonom kurgusal oyun piyasasının tüm parametreleri bu tek dosyada toplanır.
 * Kurgusal oyun piyasasıdır; yatırım tavsiyesi değildir; Pi_COİN'in gerçek değeri yoktur.
 */

const path = require('path');
const economyConfig = require('./economy.config');

function resolveMarketDataDir(env = process.env) {
  return path.join(economyConfig.resolveEconomyDataDir(env), 'market');
}

module.exports = {
  // Fiyat motoru adım aralığı (saniye)
  TICK_SEC: 15,

  // Fiyat ve pozisyon birim ölçekleri (tam sayı BigInt)
  UNITS: {
    MILLI_PER_PI: 1000,         // 1 Pi = 1.000 mili Pi
    MICRO_PER_SHARE: 1_000_000, // 1 adet = 1.000.000 mikro adet
    VALUE_DIVISOR: 1_000_000_000, // 1e9 (değer = floor(mikroAdet * fiyatMili / 1e9))
    PRICE_FLOOR_PCT: 5,         // Fiyat tabanı: başlangıç fiyatının %5'i
  },

  // Mum (OHLCV) zaman dilimleri ve saklama süreleri
  CANDLE_TIMEFRAMES: ['1m', '5m', '15m', '1h', '1d'],
  CANDLE_TIMEFRAME_SEC: {
    '1m': 60,
    '5m': 300,
    '15m': 900,
    '1h': 3600,
    '1d': 86400,
  },
  CANDLE_RETENTION: {
    '1m': '3 gün',
    '5m': '14 gün',
    '15m': '30 gün',
    '1h': '180 gün',
    '1d': 'süresiz',
  },
  CANDLE_RETENTION_MS: {
    '1m': 3 * 24 * 3600 * 1000,
    '5m': 14 * 24 * 3600 * 1000,
    '15m': 30 * 24 * 3600 * 1000,
    '1h': 180 * 24 * 3600 * 1000,
    '1d': null, // süresiz
  },
  // Varlık başına bellekte tutulacak en çok mum sayısı (RAM güvencesi)
  CANDLE_MAX_BARS: {
    '1m': 4320,  // 3 gün
    '5m': 4032,  // 14 gün
    '15m': 2880, // 30 gün
    '1h': 4320,  // 180 gün
    '1d': 3650,  // ~10 yıl
  },

  // İşlem ücretleri (tam sayı baz puan: 0.5% = 50 bps)
  FEE: {
    BUY_PCT: 0.5,
    SELL_PCT: 0.5,
    BUY_BPS: 50,
    SELL_BPS: 50,
    MIN_FEE: 1,
  },

  // Gerçekleşen (realize) kâr vergisi (yalnızca satışta pozitif kâr varsa)
  TAX_PROFIT_PCT: 2,

  // İşlem sınırları
  MIN_TRADE: 10,
  MAX_POSITION: {
    DEFAULT_ABS: 50000,         // Mutlak pozisyon üst sınırı (Pi)
    DEFAULT_PCT_NETWORTH: 60,   // Tier 1-2 tek varlık üst sınırı (net servetin %60'ı)
    TIER3_PCT_NETWORTH: 25,     // Tier 3 riskli varlık üst sınırı (net servetin %25'i)
  },
  TRADE_COOLDOWN_SEC: 10,       // Aynı varlıkta art arda işlem bekleme süresi (sn)

  // Kullanıcı işlemlerinin fiyata etkisi (adil ilke: varsayılan KAPALI)
  MARKET_IMPACT_ENABLED: false,

  // Emir limitleri
  ORDERS: {
    MAX_ACTIVE_PER_ACCOUNT: 10,
    TTL_DAYS: 7,
    ALLOWED_TYPES: ['limit_buy', 'limit_sell', 'stop_loss', 'take_profit'],
  },

  // Devre kesici (Circuit Breaker)
  CIRCUIT: {
    TICK_LIMIT_PCT: 6,          // Tek tick'te en çok ±%6 fiyat değişimi (kırpılır)
    WINDOW_MIN: 15,             // Hareket penceresi (15 dakika)
    WINDOW_LIMIT_PCT: 20,       // 15 dakikada ±%20 aşılırsa işlem durdurulur
    HALT_MIN: 2,                // İşlem durdurma süresi (2 dakika)
  },

  // Haber ve olay motoru ayarları
  NEWS_CHANNEL_ID:
    process.env.MARKET_NEWS_CHANNEL_ID !== undefined
      ? (process.env.MARKET_NEWS_CHANNEL_ID || '').trim() || null
      : '1579253490583085076', // Varsayılan Discord borsa haber kanalı (env ile değiştirilebilir)
  NEWS_MAX_PER_HOUR: 10,
  NEWS_ACCURACY: 0.65,          // Öncü haberlerin gerçekten yönlendirici olma oranı (%65)
  NEWS_REPEAT_COOLDOWN_HOURS: 6,// Aynı haber şablonu + varlık 6 saat içinde tekrarlanmaz
  NEWS_HISTORY_MAX: 200,
  EVENT_ANNOUNCE_DELAY_MIN: 5,  // El ile tetiklenen olaylar herkese 5 dk önceden duyurulur

  // Sunucu Etkinlik Endeksi (yalnızca Piyade Holding / PYDH temel değeri için toplu kimliksiz etki)
  SERVER_ACTIVITY_INDEX: {
    ENABLED: true,
    TARGET_ASSET_CODE: 'PYDH',
    MAX_DAILY_EFFECT_PCT: 1.5,
  },

  // Yetkili/Developer hesaplarının borsa işlemi yapabilmesi (ödül/ünvan hariçliği 1. parçada)
  STAFF_TRADE_ALLOWED: true,

  // Haftalık temettü zamanlaması (Pazar 20:00 Europe/Istanbul)
  DIVIDEND_DAY: 'Pazar 20:00 Europe/Istanbul',
  DIVIDEND_SCHEDULE: {
    WEEKDAY: 0,  // 0 = Pazar
    HOUR: 20,    // 20:00 Europe/Istanbul
  },

  // Yeniden başlatma davranışı: kapalı kalınan süre atlanır (donmuş piyasa -> açılış mumu)
  CATCHUP_ON_RESTART: false,

  // Durum ve portföy kaydetme sıklığı
  PERSISTENCE: {
    STATE_SAVE_INTERVAL_MS: 60_000, // Motor durumu her 60 sn'de atomik yazılır
    EQUITY_SNAPSHOT_RETENTION_DAYS: 90,
    RECENT_TICKS_KEEP: 96,          // Sparkline ve 15 dk devre kesici için son tick belleği
  },

  // SSE Canlı Akış ayarları
  SSE: {
    HEARTBEAT_MS: 15_000,
    BUFFER_MAX_EVENTS: 500,
  },

  // Zorunlu kurgusal piyasa uyarıları (tüm kullanıcı çıktılarında kullanılır)
  DISCLAIMERS: {
    TR: "Kurgusal oyun piyasası; yatırım tavsiyesi değildir; Pi_COİN'in gerçek değeri yoktur.",
    EN: 'Fictional game market; not investment advice; Pi_COİN has no real-world value.',
  },

  resolveMarketDataDir,
};
