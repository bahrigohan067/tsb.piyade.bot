'use strict';
/**
 * Yapay zeka çağrıları için ortak koruma katmanı:
 *  - aynı anda en çok N çağrı (kuyruk)
 *  - aynı metin için önbellek (TTL) ve aynı anda gelen aynı istekleri birleştirme
 *  - hataları satır satır değil, dakikada bir özet olarak loga yazma
 * Kullanım: const gate = new AiGate({ name: 'YZ FİLTRE' }); const sonuc = await gate.run(anahtar, () => gercekCagri());
 */
class AiGate {
  constructor(opts) {
    const o = opts || {};
    this.name = o.name || 'AI';
    this.maxConcurrent = o.maxConcurrent || 2;
    this.maxQueue = o.maxQueue || 50;
    this.cacheTtlMs = o.cacheTtlMs == null ? 10 * 60 * 1000 : o.cacheTtlMs;
    this.cacheMax = o.cacheMax || 500;
    this.active = 0;
    this.queue = [];
    this.cache = new Map(); // anahtar -> { v, exp }
    this.inflight = new Map(); // anahtar -> Promise
    this.errors = {}; // tür -> sayı (dakikalık özet)
    this.ok = 0;
    this.skipped = 0;
    this._timer = setInterval(() => this.flushSummary(), 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  }

  noteError(kind) {
    this.errors[kind] = (this.errors[kind] || 0) + 1;
  }

  flushSummary() {
    const total = Object.values(this.errors).reduce((a, b) => a + b, 0);
    if (total > 0 || this.skipped > 0) {
      const parts = Object.entries(this.errors).map(([k, v]) => `${k}=${v}`).join(' ');
      console.log(`[${this.name}] son 1 dk: başarılı=${this.ok} hata=${total}${parts ? ' (' + parts + ')' : ''} atlanan(kuyruk dolu)=${this.skipped}`);
    }
    this.errors = {};
    this.ok = 0;
    this.skipped = 0;
  }

  _getCache(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.exp < Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.v;
  }

  _setCache(key, v) {
    if (this.cacheTtlMs <= 0) return;
    if (this.cache.size >= this.cacheMax) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { v, exp: Date.now() + this.cacheTtlMs });
  }

  _acquire() {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return Promise.resolve(true);
    }
    if (this.queue.length >= this.maxQueue) return Promise.resolve(false);
    return new Promise((resolve) => this.queue.push(resolve));
  }

  _release() {
    const next = this.queue.shift();
    if (next) next(true);
    else this.active--;
  }

  /** Başarılıysa sonucu döner; kuyruk doluysa veya hata olursa null döner (çağıran yerel filtreye düşer). */
  async run(key, task) {
    const cached = key != null ? this._getCache(key) : undefined;
    if (cached !== undefined) return cached;
    if (key != null && this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      const got = await this._acquire();
      if (!got) {
        this.skipped++;
        return null;
      }
      try {
        const v = await task();
        this.ok++;
        if (key != null && v != null) this._setCache(key, v);
        return v;
      } catch (e) {
        const status = e && (e.status || e.statusCode);
        const kind = status ? 'http' + status : e && /timeout|abort/i.test(String(e.name) + String(e.message)) ? 'zamanaşımı' : 'diğer';
        this.noteError(kind);
        return null;
      } finally {
        this._release();
      }
    })();
    if (key != null) {
      this.inflight.set(key, p);
      p.finally(() => this.inflight.delete(key));
    }
    return p;
  }
}

module.exports = { AiGate };
