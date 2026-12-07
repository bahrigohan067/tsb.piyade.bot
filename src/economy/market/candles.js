/**
 * Pi_COİN Borsa Çoklu Zaman Dilimli Mum (OHLCV) Toplayıcısı (src/economy/market/candles.js)
 *
 * - Zaman dilimleri: 1m, 5m, 15m, 1h, 1d
 * - Saklama süreleri: 1m: 3 gün, 5m: 14 gün, 15m: 30 gün, 1h: 180 gün, 1d: süresiz
 * - Her mum: { t (açılış ms), o, h, l, c (mili Pi dize), v (hacim Pi dize), reopen? }
 * - İlk kurulumda sahte geçmiş ÜRETİLMEZ; canlı tick'lerle birikir.
 */

const crypto = require('crypto');
const marketConfig = require('../../../config/market.config');
const { toBigIntStrict, toAmountString } = require('../money');

class CandleStore {
  constructor({ config = marketConfig, nowFn = () => Date.now() } = {}) {
    this.config = config;
    this.now = nowFn;
    // code -> tf -> Array<Candle>
    this.byAsset = new Map();
    this.firstCandleTs = null;
  }

  _ensureAsset(code) {
    let tfMap = this.byAsset.get(code);
    if (!tfMap) {
      tfMap = new Map();
      for (const tf of this.config.CANDLE_TIMEFRAMES) {
        tfMap.set(tf, []);
      }
      this.byAsset.set(code, tfMap);
    }
    return tfMap;
  }

  /**
   * Bir tick'teki fiyatı ve hacmi tüm zaman dilimlerine (1m, 5m, 15m, 1h, 1d) işler.
   * Kapanan (tamamlanan) mumları SSE 'candle' olayı için döndürür.
   */
  recordTick({ code, priceMilli, volumePi = 0n, ts = Date.now(), isReopen = false }) {
    const tfMap = this._ensureAsset(code);
    const price = toBigIntStrict(priceMilli, { allowZero: false, allowNegative: false });
    const vol = toBigIntStrict(volumePi, { allowZero: true, allowNegative: false });
    const completed = [];

    if (this.firstCandleTs === null || ts < this.firstCandleTs) {
      this.firstCandleTs = ts;
    }

    for (const tf of this.config.CANDLE_TIMEFRAMES) {
      const bucketMs = (this.config.CANDLE_TIMEFRAME_SEC[tf] || 60) * 1000;
      const bucketStart = Math.floor(ts / bucketMs) * bucketMs;
      const list = tfMap.get(tf);
      const last = list.length > 0 ? list[list.length - 1] : null;

      if (!last || last.t !== bucketStart || isReopen) {
        if (last && last.t !== bucketStart) {
          completed.push({
            code,
            tf,
            candle: this._serializeCandle(last),
          });
        }
        const fresh = {
          t: bucketStart,
          o: price,
          h: price,
          l: price,
          c: price,
          v: vol,
          ...(isReopen ? { reopen: true } : {}),
        };
        if (last && last.t === bucketStart && isReopen) {
          // Aynı kova içinde yeniden açılış işareti varsa mevcut mumu güncelle ve işaretle
          last.c = price;
          if (price > last.h) last.h = price;
          if (price < last.l) last.l = price;
          last.v += vol;
          last.reopen = true;
        } else {
          list.push(fresh);
        }
        this._pruneList(tf, list, ts);
      } else {
        last.c = price;
        if (price > last.h) last.h = price;
        if (price < last.l) last.l = price;
        last.v += vol;
      }
    }

    return completed;
  }

  /**
   * Gerçek bir işlem hacmini aktif mumlara ekler (fiyatı değiştirmez).
   */
  addTradeVolume({ code, volumePi, ts = Date.now() }) {
    const vol = toBigIntStrict(volumePi, { allowZero: true, allowNegative: false });
    if (vol <= 0n) return;
    const tfMap = this.byAsset.get(code);
    if (!tfMap) return;
    for (const tf of this.config.CANDLE_TIMEFRAMES) {
      const list = tfMap.get(tf);
      if (list && list.length > 0) {
        list[list.length - 1].v += vol;
      }
    }
  }

  _pruneList(tf, list, nowMs) {
    const retentionMs = this.config.CANDLE_RETENTION_MS?.[tf];
    if (retentionMs && Number.isFinite(retentionMs)) {
      const cutoff = nowMs - retentionMs;
      while (list.length > 1 && list[0].t < cutoff) {
        list.shift();
      }
    }
    const maxBars = this.config.CANDLE_MAX_BARS?.[tf] || 500;
    if (list.length > maxBars) {
      list.splice(0, list.length - maxBars);
    }
  }

  _serializeCandle(c) {
    return {
      t: c.t,
      o: toAmountString(c.o),
      h: toAmountString(c.h),
      l: toAmountString(c.l),
      c: toAmountString(c.c),
      v: toAmountString(c.v),
      ...(c.reopen ? { reopen: true } : {}),
    };
  }

  /**
   * Belirtilen varlık ve zaman dilimi için en çok 500 mum ve ETag döndürür.
   */
  getCandles(code, { tf = '5m', limit = 120, now = this.now() } = {}) {
    const cleanTf = this.config.CANDLE_TIMEFRAMES.includes(tf) ? tf : '5m';
    const max = Math.max(1, Math.min(500, Number(limit) || 120));
    const tfMap = this.byAsset.get(String(code || '').toUpperCase());
    const list = tfMap?.get(cleanTf) || [];
    const slice = list.slice(-max).map((c) => this._serializeCandle(c));

    const last = slice.length > 0 ? slice[slice.length - 1] : null;
    const etagRaw = `${code}:${cleanTf}:${slice.length}:${last ? `${last.t}:${last.c}:${last.v}` : 'empty'}`;
    const etag = `"${crypto.createHash('sha1').update(etagRaw).digest('hex').slice(0, 16)}"`;
    const historyBuilding = this.firstCandleTs === null || now - this.firstCandleTs < 7 * 24 * 3600 * 1000;

    return {
      code: String(code || '').toUpperCase(),
      tf: cleanTf,
      candles: slice,
      historyBuilding,
      etag,
    };
  }

  /**
   * Bir varlığın son 24 saatlik (5m mumlarından geriye tarayarak O(288)) en yüksek/düşük/açılış değerlerini döndürür.
   */
  get24hStats(code, { fallbackPriceMilli, now = this.now() }) {
    const tfMap = this.byAsset.get(code);
    const bars5m = tfMap?.get('5m') || [];
    const cutoff = now - 24 * 3600 * 1000;

    let open = null;
    let high = null;
    let low = null;
    let vol = 0n;
    let count = 0;

    for (let i = bars5m.length - 1; i >= 0; i -= 1) {
      const b = bars5m[i];
      if (b.t < cutoff) break;
      open = b.o;
      if (high === null || b.h > high) high = b.h;
      if (low === null || b.l < low) low = b.l;
      vol += b.v;
      count += 1;
    }

    if (count === 0) {
      const p = toBigIntStrict(fallbackPriceMilli, { allowZero: false, allowNegative: false });
      return { open24h: p, high24h: p, low24h: p, volume24h: 0n };
    }

    return {
      open24h: open,
      high24h: high,
      low24h: low,
      volume24h: vol,
    };
  }

  exportState() {
    const out = { firstCandleTs: this.firstCandleTs, assets: {} };
    for (const [code, tfMap] of this.byAsset.entries()) {
      out.assets[code] = {};
      for (const [tf, list] of tfMap.entries()) {
        out.assets[code][tf] = list.map((c) => this._serializeCandle(c));
      }
    }
    return out;
  }

  importState(raw) {
    if (!raw || typeof raw !== 'object') return;
    this.firstCandleTs =
      raw.firstCandleTs !== null && raw.firstCandleTs !== undefined && Number.isFinite(Number(raw.firstCandleTs))
        ? Number(raw.firstCandleTs)
        : null;
    this.byAsset.clear();
    if (!raw.assets || typeof raw.assets !== 'object') return;

    for (const [code, rawTfObj] of Object.entries(raw.assets)) {
      const tfMap = this._ensureAsset(code);
      if (!rawTfObj || typeof rawTfObj !== 'object') continue;
      for (const tf of this.config.CANDLE_TIMEFRAMES) {
        const arr = Array.isArray(rawTfObj[tf]) ? rawTfObj[tf] : [];
        const parsed = arr
          .filter((c) => c && c.t && c.o && c.h && c.l && c.c)
          .map((c) => ({
            t: Number(c.t),
            o: toBigIntStrict(c.o, { allowZero: false, allowNegative: false }),
            h: toBigIntStrict(c.h, { allowZero: false, allowNegative: false }),
            l: toBigIntStrict(c.l, { allowZero: false, allowNegative: false }),
            c: toBigIntStrict(c.c, { allowZero: false, allowNegative: false }),
            v: toBigIntStrict(c.v ?? '0', { allowZero: true, allowNegative: false }),
            ...(c.reopen ? { reopen: true } : {}),
          }));
        tfMap.set(tf, parsed);
      }
    }
  }
}

module.exports = {
  CandleStore,
};
