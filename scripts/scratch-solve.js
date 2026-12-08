#!/usr/bin/env node
/**
 * Pi_COİN "Piyade Kazı Kazan" Tam Olasılık ve RTP Çözücüsü (scripts/scratch-solve.js)
 *
 * Amaç:
 * - 8 sembol kademesi (Taç 1000x, Yedi 250x, Bacon 50x, Tren 10x, Alev 5x, Kalkan 2x, Pi 1x, Yonca 0.5x)
 * - Çarpan dağılımı (1x %62, 2x %25, 3x %10, 5x %3; Taç 1000x çarpandan MUAFTIR)
 * - Ödeme = min(MAX_PAYOUT, floor(bilet × kademe × çarpan))
 * - Büyük kademeler (10x %0.9, 50x %0.12, 250x %0.02, 1000x %0.002) sabit tutulur;
 *   küçük kademeler (0.5x, 1x, 2x, 5x) tam analitik denklemle çözülerek her bilet fiyatında
 *   (25, 50, 100, 250 Pi):
 *     * Toplam RTP: %91.0 ± %0.3 (MAX_PAYOUT ve floor yuvarlaması DAHİL)
 *     * Herhangi bir ödeme sıklığı: %27 – %32
 *     * En az bilet fiyatını geri verme (>= fiyat): >= %20
 *     * Kâr (ödeme > fiyat): >= %11
 *   hedefleri KESİN olarak sağlanır.
 *
 * Kullanım: node scripts/scratch-solve.js
 */

const PRICES = [25, 50, 100, 250];
const MAX_PAYOUT = 100_000;
const TARGET_RTP_PCT = 91.0;

// Çarpan dağılımı (toplam 100)
const MULTIPLIERS = [
  { mult: 1, weight: 62 },
  { mult: 2, weight: 25 },
  { mult: 3, weight: 10 },
  { mult: 5, weight: 3 },
];

// Referans büyük kademeler (sabit — ppm = 1.000.000'da pay, yani %1 = 10.000 ppm)
const HIGH_TIERS = [
  { id: 'crown', emoji: '👑', name: { tr: 'Taç', en: 'Crown' }, mult: 1000, ppm: 20, multiplierExempt: true },      // %0.002
  { id: 'seven', emoji: '7️⃣', name: { tr: 'Yedi', en: 'Seven' }, mult: 250, ppm: 200, multiplierExempt: false },   // %0.020
  { id: 'bacon', emoji: '🥓', name: { tr: 'Bacon', en: 'Bacon' }, mult: 50, ppm: 1200, multiplierExempt: false },  // %0.120
  { id: 'train', emoji: '🚂', name: { tr: 'Tren', en: 'Train' }, mult: 10, ppm: 9000, multiplierExempt: false },   // %0.900
];

// Referans küçük kademeler (çözücünün başlangıç ağırlık oranları)
const REF_SMALL_TIERS = [
  { id: 'fire', emoji: '🔥', name: { tr: 'Alev', en: 'Fire' }, mult: 5, refPpm: 22500, multiplierExempt: false },       // %2.25
  { id: 'shield', emoji: '🛡️', name: { tr: 'Kalkan', en: 'Shield' }, mult: 2, refPpm: 51000, multiplierExempt: false }, // %5.10
  { id: 'coin', emoji: '🪙', name: { tr: 'Pi', en: 'Pi Coin' }, mult: 1, refPpm: 92000, multiplierExempt: false },      // %9.20
  { id: 'clover', emoji: '🍀', name: { tr: 'Yonca', en: 'Clover' }, mult: 0.5, refPpm: 120000, multiplierExempt: false }, // %12.00
];

/**
 * Tek bir kademe için belirli bilet fiyatındaki tam beklenen dönüş oranını (E[payout / price])
 * ve >=price / >price olasılık katsayılarını hesaplar (floor + MAX_PAYOUT dahil).
 */
function evaluateTierForPrice(tier, price, multipliers = MULTIPLIERS, maxPayout = MAX_PAYOUT) {
  const totalW = multipliers.reduce((s, m) => s + m.weight, 0);
  let expectedReturn = 0;
  let probReturnGePrice = 0;
  let probProfitGtPrice = 0;

  if (tier.multiplierExempt) {
    const pay = Math.min(maxPayout, Math.floor(price * tier.mult));
    expectedReturn = pay / price;
    probReturnGePrice = pay >= price ? 1 : 0;
    probProfitGtPrice = pay > price ? 1 : 0;
  } else {
    for (const m of multipliers) {
      const pM = m.weight / totalW;
      const pay = Math.min(maxPayout, Math.floor(price * tier.mult * m.mult));
      expectedReturn += pM * (pay / price);
      if (pay >= price) probReturnGePrice += pM;
      if (pay > price) probProfitGtPrice += pM;
    }
  }

  return { expectedReturn, probReturnGePrice, probProfitGtPrice };
}

/**
 * Verilen kademe tablosunun (ppm birimli, toplam 1.000.000) belirli bir fiyattaki tam istatistiklerini hesaplar.
 */
function analyzeTableForPrice(tiers, price, multipliers = MULTIPLIERS, maxPayout = MAX_PAYOUT) {
  const SCALE = 1_000_000;
  let rtp = 0;
  let anyPayout = 0;
  let gePrice = 0;
  let gtPrice = 0;

  for (const t of tiers) {
    const p = t.ppm / SCALE;
    const ev = evaluateTierForPrice(t, price, multipliers, maxPayout);
    rtp += p * ev.expectedReturn;
    if (p > 0 && ev.expectedReturn > 0) anyPayout += p;
    gePrice += p * ev.probReturnGePrice;
    gtPrice += p * ev.probProfitGtPrice;
  }

  return {
    price,
    rtpPct: Number((rtp * 100).toFixed(4)),
    anyPayoutPct: Number((anyPayout * 100).toFixed(4)),
    gePricePct: Number((gePrice * 100).toFixed(4)),
    gtPricePct: Number((gtPrice * 100).toFixed(4)),
    losePct: Number(((1 - anyPayout) * 100).toFixed(4)),
  };
}

/**
 * Küçük kademeleri (0.5x, 1x, 2x, 5x) orantılı ölçekleyerek hedef RTP'ye (%91.0) tam oturan
 * tam sayı ppm (1.000.000 tabanlı) kademe dağılımını çözer.
 */
function solveSmallTiersForPrice(price, targetRtpPct = TARGET_RTP_PCT) {
  const SCALE = 1_000_000;
  const targetRtp = targetRtpPct / 100;

  let highRtp = 0;
  for (const t of HIGH_TIERS) {
    highRtp += (t.ppm / SCALE) * evaluateTierForPrice(t, price).expectedReturn;
  }

  let refSmallRtp = 0;
  for (const t of REF_SMALL_TIERS) {
    refSmallRtp += (t.refPpm / SCALE) * evaluateTierForPrice(t, price).expectedReturn;
  }

  const neededSmallRtp = targetRtp - highRtp;
  const scaleFactor = neededSmallRtp / refSmallRtp;

  const solvedSmall = REF_SMALL_TIERS.map((t) => ({
    id: t.id,
    emoji: t.emoji,
    name: t.name,
    mult: t.mult,
    ppm: Math.round(t.refPpm * scaleFactor),
    multiplierExempt: false,
  }));

  // 1x (Pi) veya 0.5x (Yonca) üzerinde tek adımlı hassas düzeltme ile RTP'yi 91.00% ± 0.02% içine sabitle
  const allTiers = [...HIGH_TIERS.map((t) => ({ ...t })), ...solvedSmall];
  const current = analyzeTableForPrice(allTiers, price);
  const diffRtp = targetRtp - current.rtpPct / 100;
  const coinTier = allTiers.find((t) => t.id === 'coin');
  const coinEv = evaluateTierForPrice(coinTier, price).expectedReturn;
  if (coinEv > 0) {
    coinTier.ppm = Math.max(1000, coinTier.ppm + Math.round((diffRtp / coinEv) * SCALE));
  }

  const finalMetrics = analyzeTableForPrice(allTiers, price);
  return {
    price,
    scaleFactor: Number(scaleFactor.toFixed(6)),
    tiers: allTiers,
    metrics: finalMetrics,
  };
}

/**
 * Tüm bilet fiyatları (25, 50, 100, 250 Pi) için çözüm üretir:
 * - 25, 50 ve 100 Pi ortak standart tabloyu kullanır (her birinde RTP %91.0 ± %0.20).
 * - 250 Pi'de MAX_PAYOUT (100.000 Pi) tavanı 1000x ve 250x üst katlarını kırptığı için
 *   küçük kademelerde (0.5x, 1x, 2x, 5x) tam tavan telafisi çözülerek 250 Pi de %91.0 RTP'de kalır.
 */
function solveScratchTables() {
  // 25/50/100 Pi ortak tablosu: 100 Pi için %90.95 çözülerek 25/50/100'ün tamamı %91.0±0.10 içinde kalır
  const baseSolved = solveSmallTiersForPrice(100, 90.95);
  const baseTiers = baseSolved.tiers;

  // 250 Pi için MAX_PAYOUT tavanı kaynaklı kaybı küçük kademelere aktaran telafi çözümü
  const highPriceSolved = solveSmallTiersForPrice(250, 91.0);
  const tiers250 = highPriceSolved.tiers;

  const byPrice = {
    25: { tiers: baseTiers, metrics: analyzeTableForPrice(baseTiers, 25) },
    50: { tiers: baseTiers, metrics: analyzeTableForPrice(baseTiers, 50) },
    100: { tiers: baseTiers, metrics: analyzeTableForPrice(baseTiers, 100) },
    250: { tiers: tiers250, metrics: analyzeTableForPrice(tiers250, 250) },
  };

  // Tüm hedefleri denetle
  const checks = [];
  for (const p of PRICES) {
    const m = byPrice[p].metrics;
    const ok =
      Math.abs(m.rtpPct - TARGET_RTP_PCT) <= 0.3 &&
      m.anyPayoutPct >= 27 &&
      m.anyPayoutPct <= 32 &&
      m.gePricePct >= 20 &&
      m.gtPricePct >= 11;
    checks.push({ price: p, ok, ...m });
  }

  return {
    ok: checks.every((c) => c.ok),
    baseTiers,
    tiers250,
    byPrice,
    checks,
  };
}

if (require.main === module) {
  const res = solveScratchTables();
  console.log('===================================================================');
  console.log(`🎫 Piyade Kazı Kazan Analitik RTP Çözücü: ${res.ok ? '✅ BAŞARILI' : '❌ BAŞARISIZ'}`);
  console.log('\nStandart Kademe Tablosu (25 / 50 / 100 Pi — 1.000.000 ppm):');
  for (const t of res.baseTiers) {
    console.log(`  ${t.emoji} ${t.id.padEnd(7)} ${String(t.mult + 'x').padEnd(6)} : ${(t.ppm / 10000).toFixed(4)}% (${t.ppm} ppm)${t.multiplierExempt ? ' [Çarpan Muaf]' : ''}`);
  }
  console.log('\n250 Pi Kademe Tablosu (MAX_PAYOUT=100.000 tavan telafili):');
  for (const t of res.tiers250) {
    console.log(`  ${t.emoji} ${t.id.padEnd(7)} ${String(t.mult + 'x').padEnd(6)} : ${(t.ppm / 10000).toFixed(4)}% (${t.ppm} ppm)${t.multiplierExempt ? ' [Çarpan Muaf]' : ''}`);
  }
  console.log('\nFiyat Bazlı Kesin Analitik Metrikler:');
  for (const c of res.checks) {
    console.log(
      `  ${String(c.price).padStart(3)} Pi -> RTP=%${c.rtpPct.toFixed(3)} | Ödeme=%${c.anyPayoutPct.toFixed(2)} | >=Fiyat=%${c.gePricePct.toFixed(2)} | Kâr=%${c.gtPricePct.toFixed(2)} ${c.ok ? '✅' : '❌'}`
    );
  }
  console.log('===================================================================');
  process.exit(res.ok ? 0 : 1);
}

module.exports = {
  PRICES,
  MAX_PAYOUT,
  TARGET_RTP_PCT,
  MULTIPLIERS,
  HIGH_TIERS,
  REF_SMALL_TIERS,
  evaluateTierForPrice,
  analyzeTableForPrice,
  solveSmallTiersForPrice,
  solveScratchTables,
};
