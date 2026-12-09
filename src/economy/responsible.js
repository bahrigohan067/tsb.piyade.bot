/**
 * Pi_COİN Oyun Uygunluğu, İflas Kuralı ve İsteğe Bağlı Kendi Limiti (src/economy/responsible.js)
 *
 * Kurallar:
 * - Varsayılan limit YOKTUR; şans oyununu engelleyen tek genel kural İFLAS'tır
 *   (cüzdan bakiyesi seçilen oyunun en düşük bahsinden azsa: BANKRUPT).
 * - Bahis tavanı cüzdan bakiyesidir ("parası kadar oynasın").
 * - Üye isterse /pi limit ile isteğe bağlı günlük net kayıp limiti koyabilir ve
 *   gecikmesiz (0 saat) anında kaldırabilir (SELF_LIMIT_ENABLED = true iken).
 * - İsteğe bağlı rol kapısı (GAMES_REQUIRE_ROLE_ID; varsayılan null: kapalı).
 * - Portföy bakiyeyi etkilemez; iflas eden üye günlük maaş (/pi gunluk), yardım paketi (/pi yardim)
 *   veya portföyünü satarak tekrar oynayabilir.
 */

const economyConfig = require('../../config/economy.config');
const { parseAmount, toBigIntStrict, toAmountString, formatNumber } = require('./money');
const { getIstanbulDay, getNextIstanbulMidnightMs } = require('./time');
const { createEmptyBucket } = require('./pnl');

/**
 * İflas mesajını TR/EN olarak döndürür.
 */
function formatBankruptMessage(minBet = 10, lang = 'tr') {
  const minText = formatNumber(minBet, lang);
  if (lang === 'en') {
    return `💸 You are bankrupt: you need at least ${minText} Pi to play. Claim your daily reward (/pi daily), check the help package (/pi help-package), or sell your portfolio.`;
  }
  return `💸 İflas ettin: oynamak için en az ${minText} Pi gerekir. Günlük maaşını (/pi gunluk) al, yardım paketine bak (/pi yardim) veya portföyünü sat.`;
}

/**
 * Hesabın bugünkü (Europe/Istanbul) şans oyunları net kayıp durumunu ve isteğe bağlı kendi limitini döndürür.
 * Varsayılan limit YOKTUR (selfLimitAmount === null).
 */
function getLossStatus(account, { now = Date.now(), config = economyConfig } = {}) {
  const today = getIstanbulDay(now, config.TIMEZONE);
  const bucket = account?.dailyPnl?.[today] || createEmptyBucket();

  // Gün içinde (oyun kazancı − bahisler); negatifse net kayıp vardır
  const netToday = toBigIntStrict(bucket.games, { allowZero: true, allowNegative: true });
  const netLossToday = netToday < 0n ? -netToday : 0n;

  const selfLimitEnabled = config.SELF_LIMIT_ENABLED !== false;
  const rawSelf = account?.selfLimit?.amount;
  const selfLimitAmount =
    selfLimitEnabled && rawSelf !== null && rawSelf !== undefined
      ? toBigIntStrict(rawSelf, { allowZero: false, allowNegative: false })
      : null;

  const remainingLossBudget =
    selfLimitAmount !== null
      ? selfLimitAmount > netLossToday
        ? selfLimitAmount - netLossToday
        : 0n
      : null;

  const limitReached = selfLimitAmount !== null && netLossToday >= selfLimitAmount;

  return {
    day: today,
    selfLimitEnabled,
    selfLimitAmount,
    netToday,
    netLossToday,
    remainingLossBudget,
    limitReached,
    resetsAt: getNextIstanbulMidnightMs(now, config.TIMEZONE),
  };
}

/**
 * Kullanıcının isteğe bağlı günlük net kayıp limitini günceller veya ANINDA kaldırır.
 * - Gecikme YOKTUR (artırma, azaltma ve kaldırma anında geçerlidir).
 * - SELF_LIMIT_ENABLED === false ise özellik tamamen kapalıdır.
 */
function updateSelfLimit(
  account,
  { rawLimit = undefined, removeLimit = false, now = Date.now(), config = economyConfig } = {}
) {
  if (config.SELF_LIMIT_ENABLED === false) {
    return {
      ok: false,
      code: 'SELF_LIMIT_DISABLED',
      error: 'İsteğe bağlı kendi limit özelliği şu an kapalıdır.',
    };
  }

  const limitsCfg = config.GAME_LIMITS || {};
  const minLimit = BigInt(limitsCfg.MIN_SELF_LIMIT || 100);
  const maxLimit = BigInt(limitsCfg.MAX_SELF_LIMIT || 100_000_000);

  if (!account.selfLimit) {
    account.selfLimit = { amount: null, userSet: false };
  }

  // Kaldırma (ANINDA etkili)
  if (removeLimit || rawLimit === null) {
    account.selfLimit = { amount: null, userSet: false };
    account.updatedAt = now;
    return {
      ok: true,
      mode: 'removed',
      selfLimitAmount: null,
    };
  }

  const targetLimit = parseAmount(rawLimit, { allowZero: false, allowNegative: false });
  if (targetLimit === null || targetLimit < minLimit || targetLimit > maxLimit) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      error: `Günlük kendi kayıp limiti ${minLimit} ile ${maxLimit} arasında tam sayı olmalıdır.`,
      minLimit: toAmountString(minLimit),
      maxLimit: toAmountString(maxLimit),
    };
  }

  account.selfLimit = { amount: targetLimit, userSet: true };
  account.updatedAt = now;

  return {
    ok: true,
    mode: 'set',
    selfLimitAmount: targetLimit,
  };
}

/**
 * Üyenin şans oyunlarını oynayıp oynayamayacağını denetler:
 * 1) Yazma kilidi / uygunluk / dondurulmuş hesap (ACCOUNT_FROZEN)
 * 2) İsteğe bağlı rol kapısı (GAMES_REQUIRE_ROLE_ID; varsayılan null: kapalı -> ROLE_REQUIRED)
 * 3) İsteğe bağlı kullanıcı kendi limiti (SELF_LIMIT_ENABLED ve kullanıcı koyduysa -> SELF_LIMIT_REACHED)
 * 4) İflas kontrolü (cüzdan < minBet -> BANKRUPT)
 * 5) Yetersiz bakiye (bet > cüzdan -> INSUFFICIENT_FUNDS)
 */
function evaluateCanPlayGames({
  account,
  eligibility,
  member = null,
  betAmount = null,
  minBet = null,
  writeLocked = false,
  now = Date.now(),
  config = economyConfig,
}) {
  if (writeLocked) {
    return { ok: false, reason: 'ECONOMY_WRITE_LOCKED' };
  }
  if (!eligibility || !eligibility.eligible) {
    return { ok: false, reason: eligibility?.code || 'ACCOUNT_NOT_ELIGIBLE' };
  }
  if (!account || account.status === 'deleted') {
    return { ok: false, reason: 'ACCOUNT_NOT_ELIGIBLE' };
  }
  if (account.status === 'frozen') {
    return { ok: false, reason: 'ACCOUNT_FROZEN' };
  }

  // Rol kapısı (GAMES_REQUIRE_ROLE_ID doluysa yalnızca o role sahip üyeler oynayabilir)
  const reqRoleId = config.GAME_LIMITS?.GAMES_REQUIRE_ROLE_ID || null;
  if (reqRoleId) {
    const hasRole = Boolean(member?.roles?.cache?.has?.(String(reqRoleId)));
    if (!hasRole) {
      return {
        ok: false,
        reason: 'ROLE_REQUIRED',
        requiredRoleId: String(reqRoleId),
      };
    }
  }

  // İsteğe bağlı kullanıcı kendi limiti (yalnızca kullanıcı açıkça koyduysa geçerlidir)
  const lossStatus = getLossStatus(account, { now, config });
  if (lossStatus.limitReached) {
    return {
      ok: false,
      reason: 'SELF_LIMIT_REACHED',
      lossStatus,
    };
  }

  // İflas kontrolü (cüzdan < seçili oyunun en düşük bahsi)
  const generalMin = BigInt(config.GAME_LIMITS?.GENERAL_MIN_BET || 10);
  const effectiveMin =
    minBet !== null && minBet !== undefined
      ? toBigIntStrict(minBet, { allowZero: true, allowNegative: false })
      : generalMin;

  if (effectiveMin > 0n && account.balance < effectiveMin) {
    return {
      ok: false,
      reason: 'BANKRUPT',
      minBet: effectiveMin,
      balance: account.balance,
    };
  }

  // İstenen bahis cüzdandan büyükse yetersiz bakiye (üst sınır cüzdanın kendisidir)
  if (betAmount !== null && betAmount !== undefined) {
    const parsedBet = parseAmount(betAmount, { allowZero: false, allowNegative: false });
    if (parsedBet === null) {
      return { ok: false, reason: 'INVALID_AMOUNT' };
    }
    if (parsedBet > account.balance) {
      return {
        ok: false,
        reason: 'INSUFFICIENT_FUNDS',
        balance: account.balance,
        required: parsedBet,
      };
    }
  }

  return {
    ok: true,
    reason: null,
    lossStatus,
    bankrupt: account.balance < generalMin,
    minBet: effectiveMin,
  };
}

/**
 * İsteğe bağlı kendi limit durumunu JSON-uyumlu biçimde döndürür (/pi bakiye ve GET /api/economy/me).
 */
function serializeSelfLimitStatus(account, { now = Date.now(), config = economyConfig } = {}) {
  const loss = getLossStatus(account, { now, config });
  return {
    enabled: loss.selfLimitEnabled,
    amount: loss.selfLimitAmount !== null ? toAmountString(loss.selfLimitAmount) : null,
    usedToday: toAmountString(loss.netLossToday),
    remainingBudget: loss.remainingLossBudget !== null ? toAmountString(loss.remainingLossBudget) : null,
    limitReached: loss.limitReached,
    resetsAt: loss.resetsAt,
  };
}

module.exports = {
  formatBankruptMessage,
  getLossStatus,
  updateSelfLimit,
  evaluateCanPlayGames,
  serializeSelfLimitStatus,
};
