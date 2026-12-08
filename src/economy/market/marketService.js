/**
 * Pi_COİN Kurgusal Borsa İşlem, Portföy, Emir, Temettü ve Yaşam Döngüsü Servisi
 * (src/economy/market/marketService.js)
 *
 * Çekirdek ekonomi servisine (1. parça) bağlanır:
 * - Alım (market.buy + fee.market), Satım (market.sell + fee.market + %2 kâr vergisi tax.market)
 * - Emirler (limit_buy, limit_sell, stop_loss, take_profit; hesap başı en çok 10, 7 gün süre, kilit yok)
 * - Haftalık temettü dağıtımı (Pazar 20:00 Europe/Istanbul; tür 'dividend', Merkez Kasasından)
 * - Saatlik net servet anlık kaydı (90 gün denge eğrisi)
 * - Hesap silme (pozisyon kapatma + emir iptali) ve dondurma koruması
 * - Atomik disk kalıcılığı (${VOLUME}/economy/market/state.json, portfolios.json, candles.json)
 * - SSE canlı yayın + isteğe bağlı Discord haber kanalı gönderimi
 *
 * KONSOL GİZLİLİĞİ: Konsola kullanıcı kimliği veya tutar yazılmaz; yalnızca kimliksiz sayaçlar.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const marketConfig = require('../../../config/market.config');
const economyConfig = require('../../../config/economy.config');
const { parseAmount, toBigIntStrict, toAmountString, formatPi } = require('../money');
const { getIstanbulDay, getIstanbulWeekKey, getZonedDateParts } = require('../time');
const { economyService: defaultEconomyService, parseAcct } = require('../index');
const { MarketEngine } = require('./engine');
const { MarketSseHub } = require('./sseHub');
const { buildNewsEmbed } = require('./news');
const {
  computePositionValuePi,
  computeBuyQuote,
  computeSellQuote,
  computeAvgCostMilli,
  formatPriceMilli,
} = require('./math');

/**
 * Atomik JSON yazma + .bak yedekleme yardımcısı.
 */
function writeJsonAtomicWithBak(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const bakPath = `${filePath}.bak`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, bakPath);
    } catch {}
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * JSON okuma (.bak yedek düşüşlü).
 */
function readJsonWithBak(filePath) {
  const tryRead = (p) => {
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  };
  return tryRead(filePath) || tryRead(`${filePath}.bak`);
}

class MarketService {
  constructor({
    economy = defaultEconomyService,
    config = marketConfig,
    ecoConfig = economyConfig,
    dataDir = null,
    nowFn = () => Date.now(),
    engine = null,
    sseHub = null,
  } = {}) {
    this.economy = economy;
    this.config = config;
    this.ecoConfig = ecoConfig;
    this.now = nowFn;

    const resolvedDir = dataDir
      ? path.resolve(dataDir)
      : path.join(this.economy.store.dataDir, 'market');
    this.dataDir = resolvedDir;
    this.statePath = path.join(this.dataDir, 'state.json');
    this.portfoliosPath = path.join(this.dataDir, 'portfolios.json');
    this.candlesPath = path.join(this.dataDir, 'candles.json');

    this.engine = engine || new MarketEngine({ config, nowFn });
    this.sse = sseHub || new MarketSseHub({ config });

    // Portföyler: acct -> Map<code, { microUnits: BigInt, costBasisPi: BigInt }>
    this.portfolios = new Map();
    // Aktif emirler: orderId -> Order
    this.orders = new Map();
    // Saatlik net servet anlık kayıtları: acct -> Array<{ ts, wallet, portfolio, netWorth }>
    this.equitySnapshots = new Map();
    // İşlem bekleme süreleri: `${acct}:${code}` -> lastTradeMs
    this.tradeCooldowns = new Map();

    // Haftalık temettü & aylık sezon takipçisi
    this.lastDividendWeek = null;
    this.lastEquityHourKey = null;
    // Gün başı (00:00 Europe/Istanbul) portföy değeri ve gerçekleşmemiş K/Z çapası
    this.dayStartPortfolios = { day: null, byAcct: {} };

    this.initialized = false;
    this._guild = null;
    this._client = null;
    this._tickTimer = null;
    this._saveTimer = null;
    this._dirtyPortfolios = false;
    this._dirtyState = false;
    this._processingTick = false;

    // Çekirdek ekonomi kancalarını bağla (portföy değeri + hesap silme/dondurma + SSE)
    if (this.economy && typeof this.economy.setPortfolioResolver === 'function') {
      this.economy.setPortfolioResolver((acct, now) => this.getPortfolioMetricsForCore(acct, now));
    }
    if (this.economy && typeof this.economy.setAccountLifecycleHook === 'function') {
      this.economy.setAccountLifecycleHook((ev) => this.handleAccountLifecycle(ev));
    }
    if (this.economy && typeof this.economy.setSseHub === 'function') {
      this.economy.setSseHub(this.sse);
    }
  }

  /**
   * Diskten motor durumunu, mumları, portföyleri ve aktif emirleri yükler.
   * CATCHUP_ON_RESTART = false: kapalı kalınan süre atlanır; ilk tick "piyasa yeniden açıldı" mumu açar.
   */
  init() {
    if (this.initialized) return { ok: true, resumed: false };
    fs.mkdirSync(this.dataDir, { recursive: true });

    const savedState = readJsonWithBak(this.statePath);
    const savedCandles = readJsonWithBak(this.candlesPath);
    const savedPortfolios = readJsonWithBak(this.portfoliosPath);

    let hadSavedState = false;
    if (savedState) {
      hadSavedState = this.engine.importState(savedState, this.now());
      this.lastDividendWeek = savedState.lastDividendWeek || null;
      this.lastEquityHourKey = savedState.lastEquityHourKey || null;
    }
    if (savedCandles) {
      this.engine.candles.importState(savedCandles);
    }
    if (savedPortfolios) {
      this._importPortfolios(savedPortfolios);
    }

    this.initialized = true;
    return { ok: true, resumed: hadSavedState };
  }

  /**
   * Bot açılışında piyasayı başlatır: açılış mumu atar, 15 sn tick ve 60 sn durum kaydı zamanlayıcılarını kurar.
   */
  async initForGuild(guild, client = null) {
    this._guild = guild || null;
    this._client = client || null;

    const boot = this.init();

    // Açılışta (CATCHUP_ON_RESTART: false) kapalı kalınan süreyi atlayıp tek bir açılış mumu üret
    if (!this.engine.paused) {
      await this.runTick({ isReopen: Boolean(boot.resumed) });
    }

    console.log(
      `[BORSA] Hazır: varlık=${this.engine.assets.size}, açıkEmir=${this.orders.size}, portföy=${this.portfolios.size}, yenidenAçılış=${boot.resumed ? 'EVET' : 'HAYIR'}`
    );

    if (!this._tickTimer) {
      const tickMs = (this.config.TICK_SEC || 15) * 1000;
      this._tickTimer = setInterval(() => {
        this._sampleServerActivity();
        this.runTick().catch(() => {});
      }, tickMs);
      if (typeof this._tickTimer.unref === 'function') this._tickTimer.unref();
    }

    if (!this._saveTimer) {
      const saveMs = this.config.PERSISTENCE.STATE_SAVE_INTERVAL_MS || 60_000;
      this._saveTimer = setInterval(() => {
        try {
          this.persistAll(false);
        } catch {}
      }, saveMs);
      if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
    }

    return boot;
  }

  /**
   * Sunucunun anlık çevrimiçi ve ses kanalı toplamlarını kimliksiz olarak örnekler (PYDH Etkinlik Endeksi için).
   */
  _sampleServerActivity() {
    const g = this._guild;
    if (!g?.members?.cache) return;
    let onlineCount = 0;
    let voiceCount = 0;
    let totalRegistered = 0;

    for (const mem of g.members.cache.values()) {
      if (mem?.user?.bot) continue;
      totalRegistered += 1;
      const st = mem.presence?.status;
      if (st === 'online' || st === 'idle' || st === 'dnd') onlineCount += 1;
      if (mem.voice?.channelId) voiceCount += 1;
    }
    this.engine.recordAnonymousServerActivity({
      onlineCount,
      voiceCount,
      totalRegistered,
      now: this.now(),
    });
  }

  /**
   * Tek bir borsa adımını yürütür:
   * 1) Fiyat motoru tick'i + mum + haber + devre kesici
   * 2) Aktif emirlerin tetiklenmesi (limit al/sat, zarar durdur, kâr al)
   * 3) Haftalık Pazar 20:00 temettü kontrolü
   * 4) Saatlik net servet (equity) anlık kaydı
   * 5) SSE yayınları ve Discord haber kanalı gönderimi
   */
  async runTick({ now = this.now(), isReopen = false, skipNews = false } = {}) {
    this.init();
    if (this._processingTick) return null;
    this._processingTick = true;

    try {
      const step = this.engine.stepTick({ now, isReopen, skipNews });
      if (step.paused) return step;

      this._dirtyState = true;

      // 1. SSE: toplu tick fiyatları ve piyasa havası
      this.sse.publish('tick', {
        ts: step.tickAt,
        prices: step.prices,
        reopen: Boolean(isReopen),
      });
      this.sse.publish('mood', step.mood);

      for (const c of step.completedCandles) {
        this.sse.publish('candle', c);
      }
      for (const h of step.halts) {
        this.sse.publish('halt', h);
      }
      for (const r of step.resumes) {
        this.sse.publish('resume', r);
      }
      for (const ev of step.emittedEvents) {
        this.sse.publish('event', ev);
      }
      for (const nw of step.emittedNews) {
        this.sse.publish('news', {
          id: nw.id,
          ts: nw.ts,
          kind: nw.kind,
          category: nw.category,
          codes: nw.codes,
          severity: nw.severity,
          sentiment: nw.displayDir > 0 ? 'positive' : nw.displayDir < 0 ? 'negative' : 'neutral',
          tr: nw.tr,
          en: nw.en,
        });
        await this._postNewsToDiscordChannel(nw);
      }

      // 2. Aktif emirleri değerlendir
      const fills = await this.processOrdersForTick({ now });

      // 3. Haftalık temettü zamanlaması (Pazar 20:00 Europe/Istanbul)
      await this._checkScheduledDividend(now);

      // 4. Saatlik net servet anlık kaydı (90 gün denge eğrisi) ve gün başı portföy çapası
      this._captureDayStartPortfoliosIfNeeded(now);
      this._recordHourlyEquityIfDue(now);

      return { ...step, fills };
    } finally {
      this._processingTick = false;
    }
  }

  async _postNewsToDiscordChannel(newsItem) {
    const chId = this.config.NEWS_CHANNEL_ID;
    if (!chId || !this._guild) return false;
    let ch = this._guild.channels?.cache?.get?.(String(chId)) || null;
    if (!ch && typeof this._guild.channels?.fetch === 'function') {
      ch = await this._guild.channels.fetch(String(chId)).catch(() => null);
    }
    if (!ch || typeof ch.send !== 'function') return false;
    try {
      const embed = buildNewsEmbed(newsItem, 'tr');
      await ch.send({ embeds: [embed], allowedMentions: { parse: [] } });
      return true;
    } catch {
      return false;
    }
  }

  // =========================================================================
  // PORTFÖY DEĞERİ VE ÇEKİRDEK ENTEGRASYONU
  // =========================================================================

  /**
   * Yeni Europe/Istanbul takvim gününe geçildiğinde tüm mevcut portföylerin gün başı
   * değerini ve gerçekleşmemiş K/Z'sini çapa olarak kaydeder.
   */
  _captureDayStartPortfoliosIfNeeded(now = this.now()) {
    const today = getIstanbulDay(now, this.ecoConfig.TIMEZONE);
    if (this.dayStartPortfolios.day === today) return;
    const byAcct = {};
    for (const [acct, posMap] of this.portfolios.entries()) {
      if (!posMap || posMap.size === 0) continue;
      let val = 0n;
      let cost = 0n;
      for (const [code, pos] of posMap.entries()) {
        if (!pos || pos.microUnits <= 0n) continue;
        const price = this.engine.getPriceMilli(code);
        if (!price) continue;
        val += computePositionValuePi(pos.microUnits, price);
        cost += pos.costBasisPi;
      }
      if (val > 0n || cost > 0n) {
        byAcct[acct] = {
          portfolioValue: toAmountString(val),
          unrealizedPnl: toAmountString(val - cost),
        };
      }
    }
    this.dayStartPortfolios = { day: today, byAcct };
    this._dirtyPortfolios = true;
  }

  /**
   * 1. parça ekonomi çekirdeğinin (/pi bakiye, /pi siralama, /pi yardim, /me K/Z) okuyacağı portföy değerleri.
   */
  getPortfolioMetricsForCore(acct, now = this.now()) {
    const posMap = this.portfolios.get(String(acct));
    let totalVal = 0n;
    let totalCost = 0n;
    if (posMap && posMap.size > 0) {
      for (const [code, pos] of posMap.entries()) {
        if (!pos || pos.microUnits <= 0n) continue;
        const price = this.engine.getPriceMilli(code);
        if (!price) continue;
        totalVal += computePositionValuePi(pos.microUnits, price);
        totalCost += pos.costBasisPi;
      }
    }

    const today = getIstanbulDay(now, this.ecoConfig.TIMEZONE);
    const snap = this.dayStartPortfolios?.day === today ? this.dayStartPortfolios.byAcct?.[String(acct)] : null;
    const dayStartPortfolioValue = snap
      ? toBigIntStrict(snap.portfolioValue || '0', { allowZero: true, allowNegative: false })
      : 0n;
    const dayStartUnrealizedPnl = snap
      ? toBigIntStrict(snap.unrealizedPnl || '0', { allowZero: true, allowNegative: true })
      : 0n;

    return {
      portfolioValue: totalVal,
      piggyBankValue: 0n,
      unrealizedPnl: totalVal - totalCost,
      dayStartPortfolioValue,
      dayStartUnrealizedPnl,
      hasDayStartPortfolioSnapshot: Boolean(snap),
    };
  }

  /**
   * Kullanıcının ayrıntılı portföyünü döndürür.
   */
  getPortfolio(acct) {
    this.init();
    const parsed = parseAcct(acct);
    if (!parsed) return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };

    const posMap = this.portfolios.get(parsed.acct) || new Map();
    const positions = [];
    let totalValue = 0n;
    let totalCost = 0n;

    for (const [code, pos] of posMap.entries()) {
      if (!pos || pos.microUnits <= 0n) continue;
      const def = this.engine.assets.get(code);
      const priceMilli = this.engine.getPriceMilli(code) || BigInt(def?.startPrice || 100_000);
      const valuePi = computePositionValuePi(pos.microUnits, priceMilli);
      const unrealizedPnlPi = valuePi - pos.costBasisPi;
      const unrealizedPct =
        pos.costBasisPi > 0n ? Number(((Number(unrealizedPnlPi) / Number(pos.costBasisPi)) * 100).toFixed(2)) : 0;
      const avgCostMilli = computeAvgCostMilli(pos.costBasisPi, pos.microUnits);

      totalValue += valuePi;
      totalCost += pos.costBasisPi;

      positions.push({
        code,
        name: def?.name || { tr: code, en: code },
        tier: def?.tier || 1,
        microUnits: toAmountString(pos.microUnits),
        costBasisPi: toAmountString(pos.costBasisPi),
        avgCostMilli: toAmountString(avgCostMilli),
        priceMilli: toAmountString(priceMilli),
        valuePi: toAmountString(valuePi),
        unrealizedPnlPi: toAmountString(unrealizedPnlPi),
        unrealizedPct,
      });
    }

    const acc = this.economy.store.getAccount(parsed.acct);
    const walletPi = acc ? acc.balance : 0n;
    const netWorthPi = walletPi + totalValue;
    const totalUnrealizedPnlPi = totalValue - totalCost;

    return {
      ok: true,
      acct: parsed.acct,
      walletPi: toAmountString(walletPi),
      portfolioValuePi: toAmountString(totalValue),
      totalCostBasisPi: toAmountString(totalCost),
      unrealizedPnlPi: toAmountString(totalUnrealizedPnlPi),
      netWorthPi: toAmountString(netWorthPi),
      positions,
    };
  }

  // =========================================================================
  // ALIM & SATIM İŞLEMLERİ
  // =========================================================================

  /**
   * Alım önizlemesi hesaplar (Discord /borsa al onay ekranı için).
   */
  previewBuy({ acct, code, amountPi = null, pct = null }) {
    this.init();
    const cleanCode = String(code || '').trim().toUpperCase();
    const def = this.engine.assets.get(cleanCode);
    if (!def) return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };

    const priceMilli = this.engine.getPriceMilli(cleanCode);
    const acc = this.economy.store.getAccount(String(acct));
    const wallet = acc ? acc.balance : 0n;

    let spend = null;
    if (pct !== null && pct !== undefined) {
      const pNum = Number(pct);
      if (!Number.isFinite(pNum) || pNum <= 0 || pNum > 100) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Yüzde 1 ile 100 arasında olmalıdır.' };
      }
      spend = (wallet * BigInt(Math.floor(pNum))) / 100n;
    } else {
      spend = parseAmount(amountPi, { allowZero: false, allowNegative: false });
    }

    if (spend === null || spend < BigInt(this.config.MIN_TRADE)) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        error: `En az ${this.config.MIN_TRADE} Pi tutarında işlem yapabilirsin.`,
      };
    }

    const quote = computeBuyQuote({
      spendPi: spend,
      priceMilli,
      buyBps: this.config.FEE.BUY_BPS,
      minFee: this.config.FEE.MIN_FEE,
    });
    if (!quote || !quote.ok) {
      return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz alım tutarı.' };
    }

    return { ok: true, asset: def, quote };
  }

  /**
   * Varlık alımı (POST /api/economy/markets/:code/buy & /borsa al & emir doldurma).
   */
  async buy({
    acct,
    code,
    amountPi = null,
    pct = null,
    member = null,
    guild = null,
    idempotencyKey = null,
    bypassCooldown = false,
    now = this.now(),
  }) {
    this.init();
    this.economy.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const cleanCode = String(code || '').trim().toUpperCase();
    const def = this.engine.assets.get(cleanCode);
    if (!def) return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };

    if (this.engine.isAssetHalted(cleanCode, now)) {
      return { ok: false, code: 'MARKET_HALTED', error: 'Bu varlıkta veya piyasada işlemler geçici olarak durduruldu.' };
    }

    const elig = await this.economy.checkEligibility(acct, { member, guild: guild || this._guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap borsa işlemi için uygun değil.', reason: elig.reason };
    }

    return this.economy.store.withAccountLock(elig.parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account } = await this.economy._ensureAccountLocked(elig.parsed, { member: elig.member, now });
      if (account.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Hesabın dondurulmuş durumda.' };
      }

      // Aynı varlıkta bekleme süresi (TRADE_COOLDOWN_SEC = 10 sn)
      const cdKey = `${elig.parsed.acct}:${cleanCode}`;
      const cdMs = (this.config.TRADE_COOLDOWN_SEC || 10) * 1000;
      const lastTrade = this.tradeCooldowns.get(cdKey);
      if (!bypassCooldown && lastTrade && now - lastTrade < cdMs) {
        return {
          ok: false,
          code: 'COOLDOWN',
          error: 'Aynı varlıkta yeni işlem için birkaç saniye bekle.',
          nextAvailableAt: lastTrade + cdMs,
        };
      }

      const priceMilli = this.engine.getPriceMilli(cleanCode);
      if (!priceMilli) return { ok: false, code: 'NOT_FOUND', error: 'Varlık fiyatı bulunamadı.' };

      let spend = null;
      if (pct !== null && pct !== undefined) {
        const pNum = Number(pct);
        if (!Number.isFinite(pNum) || pNum <= 0 || pNum > 100) {
          return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz yüzde oranı.' };
        }
        spend = (account.balance * BigInt(Math.floor(pNum))) / 100n;
      } else {
        spend = parseAmount(amountPi, { allowZero: false, allowNegative: false });
      }

      if (spend === null || spend < BigInt(this.config.MIN_TRADE)) {
        return {
          ok: false,
          code: 'INVALID_AMOUNT',
          error: `En az ${this.config.MIN_TRADE} Pi tutarında alım yapabilirsin.`,
        };
      }

      const quote = computeBuyQuote({
        spendPi: spend,
        priceMilli,
        buyBps: this.config.FEE.BUY_BPS,
        minFee: this.config.FEE.MIN_FEE,
      });
      if (!quote || !quote.ok) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Alım tutarı çok küçük.' };
      }

      if (account.balance < quote.spend) {
        return {
          ok: false,
          code: 'INSUFFICIENT_FUNDS',
          error: 'Yetersiz Pi_COİN bakiyesi.',
          required: toAmountString(quote.spend),
          balance: toAmountString(account.balance),
        };
      }

      // MAX_POSITION sınırları (mutlak 50.000 Pi + net servetin %60'ı / Tier 3'te %25'i)
      const { portfolioValue } = this.getPortfolioMetricsForCore(elig.parsed.acct);
      const netWorth = account.balance + portfolioValue;
      const posMap = this.portfolios.get(elig.parsed.acct) || new Map();
      const existingPos = posMap.get(cleanCode);
      const currentPosVal = existingPos ? computePositionValuePi(existingPos.microUnits, priceMilli) : 0n;
      const nextPosVal = currentPosVal + quote.principal;

      const absCap = BigInt(this.config.MAX_POSITION.DEFAULT_ABS);
      const pctLimit =
        def.tier === 3
          ? BigInt(this.config.MAX_POSITION.TIER3_PCT_NETWORTH)
          : BigInt(this.config.MAX_POSITION.DEFAULT_PCT_NETWORTH);
      const pctCap = (netWorth * pctLimit) / 100n;
      const effectiveCap = absCap < pctCap ? absCap : pctCap;

      if (nextPosVal > effectiveCap) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'MAX_POSITION',
          error: `Tek varlık pozisyon sınırını aştın (en çok ${effectiveCap} Pi).`,
          maxPositionPi: toAmountString(effectiveCap),
        };
      }

      // Defter yazımı: market.buy (principal) + fee.market (fee) -> Merkez Kasası
      const txId = `mb_${crypto.randomBytes(6).toString('hex')}`;
      const batch = [
        {
          ts: now,
          type: 'market.buy',
          from: elig.parsed.acct,
          to: this.ecoConfig.SYSTEM_ACCOUNTS.TREASURY,
          amount: quote.principal,
          idempotencyKey,
          meta: { txId, asset: cleanCode },
        },
      ];
      if (quote.fee > 0n) {
        batch.push({
          ts: now,
          type: 'fee.market',
          from: elig.parsed.acct,
          to: this.ecoConfig.SYSTEM_ACCOUNTS.TREASURY,
          amount: quote.fee,
          meta: { txId, asset: cleanCode },
        });
      }

      const entries = await this.economy.store.appendLedger(batch);

      // Pozisyonu güncelle (ağırlıklı ortalama maliyet)
      if (!this.portfolios.has(elig.parsed.acct)) {
        this.portfolios.set(elig.parsed.acct, new Map());
      }
      const userMap = this.portfolios.get(elig.parsed.acct);
      const prev = userMap.get(cleanCode) || { microUnits: 0n, costBasisPi: 0n };
      const updated = {
        microUnits: prev.microUnits + quote.microUnits,
        costBasisPi: prev.costBasisPi + quote.principal,
      };
      userMap.set(cleanCode, updated);

      this.tradeCooldowns.set(cdKey, now);
      this.engine.candles.addTradeVolume({ code: cleanCode, volumePi: quote.principal, ts: now });
      this._dirtyPortfolios = true;

      const metrics = this.getPortfolioMetricsForCore(elig.parsed.acct);
      const result = {
        ok: true,
        txId,
        seq: entries[0].seq,
        code: cleanCode,
        priceMilli: toAmountString(priceMilli),
        spendPi: toAmountString(quote.spend),
        principalPi: toAmountString(quote.principal),
        feePi: toAmountString(quote.fee),
        microUnitsBought: toAmountString(quote.microUnits),
        positionMicroUnits: toAmountString(updated.microUnits),
        positionCostBasisPi: toAmountString(updated.costBasisPi),
        walletBalancePi: toAmountString(account.balance),
        netWorthPi: toAmountString(account.balance + metrics.portfolioValue),
      };

      if (idempotencyKey) {
        this.economy.store.saveIdempotentResult(idempotencyKey, result);
      }

      this.sse.publish('wallet', {
        acct: elig.parsed.acct,
        walletPi: result.walletBalancePi,
        portfolioValuePi: toAmountString(metrics.portfolioValue),
        netWorthPi: result.netWorthPi,
        reason: 'market.buy',
        code: cleanCode,
        ts: now,
      });

      return result;
    });
  }

  /**
   * Satım önizlemesi hesaplar.
   */
  previewSell({ acct, code, microUnits = null, pct = null, all = false }) {
    this.init();
    const cleanCode = String(code || '').trim().toUpperCase();
    const def = this.engine.assets.get(cleanCode);
    if (!def) return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };

    const pos = this.portfolios.get(String(acct))?.get(cleanCode);
    if (!pos || pos.microUnits <= 0n) {
      return { ok: false, code: 'INSUFFICIENT_FUNDS', error: 'Bu varlıkta satılacak pozisyonun yok.' };
    }

    let sellUnits = null;
    if (all) {
      sellUnits = pos.microUnits;
    } else if (pct !== null && pct !== undefined) {
      const pNum = Number(pct);
      if (!Number.isFinite(pNum) || pNum <= 0 || pNum > 100) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz satış yüzdesi.' };
      }
      sellUnits = pNum === 100 ? pos.microUnits : (pos.microUnits * BigInt(Math.floor(pNum))) / 100n;
    } else {
      sellUnits = parseAmount(microUnits, { allowZero: false, allowNegative: false });
    }

    if (sellUnits === null || sellUnits <= 0n || sellUnits > pos.microUnits) {
      return { ok: false, code: 'INVALID_AMOUNT', error: 'Satılacak adet pozisyonunu aşıyor veya geçersiz.' };
    }

    const priceMilli = this.engine.getPriceMilli(cleanCode);
    const quote = computeSellQuote({
      sellMicroUnits: sellUnits,
      totalMicroUnits: pos.microUnits,
      totalCostBasisPi: pos.costBasisPi,
      priceMilli,
      sellBps: this.config.FEE.SELL_BPS,
      minFee: this.config.FEE.MIN_FEE,
      taxProfitPct: this.config.TAX_PROFIT_PCT,
    });
    if (!quote || !quote.ok) {
      return { ok: false, code: 'INVALID_AMOUNT', error: 'Satım hesaplanamadı.' };
    }

    return { ok: true, asset: def, quote, priceMilli };
  }

  /**
   * Varlık satımı (POST /api/economy/markets/:code/sell & /borsa sat & emir doldurma).
   */
  async sell({
    acct,
    code,
    microUnits = null,
    pct = null,
    all = false,
    member = null,
    guild = null,
    idempotencyKey = null,
    bypassCooldown = false,
    bypassHalt = false,
    now = this.now(),
  }) {
    this.init();
    this.economy.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const cleanCode = String(code || '').trim().toUpperCase();
    const def = this.engine.assets.get(cleanCode);
    if (!def) return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };

    if (!bypassHalt && this.engine.isAssetHalted(cleanCode, now)) {
      return { ok: false, code: 'MARKET_HALTED', error: 'Bu varlıkta veya piyasada işlemler geçici olarak durduruldu.' };
    }

    const elig = await this.economy.checkEligibility(acct, { member, guild: guild || this._guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap borsa işlemi için uygun değil.', reason: elig.reason };
    }

    return this.economy.store.withAccountLock(elig.parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account } = await this.economy._ensureAccountLocked(elig.parsed, { member: elig.member, now });
      if (account.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Hesabın dondurulmuş durumda.' };
      }

      const cdKey = `${elig.parsed.acct}:${cleanCode}`;
      const cdMs = (this.config.TRADE_COOLDOWN_SEC || 10) * 1000;
      const lastTrade = this.tradeCooldowns.get(cdKey);
      if (!bypassCooldown && lastTrade && now - lastTrade < cdMs) {
        return {
          ok: false,
          code: 'COOLDOWN',
          error: 'Aynı varlıkta yeni işlem için birkaç saniye bekle.',
          nextAvailableAt: lastTrade + cdMs,
        };
      }

      const userMap = this.portfolios.get(elig.parsed.acct);
      const pos = userMap?.get(cleanCode);
      if (!pos || pos.microUnits <= 0n) {
        return { ok: false, code: 'INSUFFICIENT_FUNDS', error: 'Satılacak pozisyon bulunamadı.' };
      }

      let sellUnits = null;
      if (all) {
        sellUnits = pos.microUnits;
      } else if (pct !== null && pct !== undefined) {
        const pNum = Number(pct);
        if (!Number.isFinite(pNum) || pNum <= 0 || pNum > 100) {
          return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz satış yüzdesi.' };
        }
        sellUnits = pNum === 100 ? pos.microUnits : (pos.microUnits * BigInt(Math.floor(pNum))) / 100n;
      } else {
        sellUnits = parseAmount(microUnits, { allowZero: false, allowNegative: false });
      }

      if (sellUnits === null || sellUnits <= 0n || sellUnits > pos.microUnits) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz satış adedi.' };
      }

      const priceMilli = this.engine.getPriceMilli(cleanCode);
      const quote = computeSellQuote({
        sellMicroUnits: sellUnits,
        totalMicroUnits: pos.microUnits,
        totalCostBasisPi: pos.costBasisPi,
        priceMilli,
        sellBps: this.config.FEE.SELL_BPS,
        minFee: this.config.FEE.MIN_FEE,
        taxProfitPct: this.config.TAX_PROFIT_PCT,
      });
      if (!quote || !quote.ok) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Satım hesaplanamadı.' };
      }

      const txId = `ms_${crypto.randomBytes(6).toString('hex')}`;
      const batch = [];
      if (quote.grossValue > 0n) {
        batch.push({
          ts: now,
          type: 'market.sell',
          from: this.ecoConfig.SYSTEM_ACCOUNTS.TREASURY,
          to: elig.parsed.acct,
          amount: quote.grossValue,
          idempotencyKey,
          meta: { txId, asset: cleanCode, costBasis: quote.costShare.toString() },
        });
      }
      if (quote.fee > 0n) {
        batch.push({
          ts: now,
          type: 'fee.market',
          from: elig.parsed.acct,
          to: this.ecoConfig.SYSTEM_ACCOUNTS.TREASURY,
          amount: quote.fee,
          meta: { txId, asset: cleanCode },
        });
      }
      if (quote.tax > 0n) {
        batch.push({
          ts: now,
          type: 'tax.market',
          from: elig.parsed.acct,
          to: this.ecoConfig.SYSTEM_ACCOUNTS.TREASURY,
          amount: quote.tax,
          meta: { txId, asset: cleanCode },
        });
      }

      const entries = batch.length > 0 ? await this.economy.store.appendLedger(batch) : [];

      if (quote.remainingUnits <= 0n) {
        userMap.delete(cleanCode);
      } else {
        userMap.set(cleanCode, {
          microUnits: quote.remainingUnits,
          costBasisPi: quote.remainingCostBasis,
        });
      }

      this.tradeCooldowns.set(cdKey, now);
      this.engine.candles.addTradeVolume({ code: cleanCode, volumePi: quote.grossValue, ts: now });
      this._dirtyPortfolios = true;

      const metrics = this.getPortfolioMetricsForCore(elig.parsed.acct);
      const result = {
        ok: true,
        txId,
        seq: entries[0]?.seq || this.economy.store.lastSeq,
        code: cleanCode,
        priceMilli: toAmountString(priceMilli),
        microUnitsSold: toAmountString(quote.sellMicroUnits),
        grossValuePi: toAmountString(quote.grossValue),
        costSharePi: toAmountString(quote.costShare),
        realizedPnlPi: toAmountString(quote.realizedPnl),
        feePi: toAmountString(quote.fee),
        taxPi: toAmountString(quote.tax),
        netPayoutPi: toAmountString(quote.netPayout),
        remainingMicroUnits: toAmountString(quote.remainingUnits),
        walletBalancePi: toAmountString(account.balance),
        netWorthPi: toAmountString(account.balance + metrics.portfolioValue),
      };

      if (idempotencyKey) {
        this.economy.store.saveIdempotentResult(idempotencyKey, result);
      }

      this.sse.publish('wallet', {
        acct: elig.parsed.acct,
        walletPi: result.walletBalancePi,
        portfolioValuePi: toAmountString(metrics.portfolioValue),
        netWorthPi: result.netWorthPi,
        reason: 'market.sell',
        code: cleanCode,
        ts: now,
      });

      return result;
    });
  }

  // =========================================================================
  // EMİRLER (limit_buy, limit_sell, stop_loss, take_profit)
  // =========================================================================

  async placeOrder({
    acct,
    code,
    type,
    triggerPriceMilli,
    amountPi = null,
    microUnits = null,
    all = false,
    member = null,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    this.economy.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }
    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const cleanCode = String(code || '').trim().toUpperCase();
    if (!this.engine.assets.has(cleanCode)) {
      return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };
    }

    const cleanType = String(type || '').trim().toLowerCase();
    if (!this.config.ORDERS.ALLOWED_TYPES.includes(cleanType)) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz emir türü.' };
    }

    const trigger = parseAmount(triggerPriceMilli, { allowZero: false, allowNegative: false });
    if (trigger === null) {
      return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz hedef fiyat.' };
    }

    const elig = await this.economy.checkEligibility(acct, { member, guild: guild || this._guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap emir vermek için uygun değil.' };
    }

    // Hesap başına en çok 10 aktif emir
    let activeCount = 0;
    for (const o of this.orders.values()) {
      if (o.acct === elig.parsed.acct && o.status === 'active') activeCount += 1;
    }
    if (activeCount >= (this.config.ORDERS.MAX_ACTIVE_PER_ACCOUNT || 10)) {
      return { ok: false, code: 'LIMIT_REACHED', error: 'En çok 10 aktif emir oluşturabilirsin.' };
    }

    let orderAmountPi = null;
    let orderMicroUnits = null;
    if (cleanType === 'limit_buy') {
      orderAmountPi = parseAmount(amountPi, { allowZero: false, allowNegative: false });
      if (orderAmountPi === null || orderAmountPi < BigInt(this.config.MIN_TRADE)) {
        return { ok: false, code: 'INVALID_AMOUNT', error: `Alım emri en az ${this.config.MIN_TRADE} Pi olmalıdır.` };
      }
    } else if (!all) {
      orderMicroUnits = parseAmount(microUnits, { allowZero: false, allowNegative: false });
      if (orderMicroUnits === null) {
        return { ok: false, code: 'INVALID_AMOUNT', error: 'Satım/durdurma emri için geçerli adet veya "tümü" belirt.' };
      }
    }

    const orderId = `ord_${crypto.randomBytes(6).toString('hex')}`;
    const ttlMs = (this.config.ORDERS.TTL_DAYS || 7) * 24 * 3600 * 1000;
    const order = {
      id: orderId,
      acct: elig.parsed.acct,
      code: cleanCode,
      type: cleanType,
      triggerPriceMilli: trigger,
      amountPi: orderAmountPi,
      microUnits: orderMicroUnits,
      sellAll: Boolean(all),
      status: 'active',
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    this.orders.set(orderId, order);
    this._dirtyPortfolios = true;
    this.persistPortfolios();

    const result = { ok: true, order: this._serializeOrder(order) };
    if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
    return result;
  }

  listOrders(acct) {
    this.init();
    const parsed = parseAcct(acct);
    if (!parsed) return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    const items = [];
    for (const o of this.orders.values()) {
      if (o.acct === parsed.acct && o.status === 'active') {
        items.push(this._serializeOrder(o));
      }
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return { ok: true, items };
  }

  cancelOrder({ acct, orderId, idempotencyKey = null }) {
    this.init();
    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }
    const o = this.orders.get(String(orderId || '').trim());
    if (!o || o.acct !== String(acct)) {
      return { ok: false, code: 'NOT_FOUND', error: 'Emir bulunamadı.' };
    }
    if (o.status !== 'active') {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Bu emir zaten aktif değil.' };
    }
    this.orders.delete(o.id);
    this._dirtyPortfolios = true;
    this.persistPortfolios();

    const res = { ok: true, id: o.id, status: 'cancelled' };
    if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
    return res;
  }

  /**
   * Her tick'te tüm aktif emirleri tarar:
   * - Süresi dolanlar (7 gün) iptal edilir.
   * - Varlık halt'taysa doldurulmaz.
   * - Fiyat seviyeyi geçtiyse O ANKİ tick fiyatından tek seferlik (order_fill:<id>) doldurulur.
   * - Bakiye veya pozisyon yetersizse / hesap donuksa iptal edilip SSE 'fill' bildirimi düşülür.
   */
  async processOrdersForTick({ now = this.now() } = {}) {
    const fills = [];
    for (const o of [...this.orders.values()]) {
      if (o.status !== 'active') continue;

      if (now >= o.expiresAt) {
        this.orders.delete(o.id);
        this._dirtyPortfolios = true;
        this.sse.publish('fill', {
          acct: o.acct,
          orderId: o.id,
          code: o.code,
          type: o.type,
          status: 'expired',
          ts: now,
        });
        continue;
      }

      if (this.engine.isAssetHalted(o.code, now)) continue;
      const curPrice = this.engine.getPriceMilli(o.code);
      if (!curPrice) continue;

      const triggered =
        (o.type === 'limit_buy' && curPrice <= o.triggerPriceMilli) ||
        (o.type === 'limit_sell' && curPrice >= o.triggerPriceMilli) ||
        (o.type === 'stop_loss' && curPrice <= o.triggerPriceMilli) ||
        (o.type === 'take_profit' && curPrice >= o.triggerPriceMilli);

      if (!triggered) continue;

      // Çift doldurmayı engelle: yürütmeden önce durumunu işaretle ve benzersiz idempotencyKey kullan
      o.status = 'executing';
      const fillKey = `order_fill:${o.id}`;
      let execRes;

      if (o.type === 'limit_buy') {
        execRes = await this.buy({
          acct: o.acct,
          code: o.code,
          amountPi: o.amountPi,
          guild: this._guild,
          idempotencyKey: fillKey,
          bypassCooldown: true,
          now,
        });
      } else {
        execRes = await this.sell({
          acct: o.acct,
          code: o.code,
          microUnits: o.sellAll ? null : o.microUnits,
          all: o.sellAll,
          guild: this._guild,
          idempotencyKey: fillKey,
          bypassCooldown: true,
          now,
        });
      }

      // Emir ya doldu ya bakiye/pozisyon yetersizliğinden iptal oldu -> aktif listeden çıkar
      this.orders.delete(o.id);
      this._dirtyPortfolios = true;

      const fillEvent = {
        acct: o.acct,
        orderId: o.id,
        code: o.code,
        type: o.type,
        triggerPriceMilli: toAmountString(o.triggerPriceMilli),
        fillPriceMilli: toAmountString(curPrice),
        status: execRes.ok ? 'filled' : 'cancelled_insufficient',
        reason: execRes.ok ? null : execRes.code,
        ts: now,
      };
      fills.push(fillEvent);
      this.sse.publish('fill', fillEvent);
    }

    if (fills.length > 0) {
      this.persistPortfolios();
    }
    return fills;
  }

  // =========================================================================
  // HAFTALIK TEMETTÜ (PAZAR 20:00 EUROPE/ISTANBUL)
  // =========================================================================

  async _checkScheduledDividend(now = this.now()) {
    const parts = getZonedDateParts(now, this.ecoConfig.TIMEZONE);
    const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12, 0, 0));
    const weekday = dt.getUTCDay(); // 0 = Pazar
    const weekKey = getIstanbulWeekKey(now, this.ecoConfig.TIMEZONE);

    if (
      weekday === this.config.DIVIDEND_SCHEDULE.WEEKDAY &&
      parts.hour >= this.config.DIVIDEND_SCHEDULE.HOUR &&
      this.lastDividendWeek !== weekKey
    ) {
      await this.runWeeklyDividends({ now, weekKey });
    }
  }

  /**
   * Temettülü varlıkların aktif sahiplerine haftalık temettüyü Merkez Kasasından öder (tür: 'dividend').
   */
  async runWeeklyDividends({ now = this.now(), weekKey = getIstanbulWeekKey(now, this.ecoConfig.TIMEZONE) } = {}) {
    this.init();
    this.economy.init();
    if (this.economy.store.writeLocked) return { ok: false, paidCount: 0, totalPaidPi: '0' };

    let paidCount = 0;
    let totalPaid = 0n;
    const paidCodes = new Set();

    for (const [acct, posMap] of this.portfolios.entries()) {
      const acc = this.economy.store.getAccount(acct);
      if (!acc || acc.status !== 'active') continue;

      for (const [code, pos] of posMap.entries()) {
        if (!pos || pos.microUnits <= 0n) continue;
        const def = this.engine.assets.get(code);
        const yieldPct = Number(def?.dividend?.weeklyYieldPct || 0);
        if (yieldPct <= 0) continue;

        const priceMilli = this.engine.getPriceMilli(code);
        if (!priceMilli) continue;
        const valPi = computePositionValuePi(pos.microUnits, priceMilli);
        // Tam sayı aşağı yuvarlama: bps = Math.round(yieldPct * 100) / 10000
        const bps = BigInt(Math.round(yieldPct * 100));
        const payout = (valPi * bps) / 10_000n;
        if (payout <= 0n) continue;

        await this.economy.store.withAccountLock(acct, async () => {
          const idemKey = `div:${weekKey}:${acct}:${code}`;
          if (this.economy.store.getIdempotentResult(idemKey)) return;
          await this.economy.store.appendLedger({
            ts: now,
            type: 'dividend',
            from: this.ecoConfig.SYSTEM_ACCOUNTS.TREASURY,
            to: acct,
            amount: payout,
            idempotencyKey: idemKey,
            meta: { asset: code, period: weekKey },
          });
          this.economy.store.saveIdempotentResult(idemKey, { ok: true, payout: toAmountString(payout) });
          paidCount += 1;
          totalPaid += payout;
          paidCodes.add(code);
        });
      }
    }

    this.lastDividendWeek = weekKey;
    this._dirtyState = true;

    const bulletin = this.engine.news.publishSystemBulletin({
      kind: 'dividend',
      category: 'dividend',
      codes: [...paidCodes],
      severity: 2,
      displayDir: 1,
      tr: `💰 Bilanço ve Temettü Haftası (${weekKey}): Temettülü kurgusal varlık sahiplerine toplam ${formatPi(totalPaid, 'tr')} dağıtıldı!`,
      en: `💰 Weekly Dividends (${weekKey}): A total of ${formatPi(totalPaid, 'en')} was distributed to eligible dividend asset holders!`,
      now,
    });
    this.sse.publish('news', bulletin);
    await this._postNewsToDiscordChannel(bulletin);

    return { ok: true, weekKey, paidCount, totalPaidPi: toAmountString(totalPaid) };
  }

  // =========================================================================
  // SAATLİK NET SERVET (DENGE EĞRİSİ — 90 GÜN)
  // =========================================================================

  _recordHourlyEquityIfDue(now = this.now()) {
    const hourKey = Math.floor(now / 3600_000);
    if (this.lastEquityHourKey === hourKey) return;
    this.lastEquityHourKey = hourKey;

    const retentionMs = (this.config.PERSISTENCE.EQUITY_SNAPSHOT_RETENTION_DAYS || 90) * 24 * 3600 * 1000;
    const cutoff = now - retentionMs;

    for (const acc of this.economy.store.getAllAccounts()) {
      if (acc.status === 'deleted') continue;
      const { portfolioValue } = this.getPortfolioMetricsForCore(acc.acct);
      const netWorth = acc.balance + portfolioValue;
      if (!this.equitySnapshots.has(acc.acct)) {
        this.equitySnapshots.set(acc.acct, []);
      }
      const list = this.equitySnapshots.get(acc.acct);
      list.push({
        ts: now,
        wallet: toAmountString(acc.balance),
        portfolio: toAmountString(portfolioValue),
        netWorth: toAmountString(netWorth),
      });
      while (list.length > 0 && list[0].ts < cutoff) {
        list.shift();
      }
    }
    this._dirtyPortfolios = true;
  }

  getEquityCurve(acct, { period = '7d', now = this.now() } = {}) {
    this.init();
    const parsed = parseAcct(acct);
    if (!parsed) return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };

    const periodHours =
      period === '24h' ? 24 : period === '30d' ? 30 * 24 : period === '90d' ? 90 * 24 : 7 * 24;
    const cutoff = now - periodHours * 3600 * 1000;
    const raw = (this.equitySnapshots.get(parsed.acct) || []).filter((p) => p.ts >= cutoff);

    // Anlık güncel noktayı sonuna ekle
    const acc = this.economy.store.getAccount(parsed.acct);
    const wallet = acc ? acc.balance : 0n;
    const { portfolioValue } = this.getPortfolioMetricsForCore(parsed.acct);
    const points = [
      ...raw,
      {
        ts: now,
        wallet: toAmountString(wallet),
        portfolio: toAmountString(portfolioValue),
        netWorth: toAmountString(wallet + portfolioValue),
      },
    ];

    return { ok: true, acct: parsed.acct, period, points };
  }

  // =========================================================================
  // HESAP SİLME / DONDURMA YAŞAM DÖNGÜSÜ
  // =========================================================================

  /**
   * 1. parça hesap silme/dondurma sırasında çağrılır:
   * - 'frozen': tüm aktif emirler iptal edilir.
   * - 'deleted': tüm aktif emirler iptal edilir, tüm pozisyonlar kasaya kapatılır/silinir ve equity temizlenir.
   */
  async handleAccountLifecycle({ acct, status, now = this.now() }) {
    const cleanAcct = String(acct || '');
    if (!cleanAcct) return;

    // Tüm aktif emirleri iptal et
    let changed = false;
    for (const [oid, o] of [...this.orders.entries()]) {
      if (o.acct === cleanAcct) {
        this.orders.delete(oid);
        changed = true;
      }
    }

    if (status === 'deleted') {
      // Kalan pozisyonları kasaya kapat (kasa lehine yakım/tasfiye) ve kişisel verileri temizle
      if (this.portfolios.delete(cleanAcct)) changed = true;
      if (this.equitySnapshots.delete(cleanAcct)) changed = true;
      for (const key of [...this.tradeCooldowns.keys()]) {
        if (key.startsWith(`${cleanAcct}:`)) this.tradeCooldowns.delete(key);
      }
    }

    if (changed) {
      this._dirtyPortfolios = true;
      this.persistPortfolios();
    }
  }

  // =========================================================================
  // DEVELOPER YÖNETİM İŞLEMLERİ (/ekonomi piyasa ...)
  // =========================================================================

  getAdminMarketStatus({ now = this.now() } = {}) {
    this.init();
    const sys = this.economy.store.getSystemBalances();
    return {
      ok: true,
      assetCount: this.engine.assets.size,
      paused: this.engine.paused,
      tickCount: this.engine.tickCount,
      lastTickAt: this.engine.lastTickAt,
      lastTickLagMs: this.engine.lastTickLagMs,
      openOrderCount: this.orders.size,
      haltedCodes: this.engine.getHaltedCodes(now),
      activeEvent: this.engine.news.activeGlobalEvent
        ? {
            id: this.engine.news.activeGlobalEvent.eventId,
            name: this.engine.news.activeGlobalEvent.def.name,
            endsAt: this.engine.news.activeGlobalEvent.endsAt,
          }
        : null,
      pendingManualEvents: this.engine.news.scheduledManualEvents.filter((e) => !e.activated).length,
      marketBalancePi: toAmountString(sys.treasury), // "Piyasa Dengesi" metriği (negatif olabilir)
      newsChannelConfigured: Boolean(this.config.NEWS_CHANNEL_ID),
      newsChannelId: this.config.NEWS_CHANNEL_ID,
      sseClients: this.sse.getClientCount(),
      mood: this.engine.mood,
    };
  }

  async adminSetPaused({ paused, adminId, guild = null, now = this.now() }) {
    this.init();
    this.engine.paused = Boolean(paused);
    this._dirtyState = true;
    this.persistState();

    this.economy.store.appendAudit({
      actorId: adminId,
      action: paused ? 'market.pause' : 'market.resume',
      reasonCode: paused ? 'ADMIN_PAUSE' : 'ADMIN_RESUME',
      ts: now,
    });

    const notice = this.engine.news.publishSystemBulletin({
      kind: 'event',
      category: 'admin_market',
      codes: [],
      severity: 3,
      displayDir: 0,
      tr: paused
        ? '⏸️ Piyade Kurgusal Borsası yönetim tarafından geçici olarak duraklatıldı.'
        : '▶️ Piyade Kurgusal Borsası yeniden işleme açıldı!',
      en: paused
        ? '⏸️ The fictional Piyade exchange has been temporarily paused by administration.'
        : '▶️ The fictional Piyade exchange has resumed trading!',
      now,
    });
    this.sse.publish(paused ? 'halt' : 'resume', { scope: 'market', ts: now });
    this.sse.publish('news', notice);
    await this._postNewsToDiscordChannel(notice);
    await this.economy._sendStaffLog(
      guild || this._guild,
      `🏛️ **Pi_COİN Borsa ${paused ? 'Duraklatıldı' : 'Devam Ettirildi'}** (Developer: \`${adminId}\`)`
    );

    return { ok: true, paused: this.engine.paused };
  }

  async adminTriggerEvent({ eventId, adminId, guild = null, now = this.now() }) {
    this.init();
    const res = this.engine.news.scheduleManualEvent({ eventId, now });
    if (!res.ok) return res;

    this.economy.store.appendAudit({
      actorId: adminId,
      action: 'market.trigger_event',
      reasonCode: `EVENT_${eventId}`.slice(0, 64),
      ts: now,
    });

    this.sse.publish('news', res.announcement);
    await this._postNewsToDiscordChannel(res.announcement);
    await this.economy._sendStaffLog(
      guild || this._guild,
      `📣 **El İle Borsa Olayı Planlandı:** \`${eventId}\` (${this.config.EVENT_ANNOUNCE_DELAY_MIN} dk sonra başlayacak, Developer: \`${adminId}\`)`
    );

    return {
      ok: true,
      eventId,
      startsAt: res.startsAt,
      endsAt: res.endsAt,
      delayMin: this.config.EVENT_ANNOUNCE_DELAY_MIN,
    };
  }

  async adminAddAsset({ rawDef, adminId, guild = null, now = this.now() }) {
    this.init();
    const res = this.engine.addAsset(rawDef, now);
    if (!res.ok) return res;

    this._dirtyState = true;
    this.persistState();
    this.economy.store.appendAudit({
      actorId: adminId,
      action: 'market.asset_add',
      reasonCode: `IPO_${res.asset.code}`,
      ts: now,
    });

    const notice = this.engine.news.publishSystemBulletin({
      kind: 'event',
      category: 'ipo',
      codes: [res.asset.code],
      severity: 2,
      displayDir: 1,
      tr: `🔔 Yeni Kurgusal Halka Arz: ${res.asset.name.tr} (${res.asset.code}) ${formatPriceMilli(res.asset.startPrice, 'tr')} başlangıç fiyatıyla borsaya katıldı!`,
      en: `🔔 New Fictional Listing: ${res.asset.name.en} (${res.asset.code}) joined the exchange at ${formatPriceMilli(res.asset.startPrice, 'en')}!`,
      now,
    });
    this.sse.publish('news', notice);
    await this._postNewsToDiscordChannel(notice);
    await this.economy._sendStaffLog(
      guild || this._guild,
      `🔔 **Yeni Borsa Varlığı Eklendi:** \`${res.asset.code}\` (Developer: \`${adminId}\`)`
    );
    return res;
  }

  async adminUpdateAsset({ code, patch, adminId, guild = null, now = this.now() }) {
    this.init();
    const res = this.engine.updateAssetConfig(code, patch);
    if (!res.ok) return res;

    this._dirtyState = true;
    this.persistState();
    this.economy.store.appendAudit({
      actorId: adminId,
      action: 'market.asset_config',
      reasonCode: `CFG_${res.asset.code}`,
      ts: now,
    });

    const notice = this.engine.news.publishSystemBulletin({
      kind: 'event',
      category: 'asset_update',
      codes: [res.asset.code],
      severity: 1,
      displayDir: 0,
      tr: `⚙️ Kurgusal Varlık Güncellemesi: ${res.asset.name.tr} (${res.asset.code}) piyasa parametreleri güncellendi.`,
      en: `⚙️ Asset Update: Market parameters for ${res.asset.name.en} (${res.asset.code}) were updated.`,
      now,
    });
    this.sse.publish('news', notice);
    await this._postNewsToDiscordChannel(notice);
    return res;
  }

  /**
   * Varlık kaldırma (Halka arz geri çekme): mevcut tüm sahiplerin pozisyonları son fiyattan
   * otomatik kapanış satışıyla ödenir, açık emirler iptal edilir ve duyuru yayınlanır.
   */
  async adminDelistAsset({ code, adminId, guild = null, now = this.now() }) {
    this.init();
    const cleanCode = String(code || '').trim().toUpperCase();
    const def = this.engine.assets.get(cleanCode);
    if (!def) return { ok: false, code: 'NOT_FOUND', error: 'Varlık bulunamadı.' };

    const lastPrice = this.engine.getPriceMilli(cleanCode);

    // 1. Bu varlıktaki tüm açık emirleri iptal et
    for (const [oid, o] of [...this.orders.entries()]) {
      if (o.code === cleanCode) this.orders.delete(oid);
    }

    // 2. Tüm sahiplerin pozisyonlarını son fiyattan kapanış satışıyla öde
    let settledHolders = 0;
    for (const [acct, posMap] of [...this.portfolios.entries()]) {
      const pos = posMap.get(cleanCode);
      if (!pos || pos.microUnits <= 0n) continue;
      const res = await this.sell({
        acct,
        code: cleanCode,
        all: true,
        guild: guild || this._guild,
        idempotencyKey: `delist:${cleanCode}:${acct}:${now}`,
        bypassCooldown: true,
        bypassHalt: true,
        now,
      });
      if (res.ok) settledHolders += 1;
    }

    // 3. Katalogdan kaldır ve duyur
    this.engine.removeAsset(cleanCode, now);
    this._dirtyState = true;
    this._dirtyPortfolios = true;
    this.persistAll(true);

    this.economy.store.appendAudit({
      actorId: adminId,
      action: 'market.asset_delist',
      reasonCode: `DELIST_${cleanCode}`,
      ts: now,
    });

    const notice = this.engine.news.publishSystemBulletin({
      kind: 'event',
      category: 'delist',
      codes: [cleanCode],
      severity: 3,
      displayDir: 0,
      tr: `📤 Halka Arz Geri Çekme: ${def.name.tr} (${cleanCode}) borsadan çekildi; tüm pozisyonlar ${formatPriceMilli(lastPrice, 'tr')} son fiyattan kapatıldı.`,
      en: `📤 Delisting: ${def.name.en} (${cleanCode}) has been delisted; all positions were settled at ${formatPriceMilli(lastPrice, 'en')}.`,
      now,
    });
    this.sse.publish('news', notice);
    await this._postNewsToDiscordChannel(notice);
    await this.economy._sendStaffLog(
      guild || this._guild,
      `📤 **Varlık Kaldırıldı (Halka Arz Geri Çekme):** \`${cleanCode}\` | Kapanış ödenen sahip: \`${settledHolders}\` (Developer: \`${adminId}\`)`
    );

    return { ok: true, code: cleanCode, settledHolders, lastPriceMilli: toAmountString(lastPrice) };
  }

  async adminCloseSeason({ period = 'month', adminId, guild = null, now = this.now() }) {
    this.init();
    const lb = this.economy.getLeaderboard({
      scope: 'networth',
      period: period === 'week' ? 'week' : 'month',
      guild: guild || this._guild,
      now,
    });

    this.economy.store.appendAudit({
      actorId: adminId,
      action: 'market.season_close',
      reasonCode: `SEASON_${period.toUpperCase()}`,
      ts: now,
    });

    const notice = this.engine.news.publishSystemBulletin({
      kind: 'event',
      category: 'season_close',
      codes: [],
      severity: 2,
      displayDir: 1,
      tr: `🏆 Sezon Kapanışı (${lb.periodKey}): Kurgusal Piyade borsası ${period === 'week' ? 'haftalık' : 'aylık'} net servet liderlik kaydı alındı!`,
      en: `🏆 Season Close (${lb.periodKey}): Fictional Piyade exchange ${period} net worth leaderboard snapshot recorded!`,
      now,
    });
    this.sse.publish('news', notice);
    await this._postNewsToDiscordChannel(notice);

    return { ok: true, periodKey: lb.periodKey, topCount: lb.items.length };
  }

  // =========================================================================
  // KALICILIK VE KAPANIŞ
  // =========================================================================

  _serializeOrder(o) {
    return {
      id: o.id,
      acct: o.acct,
      code: o.code,
      type: o.type,
      triggerPriceMilli: toAmountString(o.triggerPriceMilli),
      amountPi: o.amountPi !== null ? toAmountString(o.amountPi) : null,
      microUnits: o.microUnits !== null ? toAmountString(o.microUnits) : null,
      sellAll: Boolean(o.sellAll),
      status: o.status,
      createdAt: o.createdAt,
      expiresAt: o.expiresAt,
    };
  }

  persistState() {
    const state = this.engine.exportState();
    state.lastDividendWeek = this.lastDividendWeek;
    state.lastEquityHourKey = this.lastEquityHourKey;
    writeJsonAtomicWithBak(this.statePath, state);
    writeJsonAtomicWithBak(this.candlesPath, this.engine.candles.exportState());
    this._dirtyState = false;
  }

  persistPortfolios() {
    const portfoliosObj = {};
    for (const [acct, posMap] of this.portfolios.entries()) {
      portfoliosObj[acct] = {};
      for (const [code, pos] of posMap.entries()) {
        if (pos && pos.microUnits > 0n) {
          portfoliosObj[acct][code] = {
            microUnits: toAmountString(pos.microUnits),
            costBasisPi: toAmountString(pos.costBasisPi),
          };
        }
      }
    }

    const ordersArr = [...this.orders.values()].map((o) => this._serializeOrder(o));
    const equityObj = {};
    for (const [acct, list] of this.equitySnapshots.entries()) {
      equityObj[acct] = list;
    }

    writeJsonAtomicWithBak(this.portfoliosPath, {
      schemaVersion: 1,
      savedAt: this.now(),
      portfolios: portfoliosObj,
      orders: ordersArr,
      equitySnapshots: equityObj,
      dayStartPortfolios: this.dayStartPortfolios,
    });
    this._dirtyPortfolios = false;
  }

  persistAll(force = false) {
    if (force || this._dirtyState) this.persistState();
    if (force || this._dirtyPortfolios) this.persistPortfolios();
  }

  _importPortfolios(raw) {
    if (!raw || typeof raw !== 'object') return;
    this.portfolios.clear();
    if (raw.portfolios && typeof raw.portfolios === 'object') {
      for (const [acct, posObj] of Object.entries(raw.portfolios)) {
        const map = new Map();
        for (const [code, p] of Object.entries(posObj || {})) {
          if (!p) continue;
          const units = toBigIntStrict(p.microUnits ?? '0', { allowZero: true, allowNegative: false });
          const cost = toBigIntStrict(p.costBasisPi ?? '0', { allowZero: true, allowNegative: false });
          if (units > 0n) {
            map.set(code, { microUnits: units, costBasisPi: cost });
          }
        }
        if (map.size > 0) this.portfolios.set(acct, map);
      }
    }

    this.orders.clear();
    if (Array.isArray(raw.orders)) {
      for (const o of raw.orders) {
        if (!o || !o.id || o.status !== 'active') continue;
        this.orders.set(o.id, {
          id: String(o.id),
          acct: String(o.acct),
          code: String(o.code),
          type: String(o.type),
          triggerPriceMilli: toBigIntStrict(o.triggerPriceMilli, { allowZero: false, allowNegative: false }),
          amountPi: o.amountPi ? toBigIntStrict(o.amountPi, { allowZero: false, allowNegative: false }) : null,
          microUnits: o.microUnits ? toBigIntStrict(o.microUnits, { allowZero: false, allowNegative: false }) : null,
          sellAll: Boolean(o.sellAll),
          status: 'active',
          createdAt: Number(o.createdAt) || this.now(),
          expiresAt: Number(o.expiresAt) || this.now() + 7 * 24 * 3600 * 1000,
        });
      }
    }

    this.equitySnapshots.clear();
    if (raw.equitySnapshots && typeof raw.equitySnapshots === 'object') {
      for (const [acct, list] of Object.entries(raw.equitySnapshots)) {
        if (Array.isArray(list)) {
          this.equitySnapshots.set(acct, list);
        }
      }
    }

    if (raw.dayStartPortfolios && typeof raw.dayStartPortfolios === 'object') {
      this.dayStartPortfolios = {
        day: typeof raw.dayStartPortfolios.day === 'string' ? raw.dayStartPortfolios.day : null,
        byAcct: raw.dayStartPortfolios.byAcct && typeof raw.dayStartPortfolios.byAcct === 'object'
          ? { ...raw.dayStartPortfolios.byAcct }
          : {},
      };
    }
  }

  shutdown() {
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    if (this._saveTimer) {
      clearInterval(this._saveTimer);
      this._saveTimer = null;
    }
    this.sse.shutdown();
    try {
      this.persistAll(true);
    } catch {}
  }
}

module.exports = {
  MarketService,
};
