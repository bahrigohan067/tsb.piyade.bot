/**
 * Pi_COİN Sorumlu Oyun Altyapısı (src/economy/responsible.js)
 *
 * 3. parçadaki şans oyunları bu modüldeki canPlayGames, recordGameResult ve getLossStatus
 * fonksiyonlarını doğrudan çağırarak tüm sınırları zorlar:
 * - Günlük net kayıp limiti (azaltma anında, artırma LIMIT_INCREASE_DELAY_HOURS = 24 saat gecikmeli)
 * - Geri alınamaz mola (1 sa / 24 sa / 7 gün / 30 gün; yalnızca süre dolunca biter)
 * - Oturum hatırlatma (SESSION_GAP_MIN içinde ardışık oyunlarda SESSION_REMINDER_MIN dk sonra tek seferlik)
 * - İsteğe bağlı rol kapısı (GAMES_REQUIRE_ROLE_ID doluysa yalnızca o role sahip üyeler)
 * - Yeni üye bahis üst sınırı (NEW_MEMBER_MAX_BET)
 *
 * NOT: Mola ve kayıp limiti YALNIZCA şans oyunlarını kilitler; borsa ve cüzdan serbesttir.
 */

const economyConfig = require('../../config/economy.config');
const { parseAmount, toBigIntStrict, toAmountString } = require('./money');
const { getIstanbulDay, getNextIstanbulMidnightMs } = require('./time');
const { createEmptyBucket } = require('./pnl');

/**
 * Bekleyen bir limit artırma isteğinin zamanı dolduysa otomatik olarak yürürlüğe sokar.
 */
function reconcilePendingLimit(account, now = Date.now()) {
  if (!account?.responsible) return false;
  const pending = account.responsible.pendingLimitIncrease;
  if (!pending) return false;
  if (now >= Number(pending.effectiveAt)) {
    account.responsible.dailyLossLimit = toBigIntStrict(pending.amount, {
      allowZero: false,
      allowNegative: false,
    });
    account.responsible.pendingLimitIncrease = null;
    account.updatedAt = now;
    return true;
  }
  return false;
}

/**
 * Hesabın bugünkü (Europe/Istanbul) şans oyunları net kayıp durumunu döndürür.
 */
function getLossStatus(account, { now = Date.now(), config = economyConfig } = {}) {
  reconcilePendingLimit(account, now);

  const today = getIstanbulDay(now, config.TIMEZONE);
  const bucket = account?.dailyPnl?.[today] || createEmptyBucket();

  // Gün içinde (oyun kazancı − bahisler); negatifse net kayıp vardır
  const netToday = toBigIntStrict(bucket.games, { allowZero: true, allowNegative: true });
  const netLossToday = netToday < 0n ? -netToday : 0n;

  const dailyLossLimit = account?.responsible?.dailyLossLimit
    ? toBigIntStrict(account.responsible.dailyLossLimit, { allowZero: false, allowNegative: false })
    : BigInt(config.RESPONSIBLE.DEFAULT_DAILY_LOSS_LIMIT);

  const remainingLossBudget = dailyLossLimit > netLossToday ? dailyLossLimit - netLossToday : 0n;
  const limitReached = netLossToday >= dailyLossLimit;

  const pending = account?.responsible?.pendingLimitIncrease
    ? {
        amount: toBigIntStrict(account.responsible.pendingLimitIncrease.amount, {
          allowZero: false,
          allowNegative: false,
        }),
        requestedAt: Number(account.responsible.pendingLimitIncrease.requestedAt),
        effectiveAt: Number(account.responsible.pendingLimitIncrease.effectiveAt),
      }
    : null;

  return {
    day: today,
    dailyLossLimit,
    pendingLimitIncrease: pending,
    netToday,
    netLossToday,
    remainingLossBudget,
    limitReached,
    resetsAt: getNextIstanbulMidnightMs(now, config.TIMEZONE),
  };
}

/**
 * Günlük kayıp limitini günceller:
 * - Azaltma: ANINDA etkili (bekleyen artırma varsa iptal edilir).
 * - Artırma: LIMIT_INCREASE_DELAY_HOURS (24 saat) gecikmeli olarak sıraya alınır.
 */
function updateDailyLossLimit(account, { rawLimit = null, resetToDefault = false, now = Date.now(), config = economyConfig } = {}) {
  reconcilePendingLimit(account, now);

  const defaultLimit = BigInt(config.RESPONSIBLE.DEFAULT_DAILY_LOSS_LIMIT);
  const minLimit = BigInt(config.RESPONSIBLE.MIN_DAILY_LOSS_LIMIT || 100);
  const maxLimit = BigInt(config.RESPONSIBLE.MAX_DAILY_LOSS_LIMIT || 1_000_000);

  let targetLimit;
  if (resetToDefault) {
    targetLimit = defaultLimit;
  } else {
    targetLimit = parseAmount(rawLimit, { allowZero: false, allowNegative: false });
    if (targetLimit === null || targetLimit < minLimit || targetLimit > maxLimit) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        error: `Günlük kayıp limiti ${minLimit} ile ${maxLimit} arasında tam sayı olmalıdır.`,
        minLimit: toAmountString(minLimit),
        maxLimit: toAmountString(maxLimit),
      };
    }
  }

  const currentLimit = toBigIntStrict(account.responsible.dailyLossLimit, {
    allowZero: false,
    allowNegative: false,
  });

  // Değişiklik yoksa bekleyen artırmayı iptal et ve güncel durumu dön
  if (targetLimit === currentLimit) {
    account.responsible.pendingLimitIncrease = null;
    account.updatedAt = now;
    return {
      ok: true,
      mode: 'unchanged',
      dailyLossLimit: currentLimit,
      pendingLimitIncrease: null,
    };
  }

  // AZALTMA -> anında etkili
  if (targetLimit < currentLimit) {
    account.responsible.dailyLossLimit = targetLimit;
    account.responsible.pendingLimitIncrease = null;
    account.updatedAt = now;
    return {
      ok: true,
      mode: 'immediate_decrease',
      dailyLossLimit: targetLimit,
      pendingLimitIncrease: null,
    };
  }

  // ARTIRMA -> 24 saat gecikmeli
  const delayMs = Number(config.RESPONSIBLE.LIMIT_INCREASE_DELAY_HOURS || 24) * 3600 * 1000;
  const effectiveAt = now + delayMs;
  account.responsible.pendingLimitIncrease = {
    amount: targetLimit,
    requestedAt: now,
    effectiveAt,
  };
  account.updatedAt = now;

  return {
    ok: true,
    mode: 'delayed_increase',
    dailyLossLimit: currentLimit,
    pendingLimitIncrease: {
      amount: targetLimit,
      requestedAt: now,
      effectiveAt,
    },
  };
}

/**
 * Şans oyunları molasını başlatır (GERİ ALINAMAZ, kısaltılamaz).
 * Saat değeri BREAK_OPTIONS_HOURS ([1, 24, 168, 720]) içinde olmalıdır.
 */
function startResponsibleBreak(account, { hours, now = Date.now(), config = economyConfig } = {}) {
  const numHours = Number(hours);
  const allowed = Array.isArray(config.RESPONSIBLE.BREAK_OPTIONS_HOURS)
    ? config.RESPONSIBLE.BREAK_OPTIONS_HOURS
    : [1, 24, 168, 720];

  if (!Number.isInteger(numHours) || !allowed.includes(numHours)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      error: `Geçersiz mola süresi. İzinli saatler: ${allowed.join(', ')}.`,
      allowedHours: allowed,
    };
  }

  const candidateUntil = now + numHours * 3600 * 1000;
  const existingUntil = Number(account.responsible.breakUntil) || 0;

  // Zaten daha uzun bir aktif mola varsa kısaltmaya kesinlikle izin verme!
  if (existingUntil > now && candidateUntil <= existingUntil) {
    return {
      ok: false,
      code: 'ON_BREAK',
      error: 'Aktif molan kısaltılamaz veya erken sonlandırılamaz.',
      breakUntil: existingUntil,
    };
  }

  account.responsible.breakUntil = candidateUntil;
  account.updatedAt = now;

  return {
    ok: true,
    hours: numHours,
    breakUntil: candidateUntil,
  };
}

/**
 * Üyenin şans oyunlarını oynayıp oynayamayacağını denetler.
 * 3. parçadaki tüm oyunlar bahis kabul etmeden önce bu fonksiyonu çağırır.
 */
function evaluateCanPlayGames({
  account,
  eligibility,
  member = null,
  betAmount = null,
  isNewMember = false,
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
  const reqRoleId = config.RESPONSIBLE.GAMES_REQUIRE_ROLE_ID;
  if (reqRoleId) {
    const hasRole = Boolean(member?.roles?.cache?.has?.(String(reqRoleId)));
    if (!hasRole) {
      return {
        ok: false,
        reason: 'GAMES_ROLE_REQUIRED',
        requiredRoleId: String(reqRoleId),
      };
    }
  }

  // Aktif mola denetimi
  const breakUntil = Number(account.responsible?.breakUntil) || 0;
  if (breakUntil > now) {
    return {
      ok: false,
      reason: 'ON_BREAK',
      breakUntil,
    };
  }

  // Günlük net kayıp limiti denetimi
  const lossStatus = getLossStatus(account, { now, config });
  if (lossStatus.limitReached) {
    return {
      ok: false,
      reason: 'LOSS_LIMIT_REACHED',
      lossStatus,
    };
  }

  // Yeni üye bahis üst sınırı denetimi
  const newMemberMaxBet = BigInt(config.RESPONSIBLE.NEW_MEMBER_MAX_BET || 100);
  if (isNewMember && betAmount !== null && betAmount !== undefined) {
    const parsedBet = parseAmount(betAmount, { allowZero: false, allowNegative: false });
    if (parsedBet === null) {
      return { ok: false, reason: 'INVALID_AMOUNT' };
    }
    if (parsedBet > newMemberMaxBet) {
      return {
        ok: false,
        reason: 'NEW_MEMBER_MAX_BET',
        maxBet: newMemberMaxBet,
      };
    }
  }

  return {
    ok: true,
    reason: null,
    lossStatus,
    isNewMember,
    maxBet: isNewMember ? newMemberMaxBet : null,
  };
}

/**
 * Oyun oturumu süresini günceller ve 45 dk kesintisiz oyun sonunda tek seferlik hatırlatma döner.
 * Ardışık iki oyun arasında SESSION_GAP_MIN (10 dk)'den kısa boşluk varsa aynı oturum sürer.
 */
function trackGameSession(account, { now = Date.now(), config = economyConfig } = {}) {
  const gapMs = Number(config.RESPONSIBLE.SESSION_GAP_MIN || 10) * 60 * 1000;
  const reminderMs = Number(config.RESPONSIBLE.SESSION_REMINDER_MIN || 45) * 60 * 1000;

  if (!account.responsible.session) {
    account.responsible.session = {
      startedAt: null,
      lastPlayAt: null,
      remindedInSession: false,
    };
  }

  const sess = account.responsible.session;
  if (!sess.lastPlayAt || !sess.startedAt || now - sess.lastPlayAt >= gapMs) {
    sess.startedAt = now;
    sess.lastPlayAt = now;
    sess.remindedInSession = false;
  } else {
    sess.lastPlayAt = now;
  }

  const elapsedMs = Math.max(0, now - sess.startedAt);
  const sessionMinutes = Math.floor(elapsedMs / 60000);
  let shouldRemind = false;

  if (!sess.remindedInSession && elapsedMs >= reminderMs) {
    sess.remindedInSession = true;
    shouldRemind = true;
  }

  account.updatedAt = now;

  return {
    sessionReminder: shouldRemind,
    sessionMinutes,
    sessionStartedAt: sess.startedAt,
  };
}

/**
 * Sorumlu oyun özetini JSON-uyumlu biçimde döndürür (/pi bakiye ve GET /api/economy/me için).
 */
function serializeResponsibleStatus(account, { now = Date.now(), config = economyConfig } = {}) {
  const loss = getLossStatus(account, { now, config });
  const breakUntil = Number(account?.responsible?.breakUntil) || 0;
  const onBreak = breakUntil > now;

  return {
    dailyLossLimit: toAmountString(loss.dailyLossLimit),
    pendingLimitIncrease: loss.pendingLimitIncrease
      ? {
          amount: toAmountString(loss.pendingLimitIncrease.amount),
          requestedAt: loss.pendingLimitIncrease.requestedAt,
          effectiveAt: loss.pendingLimitIncrease.effectiveAt,
        }
      : null,
    netGameToday: toAmountString(loss.netToday),
    netLossToday: toAmountString(loss.netLossToday),
    remainingLossBudget: toAmountString(loss.remainingLossBudget),
    limitReached: loss.limitReached,
    resetsAt: loss.resetsAt,
    onBreak,
    breakUntil: onBreak ? breakUntil : null,
  };
}

module.exports = {
  reconcilePendingLimit,
  getLossStatus,
  updateDailyLossLimit,
  startResponsibleBreak,
  evaluateCanPlayGames,
  trackGameSession,
  serializeResponsibleStatus,
};
