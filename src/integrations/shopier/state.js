/**
 * Shopier Kalıcı Durum, Kuyruk, Kilit ve Kişisel Veri Koruması (src/integrations/shopier/state.js)
 *
 * - Kalıcı veriler database.js içindeki 'shopierState' altında atomik olarak saklanır.
 * - KİŞİSEL VERİ AZLIĞI: Veritabanına müşteri adı, e-posta, telefon, adres, TC/vergi no,
 *   müşteri notu veya ürün içeriği YAZILMAZ; yalnızca sipariş kimliği, mesaj kimliği, durum ve tutar saklanır.
 * - Geçici sipariş/iade gövdeleri yalnızca bellek içi (RAM) önbellekte tutulur ve diske yazılmaz.
 * - Sipariş başına sıralı kilit (withOrderLock) eşzamanlı çift bildirimi ve çift claim'i imkânsız kılar.
 */

const defaultDb = require('../../utils/database');
const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');
const { parseShopierDateMs } = require('./orders');

const MAX_TRANSIENT_CACHE = 500;
const TRANSIENT_TTL_MS = 24 * 60 * 60 * 1000;

class ShopierStateStore {
  constructor({ db = defaultDb, config = defaultShopierConfig, nowFn = () => Date.now() } = {}) {
    this.db = db;
    this.config = config;
    this.now = nowFn;

    // Sipariş bazlı bellek kilidi (promise zinciri)
    this._locks = new Map();
    // Diske YAZILMAYAN geçici bellek önbellekleri (sıfır PII disk kuralı)
    this._transientOrders = new Map();  // orderId -> { data, cachedAt }
    this._transientRefunds = new Map(); // refundKey -> { data, cachedAt }
  }

  /**
   * Kalıcı shopierState nesnesini döndürür.
   */
  getState() {
    return this.db.getShopierState();
  }

  /**
   * Kalıcı durumu diske atomik yazar.
   */
  save({ immediate = true } = {}) {
    const st = this.getState();
    this.db.setShopierState(st, { immediate });
    return st;
  }

  /**
   * Sipariş bazlı sıralı kilit (aynı siparişte webhook + poller veya iki claim tıklaması çakışamaz).
   */
  async withOrderLock(orderId, fn) {
    const key = String(orderId || '__global__');
    const prev = this._locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this._locks.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._locks.get(key) === tail) {
        this._locks.delete(key);
      }
    }
  }

  // ---- Geçici RAM önbelleği (ASLA diske yazılmaz) ----

  cacheTransientOrder(order) {
    if (!order || !order.id) return;
    const id = String(order.id).trim();
    this._transientOrders.set(id, { data: order, cachedAt: this.now() });
    if (this._transientOrders.size > MAX_TRANSIENT_CACHE) {
      const oldestKey = this._transientOrders.keys().next().value;
      if (oldestKey) this._transientOrders.delete(oldestKey);
    }
  }

  getTransientOrder(orderId) {
    const id = String(orderId || '').trim();
    const entry = this._transientOrders.get(id);
    if (!entry) return null;
    if (this.now() - entry.cachedAt > TRANSIENT_TTL_MS) {
      this._transientOrders.delete(id);
      return null;
    }
    return entry.data;
  }

  cacheTransientRefund(orderId, refundObj) {
    if (!orderId || !refundObj) return;
    const key = `${String(orderId).trim()}:${String(refundObj.id || 'latest').trim()}`;
    this._transientRefunds.set(key, { data: refundObj, cachedAt: this.now() });
    if (this._transientRefunds.size > MAX_TRANSIENT_CACHE) {
      const oldestKey = this._transientRefunds.keys().next().value;
      if (oldestKey) this._transientRefunds.delete(oldestKey);
    }
  }

  getTransientRefund(orderId, refundId = 'latest') {
    const key = `${String(orderId || '').trim()}:${String(refundId || 'latest').trim()}`;
    const entry = this._transientRefunds.get(key);
    if (!entry) return null;
    if (this.now() - entry.cachedAt > TRANSIENT_TTL_MS) {
      this._transientRefunds.delete(key);
      return null;
    }
    return entry.data;
  }

  // ---- Sipariş kayıtları (KİŞİSEL VERİ YOK) ----

  getOrderRecord(orderId) {
    const id = String(orderId || '').trim();
    if (!id) return null;
    const st = this.getState();
    return st.orders[id] || null;
  }

  isInitialized() {
    return Boolean(this.getState().initializedAt);
  }

  markInitialized(now = this.now()) {
    const st = this.getState();
    if (!st.initializedAt) {
      st.initializedAt = now;
      this.save({ immediate: true });
    }
  }

  recordPollResult({ ok, errorCode = null, now = this.now() }) {
    const st = this.getState();
    st.lastPollAt = now;
    st.lastPollOk = Boolean(ok);
    st.lastError = ok ? null : String(errorCode || 'POLL_ERROR').slice(0, 120);
    this.save({ immediate: true });
  }

  /**
   * İlk kurulumda geçmiş siparişi sessizce 'baseline' (görüldü) olarak işaretler.
   */
  markOrderBaseline(order, now = this.now()) {
    const id = String(order?.id || '').trim();
    if (!id) return null;
    const st = this.getState();
    if (st.orders[id]) return st.orders[id];
    st.orders[id] = {
      firstSeenAt: now,
      notifiedAt: now,
      notifiedKind: 'baseline',
      messageId: null,
      channelId: null,
      status: order.status ? String(order.status) : null,
      paymentStatus: order.paymentStatus ? String(order.paymentStatus) : null,
      total: order.totals?.total !== undefined && order.totals?.total !== null ? String(order.totals.total) : null,
      currency: order.currency ? String(order.currency) : 'TRY',
      claimedBy: null,
      claimedAt: null,
      completedAt: null,
      completedBy: null,
      refundNotified: false,
      refundIds: [],
      paidReplySent: String(order.paymentStatus || '').toLowerCase() === 'paid',
      fromPayload: false,
      orderCreatedAt: parseShopierDateMs(order.dateCreated) || now,
    };
    this.save({ immediate: true });
    return st.orders[id];
  }

  /**
   * Sipariş kaydını kişisel veri olmadan oluşturur veya günceller.
   */
  upsertOrderRecord(orderId, patch = {}, { immediate = true } = {}) {
    const id = String(orderId || '').trim();
    if (!id) return null;
    const st = this.getState();
    const prev = st.orders[id] || {
      firstSeenAt: this.now(),
      notifiedAt: null,
      notifiedKind: null,
      messageId: null,
      channelId: null,
      status: null,
      paymentStatus: null,
      total: null,
      currency: null,
      claimedBy: null,
      claimedAt: null,
      completedAt: null,
      completedBy: null,
      refundNotified: false,
      refundIds: [],
      paidReplySent: false,
      fromPayload: false,
      orderCreatedAt: null,
    };

    // Yalnızca izinli (kişisel verisiz) alanları birleştir
    const allowed = [
      'firstSeenAt',
      'notifiedAt',
      'notifiedKind',
      'messageId',
      'channelId',
      'status',
      'paymentStatus',
      'total',
      'currency',
      'claimedBy',
      'claimedAt',
      'completedAt',
      'completedBy',
      'refundNotified',
      'refundIds',
      'paidReplySent',
      'fromPayload',
      'orderCreatedAt',
    ];
    const next = { ...prev };
    for (const k of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) {
        next[k] = patch[k];
      }
    }
    st.orders[id] = next;
    this.save({ immediate });
    return st.orders[id];
  }

  /**
   * Daha önce bildirilmiş bir siparişin durum veya ödeme durumu değişmiş mi kontrol eder.
   */
  hasOrderChanged(orderId, freshOrder) {
    const rec = this.getOrderRecord(orderId);
    if (!rec || !rec.messageId) return false;
    const nextStatus = freshOrder?.status ? String(freshOrder.status) : null;
    const nextPay = freshOrder?.paymentStatus ? String(freshOrder.paymentStatus) : null;
    const statusChanged = Boolean(nextStatus && nextStatus !== rec.status);
    const payChanged = Boolean(nextPay && nextPay !== rec.paymentStatus);
    const payloadUpgraded = Boolean(rec.fromPayload && freshOrder && !freshOrder._fromPayload);
    return statusChanged || payChanged || payloadUpgraded;
  }

  // ---- Webhook abonelikleri ve idempotensi ----

  getWebhookState() {
    return this.getState().webhook;
  }

  setWebhookSubscription(event, { id, url, secret, createdAt = this.now() }) {
    const st = this.getState();
    const cleanEv = String(event || '').trim();
    st.webhook.subscriptions = st.webhook.subscriptions || {};
    st.webhook.subscriptions[cleanEv] = {
      id: String(id),
      url: String(url),
      secret: secret ? String(secret) : null,
      createdAt,
    };
    // Birincil (order.created veya ilk abonelik) özet alanlarını da güncel tut
    if (cleanEv === 'order.created' || !st.webhook.id) {
      st.webhook.id = String(id);
      st.webhook.url = String(url);
      if (secret) st.webhook.secret = String(secret);
      st.webhook.createdAt = createdAt;
    } else if (!st.webhook.url) {
      st.webhook.url = String(url);
    }
    this.save({ immediate: true });
  }

  clearWebhookSubscriptions() {
    const st = this.getState();
    st.webhook.id = null;
    st.webhook.url = null;
    st.webhook.secret = null;
    st.webhook.createdAt = null;
    st.webhook.subscriptions = {};
    this.save({ immediate: true });
  }

  recordWebhookEventAt(now = this.now()) {
    const st = this.getState();
    st.webhook.lastEventAt = now;
    this.save({ immediate: true });
  }

  /**
   * Gelen webhook olayı için imza doğrulamada kullanılacak gizli anahtar(lar)ı döndürür.
   */
  getVerificationSecrets({ event = null, secretOverride = null } = {}) {
    const secrets = [];
    if (secretOverride && String(secretOverride).trim()) {
      secrets.push(String(secretOverride).trim());
    }
    const wh = this.getWebhookState();
    const subs = wh.subscriptions || {};
    if (event && subs[event]?.secret) {
      secrets.push(subs[event].secret);
    }
    for (const sub of Object.values(subs)) {
      if (sub?.secret && !secrets.includes(sub.secret)) {
        secrets.push(sub.secret);
      }
    }
    if (wh.secret && !secrets.includes(wh.secret)) {
      secrets.push(wh.secret);
    }
    return secrets;
  }

  hasSeenWebhookId(webhookId) {
    const id = String(webhookId || '').trim();
    if (!id) return false;
    const seen = this.getWebhookState().seenWebhookIds || {};
    return Boolean(seen[id]);
  }

  markWebhookIdSeen(webhookId, now = this.now()) {
    const id = String(webhookId || '').trim();
    if (!id) return;
    const st = this.getState();
    st.webhook.seenWebhookIds = st.webhook.seenWebhookIds || {};
    st.webhook.seenWebhookIds[id] = now;
    this.save({ immediate: true });
  }

  // ---- Kalıcı Gönderim Kuyruğu (kişisel veri YOK) ----

  enqueueNotification({
    orderId,
    kind = 'order',
    refundId = null,
    refundTotal = null,
    refundCurrency = null,
    refundStatus = null,
    now = this.now(),
  }) {
    const id = String(orderId || '').trim();
    if (!id) return { enqueued: false, reason: 'INVALID_ID' };
    const st = this.getState();
    const existingRec = st.orders[id];

    // Ana sipariş bildirimi zaten gönderildiyse veya baseline ise tekrar kuyruğa ekleme!
    if (kind === 'order' && existingRec && (existingRec.messageId || existingRec.notifiedKind === 'baseline')) {
      return { enqueued: false, reason: 'ALREADY_NOTIFIED' };
    }
    // İade bildirimi bu refundId için zaten gittiyse tekrar ekleme
    if (kind === 'refund' && existingRec) {
      if (refundId && Array.isArray(existingRec.refundIds) && existingRec.refundIds.includes(String(refundId))) {
        return { enqueued: false, reason: 'ALREADY_NOTIFIED' };
      }
      if (!refundId && existingRec.refundNotified) {
        return { enqueued: false, reason: 'ALREADY_NOTIFIED' };
      }
    }

    // Kuyruk içi tekilleştirme
    const dup = st.queue.find((q) => {
      if (q.orderId !== id || q.kind !== kind) return false;
      if (kind === 'refund') {
        return String(q.refundId || '') === String(refundId || '');
      }
      return true;
    });
    if (dup) {
      return { enqueued: false, reason: 'ALREADY_QUEUED', item: dup };
    }

    const item = {
      orderId: id,
      kind,
      attempts: 0,
      nextAt: now,
      firstEnqueuedAt: now,
      lastErrorCode: null,
      permanentAlertSent: false,
      refundId: refundId ? String(refundId) : null,
      refundTotal: refundTotal !== undefined && refundTotal !== null ? String(refundTotal) : null,
      refundCurrency: refundCurrency ? String(refundCurrency) : null,
      refundStatus: refundStatus ? String(refundStatus) : null,
    };
    st.queue.push(item);
    this.save({ immediate: true });
    return { enqueued: true, item };
  }

  getQueue() {
    return this.getState().queue;
  }

  getDueQueueItems(now = this.now()) {
    return this.getState().queue.filter((item) => (item.nextAt || 0) <= now);
  }

  updateQueueItem(matchFn, patch) {
    const st = this.getState();
    const idx = st.queue.findIndex(matchFn);
    if (idx === -1) return null;
    st.queue[idx] = { ...st.queue[idx], ...patch };
    this.save({ immediate: true });
    return st.queue[idx];
  }

  removeQueueItem(matchFn) {
    const st = this.getState();
    const before = st.queue.length;
    st.queue = st.queue.filter((item) => !matchFn(item));
    if (st.queue.length !== before) {
      this.save({ immediate: true });
      return true;
    }
    return false;
  }

  // ---- Saklama Süresi Temizliği (90 gün sipariş, 48 sa webhookId) ----

  pruneExpiredState(now = this.now()) {
    const st = this.getState();
    let changed = false;

    const orderTtlMs = Math.max(1, Number(this.config.STATE_RETENTION_DAYS) || 90) * 24 * 60 * 60 * 1000;
    const queuedOrderIds = new Set(st.queue.map((q) => q.orderId));
    let removedOrders = 0;

    for (const [ordId, rec] of Object.entries(st.orders)) {
      if (queuedOrderIds.has(ordId)) continue;
      const refTs = rec.notifiedAt || rec.firstSeenAt || 0;
      if (refTs > 0 && now - refTs > orderTtlMs) {
        delete st.orders[ordId];
        removedOrders += 1;
        changed = true;
      }
    }

    const seenTtlMs = this.config.WEBHOOK_SEEN_ID_TTL_MS || 48 * 60 * 60 * 1000;
    const seenMap = st.webhook.seenWebhookIds || {};
    let removedSeen = 0;
    for (const [whId, ts] of Object.entries(seenMap)) {
      if (!ts || now - ts > seenTtlMs) {
        delete seenMap[whId];
        removedSeen += 1;
        changed = true;
      }
    }

    if (changed) {
      this.save({ immediate: true });
    }
    return { removedOrders, removedSeen };
  }

  /**
   * /entegrasyon shopier durum için güvenli, gizli-bilgisiz ve kişisel-verisiz özet üretir.
   */
  getSafeSummary() {
    const st = this.getState();
    const subs = st.webhook?.subscriptions || {};
    const subEvents = Object.entries(subs).map(([ev, sub]) => ({
      event: ev,
      id: sub.id,
      hasSecret: Boolean(sub.secret),
      createdAt: sub.createdAt,
    }));

    const recentOrders = Object.entries(st.orders || {})
      .filter(([, rec]) => rec && rec.notifiedKind !== 'baseline')
      .map(([orderId, rec]) => ({
        orderId,
        time: rec.orderCreatedAt || rec.notifiedAt || rec.firstSeenAt,
        total: rec.total,
        currency: rec.currency || 'TRY',
        status: rec.status || 'unknown',
        paymentStatus: rec.paymentStatus || 'unknown',
        claimed: Boolean(rec.claimedBy),
        completed: Boolean(rec.completedAt),
        refundNotified: Boolean(rec.refundNotified),
      }))
      .sort((a, b) => (b.time || 0) - (a.time || 0))
      .slice(0, 5);

    return {
      initializedAt: st.initializedAt,
      lastPollAt: st.lastPollAt,
      lastPollOk: st.lastPollOk,
      lastError: st.lastError,
      webhook: {
        id: st.webhook?.id || null,
        url: st.webhook?.url || null,
        hasSecret: Boolean(st.webhook?.secret) || subEvents.some((s) => s.hasSecret),
        createdAt: st.webhook?.createdAt || null,
        lastEventAt: st.webhook?.lastEventAt || null,
        subscriptions: subEvents,
      },
      totalTrackedOrders: Object.keys(st.orders || {}).length,
      queueLength: (st.queue || []).length,
      recentOrders,
    };
  }
}

module.exports = {
  ShopierStateStore,
};
