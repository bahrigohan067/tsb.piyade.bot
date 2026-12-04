/**
 * Site Başvuruları REST API Rotaları (src/api/routes/siteApplications.js)
 *
 * Yalnızca site-service aktörü (Bearer + X-Actor-Type: site-service + X-Actor-Id: site) erişebilir.
 * - POST /api/site-applications             (30/dk hız sınırı)
 * - GET  /api/site-applications?ids=a,b,c   (120/dk, en çok 50 kimlik)
 * - GET  /api/site-applications/:id         (120/dk)
 * - POST /api/site-applications/:id/withdraw (30/dk)
 */

const express = require('express');
const router = express.Router();

const { ACTOR_TYPES, requireActorTypes } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimiter');
const siteApplicationService = require('../../services/siteApplicationService');

const MAX_BATCH_IDS = 50;

// POST uçları için dakikada en çok 30 istek hız sınırı
const postSiteAppLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  code: 'RATE_LIMITED',
  message: 'Çok fazla site başvuru yazma isteği gönderildi. Lütfen kısa süre sonra tekrar deneyin.',
  keyGenerator: (req) =>
    `sapp:post:${req.actorType || ACTOR_TYPES.SITE_SERVICE}:${req.actorId || req.ip || 'anonymous'}`,
});

// GET uçları için dakikada en çok 120 istek hız sınırı
const getSiteAppLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  code: 'RATE_LIMITED',
  message: 'Çok fazla site başvuru sorgulama isteği gönderildi. Lütfen kısa süre sonra tekrar deneyin.',
  keyGenerator: (req) =>
    `sapp:get:${req.actorType || ACTOR_TYPES.SITE_SERVICE}:${req.actorId || req.ip || 'anonymous'}`,
});

function resetSiteApplicationsRateLimiters() {
  if (typeof postSiteAppLimiter.reset === 'function') postSiteAppLimiter.reset();
  if (typeof getSiteAppLimiter.reset === 'function') getSiteAppLimiter.reset();
}

// Tüm uçlarda yalnızca site-service aktörüne izin ver (discord & site-guest -> 403 ACTOR_NOT_ALLOWED)
router.use(requireActorTypes([ACTOR_TYPES.SITE_SERVICE]));

/**
 * POST /api/site-applications
 * Yeni Google site üyeliği başvurusu oluşturur (veya aynı applicationId için idempotent 200 döner).
 */
router.post('/', postSiteAppLimiter, async (req, res) => {
  try {
    const result = await siteApplicationService.submitApplication({
      guild: req.guild,
      body: req.body,
    });

    if (!result.ok) {
      const errBody = {
        error: result.error || 'Başvuru işlenemedi.',
        code: result.code || 'VALIDATION_ERROR',
      };
      if (result.details) errBody.details = result.details;
      if (result.applicationId) errBody.applicationId = result.applicationId;
      return res.status(result.httpStatus || 400).json(errBody);
    }

    return res.status(result.httpStatus || 201).json(result.data);
  } catch {
    return res.status(500).json({
      error: 'Başvuru oluşturulurken beklenmeyen bir sunucu hatası oluştu.',
      code: 'INTERNAL_ERROR',
    });
  }
});

/**
 * GET /api/site-applications?ids=a,b,c (en çok 50 kimlik)
 * Toplu durum sorgulama — yetkili kimliği/adı ASLA dönülmez.
 */
router.get('/', getSiteAppLimiter, (req, res) => {
  const rawIds = typeof req.query?.ids === 'string' ? req.query.ids.trim() : '';
  if (!rawIds) {
    return res.status(400).json({
      error: 'Sorgu parametresi "ids" zorunludur (virgülle ayrılmış en çok 50 başvuru kimliği).',
      code: 'INVALID_IDS',
    });
  }

  const parsedIds = rawIds
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (parsedIds.length === 0) {
    return res.status(400).json({
      error: 'En az bir geçerli başvuru kimliği belirtilmelidir.',
      code: 'INVALID_IDS',
    });
  }

  if (parsedIds.length > MAX_BATCH_IDS) {
    return res.status(400).json({
      error: `Tek seferde en çok ${MAX_BATCH_IDS} başvuru kimliği sorgulanabilir.`,
      code: 'TOO_MANY_IDS',
    });
  }

  const batch = siteApplicationService.getBatchApplicationStatuses(parsedIds);
  return res.json(batch);
});

/**
 * GET /api/site-applications/:id
 * Tekil durum sorgulama — bilinmeyen kimlikte 404 { code: 'UNKNOWN_APPLICATION' }.
 * Yetkili kimliği/adı ASLA dönülmez.
 */
router.get('/:id', getSiteAppLimiter, (req, res) => {
  const id = String(req.params?.id || '').trim();
  const result = siteApplicationService.getApplicationStatus(id);
  if (!result.ok) {
    return res.status(result.httpStatus || 404).json({
      error: result.error || 'Başvuru bulunamadı.',
      code: result.code || 'UNKNOWN_APPLICATION',
    });
  }
  return res.json(result.data);
});

/**
 * POST /api/site-applications/:id/withdraw
 * Bekleyen ('pending') başvuruyu geri çeker, yetkili kartını günceller ve Roblox sahiplenmesini bırakır.
 */
router.post('/:id/withdraw', postSiteAppLimiter, async (req, res) => {
  try {
    const id = String(req.params?.id || '').trim();
    const ownerRef = typeof req.body?.ownerRef === 'string' && req.body.ownerRef.trim() ? req.body.ownerRef.trim() : null;
    const result = await siteApplicationService.withdrawApplication({
      guild: req.guild,
      applicationId: id,
      ownerRef,
    });

    if (!result.ok) {
      const errBody = {
        error: result.error || 'Başvuru geri çekilemedi.',
        code: result.code || 'VALIDATION_ERROR',
      };
      if (result.status) errBody.status = result.status;
      return res.status(result.httpStatus || 400).json(errBody);
    }

    return res.json(result.data);
  } catch {
    return res.status(500).json({
      error: 'Başvuru geri çekilirken beklenmeyen bir sunucu hatası oluştu.',
      code: 'INTERNAL_ERROR',
    });
  }
});

module.exports = router;
module.exports.resetSiteApplicationsRateLimiters = resetSiteApplicationsRateLimiters;
module.exports.MAX_BATCH_IDS = MAX_BATCH_IDS;
