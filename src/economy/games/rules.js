/**
 * Pi_COİN 8 Şans Oyunu Saf Kural ve Matematik Motoru (src/economy/games/rules.js)
 *
 * - Yan etkisiz saf fonksiyonlar: hem canlı oyun servisi hem Monte Carlo RTP simülasyonu
 *   birebir aynı kuralları kullanır.
 * - Tüm para çarpmaları BigInt ile AŞAĞI yuvarlanır (kalan kuruş Merkez Kasası'nda kalır).
 * - Math.random YOKTUR.
 */

const gamesConfig = require('../../../config/games.economy.config');
const economyConfig = require('../../../config/economy.config');
const { parseAmount, toAmountString, formatPi } = require('../money');

/**
 * BigInt bahsi pozitif ondalıklı çarpanla çarpıp AŞAĞI yuvarlayarak tam sayı BigInt döndürür.
 * Hassasiyet: 10.000 tabanlı (4 ondalık basamak) — kayan nokta taşması yoktur.
 */
function multiplyBetDown(betAmount, multiplier) {
  const bet = typeof betAmount === 'bigint' ? betAmount : BigInt(Math.floor(Number(betAmount) || 0));
  const m = Number(multiplier);
  if (bet <= 0n || !Number.isFinite(m) || m <= 0) return 0n;
  const scaled = BigInt(Math.floor(m * 10_000 + 1e-9));
  return (bet * scaled) / 10_000n;
}

/**
 * Tur başına ödeme tavanı (MAX_PAYOUT_PER_ROUND) bilgisini hesaplar.
 * Bahis, oyun içi olası en yüksek çarpanla tavanı aşabiliyorsa kullanıcıya gösterilecek
 * TR/EN bilgilendirme metnini ve etkin maksimum çarpanı üretir.
 */
function computePayoutCapInfo({
  bet,
  maxGameMult = 1,
  payoutCap = economyConfig.MAX_PAYOUT_PER_ROUND || 5_000_000,
  decimals = 2,
} = {}) {
  const betBi = typeof bet === 'bigint' ? bet : BigInt(Math.max(0, Math.floor(Number(bet) || 0)));
  const capBi = typeof payoutCap === 'bigint' ? payoutCap : BigInt(Math.max(1, Math.floor(Number(payoutCap) || 5_000_000)));
  const gameMaxM = Math.max(0, Number(maxGameMult) || 0);
  const maxPotential = multiplyBetDown(betBi, gameMaxM);
  const canHitCap = betBi > 0n && maxPotential > capBi;

  const scale = decimals === 4 ? 10_000n : 100n;
  const rawCapMult = betBi > 0n ? Number((capBi * scale) / betBi) / Number(scale) : gameMaxM;
  const effectiveMaxMult = gameMaxM > 0 ? Math.min(gameMaxM, Math.max(0, rawCapMult)) : 0;

  return {
    payoutCap: capBi,
    payoutCapStr: toAmountString(capBi),
    maxPotential,
    canHitCap,
    effectiveMaxMult,
    notice: canHitCap
      ? {
          tr: `Bu bahiste en fazla ${formatPi(capBi, 'tr')} kazanabilirsin.`,
          en: `You can win at most ${formatPi(capBi, 'en')} on this bet.`,
        }
      : null,
  };
}

/**
 * Kullanıcı bahis girdisini (tam sayı, "%25", "%50", "yarisi", "hepsi") çözümler.
 * Bahis tavanı cüzdan bakiyesinin tamamıdır ("parası kadar oynasın").
 * Cüzdan bakiyesi minBet'in altındaysa kısayollarda BANKRUPT döner.
 */
function parseBetInput(rawInput, { walletBalance, minBet = 10 } = {}) {
  const wallet =
    typeof walletBalance === 'bigint'
      ? walletBalance
      : BigInt(Math.max(0, Math.floor(Number(walletBalance) || 0)));
  const effectiveMax = wallet;
  const minBi = BigInt(minBet || 10);

  if (typeof rawInput === 'bigint') {
    return { ok: true, amount: rawInput, clampedFromKeyword: false, effectiveMax };
  }
  if (typeof rawInput === 'number') {
    const parsed = parseAmount(rawInput, { allowZero: false, allowNegative: false });
    if (parsed === null) return { ok: false, code: 'INVALID_AMOUNT', effectiveMax };
    return { ok: true, amount: parsed, clampedFromKeyword: false, effectiveMax };
  }

  const raw = String(rawInput ?? '').trim().toLowerCase();
  if (!raw) return { ok: false, code: 'INVALID_AMOUNT', effectiveMax };

  // "hepsi" / "all" / "max" -> cüzdanın tamamı
  if (['hepsi', 'all', 'max', 'tumu', 'tümü'].includes(raw)) {
    if (wallet < minBi) {
      return { ok: false, code: 'BANKRUPT', effectiveMax, minBet: minBi };
    }
    return { ok: true, amount: wallet, clampedFromKeyword: true, effectiveMax };
  }

  // "yarisi" / "half" -> cüzdanın yarısı (en az minBet)
  if (['yarisi', 'yarısı', 'half', 'yari', 'yarı'].includes(raw)) {
    if (wallet < minBi) {
      return { ok: false, code: 'BANKRUPT', effectiveMax, minBet: minBi };
    }
    const half = wallet / 2n;
    return { ok: true, amount: half >= minBi ? half : minBi, clampedFromKeyword: true, effectiveMax };
  }

  // Yüzde biçimi: "%25", "%50", "%100" veya "25%" (doğrudan cüzdana göre)
  const pctMatch = raw.match(/^%?(\d{1,3})%?$/);
  if ((raw.startsWith('%') || raw.endsWith('%')) && pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isInteger(pct) || pct <= 0 || pct > 100) {
      return { ok: false, code: 'INVALID_AMOUNT', effectiveMax };
    }
    if (wallet < minBi) {
      return { ok: false, code: 'BANKRUPT', effectiveMax, minBet: minBi };
    }
    const calc = (wallet * BigInt(pct)) / 100n;
    if (calc < minBi) {
      return { ok: false, code: 'BET_TOO_LOW', effectiveMax, minBet: minBi };
    }
    return { ok: true, amount: calc, clampedFromKeyword: true, effectiveMax };
  }

  // Düz tam sayı (Türkçe binlik nokta / boşluk ayraçsız veya noktalı)
  const cleaned = raw.replace(/[._\s]/g, '');
  const parsed = parseAmount(cleaned, { allowZero: false, allowNegative: false });
  if (parsed === null) {
    return { ok: false, code: 'INVALID_AMOUNT', effectiveMax };
  }
  return { ok: true, amount: parsed, clampedFromKeyword: false, effectiveMax };
}

// =========================================================================
// BLACKJACK KURALLARI VE TEMEL STRATEJİ
// =========================================================================

function cardRankNumericValue(rank) {
  if (rank === 'A') return 11;
  if (rank === 'K' || rank === 'Q' || rank === 'J') return 10;
  return Number(rank) || 0;
}

/**
 * Bir Blackjack elinin toplamını, yumuşak As durumunu, doğal 21'i ve patlamayı hesaplar.
 */
function evaluateBlackjackHand(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards || []) {
    const val = cardRankNumericValue(c.r);
    total += val;
    if (c.r === 'A') aces += 1;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  return {
    total,
    isSoft: aces > 0,
    isBlackjack: Array.isArray(cards) && cards.length === 2 && total === 21,
    isBust: total > 21,
  };
}

/**
 * Kartı okunabilir kısa metne çevirir (ör. "A♠", "10♥").
 */
function formatCard(card) {
  return card ? `${card.r}${card.s}` : '🂠';
}

function formatHand(cards, { hideSecond = false } = {}) {
  if (!Array.isArray(cards) || cards.length === 0) return '-';
  if (hideSecond && cards.length >= 2) {
    return `\`${formatCard(cards[0])}\` \`🂠\``;
  }
  return cards.map((c) => `\`${formatCard(c)}\``).join(' ');
}

/**
 * Kasa elini config kurallarına göre oynar (17 altı çeker; DEALER_HITS_SOFT_17 ise yumuşak 17'de de çeker).
 */
function playDealerHand(dealerCards, shoe, cursor, cfg = gamesConfig.GAMES.blackjack) {
  const hand = [...dealerCards];
  let idx = cursor;
  while (idx < shoe.length) {
    const ev = evaluateBlackjackHand(hand);
    if (ev.total < 17 || (cfg.DEALER_HITS_SOFT_17 && ev.total === 17 && ev.isSoft)) {
      hand.push(shoe[idx]);
      idx += 1;
    } else {
      break;
    }
  }
  return { dealerHand: hand, nextCursor: idx };
}

/**
 * Blackjack elini kurallara göre sonuçlandırır ve brüt dönüş çarpanını döndürür.
 * - Doğal 21'e 21 her zaman berabere (push = 1.0x)
 * - Doğal Blackjack 6:5 (1.2 net -> 2.2x brüt)
 * - DEALER_WINS_TIE_BELOW (19): 17-18 berabere kasa kazanır; 19/20/21 berabere iade (push)
 */
function settleBlackjackHands(playerCards, dealerCards, cfg = gamesConfig.GAMES.blackjack) {
  const p = evaluateBlackjackHand(playerCards);
  const d = evaluateBlackjackHand(dealerCards);

  if (p.isBust) {
    return { outcome: 'bust', multiplier: 0, playerEval: p, dealerEval: d };
  }
  if (p.isBlackjack && d.isBlackjack) {
    return { outcome: 'push', multiplier: 1.0, playerEval: p, dealerEval: d };
  }
  if (p.isBlackjack) {
    return { outcome: 'blackjack', multiplier: 1 + Number(cfg.BLACKJACK_PAYS ?? 1.2), playerEval: p, dealerEval: d };
  }
  if (d.isBlackjack) {
    return { outcome: 'dealer_blackjack', multiplier: 0, playerEval: p, dealerEval: d };
  }
  if (d.isBust) {
    return { outcome: 'win', multiplier: 2.0, playerEval: p, dealerEval: d };
  }
  if (p.total > d.total) {
    return { outcome: 'win', multiplier: 2.0, playerEval: p, dealerEval: d };
  }
  if (p.total < d.total) {
    return { outcome: 'lose', multiplier: 0, playerEval: p, dealerEval: d };
  }

  // Eşitlik durumu: 21'e 21 her zaman berabere; DEALER_WINS_TIE_BELOW altındaki berabere kasa lehine
  const tieFloor = Number(cfg.DEALER_WINS_TIE_BELOW ?? 0);
  if (p.total < 21 && p.total < tieFloor) {
    return { outcome: 'tie_house', multiplier: 0, playerEval: p, dealerEval: d };
  }
  return { outcome: 'push', multiplier: 1.0, playerEval: p, dealerEval: d };
}

/**
 * 6 deste / H17 / No-Split için standart Blackjack temel stratejisi (Monte Carlo ölçümü için).
 */
function getBasicStrategyAction(playerCards, dealerUpCard, { canDouble = true } = {}) {
  const ev = evaluateBlackjackHand(playerCards);
  const up = cardRankNumericValue(dealerUpCard.r); // 2..11 (11 = A)
  const allowDouble = canDouble && playerCards.length === 2;

  if (ev.isSoft) {
    if (ev.total >= 19) return 'stand';
    if (ev.total === 18) {
      if (up >= 2 && up <= 6) return allowDouble ? 'double' : 'stand';
      if (up === 7 || up === 8) return 'stand';
      return 'hit';
    }
    if (ev.total === 17) {
      if (up >= 3 && up <= 6) return allowDouble ? 'double' : 'hit';
      return 'hit';
    }
    if (ev.total === 15 || ev.total === 16) {
      if (up >= 4 && up <= 6) return allowDouble ? 'double' : 'hit';
      return 'hit';
    }
    if (ev.total === 13 || ev.total === 14) {
      if (up === 5 || up === 6) return allowDouble ? 'double' : 'hit';
      return 'hit';
    }
    return 'hit';
  }

  // Sert el (hard total)
  if (ev.total >= 17) return 'stand';
  if (ev.total >= 13 && ev.total <= 16) {
    return up >= 2 && up <= 6 ? 'stand' : 'hit';
  }
  if (ev.total === 12) {
    return up >= 4 && up <= 6 ? 'stand' : 'hit';
  }
  if (ev.total === 11) {
    return allowDouble ? 'double' : 'hit';
  }
  if (ev.total === 10) {
    return up >= 2 && up <= 9 && allowDouble ? 'double' : 'hit';
  }
  if (ev.total === 9) {
    return up >= 3 && up <= 6 && allowDouble ? 'double' : 'hit';
  }
  return 'hit';
}

// =========================================================================
// TAÇ ROKETİ (CRASH) SUNUCU SAATİ MATEMATİĞİ
// =========================================================================

/**
 * Geçen süreye (saniye) göre Taç Roketi çarpanını hesaplar: m(t) = e^(growthRate * t).
 */
function computeRocketMultiplierAt(elapsedSec, cfg = gamesConfig.GAMES.roket) {
  const t = Math.max(0, Number(elapsedSec) || 0);
  const k = Number(cfg.GROWTH_RATE ?? 0.065);
  const maxMult = Number(cfg.MAX_MULT ?? 1000);
  const raw = Math.floor(100 * Math.exp(k * t)) / 100;
  return Math.min(maxMult, Math.max(1.0, Number(raw.toFixed(2))));
}

/**
 * Verilen hedef çarpana ulaşmak için gereken milisaniye süresini hesaplar.
 */
function computeRocketElapsedMsForMultiplier(targetMult, cfg = gamesConfig.GAMES.roket) {
  const m = Number(targetMult);
  if (!Number.isFinite(m) || m <= 1.0) return 0;
  const k = Number(cfg.GROWTH_RATE ?? 0.065);
  return Math.ceil((Math.log(m) / k) * 1000);
}

// =========================================================================
// MAYIN (4x4) ÇARPAN FORMÜLÜ
// =========================================================================

/**
 * Mayın çarpanı: (1 - HOUSE_EDGE) * Π_{i=0..k-1} ((gridSize - i) / (gridSize - mineCount - i))
 * Her k >= 1 adımında teorik RTP = %95 (1 - HOUSE_EDGE) garantilidir.
 */
function computeMinesMultiplier(revealedCount, mineCount, cfg = gamesConfig.GAMES.mayin) {
  const k = Math.floor(Number(revealedCount) || 0);
  const m = Math.floor(Number(mineCount) || cfg.DEFAULT_MINES || 3);
  const n = Math.floor(Number(cfg.GRID_SIZE) || 16);
  const houseEdge = Number(cfg.HOUSE_EDGE_PCT ?? 5) / 100;

  if (k <= 0) return 1.0;
  if (m < 1 || m >= n || k > n - m) return 0;

  let product = 1.0;
  for (let i = 0; i < k; i += 1) {
    product *= (n - i) / (n - m - i);
  }
  const exact = (1 - houseEdge) * product;
  // 4 ondalık hassasiyetle aşağı yuvarla (BigInt multiplyBetDown ile birebir tutarlı)
  return Math.floor(exact * 10_000) / 10_000;
}

// =========================================================================
// TEORİK RTP YARDIMCILARI (BİLGİ KARTI & DOĞRULAMA İÇİN)
// =========================================================================

function computeSlotTheoreticalStats(symbols = gamesConfig.GAMES.slot.SYMBOLS) {
  const totalW = symbols.reduce((s, x) => s + Number(x.weight), 0);
  const totalCombos = totalW * totalW * totalW;
  let evNum = 0;
  let hitCombos = 0;
  let winGte1Combos = 0;

  for (const sym of symbols) {
    const c = Number(sym.weight);
    const triple = c * c * c;
    const pair = 3 * c * c * (totalW - c);
    evNum += triple * Number(sym.tripleMult) + pair * Number(sym.pairMult);
    if (Number(sym.tripleMult) > 0) hitCombos += triple;
    if (Number(sym.pairMult) > 0) hitCombos += pair;
    if (Number(sym.tripleMult) >= 1) winGte1Combos += triple;
    if (Number(sym.pairMult) >= 1) winGte1Combos += pair;
  }

  return {
    rtpPct: Number(((evNum / totalCombos) * 100).toFixed(3)),
    hitFreqPct: Number(((hitCombos / totalCombos) * 100).toFixed(2)),
    winGte1FreqPct: Number(((winGte1Combos / totalCombos) * 100).toFixed(2)),
  };
}

function computeWheelTheoreticalStats(slices = gamesConfig.GAMES.cark.SLICES) {
  const totalW = slices.reduce((s, x) => s + Number(x.weight), 0);
  let evNum = 0;
  let winGte1W = 0;
  for (const sl of slices) {
    evNum += Number(sl.weight) * Number(sl.mult);
    if (Number(sl.mult) >= 1) winGte1W += Number(sl.weight);
  }
  return {
    rtpPct: Number(((evNum / totalW) * 100).toFixed(3)),
    winFreqPct: Number(((winGte1W / totalW) * 100).toFixed(2)),
  };
}

module.exports = {
  multiplyBetDown,
  computePayoutCapInfo,
  parseBetInput,
  cardRankNumericValue,
  evaluateBlackjackHand,
  formatCard,
  formatHand,
  playDealerHand,
  settleBlackjackHands,
  getBasicStrategyAction,
  computeRocketMultiplierAt,
  computeRocketElapsedMsForMultiplier,
  computeMinesMultiplier,
  computeSlotTheoreticalStats,
  computeWheelTheoreticalStats,
};
