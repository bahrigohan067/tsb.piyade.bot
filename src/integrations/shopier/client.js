/**
 * Shopier REST API v1 HTTP İstemcisi (src/integrations/shopier/client.js)
 *
 * Resmi doküman (https://developer.shopier.com):
 * - Taban adres: https://api.shopier.com/v1
 * - Kimlik doğrulama: Authorization: Bearer <PAT>
 * - Hız sınırı: 200 istek / dk (429 Too Many Requests + Retry-After saniye başlığı)
 * - Sayfalama yanıt başlıkları: Shopier-Pagination-Page / Limit / Total-Pages / Total-Items
 *
 * GÜVENLİK: Token ve yanıt gövdesindeki kişisel veriler ASLA hata mesajlarına veya loglara yazılmaz.
 */

const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');

class ShopierError extends Error {
  constructor(message, { code = 'SHOPIER_ERROR', status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'ShopierError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

class ShopierAuthError extends ShopierError {
  constructor(status = 401) {
    super(`Shopier kimlik doğrulama hatası (HTTP ${status})`, {
      code: status === 403 ? 'AUTH_FORBIDDEN' : 'AUTH_UNAUTHORIZED',
      status,
    });
    this.name = 'ShopierAuthError';
  }
}

class ShopierRateLimitError extends ShopierError {
  constructor(retryAfterMs = 30_000) {
    super(`Shopier hız sınırı aşıldı (HTTP 429)`, {
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs,
    });
    this.name = 'ShopierRateLimitError';
  }
}

/**
 * Retry-After başlığını milisaniyeye çevirir (saniye veya HTTP-date; güvenli aralığa kırpılır).
 */
function parseRetryAfterMs(headerVal, fallbackMs = 5_000, maxMs = 120_000) {
  if (headerVal === null || headerVal === undefined || headerVal === '') return fallbackMs;
  const trimmed = String(headerVal).trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.min(maxMs, Math.max(250, Math.ceil(asNum * 1000)));
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    const diff = asDate - Date.now();
    return Math.min(maxMs, Math.max(250, diff));
  }
  return fallbackMs;
}

/**
 * Shopier sayfalama yanıt başlıklarını sayısal nesneye çevirir.
 */
function parsePaginationHeaders(headers) {
  const get = (name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    const low = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === low) return v;
    }
    return null;
  };
  const toPosInt = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };
  return {
    page: toPosInt(get('Shopier-Pagination-Page')),
    limit: toPosInt(get('Shopier-Pagination-Limit')),
    totalPages: toPosInt(get('Shopier-Pagination-Total-Pages')),
    totalItems: toPosInt(get('Shopier-Pagination-Total-Items')),
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

class ShopierClient {
  constructor({
    token = '',
    apiBase = defaultShopierConfig.API_BASE,
    timeoutMs = defaultShopierConfig.HTTP_TIMEOUT_MS || 10_000,
    maxRetries = defaultShopierConfig.HTTP_MAX_RETRIES || 3,
    retryBackoffMs = [500, 1500, 3500],
    fetchImpl = null,
    sleepImpl = defaultSleep,
  } = {}) {
    this._token = String(token || '').trim();
    this.apiBase = String(apiBase || defaultShopierConfig.API_BASE).replace(/\/+$/, '');
    this.timeoutMs = Math.max(500, Number(timeoutMs) || 10_000);
    this.maxRetries = Math.max(1, Number(maxRetries) || 3);
    this.retryBackoffMs = Array.isArray(retryBackoffMs) && retryBackoffMs.length > 0 ? retryBackoffMs : [500, 1500, 3500];
    this._fetch = fetchImpl || globalThis.fetch;
    this._sleep = sleepImpl;
  }

  /**
   * Token'ı çalışma zamanında günceller (test veya env yenileme için).
   */
  setToken(token) {
    this._token = String(token || '').trim();
  }

  hasToken() {
    return Boolean(this._token);
  }

  /**
   * Tekil HTTP isteği gönderir; 429'da Retry-After'a uyar, 5xx/ağ hatasında en çok 3 kez üstel geri çekilmeyle dener.
   */
  async request(method, endpoint, { query = null, body = undefined } = {}) {
    if (!this._token) {
      throw new ShopierAuthError(401);
    }
    if (typeof this._fetch !== 'function') {
      throw new ShopierError('Bu Node sürümünde yerleşik fetch bulunamadı.', { code: 'NO_FETCH' });
    }

    const cleanPath = String(endpoint || '').startsWith('/') ? endpoint : `/${endpoint}`;
    const urlObj = new URL(`${this.apiBase}${cleanPath}`);
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') {
          urlObj.searchParams.set(k, String(v));
        }
      }
    }

    const headers = {
      Authorization: `Bearer ${this._token}`,
      Accept: 'application/json',
      'User-Agent': 'PiyadeBot-Shopier/1.0',
    };
    let serializedBody;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      try {
        const res = await this._fetch(urlObj.toString(), {
          method: String(method || 'GET').toUpperCase(),
          headers,
          body: serializedBody,
          signal: controller.signal,
        });
        clearTimeout(timer);

        // 401 / 403 -> kimlik doğrulama / yetki hatası (tekrar deneme yapma)
        if (res.status === 401 || res.status === 403) {
          throw new ShopierAuthError(res.status);
        }

        // 429 -> Retry-After başlığına uy
        if (res.status === 429) {
          const retryHeader = typeof res.headers?.get === 'function' ? res.headers.get('retry-after') : null;
          const waitMs = parseRetryAfterMs(retryHeader, 5_000);
          lastErr = new ShopierRateLimitError(waitMs);
          if (attempt < this.maxRetries) {
            await this._sleep(waitMs);
            continue;
          }
          throw lastErr;
        }

        // 5xx -> üstel geri çekilme ile tekrar dene
        if (res.status >= 500) {
          lastErr = new ShopierError(`Shopier sunucu hatası (HTTP ${res.status})`, {
            code: `HTTP_${res.status}`,
            status: res.status,
          });
          if (attempt < this.maxRetries) {
            const delay = this.retryBackoffMs[Math.min(attempt - 1, this.retryBackoffMs.length - 1)];
            await this._sleep(delay);
            continue;
          }
          throw lastErr;
        }

        // Diğer 4xx hataları (tekrar deneme anlamsız; yanıt gövdesinden kişisel veri sızdırma!)
        if (!res.ok) {
          throw new ShopierError(`Shopier istemci hatası (HTTP ${res.status})`, {
            code: `HTTP_${res.status}`,
            status: res.status,
          });
        }

        // Başarılı 2xx yanıtı ayrıştır (204 veya boş gövde destekli)
        const text = typeof res.text === 'function' ? await res.text() : '';
        let data = null;
        if (text && text.trim()) {
          try {
            data = JSON.parse(text);
          } catch {
            throw new ShopierError('Shopier API geçersiz JSON döndürdü.', {
              code: 'INVALID_JSON',
              status: res.status,
            });
          }
        }

        return {
          status: res.status,
          data,
          headers: res.headers,
          pagination: parsePaginationHeaders(res.headers),
        };
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof ShopierAuthError || err instanceof ShopierRateLimitError) {
          throw err;
        }
        if (err instanceof ShopierError && err.status && err.status >= 400 && err.status < 500) {
          throw err;
        }
        const isAbort = err && (err.name === 'AbortError' || String(err.message || '').toLowerCase().includes('abort'));
        lastErr =
          err instanceof ShopierError
            ? err
            : new ShopierError(isAbort ? 'Shopier API zaman aşımı (10 sn).' : 'Shopier API ağ hatası.', {
                code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
              });

        if (attempt < this.maxRetries) {
          const delay = this.retryBackoffMs[Math.min(attempt - 1, this.retryBackoffMs.length - 1)];
          await this._sleep(delay);
          continue;
        }
        throw lastErr;
      }
    }

    throw lastErr || new ShopierError('Shopier isteği başarısız.', { code: 'UNKNOWN_ERROR' });
  }

  /**
   * Hafif token sağlık kontrolü: GET /shop/owner.
   * KİŞİSEL VERİ AZLIĞI: Mağaza sahibinin ad/e-posta/telefon/adres/IBAN alanları hemen atılır.
   */
  async checkHealth() {
    const res = await this.request('GET', '/shop/owner');
    const obj = res.data && typeof res.data === 'object' ? res.data : {};
    return {
      ok: true,
      shopId: obj.id ? String(obj.id) : null,
      accountType: obj.type ? String(obj.type) : null,
    };
  }

  /**
   * GET /orders — sayfa ve tarih aralığı filtreli sipariş listesi.
   */
  async listOrders({ dateStart, dateEnd, fulfillmentStatus, page = 1, limit = 50, sort = 'dateDesc' } = {}) {
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 50)));
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const res = await this.request('GET', '/orders', {
      query: {
        dateStart,
        dateEnd,
        fulfillmentStatus,
        page: safePage,
        limit: safeLimit,
        sort,
      },
    });
    const items = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];
    return {
      items,
      pagination: res.pagination,
    };
  }

  /**
   * GET /orders/{id} — tekil sipariş detayı.
   */
  async getOrder(orderId) {
    const cleanId = String(orderId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanId)) {
      throw new ShopierError('Geçersiz sipariş kimliği.', { code: 'INVALID_ORDER_ID', status: 400 });
    }
    const res = await this.request('GET', `/orders/${encodeURIComponent(cleanId)}`);
    return res.data && typeof res.data === 'object' ? res.data : null;
  }

  /**
   * GET /webhooks — mevcut webhook aboneliklerini listeler.
   */
  async listWebhooks({ page = 1, limit = 50 } = {}) {
    const res = await this.request('GET', '/webhooks', {
      query: { page, limit: Math.min(50, Math.max(1, Number(limit) || 50)) },
    });
    const items = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data?.data)
        ? res.data.data
        : [];
    return {
      items,
      pagination: res.pagination,
    };
  }

  /**
   * POST /webhooks — tekil olay (event) ve HTTPS url ile yeni abonelik oluşturur.
   * Not: Shopier 'token' değerini YALNIZCA ilk oluşturma yanıtında döndürür.
   */
  async createWebhook({ event, url }) {
    const res = await this.request('POST', '/webhooks', {
      body: { event, url },
    });
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    return {
      id: data.id ? String(data.id) : null,
      event: data.event ? String(data.event) : String(event),
      url: data.url ? String(data.url) : String(url),
      token: data.token ? String(data.token) : data.secret ? String(data.secret) : null,
    };
  }

  /**
   * DELETE /webhooks/{id} — abonelik siler.
   */
  async deleteWebhook(webhookId) {
    const cleanId = String(webhookId || '').trim();
    if (!cleanId) return { ok: false };
    await this.request('DELETE', `/webhooks/${encodeURIComponent(cleanId)}`);
    return { ok: true };
  }
}

module.exports = {
  ShopierClient,
  ShopierError,
  ShopierAuthError,
  ShopierRateLimitError,
  parseRetryAfterMs,
  parsePaginationHeaders,
};
