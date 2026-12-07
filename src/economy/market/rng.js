/**
 * Kriptografik Güvenli Rastgelelik Üreteci (src/economy/market/rng.js)
 *
 * İLKE 2 (ADİL):
 * - Tüm fiyat, rejim, sıçrama, haber ve olay çekilişleri Node'un kriptografik güvenli
 *   crypto.randomBytes / crypto.randomInt API'siyle yapılır.
 * - Bu modülde ve hiçbir borsa dosyasında Math.random KULLANILMAZ.
 * - Motor rastgelelik durumu hiçbir API/komut çıktısında dışarıya sızdırılmaz.
 */

const crypto = require('crypto');

const TWO_POW_48 = 281474976710656; // 2^48
const POOL_SIZE = 4096;

class CryptoRng {
  constructor() {
    this._pool = Buffer.alloc(0);
    this._offset = 0;
    this._spareGaussian = null;
  }

  _ensureBytes(n) {
    if (this._offset + n > this._pool.length) {
      this._pool = crypto.randomBytes(Math.max(POOL_SIZE, n * 4));
      this._offset = 0;
    }
  }

  /**
   * [0, 1) aralığında 48-bit kriptografik uniform sayı döndürür.
   */
  uniform01() {
    this._ensureBytes(6);
    const val = this._pool.readUIntBE(this._offset, 6);
    this._offset += 6;
    return val / TWO_POW_48;
  }

  /**
   * (0, 1) açık aralığında logaritma güvenli uniform sayı döndürür.
   */
  uniformOpen01() {
    const u = this.uniform01();
    return u <= 1e-12 ? 1e-12 : u >= 1 - 1e-12 ? 1 - 1e-12 : u;
  }

  /**
   * [min, maxExclusive) aralığında kriptografik tam sayı döndürür.
   */
  randomInt(min, maxExclusive) {
    const lo = Math.floor(min);
    const hi = Math.floor(maxExclusive);
    if (hi <= lo) return lo;
    return crypto.randomInt(lo, hi);
  }

  /**
   * p olasılıkla true döndürür.
   */
  chance(p) {
    if (p <= 0) return false;
    if (p >= 1) return true;
    return this.uniform01() < p;
  }

  /**
   * Diziden kriptografik rastgele tek öğe seçer.
   */
  pick(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    if (list.length === 1) return list[0];
    return list[crypto.randomInt(0, list.length)];
  }

  /**
   * Box–Muller dönüşümüyle standart normal dağılım N(0, 1) örneği üretir.
   */
  gaussian() {
    if (this._spareGaussian !== null) {
      const val = this._spareGaussian;
      this._spareGaussian = null;
      return val;
    }
    const u1 = this.uniformOpen01();
    const u2 = this.uniform01();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    this._spareGaussian = r * Math.sin(theta);
    return r * Math.cos(theta);
  }

  /**
   * Knuth algoritmasıyla Poisson(lambda) tam sayı örneği üretir.
   */
  poisson(lambda) {
    if (!Number.isFinite(lambda) || lambda <= 0) return 0;
    // Küçük lambda değerlerinde hızlı ve tam dağılım
    if (lambda < 30) {
      const L = Math.exp(-lambda);
      let k = 0;
      let p = 1;
      do {
        k += 1;
        p *= this.uniformOpen01();
      } while (p > L);
      return k - 1;
    }
    // Büyük lambda yaklaşımı (normal, alt sınır 0)
    const z = this.gaussian();
    return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * z));
  }

  /**
   * Ağırlıklı seçim: [{ item, weight }] -> seçilen item.
   */
  weightedPick(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return null;
    let total = 0;
    for (const e of entries) {
      const w = Number(e?.weight) || 0;
      if (w > 0) total += w;
    }
    if (total <= 0) return entries[0].item;
    let r = this.uniform01() * total;
    for (const e of entries) {
      const w = Number(e?.weight) || 0;
      if (w <= 0) continue;
      r -= w;
      if (r <= 0) return e.item;
    }
    return entries[entries.length - 1].item;
  }
}

const defaultRng = new CryptoRng();

module.exports = {
  CryptoRng,
  defaultRng,
};
