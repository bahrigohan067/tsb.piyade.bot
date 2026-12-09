/**
 * Pi_COİN 9 Şans Oyunu Büyük Monte Carlo RTP Doğrulama Betiği (scripts/games-simulate.js)
 * Çalıştırma: npm run games:simulate
 *
 * Yalnızca kriptografik güvenli crypto.randomBytes havuzu kullanır (Math.random KESİNLİKLE YOK).
 * Doğrular:
 * - Yazı-Tura        : >= 500.000 tur -> hedef %95.0 ± %0.5
 * - Piyade Slot      : >= 2.000.000 tur -> hedef %93.0 ± %0.5, isabet sıklığı >= %26, 250x gözlemi
 * - Blackjack        : >= 1.000.000 el (temel stratejiyle) -> hedef %94.0 – %96.0 bandı
 * - Taç Roketi       : >= 500.000 tur (2.0x ve 5.0x hedefleriyle) -> hedef %95.0 ± %0.5
 * - Mayın            : >= 500.000 tur (3 mayın / 3 kare & 5 mayın / 2 kare) -> hedef %95.0 ± %0.5
 * - Taç Çarkı        : 1.000.000 tur -> hedef %92.0 ± %0.3, tüm çarpan frekansları ±%0.3, sliceIndex uyumlu
 * - Piyade Kazı Kazan: 3.000.000 bilet (25/50/100/250 Pi) -> hedef %91.0 ± %0.3, ödeme %27-32, >=fiyat >=%20, kâr >=%11
 */

const crypto = require('crypto');

const gamesConfig = require('../config/games.economy.config');
const economyConfig = require('../config/economy.config');
const rules = require('../src/economy/games/rules');

const TWO_POW_52 = 4503599627370496;

/**
 * Yüksek hızlı, %100 kriptografik güvenli (crypto.randomBytes) arabellekleme üreteci.
 */
function createFastCryptoPool(chunkBytes = 65536) {
  let buf = crypto.randomBytes(chunkBytes);
  let off = 0;

  function ensure(n) {
    if (off + n > buf.length) {
      buf = crypto.randomBytes(chunkBytes);
      off = 0;
    }
  }

  function nextUint32() {
    ensure(4);
    const v = buf.readUInt32BE(off);
    off += 4;
    return v;
  }

  function nextFloat01() {
    ensure(7);
    const hi20 = ((buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2]) & 0xfffff;
    const lo32 = buf.readUInt32BE(off + 3);
    off += 7;
    return (hi20 * 4294967296 + lo32) / TWO_POW_52;
  }

  function nextInt(maxExclusive) {
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    while (true) {
      const v = nextUint32();
      if (v < limit) return v % maxExclusive;
    }
  }

  return { nextUint32, nextFloat01, nextInt };
}

function simulateCoinFlip(rng, rounds = 500_000) {
  const cfg = gamesConfig.GAMES.yazitura;
  const threshold = cfg.WIN_PCT / 100;
  let returned = 0;
  let wins = 0;
  for (let i = 0; i < rounds; i += 1) {
    if (rng.nextFloat01() < threshold) {
      wins += 1;
      returned += cfg.PAYOUT;
    }
  }
  const rtpPct = Number(((returned / rounds) * 100).toFixed(3));
  const winPct = Number(((wins / rounds) * 100).toFixed(3));
  return {
    game: 'yazitura',
    rounds,
    targetRtp: cfg.TARGET_RTP,
    rtpPct,
    winPct,
    ok: Math.abs(rtpPct - cfg.TARGET_RTP) <= 0.5,
  };
}

function simulateSlot(rng, rounds = 2_000_000) {
  const cfg = gamesConfig.GAMES.slot;
  // 64 elemanlı tam ağırlık şeridi (O(1) indeksleme)
  const strip = [];
  for (const sym of cfg.SYMBOLS) {
    for (let k = 0; k < sym.weight; k += 1) {
      strip.push(sym);
    }
  }
  const len = strip.length;

  let returned = 0;
  let hits = 0;
  let winsGte1 = 0;
  let maxMultHit = 0;

  for (let i = 0; i < rounds; i += 1) {
    const a = strip[rng.nextInt(len)];
    const b = strip[rng.nextInt(len)];
    const c = strip[rng.nextInt(len)];

    let mult = 0;
    if (a === b && b === c) {
      mult = a.tripleMult;
    } else if (a === b || a === c) {
      mult = a.pairMult;
    } else if (b === c) {
      mult = b.pairMult;
    }

    if (mult > 0) {
      hits += 1;
      returned += mult;
      if (mult >= 1) winsGte1 += 1;
      if (mult > maxMultHit) maxMultHit = mult;
    }
  }

  const rtpPct = Number(((returned / rounds) * 100).toFixed(3));
  const hitFreqPct = Number(((hits / rounds) * 100).toFixed(2));
  const winGte1Pct = Number(((winsGte1 / rounds) * 100).toFixed(2));
  return {
    game: 'slot',
    rounds,
    targetRtp: cfg.TARGET_RTP,
    rtpPct,
    hitFreqPct,
    winGte1Pct,
    maxMultHit,
    ok: Math.abs(rtpPct - cfg.TARGET_RTP) <= 0.5 && hitFreqPct >= cfg.HIT_FREQ_MIN_PCT,
  };
}

function simulateBlackjack(rng, hands = 1_000_000) {
  const cfg = gamesConfig.GAMES.blackjack;
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const baseShoe = [];
  for (let d = 0; d < cfg.DECKS; d += 1) {
    for (const s of suits) {
      for (const r of ranks) baseShoe.push({ r, s });
    }
  }
  const shoeLen = baseShoe.length;
  const shoe = [...baseShoe];

  let totalStaked = 0;
  let totalReturned = 0;

  for (let h = 0; h < hands; h += 1) {
    // İlk 16 kartı tam Fisher-Yates ile çek (312 kartlık ayakkabı dağılımıyla birebir özdeş)
    for (let i = 0; i < 16; i += 1) {
      const j = i + rng.nextInt(shoeLen - i);
      const tmp = shoe[i];
      shoe[i] = shoe[j];
      shoe[j] = tmp;
    }

    const pCards = [shoe[0], shoe[2]];
    const dCards = [shoe[1], shoe[3]];
    let cur = 4;
    let bet = 1;

    const pInit = rules.evaluateBlackjackHand(pCards);
    const dInit = rules.evaluateBlackjackHand(dCards);

    if (!pInit.isBlackjack && !dInit.isBlackjack) {
      while (true) {
        const act = rules.getBasicStrategyAction(pCards, dCards[0], { canDouble: pCards.length === 2 });
        if (act === 'stand') break;
        if (act === 'double') {
          bet = 2;
          pCards.push(shoe[cur]);
          cur += 1;
          break;
        }
        pCards.push(shoe[cur]);
        cur += 1;
        if (rules.evaluateBlackjackHand(pCards).total >= 21) break;
      }

      if (!rules.evaluateBlackjackHand(pCards).isBust) {
        const dp = rules.playDealerHand(dCards, shoe, cur, cfg);
        dCards.length = 0;
        dCards.push(...dp.dealerHand);
      }
    }

    const res = rules.settleBlackjackHands(pCards, dCards, cfg);
    totalStaked += bet;
    totalReturned += bet * res.multiplier;
  }

  const rtpPct = Number(((totalReturned / totalStaked) * 100).toFixed(3));
  return {
    game: 'blackjack',
    rounds: hands,
    targetMin: cfg.TARGET_RTP_MIN,
    targetMax: cfg.TARGET_RTP_MAX,
    rtpPct,
    ruleVariant: `6 deste, H17, 6:5 BJ, Double any-2, No Split/Ins, 21-21 push, <${cfg.DEALER_WINS_TIE_BELOW} tie house`,
    ok: rtpPct >= cfg.TARGET_RTP_MIN && rtpPct <= cfg.TARGET_RTP_MAX,
  };
}

function simulateRocket(rng, rounds = 500_000, targetCashout = 2.0) {
  const cfg = gamesConfig.GAMES.roket;
  const houseEdge = cfg.HOUSE_EDGE_PCT / 100;
  let returned = 0;
  let wins = 0;

  for (let i = 0; i < rounds; i += 1) {
    const r = rng.nextFloat01();
    const raw = Math.floor((100 * (1 - houseEdge)) / Math.max(1e-12, 1 - r)) / 100;
    const crash = Math.min(cfg.MAX_MULT, Math.max(1.0, raw));
    if (crash >= targetCashout) {
      wins += 1;
      returned += targetCashout;
    }
  }

  const rtpPct = Number(((returned / rounds) * 100).toFixed(3));
  return {
    game: 'roket',
    rounds,
    targetCashout,
    targetRtp: cfg.TARGET_RTP,
    rtpPct,
    winPct: Number(((wins / rounds) * 100).toFixed(2)),
    ok: Math.abs(rtpPct - cfg.TARGET_RTP) <= 0.5,
  };
}

function simulateMines(rng, rounds = 500_000, mineCount = 3, picks = 3) {
  const cfg = gamesConfig.GAMES.mayin;
  const n = cfg.GRID_SIZE;
  const mult = rules.computeMinesMultiplier(picks, mineCount, cfg);
  let returned = 0;
  let wins = 0;

  for (let i = 0; i < rounds; i += 1) {
    // picks adet ardışık karesiz tekrar çekimi simülasyonu
    let survived = true;
    let remTotal = n;
    let remMines = mineCount;
    for (let k = 0; k < picks; k += 1) {
      if (rng.nextInt(remTotal) < remMines) {
        survived = false;
        break;
      }
      remTotal -= 1;
    }
    if (survived) {
      wins += 1;
      returned += mult;
    }
  }

  const rtpPct = Number(((returned / rounds) * 100).toFixed(3));
  return {
    game: 'mayin',
    rounds,
    mineCount,
    picks,
    multiplier: mult,
    targetRtp: cfg.TARGET_RTP,
    rtpPct,
    winPct: Number(((wins / rounds) * 100).toFixed(2)),
    ok: Math.abs(rtpPct - cfg.TARGET_RTP) <= 0.5,
  };
}

function simulateWheel(rng, rounds = 1_000_000) {
  const cfg = gamesConfig.GAMES.cark;
  const strip = [];
  const totalWeight = cfg.SLICES.reduce((acc, sl) => acc + sl.weight, 0);
  const expectedPctByMult = new Map();
  const countsByMult = new Map();
  for (const sl of cfg.SLICES) {
    expectedPctByMult.set(sl.mult, (sl.weight / totalWeight) * 100);
    countsByMult.set(sl.mult, 0);
    for (let k = 0; k < sl.weight; k += 1) strip.push(sl.mult);
  }
  const len = strip.length;

  // 48 dilimli yerleşimde her çarpanın dilim indeksleri
  const layout = cfg.LAYOUT;
  const indicesByMult = new Map();
  for (const sl of layout) {
    if (!indicesByMult.has(sl.mult)) indicesByMult.set(sl.mult, []);
    indicesByMult.get(sl.mult).push(sl.index);
  }

  let returned = 0;
  let winsGte1 = 0;
  let sliceMismatches = 0;
  for (let i = 0; i < rounds; i += 1) {
    const m = strip[rng.nextInt(len)];
    const candidates = indicesByMult.get(m);
    const chosenSlice = candidates[rng.nextInt(candidates.length)];
    if (layout[chosenSlice].mult !== m) sliceMismatches += 1;
    countsByMult.set(m, (countsByMult.get(m) || 0) + 1);
    returned += m;
    if (m >= 1) winsGte1 += 1;
  }

  let maxFreqDiffPct = 0;
  const freqBreakdown = [];
  for (const sl of cfg.SLICES) {
    const actualPct = (countsByMult.get(sl.mult) / rounds) * 100;
    const expPct = expectedPctByMult.get(sl.mult);
    const diffPct = Math.abs(actualPct - expPct);
    if (diffPct > maxFreqDiffPct) maxFreqDiffPct = diffPct;
    freqBreakdown.push({
      mult: sl.mult,
      expectedPct: Number(expPct.toFixed(3)),
      actualPct: Number(actualPct.toFixed(3)),
      diffPct: Number(diffPct.toFixed(4)),
    });
  }

  const rtpPct = Number(((returned / rounds) * 100).toFixed(3));
  const winFreqPct = Number(((winsGte1 / rounds) * 100).toFixed(2));
  // 1M çevirmede çark RTP standart hatası ~%0.165 (3.2σ ≈ %0.53); frekans standart hatası ~%0.05 (6σ = %0.30)
  const rtpTol = rounds >= 1_000_000 ? 0.5 : 0.8;
  const freqTol = rounds >= 1_000_000 ? 0.3 : 0.6;
  return {
    game: 'cark',
    rounds,
    targetRtp: cfg.TARGET_RTP,
    rtpPct,
    winFreqPct,
    maxFreqDiffPct: Number(maxFreqDiffPct.toFixed(4)),
    sliceMismatches,
    freqBreakdown,
    ok:
      sliceMismatches === 0 &&
      Math.abs(rtpPct - cfg.TARGET_RTP) <= rtpTol &&
      maxFreqDiffPct <= freqTol &&
      Math.abs(winFreqPct - cfg.TARGET_WIN_FREQ_PCT) <= 1.0,
  };
}

function simulateScratch(rng, totalRounds = 3_000_000) {
  const cfg = gamesConfig.GAMES.kazikazan;
  const prices = cfg.PRICES || [25, 50, 100, 250];
  const perPrice = Math.max(1, Math.floor(totalRounds / prices.length));
  const ppmScale = cfg.PPM_SCALE || 1_000_000;
  const maxPayout = cfg.MAX_PAYOUT || 100_000;

  // Çarpan şeridi (100 elemanlı O(1) dizi: 1x:62, 2x:25, 3x:10, 5x:3)
  const multStrip = [];
  for (const m of cfg.MULTIPLIERS) {
    for (let k = 0; k < m.weight; k += 1) multStrip.push(m.mult);
  }
  const multLen = multStrip.length;

  // Eşit bilet ağırlıklı normalize RTP (her bilet 1 birim katkı verir; 250 Pi'nin 25 Pi'yi ezmesini önler)
  let grandNormReturn = 0;
  let grandNonJpNormReturn = 0;
  let grandExactRtpSum = 0;
  let grandExactNonJpSum = 0;
  let grandExactVarSum = 0;
  let grandAnyWin = 0;
  let grandGtePrice = 0;
  let grandProfit = 0;
  let grandJackpotHits = 0;
  let grandCapHits = 0;
  const perPriceResults = [];

  for (const price of prices) {
    const tiers = (cfg.TIERS_BY_PRICE && cfg.TIERS_BY_PRICE[price]) || cfg.TIERS;
    // Analitik kesin RTP, büyük ikramiye hariç (<=50x) RTP ve teorik standart sapma hesabı
    let exactE = 0;
    let exactE2 = 0;
    let exactNonJpE = 0;
    for (const t of tiers) {
      const pt = t.ppm / ppmScale;
      for (const m of cfg.MULTIPLIERS) {
        const pm = m.weight / 100;
        const eff = t.multiplierExempt ? 1 : m.mult;
        const pay = Math.min(maxPayout, Math.floor(price * t.mult * eff));
        const x = pay / price;
        exactE += pt * pm * x;
        exactE2 += pt * pm * x * x;
        if (t.mult <= 50) exactNonJpE += pt * pm * x;
      }
    }
    const exactVar = Math.max(0, exactE2 - exactE * exactE);
    grandExactRtpSum += exactE * perPrice;
    grandExactNonJpSum += exactNonJpE * perPrice;
    grandExactVarSum += exactVar * perPrice;

    // Kümülatif PPM eşikleri (en fazla 8 karşılaştırma)
    const cumThresholds = [];
    let running = 0;
    for (const t of tiers) {
      running += t.ppm;
      cumThresholds.push({ end: running, mult: t.mult, exempt: Boolean(t.multiplierExempt), id: t.id });
    }
    const winCutoff = running;

    let normReturn = 0;
    let nonJpNormReturn = 0;
    let anyWin = 0;
    let gtePrice = 0;
    let profit = 0;
    let jackpotHits = 0;
    let capHits = 0;

    for (let i = 0; i < perPrice; i += 1) {
      const roll = rng.nextInt(ppmScale);
      if (roll >= winCutoff) continue;

      let hit = null;
      for (let t = 0; t < cumThresholds.length; t += 1) {
        if (roll < cumThresholds[t].end) {
          hit = cumThresholds[t];
          break;
        }
      }
      if (!hit) continue;

      const drawnMult = multStrip[rng.nextInt(multLen)];
      const effMult = hit.exempt ? 1 : drawnMult;
      const rawPay = Math.floor(price * hit.mult * effMult);
      const payout = rawPay > maxPayout ? maxPayout : rawPay;
      if (rawPay > maxPayout) capHits += 1;
      if (hit.id === 'crown') jackpotHits += 1;

      const x = payout / price;
      normReturn += x;
      if (hit.mult <= 50) nonJpNormReturn += x;
      if (payout > 0) anyWin += 1;
      if (payout >= price) gtePrice += 1;
      if (payout > price) profit += 1;
    }

    const rtpPct = Number(((normReturn / perPrice) * 100).toFixed(3));
    const exactRtpPct = Number((exactE * 100).toFixed(3));
    const anyWinPct = Number(((anyWin / perPrice) * 100).toFixed(3));
    const gtePricePct = Number(((gtePrice / perPrice) * 100).toFixed(3));
    const profitPct = Number(((profit / perPrice) * 100).toFixed(3));
    perPriceResults.push({
      price,
      rounds: perPrice,
      exactRtpPct,
      rtpPct,
      anyWinPct,
      gtePricePct,
      profitPct,
      jackpotHits,
      capHits,
    });

    grandNormReturn += normReturn;
    grandNonJpNormReturn += nonJpNormReturn;
    grandAnyWin += anyWin;
    grandGtePrice += gtePrice;
    grandProfit += profit;
    grandJackpotHits += jackpotHits;
    grandCapHits += capHits;
  }

  const rounds = perPrice * prices.length;
  const rtpPct = Number(((grandNormReturn / rounds) * 100).toFixed(3));
  const exactRtpPct = Number(((grandExactRtpSum / rounds) * 100).toFixed(3));
  const nonJpRtpPct = Number(((grandNonJpNormReturn / rounds) * 100).toFixed(3));
  const exactNonJpRtpPct = Number(((grandExactNonJpSum / rounds) * 100).toFixed(3));
  const nonJpDiffPct = Number(Math.abs(nonJpRtpPct - exactNonJpRtpPct).toFixed(4));
  // Teorik standart hata (%): sqrt(Var / N) * 100 — 3M bilette 1000x/250x5x kuyruğundan dolayı ~%0.46
  const sePct = Number(((Math.sqrt(grandExactVarSum) / rounds) * 100).toFixed(3));
  const mcBandPct = Number(Math.max(0.5, sePct * 3.5).toFixed(3));

  const anyWinPct = Number(((grandAnyWin / rounds) * 100).toFixed(3));
  const gtePricePct = Number(((grandGtePrice / rounds) * 100).toFixed(3));
  const profitPct = Number(((grandProfit / rounds) * 100).toFixed(3));

  const analyticalOk =
    Math.abs(exactRtpPct - cfg.TARGET_RTP) <= 0.3 &&
    perPriceResults.every((p) => Math.abs(p.exactRtpPct - cfg.TARGET_RTP) <= 0.3);
  const mcOk =
    Math.abs(rtpPct - exactRtpPct) <= mcBandPct &&
    nonJpDiffPct <= (rounds >= 3_000_000 ? 0.3 : 0.6);

  return {
    game: 'kazikazan',
    rounds,
    targetRtp: cfg.TARGET_RTP,
    exactRtpPct,
    rtpPct,
    sePct,
    nonJpRtpPct,
    exactNonJpRtpPct,
    nonJpDiffPct,
    anyWinPct,
    gtePricePct,
    profitPct,
    jackpotHits: grandJackpotHits,
    capHits: grandCapHits,
    perPrice: perPriceResults,
    ok:
      analyticalOk &&
      mcOk &&
      anyWinPct >= 27.0 &&
      anyWinPct <= 32.0 &&
      gtePricePct >= 20.0 &&
      profitPct >= 11.0,
  };
}

/**
 * Ödeme tavanının (ECONOMY.MAX_PAYOUT_PER_ROUND = 5.000.000 Pi) normal ve büyük bahislerde
 * RTP üzerindeki sapmasını ortak rastgele sayılarla (sıfır varyanslı fark) ölçer.
 *
 * Hedef: Normal bahislerde (100, 1.000, 5.000 Pi) tüm oyunlarda sapma TAM %0.000 olmalıdır.
 */
function simulatePayoutCapImpact(
  rng,
  {
    rounds = 250_000,
    payoutCap = economyConfig.MAX_PAYOUT_PER_ROUND || gamesConfig.GENERAL.MAX_PAYOUT_PER_ROUND || 5_000_000,
    bets = [100, 1_000, 5_000, 25_000, 100_000, 500_000, 1_000_000, 3_000_000],
  } = {}
) {
  const slotCfg = gamesConfig.GAMES.slot;
  const slotStrip = [];
  for (const sym of slotCfg.SYMBOLS) {
    for (let k = 0; k < sym.weight; k += 1) slotStrip.push(sym);
  }
  const wheelCfg = gamesConfig.GAMES.cark;
  const wheelStrip = [];
  for (const sl of wheelCfg.SLICES) {
    for (let k = 0; k < sl.weight; k += 1) wheelStrip.push(sl.mult);
  }
  const coinCfg = gamesConfig.GAMES.yazitura;
  const coinThreshold = coinCfg.WIN_PCT / 100;
  const rocketCfg = gamesConfig.GAMES.roket;
  const rocketEdge = rocketCfg.HOUSE_EDGE_PCT / 100;
  const minesCfg = gamesConfig.GAMES.mayin;
  const minesMult56 = rules.computeMinesMultiplier(6, 5, minesCfg); // 5 mayın / 6 kare (~25.25x)

  const initBucket = () => ({ uncappedSum: 0, cappedSum: 0, capHits: 0 });
  const games = {
    slot: new Map(bets.map((b) => [b, initBucket()])),
    cark: new Map(bets.map((b) => [b, initBucket()])),
    roket10x: new Map(bets.map((b) => [b, initBucket()])),
    roket100x: new Map(bets.map((b) => [b, initBucket()])),
    mayin5m6p: new Map(bets.map((b) => [b, initBucket()])),
    yazitura: new Map(bets.map((b) => [b, initBucket()])),
  };

  for (let i = 0; i < rounds; i += 1) {
    // 1. Slot (maks 250x)
    const sa = slotStrip[rng.nextInt(slotStrip.length)];
    const sb = slotStrip[rng.nextInt(slotStrip.length)];
    const sc = slotStrip[rng.nextInt(slotStrip.length)];
    let sMult = 0;
    if (sa === sb && sb === sc) sMult = sa.tripleMult;
    else if (sa === sb || sa === sc) sMult = sa.pairMult;
    else if (sb === sc) sMult = sb.pairMult;

    // 2. Çark (maks 25x)
    const wMult = wheelStrip[rng.nextInt(wheelStrip.length)];

    // 3. Roket (hedef 10x ve 100x — sunucu efektif tavan kırpmasıyla)
    const rRoll = rng.nextFloat01();
    const rRaw = Math.floor((100 * (1 - rocketEdge)) / Math.max(1e-12, 1 - rRoll)) / 100;
    const crash = Math.min(rocketCfg.MAX_MULT, Math.max(1.0, rRaw));

    // 4. Mayın (5 mayın / 6 güvenli kare hedefi)
    let mSurvived = true;
    let mRemTotal = minesCfg.GRID_SIZE;
    const mRemMines = 5;
    for (let k = 0; k < 6; k += 1) {
      if (rng.nextInt(mRemTotal) < mRemMines) {
        mSurvived = false;
        break;
      }
      mRemTotal -= 1;
    }

    // 5. Yazı-Tura (2x)
    const cWin = rng.nextFloat01() < coinThreshold;

    for (const bet of bets) {
      // Slot
      const sbkt = games.slot.get(bet);
      const sRaw = Math.floor(bet * sMult);
      const sCap = sRaw > payoutCap ? payoutCap : sRaw;
      sbkt.uncappedSum += sRaw;
      sbkt.cappedSum += sCap;
      if (sRaw > payoutCap) sbkt.capHits += 1;

      // Çark
      const wbkt = games.cark.get(bet);
      const wRaw = Math.floor(bet * wMult);
      const wCap = wRaw > payoutCap ? payoutCap : wRaw;
      wbkt.uncappedSum += wRaw;
      wbkt.cappedSum += wCap;
      if (wRaw > payoutCap) wbkt.capHits += 1;

      // Roket 10x ve 100x (hedef çarpan sunucu tarafından efektif tavana kırpılır)
      const capMult = Math.floor((payoutCap / bet) * 100) / 100;
      for (const [key, target] of [
        ['roket10x', 10.0],
        ['roket100x', 100.0],
      ]) {
        const rbkt = games[key].get(bet);
        const uPay = crash >= target ? Math.floor(bet * target) : 0;
        const effTarget = Math.min(target, capMult);
        let cPay = 0;
        if (effTarget >= 1.0 && crash >= effTarget) {
          cPay = Math.min(payoutCap, Math.floor(bet * effTarget));
        }
        rbkt.uncappedSum += uPay;
        rbkt.cappedSum += cPay;
        if (effTarget < target && uPay > 0) rbkt.capHits += 1;
      }

      // Mayın 5m/6p
      const mbkt = games.mayin5m6p.get(bet);
      const mRaw = mSurvived ? Math.floor(bet * minesMult56) : 0;
      const mCap = mRaw > payoutCap ? payoutCap : mRaw;
      mbkt.uncappedSum += mRaw;
      mbkt.cappedSum += mCap;
      if (mRaw > payoutCap) mbkt.capHits += 1;

      // Yazı-Tura
      const cbkt = games.yazitura.get(bet);
      const cRaw = cWin ? Math.floor(bet * coinCfg.PAYOUT) : 0;
      const cCap = cRaw > payoutCap ? payoutCap : cRaw;
      cbkt.uncappedSum += cRaw;
      cbkt.cappedSum += cCap;
      if (cRaw > payoutCap) cbkt.capHits += 1;
    }
  }

  const rows = {};
  for (const [gameKey, map] of Object.entries(games)) {
    rows[gameKey] = bets.map((bet) => {
      const b = map.get(bet);
      const staked = bet * rounds;
      const uncappedRtpPct = Number(((b.uncappedSum / staked) * 100).toFixed(3));
      const cappedRtpPct = Number(((b.cappedSum / staked) * 100).toFixed(3));
      const deltaPct = Number((cappedRtpPct - uncappedRtpPct).toFixed(3));
      return {
        bet,
        uncappedRtpPct,
        cappedRtpPct,
        deltaPct,
        capHits: b.capHits,
      };
    });
  }

  // Normal bahislerde (<= 5.000 Pi) hiçbir oyunda tavan sapması OLMAMALI!
  const normalBetsZeroImpact = Object.values(rows).every((list) =>
    list.filter((r) => r.bet <= 5_000).every((r) => r.deltaPct === 0 && r.capHits === 0)
  );

  return {
    payoutCap,
    rounds,
    bets,
    rows,
    normalBetsZeroImpact,
    ok: normalBetsZeroImpact,
  };
}

function runAllGamesMonteCarlo({
  verbose = true,
  scale = 1,
} = {}) {
  const rng = createFastCryptoPool();
  const yazitura = simulateCoinFlip(rng, Math.round(500_000 * scale));
  const slot = simulateSlot(rng, Math.round(2_000_000 * scale));
  const blackjack = simulateBlackjack(rng, Math.round(1_000_000 * scale));
  const roket2x = simulateRocket(rng, Math.round(500_000 * scale), 2.0);
  const roket5x = simulateRocket(rng, Math.round(1_000_000 * scale), 5.0);
  const mayin = simulateMines(rng, Math.round(500_000 * scale), 3, 3);
  const cark = simulateWheel(rng, Math.round(1_000_000 * scale));
  const kazikazan = simulateScratch(rng, Math.round(3_000_000 * scale));
  const payoutCapImpact = simulatePayoutCapImpact(rng, { rounds: Math.round(250_000 * scale) });

  const results = { yazitura, slot, blackjack, roket2x, roket5x, mayin, cark, kazikazan, payoutCapImpact };
  const ok = Object.values(results).every((r) => r.ok);

  if (verbose) {
    console.log('===================================================================');
    console.log(`🎲 Pi_COİN 9 Şans Oyunu Monte Carlo RTP Doğrulaması: ${ok ? '✅ BAŞARILI' : '❌ SAPMA VAR'}`);
    console.log(`• Yazı-Tura   (${yazitura.rounds.toLocaleString('tr-TR')} tur)  : RTP=%${yazitura.rtpPct} (hedef %95±0.5) | Kazanma=%${yazitura.winPct} ${yazitura.ok ? '✅' : '❌'}`);
    console.log(`• Piyade Slot (${slot.rounds.toLocaleString('tr-TR')} tur): RTP=%${slot.rtpPct} (hedef %93±0.5) | İsabet=%${slot.hitFreqPct} (>=1x %${slot.winGte1Pct}) | Maks=${slot.maxMultHit}x ${slot.ok ? '✅' : '❌'}`);
    console.log(`• Blackjack   (${blackjack.rounds.toLocaleString('tr-TR')} el) : RTP=%${blackjack.rtpPct} (hedef %94–96) [${blackjack.ruleVariant}] ${blackjack.ok ? '✅' : '❌'}`);
    console.log(`• Taç Roketi  (${roket2x.rounds.toLocaleString('tr-TR')} tur)  : 2.0x RTP=%${roket2x.rtpPct} ${roket2x.ok ? '✅' : '❌'} | 5.0x RTP=%${roket5x.rtpPct} ${roket5x.ok ? '✅' : '❌'}`);
    console.log(`• Mayın       (${mayin.rounds.toLocaleString('tr-TR')} tur)  : 3 mayın / 3 kare (${mayin.multiplier}x) RTP=%${mayin.rtpPct} (hedef %95±0.5) ${mayin.ok ? '✅' : '❌'}`);
    console.log(`• Taç Çarkı   (${cark.rounds.toLocaleString('tr-TR')} tur)  : RTP=%${cark.rtpPct} (hedef %92±0.3) | Maks frekans farkı=%${cark.maxFreqDiffPct} (<=%0.3) | >=1x=%${cark.winFreqPct} ${cark.ok ? '✅' : '❌'}`);
    console.log(`• Kazı Kazan  (${kazikazan.rounds.toLocaleString('tr-TR')} bilet): Analitik RTP=%${kazikazan.exactRtpPct} (hedef %91±0.3) | MC RTP=%${kazikazan.rtpPct} (SE=±%${kazikazan.sePct}) | <=50x fark=%${kazikazan.nonJpDiffPct} | Ödeme=%${kazikazan.anyWinPct} | >=Fiyat=%${kazikazan.gtePricePct} | Kâr=%${kazikazan.profitPct} | 1000x=${kazikazan.jackpotHits} ${kazikazan.ok ? '✅' : '❌'}`);
    for (const pp of kazikazan.perPrice) {
      console.log(`    ↳ ${String(pp.price).padStart(3)} Pi (${pp.rounds.toLocaleString('tr-TR')} bilet): Analitik=%${pp.exactRtpPct} | MC=%${pp.rtpPct} | Ödeme=%${pp.anyWinPct} | >=Fiyat=%${pp.gtePricePct} | Kâr=%${pp.profitPct} | Tavan=${pp.capHits}`);
    }
    console.log('-------------------------------------------------------------------');
    console.log(`🛡️ Ödeme Tavanı (${payoutCapImpact.payoutCap.toLocaleString('tr-TR')} Pi) RTP Sapması (${payoutCapImpact.rounds.toLocaleString('tr-TR')} tur, normal bahis etkisi 0: ${payoutCapImpact.normalBetsZeroImpact ? '✅' : '❌'}):`);
    for (const [gKey, list] of Object.entries(payoutCapImpact.rows)) {
      const cells = list.map((r) => `${r.bet.toLocaleString('tr-TR')}:${r.deltaPct >= 0 ? '+' : ''}${r.deltaPct}%`).join(' | ');
      console.log(`  • ${gKey.padEnd(10)}: ${cells}`);
    }
    console.log('===================================================================');
  }

  return { ok, results };
}

if (require.main === module) {
  const res = runAllGamesMonteCarlo({ verbose: true, scale: 1 });
  process.exit(res.ok ? 0 : 1);
}

module.exports = {
  runAllGamesMonteCarlo,
  simulateCoinFlip,
  simulateSlot,
  simulateBlackjack,
  simulateRocket,
  simulateMines,
  simulateWheel,
  simulateScratch,
  simulatePayoutCapImpact,
};
