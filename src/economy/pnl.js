/**
 * Pi_COİN Kâr / Zarar Muhasebesi (src/economy/pnl.js)
 *
 * Her defter satırını muhasebe kategorisine eşler:
 * - oyunlar     : game.bet (−), game.win (+)
 * - borsa       : market.sell / market.realized (+/−); gerçekleşmemiş kâr/zarar portföyden eklenir
 * - oduller     : faucet.* (+)
 * - ucretler    : fee.*, tax.* (−; pozitif büyüklük olarak toplanıp netten çıkarılır)
 * - transferler : transfer (gönderilen − / alınan +; kâr/zarar hesabına KATILMAZ, ayrı gösterilir)
 *
 * Pencereler (Europe/Istanbul 00:00): Bugün, Son 7 gün, Toplam.
 * Saklama: Hesap başına günlük özet kovaları (en çok 400 gün), ham geçmiş değil.
 */

const { toBigIntStrict, toAmountString } = require('./money');
const { getIstanbulDay, getRecentIstanbulDays } = require('./time');

/**
 * Boş bir kâr/zarar kovası (BigInt değerlerle) oluşturur.
 */
function createEmptyBucket() {
  return {
    games: 0n,
    gameBets: 0n,
    gameWins: 0n,
    marketRealized: 0n,
    rewards: 0n,
    fees: 0n,
    transfersIn: 0n,
    transfersOut: 0n,
  };
}

/**
 * JSON'dan gelen ham kovayı BigInt kovaya çevirir.
 */
function deserializeBucket(raw) {
  const b = createEmptyBucket();
  if (!raw || typeof raw !== 'object') return b;
  const safe = (v) => {
    try {
      return toBigIntStrict(v ?? '0', { allowZero: true, allowNegative: true });
    } catch {
      return 0n;
    }
  };
  b.games = safe(raw.games);
  b.gameBets = safe(raw.gameBets);
  b.gameWins = safe(raw.gameWins);
  b.marketRealized = safe(raw.marketRealized);
  b.rewards = safe(raw.rewards);
  b.fees = safe(raw.fees);
  b.transfersIn = safe(raw.transfersIn);
  b.transfersOut = safe(raw.transfersOut);
  return b;
}

/**
 * BigInt kovayı JSON uyumlu dize nesnesine çevirir.
 */
function serializeBucket(bucket) {
  return {
    games: toAmountString(bucket.games),
    gameBets: toAmountString(bucket.gameBets),
    gameWins: toAmountString(bucket.gameWins),
    marketRealized: toAmountString(bucket.marketRealized),
    rewards: toAmountString(bucket.rewards),
    fees: toAmountString(bucket.fees),
    transfersIn: toAmountString(bucket.transfersIn),
    transfersOut: toAmountString(bucket.transfersOut),
  };
}

/**
 * İki kovayı toplar (hedef üzerine ekler).
 */
function addIntoBucket(target, delta) {
  target.games += delta.games;
  target.gameBets += delta.gameBets;
  target.gameWins += delta.gameWins;
  target.marketRealized += delta.marketRealized;
  target.rewards += delta.rewards;
  target.fees += delta.fees;
  target.transfersIn += delta.transfersIn;
  target.transfersOut += delta.transfersOut;
  return target;
}

/**
 * Tek bir defter satırını belirli bir hesap (from veya to) açısından muhasebe kovasına işler.
 * @param {object} bucket BigInt kova
 * @param {object} entry Defter satırı ({ type, from, to, amount, meta })
 * @param {'from'|'to'} side Hesabın bu satırdaki tarafı
 */
function applyEntryToBucket(bucket, entry, side) {
  const type = String(entry.type || '');
  const amount = toBigIntStrict(entry.amount ?? '0', { allowZero: true, allowNegative: false });
  if (amount === 0n) return;

  // 1. Ödüller (faucet.*)
  if (type.startsWith('faucet.')) {
    if (side === 'to') {
      bucket.rewards += amount;
    }
    return;
  }

  // 2. Ücretler ve vergiler (fee.*, tax.*)
  if (type.startsWith('fee.') || type.startsWith('tax.')) {
    if (side === 'from') {
      bucket.fees += amount;
    }
    return;
  }

  // 3. Transferler (kâr/zarar sayılmaz, ayrı izlenir)
  if (type === 'transfer' || type.startsWith('transfer.')) {
    if (side === 'from') {
      bucket.transfersOut += amount;
    } else if (side === 'to') {
      bucket.transfersIn += amount;
    }
    return;
  }

  // 4. Oyunlar (game.bet / game.win / game.refund)
  if (type === 'game.bet') {
    if (side === 'from') {
      bucket.games -= amount;
      bucket.gameBets += amount;
    }
    return;
  }
  if (type === 'game.win') {
    if (side === 'to') {
      bucket.games += amount;
      bucket.gameWins += amount;
    }
    return;
  }
  if (type === 'game.refund') {
    if (side === 'to') {
      bucket.games += amount;
      bucket.gameBets = bucket.gameBets >= amount ? bucket.gameBets - amount : 0n;
    }
    return;
  }

  // 5. Borsa (2. parça için kanca: market.sell satış gelirinden meta.costBasis çıkarılır veya market.realized)
  if (type === 'market.sell') {
    if (side === 'to') {
      const costBasis = entry.meta?.costBasis
        ? toBigIntStrict(entry.meta.costBasis, { allowZero: true, allowNegative: false })
        : 0n;
      bucket.marketRealized += amount - costBasis;
    }
    return;
  }
  if (type === 'market.realized') {
    if (side === 'to') {
      bucket.marketRealized += amount;
    } else if (side === 'from') {
      bucket.marketRealized -= amount;
    }
    return;
  }
  if (type === 'dividend') {
    if (side === 'to') {
      bucket.marketRealized += amount;
    }
  }
}

/**
 * Bir defter satırını hesap nesnesinin günlük ve toplam kâr/zarar sayaçlarına uygular.
 * En fazla maxDays (varsayılan 400) gün kova saklanır.
 */
function recordLedgerEntryPnl(account, entry, side, { timeZone = 'Europe/Istanbul', maxDays = 400 } = {}) {
  if (!account || !entry) return;
  const day = getIstanbulDay(entry.ts || Date.now(), timeZone);

  if (!account.dailyPnl || typeof account.dailyPnl !== 'object') {
    account.dailyPnl = {};
  }
  if (!account.totalPnl) {
    account.totalPnl = createEmptyBucket();
  }
  if (!account.dailyPnl[day]) {
    account.dailyPnl[day] = createEmptyBucket();
  }

  applyEntryToBucket(account.dailyPnl[day], entry, side);
  applyEntryToBucket(account.totalPnl, entry, side);

  // En fazla maxDays (400) günlük kova sakla (en eskileri temizle)
  const keys = Object.keys(account.dailyPnl);
  if (keys.length > maxDays) {
    keys.sort(); // YYYY-MM-DD alfabetik sıra = kronolojik sıra
    const toRemove = keys.length - maxDays;
    for (let i = 0; i < toRemove; i += 1) {
      delete account.dailyPnl[keys[i]];
    }
  }
}

/**
 * Bir kovadan net kâr/zarar özetini çıkarır.
 * Formül: net = oyunlar + borsa (gerçekleşen + gerçekleşmemiş) + ödüller − ücretler/vergiler (transferler HARİÇ).
 */
function computeWindowSummary(bucket, unrealizedMarket = 0n) {
  const b = bucket || createEmptyBucket();
  const unrealized = toBigIntStrict(unrealizedMarket, { allowZero: true, allowNegative: true });
  const market = b.marketRealized + unrealized;
  const net = b.games + market + b.rewards - b.fees;
  const transfersNet = b.transfersIn - b.transfersOut;

  return {
    games: b.games,
    gameBets: b.gameBets,
    gameWins: b.gameWins,
    marketRealized: b.marketRealized,
    marketUnrealized: unrealized,
    market,
    rewards: b.rewards,
    fees: b.fees,
    transfersIn: b.transfersIn,
    transfersOut: b.transfersOut,
    transfersNet,
    net,
  };
}

/**
 * Hesap için Bugün, Son 7 Gün ve Toplam kâr/zarar pencerelerini hesaplar.
 */
function getAccountPnlReport(account, { now = Date.now(), timeZone = 'Europe/Istanbul', unrealizedMarket = 0n } = {}) {
  const todayKey = getIstanbulDay(now, timeZone);
  const weekDays = getRecentIstanbulDays(now, 7, timeZone);
  const dailyMap = account?.dailyPnl || {};

  const todayBucket = dailyMap[todayKey] || createEmptyBucket();
  const weekBucket = createEmptyBucket();
  for (const d of weekDays) {
    if (dailyMap[d]) {
      addIntoBucket(weekBucket, dailyMap[d]);
    }
  }
  const totalBucket = account?.totalPnl || createEmptyBucket();

  // Gerçekleşmemiş borsa kâr/zararı hem Toplam hem güncel pencere görünümünde eklenir (borsa yoksa 0n)
  return {
    day: todayKey,
    today: computeWindowSummary(todayBucket, unrealizedMarket),
    week7: computeWindowSummary(weekBucket, unrealizedMarket),
    total: computeWindowSummary(totalBucket, unrealizedMarket),
  };
}

/**
 * Kâr/zarar penceresini API için JSON-uyumlu dize biçimine çevirir.
 */
function serializePnlWindow(win) {
  return {
    net: toAmountString(win.net),
    games: toAmountString(win.games),
    market: toAmountString(win.market),
    marketRealized: toAmountString(win.marketRealized),
    marketUnrealized: toAmountString(win.marketUnrealized),
    rewards: toAmountString(win.rewards),
    fees: toAmountString(win.fees),
    transfersIn: toAmountString(win.transfersIn),
    transfersOut: toAmountString(win.transfersOut),
    transfersNet: toAmountString(win.transfersNet),
  };
}

module.exports = {
  createEmptyBucket,
  deserializeBucket,
  serializeBucket,
  addIntoBucket,
  applyEntryToBucket,
  recordLedgerEntryPnl,
  computeWindowSummary,
  getAccountPnlReport,
  serializePnlWindow,
};
