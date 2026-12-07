/**
 * Pi_COİN Otonom Kurgusal Borsa Fiyat Motoru (src/economy/market/engine.js)
 *
 * Matematiksel model (her TICK_SEC = 15 sn):
 * - Piyasa faktörü M (rejimler: euphoria, normal, concern, panic; 3-12 saat kalış)
 * - Sektör faktörü S (bağımsız standart normal)
 * - Varlık rejimi r ∈ {bull, bear, sideways, turbulent} (Markov 2-8 saat; simetrik uzun dönem yön = 0)
 * - GARCH(1,1) benzeri oynaklık kümelenmesi σ_t
 * - Log-getiri: dlnP = (−σ²/2 + rejimYönü·σ·k + κ·ln(F/P) + haberSürüklenmesi)dt + σ·Z·√dt + düzeltilmişPoissonSıçrama
 * - Komisyon öncesi beklenen aritmetik getiri ≈ 0 (martingale)
 * - Özel davranışlar: KPKT balon döngüsü, MEMK viral dalga, RKTG nadir büyük sıçrama,
 *   SCKE 30 günlük mevsimsel döngü, TACM negatif beta güvenli liman, HZBN günlük %0.15 tahakkuk + faiz adımı,
 *   PYDH Sunucu Etkinlik Endeksi (±%1.5/gün), P10X ve EVRN bileşen ağırlıklı endeksler
 * - Devre kesici: tick ±%6 kırpma, 15 dk ±%20 aşımında 2 dk işlem durdurma (halt)
 * - Piyasa havası (0-100 Korku-Açgözlülük)
 *
 * GÜVENLİK: Motorun gizli durumu (fundamental F, rejimler, balon evresi, planlı olaylar)
 * hiçbir kamusal API/komut çıktısına ASLA sızdırılmaz.
 */

const marketConfig = require('../../../config/market.config');
const { DEFAULT_ASSETS, normalizeAssetDefinition, sortAssetsForDisplay } = require('./assets');
const { defaultRng } = require('./rng');
const { CandleStore } = require('./candles');
const { NewsEngine } = require('./news');
const { toBigIntStrict, toAmountString } = require('../money');
const { computePctChange } = require('./math');
const { getIstanbulDay } = require('../time');

const ASSET_REGIMES = Object.freeze({
  bull: { dir: 1, volMult: 0.82 },
  bear: { dir: -1, volMult: 1.0 },
  sideways: { dir: 0, volMult: 0.55 },
  turbulent: { dir: 0, volMult: 1.58 },
});

// Simetrik geçiş matrisi: uzun dönemde P(bull) === P(bear) olduğundan ortalama rejim yönü = 0!
const ASSET_REGIME_TRANSITIONS = Object.freeze({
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
});

const MARKET_REGIMES = Object.freeze({
  euphoria: { volMult: 1.0, moodBias: 18 },
  normal: { volMult: 0.92, moodBias: 0 },
  concern: { volMult: 1.05, moodBias: -12 },
  panic: { volMult: 1.32, moodBias: -25 },
});

const MARKET_REGIME_TRANSITIONS = Object.freeze({
  euphoria: [
    { item: 'normal', weight: 0.7 },
    { item: 'concern', weight: 0.3 },
  ],
  normal: [
    { item: 'euphoria', weight: 0.35 },
    { item: 'concern', weight: 0.45 },
    { item: 'panic', weight: 0.2 },
  ],
  concern: [
    { item: 'normal', weight: 0.6 },
    { item: 'panic', weight: 0.25 },
    { item: 'euphoria', weight: 0.15 },
  ],
  panic: [
    { item: 'concern', weight: 0.6 },
    { item: 'normal', weight: 0.4 },
  ],
});

function clamp(val, lo, hi) {
  return Math.max(lo, Math.min(hi, val));
}

function getMoodLabel(score, lang = 'tr') {
  const isEn = lang === 'en';
  if (score <= 20) return isEn ? 'Extreme Fear' : 'Aşırı Korku';
  if (score <= 40) return isEn ? 'Fear' : 'Korku';
  if (score <= 60) return isEn ? 'Neutral' : 'Nötr';
  if (score <= 80) return isEn ? 'Greed' : 'Açgözlülük';
  return isEn ? 'Extreme Greed' : 'Aşırı Açgözlülük';
}

class MarketEngine {
  constructor({
    config = marketConfig,
    rng = defaultRng,
    nowFn = () => Date.now(),
    assets = DEFAULT_ASSETS,
    candles = null,
    news = null,
  } = {}) {
    this.config = config;
    this.rng = rng;
    this.now = nowFn;
    this.candles = candles || new CandleStore({ config, nowFn });
    this.news = news || new NewsEngine({ config, rng, nowFn });

    this.paused = false;
    this.tickCount = 0;
    this.lastTickAt = null;
    this.lastTickLagMs = 0;
    this.startedAt = nowFn();

    // Piyasa geneli rejim (gizli)
    this.marketRegime = 'normal';
    this.marketRegimeUntil = nowFn() + this.rng.randomInt(3, 13) * 3600 * 1000;

    // Piyasa havası (kamusal)
    this.mood = {
      score: 50,
      labelTr: 'Nötr',
      labelEn: 'Neutral',
      breadthPct: 50,
      updatedAt: nowFn(),
    };

    // Sunucu Etkinlik Endeksi son 24 saatlik kimliksiz örnekler [{ ts, score }]
    this.activitySamples = [];

    // Günlük endeks yeniden dengeleme ağırlıkları
    this.lastRebalanceDay = null;
    this.indexWeights = { P10X: {}, EVRN: {} };

    // Varlık tanımları ve durumları
    this.assets = new Map(); // code -> assetDef
    this.states = new Map(); // code -> internalState

    for (const raw of assets) {
      const def = normalizeAssetDefinition(raw);
      if (def) {
        this._registerAsset(def, nowFn());
      }
    }
    this._rebalanceIndices(nowFn());
  }

  _registerAsset(def, now) {
    this.assets.set(def.code, def);
    const startP = BigInt(def.startPrice);
    const floorP = BigInt(
      Math.max(1, Math.floor((def.startPrice * (this.config.UNITS.PRICE_FLOOR_PCT || 5)) / 100))
    );
    const dailySigma = def.dailyVol / 100;

    this.states.set(def.code, {
      code: def.code,
      priceMilli: startP,
      fundamentalMilli: Number(startP),
      floorMilli: floorP,
      sigma: dailySigma,
      regime: 'sideways',
      regimeUntil: now + this.rng.randomInt(2, 9) * 3600 * 1000,
      haltedUntil: null,
      justResumed: false,
      allTimeHighMilli: startP,
      allTimeLowMilli: startP,
      recentTicks: [{ ts: now, p: Number(startP) }], // Sparkline + 15 dk devre kesici penceresi
      // Özel davranış iç durumları (dışarıya ASLA sızdırılmaz)
      bubble: def.specials.includes('bubble_cycle')
        ? {
            phase: 'inflate',
            phaseUntil: now + this.rng.randomInt(4, 10) * 24 * 3600 * 1000,
            burstTargetRatio: 0.45,
          }
        : null,
      viral: def.specials.includes('viral_waves')
        ? {
            phase: 'calm',
            phaseUntil: now + this.rng.randomInt(12, 48) * 3600 * 1000,
            dir: 1,
          }
        : null,
    });
  }

  /**
   * Developer komutuyla yeni kurgusal varlık ekler.
   */
  addAsset(rawDef, now = this.now()) {
    const def = normalizeAssetDefinition(rawDef);
    if (!def) return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz varlık tanımı (4 harfli kod gerekli).' };
    if (this.assets.has(def.code)) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Bu varlık kodu zaten kayıtlı.' };
    }
    this._registerAsset(def, now);
    this._rebalanceIndices(now);
    return { ok: true, asset: def };
  }

  /**
   * Developer komutuyla varlık ayarını günceller (günlük oynaklık, temettü, beta vb.).
   */
  updateAssetConfig(code, patch = {}) {
    const clean = String(code || '').trim().toUpperCase();
    const def = this.assets.get(clean);
    if (!def) return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };

    if (patch.dailyVol !== undefined && Number.isFinite(Number(patch.dailyVol))) {
      def.dailyVol = clamp(Number(patch.dailyVol), 0.05, 35);
      const st = this.states.get(clean);
      if (st) st.sigma = def.dailyVol / 100;
    }
    if (patch.weeklyYieldPct !== undefined && Number.isFinite(Number(patch.weeklyYieldPct))) {
      def.dividend = { weeklyYieldPct: clamp(Number(patch.weeklyYieldPct), 0, 5) };
    }
    if (patch.beta !== undefined && Number.isFinite(Number(patch.beta))) {
      def.beta = clamp(Number(patch.beta), -1.5, 2.5);
    }
    return { ok: true, asset: def };
  }

  /**
   * Varlığı katalogdan kaldırır (halka arz geri çekme sonrası marketService çağırır).
   */
  removeAsset(code, now = this.now()) {
    const clean = String(code || '').trim().toUpperCase();
    if (!this.assets.has(clean)) return false;
    this.assets.delete(clean);
    this.states.delete(clean);
    this._rebalanceIndices(now);
    return true;
  }

  /**
   * Sunucunun son 24 saatlik kimliksiz toplu etkinliğini (çevrimiçi üye + ses kanalı toplamı) kaydeder.
   * Bireysel hiçbir kullanıcı kimliği veya kişisel veri ALMAZ.
   */
  recordAnonymousServerActivity({ onlineCount = 0, voiceCount = 0, totalRegistered = 1, now = this.now() }) {
    const denom = Math.max(1, Number(totalRegistered) || 1);
    const onlineRatio = clamp((Number(onlineCount) || 0) / denom, 0, 1);
    const voiceRatio = clamp((Number(voiceCount) || 0) / Math.max(1, denom * 0.25), 0, 1);
    // 0..1 arası toplu canlılık skoru (0.35 nötr eşik)
    const score = clamp(onlineRatio * 0.6 + voiceRatio * 0.4, 0, 1);
    this.activitySamples.push({ ts: now, score });
    const cutoff = now - 24 * 3600 * 1000;
    this.activitySamples = this.activitySamples.filter((s) => s.ts >= cutoff);
  }

  /**
   * PYDH temel değeri için günlük en çok ±MAX_DAILY_EFFECT_PCT (%1.5) yavaş etkinlik itmesini döndürür.
   */
  getServerActivityDailyEffect(now = this.now()) {
    if (!this.config.SERVER_ACTIVITY_INDEX?.ENABLED) return 0;
    const cutoff = now - 24 * 3600 * 1000;
    const recent = this.activitySamples.filter((s) => s.ts >= cutoff);
    if (recent.length === 0) return 0;
    let sum = 0;
    for (const s of recent) sum += s.score;
    const avg = sum / recent.length; // 0..1
    const normalized = clamp((avg - 0.35) / 0.35, -1, 1);
    const maxPct = Number(this.config.SERVER_ACTIVITY_INDEX.MAX_DAILY_EFFECT_PCT ?? 1.5) / 100;
    return clamp(normalized * maxPct, -maxPct, maxPct);
  }

  /**
   * P10X ve EVRN endeks fonlarının ağırlıklarını günlük olarak yeniden dengeler.
   */
  _rebalanceIndices(now = this.now()) {
    const day = getIstanbulDay(now);
    const constituents = [...this.assets.values()].filter(
      (a) =>
        !a.specials.includes('index_top10') &&
        !a.specials.includes('index_all') &&
        !a.specials.includes('treasury_bond')
    );

    if (constituents.length === 0) return;

    // Piyasa değeri vekili: başlangıca göre göreli fiyat × tier ağırlığı (tek bir yüksek fiyatlı varlık endeksi tekelleştirmesin)
    const tierCapWeight = { 1: 3, 2: 2, 3: 1 };
    const ranked = constituents
      .map((a) => {
        const st = this.states.get(a.code);
        const price = Number(st?.priceMilli || a.startPrice);
        const rel = a.startPrice > 0 ? price / a.startPrice : 1;
        return { code: a.code, price, cap: rel * (tierCapWeight[a.tier] || 1) };
      })
      .sort((a, b) => b.cap - a.cap);

    const buildWeights = (list) => {
      const totalCap = list.reduce((s, x) => s + x.cap, 0) || 1;
      const w = {};
      for (const x of list) {
        w[x.code] = { weight: x.cap / totalCap, refPrice: x.price };
      }
      return w;
    };

    const p10State = this.states.get('P10X');
    const evrnState = this.states.get('EVRN');
    this.indexWeights = {
      P10X: {
        baseIndexMilli: Number(p10State?.priceMilli || 100_000n),
        items: buildWeights(ranked.slice(0, 10)),
      },
      EVRN: {
        baseIndexMilli: Number(evrnState?.priceMilli || 100_000n),
        items: buildWeights(ranked),
      },
    };
    this.lastRebalanceDay = day;
  }

  /**
   * Tek bir piyasa adımı (TICK_SEC = 15 sn) çalıştırır.
   * Döndürür: { tickAt, prices, completedCandles, emittedNews, emittedEvents, halts, resumes, mood }
   */
  stepTick({ now = this.now(), isReopen = false, skipNews = false } = {}) {
    if (this.paused) {
      return {
        paused: true,
        tickAt: now,
        prices: {},
        completedCandles: [],
        emittedNews: [],
        emittedEvents: [],
        halts: [],
        resumes: [],
        mood: this.mood,
      };
    }

    const tickSec = Number(this.config.TICK_SEC || 15);
    const dt = tickSec / 86400; // Gün kesri (15 / 86400)
    const sqrtDt = Math.sqrt(dt);

    if (this.lastTickAt !== null && !isReopen) {
      const expected = this.lastTickAt + tickSec * 1000;
      this.lastTickLagMs = Math.max(0, now - expected);
    } else {
      this.lastTickLagMs = 0;
    }

    // 1. Gün değiştiyse endeks fonlarını yeniden dengele
    const today = getIstanbulDay(now);
    if (this.lastRebalanceDay !== today) {
      this._rebalanceIndices(now);
    }

    // 2. Haber ve küresel olay adımını çalıştır
    const { emittedNews, emittedEvents } = skipNews
      ? { emittedNews: [], emittedEvents: [] }
      : this.news.stepTick({
          assets: [...this.assets.values()],
          now,
          tickSec,
        });

    // Küresel olay yeni başladıysa rejim ve tahvil adımını uygula
    for (const ev of emittedEvents) {
      if (ev.regimeTarget && MARKET_REGIMES[ev.regimeTarget]) {
        this.marketRegime = ev.regimeTarget;
        this.marketRegimeUntil = Math.max(this.marketRegimeUntil, ev.endsAt);
      }
      if (ev.bondStepPct && this.states.has('HZBN')) {
        const bSt = this.states.get('HZBN');
        const nextBond = Math.max(
          Number(bSt.floorMilli),
          Math.round(Number(bSt.priceMilli) * (1 + ev.bondStepPct / 100))
        );
        bSt.priceMilli = BigInt(nextBond);
        bSt.fundamentalMilli = nextBond;
      }
    }

    // 3. Piyasa geneli rejim geçişi (3-12 saat ortalama kalış)
    if (now >= this.marketRegimeUntil) {
      const trans = MARKET_REGIME_TRANSITIONS[this.marketRegime] || MARKET_REGIME_TRANSITIONS.normal;
      this.marketRegime = this.rng.weightedPick(trans) || 'normal';
      this.marketRegimeUntil = now + this.rng.randomInt(3, 13) * 3600 * 1000;
    }

    const mRegimeCfg = MARKET_REGIMES[this.marketRegime] || MARKET_REGIMES.normal;
    const activeEvent = this.news.activeGlobalEvent;
    const eventVolMult = activeEvent?.def?.volMult || 1;

    // 4. Ortak piyasa ve sektör normal şokları (0 ortalama, 1 varyans)
    const epsMarket = this.rng.gaussian();
    const sectorShocks = new Map();
    for (const def of this.assets.values()) {
      if (!sectorShocks.has(def.sector)) {
        sectorShocks.set(def.sector, this.rng.gaussian());
      }
    }

    const tickLimitRatio = Number(this.config.CIRCUIT.TICK_LIMIT_PCT ?? 6) / 100;
    const windowMs = Number(this.config.CIRCUIT.WINDOW_MIN ?? 15) * 60 * 1000;
    const windowLimitRatio = Number(this.config.CIRCUIT.WINDOW_LIMIT_PCT ?? 20) / 100;
    const haltMs = Number(this.config.CIRCUIT.HALT_MIN ?? 2) * 60 * 1000;
    const maxRecent = this.config.PERSISTENCE.RECENT_TICKS_KEEP || 96;

    const completedCandles = [];
    const halts = [];
    const resumes = [];
    const prices = {};

    const dayOfCycle = (now / 86400000) % 30;
    const serverActivityEffect = this.getServerActivityDailyEffect(now);

    // 5. Önce tüm birincil varlıkları (endeks fonları hariç) güncelle
    for (const def of this.assets.values()) {
      if (def.specials.includes('index_top10') || def.specials.includes('index_all')) continue;
      const st = this.states.get(def.code);
      if (!st) continue;

      // Halt kontrolü
      if (st.haltedUntil && now < st.haltedUntil) {
        prices[def.code] = toAmountString(st.priceMilli);
        continue;
      }
      let resumedNow = false;
      if (st.haltedUntil && now >= st.haltedUntil) {
        st.haltedUntil = null;
        resumedNow = true;
        resumes.push({ code: def.code, ts: now, priceMilli: toAmountString(st.priceMilli) });
      }

      const prevP = Number(st.priceMilli);

      // TAHVİL (HZBN): deterministik %0.15/gün sabit tahakkuk + çok düşük gürültü
      if (def.specials.includes('treasury_bond')) {
        const dailyYield = (def.dailyFixedYieldPct || 0.15) / 100;
        const sigmaBond = def.dailyVol / 100;
        const dlnP = (dailyYield - 0.5 * sigmaBond * sigmaBond) * dt + sigmaBond * sqrtDt * this.rng.gaussian();
        const rawNext = prevP * Math.exp(clamp(dlnP, -tickLimitRatio, tickLimitRatio));
        const nextMilli = BigInt(Math.max(Number(st.floorMilli), Math.round(rawNext)));
        st.priceMilli = nextMilli;
        st.fundamentalMilli = Number(nextMilli);
        this._recordAssetPostStep(def, st, nextMilli, now, maxRecent, isReopen || resumedNow, completedCandles);
        prices[def.code] = toAmountString(nextMilli);
        continue;
      }

      // Varlık rejimi geçişi (2-8 saat ortalama kalış; bull/bear tam simetrik)
      if (now >= st.regimeUntil) {
        const trans = ASSET_REGIME_TRANSITIONS[st.regime] || ASSET_REGIME_TRANSITIONS.sideways;
        st.regime = this.rng.weightedPick(trans) || 'sideways';
        st.regimeUntil = now + this.rng.randomInt(2, 9) * 3600 * 1000;
      }

      const aRegime = ASSET_REGIMES[st.regime] || ASSET_REGIMES.sideways;
      const baseSigma = def.dailyVol / 100;

      // Temel değer F yavaş martingale rastgele yürüyüşü
      const sigmaF = baseSigma * 0.35;
      let dlnF = -0.5 * sigmaF * sigmaF * dt + sigmaF * sqrtDt * this.rng.gaussian();
      // PYDH için Sunucu Etkinlik Endeksi (toplu, kimliksiz, en çok ±%1.5/gün)
      if (def.specials.includes('server_activity_index')) {
        dlnF += serverActivityEffect * dt;
      }
      // SCKE 30 günlük mevsimsel genlik
      if (def.specials.includes('seasonal_heat')) {
        const seasonalWave = Math.sin((2 * Math.PI * dayOfCycle) / 30);
        dlnF += seasonalWave * 0.008 * dt;
      }
      st.fundamentalMilli = clamp(
        st.fundamentalMilli * Math.exp(dlnF),
        def.startPrice * 0.12,
        def.startPrice * 8.0
      );

      // Etkin oynaklık (GARCH + rejim + piyasa rejimi + küresel olay)
      const sigmaEff = clamp(
        st.sigma * aRegime.volMult * mRegimeCfg.volMult * eventVolMult,
        baseSigma * 0.35,
        baseSigma * 2.5
      );

      // Çok faktörlü normal şok Z (tam varyans = 1 -> hedef oynaklık + korelasyon garantili!)
      const wM =
        def.beta < 0
          ? clamp(def.beta * 1.2, -0.75, -0.25)
          : clamp(def.beta / 1.7, -0.75, 0.75);
      const wS = clamp(def.sectorBeta, 0, Math.sqrt(Math.max(0, 0.92 - wM * wM)));
      const wE = Math.sqrt(Math.max(0.05, 1 - wM * wM - wS * wS));
      const epsS = sectorShocks.get(def.sector) || 0;
      const epsI = this.rng.gaussian();
      const Z = wM * epsMarket + wS * epsS + wE * epsI;

      // Poisson sıçrama (kompanze: E[e^Y] = 1 -> beklenen aritmetik sapma = 0!)
      const lambdaDay = def.tier === 3 ? 0.3 : def.tier === 2 ? 0.12 : 0.05;
      const jumpScale = def.specials.includes('rare_moonshot')
        ? 0.13
        : def.tier === 3
          ? 0.05
          : def.tier === 2
            ? 0.026
            : 0.014;
      let jumpLog = 0;
      const nJumps = this.rng.poisson(lambdaDay * dt);
      for (let j = 0; j < nJumps; j += 1) {
        jumpLog += -0.5 * jumpScale * jumpScale + jumpScale * this.rng.gaussian();
      }

      // Haber ve küresel olay sürüklenmesi (sadece yayın SONRASI!)
      let extraDrift = this.news.getActiveDriftForAsset(def.code, now);
      if (activeEvent?.def) {
        const ev = activeEvent.def;
        if (!ev.sectors || ev.sectors.includes(def.sector)) {
          // Negatif betalı güvenli limanlar piyasa olaylarında tersine çalışır
          const betaScale = def.beta < 0 ? -0.55 : clamp(def.beta, 0.35, 1.4);
          extraDrift += ev.driftDaily * betaScale;
        }
        if (Array.isArray(ev.negativeSectors) && ev.negativeSectors.includes(def.sector)) {
          extraDrift -= Math.abs(ev.driftDaily) * 0.6;
        }
      }

      // Özel davranışlar: KPKT balon döngüsü & MEMK viral dalga
      if (st.bubble) {
        if (now >= st.bubble.phaseUntil) {
          if (st.bubble.phase === 'inflate') {
            st.bubble.phase = 'burst';
            st.bubble.phaseUntil = now + this.rng.randomInt(60, 180) * 60 * 1000;
            st.bubble.burstTargetRatio = 0.4 + this.rng.uniform01() * 0.3; // %40-70 patlama
          } else if (st.bubble.phase === 'burst') {
            st.bubble.phase = 'cooldown';
            st.bubble.phaseUntil = now + this.rng.randomInt(12, 36) * 3600 * 1000;
          } else {
            st.bubble.phase = 'inflate';
            st.bubble.phaseUntil = now + this.rng.randomInt(4, 10) * 24 * 3600 * 1000;
          }
        }
        if (st.bubble.phase === 'inflate') {
          extraDrift += 0.09; // Yavaş şişme
        } else if (st.bubble.phase === 'burst') {
          extraDrift -= 1.8; // Sert balon patlaması
        }
      }

      if (st.viral) {
        if (now >= st.viral.phaseUntil) {
          if (st.viral.phase === 'calm') {
            st.viral.phase = 'wave';
            st.viral.dir = this.rng.chance(0.5) ? 1 : -1;
            st.viral.phaseUntil = now + this.rng.randomInt(30, 120) * 60 * 1000;
          } else if (st.viral.phase === 'wave') {
            st.viral.phase = 'pullback';
            st.viral.dir = -st.viral.dir;
            st.viral.phaseUntil = now + this.rng.randomInt(45, 180) * 60 * 1000;
          } else {
            st.viral.phase = 'calm';
            st.viral.phaseUntil = now + this.rng.randomInt(18, 60) * 3600 * 1000;
          }
        }
        if (st.viral.phase === 'wave') {
          extraDrift += st.viral.dir * 0.65;
        } else if (st.viral.phase === 'pullback') {
          extraDrift += st.viral.dir * 0.35;
        }
      }

      // Log-getiri (tam Ito -0.5*sigmaEff^2*dt düzeltmesi + simetrik rejim + temel değere çekim)
      const kRegime = 0.2;
      const kappa = 0.08;
      const meanRev = kappa * Math.log(Math.max(1, st.fundamentalMilli) / Math.max(1, prevP));
      const dlnP =
        (-0.5 * sigmaEff * sigmaEff + aRegime.dir * sigmaEff * kRegime + meanRev + extraDrift) * dt +
        sigmaEff * sqrtDt * Z +
        jumpLog;

      // Devre kesici 1: tek tick ±%6 kırpma
      const clampedLog = clamp(dlnP, Math.log(1 - tickLimitRatio), Math.log(1 + tickLimitRatio));
      const rawNext = prevP * Math.exp(clampedLog);
      const nextMilli = BigInt(Math.max(Number(st.floorMilli), Math.round(rawNext)));

      // GARCH(1,1) oynaklık güncellemesi (rejim çarpanlarından arındırılmış şokla durağan ortalama = baseSigma)
      const regimeMult = Math.max(0.5, aRegime.volMult * mRegimeCfg.volMult * eventVolMult);
      const garchShock = clamp((clampedLog / sqrtDt) / regimeMult, -3.0 * baseSigma, 3.0 * baseSigma);
      const nextVar = 0.05 * baseSigma * baseSigma + 0.05 * garchShock * garchShock + 0.9 * st.sigma * st.sigma;
      st.sigma = clamp(Math.sqrt(Math.max(1e-10, nextVar)), baseSigma * 0.6, baseSigma * 1.65);

      st.priceMilli = nextMilli;
      this._recordAssetPostStep(def, st, nextMilli, now, maxRecent, isReopen || resumedNow, completedCandles);
      prices[def.code] = toAmountString(nextMilli);

      // Devre kesici 2: 15 dakikalık pencerede ±%20 aşımı -> HALT_MIN (2 dk) durdurma
      const windowCutoff = now - windowMs;
      const refTick = st.recentTicks.find((t) => t.ts >= windowCutoff) || st.recentTicks[0];
      if (refTick && refTick.p > 0) {
        const moveRatio = Math.abs(Number(nextMilli) - refTick.p) / refTick.p;
        if (moveRatio >= windowLimitRatio) {
          st.haltedUntil = now + haltMs;
          const pctMove = ((Number(nextMilli) - refTick.p) / refTick.p) * 100;
          halts.push({
            code: def.code,
            ts: now,
            haltedUntil: st.haltedUntil,
            pctMove: Number(pctMove.toFixed(2)),
            priceMilli: toAmountString(nextMilli),
          });
          const haltNews = this.news.publishSystemBulletin({
            kind: 'halt',
            category: 'circuit_breaker',
            codes: [def.code],
            severity: 3,
            displayDir: pctMove >= 0 ? 1 : -1,
            tr: `🛑 DEVRE KESİCİ: ${def.name.tr} (${def.code}) 15 dakikada %${Math.abs(pctMove).toFixed(1)} hareket etti; işlemler ${this.config.CIRCUIT.HALT_MIN} dk durduruldu.`,
            en: `🛑 CIRCUIT BREAKER: ${def.name.en} (${def.code}) moved ${Math.abs(pctMove).toFixed(1)}% in 15m; trading halted for ${this.config.CIRCUIT.HALT_MIN}m.`,
            now,
          });
          emittedNews.push(haltNews);
        }
      }
    }

    // 6. Endeks fonlarını (P10X ve EVRN) bileşen fiyatlarından türet
    for (const idxCode of ['P10X', 'EVRN']) {
      const def = this.assets.get(idxCode);
      const st = this.states.get(idxCode);
      const wInfo = this.indexWeights[idxCode];
      if (!def || !st || !wInfo?.items) continue;

      let ratioSum = 0;
      for (const [cCode, entry] of Object.entries(wInfo.items)) {
        const cSt = this.states.get(cCode);
        if (!cSt || entry.refPrice <= 0) continue;
        ratioSum += entry.weight * (Number(cSt.priceMilli) / entry.refPrice);
      }
      if (ratioSum > 0) {
        const nextMilli = BigInt(Math.max(Number(st.floorMilli), Math.round(wInfo.baseIndexMilli * ratioSum)));
        st.priceMilli = nextMilli;
        st.fundamentalMilli = Number(nextMilli);
        this._recordAssetPostStep(def, st, nextMilli, now, maxRecent, isReopen, completedCandles);
        prices[idxCode] = toAmountString(nextMilli);
      }
    }

    // 7. Piyasa Havası Göstergesini (0-100 Korku-Açgözlülük) güncelle
    this._updateMarketMood(now, mRegimeCfg.moodBias);

    this.tickCount += 1;
    this.lastTickAt = now;

    return {
      paused: false,
      tickAt: now,
      tickCount: this.tickCount,
      prices,
      completedCandles,
      emittedNews,
      emittedEvents,
      halts,
      resumes,
      mood: this.mood,
    };
  }

  _recordAssetPostStep(def, st, nextMilli, now, maxRecent, isReopen, completedCandles) {
    if (nextMilli > st.allTimeHighMilli) st.allTimeHighMilli = nextMilli;
    if (nextMilli < st.allTimeLowMilli) st.allTimeLowMilli = nextMilli;

    st.recentTicks.push({ ts: now, p: Number(nextMilli) });
    if (st.recentTicks.length > maxRecent) {
      st.recentTicks.splice(0, st.recentTicks.length - maxRecent);
    }

    // Simüle taban aktivite hacmi (muma canlılık verir; gerçek işlem hacmi ayrıca eklenir)
    const simVol = BigInt(this.rng.randomInt(25, 220) * (def.tier === 1 ? 4 : def.tier === 2 ? 2 : 1));
    const closed = this.candles.recordTick({
      code: def.code,
      priceMilli: nextMilli,
      volumePi: simVol,
      ts: now,
      isReopen,
    });
    if (closed.length > 0) completedCandles.push(...closed);
  }

  _updateMarketMood(now, regimeBias = 0) {
    let up = 0;
    let total = 0;
    let pctSum = 0;
    let volRatioSum = 0;

    for (const def of this.assets.values()) {
      if (def.specials.includes('index_top10') || def.specials.includes('index_all') || def.specials.includes('treasury_bond')) {
        continue;
      }
      const st = this.states.get(def.code);
      if (!st) continue;
      const stats24 = this.candles.get24hStats(def.code, { fallbackPriceMilli: st.priceMilli, now });
      const pct = computePctChange(st.priceMilli, stats24.open24h);
      if (pct >= 0) up += 1;
      pctSum += clamp(pct, -25, 25);
      volRatioSum += st.sigma / Math.max(0.001, def.dailyVol / 100);
      total += 1;
    }

    const breadth = total > 0 ? (up / total) * 100 : 50;
    const avgPct = total > 0 ? pctSum / total : 0;
    const avgVolRatio = total > 0 ? volRatioSum / total : 1;

    const momentumScore = clamp(50 + avgPct * 6, 0, 100);
    const volPenalty = clamp((avgVolRatio - 1) * 20, -10, 20);
    const rawScore = 0.45 * breadth + 0.35 * momentumScore + 0.2 * (50 + regimeBias) - volPenalty;
    const score = Math.round(clamp(rawScore, 0, 100));

    this.mood = {
      score,
      labelTr: getMoodLabel(score, 'tr'),
      labelEn: getMoodLabel(score, 'en'),
      breadthPct: Math.round(breadth),
      updatedAt: now,
    };
  }

  /**
   * Kamusal piyasa listesini döndürür (GİZLİ rejim/temel değer/planlı olaylar ASLA dönmez!).
   */
  getPublicMarkets({ now = this.now() } = {}) {
    const ordered = sortAssetsForDisplay([...this.assets.values()]);
    return ordered.map((def) => this._buildPublicAssetSummary(def, now));
  }

  /**
   * Tek bir varlığın kamusal özet ve ayrıntısını döndürür (GİZLİ alanlar ASLA dönmez!).
   */
  getPublicAssetDetail(code, { now = this.now() } = {}) {
    const clean = String(code || '').trim().toUpperCase();
    const def = this.assets.get(clean);
    if (!def) return null;
    const base = this._buildPublicAssetSummary(def, now);
    const recentNews = this.news
      .getPublicNews({ limit: 50 })
      .items.filter((n) => n.codes.includes(clean))
      .slice(0, 5);

    const bars1d = this.candles.getCandles(clean, { tf: '1d', limit: 7, now }).candles;
    const open7d = bars1d.length > 0 ? bars1d[0].o : base.priceMilli;
    const change7dPct = Number(computePctChange(base.priceMilli, open7d).toFixed(2));

    return {
      ...base,
      change7dPct,
      lore: def.lore,
      dividend: def.dividend,
      dailyFixedYieldPct: def.dailyFixedYieldPct || 0,
      recentNews,
    };
  }

  _buildPublicAssetSummary(def, now) {
    const st = this.states.get(def.code);
    const priceMilli = st?.priceMilli || BigInt(def.startPrice);
    const stats24 = this.candles.get24hStats(def.code, { fallbackPriceMilli: priceMilli, now });
    const change24hPct = Number(computePctChange(priceMilli, stats24.open24h).toFixed(2));
    const isHalted = Boolean(st?.haltedUntil && now < st.haltedUntil);
    const sparklinePoints = (st?.recentTicks || []).slice(-48).map((t) => String(Math.round(t.p)));

    return {
      code: def.code,
      name: def.name,
      sector: def.sector,
      tier: def.tier,
      pinned: Boolean(def.pinned),
      priceMilli: toAmountString(priceMilli),
      change24hPct,
      high24hMilli: toAmountString(stats24.high24h),
      low24hMilli: toAmountString(stats24.low24h),
      volume24hPi: toAmountString(stats24.volume24h),
      allTimeHighMilli: toAmountString(st?.allTimeHighMilli || priceMilli),
      allTimeLowMilli: toAmountString(st?.allTimeLowMilli || priceMilli),
      sparkline: sparklinePoints,
      status: this.paused ? 'paused' : isHalted ? 'halted' : 'open',
      haltedUntil: isHalted ? st.haltedUntil : null,
      dividendWeeklyPct: def.dividend?.weeklyYieldPct || 0,
    };
  }

  getPriceMilli(code) {
    const st = this.states.get(String(code || '').trim().toUpperCase());
    return st ? st.priceMilli : null;
  }

  isAssetHalted(code, now = this.now()) {
    if (this.paused) return true;
    const st = this.states.get(String(code || '').trim().toUpperCase());
    return Boolean(st?.haltedUntil && now < st.haltedUntil);
  }

  getHaltedCodes(now = this.now()) {
    const list = [];
    for (const st of this.states.values()) {
      if (st.haltedUntil && now < st.haltedUntil) list.push(st.code);
    }
    return list;
  }

  exportState() {
    const assetsOut = [];
    for (const def of this.assets.values()) assetsOut.push(def);

    const statesOut = {};
    for (const [code, st] of this.states.entries()) {
      statesOut[code] = {
        code,
        priceMilli: toAmountString(st.priceMilli),
        fundamentalMilli: st.fundamentalMilli,
        floorMilli: toAmountString(st.floorMilli),
        sigma: st.sigma,
        regime: st.regime,
        regimeUntil: st.regimeUntil,
        haltedUntil: st.haltedUntil,
        allTimeHighMilli: toAmountString(st.allTimeHighMilli),
        allTimeLowMilli: toAmountString(st.allTimeLowMilli),
        recentTicks: st.recentTicks.slice(-(this.config.PERSISTENCE.RECENT_TICKS_KEEP || 96)),
        bubble: st.bubble,
        viral: st.viral,
      };
    }

    return {
      schemaVersion: 1,
      savedAt: this.now(),
      paused: this.paused,
      tickCount: this.tickCount,
      lastTickAt: this.lastTickAt,
      marketRegime: this.marketRegime,
      marketRegimeUntil: this.marketRegimeUntil,
      mood: this.mood,
      lastRebalanceDay: this.lastRebalanceDay,
      indexWeights: this.indexWeights,
      assets: assetsOut,
      states: statesOut,
      news: this.news.exportState(),
    };
  }

  importState(raw, now = this.now()) {
    if (!raw || typeof raw !== 'object') return false;
    this.paused = Boolean(raw.paused);
    this.tickCount = Math.max(0, Number(raw.tickCount) || 0);
    this.lastTickAt =
      raw.lastTickAt !== null && raw.lastTickAt !== undefined && Number.isFinite(Number(raw.lastTickAt))
        ? Number(raw.lastTickAt)
        : null;
    if (MARKET_REGIMES[raw.marketRegime]) this.marketRegime = raw.marketRegime;
    this.marketRegimeUntil = Number(raw.marketRegimeUntil) || now + 3 * 3600 * 1000;
    if (raw.mood && typeof raw.mood === 'object') this.mood = raw.mood;
    if (raw.lastRebalanceDay) this.lastRebalanceDay = raw.lastRebalanceDay;
    if (raw.indexWeights) this.indexWeights = raw.indexWeights;

    if (Array.isArray(raw.assets) && raw.assets.length > 0) {
      this.assets.clear();
      this.states.clear();
      for (const a of raw.assets) {
        const def = normalizeAssetDefinition(a);
        if (def) this._registerAsset(def, now);
      }
    }

    if (raw.states && typeof raw.states === 'object') {
      for (const [code, rSt] of Object.entries(raw.states)) {
        const st = this.states.get(code);
        if (!st || !rSt) continue;
        st.priceMilli = toBigIntStrict(rSt.priceMilli, { allowZero: false, allowNegative: false });
        st.fundamentalMilli = Number(rSt.fundamentalMilli) || Number(st.priceMilli);
        st.floorMilli = toBigIntStrict(rSt.floorMilli ?? st.floorMilli, { allowZero: false, allowNegative: false });
        st.sigma = Number(rSt.sigma) || st.sigma;
        if (ASSET_REGIMES[rSt.regime]) st.regime = rSt.regime;
        // CATCHUP_ON_RESTART: false -> kapalı kalınan süre atlanır; süreler taze zamandan devam eder
        st.regimeUntil = Math.max(now + 60_000, Number(rSt.regimeUntil) || now + 3600_000);
        st.haltedUntil = rSt.haltedUntil && Number(rSt.haltedUntil) > now ? Number(rSt.haltedUntil) : null;
        st.allTimeHighMilli = toBigIntStrict(rSt.allTimeHighMilli ?? st.priceMilli, { allowZero: false, allowNegative: false });
        st.allTimeLowMilli = toBigIntStrict(rSt.allTimeLowMilli ?? st.priceMilli, { allowZero: false, allowNegative: false });
        if (Array.isArray(rSt.recentTicks) && rSt.recentTicks.length > 0) {
          st.recentTicks = rSt.recentTicks.slice(-(this.config.PERSISTENCE.RECENT_TICKS_KEEP || 96));
        }
        if (rSt.bubble) st.bubble = rSt.bubble;
        if (rSt.viral) st.viral = rSt.viral;
      }
    }

    if (raw.news) {
      this.news.importState(raw.news);
    }

    return true;
  }
}

module.exports = {
  MarketEngine,
  ASSET_REGIMES,
  MARKET_REGIMES,
  getMoodLabel,
};
