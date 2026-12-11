/**
 * Shopier Düzenli Yoklama (Polling) Yedek Katmanı (src/integrations/shopier/poller.js)
 *
 * - Her POLL_SEC (30 sn) Shopier API'den son 48 saatin siparişlerini sayfalı olarak okur.
 * - Üst üste binmeyi önler (_running kilidi).
 * - İlk kurulumda (initializedAt boşken): mevcut geçmiş siparişleri sessizce 'baseline' işaretler
 *   (spam yok), yalnızca son FIRST_RUN_NOTIFY_WITHIN_MIN (2 dk) içindeki siparişleri bildirir.
 * - Sonraki her çalışmada (yeniden başlatma veya webhook kesintisi dahil) kaçan tüm siparişleri yakalar.
 * - Mevcut siparişlerin durum/ödeme durumu değişmişse 'update' olarak kuyruğa ekler (yeni ping yok).
 * - 401/403 AuthError durumunda denemeyi 5 dakikaya seyreltir ve watchdog uyarısını tetikler;
 *   429/5xx/ağ hatalarında üstel geri çekilme uygular.
 */

const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');
const { ShopierAuthError, ShopierRateLimitError } = require('./client');
const { listRecentOrders, parseShopierDateMs } = require('./orders');

class ShopierPoller {
  constructor({
    client,
    state,
    notifier,
    config = defaultShopierConfig,
    nowFn = () => Date.now(),
    logger = console,
    onPollSuccess = null,
    onPollError = null,
  } = {}) {
    this.client = client;
    this.state = state;
    this.notifier = notifier;
    this.config = config;
    this.now = nowFn;
    this.logger = logger;
    this.onPollSuccess = onPollSuccess;
    this.onPollError = onPollError;

    this._running = false;
    this._timer = null;
    this._consecutiveErrors = 0;
    this._nextAllowedAt = 0;
    this._lastPruneAt = 0;
  }

  start() {
    this.stop();
    const intervalMs = Math.max(5_000, (Number(this.config.POLL_SEC) || 30) * 1000);
    this._timer = setInterval(() => {
      this.pollOnce({ manual: false }).catch(() => {});
    }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Tek bir yoklama turu çalıştırır.
   * manual=true iken (/entegrasyon shopier yoklama) geri çekilme beklemesini atlar.
   */
  async pollOnce({ manual = false } = {}) {
    if (this._running) {
      return { ok: true, skipped: true, reason: 'IN_PROGRESS', newOrders: 0, updates: 0, refunds: 0 };
    }
    const now = this.now();
    if (!manual && now < this._nextAllowedAt) {
      return { ok: true, skipped: true, reason: 'BACKOFF', newOrders: 0, updates: 0, refunds: 0 };
    }

    this._running = true;
    try {
      const listed = await listRecentOrders(this.client, {
        lookbackHours: this.config.POLL_LOOKBACK_HOURS || 48,
        maxPages: this.config.POLL_MAX_PAGES || 5,
        pageLimit: this.config.POLL_PAGE_LIMIT || 50,
        nowMs: now,
      });

      const isFirstRun = !this.state.isInitialized();
      const firstRunWindowMs = Math.max(0, Number(this.config.FIRST_RUN_NOTIFY_WITHIN_MIN) || 2) * 60 * 1000;
      const firstRunCutoff = now - firstRunWindowMs;

      let newOrders = 0;
      let baselined = 0;
      let updates = 0;
      let refunds = 0;

      for (const order of listed.orders) {
        const orderId = String(order.id);
        this.state.cacheTransientOrder(order);

        if (isFirstRun) {
          const createdMs = parseShopierDateMs(order.dateCreated);
          const isRecentEnough = createdMs !== null && createdMs >= firstRunCutoff;
          if (isRecentEnough) {
            const enq = this.state.enqueueNotification({ orderId, kind: 'order', now });
            if (enq.enqueued) newOrders += 1;
          } else {
            this.state.markOrderBaseline(order, now);
            baselined += 1;
          }
          continue;
        }

        const existing = this.state.getOrderRecord(orderId);
        if (!existing || (!existing.messageId && existing.notifiedKind !== 'baseline')) {
          const enq = this.state.enqueueNotification({ orderId, kind: 'order', now });
          if (enq.enqueued) newOrders += 1;
        } else if (existing.messageId && this.state.hasOrderChanged(orderId, order)) {
          const enq = this.state.enqueueNotification({ orderId, kind: 'update', now });
          if (enq.enqueued) updates += 1;
        }

        // İade listesi varsa ve daha önce bildirilmemişse yakala (webhook kaçarsa yedek)
        if (
          existing &&
          existing.notifiedKind !== 'baseline' &&
          Array.isArray(order.refunds) &&
          order.refunds.length > 0
        ) {
          for (const rf of order.refunds) {
            if (!rf || !rf.id) continue;
            const rfId = String(rf.id);
            const alreadySent = Array.isArray(existing.refundIds) && existing.refundIds.includes(rfId);
            if (!alreadySent) {
              this.state.cacheTransientRefund(orderId, { ...rf, orderId, currency: rf.currency || order.currency });
              const enqRf = this.state.enqueueNotification({
                orderId,
                kind: 'refund',
                refundId: rfId,
                refundTotal: rf.total,
                refundCurrency: rf.currency || order.currency || 'TRY',
                refundStatus: rf.status || 'pending',
                now,
              });
              if (enqRf.enqueued) refunds += 1;
            }
          }
        }
      }

      if (isFirstRun) {
        this.state.markInitialized(now);
        this.logger.info?.(
          `[SHOPIER] İlk kurulum tamamlandı (sessiz taban=${baselined}, son ${this.config.FIRST_RUN_NOTIFY_WITHIN_MIN || 2} dk bildirilecek=${newOrders}).`
        );
      }

      this._consecutiveErrors = 0;
      this._nextAllowedAt = 0;
      this.state.recordPollResult({ ok: true, errorCode: null, now });

      // Saatlik saklama temizliği
      if (now - this._lastPruneAt > 60 * 60 * 1000) {
        this.state.pruneExpiredState(now);
        this._lastPruneAt = now;
      }

      this.onPollSuccess?.({
        fetched: listed.orders.length,
        pagesFetched: listed.pagesFetched,
        newOrders,
        updates,
        refunds,
        baselined,
      });

      // Kuyruğu hemen boşalt
      if (this.notifier) {
        await this.notifier.processQueue();
      }

      return {
        ok: true,
        skipped: false,
        firstRun: isFirstRun,
        fetched: listed.orders.length,
        pagesFetched: listed.pagesFetched,
        newOrders,
        updates,
        refunds,
        baselined,
      };
    } catch (err) {
      this._consecutiveErrors += 1;
      const isAuth = err instanceof ShopierAuthError;
      const isRateLimit = err instanceof ShopierRateLimitError;
      const errCode = err?.code || (isAuth ? 'AUTH_ERROR' : 'POLL_ERROR');

      let backoffMs;
      if (isAuth) {
        // 401/403 -> denemeyi 5 dakikaya seyrelt
        backoffMs = Math.max(60_000, (Number(this.config.AUTH_ERROR_BACKOFF_MIN) || 5) * 60 * 1000);
      } else if (isRateLimit && err.retryAfterMs) {
        backoffMs = err.retryAfterMs;
      } else {
        // Geçici ağ/5xx -> üstel geri çekilme (en fazla 5 dk)
        const baseSec = Number(this.config.POLL_SEC) || 30;
        backoffMs = Math.min(5 * 60 * 1000, baseSec * 1000 * Math.pow(2, Math.min(this._consecutiveErrors - 1, 4)));
      }
      this._nextAllowedAt = now + backoffMs;
      this.state.recordPollResult({ ok: false, errorCode: errCode, now });

      this.onPollError?.({ isAuth, errCode, backoffMs, consecutiveErrors: this._consecutiveErrors });

      return {
        ok: false,
        skipped: false,
        isAuth,
        errorCode: errCode,
        backoffMs,
        newOrders: 0,
        updates: 0,
        refunds: 0,
      };
    } finally {
      this._running = false;
    }
  }
}

module.exports = {
  ShopierPoller,
};
