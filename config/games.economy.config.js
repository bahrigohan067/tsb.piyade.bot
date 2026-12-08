/**
 * Pi_COİN 8 Şans Oyunu Merkezi Yapılandırması (config/games.economy.config.js)
 *
 * Her oyun için: açık/kapalı durumu, alt/üst bahis sınırı, hedef RTP, çarpan/ödeme tabloları,
 * sorumlu oyun sınırları ve zaman aşımı süreleri tek merkezden yönetilir.
 *
 * KESİN İLKE: Sanal oyun parası; gerçek değeri yoktur. Gerçek para, Robux veya ödül değişimi YOKTUR.
 */

const SLOT_SYMBOLS = Object.freeze([
  { id: 'crown', emoji: '👑', name: { tr: 'Taç', en: 'Crown' }, weight: 1, tripleMult: 250, pairMult: 10 },
  { id: 'seven', emoji: '7️⃣', raw: '7', name: { tr: 'Yedi', en: 'Seven' }, weight: 2, tripleMult: 100, pairMult: 6 },
  { id: 'bacon', emoji: '🥓', name: { tr: 'Bacon', en: 'Bacon' }, weight: 4, tripleMult: 50, pairMult: 4 },
  { id: 'train', emoji: '🚂', name: { tr: 'Tren', en: 'Train' }, weight: 6, tripleMult: 25, pairMult: 3 },
  { id: 'fire', emoji: '🔥', name: { tr: 'Alev', en: 'Fire' }, weight: 8, tripleMult: 15, pairMult: 2.25 },
  { id: 'shield', emoji: '🛡️', name: { tr: 'Kalkan', en: 'Shield' }, weight: 11, tripleMult: 10, pairMult: 1.7 },
  { id: 'coin', emoji: '🪙', name: { tr: 'Pi', en: 'Pi Coin' }, weight: 14, tripleMult: 6, pairMult: 1.5 },
  { id: 'clover', emoji: '🍀', name: { tr: 'Yonca', en: 'Clover' }, weight: 18, tripleMult: 4, pairMult: 0.8 },
]);

// Toplam ağırlık = 1000 -> Teorik RTP = %92.00, >=1x kazanç sıklığı = %45.00
const WHEEL_SLICES = Object.freeze([
  { mult: 0, label: '0x', emoji: '⬛', weight: 488 },
  { mult: 0.5, label: '0.5x', emoji: '🟤', weight: 62 },
  { mult: 1.2, label: '1.2x', emoji: '🟢', weight: 170 },
  { mult: 1.5, label: '1.5x', emoji: '🟢', weight: 130 },
  { mult: 2, label: '2x', emoji: '🔵', weight: 82 },
  { mult: 3, label: '3x', emoji: '🔵', weight: 42 },
  { mult: 5, label: '5x', emoji: '🟣', weight: 18 },
  { mult: 10, label: '10x', emoji: '🟠', weight: 6 },
  { mult: 25, label: '25x', emoji: '👑', weight: 2 },
]);

// 48 dilimli sabit, deterministik, sürümlenmiş çark yerleşimi (aynı çarpanlar ASLA komşu değil; yüksek çarpanlar dağınık)
// Dilim sayıları ağırlıkla orantılı: 0x:22, 0.5x:3, 1.2x:8, 1.5x:6, 2x:4, 3x:2, 5x:1, 10x:1, 25x:1 (toplam 48)
const WHEEL_LAYOUT_VERSION = 'v1';
const WHEEL_LAYOUT_MULTS = Object.freeze([
  25, 0, 1.2, 0, 0.5, 0, 2, 0, 1.5, 0, 1.2, 2,
  5, 0, 1.5, 0, 1.2, 0, 3, 0, 0.5, 0, 1.5, 0,
  10, 0, 1.2, 0, 1.5, 0, 2, 0, 1.2, 0, 1.5, 0.5,
  3, 0, 1.2, 0, 1.5, 0, 2, 0, 1.2, 0, 1.2, 0,
]);
const WHEEL_LAYOUT = Object.freeze(
  WHEEL_LAYOUT_MULTS.map((mult, index) => Object.freeze({ index, mult }))
);

// Günlük bedava çark (50 - 500 Pi arası, hafif ağırlıklı küçük ödüller; faucet.wheel)
const FREE_WHEEL_SEGMENTS = Object.freeze([
  { amount: 50, weight: 24 },
  { amount: 75, weight: 22 },
  { amount: 100, weight: 20 },
  { amount: 125, weight: 14 },
  { amount: 150, weight: 10 },
  { amount: 200, weight: 6 },
  { amount: 300, weight: 3 },
  { amount: 500, weight: 1 },
]);

// Günlük bedava çark 48 dilimli sabit yerleşim (aynı tutarlar komşu değil; 500/300/200 dağınık)
// Dilim sayıları ağırlıkla orantılı: 50:11, 75:10, 100:9, 125:7, 150:5, 200:3, 300:2, 500:1 (toplam 48)
const FREE_WHEEL_LAYOUT_VERSION = 'v1';
const FREE_WHEEL_LAYOUT_AMOUNTS = Object.freeze([
  500, 50, 75, 50, 75, 50, 100, 50, 200, 75, 100, 50,
  75, 100, 125, 50, 300, 75, 100, 125, 50, 75, 100, 125,
  200, 150, 50, 75, 100, 125, 150, 50, 300, 75, 100, 125,
  150, 50, 75, 100, 200, 125, 150, 50, 75, 100, 125, 150,
]);
const FREE_WHEEL_LAYOUT = Object.freeze(
  FREE_WHEEL_LAYOUT_AMOUNTS.map((amount, index) => Object.freeze({ index, amount }))
);

// Piyade Kazı Kazan (9. oyun): scripts/scratch-solve.js ile çözülmüş kesin kademe olasılıkları (1.000.000 ppm)
// 25/50/100 Pi ortak tablo (RTP: %90.92 / %91.10 / %90.95; ödeme %29.67, >=fiyat %22.21, kâr %13.48)
const SCRATCH_TIERS_STANDARD = Object.freeze([
  { id: 'crown', emoji: '👑', name: { tr: 'Taç', en: 'Crown' }, mult: 1000, ppm: 20, multiplierExempt: true },
  { id: 'seven', emoji: '7️⃣', name: { tr: 'Yedi', en: 'Seven' }, mult: 250, ppm: 200, multiplierExempt: false },
  { id: 'bacon', emoji: '🥓', name: { tr: 'Bacon', en: 'Bacon' }, mult: 50, ppm: 1200, multiplierExempt: false },
  { id: 'train', emoji: '🚂', name: { tr: 'Tren', en: 'Train' }, mult: 10, ppm: 9000, multiplierExempt: false },
  { id: 'fire', emoji: '🔥', name: { tr: 'Alev', en: 'Fire' }, mult: 5, ppm: 22562, multiplierExempt: false },
  { id: 'shield', emoji: '🛡️', name: { tr: 'Kalkan', en: 'Shield' }, mult: 2, ppm: 51141, multiplierExempt: false },
  { id: 'coin', emoji: '🪙', name: { tr: 'Pi', en: 'Pi Coin' }, mult: 1, ppm: 92258, multiplierExempt: false },
  { id: 'clover', emoji: '🍀', name: { tr: 'Yonca', en: 'Clover' }, mult: 0.5, ppm: 120333, multiplierExempt: false },
]);

// 250 Pi bileti için MAX_PAYOUT (100.000 Pi) tavan telafili tablo (RTP %91.00; ödeme %31.07, >=fiyat %23.24, kâr %14.09)
const SCRATCH_TIERS_250 = Object.freeze([
  { id: 'crown', emoji: '👑', name: { tr: 'Taç', en: 'Crown' }, mult: 1000, ppm: 20, multiplierExempt: true },
  { id: 'seven', emoji: '7️⃣', name: { tr: 'Yedi', en: 'Seven' }, mult: 250, ppm: 200, multiplierExempt: false },
  { id: 'bacon', emoji: '🥓', name: { tr: 'Bacon', en: 'Bacon' }, mult: 50, ppm: 1200, multiplierExempt: false },
  { id: 'train', emoji: '🚂', name: { tr: 'Tren', en: 'Train' }, mult: 10, ppm: 9000, multiplierExempt: false },
  { id: 'fire', emoji: '🔥', name: { tr: 'Alev', en: 'Fire' }, mult: 5, ppm: 23661, multiplierExempt: false },
  { id: 'shield', emoji: '🛡️', name: { tr: 'Kalkan', en: 'Shield' }, mult: 2, ppm: 53632, multiplierExempt: false },
  { id: 'coin', emoji: '🪙', name: { tr: 'Pi', en: 'Pi Coin' }, mult: 1, ppm: 96749, multiplierExempt: false },
  { id: 'clover', emoji: '🍀', name: { tr: 'Yonca', en: 'Clover' }, mult: 0.5, ppm: 126193, multiplierExempt: false },
]);

const SCRATCH_MULTIPLIERS = Object.freeze([
  { mult: 1, weight: 62 },
  { mult: 2, weight: 25 },
  { mult: 3, weight: 10 },
  { mult: 5, weight: 3 },
]);

module.exports = {
  // Her oyun çıktısında zorunlu altbilgi (İlke 1)
  DISCLAIMERS: {
    TR: 'Sanal oyun parası; gerçek değeri yoktur. 🔞 Sorumlu oyna.',
    EN: 'Virtual game currency; no real-world value. 🔞 Play responsibly.',
  },

  // Genel oyun kuralları ve sorumlu oyun eşikleri (İlke 3 & 5)
  GENERAL: {
    MIN_BET: 10,                      // Tüm bahisli oyunlar için alt sınır (Pi)
    WALLET_MAX_BET_PCT: 25,           // Bahis üst sınırı: min(oyunSınırı, cüzdanın %25'i)
    COOLDOWN_SEC: 6,                  // Aynı hesapta oyunlar arası genel bekleme (saniye)
    MAX_CONCURRENT_PER_GAME: 1,       // Oyun başına aynı anda en fazla aktif tur
    MAX_CONCURRENT_TOTAL: 2,          // Tüm oyunlar genelinde aynı anda en fazla aktif tur
    MAX_CONSECUTIVE_REPLAY: 3,        // "Tekrar Oyna" düğmesi aynı oyunda en fazla 3 ardışık tur önerilir
    PUBLIC_MESSAGE_TTL_MS: 15 * 60 * 1000, // Discord genel oyun mesajı otomatik temizleme (15 dk)
    ROUND_PROOF_KEEP: 5000,           // Doğrulama için diskte saklanan son tur kanıtı sayısı
    STATS_DEVIATION_MIN_ROUNDS: 200,  // /ekonomi durum RTP sapma uyarısı için en az 7g tur sayısı
    STATS_DEVIATION_PCT: 5.0,         // Hedef RTP'den yüzde sapma uyarı eşiği
    SESSION_TIMEOUT_SEC: {
      blackjack: 180,                 // 3 dk hareketsizlikte otomatik "Dur"
      mayin: 300,                     // 5 dk hareketsizlikte otomatik çek (0 kare ise iade)
      roket: 120,                     // 2 dk üst sınırında sunucu saatinde otomatik çek/patla
      kazikazan: 600,                 // 10 dk hareketsizlikte otomatik hepsi açılır ve ödenir
    },
  },

  // 8 Şans Oyunu Yapılandırması
  GAMES: {
    yazitura: {
      id: 'yazitura',
      enabled: true,
      emoji: '🪙',
      name: { tr: 'Yazı-Tura', en: 'Coin Flip' },
      MIN_BET: 10,
      MAX_BET: 25_000,
      WIN_PCT: 47.5,          // Kazanma olasılığı %47.5
      PAYOUT: 2.0,            // Kazanma brüt dönüşü 2.0x -> RTP %95.0
      TARGET_RTP: 95.0,
      ANIM_FRAMES: 3,
      ANIM_DELAY_MS: 650,
    },

    slot: {
      id: 'slot',
      enabled: true,
      emoji: '🎰',
      name: { tr: 'Piyade Slot', en: 'Piyade Slots' },
      MIN_BET: 10,
      MAX_BET: 10_000,
      TARGET_RTP: 93.0,
      HIT_FREQ_MIN_PCT: 26.0,
      MAX_PAYOUT: 250,
      STEP_DELAY_MS: 1200,    // 3 makara sırayla durma aralığı (1.2 sn)
      SYMBOLS: SLOT_SYMBOLS,
    },

    blackjack: {
      id: 'blackjack',
      enabled: true,
      emoji: '🃏',
      name: { tr: 'Blackjack', en: 'Blackjack' },
      MIN_BET: 10,
      MAX_BET: 25_000,
      DECKS: 6,
      DEALER_HITS_SOFT_17: true,
      BLACKJACK_PAYS: 1.2,    // 6:5 net ödeme (brüt dönüş 2.2x)
      DOUBLE_ANY_TWO: true,
      NO_SPLIT: true,
      NO_INSURANCE: true,
      // Kural varyantı: 21'e 21 her zaman berabere (push); 17-18 berabere kasa kazanır -> temel strateji RTP %94-96 bandında
      DEALER_WINS_TIE_BELOW: 19,
      TARGET_RTP: 95.0,
      TARGET_RTP_MIN: 94.0,
      TARGET_RTP_MAX: 96.0,
    },

    roket: {
      id: 'roket',
      enabled: true,
      emoji: '🚀',
      name: { tr: 'Taç Roketi', en: 'Crown Rocket' },
      MIN_BET: 10,
      MAX_BET: 25_000,
      HOUSE_EDGE_PCT: 5,      // RTP %95
      TARGET_RTP: 95.0,
      MAX_MULT: 1000,
      GROWTH_RATE: 0.065,     // m(t) = e^(0.065 * t), t=1s -> ~1.07x
      AUTO_CASHOUT_SUPPORTED: true,
      AUTO_CASHOUT_MIN: 1.05,
      STEP_MS: 1500,          // Discord düzenleme hız aralığı (1.5 sn)
    },

    mayin: {
      id: 'mayin',
      enabled: true,
      emoji: '💎',
      name: { tr: 'Mayın', en: 'Mines' },
      MIN_BET: 10,
      MAX_BET: 15_000,
      GRID_ROWS: 4,
      GRID_COLS: 4,
      GRID_SIZE: 16,
      MIN_MINES: 2,
      MAX_MINES: 8,
      DEFAULT_MINES: 3,
      HOUSE_EDGE_PCT: 5,      // Her güvenli adımda teorik RTP %95
      TARGET_RTP: 95.0,
    },

    cark: {
      id: 'cark',
      enabled: true,
      emoji: '🎡',
      name: { tr: 'Taç Çarkı', en: 'Crown Wheel' },
      MIN_BET: 10,
      MAX_BET: 10_000,
      TARGET_RTP: 92.0,
      TARGET_WIN_FREQ_PCT: 45.0,
      SLICES: WHEEL_SLICES,
      SLICE_COUNT: WHEEL_LAYOUT.length,
      LAYOUT: WHEEL_LAYOUT,
      LAYOUT_VERSION: WHEEL_LAYOUT_VERSION,
      FREE_DAILY_SPIN: true,
      FREE_MIN: 50,
      FREE_MAX: 500,
      FREE_SEGMENTS: FREE_WHEEL_SEGMENTS,
      FREE_SLICE_COUNT: FREE_WHEEL_LAYOUT.length,
      FREE_LAYOUT: FREE_WHEEL_LAYOUT,
      FREE_LAYOUT_VERSION: FREE_WHEEL_LAYOUT_VERSION,
    },

    piyango: {
      id: 'piyango',
      enabled: true,
      emoji: '🎟️',
      name: { tr: 'Haftalık Piyango', en: 'Weekly Lottery' },
      TICKET: 100,
      MAX_TICKETS_PER_USER_WEEK: 20,
      PAYOUT_PCT: 85,         // 1.: %60, 2.: %20, 3.: %5 (kalan %15 + küsurat Kasaya)
      PRIZE_SHARES_PCT: [60, 20, 5],
      DRAW_DAY_OF_WEEK: 0,    // Pazar (0 = Sun)
      DRAW_HOUR: 21,          // 21:00 Europe/Istanbul
      DRAW_MINUTE: 0,
      DRAW_LABEL: 'Pazar 21:00 Europe/Istanbul',
      ROLLOVER: true,
      MIN_TICKETS_FOR_DRAW: 3,
      TARGET_RTP: 85.0,
    },

    duello: {
      id: 'duello',
      enabled: true,
      emoji: '⚔️',
      name: { tr: 'Düello', en: 'Duel' },
      MIN_BET: 10,
      MAX_BET: 5_000,
      FEE_PCT: 5,             // Toplam havuzdan %5 (aşağı yuvarlanır -> Kasaya)
      OFFER_TTL_MIN: 10,
      DAILY_CAP_PER_USER: 10,
      PAIR_DAILY_NET_CAP: 10_000,
      REPEAT_ALERT_THRESHOLD: 4, // Aynı çift günde 4+ düello -> izleme uyarısı
      TARGET_RTP: 95.0,
    },

    kazikazan: {
      id: 'kazikazan',
      enabled: true,
      emoji: '🎫',
      name: { tr: 'Piyade Kazı Kazan', en: 'Piyade Scratch' },
      PRICES: [25, 50, 100, 250],
      MIN_BET: 25,
      MAX_BET: 250,
      MAX_PAYOUT: 100_000,
      TARGET_RTP: 91.0,
      SESSION_TTL_MIN: 10,
      GRID_ROWS: 3,
      GRID_COLS: 3,
      GRID_SIZE: 9,
      PPM_SCALE: 1_000_000,
      TIERS: SCRATCH_TIERS_STANDARD,
      TIERS_BY_PRICE: Object.freeze({
        25: SCRATCH_TIERS_STANDARD,
        50: SCRATCH_TIERS_STANDARD,
        100: SCRATCH_TIERS_STANDARD,
        250: SCRATCH_TIERS_250,
      }),
      MULTIPLIERS: SCRATCH_MULTIPLIERS,
    },
  },
};
