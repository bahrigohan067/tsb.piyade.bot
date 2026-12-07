/**
 * Pi_COİN Tam Sayı / BigInt Para Aritmetiği ve Biçimleyici (src/economy/money.js)
 *
 * İLKE 2 (TAM SAYI PARA):
 * - Tüm bakiye ve tutarlar BigInt tam sayıdır; hiçbir para hesabında kayan nokta (float) yoktur.
 * - JSON dosyalarında ve API yanıtlarında büyük değerlerde hassasiyet kaybı olmaması için
 *   ondalık dize (string) olarak taşınır.
 * - Ücret ve ödeme yuvarlamaları her zaman AŞAĞI (floor) yapılır; kalan kuruş kasada kalır.
 */

const TR_INT_FORMATTER = new Intl.NumberFormat('tr-TR');
const EN_INT_FORMATTER = new Intl.NumberFormat('en-US');

const STRICT_INT_REGEX = /^-?\d+$/;

/**
 * Girdiyi katı biçimde BigInt tam sayıya dönüştürür.
 * Ondalıklı sayı, bilimsel gösterim, NaN, Infinity veya geçersiz dize geldiğinde null döner.
 */
function parseAmount(raw, { allowZero = false, allowNegative = false } = {}) {
  let val = null;

  if (typeof raw === 'bigint') {
    val = raw;
  } else if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw)) return null;
    val = BigInt(raw);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !STRICT_INT_REGEX.test(trimmed)) return null;
    try {
      val = BigInt(trimmed);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!allowNegative && val < 0n) return null;
  if (!allowZero && val === 0n) return null;
  return val;
}

/**
 * Zorunlu BigInt çevirici; geçersiz girdide hata fırlatır.
 */
function toBigIntStrict(raw, opts = { allowZero: true, allowNegative: true }) {
  const parsed = parseAmount(raw, opts);
  if (parsed === null) {
    throw new Error('INVALID_INTEGER_AMOUNT');
  }
  return parsed;
}

/**
 * BigInt tutarı JSON için güvenli ondalık dizeye çevirir.
 */
function toAmountString(val) {
  return toBigIntStrict(val, { allowZero: true, allowNegative: true }).toString();
}

/**
 * AŞAĞI yuvarlamalı tam sayı çarpma-bölme: floor((amount * num) / den).
 * Negatif olmayan tutar ve pozitif payda bekler.
 */
function floorMulDiv(amount, numerator, denominator) {
  const a = toBigIntStrict(amount, { allowZero: true, allowNegative: false });
  const n = toBigIntStrict(numerator, { allowZero: true, allowNegative: false });
  const d = toBigIntStrict(denominator, { allowZero: false, allowNegative: false });
  return (a * n) / d;
}

/**
 * Transfer ücretini tam sayı aritmetiğiyle hesaplar:
 * ucret = max(MIN_FEE, floor(tutar * FEE_PCT / 100)).
 */
function calculateTransferFee(amount, feePct = 5, minFee = 1) {
  const a = toBigIntStrict(amount, { allowZero: false, allowNegative: false });
  const pct = toBigIntStrict(feePct, { allowZero: true, allowNegative: false });
  const floorMin = toBigIntStrict(minFee, { allowZero: true, allowNegative: false });
  const pctFee = (a * pct) / 100n;
  return pctFee < floorMin ? floorMin : pctFee;
}

/**
 * BigInt mutlak değeri.
 */
function absBigInt(val) {
  const b = toBigIntStrict(val, { allowZero: true, allowNegative: true });
  return b < 0n ? -b : b;
}

/**
 * İki BigInt'ten küçüğünü döndürür.
 */
function minBigInt(a, b) {
  const ba = toBigIntStrict(a, { allowZero: true, allowNegative: true });
  const bb = toBigIntStrict(b, { allowZero: true, allowNegative: true });
  return ba < bb ? ba : bb;
}

/**
 * İki BigInt'ten büyüğünü döndürür.
 */
function maxBigInt(a, b) {
  const ba = toBigIntStrict(a, { allowZero: true, allowNegative: true });
  const bb = toBigIntStrict(b, { allowZero: true, allowNegative: true });
  return ba > bb ? ba : bb;
}

/**
 * Tam sayıyı dile uygun binlik ayraçla biçimlendirir (TR: 1.250, EN: 1,250).
 * Negatif değerlerde gerçek eksi işareti (−) kullanır.
 */
function formatNumber(val, lang = 'tr') {
  const b = toBigIntStrict(val, { allowZero: true, allowNegative: true });
  const formatter = lang === 'en' ? EN_INT_FORMATTER : TR_INT_FORMATTER;
  if (b < 0n) {
    return `−${formatter.format(-b)}`;
  }
  return formatter.format(b);
}

/**
 * Tutar + kısa birim ("1.250 Pi").
 */
function formatPi(val, lang = 'tr', unit = 'Pi') {
  return `${formatNumber(val, lang)} ${unit}`;
}

/**
 * Kâr/zarar ve işlem satırları için renkli işaretli biçimleyici:
 * + -> 🟢 +1.250 | - -> 🔴 −300 | 0 -> ⚪ 0
 */
function formatSignedPi(val, lang = 'tr', { includeUnit = false, unit = 'Pi' } = {}) {
  const b = toBigIntStrict(val, { allowZero: true, allowNegative: true });
  const suffix = includeUnit ? ` ${unit}` : '';
  if (b > 0n) {
    return `🟢 +${formatNumber(b, lang)}${suffix}`;
  }
  if (b < 0n) {
    return `🔴 −${formatNumber(-b, lang)}${suffix}`;
  }
  return `⚪ 0${suffix}`;
}

module.exports = {
  parseAmount,
  toBigIntStrict,
  toAmountString,
  floorMulDiv,
  calculateTransferFee,
  absBigInt,
  minBigInt,
  maxBigInt,
  formatNumber,
  formatPi,
  formatSignedPi,
};
