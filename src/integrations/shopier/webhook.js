/**
 * Shopier Webhook İmza Doğrulama, Express Rotası ve Otomatik Abonelik Yönetimi
 * (src/integrations/shopier/webhook.js)
 *
 * Resmi Shopier API v1 dokümanına (https://developer.shopier.com) birebir uyumludur:
 * - Başlıklar: Shopier-Signature (HS256 / HMAC-SHA256 ham gövde üzerinde),
 *   Shopier-Event (order.created, refund.requested vb.), Shopier-Webhook-Id, Shopier-Timestamp
 * - POST /webhooks tekil { event, url } alır ve imzalama anahtarını (token) YALNIZCA ilk yanıtta döndürür.
 * - Shopier 5 sn içinde HTTP 200 bekler; geçerli istek HEMEN 200 döner ve arka planda işlenir.
 * - Bu rota /api dışındadır ve Bearer API_SECRET istemez; güvenlik tamamen HMAC-SHA256 imzasına dayanır.
 */

const crypto = require('crypto');
const express = require('express');
const { createRateLimiter } = require('../../api/middleware/rateLimiter');
const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');

/**
 * Gelen imza dizesini sıkı biçimde 32 baytlık ikili özet (Buffer) haline çözer.
 * Hem standart 64 karakterlik hex hem de 44 karakterlik kanonik base64 biçimini sabit-zamanlı destekler.
 */
function decodeSignatureTo32Bytes(signatureHeader) {
  if (typeof signatureHeader !== 'string') return null;
  let sig = signatureHeader.trim();
  if (!sig) return null;

  // Opsiyonel 'sha256=' öneki varsa temizle
  if (/^sha256=/i.test(sig)) {
    sig = sig.slice(7).trim();
  }

  // 1) 64 karakterlik hexadecimal (32 bayt)
  if (/^[0-9a-fA-F]{64}$/.test(sig)) {
    const buf = Buffer.from(sig, 'hex');
    return buf.length === 32 ? { buf, encoding: 'hex' } : null;
  }

  // 2) 44 karakterlik kanonik base64 (32 bayt)
  if (/^[A-Za-z0-9+/]{43}=$/.test(sig)) {
    const buf = Buffer.from(sig, 'base64');
    if (buf.length === 32 && buf.toString('base64') === sig) {
      return { buf, encoding: 'base64' };
    }
  }

  return null;
}

/**
 * Ham gövde (Buffer) üzerinden Shopier-Signature başlığını sabit-zamanlı (timingSafeEqual) doğrular.
 */
function verifyShopierSignature({ rawBody, signatureHeader, secrets = [] }) {
  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : typeof rawBody === 'string'
      ? Buffer.from(rawBody, 'utf8')
      : null;
  if (!bodyBuf) {
    return { ok: false, reason: 'MISSING_RAW_BODY' };
  }

  if (!signatureHeader || typeof signatureHeader !== 'string' || !signatureHeader.trim()) {
    return { ok: false, reason: 'MISSING_SIGNATURE' };
  }

  const decoded = decodeSignatureTo32Bytes(signatureHeader);
  if (!decoded) {
    return { ok: false, reason: 'MALFORMED_SIGNATURE' };
  }

  const secretList = (Array.isArray(secrets) ? secrets : [secrets])
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean);
  if (secretList.length === 0) {
    return { ok: false, reason: 'NO_WEBHOOK_SECRET' };
  }

  for (const secret of secretList) {
    const expected = crypto.createHmac('sha256', secret).update(bodyBuf).digest();
    if (expected.length === decoded.buf.length && crypto.timingSafeEqual(expected, decoded.buf)) {
      return { ok: true, encoding: decoded.encoding };
    }
  }

  return { ok: false, reason: 'SIGNATURE_MISMATCH' };
}

/**
 * Testler ve istemci doğrulaması için ham gövdeden geçerli Shopier HMAC-SHA256 imzası üretir.
 */
function computeShopierSignature(rawBody, secret, encoding = 'hex') {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  return crypto.createHmac('sha256', String(secret)).update(buf).digest(encoding === 'base64' ? 'base64' : 'hex');
}

/**
 * URL'leri karşılaştırma için normalize eder (sondaki '/' temizlenir).
 */
function normalizeUrlForCompare(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * Açılışta, her 6 saatte ve /entegrasyon shopier webhook-yenile komutunda abonelikleri güvenceye alır.
 *
 * Kurallar:
 * - URL yoksa veya webhook devre dışıysa tek satır açık bilgi loglar ve yoklamayı sürdürür.
 * - Önce GET /webhooks ile mevcut abonelikleri listeler (Shopier çift abonelikte hata verebilir).
 * - Aynı URL için çift abonelik varsa fazlalıkları siler.
 * - Abonelik var ama sırrı (token) bilmiyorsak SİLER ve yeniden kurar (yeni sır yanıtla gelir).
 * - Hata durumunda bot çökmez; webhook devre dışı görünür, yoklama çalışmaya devam eder.
 */
async function ensureWebhookSubscriptions({
  client,
  state,
  config = defaultShopierConfig,
  env,
  logger = console,
  forceRecreate = false,
} = {}) {
  const webhookUrl = env?.webhookUrl ? normalizeUrlForCompare(env.webhookUrl) : null;
  if (!env?.webhookEnabled || !webhookUrl) {
    const reason = env?.webhookDisabledReason || 'Webhook URL yapılandırılmadı.';
    logger.info?.(`[SHOPIER] Webhook devre dışı (${reason}); yalnızca ${config.POLL_SEC || 30} sn yoklama çalışacak.`);
    return {
      ok: true,
      active: false,
      url: null,
      reason,
      created: 0,
      deleted: 0,
      kept: 0,
    };
  }

  const targetEvents = Array.isArray(config.WEBHOOK_EVENTS) && config.WEBHOOK_EVENTS.length > 0
    ? config.WEBHOOK_EVENTS
    : ['order.created', 'refund.requested'];
  const secretOverride = env?.webhookSecretOverride || null;

  try {
    // 1. Mevcut tüm abonelikleri listele (sayfalı; en çok 5 sayfa)
    const remoteList = [];
    for (let page = 1; page <= 5; page += 1) {
      const res = await client.listWebhooks({ page, limit: 50 });
      const items = Array.isArray(res.items) ? res.items : [];
      remoteList.push(...items);
      const totalPages = res.pagination?.totalPages;
      if ((totalPages !== null && totalPages !== undefined && page >= totalPages) || items.length < 50) {
        break;
      }
    }

    // Yalnızca bizim webhook URL'mize ait abonelikleri filtrele (başka uygulamalara DOKUNMA!)
    const mine = remoteList.filter((w) => normalizeUrlForCompare(w?.url) === webhookUrl);
    const storedSubs = state.getWebhookState()?.subscriptions || {};

    let deleted = 0;
    let created = 0;
    let kept = 0;

    // 2. Artık kullanmadığımız olaylar varsa temizle
    for (const remote of mine) {
      if (!targetEvents.includes(remote.event)) {
        await client.deleteWebhook(remote.id).catch(() => {});
        deleted += 1;
      }
    }

    // 3. Her hedef olay (order.created, refund.requested) için tekil abonelik + bilinen sır sağla
    if (forceRecreate) {
      for (const remote of mine) {
        if (targetEvents.includes(remote.event)) {
          await client.deleteWebhook(remote.id).catch(() => {});
          deleted += 1;
        }
      }
      state.clearWebhookSubscriptions();
    }

    for (const ev of targetEvents) {
      const matchingRemote = forceRecreate
        ? []
        : mine.filter((w) => w.event === ev);

      const stored = storedSubs[ev] || null;
      const storedMatchesRemote =
        stored &&
        stored.id &&
        normalizeUrlForCompare(stored.url) === webhookUrl &&
        Boolean(stored.secret || secretOverride) &&
        matchingRemote.some((w) => String(w.id) === String(stored.id));

      if (storedMatchesRemote) {
        // Çift abonelik varsa fazlalıkları sil, bizim bildiğimiz kaydı tut
        for (const remote of matchingRemote) {
          if (String(remote.id) !== String(stored.id)) {
            await client.deleteWebhook(remote.id).catch(() => {});
            deleted += 1;
          }
        }
        kept += 1;
        continue;
      }

      // Abonelik var ama sırrı bilmiyoruz (veya override yok) -> hepsini sil ve yeniden oluştur!
      for (const remote of matchingRemote) {
        await client.deleteWebhook(remote.id).catch(() => {});
        deleted += 1;
      }

      const fresh = await client.createWebhook({ event: ev, url: webhookUrl });
      if (!fresh?.id) {
        throw new Error(`Webhook abonelik kimliği dönmedi (${ev}).`);
      }
      state.setWebhookSubscription(ev, {
        id: fresh.id,
        url: webhookUrl,
        secret: fresh.token || secretOverride || null,
      });
      created += 1;
    }

    logger.info?.(
      `[SHOPIER] Webhook hazır (olaylar=${targetEvents.join(',')}, yeni=${created}, korunan=${kept}, silinen=${deleted}).`
    );
    return {
      ok: true,
      active: true,
      url: webhookUrl,
      reason: null,
      created,
      deleted,
      kept,
    };
  } catch (err) {
    const code = err?.code || 'WEBHOOK_SETUP_ERROR';
    logger.warn?.(`[SHOPIER] Webhook kurulumu başarısız (${code}); yoklama yedek katmanı çalışmaya devam edecek.`);
    return {
      ok: false,
      active: false,
      url: webhookUrl,
      reason: code,
      created: 0,
      deleted: 0,
      kept: 0,
    };
  }
}

/**
 * Yalnızca WEBHOOK_PATH için Express yönlendiricisi (express.raw, 256 KB sınır, 120/dk IP hız sınırı, HMAC doğrulama).
 * ÖNEMLİ: server.js içinde global express.json() ve /api Bearer ara yazılımlarından ÖNCE bağlanmalıdır.
 */
function createShopierWebhookRouter({ serviceGetter, config = defaultShopierConfig } = {}) {
  const router = express.Router();
  const resolveService = typeof serviceGetter === 'function' ? serviceGetter : () => serviceGetter;

  const webhookRateLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: config.WEBHOOK_RATE_LIMIT_PER_MIN || 120,
    code: 'WEBHOOK_RATE_LIMITED',
    message: 'Webhook hız sınırı aşıldı.',
    keyGenerator: (req) => {
      const xff = typeof req.headers['x-forwarded-for'] === 'string'
        ? req.headers['x-forwarded-for'].split(',')[0].trim()
        : '';
      return xff || req.ip || req.socket?.remoteAddress || 'unknown';
    },
  });

  const rawBodyParser = express.raw({
    type: '*/*',
    limit: config.WEBHOOK_MAX_BODY_BYTES || 256 * 1024,
  });

  router.post(
    '/',
    webhookRateLimiter,
    (req, res, next) => {
      rawBodyParser(req, res, (err) => {
        if (err) {
          if (err.type === 'entity.too.large' || err.status === 413) {
            return res.status(413).json({ error: 'Gövde boyutu 256 KB sınırını aşıyor.', code: 'PAYLOAD_TOO_LARGE' });
          }
          return res.status(400).json({ error: 'Ham gövde okunamadı.', code: 'BAD_REQUEST' });
        }
        return next();
      });
    },
    (req, res) => {
      const svc = resolveService();
      if (!svc) {
        return res.status(503).json({ error: 'Shopier entegrasyonu hazır değil.', code: 'SERVICE_UNAVAILABLE' });
      }

      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('', 'utf8');
      const signatureHeader = req.headers['shopier-signature'];
      const eventName = String(req.headers['shopier-event'] || '').trim();
      const webhookId = String(req.headers['shopier-webhook-id'] || '').trim() || null;
      const timestampHeader = String(req.headers['shopier-timestamp'] || '').trim() || null;

      // İmza doğrulama (ham gövde + sabit-zamanlı HMAC-SHA256)
      const secrets = svc.getWebhookVerificationSecrets(eventName);
      const sigCheck = verifyShopierSignature({
        rawBody,
        signatureHeader,
        secrets,
      });

      if (!sigCheck.ok) {
        svc.recordWebhookRejected?.(sigCheck.reason);
        return res.status(401).json({
          error: 'Geçersiz veya eksik Shopier imzası.',
          code: 'INVALID_SIGNATURE',
        });
      }

      // JSON ayrıştır
      let payload = null;
      try {
        const text = rawBody.toString('utf8').trim();
        payload = text ? JSON.parse(text) : {};
      } catch {
        return res.status(400).json({ error: 'Geçersiz JSON gövdesi.', code: 'INVALID_JSON' });
      }

      // Aynı Shopier-Webhook-Id tekrar gelirse hemen 200 dön (idempotent)
      if (webhookId && svc.state.hasSeenWebhookId(webhookId)) {
        svc.recordWebhookDuplicate?.();
        return res.status(200).json({ ok: true, duplicate: true });
      }

      const now = svc.now();
      if (webhookId) {
        svc.state.markWebhookIdSeen(webhookId, now);
      }
      svc.state.recordWebhookEventAt(now);
      svc.recordWebhookAccepted?.(eventName);

      // Bilinmeyen olayları sessizce 200 ile kabul et
      const handledEvents = new Set(['order.created', 'order.fulfilled', 'refund.requested']);
      if (!handledEvents.has(eventName)) {
        return res.status(200).json({ ok: true, ignored: true });
      }

      // Shopier 5 sn zaman aşımına düşmemesi için YANITI HEMEN 200 dön, işlemeyi arka plana al!
      res.status(200).json({ ok: true, accepted: true });

      setImmediate(() => {
        svc
          .handleIncomingWebhookEvent({
            event: eventName,
            webhookId,
            timestamp: timestampHeader,
            payload,
            receivedAt: now,
          })
          .catch((err) => {
            svc.logger?.warn?.(`[SHOPIER] Arka plan webhook işleme hatası (${err?.code || 'ERR'}).`);
          });
      });
      return undefined;
    }
  );

  router.resetRateLimiter = () => webhookRateLimiter.reset();
  return router;
}

module.exports = {
  decodeSignatureTo32Bytes,
  verifyShopierSignature,
  computeShopierSignature,
  ensureWebhookSubscriptions,
  createShopierWebhookRouter,
};
