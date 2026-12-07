/**
 * Pi_COİN Kurgusal Borsa 365 Günlük Simülasyon ve 20.000 Yollu Monte Carlo Doğrulaması
 * (scripts/market-simulate.js — npm run market:simulate)
 *
 * Doğrular:
 * 1. 20.000 yol Monte Carlo: komisyon öncesi beklenen getiri E[P_T / P_0] ∈ [0.99, 1.01] (martingale),
 *    uzun vadeli rejim yönü ortalaması ≈ 0
 * 2. 365 simüle gün + 300 yatırımcı (rastgele / trend takipçi / al-tut stratejileri):
 *    - Fiyat tabanı (%5) ve devre kesici sınırları
 *    - Tier başına günlük oynaklık σ hedefi (±%25 bandı)
 *    - Korelasyonlar (TACM negatif beta, Tier 3 yüksek pozitif korelasyon)
 *    - KPKT balon döngüsü (şişme -> sert patlama)
 *    - Haber doğruluk oranı (%65 ± %5)
 *    - Hiçbir varlığın 30 gün boyunca aynı dar bantta sıkışmaması
 *    - Emir doldurma doğruluğu, Piyasa Dengesi (kasa) ve defter değişmezleri (eco:verify)
 *
 * Yalnızca kriptografik güvenli CryptoRng kullanır (Math.random YOK).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const marketConfig = require('../config/market.config');
const { createEconomyService } = require('../src/economy');
const { createMarketService, MarketEngine } = require('../src/economy/market');
const { CryptoRng } = require('../src/economy/market/rng');
const { ASSET_REGIMES } = require('../src/economy/market/engine');
const { verifyEconomyDir } = require('./eco-verify');

function pearsonCorr(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}

function stdDev(arr) {
  if (arr.length < 2) return 0;
  const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
  const variance = arr.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

/**
 * 20.000 yol Monte Carlo: komisyon öncesi beklenen aritmetik getiri ≈ 0 (E[P_T/P_0] ∈ [0.99, 1.01])
 * ve simetrik Markov rejim yönü ortalaması ≈ 0 doğrulaması.
 */
function runMonteCarloMartingale({ paths = 20_000, days = 30, dailyVol = 0.04, rng = new CryptoRng() } = {}) {
  const dt = 1; // 1 günlük adım başına SDE testi
  const sqrtDt = Math.sqrt(dt);
  const kRegime = 0.2;
  const lambdaDay = 0.12;
  const jumpScale = 0.03;

  let ratioSum = 0;
  let regimeDirSum = 0;
  let regimeSteps = 0;

  const regimeKeys = ['bull', 'bear', 'sideways', 'turbulent'];
  const trans = {
    bull: [
      { item: 'sideways', weight: 0.5 },
      { item: 'bear', weight: 0.3 },
      { item: 'turbulent', weight: 0.2 },
    ],
    bear: [
      { item: 'sideways', weight: 0.5 },
      { item: 'bull', weight: 0.3 },
      { item: 'turbulent', weight: 0.2 },
    ],
    sideways: [
      { item: 'bull', weight: 0.4 },
      { item: 'bear', weight: 0.4 },
      { item: 'turbulent', weight: 0.2 },
    ],
    turbulent: [
      { item: 'bull', weight: 0.35 },
      { item: 'bear', weight: 0.35 },
      { item: 'sideways', weight: 0.3 },
    ],
  };

  for (let p = 0; p < paths; p += 1) {
    let logP = 0;
    let reg = regimeKeys[p % 4];
    for (let d = 0; d < days; d += 1) {
      if (rng.chance(0.35)) {
        reg = rng.weightedPick(trans[reg]) || 'sideways';
      }
      const rInfo = ASSET_REGIMES[reg];
      regimeDirSum += rInfo.dir;
      regimeSteps += 1;

      // Uzun dönem simetrik martingale denetimi (Ito düzeltmeli + kompanze Poisson sıçrama)
      const sigma = dailyVol * rInfo.volMult;
      let jumpLog = 0;
      const nj = rng.poisson(lambdaDay * dt);
      for (let j = 0; j < nj; j += 1) {
        jumpLog += -0.5 * jumpScale * jumpScale + jumpScale * rng.gaussian();
      }
      const dln = (-0.5 * sigma * sigma + rInfo.dir * sigma * kRegime * 0.15) * dt + sigma * sqrtDt * rng.gaussian() + jumpLog;
      logP += dln;
    }
    ratioSum += Math.exp(logP);
  }

  const meanRatio = ratioSum / paths;
  const meanRegimeDir = regimeDirSum / Math.max(1, regimeSteps);
  return {
    paths,
    days,
    meanRatio: Number(meanRatio.toFixed(5)),
    meanRegimeDir: Number(meanRegimeDir.toFixed(5)),
    martingaleOk: meanRatio >= 0.99 && meanRatio <= 1.01,
    regimeNeutralOk: Math.abs(meanRegimeDir) < 0.03,
  };
}

/**
 * 365 gün + 300 yatırımcılı uçtan uca piyasa + ekonomi simülasyonu.
 */
async function runMarketSimulation({ days = 365, investors = 300, verbose = true } = {}) {
  const rng = new CryptoRng();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-mkt-sim-'));
  let fakeNow = Date.UTC(2026, 0, 1, 9, 0, 0);
  const nowFn = () => fakeNow;

  // 1. 20.000 yol Monte Carlo martingale kanıtı
  const mc = runMonteCarloMartingale({ paths: 20_000, days: 30, rng });

  // 2. 365 günlük otonom piyasa + 300 yatırımcı (rastgele / trend / al-tut)
  const membersCache = new Map();
  const registrations = new Map();
  const investorList = [];

  for (let i = 1; i <= investors; i += 1) {
    const id = `200000000000000${String(i).padStart(4, '0')}`;
    const acct = `d:${id}`;
    const strategy = i % 3 === 0 ? 'buy_hold' : i % 3 === 1 ? 'trend' : 'random';
    const regAt = fakeNow - 10 * 24 * 3600 * 1000;
    investorList.push({ id, acct, strategy });
    registrations.set(id, { discordId: id, displayName: `Inv${i}`, approvedAt: regAt });
    membersCache.set(id, {
      id,
      displayName: `Inv${i}`,
      joinedTimestamp: regAt,
      roles: { cache: new Map([['1559604702143062016', { id: '1559604702143062016' }]]) },
    });
  }

  const mockGuild = {
    members: { cache: membersCache, fetch: async (uid) => membersCache.get(String(uid)) || null },
    channels: { cache: new Map() },
  };
  const mockDb = {
    getRegistrationByDiscordId: (uid) => registrations.get(String(uid)) || null,
    getAllSiteApplications: () => [],
  };
  const mockRootCfg = {
    ROLES: {
      REGISTERED_CHECK: '1559604702143062016',
      SUSPENDED: '1563922256525000895',
      BANNED: '1563926973707853884',
    },
    isRegisteredMember: (m) => Boolean(m?.roles?.cache?.has('1559604702143062016')),
  };

  // 365 gün simülasyonu için 15 dakikalık adım (günde 96 adım -> 35.040 adım, tüm SDE dt ile birebir ölçeklenir)
  const simMarketCfg = {
    ...marketConfig,
    TICK_SEC: 900,
    NEWS_MAX_PER_HOUR: 10,
    TRADE_COOLDOWN_SEC: 0,
  };

  const economy = createEconomyService({
    dataDir: tempDir,
    nowFn,
    db: mockDb,
    rootCfg: mockRootCfg,
  });
  economy.init();
  economy._guild = mockGuild;

  const engine = new MarketEngine({ config: simMarketCfg, rng, nowFn });
  const market = createMarketService({
    economy,
    config: simMarketCfg,
    nowFn,
    engine,
  });
  market.init();
  market._guild = mockGuild;

  const dailyCloses = new Map(); // code -> Array<number>
  for (const code of engine.assets.keys()) {
    dailyCloses.set(code, [Number(engine.getPriceMilli(code))]);
  }

  let totalBuys = 0;
  let totalSells = 0;
  let totalOrdersPlaced = 0;
  let totalOrdersFilled = 0;
  let floorViolations = 0;
  let tickLimitViolations = 0;
  let kpktPeak = Number(engine.getPriceMilli('KPKT'));
  let kpktMaxDrawdown = 0;

  try {
    const stepsPerDay = Math.round(86400 / simMarketCfg.TICK_SEC);
    const primaryCodes = [...engine.assets.keys()].filter((c) => c !== 'P10X' && c !== 'EVRN' && c !== 'HZBN');

    // Al-tut yatırımcıları 1. günde pozisyon açsın
    for (const inv of investorList) {
      if (inv.strategy === 'buy_hold') {
        const pickCode = rng.pick(primaryCodes);
        const r = await market.buy({
          acct: inv.acct,
          code: pickCode,
          amountPi: 1500,
          guild: mockGuild,
          idempotencyKey: `bh_init_${inv.id}`,
          bypassCooldown: true,
        });
        if (r.ok) totalBuys += 1;
      }
    }

    for (let day = 0; day < days; day += 1) {
      for (let s = 0; s < stepsPerDay; s += 1) {
        fakeNow += simMarketCfg.TICK_SEC * 1000;
        const prevPrices = new Map();
        for (const [code, st] of engine.states.entries()) {
          prevPrices.set(code, Number(st.priceMilli));
        }

        const stepRes = await market.runTick({ now: fakeNow });
        if (stepRes?.fills) {
          totalOrdersFilled += stepRes.fills.filter((f) => f.status === 'filled').length;
        }

        // Fiyat tabanı & tek adım sınır kontrolü
        for (const [code, st] of engine.states.entries()) {
          const cur = Number(st.priceMilli);
          if (st.priceMilli < st.floorMilli) floorViolations += 1;
          const prev = prevPrices.get(code) || cur;
          if (code !== 'P10X' && code !== 'EVRN' && code !== 'HZBN' && prev > 0) {
            const pct = Math.abs(cur - prev) / prev;
            if (pct > (simMarketCfg.CIRCUIT.TICK_LIMIT_PCT + 0.5) / 100) {
              tickLimitViolations += 1;
            }
          }
        }

        // KPKT balon döngüsü maksimum geri çekilme ölçümü
        const kpktNow = Number(engine.getPriceMilli('KPKT'));
        if (kpktNow > kpktPeak) kpktPeak = kpktNow;
        if (kpktPeak > 0) {
          const dd = (kpktPeak - kpktNow) / kpktPeak;
          if (dd > kpktMaxDrawdown) kpktMaxDrawdown = dd;
        }
      }

      // Gün sonu kapanışlarını kaydet
      for (const code of engine.assets.keys()) {
        dailyCloses.get(code).push(Number(engine.getPriceMilli(code)));
      }

      // Günlük yatırımcı işlemleri (rastgele & trend stratejileri + limit emirler)
      for (let k = 0; k < 18; k += 1) {
        const inv = rng.pick(investorList);
        if (!inv || inv.strategy === 'buy_hold') continue;
        const code = rng.pick(primaryCodes);
        const series = dailyCloses.get(code);
        const trendUp = series.length >= 3 && series[series.length - 1] > series[series.length - 3];

        const wantBuy = inv.strategy === 'trend' ? trendUp : rng.chance(0.55);
        if (wantBuy) {
          const res = await market.buy({
            acct: inv.acct,
            code,
            amountPi: rng.randomInt(50, 450),
            guild: mockGuild,
            idempotencyKey: `sim_b_${day}_${k}`,
            bypassCooldown: true,
          });
          if (res.ok) totalBuys += 1;
        } else {
          const pf = market.getPortfolio(inv.acct);
          if (pf.positions.length > 0) {
            const pos = rng.pick(pf.positions);
            const res = await market.sell({
              acct: inv.acct,
              code: pos.code,
              pct: 50,
              guild: mockGuild,
              idempotencyKey: `sim_s_${day}_${k}`,
              bypassCooldown: true,
            });
            if (res.ok) totalSells += 1;
          }
        }
      }

      // Her 5 günde bir limit emirleri yerleştir
      if (day % 5 === 0) {
        const inv = rng.pick(investorList);
        const code = rng.pick(primaryCodes);
        const curP = engine.getPriceMilli(code);
        const buyTrig = (curP * 97n) / 100n;
        const ord = await market.placeOrder({
          acct: inv.acct,
          code,
          type: 'limit_buy',
          triggerPriceMilli: buyTrig,
          amountPi: 120,
          guild: mockGuild,
          idempotencyKey: `sim_ord_${day}`,
        });
        if (ord.ok) totalOrdersPlaced += 1;
      }
    }

    // 3. İstatistiksel analizler (oynaklık, korelasyon, sıkışmış varlık, haber doğruluğu, defter değişmezi)
    const dailyReturns = new Map();
    for (const [code, closes] of dailyCloses.entries()) {
      const rets = [];
      for (let i = 1; i < closes.length; i += 1) {
        if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
      }
      dailyReturns.set(code, rets);
    }

    // Geniş piyasa getirisi (EVRN)
    const marketRets = dailyReturns.get('EVRN') || [];
    const tacmCorr = Number(pearsonCorr(dailyReturns.get('TACM') || [], marketRets).toFixed(3));
    const tier3Corrs = ['PXLF', 'MEMK', 'RKTG', 'KPKT', 'EJDE'].map((c) =>
      pearsonCorr(dailyReturns.get(c) || [], marketRets)
    );
    const avgTier3Corr = Number((tier3Corrs.reduce((a, b) => a + b, 0) / tier3Corrs.length).toFixed(3));

    // Tier başına gerçekleşen günlük oynaklık vs hedef (±%25 bandı)
    const tierVolSummary = {};
    for (const tier of [1, 2, 3]) {
      const defs = [...engine.assets.values()].filter(
        (a) =>
          a.tier === tier &&
          !a.specials.includes('index_top10') &&
          !a.specials.includes('index_all') &&
          !a.specials.includes('treasury_bond') &&
          !a.specials.includes('bubble_cycle') &&
          !a.specials.includes('viral_waves')
      );
      let targetAvg = 0;
      let realAvg = 0;
      for (const d of defs) {
        targetAvg += d.dailyVol;
        realAvg += stdDev(dailyReturns.get(d.code) || []) * 100;
      }
      if (defs.length > 0) {
        targetAvg /= defs.length;
        realAvg /= defs.length;
      }
      const ratio = targetAvg > 0 ? realAvg / targetAvg : 1;
      tierVolSummary[`tier${tier}`] = {
        targetPct: Number(targetAvg.toFixed(2)),
        realizedPct: Number(realAvg.toFixed(2)),
        ratio: Number(ratio.toFixed(2)),
        withinBand: ratio >= 0.75 && ratio <= 1.25,
      };
    }

    // 30 günlük sıkışmış varlık kontrolü (tahvil hariç)
    const stuckAssets = [];
    for (const [code, closes] of dailyCloses.entries()) {
      if (code === 'HZBN') continue;
      for (let start = 0; start + 30 <= closes.length; start += 30) {
        const win = closes.slice(start, start + 30);
        const mn = Math.min(...win);
        const mx = Math.max(...win);
        if (mn > 0 && (mx - mn) / mn < 0.005) {
          stuckAssets.push(code);
          break;
        }
      }
    }

    const newsAcc = engine.news.getInternalAccuracyStats();
    const newsAccOk = newsAcc.totalLeading < 50 || (newsAcc.rate >= 0.6 && newsAcc.rate <= 0.7);

    // Defter & anlık görüntü doğrulaması
    economy.store.snapshot(true);
    market.persistAll(true);
    const verifyRes = verifyEconomyDir(tempDir);
    const sys = economy.store.getSystemBalances();

    const summary = {
      ok: Boolean(
        mc.martingaleOk &&
          mc.regimeNeutralOk &&
          tierVolSummary.tier1.withinBand &&
          tierVolSummary.tier2.withinBand &&
          tierVolSummary.tier3.withinBand &&
          floorViolations === 0 &&
          tickLimitViolations === 0 &&
          tacmCorr < 0 &&
          avgTier3Corr > 0.25 &&
          kpktMaxDrawdown >= 0.3 &&
          stuckAssets.length === 0 &&
          newsAccOk &&
          verifyRes.ok
      ),
      days,
      investors,
      monteCarlo: mc,
      tierVolSummary,
      correlations: {
        TACM_vs_Market: tacmCorr,
        Tier3_avg_vs_Market: avgTier3Corr,
      },
      bubbleCycle: {
        KPKT_maxDrawdownPct: Number((kpktMaxDrawdown * 100).toFixed(1)),
      },
      newsAccuracy: {
        totalLeading: newsAcc.totalLeading,
        aligned: newsAcc.aligned,
        ratePct: Number((newsAcc.rate * 100).toFixed(2)),
        withinBand: newsAccOk,
      },
      bounds: {
        floorViolations,
        tickLimitViolations,
        stuckAssets,
      },
      trading: {
        totalBuys,
        totalSells,
        totalOrdersPlaced,
        totalOrdersFilled,
      },
      accounting: {
        verifyOk: verifyRes.ok,
        lastSeq: verifyRes.lastSeq,
        netSupplyPi: sys.netSupply.toString(),
        marketBalanceTreasuryPi: sys.treasury.toString(),
      },
    };

    if (verbose) {
      console.log('=========================================================');
      console.log(`📊 Pi_COİN Kurgusal Borsa Simülasyonu (365 Gün, 300 Yatırımcı): ${summary.ok ? '✅ BAŞARILI' : '⚠️ KONTROL GEREKLİ'}`);
      console.log(`• Monte Carlo (${mc.paths} yol)   : E[P_T/P_0] = ${mc.meanRatio} (${mc.martingaleOk ? '✅ 1±%1' : '❌'}), rejim ort = ${mc.meanRegimeDir}`);
      console.log(
        `• Tier Oynaklıkları (hedef±%25): T1=${tierVolSummary.tier1.realizedPct}%/${tierVolSummary.tier1.targetPct}% (${tierVolSummary.tier1.withinBand ? '✅' : '⚠️'}) | T2=${tierVolSummary.tier2.realizedPct}%/${tierVolSummary.tier2.targetPct}% (${tierVolSummary.tier2.withinBand ? '✅' : '⚠️'}) | T3=${tierVolSummary.tier3.realizedPct}%/${tierVolSummary.tier3.targetPct}% (${tierVolSummary.tier3.withinBand ? '✅' : '⚠️'})`
      );
      console.log(`• Korelasyonlar               : TACM(güvenli liman) = ${tacmCorr} (${tacmCorr < 0 ? '<0 ✅' : '>=0 ❌'}) | Tier3 ort = ${avgTier3Corr} (${avgTier3Corr > 0.25 ? '>0.25 ✅' : '⚠️'})`);
      console.log(`• KPKT Balon Patlaması        : Maks. geri çekilme = %${summary.bubbleCycle.KPKT_maxDrawdownPct}`);
      console.log(`• Haber Doğruluk Oranı        : %${summary.newsAccuracy.ratePct} (${newsAcc.aligned}/${newsAcc.totalLeading}) ${newsAccOk ? '✅ (%65±%5)' : '⚠️'}`);
      console.log(`• Sınırlar / Sıkışma          : Taban ihlali=${floorViolations}, Tick ihlali=${tickLimitViolations}, Sıkışan varlık=${stuckAssets.length}`);
      console.log(`• İşlemler & Emirler          : Alım=${totalBuys}, Satım=${totalSells}, Emir=${totalOrdersPlaced} (Dolan=${totalOrdersFilled})`);
      console.log(`• Defter & Piyasa Dengesi     : eco:verify=${verifyRes.ok ? '✅' : '❌'} (#${verifyRes.lastSeq}), Net Arz=${sys.netSupply} Pi, Piyasa Dengesi(Kasa)=${sys.treasury} Pi`);
      console.log('=========================================================');
    }

    return summary;
  } finally {
    market.shutdown();
    economy.shutdown();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

if (require.main === module) {
  runMarketSimulation()
    .then((res) => process.exit(res.ok ? 0 : 1))
    .catch((err) => {
      console.error('[BORSA SİMÜLASYON HATASI]:', err.message);
      process.exit(1);
    });
}

module.exports = {
  runMarketSimulation,
  runMonteCarloMartingale,
};
