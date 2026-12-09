/**
 * Pi_COİN Ekonomi Çekirdek REST API Rotaları (src/api/routes/economy.js)
 *
 * Erişim Politikası:
 * - YALNIZCA site-service aktörü (Bearer + X-Actor-Type: site-service + X-Actor-Id: site).
 *   Diğer aktör türlerine (discord, site-guest) 403 ACTOR_NOT_ALLOWED döner.
 * - Hesap bazlı uçlarda X-Acting-Account: d:<discordId> | g:<memberId> zorunludur.
 * - Tüm yazan (POST) uçlar Idempotency-Key başlığı ister (24 saat saklanır).
 * - Hız sınırı (hesap başına): yazanlar dakikada 30, okuyanlar dakikada 120.
 * - Gerçek paraya/Robux'a/dış varlığa çevirme, satın alma veya çekme ucu KESİNLİKLE YOKTUR.
 */

const express = require('express');
const crypto = require('crypto');

const rootConfig = require('../../../config');
const economyConfig = require('../../../config/economy.config');
const marketConfig = require('../../../config/market.config');
const gamesEcoConfig = require('../../../config/games.economy.config');
const robloxService = require('../../services/roblox');
const {
  normalizeTurkishSearch,
  compareSortKeyAndId,
  encodeCursor,
  decodeCursor,
  resolveDiscordAvatarUrl,
  extractRobloxFromRegistration,
  ensureGuildMembersWarm,
} = require('./directory');
const { ACTOR_TYPES, requireActorTypes } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimiter');
const { economyService: defaultEconomyService, parseAcct } = require('../../economy');
const { marketService: defaultMarketService } = require('../../economy/market');
const { gamesService: defaultGamesService } = require('../../economy/games');

// Testlerde izole ekonomi, borsa ve şans oyunları servisi enjekte edebilmek için yönlendirilebilir referanslar
let activeEconomyService = defaultEconomyService;
let activeMarketService = defaultMarketService;
let activeGamesService = defaultGamesService;

function setEconomyServiceForApi(service) {
  activeEconomyService = service || defaultEconomyService;
}

function setMarketServiceForApi(service) {
  activeMarketService = service || defaultMarketService;
}

function setGamesServiceForApi(service) {
  activeGamesService = service || defaultGamesService;
}

// Hız sınırları (hesap başına: yazan 30/dk, okuyan 120/dk)
const writeEconomyLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: economyConfig.API_RATE_LIMITS.WRITE_PER_MIN || 30,
  code: 'RATE_LIMITED',
  message: 'Çok fazla ekonomi yazma isteği gönderildi. Lütfen kısa süre sonra tekrar deneyin.',
  keyGenerator: (req) => {
    const acct = String(req.headers['x-acting-account'] || req.params?.acct || 'global').trim();
    return `eco:write:${acct}`;
  },
});

const readEconomyLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: economyConfig.API_RATE_LIMITS.READ_PER_MIN || 120,
  code: 'RATE_LIMITED',
  message: 'Çok fazla ekonomi okuma isteği gönderildi. Lütfen kısa süre sonra tekrar deneyin.',
  keyGenerator: (req) => {
    const acct = String(req.headers['x-acting-account'] || 'public').trim();
    return `eco:read:${acct}`;
  },
});

// Aynı anda gelen çakışan Idempotency-Key tespiti ve gövde parmak izi doğrulaması
const inFlightKeys = new Set();
const keyFingerprints = new Map(); // idempotencyKey -> { fp, expiresAt }

// Ekonomi kişi rehberi 30 saniyelik bellek önbelleği (guildId -> { entries, expiresAt })
const ECO_DIR_CACHE_TTL_MS = 30 * 1000;
const ECO_DIR_MAX_LOOKUP = 50;
const ECO_DIR_MAX_LIMIT = 50;
const ECO_DIR_DEFAULT_LIMIT = 30;
const ecoDirectoryCache = new Map();

function clearEconomyDirectoryCache(guildId = null) {
  if (guildId) {
    ecoDirectoryCache.delete(String(guildId));
  } else {
    ecoDirectoryCache.clear();
  }
}

function isMemberEconomyEligible(member, ecoService) {
  if (!member || member.user?.bot) return false;
  const registered =
    typeof rootConfig.isRegisteredMember === 'function'
      ? rootConfig.isRegisteredMember(member)
      : Boolean(member.roles?.cache?.has?.(rootConfig.ROLES?.REGISTERED_CHECK));
  if (!registered) return false;

  const suspendedRole = rootConfig.ROLES?.SUSPENDED;
  if (suspendedRole && member.roles?.cache?.has?.(suspendedRole)) return false;

  const bannedRole = rootConfig.ROLES?.BANNED;
  if (bannedRole && member.roles?.cache?.has?.(bannedRole)) return false;

  const acct = `d:${String(member.id)}`;
  const acc = ecoService?.store?.getAccount?.(acct);
  if (acc && (acc.status === 'frozen' || acc.status === 'deleted')) return false;

  return true;
}

async function getEconomyDirectorySnapshot(guild, ecoService, now = Date.now()) {
  const gid = String(guild.id || 'default');
  const cached = ecoDirectoryCache.get(gid);
  if (cached && cached.expiresAt > now) {
    return cached.entries;
  }

  await ensureGuildMembersWarm(guild, now);
  ecoService.init();

  const regByDiscordId = new Map();
  const dbRef = ecoService.db;
  const allRegs = typeof dbRef?.getAllRegistrations === 'function' ? dbRef.getAllRegistrations() : [];
  for (const reg of allRegs) {
    if (reg && reg.discordId) {
      regByDiscordId.set(String(reg.discordId), reg);
    }
  }

  const entries = [];
  for (const member of guild.members.cache.values()) {
    if (!isMemberEconomyEligible(member, ecoService)) continue;
    const id = String(member.id);
    const displayName =
      String(member.displayName || member.user?.globalName || member.user?.username || id).trim() || id;
    const reg = regByDiscordId.get(id) || null;
    const { robloxId, robloxUsername } = extractRobloxFromRegistration(reg);
    entries.push({
      id,
      acct: `d:${id}`,
      displayName,
      discordAvatarUrl: resolveDiscordAvatarUrl(member),
      robloxId,
      _sortKey: normalizeTurkishSearch(displayName),
      _robloxNorm: robloxUsername ? normalizeTurkishSearch(robloxUsername) : '',
    });
  }

  entries.sort((a, b) => compareSortKeyAndId(a._sortKey, a.id, b._sortKey, b.id));
  ecoDirectoryCache.set(gid, { entries, expiresAt: now + ECO_DIR_CACHE_TTL_MS });
  return entries;
}

function resetEconomyApiState() {
  if (typeof writeEconomyLimiter.reset === 'function') writeEconomyLimiter.reset();
  if (typeof readEconomyLimiter.reset === 'function') readEconomyLimiter.reset();
  inFlightKeys.clear();
  keyFingerprints.clear();
  ecoDirectoryCache.clear();
}

/**
 * Ekonomi hata kodlarını uygun HTTP durum koduna eşler.
 */
function mapErrorCodeToHttpStatus(code) {
  switch (code) {
    case 'ACCOUNT_NOT_ELIGIBLE':
    case 'ACCOUNT_FROZEN':
    case 'NEW_MEMBER':
    case 'ROLE_REQUIRED':
    case 'SELF_LIMIT_DISABLED':
    case 'NOT_YOUR_TURN':
      return 403;
    case 'BANKRUPT':
    case 'SELF_LIMIT_REACHED':
    case 'INSUFFICIENT_FUNDS':
    case 'OPPONENT_INSUFFICIENT_FUNDS':
    case 'LIMIT_REACHED':
    case 'DUPLICATE_REQUEST':
    case 'GAME_ACTIVE':
    case 'WRONG_PLATFORM':
    case 'SESSION_EXPIRED':
    case 'OFFER_EXPIRED':
      return 409;
    case 'COOLDOWN':
    case 'RATE_LIMITED':
      return 429;
    case 'NOT_FOUND':
      return 404;
    case 'ECONOMY_WRITE_LOCKED':
    case 'MARKET_HALTED':
    case 'GAME_DISABLED':
      return 503;
    case 'BET_TOO_LOW':
    case 'NO_TILES_REVEALED':
    case 'TILE_ALREADY_REVEALED':
    case 'INVALID_ACTION':
    case 'UNKNOWN_GAME':
    case 'INVALID_AMOUNT':
    case 'VALIDATION_ERROR':
    default:
      return 400;
  }
}

/**
 * Zorunlu sanal oyun parası uyarısını şans oyunları API yanıtlarına ekler.
 */
function withGameDisclaimer(payload, lang = 'tr') {
  return {
    ...withDisclaimer(payload, lang),
    gameDisclaimer: lang === 'en' ? gamesEcoConfig.DISCLAIMERS.EN : gamesEcoConfig.DISCLAIMERS.TR,
    gameDisclaimers: {
      tr: gamesEcoConfig.DISCLAIMERS.TR,
      en: gamesEcoConfig.DISCLAIMERS.EN,
    },
  };
}

/**
 * Zorunlu kurgusal oyun piyasası uyarısını borsa API yanıtlarına ekler (İlke 1).
 */
function withMarketDisclaimer(payload, lang = 'tr') {
  return {
    ...withDisclaimer(payload, lang),
    marketDisclaimer: lang === 'en' ? marketConfig.DISCLAIMERS.EN : marketConfig.DISCLAIMERS.TR,
    marketDisclaimers: {
      tr: marketConfig.DISCLAIMERS.TR,
      en: marketConfig.DISCLAIMERS.EN,
    },
  };
}

/**
 * Zorunlu sanal oyun parası bildirimini tüm API başarı yanıtlarına ekler (İlke 1).
 */
function withDisclaimer(payload, lang = 'tr') {
  return {
    ...payload,
    currency: {
      name: economyConfig.CURRENCY.NAME,
      short: economyConfig.CURRENCY.SHORT,
      emoji: economyConfig.CURRENCY.EMOJI,
    },
    disclaimer: lang === 'en' ? economyConfig.DISCLAIMERS.EN : economyConfig.DISCLAIMERS.TR,
    disclaimers: {
      tr: economyConfig.DISCLAIMERS.TR,
      en: economyConfig.DISCLAIMERS.EN,
    },
  };
}

/**
 * X-Acting-Account başlığını (d:<id> | g:<memberId>) doğrulayan middleware.
 */
function requireActingAccount(req, res, next) {
  const raw = typeof req.headers['x-acting-account'] === 'string' ? req.headers['x-acting-account'].trim() : '';
  const parsed = parseAcct(raw);
  if (!parsed) {
    return res.status(400).json({
      error: 'Geçerli bir "X-Acting-Account" başlığı zorunludur (d:<id> veya g:<memberId>).',
      code: 'VALIDATION_ERROR',
    });
  }
  req.actingAcct = parsed.acct;
  req.actingParsed = parsed;
  return next();
}

/**
 * Yazan istekler için Idempotency-Key başlığını zorunlu kılar ve eşzamanlı/farklı gövde çakışmalarını yakalar.
 */
function requireIdempotencyKey(req, res, next) {
  const rawKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
  if (!rawKey || rawKey.length > 128) {
    return res.status(400).json({
      error: 'Tüm yazan ekonomi isteklerinde geçerli bir "Idempotency-Key" başlığı zorunludur.',
      code: 'VALIDATION_ERROR',
    });
  }

  const scopedKey = `api:${req.actingAcct || req.params?.acct || 'sys'}:${rawKey}`;
  const fp = crypto
    .createHash('sha256')
    .update(`${req.method}:${req.path}:${JSON.stringify(req.body || {})}`)
    .digest('hex');

  const now = Date.now();
  const prevFp = keyFingerprints.get(scopedKey);
  if (prevFp && prevFp.expiresAt > now && prevFp.fp !== fp) {
    return res.status(409).json({
      error: 'Aynı Idempotency-Key farklı bir istek içeriğiyle tekrar kullanılamaz.',
      code: 'DUPLICATE_REQUEST',
    });
  }

  if (inFlightKeys.has(scopedKey)) {
    return res.status(409).json({
      error: 'Bu Idempotency-Key ile eşzamanlı bir istek halen işleniyor.',
      code: 'DUPLICATE_REQUEST',
    });
  }

  inFlightKeys.add(scopedKey);
  keyFingerprints.set(scopedKey, { fp, expiresAt: now + 24 * 3600 * 1000 });
  req.idempotencyKey = scopedKey;

  const cleanup = () => {
    inFlightKeys.delete(scopedKey);
  };
  res.on('finish', cleanup);
  res.on('close', cleanup);

  return next();
}

const router = express.Router();

// Tüm /api/economy uçları YALNIZCA site-service aktörüne açıktır (diğerleri -> 403 ACTOR_NOT_ALLOWED)
router.use(requireActorTypes([ACTOR_TYPES.SITE_SERVICE]));

/**
 * GET /api/economy/me
 * Cüzdan, net servet, kâr/zarar pencereleri, seri, nextDaily, bankrupt, minBet, selfLimit, gizlilik.
 */
router.get('/me', requireActingAccount, readEconomyLimiter, async (req, res) => {
  try {
    const lang = req.query?.lang === 'en' ? 'en' : 'tr';
    const summary = await activeEconomyService.getBalanceSummary({
      acct: req.actingAcct,
      guild: req.guild,
    });
    if (!summary.ok) {
      return res.status(mapErrorCodeToHttpStatus(summary.code)).json({
        error: summary.error || 'Hesap özeti okunamadı.',
        code: summary.code || 'VALIDATION_ERROR',
      });
    }
    const { pnlRaw, ...cleanSummary } = summary;
    void pnlRaw;
    return res.json(withDisclaimer(cleanSummary, lang));
  } catch {
    return res.status(500).json({ error: 'Ekonomi özeti okunurken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/daily
 */
router.post('/daily', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeEconomyService.claimDaily({
      acct: req.actingAcct,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Günlük ödül alınamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.nextDailyAt ? { nextDailyAt: result.nextDailyAt } : {}),
      });
    }
    return res.json(withDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Günlük ödül işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/help
 */
router.post('/help', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeEconomyService.claimHelpPackage({
      acct: req.actingAcct,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Yardım paketi alınamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.nextAvailableAt ? { nextAvailableAt: result.nextAvailableAt } : {}),
      });
    }
    return res.json(withDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Yardım paketi işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/transfer  { to, amount }
 */
router.post('/transfer', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const toAcct = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
    const amount = req.body?.amount;

    const result = await activeEconomyService.transfer({
      fromAcct: req.actingAcct,
      toAcct,
      amount,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });

    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Transfer tamamlanamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.nextAvailableAt ? { nextAvailableAt: result.nextAvailableAt } : {}),
      });
    }
    return res.json(withDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Transfer işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * GET /api/economy/history?cursor=&type=&category=&limit=
 */
router.get('/history', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const cursor = req.query?.cursor ? String(req.query.cursor).trim() : null;
  const type = req.query?.type ? String(req.query.type).trim() : null;
  const category = req.query?.category ? String(req.query.category).trim() : null;
  const limit = req.query?.limit ? Number(req.query.limit) : 15;

  if (cursor !== null && !/^\d+$/.test(cursor)) {
    return res.status(400).json({ error: 'Geçersiz cursor değeri.', code: 'VALIDATION_ERROR' });
  }

  const result = activeEconomyService.getHistory(req.actingAcct, {
    cursor,
    type,
    category,
    limit,
    guild: req.guild,
  });
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Geçmiş okunamadı.',
      code: result.code || 'VALIDATION_ERROR',
    });
  }
  return res.json(withDisclaimer(result, lang));
});

/**
 * GET /api/economy/directory?q=&limit=30&cursor=
 * Ekonomiye uygun (aktif, dondurulmamış, kayıtlı, Askıda/Yasaklı olmayan) Discord hesapları.
 * Çağıran hesabı (X-Acting-Account) hariç tutar; Türkçe harf toleranslı arama; alfabetik; 30 sn önbellek.
 * Yalnızca 4 alan döner: { acct, displayName, avatarUrl, badge: 'discord' }.
 */
router.get('/directory', readEconomyLimiter, async (req, res) => {
  try {
    if (!req.guild) {
      return res.status(503).json({ error: 'Discord sunucusu hazır değil.', code: 'GUILD_UNAVAILABLE' });
    }

    const rawQ = typeof req.query?.q === 'string' ? req.query.q : typeof req.query?.query === 'string' ? req.query.query : '';
    const trimmedQ = rawQ.trim();
    if (trimmedQ.length > 40) {
      return res.status(400).json({ error: 'Arama sorgusu en fazla 40 karakter olabilir.', code: 'VALIDATION_ERROR' });
    }
    const normQ = normalizeTurkishSearch(trimmedQ);

    const rawLimit = req.query?.limit !== undefined ? Number(req.query.limit) : ECO_DIR_DEFAULT_LIMIT;
    if (!Number.isFinite(rawLimit) || rawLimit < 1) {
      return res.status(400).json({ error: 'Geçersiz limit değeri.', code: 'VALIDATION_ERROR' });
    }
    const limit = Math.min(ECO_DIR_MAX_LIMIT, Math.floor(rawLimit));

    let decodedCursor = null;
    if (req.query?.cursor !== undefined && String(req.query.cursor).trim() !== '') {
      decodedCursor = decodeCursor(String(req.query.cursor));
      if (!decodedCursor) {
        return res.status(400).json({ error: 'Geçersiz cursor değeri.', code: 'VALIDATION_ERROR' });
      }
    }

    const rawActing = typeof req.headers['x-acting-account'] === 'string' ? req.headers['x-acting-account'].trim() : '';
    const callerAcct = parseAcct(rawActing)?.acct || null;

    const snapshot = await getEconomyDirectorySnapshot(req.guild, activeEconomyService);
    const filtered = snapshot.filter((entry) => {
      if (callerAcct && entry.acct === callerAcct) return false;
      // Canlı dondurulmuş/silinmiş değişimlerini önbellek dolmadan da yakala
      const acc = activeEconomyService.store.getAccount(entry.acct);
      if (acc && (acc.status === 'frozen' || acc.status === 'deleted')) return false;
      if (normQ && !entry._sortKey.includes(normQ) && !entry._robloxNorm.includes(normQ)) {
        return false;
      }
      return true;
    });

    const total = filtered.length;
    const afterCursor = decodedCursor
      ? filtered.filter((e) => compareSortKeyAndId(e._sortKey, e.id, decodedCursor.k, decodedCursor.id) > 0)
      : filtered;

    const hasMore = afterCursor.length > limit;
    const pageSlice = hasMore ? afterCursor.slice(0, limit) : afterCursor;

    const robloxIds = pageSlice.map((e) => e.robloxId).filter(Boolean);
    const avatarMap = robloxIds.length > 0 ? await robloxService.getAvatarHeadshots(robloxIds) : new Map();

    const items = pageSlice.map((e) => ({
      acct: e.acct,
      displayName: e.displayName,
      avatarUrl: (e.robloxId && avatarMap.get(e.robloxId)) || e.discordAvatarUrl || null,
      badge: 'discord',
    }));

    const nextCursor =
      hasMore && pageSlice.length > 0
        ? encodeCursor(pageSlice[pageSlice.length - 1]._sortKey, pageSlice[pageSlice.length - 1].id)
        : null;

    return res.json({ items, nextCursor, hasMore, total });
  } catch {
    return res.status(500).json({ error: 'Ekonomi kişi rehberi okunamadı.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/directory/lookup  { accts: ['d:...'] } (en çok 50)
 * İstek sırasıyla yalnızca uygun Discord hesapları için 4 alan döner: { acct, displayName, avatarUrl, badge:'discord' }.
 */
router.post('/directory/lookup', readEconomyLimiter, async (req, res) => {
  try {
    if (!req.guild) {
      return res.status(503).json({ error: 'Discord sunucusu hazır değil.', code: 'GUILD_UNAVAILABLE' });
    }
    const accts = req.body?.accts;
    if (!Array.isArray(accts) || accts.length === 0 || accts.length > ECO_DIR_MAX_LOOKUP) {
      return res.status(400).json({
        error: `accts alanı 1 ile ${ECO_DIR_MAX_LOOKUP} arası hesap kimliği içeren bir dizi olmalıdır.`,
        code: 'VALIDATION_ERROR',
      });
    }

    const snapshot = await getEconomyDirectorySnapshot(req.guild, activeEconomyService);
    const byAcct = new Map(snapshot.map((e) => [e.acct, e]));

    const seen = new Set();
    const matched = [];
    for (const raw of accts) {
      if (typeof raw !== 'string') continue;
      const parsed = parseAcct(raw);
      if (!parsed || parsed.kind !== 'discord') continue;
      if (seen.has(parsed.acct)) continue;
      seen.add(parsed.acct);
      const entry = byAcct.get(parsed.acct);
      if (!entry) continue;
      const acc = activeEconomyService.store.getAccount(entry.acct);
      if (acc && (acc.status === 'frozen' || acc.status === 'deleted')) continue;
      matched.push(entry);
    }

    const robloxIds = matched.map((e) => e.robloxId).filter(Boolean);
    const avatarMap = robloxIds.length > 0 ? await robloxService.getAvatarHeadshots(robloxIds) : new Map();

    const items = matched.map((e) => ({
      acct: e.acct,
      displayName: e.displayName,
      avatarUrl: (e.robloxId && avatarMap.get(e.robloxId)) || e.discordAvatarUrl || null,
      badge: 'discord',
    }));

    return res.json({ items });
  } catch {
    return res.status(500).json({ error: 'Ekonomi kişi sorgusu tamamlanamadı.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * GET /api/economy/leaderboard?scope=networth&period=week|month
 */
router.get('/leaderboard', readEconomyLimiter, (req, res) => {
  const scope = String(req.query?.scope || 'networth').trim().toLowerCase();
  const period = String(req.query?.period || 'week').trim().toLowerCase();
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';

  if (scope !== 'networth') {
    return res.status(400).json({
      error: 'Yalnızca net servet (scope=networth) liderlik tablosu desteklenir.',
      code: 'VALIDATION_ERROR',
    });
  }
  if (period !== 'week' && period !== 'month') {
    return res.status(400).json({
      error: 'Geçersiz period parametresi (week veya month olmalıdır).',
      code: 'VALIDATION_ERROR',
    });
  }

  const result = activeEconomyService.getLeaderboard({
    scope: 'networth',
    period,
    guild: req.guild,
    lang,
  });

  return res.json(withDisclaimer(result, lang));
});

/**
 * POST /api/economy/settings  { limit?, removeLimit?, resetLimit?, privacyHidden? }
 */
router.post('/settings', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const hasLimit = req.body && Object.prototype.hasOwnProperty.call(req.body, 'limit');
    const removeLimit = Boolean(req.body?.removeLimit || req.body?.resetLimit);
    const hasPrivacy = req.body && typeof req.body.privacyHidden === 'boolean';

    if (!hasLimit && !removeLimit && !hasPrivacy) {
      return res.status(400).json({
        error: 'En az bir ayar alanı (limit, removeLimit veya privacyHidden) gönderilmelidir.',
        code: 'VALIDATION_ERROR',
      });
    }

    const result = await activeEconomyService.updateSettings({
      acct: req.actingAcct,
      limit: hasLimit ? req.body.limit : undefined,
      removeLimit,
      privacyHidden: hasPrivacy ? req.body.privacyHidden : undefined,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });

    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Ayarlar güncellenemedi.',
        code: result.code || 'VALIDATION_ERROR',
      });
    }

    return res.json(withDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Ayarlar işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/accounts/:acct/status  { status: 'frozen'|'active'|'deleted', reason? }
 * Yalnızca site-service (Google ve Discord üye yaşam döngüsü yönetimi için).
 */
router.post('/accounts/:acct/status', writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const targetAcct = decodeURIComponent(String(req.params?.acct || '')).trim();
    const status = typeof req.body?.status === 'string' ? req.body.status.trim().toLowerCase() : '';
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : 'SITE_LIFECYCLE';

    const result = await activeEconomyService.setAccountStatus({
      acct: targetAcct,
      status,
      actorId: 'site-service',
      reason,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });

    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Hesap durumu güncellenemedi.',
        code: result.code || 'VALIDATION_ERROR',
      });
    }

    return res.json(withDisclaimer(result, 'tr'));
  } catch {
    return res.status(500).json({ error: 'Hesap durumu işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * GET /api/economy/facts/random
 */
router.get('/facts/random', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const excludeId = typeof req.query?.excludeId === 'string' ? req.query.excludeId.trim() : null;
  const fact = activeEconomyService.getRandomFactCard(lang, { excludeId });
  return res.json(withDisclaimer({ ok: true, fact }, lang));
});

// =========================================================================
// KURGUSAL BORSA UÇLARI VE SSE CANLI AKIŞ (2. PARÇA)
// =========================================================================

/**
 * GET /api/economy/markets
 * Tüm varlık listesi (kod, ad, sektör, fiyat, 24s %, son 48 sparkline noktası, durum).
 * Motorun gizli durumu (rejim, temel değer, planlı olay) ASLA dönmez.
 */
router.get('/markets', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  activeMarketService.init();
  const items = activeMarketService.engine.getPublicMarkets();
  return res.json(
    withMarketDisclaimer(
      {
        ok: true,
        paused: activeMarketService.engine.paused,
        mood: activeMarketService.engine.mood,
        items,
      },
      lang
    )
  );
});

/**
 * GET /api/economy/markets/:code
 */
router.get('/markets/:code', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  activeMarketService.init();
  const detail = activeMarketService.engine.getPublicAssetDetail(req.params.code);
  if (!detail) {
    return res.status(404).json({ error: 'Varlık bulunamadı.', code: 'NOT_FOUND' });
  }
  return res.json(withMarketDisclaimer({ ok: true, asset: detail }, lang));
});

/**
 * GET /api/economy/markets/:code/candles?tf=5m&limit=120 (en çok 500; ETag / 304 destekli)
 */
router.get('/markets/:code/candles', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  activeMarketService.init();
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!activeMarketService.engine.assets.has(code)) {
    return res.status(404).json({ error: 'Varlık bulunamadı.', code: 'NOT_FOUND' });
  }

  const tf = String(req.query?.tf || '5m').trim().toLowerCase();
  if (!marketConfig.CANDLE_TIMEFRAMES.includes(tf)) {
    return res.status(400).json({ error: 'Geçersiz zaman dilimi (1m, 5m, 15m, 1h, 1d).', code: 'VALIDATION_ERROR' });
  }

  const limit = Math.max(1, Math.min(500, Number(req.query?.limit) || 120));
  const data = activeMarketService.engine.candles.getCandles(code, { tf, limit });

  res.setHeader('ETag', data.etag);
  res.setHeader('Cache-Control', 'private, max-age=5');
  if (req.headers['if-none-match'] === data.etag) {
    return res.status(304).end();
  }

  return res.json(withMarketDisclaimer({ ok: true, ...data }, lang));
});

/**
 * POST /api/economy/markets/:code/buy  { amountPi?, pct? }
 */
router.post('/markets/:code/buy', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeMarketService.buy({
      acct: req.actingAcct,
      code: req.params.code,
      amountPi: req.body?.amountPi ?? req.body?.amount ?? null,
      pct: req.body?.pct ?? null,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Alım gerçekleştirilemedi.',
        code: result.code || 'VALIDATION_ERROR',
      });
    }
    return res.json(withMarketDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Alım işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/markets/:code/sell  { microUnits?, pct?, all? }
 */
router.post('/markets/:code/sell', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeMarketService.sell({
      acct: req.actingAcct,
      code: req.params.code,
      microUnits: req.body?.microUnits ?? null,
      pct: req.body?.pct ?? null,
      all: Boolean(req.body?.all),
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Satım gerçekleştirilemedi.',
        code: result.code || 'VALIDATION_ERROR',
      });
    }
    return res.json(withMarketDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Satım işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * GET /api/economy/portfolio
 */
router.get('/portfolio', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const result = activeMarketService.getPortfolio(req.actingAcct);
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Portföy okunamadı.',
      code: result.code || 'VALIDATION_ERROR',
    });
  }
  return res.json(withMarketDisclaimer(result, lang));
});

/**
 * GET /api/economy/orders
 */
router.get('/orders', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const result = activeMarketService.listOrders(req.actingAcct);
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Emirler okunamadı.',
      code: result.code || 'VALIDATION_ERROR',
    });
  }
  return res.json(withMarketDisclaimer(result, lang));
});

/**
 * POST /api/economy/orders  { code, type, triggerPriceMilli, amountPi?, microUnits?, all? }
 */
router.post('/orders', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeMarketService.placeOrder({
      acct: req.actingAcct,
      code: req.body?.code,
      type: req.body?.type,
      triggerPriceMilli: req.body?.triggerPriceMilli,
      amountPi: req.body?.amountPi ?? null,
      microUnits: req.body?.microUnits ?? null,
      all: Boolean(req.body?.all),
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Emir oluşturulamadı.',
        code: result.code || 'VALIDATION_ERROR',
      });
    }
    return res.status(201).json(withMarketDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Emir oluşturulurken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * DELETE /api/economy/orders/:id
 */
router.delete('/orders/:id', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const result = activeMarketService.cancelOrder({
    acct: req.actingAcct,
    orderId: req.params.id,
    idempotencyKey: req.idempotencyKey,
  });
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Emir iptal edilemedi.',
      code: result.code || 'VALIDATION_ERROR',
    });
  }
  return res.json(withMarketDisclaimer(result, lang));
});

/**
 * GET /api/economy/news?cursor=&limit=
 */
router.get('/news', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  activeMarketService.init();
  const cursor = req.query?.cursor ? String(req.query.cursor).trim() : null;
  const limit = req.query?.limit ? Number(req.query.limit) : 20;
  const result = activeMarketService.engine.news.getPublicNews({ cursor, limit });
  return res.json(withMarketDisclaimer({ ok: true, ...result }, lang));
});

/**
 * GET /api/economy/market/mood
 */
router.get('/market/mood', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  activeMarketService.init();
  return res.json(withMarketDisclaimer({ ok: true, mood: activeMarketService.engine.mood }, lang));
});

/**
 * GET /api/economy/equity?period=24h|7d|30d|90d
 */
router.get('/equity', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const period = String(req.query?.period || '7d').trim().toLowerCase();
  const result = activeMarketService.getEquityCurve(req.actingAcct, { period });
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Denge eğrisi okunamadı.',
      code: result.code || 'VALIDATION_ERROR',
    });
  }
  return res.json(withMarketDisclaimer(result, lang));
});

/**
 * GET /api/economy/stream (SSE Canlı Akış — yalnızca site-service; Last-Event-ID + 15 sn heartbeat; sıkıştırma kapalı)
 */
router.get('/stream', (req, res) => {
  activeMarketService.init();
  const initialSnapshot = {
    ts: activeMarketService.now(),
    paused: activeMarketService.engine.paused,
    mood: activeMarketService.engine.mood,
    markets: activeMarketService.engine.getPublicMarkets(),
  };
  activeMarketService.sse.attachClient(req, res, { initialSnapshot });
});

// =========================================================================
// 3. PARÇA — 9 ŞANS OYUNU REST API UÇLARI (site-service)
// =========================================================================

async function handleGetGamesCatalog(req, res) {
  try {
    const lang = req.query?.lang === 'en' ? 'en' : 'tr';
    const rawAcct = typeof req.headers['x-acting-account'] === 'string' ? req.headers['x-acting-account'].trim() : '';
    const parsed = rawAcct ? parseAcct(rawAcct) : null;
    const catalog = await activeGamesService.getGamesCatalog({
      acct: parsed?.acct || null,
      guild: req.guild,
    });
    return res.json(withGameDisclaimer(catalog, lang));
  } catch {
    return res.status(500).json({ error: 'Oyun kataloğu okunurken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
}

/**
 * GET /api/economy/games ve GET /api/economy/games/catalog
 * Katalog, ödeme tabloları, hedef RTP, betRule:'balance', minBet, payoutCap, bankrupt, selfLimit.
 */
router.get('/games', readEconomyLimiter, handleGetGamesCatalog);
router.get('/games/catalog', readEconomyLimiter, handleGetGamesCatalog);

/**
 * GET /api/economy/games/sessions/active
 */
router.get('/games/sessions/active', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const sessions = activeGamesService.getActiveSessions(req.actingAcct);
  return res.json(withGameDisclaimer({ ok: true, sessions }, lang));
});

/**
 * GET /api/economy/games/sessions/:sid/state
 * Roket için YALNIZCA başlangıç zamanı ve hız parametreleri döner (çöküş noktası ASLA sızmaz!).
 */
router.get('/games/sessions/:sid/state', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const result = activeGamesService.getSessionPublicState({
    acct: req.actingAcct,
    sessionId: req.params.sid,
  });
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Oturum durumu okunamadı.',
      code: result.code || 'SESSION_EXPIRED',
    });
  }
  return res.json(withGameDisclaimer(result, lang));
});

/**
 * GET /api/economy/games/:bucket/:turId/proof (örn. /games/rounds/:turId/proof)
 */
router.get('/games/:bucket/:turId/proof', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const result = activeGamesService.getRoundProof(req.params.turId);
  if (!result.ok) {
    return res.status(mapErrorCodeToHttpStatus(result.code)).json({
      error: result.error || 'Tur kanıtı bulunamadı.',
      code: result.code || 'NOT_FOUND',
    });
  }
  return res.json(withGameDisclaimer(result, lang));
});

/**
 * POST /api/economy/games/:id/start  { bet?, price?, options }
 */
router.post('/games/:id/start', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const rawBet = req.body?.bet !== undefined ? req.body.bet : req.body?.price;
    const result = await activeGamesService.startGame({
      acct: req.actingAcct,
      gameId: req.params.id,
      bet: rawBet,
      options: req.body?.options || {},
      platform: 'site',
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: lang === 'en' && result.errorEn ? result.errorEn : result.error || 'Oyun başlatılamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.activePlatform ? { activePlatform: result.activePlatform } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.minBet ? { minBet: result.minBet } : {}),
        ...(result.balance !== undefined ? { balance: result.balance } : {}),
        ...(result.nextAvailableAt ? { nextAvailableAt: result.nextAvailableAt } : {}),
      });
    }
    return res.json(withGameDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Oyun başlatılırken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/games/sessions/:sid/action  { type, index?, cell?, forceResolve? }
 */
router.post('/games/sessions/:sid/action', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeGamesService.performSessionAction({
      acct: req.actingAcct,
      sessionId: req.params.sid,
      type: req.body?.type,
      index: req.body?.index ?? null,
      cell: req.body?.cell,
      platform: 'site',
      forceResolveCrossPlatform: Boolean(req.body?.forceResolve),
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Oyun hamlesi işlenemedi.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.activePlatform ? { activePlatform: result.activePlatform } : {}),
      });
    }
    return res.json(withGameDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Oyun hamlesi sırasında hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * GET /api/economy/lottery
 */
router.get('/lottery', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const rawAcct = typeof req.headers['x-acting-account'] === 'string' ? req.headers['x-acting-account'].trim() : '';
  const parsed = rawAcct ? parseAcct(rawAcct) : null;
  const result = activeGamesService.getLotteryState({ acct: parsed?.acct || null });
  return res.json(withGameDisclaimer(result, lang));
});

/**
 * GET /api/economy/lottery/me
 * Kullanıcının bu haftaki bilet numaraları + son 8 haftalık kişisel çekiliş sonuçları.
 */
router.get('/lottery/me', requireActingAccount, readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const result = activeGamesService.getLotteryMe({ acct: req.actingAcct });
  return res.json(withGameDisclaimer(result, lang));
});

/**
 * POST /api/economy/lottery/tickets  { count }
 */
router.post('/lottery/tickets', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeGamesService.buyLotteryTickets({
      acct: req.actingAcct,
      count: req.body?.count,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: lang === 'en' && result.errorEn ? result.errorEn : result.error || 'Piyango bileti alınamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.minBet ? { minBet: result.minBet } : {}),
        ...(result.balance !== undefined ? { balance: result.balance } : {}),
      });
    }
    return res.status(201).json(withGameDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Piyango bileti alınırken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * GET /api/economy/duels?scope=pending
 */
router.get('/duels', readEconomyLimiter, (req, res) => {
  const lang = req.query?.lang === 'en' ? 'en' : 'tr';
  const rawAcct = typeof req.headers['x-acting-account'] === 'string' ? req.headers['x-acting-account'].trim() : '';
  const parsed = rawAcct ? parseAcct(rawAcct) : null;
  const scope = req.query?.scope ? String(req.query.scope).trim().toLowerCase() : null;
  const items = activeGamesService.listDuels({ acct: parsed?.acct || null, scope, guild: req.guild });
  return res.json(withGameDisclaimer({ ok: true, items }, lang));
});

/**
 * POST /api/economy/duels  { to, bet } veya { action: 'accept'|'decline'|'cancel', duelId }
 */
router.post('/duels', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    if (req.body?.action && req.body?.duelId) {
      const result = await activeGamesService.respondDuel({
        acct: req.actingAcct,
        duelId: req.body.duelId,
        action: req.body.action,
        platform: 'site',
        guild: req.guild,
        idempotencyKey: req.idempotencyKey,
      });
      if (!result.ok) {
        return res.status(mapErrorCodeToHttpStatus(result.code)).json({
          error: lang === 'en' && result.errorEn ? result.errorEn : result.error || 'Düello yanıtlanamadı.',
          code: result.code || 'VALIDATION_ERROR',
          ...(result.minBet ? { minBet: result.minBet } : {}),
        });
      }
      return res.json(withGameDisclaimer(result, lang));
    }

    const result = await activeGamesService.createDuel({
      challengerAcct: req.actingAcct,
      opponentAcct: req.body?.to,
      bet: req.body?.bet,
      platform: 'site',
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: lang === 'en' && result.errorEn ? result.errorEn : result.error || 'Düello oluşturulamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.minBet ? { minBet: result.minBet } : {}),
      });
    }
    return res.status(201).json(withGameDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Düello işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/duels/:id/:act  (accept | decline | cancel)
 */
router.post('/duels/:id/:act', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const act = String(req.params.act || '').trim().toLowerCase();
    if (!['accept', 'decline', 'cancel'].includes(act)) {
      return res.status(400).json({ error: 'Geçersiz düello işlemi.', code: 'VALIDATION_ERROR' });
    }
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeGamesService.respondDuel({
      acct: req.actingAcct,
      duelId: req.params.id,
      action: act,
      platform: 'site',
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: lang === 'en' && result.errorEn ? result.errorEn : result.error || 'Düello yanıtlanamadı.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.minBet ? { minBet: result.minBet } : {}),
      });
    }
    return res.json(withGameDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Düello yanıtlanırken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

/**
 * POST /api/economy/wheel/free
 */
router.post('/wheel/free', requireActingAccount, writeEconomyLimiter, requireIdempotencyKey, async (req, res) => {
  try {
    const lang = req.body?.lang === 'en' ? 'en' : 'tr';
    const result = await activeGamesService.spinFreeWheel({
      acct: req.actingAcct,
      guild: req.guild,
      idempotencyKey: req.idempotencyKey,
    });
    if (!result.ok) {
      return res.status(mapErrorCodeToHttpStatus(result.code)).json({
        error: result.error || 'Günlük bedava çark çevrilemedi.',
        code: result.code || 'VALIDATION_ERROR',
        ...(result.nextDailyAt ? { nextDailyAt: result.nextDailyAt } : {}),
      });
    }
    return res.json(withGameDisclaimer(result, lang));
  } catch {
    return res.status(500).json({ error: 'Bedava çark işlenirken hata oluştu.', code: 'INTERNAL_ERROR' });
  }
});

// Tanımlı olmayan veya kaldırılan /api/economy/* uçları için açık 404 yanıtı
router.use((_req, res) => {
  return res.status(404).json({
    error: 'İstenen ekonomi uç noktası bulunamadı.',
    code: 'NOT_FOUND',
  });
});

module.exports = router;
module.exports.setEconomyServiceForApi = setEconomyServiceForApi;
module.exports.setMarketServiceForApi = setMarketServiceForApi;
module.exports.setGamesServiceForApi = setGamesServiceForApi;
module.exports.resetEconomyApiState = resetEconomyApiState;
module.exports.clearEconomyDirectoryCache = clearEconomyDirectoryCache;
module.exports.mapErrorCodeToHttpStatus = mapErrorCodeToHttpStatus;
