/**
 * Pi_COİN Borsa Tam Sayı (BigInt) Aritmetiği ve ASCII Grafik Yardımcıları (src/economy/market/math.js)
 *
 * İLKE 3 (PARA):
 * - Fiyat: "mili Pi" tam sayı (1 Pi = 1.000 mili)
 * - Pozisyon birimi: "mikro adet" tam sayı (1 adet = 1.000.000 mikro)
 * - Değer (Pi): floor(mikroAdet × fiyatMili / 1e9) — tüm hesaplar BigInt ile
 * - Ücret ve vergiler aşağı yuvarlanır; kalan kuruş kasada kalır.
 */

const { parseAmount, toBigIntStrict, formatNumber } = require('../money');

const MILLI_PER_PI = 1000n;
const MICRO_PER_SHARE = 1_000_000n;
const VALUE_DIVISOR = 1_000_000_000n; // 1e9

const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

/**
 * Pozisyonun anlık Pi değerini tam sayı BigInt olarak hesaplar (aşağı yuvarlanır):
 * deger = floor(mikroAdet * fiyatMili / 1e9)
 */
function computePositionValuePi(microUnits, priceMilli) {
  const units = toBigIntStrict(microUnits, { allowZero: true, allowNegative: false });
  const price = toBigIntStrict(priceMilli, { allowZero: false, allowNegative: false });
  return (units * price) / VALUE_DIVISOR;
}

/**
 * Alım bütçesinden kesilecek ücreti, ana parayı ve alınacak mikro adedi hesaplar:
 * - fee = max(minFee, floor(spendPi * buyBps / 10000))
 * - principal = spendPi - fee
 * - microUnits = floor(principal * 1e9 / priceMilli)
 */
function computeBuyQuote({ spendPi, priceMilli, buyBps = 50, minFee = 1 }) {
  const spend = parseAmount(spendPi, { allowZero: false, allowNegative: false });
  const price = parseAmount(priceMilli, { allowZero: false, allowNegative: false });
  if (spend === null || price === null) return null;

  const bps = BigInt(buyBps);
  const floorMin = BigInt(minFee);
  const pctFee = (spend * bps) / 10_000n;
  const fee = pctFee < floorMin ? floorMin : pctFee;

  if (spend <= fee) {
    return { ok: false, code: 'INVALID_AMOUNT', spend, fee, principal: 0n, microUnits: 0n };
  }

  const principal = spend - fee;
  const microUnits = (principal * VALUE_DIVISOR) / price;
  if (microUnits <= 0n) {
    return { ok: false, code: 'INVALID_AMOUNT', spend, fee, principal, microUnits: 0n };
  }

  return {
    ok: true,
    spend,
    fee,
    principal,
    microUnits,
    priceMilli: price,
  };
}

/**
 * Satım için brüt değer, maliyet payı, ücret, realize kâr vergisi ve net ödemeyi hesaplar.
 */
function computeSellQuote({
  sellMicroUnits,
  totalMicroUnits,
  totalCostBasisPi,
  priceMilli,
  sellBps = 50,
  minFee = 1,
  taxProfitPct = 2,
}) {
  const sellUnits = parseAmount(sellMicroUnits, { allowZero: false, allowNegative: false });
  const totalUnits = parseAmount(totalMicroUnits, { allowZero: false, allowNegative: false });
  const totalCost = parseAmount(totalCostBasisPi, { allowZero: true, allowNegative: false });
  const price = parseAmount(priceMilli, { allowZero: false, allowNegative: false });
  if (sellUnits === null || totalUnits === null || totalCost === null || price === null) return null;
  if (sellUnits > totalUnits) return null;

  const grossValue = computePositionValuePi(sellUnits, price);
  const costShare =
    sellUnits === totalUnits ? totalCost : (totalCost * sellUnits) / totalUnits;

  let fee = 0n;
  if (grossValue > 0n) {
    const pctFee = (grossValue * BigInt(sellBps)) / 10_000n;
    fee = pctFee < BigInt(minFee) ? BigInt(minFee) : pctFee;
    if (fee > grossValue) fee = grossValue;
  }

  const realizedPnl = grossValue - costShare;
  let tax = 0n;
  if (realizedPnl > 0n && taxProfitPct > 0) {
    tax = (realizedPnl * BigInt(taxProfitPct)) / 100n;
    const afterFee = grossValue - fee;
    if (tax > afterFee) tax = afterFee;
  }

  const netPayout = grossValue - fee - tax;

  return {
    ok: true,
    sellMicroUnits: sellUnits,
    grossValue,
    costShare,
    realizedPnl,
    fee,
    tax,
    netPayout,
    remainingUnits: totalUnits - sellUnits,
    remainingCostBasis: totalCost - costShare,
  };
}

/**
 * Ortalama birim maliyetini mili Pi cinsinden hesaplar: floor(costBasisPi * 1e9 / microUnits).
 */
function computeAvgCostMilli(costBasisPi, microUnits) {
  const cost = toBigIntStrict(costBasisPi, { allowZero: true, allowNegative: false });
  const units = toBigIntStrict(microUnits, { allowZero: true, allowNegative: false });
  if (units <= 0n) return 0n;
  return (cost * VALUE_DIVISOR) / units;
}

/**
 * Mili Pi fiyatını okunabilir metne çevirir (örn: 100500n -> TR "100,50 Pi", EN "100.50 Pi").
 */
function formatPriceMilli(priceMilli, lang = 'tr', { includeUnit = true } = {}) {
  const p = toBigIntStrict(priceMilli, { allowZero: true, allowNegative: false });
  const whole = p / MILLI_PER_PI;
  const frac = Number(p % MILLI_PER_PI);
  const sep = lang === 'en' ? '.' : ',';
  const fracStr = String(Math.floor(frac / 10)).padStart(2, '0');
  const wholeStr = formatNumber(whole, lang);
  const suffix = includeUnit ? ' Pi' : '';
  return `${wholeStr}${sep}${fracStr}${suffix}`;
}

/**
 * Mikro adedi okunabilir hisse/adet metnine çevirir (en çok 4 ondalık, sondaki sıfırlar temizlenir).
 */
function formatMicroUnits(microUnits, lang = 'tr') {
  const u = toBigIntStrict(microUnits, { allowZero: true, allowNegative: false });
  const whole = u / MICRO_PER_SHARE;
  const rem = Number(u % MICRO_PER_SHARE);
  const wholeStr = formatNumber(whole, lang);
  if (rem === 0) return wholeStr;
  const sep = lang === 'en' ? '.' : ',';
  const dec = String(rem).padStart(6, '0').slice(0, 4).replace(/0+$/, '');
  return dec ? `${wholeStr}${sep}${dec}` : wholeStr;
}

/**
 * Kullanıcı girişini (adet string, örn "2.5" veya "2,5" veya "10") mikro adede çevirir.
 * Kayan nokta aritmetiği kullanmadan doğrudan dize bölerek BigInt üretir.
 */
function parseShareInputToMicro(raw) {
  if (typeof raw === 'bigint') return raw > 0n ? raw * MICRO_PER_SHARE : null;
  const str = String(raw ?? '').trim().replace(',', '.');
  if (!/^\d+(\.\d{1,6})?$/.test(str)) return null;
  const [intPart, decPart = ''] = str.split('.');
  const paddedDec = decPart.padEnd(6, '0').slice(0, 6);
  const total = BigInt(intPart) * MICRO_PER_SHARE + BigInt(paddedDec);
  return total > 0n ? total : null;
}

/**
 * Kullanıcı girişini (fiyat Pi string, örn "105.5" veya "105,50") mili Pi'ye çevirir.
 */
function parsePriceInputToMilli(raw) {
  if (typeof raw === 'bigint') return raw > 0n ? raw * MILLI_PER_PI : null;
  const str = String(raw ?? '').trim().replace(',', '.');
  if (!/^\d+(\.\d{1,3})?$/.test(str)) return null;
  const [intPart, decPart = ''] = str.split('.');
  const paddedDec = decPart.padEnd(3, '0').slice(0, 3);
  const total = BigInt(intPart) * MILLI_PER_PI + BigInt(paddedDec);
  return total > 0n ? total : null;
}

/**
 * İki fiyat arasındaki yüzde değişimi (Number, yalnızca gösterim/istatistik için) hesaplar.
 */
function computePctChange(currentMilli, refMilli) {
  const cur = Number(toBigIntStrict(currentMilli, { allowZero: true, allowNegative: false }));
  const ref = Number(toBigIntStrict(refMilli, { allowZero: true, allowNegative: false }));
  if (!Number.isFinite(cur) || !Number.isFinite(ref) || ref <= 0) return 0;
  return ((cur - ref) / ref) * 100;
}

/**
 * Yüzde değişimi ok işaretiyle biçimlendirir (▲ +2.45% / ▼ -1.10% / ▸ 0.00%).
 */
function formatPctChange(pct, lang = 'tr') {
  const val = Number.isFinite(pct) ? pct : 0;
  const absStr = Math.abs(val).toFixed(2);
  const formatted = lang === 'en' ? absStr : absStr.replace('.', ',');
  if (val > 0.005) return `▲ +%${formatted}`;
  if (val < -0.005) return `▼ −%${formatted}`;
  return lang === 'en' ? '▸ 0.00%' : '▸ %0,00';
}

/**
 * Son N fiyat noktasından ASCII sparkline (▁▂▃▄▅▆▇█) üretir.
 */
function renderSparkline(values, maxPoints = 24) {
  const nums = (Array.isArray(values) ? values : [])
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (nums.length === 0) return '────────';

  // Nokta sayısı fazlaysa eşit aralıkla örnekle
  let sampled = nums;
  if (nums.length > maxPoints) {
    sampled = [];
    for (let i = 0; i < maxPoints; i += 1) {
      const idx = Math.floor((i * (nums.length - 1)) / (maxPoints - 1));
      sampled.push(nums[idx]);
    }
  }

  let min = sampled[0];
  let max = sampled[0];
  for (const n of sampled) {
    if (n < min) min = n;
    if (n > max) max = n;
  }

  if (max === min) {
    return '▄'.repeat(sampled.length);
  }

  const span = max - min;
  return sampled
    .map((n) => {
      const idx = Math.min(
        SPARK_CHARS.length - 1,
        Math.max(0, Math.round(((n - min) / span) * (SPARK_CHARS.length - 1)))
      );
      return SPARK_CHARS[idx];
    })
    .join('');
}

/**
 * Çok satırlı ASCII mini grafik üretir (/borsa grafik komutu için).
 */
function renderAsciiChart(values, { width = 32, height = 8, lang = 'tr' } = {}) {
  const nums = (Array.isArray(values) ? values : [])
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (nums.length < 2) {
    return lang === 'en' ? '(Chart history is accumulating...)' : '(Grafik geçmişi birikiyor...)';
  }

  const sampled = [];
  const targetLen = Math.min(width, nums.length);
  for (let i = 0; i < targetLen; i += 1) {
    const idx = Math.floor((i * (nums.length - 1)) / Math.max(1, targetLen - 1));
    sampled.push(nums[idx]);
  }

  let min = sampled[0];
  let max = sampled[0];
  for (const n of sampled) {
    if (n < min) min = n;
    if (n > max) max = n;
  }
  const span = max === min ? 1 : max - min;

  const grid = Array.from({ length: height }, () => Array(targetLen).fill(' '));
  for (let x = 0; x < targetLen; x += 1) {
    const norm = (sampled[x] - min) / span;
    const y = Math.min(height - 1, Math.max(0, height - 1 - Math.round(norm * (height - 1))));
    grid[y][x] = '●';
    for (let fy = y + 1; fy < height; fy += 1) {
      grid[fy][x] = '│';
    }
  }

  const hiLabel = formatPriceMilli(BigInt(Math.round(max)), lang, { includeUnit: false }).padStart(8);
  const midLabel = formatPriceMilli(BigInt(Math.round((max + min) / 2)), lang, { includeUnit: false }).padStart(8);
  const loLabel = formatPriceMilli(BigInt(Math.round(min)), lang, { includeUnit: false }).padStart(8);

  const lines = grid.map((row, idx) => {
    const prefix =
      idx === 0 ? hiLabel : idx === Math.floor(height / 2) ? midLabel : idx === height - 1 ? loLabel : '        ';
    return `${prefix} ┤${row.join('')}`;
  });
  lines.push(`         └${'─'.repeat(targetLen)}`);
  return lines.join('\n');
}

module.exports = {
  MILLI_PER_PI,
  MICRO_PER_SHARE,
  VALUE_DIVISOR,
  computePositionValuePi,
  computeBuyQuote,
  computeSellQuote,
  computeAvgCostMilli,
  formatPriceMilli,
  formatMicroUnits,
  parseShareInputToMicro,
  parsePriceInputToMilli,
  computePctChange,
  formatPctChange,
  renderSparkline,
  renderAsciiChart,
};
