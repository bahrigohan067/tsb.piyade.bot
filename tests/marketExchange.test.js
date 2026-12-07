/**
 * Pi_COİN Kurgusal Borsa Kapsamlı Test Paketi (tests/marketExchange.test.js)
 *
 * 2. parçanın tüm ilkelerini, BigInt orantılı sahipliğini, ücret/vergi/pozisyon sınırlarını,
 * emirleri, devre kesiciyi, mumları, kriptografik rastgeleliği (Math.random yasağı),
 * haber/olay/temettü/etkinlik endeksini, /borsa & /ekonomi piyasa komutlarını,
 * REST API + SSE canlı akışını ve kalıcılığı doğrular.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Collection, MessageFlags } = require('discord.js');

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-mkt-db-'));
process.env.DATA_DIR = tempDbDir;
process.env.API_SECRET = 'test-mkt-api-secret-777';
process.env.GUILD_ID = '1559313292651008040';

const rootConfig = require('../config');
rootConfig.API_SECRET = 'test-mkt-api-secret-777';

const economyConfig = require('../config/economy.config');
const marketConfig = require('../config/market.config');
const { createEconomyService } = require('../src/economy');
const { createMarketService, MarketEngine } = require('../src/economy/market');
const mktMath = require('../src/economy/market/math');
const { DEFAULT_ASSETS } = require('../src/economy/market/assets');
const { NEWS_TEMPLATES, STORY_ARCS, GLOBAL_EVENTS, COMPANY_STORIES } = require('../src/economy/market/newsLibrary');
const { handleMarketButton, getMarketDisclaimer } = require('../src/economy/market/ui');
const borsaCommand = require('../src/commands/borsa');
const ekonomiCommand = require('../src/commands/ekonomi');
const { createApp } = require('../src/api/server');
const economyRoutes = require('../src/api/routes/economy');
const { verifyEconomyDir } = require('../scripts/eco-verify');
const { runMonteCarloMartingale } = require('../scripts/market-simulate');

function createMarketHarness({ startMs = Date.UTC(2026, 5, 7, 16, 50, 0), mktOverrides = {} } = {}) {
  const ecoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-mkt-unit-'));
  let nowMs = startMs;
  const nowFn = () => nowMs;

  const customMktCfg = {
    ...marketConfig,
    ...mktOverrides,
    FEE: { ...marketConfig.FEE, ...(mktOverrides.FEE || {}) },
    MAX_POSITION: { ...marketConfig.MAX_POSITION, ...(mktOverrides.MAX_POSITION || {}) },
    CIRCUIT: { ...marketConfig.CIRCUIT, ...(mktOverrides.CIRCUIT || {}) },
  };

  const membersCache = new Collection();
  const channelsCache = new Collection();
  const registrations = new Map();
  const sentLogs = [];
  const sentNews = [];

  channelsCache.set(economyConfig.LOG_CHANNEL_ID, {
    id: economyConfig.LOG_CHANNEL_ID,
    send: async (p) => {
      sentLogs.push(p);
      return { id: `log_${sentLogs.length}` };
    },
  });

  const newsChId = customMktCfg.NEWS_CHANNEL_ID || '1559999999999999999';
  if (customMktCfg.NEWS_CHANNEL_ID) {
    channelsCache.set(newsChId, {
      id: newsChId,
      send: async (p) => {
        sentNews.push(p);
        return { id: `nw_${sentNews.length}` };
      },
    });
  }

  function addMember({
    id,
    displayName = `Trader_${id}`,
    registered = true,
    developer = false,
    yonetmen = false,
    suspended = false,
  }) {
    const roleIds = [];
    if (registered) roleIds.push(rootConfig.ROLES.REGISTERED_CHECK);
    if (developer) roleIds.push(rootConfig.ROLES.DEVELOPER);
    if (yonetmen) roleIds.push(rootConfig.ROLES.TRYOUT_STAFF);
    if (suspended) roleIds.push(rootConfig.ROLES.SUSPENDED);

    const roleMap = new Collection(roleIds.map((r) => [String(r), { id: String(r) }]));
    const regAt = startMs - 72 * 3600 * 1000;
    const member = {
      id: String(id),
      displayName,
      joinedTimestamp: regAt,
      user: {
        id: String(id),
        username: displayName.toLowerCase(),
        globalName: displayName,
        bot: false,
        displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}/a.png`,
      },
      roles: { cache: roleMap },
      permissions: { has: () => false },
    };
    membersCache.set(String(id), member);
    if (registered) registrations.set(String(id), { discordId: String(id), displayName, approvedAt: regAt });
    return member;
  }

  const guild = {
    id: rootConfig.GUILD_ID,
    members: { cache: membersCache, fetch: async (uid) => membersCache.get(String(uid)) || null },
    channels: { cache: channelsCache, fetch: async (cid) => channelsCache.get(String(cid)) || null },
  };
  const mockDb = {
    getRegistrationByDiscordId: (uid) => registrations.get(String(uid)) || null,
    getAllSiteApplications: () => [],
  };

  const economy = createEconomyService({ dataDir: ecoDir, nowFn, db: mockDb });
  economy.init();
  economy._guild = guild;

  const market = createMarketService({ economy, config: customMktCfg, nowFn });
  market.init();
  market._guild = guild;

  return {
    ecoDir,
    economy,
    market,
    guild,
    sentLogs,
    sentNews,
    addMember,
    getNow: () => nowMs,
    setNow: (ms) => {
      nowMs = ms;
    },
    advanceMs: (d) => {
      nowMs += d;
    },
    cleanup: () => {
      market.shutdown();
      economy.shutdown();
      try {
        fs.rmSync(ecoDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

function makeSlash({ member, guild, channelId = economyConfig.COMMAND_CHANNEL_IDS[0], group = null, subcommand, options = {}, locale = 'tr' }) {
  const replies = [];
  return {
    id: `m_int_${Math.random().toString(36).slice(2, 10)}`,
    channelId,
    locale,
    guild,
    member,
    user: member.user,
    replies,
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => subcommand,
      getString: (k) => (k in options ? options[k] : null),
      getInteger: (k) => (k in options ? options[k] : null),
      getNumber: (k) => (k in options ? options[k] : null),
      getBoolean: (k) => (k in options ? options[k] : null),
      getUser: (k) => (k in options ? options[k] : null),
    },
    reply: async (p) => {
      replies.push(p);
      return p;
    },
  };
}

function httpReq(port, { method = 'GET', path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(data);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// =========================================================================
// TEST 1: Kod Taraması (Math.random YASAK), 24 Varlık, Haber Kütüphanesi ve BigInt Orantılı Sahiplik
// =========================================================================
test('1. Math.random yasağı kod taraması, 24 benzersiz 4 harfli varlık, haber kütüphanesi boyutları ve BigInt orantılı sahiplik', () => {
  // 1a. Tüm borsa kaynak dosyalarında Math.random KESİNLİKLE yasaktır!
  const marketDir = path.join(__dirname, '..', 'src', 'economy', 'market');
  const filesToScan = [
    ...fs
      .readdirSync(marketDir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(marketDir, f)),
    path.join(__dirname, '..', 'scripts', 'market-simulate.js'),
  ];
  for (const fp of filesToScan) {
    const src = fs.readFileSync(fp, 'utf8');
    // Yorum satırları dışındaki kodda Math.random çağrısı yasak
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\bMath\.random\b/.test(stripped), false, `Math.random bulundu: ${fp}`);
  }

  // 1b. Tam 24 varlık, benzersiz 4 karakter kodlar, ilk 3 sabit
  assert.equal(DEFAULT_ASSETS.length, 24);
  const codes = new Set(DEFAULT_ASSETS.map((a) => a.code));
  assert.equal(codes.size, 24);
  assert.ok(DEFAULT_ASSETS.every((a) => /^[A-Z0-9]{4}$/.test(a.code)));
  assert.deepEqual(
    DEFAULT_ASSETS.filter((a) => a.pinned).map((a) => a.code),
    ['PYDH', 'TACM', 'BCNG']
  );

  // 1c. Haber kütüphanesi asgari zenginlik sınırları
  assert.ok(NEWS_TEMPLATES.length >= 120);
  assert.ok(STORY_ARCS.length >= 40);
  assert.ok(GLOBAL_EVENTS.length >= 12);
  assert.ok(COMPANY_STORIES.length >= 15);

  // 1d. Orantılı sahiplik kanıtı: fiyat 2x -> değer 2x, fiyat 0.5x -> değer 0.5x
  const buy = mktMath.computeBuyQuote({ spendPi: 1005n, priceMilli: 100_000n, buyBps: 50, minFee: 1 });
  assert.equal(buy.ok, true);
  assert.equal(buy.fee, 5n);
  assert.equal(buy.principal, 1000n);
  assert.equal(buy.microUnits, 10_000_000n); // tam 10.000000 adet

  const val1x = mktMath.computePositionValuePi(buy.microUnits, 100_000n);
  const val2x = mktMath.computePositionValuePi(buy.microUnits, 200_000n);
  const valHalf = mktMath.computePositionValuePi(buy.microUnits, 50_000n);
  assert.equal(val1x, 1000n);
  assert.equal(val2x, 2000n);
  assert.equal(valHalf, 500n);
});

// =========================================================================
// TEST 2: Alım/Satım, Ücret, Kâr Vergisi (Zarar Muaf), MAX_POSITION, Cooldown ve Piyasa Dengesi (Eksi Kasa)
// =========================================================================
test('2. Alım/satım, ücret, %2 kâr vergisi (zarar muaf), MAX_POSITION, cooldown ve eksi kasa Piyasa Dengesi + eco:verify', async () => {
  const h = createMarketHarness();
  try {
    const u1 = h.addMember({ id: '9001', displayName: 'Yatirimci1' });
    await h.economy.getBalanceSummary({ acct: 'd:9001', member: u1 });

    // Tier 3 pozisyon sınırı (%25 net servet = 1250 Pi): 2000 Pi alım reddedilir
    const overTier3 = await h.market.buy({
      acct: 'd:9001',
      code: 'MEMK',
      amountPi: 2000,
      member: u1,
      idempotencyKey: 'b_t3_over',
    });
    assert.equal(overTier3.ok, false);
    assert.equal(overTier3.code, 'LIMIT_REACHED');

    // PYDH alımı (1000 Pi -> ücret 5 Pi, anapara 995 Pi)
    const buy1 = await h.market.buy({
      acct: 'd:9001',
      code: 'PYDH',
      amountPi: 1000,
      member: u1,
      idempotencyKey: 'b_pyd_1',
    });
    assert.equal(buy1.ok, true);
    assert.equal(buy1.feePi, '5');
    assert.equal(buy1.principalPi, '995');

    // Aynı varlıkta 10 sn bekleme süresi (COOLDOWN)
    const buyCd = await h.market.buy({
      acct: 'd:9001',
      code: 'PYDH',
      amountPi: 100,
      member: u1,
      idempotencyKey: 'b_pyd_cd',
    });
    assert.equal(buyCd.ok, false);
    assert.equal(buyCd.code, 'COOLDOWN');

    // Fiyatı 3 katına çıkar (100 -> 300 Pi) -> satışta kâr vergisi (%2) kesilir VE kasa eksiye (Piyasa Dengesi) iner!
    h.advanceMs(15_000);
    h.market.engine.states.get('PYDH').priceMilli = 300_000n;
    const sellProfit = await h.market.sell({
      acct: 'd:9001',
      code: 'PYDH',
      all: true,
      member: u1,
      idempotencyKey: 's_pyd_profit',
    });
    assert.equal(sellProfit.ok, true);
    assert.ok(BigInt(sellProfit.realizedPnlPi) > 0n);
    assert.ok(BigInt(sellProfit.taxPi) > 0n); // Kâr vergisi kesildi!
    assert.ok(h.economy.store.treasury < 0n); // Kasa eksiye inebiliyor ("Piyasa Dengesi")!

    // Zararına satışta vergi 0'dır
    h.advanceMs(15_000);
    await h.market.buy({ acct: 'd:9001', code: 'BCNG', amountPi: 1000, member: u1, idempotencyKey: 'b_bcng' });
    h.advanceMs(15_000);
    h.market.engine.states.get('BCNG').priceMilli = 40_000n; // %50 düşüş
    const sellLoss = await h.market.sell({
      acct: 'd:9001',
      code: 'BCNG',
      all: true,
      member: u1,
      idempotencyKey: 's_bcng_loss',
    });
    assert.equal(sellLoss.ok, true);
    assert.ok(BigInt(sellLoss.realizedPnlPi) < 0n);
    assert.equal(sellLoss.taxPi, '0'); // Zarar vergiden muaf!

    // Eksi kasaya rağmen defter değişmezleri ve eco:verify %100 GEÇER!
    h.economy.store.snapshot(true);
    const ver = verifyEconomyDir(h.ecoDir);
    assert.equal(ver.ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 3: Emirler (Tetik, Boşluk, İptal, Yeniden Başlatma, Çift Doldurma Yok), Halt & Mumlar
// =========================================================================
test('3. Emirler (tetik/boşluk/yetersiz bakiye iptal/yeniden başlatma/çift doldurma yok), devre kesici ve mum toplama', async () => {
  const h = createMarketHarness();
  try {
    const u1 = h.addMember({ id: '9101', displayName: 'Emirci' });
    await h.economy.getBalanceSummary({ acct: 'd:9101', member: u1 });

    // Limit Al emri: PYDH <= 90 Pi olunca 500 Pi al (fon emir anında KİLİTLENMEZ!)
    const ord1 = await h.market.placeOrder({
      acct: 'd:9101',
      code: 'PYDH',
      type: 'limit_buy',
      triggerPriceMilli: 90_000n,
      amountPi: 500,
      member: u1,
      idempotencyKey: 'ord_1',
    });
    assert.equal(ord1.ok, true);
    assert.equal(h.economy.store.getAccount('d:9101').balance, 5000n); // Kilitlenmedi!

    // Kalıcılık: kapat ve yeniden aç (CATCHUP_ON_RESTART: false -> emir korunur, kaçırılan tick oynatılmaz)
    h.market.persistAll(true);
    const savedTickCount = h.market.engine.tickCount;
    h.advanceMs(3 * 3600 * 1000); // 3 saat kapalı kaldı
    const restarted = createMarketService({
      economy: h.economy,
      config: h.market.config,
      nowFn: h.getNow,
    });
    restarted.init();
    restarted._guild = h.guild;
    assert.equal(restarted.engine.tickCount, savedTickCount); // Kapalı kalınan 3 saat atlandı!
    assert.equal(restarted.listOrders('d:9101').items.length, 1); // Emir korundu!

    // Varlık HALT durumundayken alım/satım ve emir doldurma DURUR
    restarted.engine.states.get('PYDH').priceMilli = 85_000n; // Boşlukla 90 altına indi
    restarted.engine.states.get('PYDH').haltedUntil = h.getNow() + 120_000;
    const buyHalted = await restarted.buy({
      acct: 'd:9101',
      code: 'PYDH',
      amountPi: 100,
      member: u1,
      idempotencyKey: 'b_halt',
    });
    assert.equal(buyHalted.ok, false);
    assert.equal(buyHalted.code, 'MARKET_HALTED');
    const fillsWhileHalted = await restarted.processOrdersForTick({ now: h.getNow() });
    assert.equal(fillsWhileHalted.length, 0);

    // Halt bitince emir O ANKİ tick fiyatından (85 Pi) tek sefer dolar (çift doldurma yok)
    restarted.engine.states.get('PYDH').haltedUntil = null;
    const fills = await restarted.processOrdersForTick({ now: h.getNow() });
    assert.equal(fills.length, 1);
    assert.equal(fills[0].status, 'filled');
    assert.equal(fills[0].fillPriceMilli, '85000'); // Boşluk fiyatı şeffaf
    const secondRun = await restarted.processOrdersForTick({ now: h.getNow() });
    assert.equal(secondRun.length, 0); // Çift doldurma yok!

    // Bakiye yetmeyen emir tetiklenince temizce iptal olur
    const ordTooBig = await restarted.placeOrder({
      acct: 'd:9101',
      code: 'BCNG',
      type: 'limit_buy',
      triggerPriceMilli: 999_000n,
      amountPi: 999_999,
      member: u1,
      idempotencyKey: 'ord_big',
    });
    assert.equal(ordTooBig.ok, true);
    const failFills = await restarted.processOrdersForTick({ now: h.getNow() });
    assert.equal(failFills[0].status, 'cancelled_insufficient');

    // Mum toplama: 5 zaman dilimi + sahte başlangıç geçmişi yok (historyBuilding: true)
    await restarted.runTick({ now: h.getNow(), isReopen: true });
    h.advanceMs(65_000);
    const tick2 = await restarted.runTick({ now: h.getNow() });
    assert.ok(tick2.completedCandles.length > 0);
    const c1m = restarted.engine.candles.getCandles('PYDH', { tf: '1m' });
    assert.equal(c1m.historyBuilding, true);
    assert.ok(c1m.candles.length >= 2);
    assert.equal(c1m.candles[0].reopen, true);

    restarted.shutdown();
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 4: Temettü, Etkinlik Endeksi Sınırı, Manuel Olay 5 dk Gecikme, Halka Arz Geri Çekme ve Hesap Silme
// =========================================================================
test('4. Haftalık temettü, Sunucu Etkinlik Endeksi (±%1.5), 5 dk manuel olay gecikmesi, delist, hesap silme ve martingale', async () => {
  // 7 Haziran 2026 Pazar 19:55 Europe/Istanbul = 16:55 UTC
  const h = createMarketHarness({ startMs: Date.UTC(2026, 5, 7, 16, 55, 0) });
  try {
    const u1 = h.addMember({ id: '9201', displayName: 'TemettuSahibi' });
    const u2 = h.addMember({ id: '9202', displayName: 'Silinecek' });

    await h.market.buy({ acct: 'd:9201', code: 'PYDH', amountPi: 2500, member: u1, idempotencyKey: 'div_b1' });
    await h.market.buy({ acct: 'd:9202', code: 'TACM', amountPi: 2000, member: u2, idempotencyKey: 'del_b2' });

    // Pazar 20:05 TR -> haftalık temettü otomatik ödenir!
    const balBeforeDiv = h.economy.store.getAccount('d:9201').balance;
    h.advanceMs(10 * 60 * 1000);
    await h.market.runTick({ now: h.getNow() });
    const balAfterDiv = h.economy.store.getAccount('d:9201').balance;
    assert.ok(balAfterDiv > balBeforeDiv); // PYDH %0.4 temettü yattı!

    // Sunucu Etkinlik Endeksi en çok ±%1.5/gün ile sınırlıdır
    h.market.engine.recordAnonymousServerActivity({ onlineCount: 1000, voiceCount: 500, totalRegistered: 1000, now: h.getNow() });
    const effHigh = h.market.engine.getServerActivityDailyEffect(h.getNow());
    assert.ok(effHigh <= 0.0150001 && effHigh >= -0.0150001);

    // El ile olay tetikleme: 5 dk önceden duyurulur, 5 dk dolmadan aktif OLMAZ!
    const trig = await h.market.adminTriggerEvent({ eventId: 'rate_cut', adminId: '9999', guild: h.guild, now: h.getNow() });
    assert.equal(trig.ok, true);
    assert.equal(h.market.engine.news.activeGlobalEvent, null); // Henüz başlamadı!
    const bondBefore = h.market.engine.getPriceMilli('HZBN');
    h.advanceMs(5 * 60 * 1000 + 1000);
    await h.market.runTick({ now: h.getNow() });
    assert.equal(h.market.engine.news.activeGlobalEvent?.eventId, 'rate_cut'); // 5 dk sonra aktif!
    assert.ok(h.market.engine.getPriceMilli('HZBN') > bondBefore); // Faiz indiriminde bono yukarı adım attı!

    // Varlık kaldırma (halka arz geri çekme): mevcut sahiplere son fiyattan kapanış satışı ödenir
    const delistRes = await h.market.adminDelistAsset({ code: 'PYDH', adminId: '9999', guild: h.guild, now: h.getNow() });
    assert.equal(delistRes.ok, true);
    assert.equal(delistRes.settledHolders, 1);
    assert.equal(h.market.getPortfolio('d:9201').positions.length, 0);

    // Hesap silme: açık emirler iptal olur, pozisyonlar kapatılır ve eco:verify geçer
    await h.market.placeOrder({
      acct: 'd:9202',
      code: 'BCNG',
      type: 'limit_buy',
      triggerPriceMilli: 50_000n,
      amountPi: 100,
      member: u2,
      idempotencyKey: 'del_ord',
    });
    assert.equal(h.market.listOrders('d:9202').items.length, 1);
    await h.economy.setAccountStatus({ acct: 'd:9202', status: 'deleted', actorId: 'sys', reason: 'LEFT' });
    assert.equal(h.market.listOrders('d:9202').items.length, 0);
    assert.equal(h.market.portfolios.has('d:9202'), false);
    h.economy.store.snapshot(true);
    assert.equal(verifyEconomyDir(h.ecoDir).ok, true);

    // Hızlı Monte Carlo Martingale doğrulaması (5000 yol: E[P_T/P_0] ≈ 1)
    const mc = runMonteCarloMartingale({ paths: 5000, days: 20 });
    assert.equal(mc.martingaleOk, true, `Martingale dışı: ${mc.meanRatio}`);
    assert.equal(mc.regimeNeutralOk, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 5: /borsa & /ekonomi piyasa Komutları, Otomatik Tamamlama, Kanal Kuralı ve Kurgusal İbare
// =========================================================================
test('5. /borsa (autocomplete, kanal kuralı, onaylı al/sat, kurgusal ibare) ve /ekonomi piyasa (sıkı Developer)', async () => {
  const h = createMarketHarness();
  try {
    const uReg = h.addMember({ id: '9301', displayName: 'BorsaUye' });
    const uYon = h.addMember({ id: '9302', displayName: 'Yonetmen', yonetmen: true });
    const uDev = h.addMember({ id: '9303', displayName: 'Developer', developer: true });

    // Slash komut JSON şemalarının geçerli oluştuğunu doğrula
    assert.equal(borsaCommand.data.toJSON().name, 'borsa');
    assert.equal(ekonomiCommand.data.toJSON().name, 'ekonomi');

    // Otomatik tamamlama: Türkçe harf duyarsız ('sicak' -> SCKE, 'tac' -> TACM)
    let autoChoices = [];
    await borsaCommand.autocomplete(
      {
        locale: 'tr',
        user: uReg.user,
        member: uReg,
        options: { getFocused: () => ({ name: 'kod', value: 'sıcak' }) },
        respond: async (c) => {
          autoChoices = c;
        },
      },
      { service: h.market }
    );
    assert.ok(autoChoices.some((c) => c.value === 'SCKE'));

    // Komut kanalı kuralı: /borsa al komut kanalı dışında çalışmaz; /borsa liste her yerde ephemeral çalışır
    const wrongChBuy = makeSlash({
      member: uReg,
      guild: h.guild,
      channelId: '111111111111111111',
      subcommand: 'al',
      options: { kod: 'PYDH', miktar: '500' },
    });
    await borsaCommand.execute(wrongChBuy, { service: h.market });
    assert.ok(wrongChBuy.replies[0].content.includes('<#1559316204030533722>'));
    assert.ok(wrongChBuy.replies[0].content.includes(getMarketDisclaimer('tr')));

    const listAnyCh = makeSlash({
      member: uReg,
      guild: h.guild,
      channelId: '111111111111111111',
      subcommand: 'liste',
      locale: 'en-US',
    });
    await borsaCommand.execute(listAnyCh, { service: h.market });
    assert.equal(Boolean(listAnyCh.replies[0].flags & MessageFlags.Ephemeral), true);
    assert.ok(JSON.stringify(listAnyCh.replies[0]).includes(getMarketDisclaimer('en')));

    // /borsa al -> önizleme + Onayla düğmesiyle gerçek alım
    const buySlash = makeSlash({
      member: uReg,
      guild: h.guild,
      subcommand: 'al',
      options: { kod: 'PYDH', miktar: '500' },
    });
    await borsaCommand.execute(buySlash, { service: h.market });
    const confirmId = buySlash.replies[0].components[0].components[0].data.custom_id;
    assert.ok(confirmId.startsWith('mkt_buy_ok:'));

    const btnUpdates = [];
    await handleMarketButton(
      {
        customId: confirmId,
        locale: 'tr',
        user: uReg.user,
        member: uReg,
        guild: h.guild,
        update: async (p) => btnUpdates.push(p),
        reply: async () => {},
      },
      { service: h.market }
    );
    assert.ok(JSON.stringify(btnUpdates[0]).includes('Alımı Tamamlandı'));
    assert.ok(JSON.stringify(btnUpdates[0]).includes(getMarketDisclaimer('tr')));

    // /ekonomi piyasa durum: Yönetmenlik REDDEDİLİR, Developer GEÇER
    const yonInt = makeSlash({ member: uYon, guild: h.guild, group: 'piyasa', subcommand: 'durum' });
    await ekonomiCommand.execute(yonInt, { service: h.economy, market: h.market });
    assert.ok(yonInt.replies[0].content.includes('Developer'));

    const devInt = makeSlash({ member: uDev, guild: h.guild, group: 'piyasa', subcommand: 'durum' });
    await ekonomiCommand.execute(devInt, { service: h.economy, market: h.market });
    assert.ok(JSON.stringify(devInt.replies[0]).includes('Piyasa Dengesi'));
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 6: REST API (/api/economy/markets, candles+ETag/304, buy/sell, orders, equity) ve SSE + Last-Event-ID
// =========================================================================
test('6. REST API tüm borsa uçları, ETag/304, gizli durum sızıntısı olmaması ve SSE Last-Event-ID akışı', async () => {
  const h = createMarketHarness();
  h.addMember({ id: '9401', displayName: 'ApiTrader' });

  economyRoutes.setEconomyServiceForApi(h.economy);
  economyRoutes.setMarketServiceForApi(h.market);
  economyRoutes.resetEconomyApiState();

  const mockClient = {
    isReady: () => true,
    user: { tag: 'TestBot#0001' },
    guilds: { cache: new Collection([[h.guild.id, h.guild]]) },
  };
  const app = createApp(mockClient);
  const server = app.listen(0);
  const port = server.address().port;

  const svcHeaders = (acct = 'd:9401', extra = {}) => ({
    Authorization: `Bearer ${rootConfig.API_SECRET}`,
    'X-Actor-Type': 'site-service',
    'X-Actor-Id': 'site',
    ...(acct ? { 'X-Acting-Account': acct } : {}),
    ...extra,
  });

  try {
    // 1. Diğer aktörlere 403
    const denied = await httpReq(port, {
      path: '/api/economy/markets',
      headers: { Authorization: `Bearer ${rootConfig.API_SECRET}`, 'X-Actor-Type': 'discord', 'X-Actor-Id': '9401' },
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'ACTOR_NOT_ALLOWED');

    // 2. GET /api/economy/markets — gizli motor durumu (fundamentalMilli, regime, bubble) ASLA sızmaz!
    await h.market.runTick({ now: h.getNow() });
    const listRes = await httpReq(port, { path: '/api/economy/markets', headers: svcHeaders(null) });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.items.length, 24);
    assert.equal(listRes.raw.includes('fundamentalMilli'), false);
    assert.equal(listRes.raw.includes('marketRegime'), false);
    assert.equal(listRes.raw.includes('burstTargetRatio'), false);
    assert.equal(listRes.body.marketDisclaimer, getMarketDisclaimer('tr'));

    // 3. GET /markets/PYDH/candles + ETag -> 304 Not Modified
    const cand1 = await httpReq(port, { path: '/api/economy/markets/PYDH/candles?tf=5m', headers: svcHeaders(null) });
    assert.equal(cand1.status, 200);
    assert.ok(cand1.headers.etag);
    const cand304 = await httpReq(port, {
      path: '/api/economy/markets/PYDH/candles?tf=5m',
      headers: svcHeaders(null, { 'If-None-Match': cand1.headers.etag }),
    });
    assert.equal(cand304.status, 304);

    // 4. POST buy -> GET portfolio -> POST order -> GET orders -> DELETE order -> GET equity & mood & news
    const buyRes = await httpReq(port, {
      method: 'POST',
      path: '/api/economy/markets/PYDH/buy',
      headers: svcHeaders('d:9401', { 'Idempotency-Key': 'api-mkt-b1' }),
      body: { amountPi: 600 },
    });
    assert.equal(buyRes.status, 200);

    const pfRes = await httpReq(port, { path: '/api/economy/portfolio', headers: svcHeaders('d:9401') });
    assert.equal(pfRes.status, 200);
    assert.equal(pfRes.body.positions.length, 1);

    const ordCreate = await httpReq(port, {
      method: 'POST',
      path: '/api/economy/orders',
      headers: svcHeaders('d:9401', { 'Idempotency-Key': 'api-mkt-o1' }),
      body: { code: 'PYDH', type: 'take_profit', triggerPriceMilli: '250000', all: true },
    });
    assert.equal(ordCreate.status, 201);
    const oid = ordCreate.body.order.id;

    const ordDel = await httpReq(port, {
      method: 'DELETE',
      path: `/api/economy/orders/${oid}`,
      headers: svcHeaders('d:9401', { 'Idempotency-Key': 'api-mkt-od1' }),
    });
    assert.equal(ordDel.status, 200);

    const eqRes = await httpReq(port, { path: '/api/economy/equity?period=7d', headers: svcHeaders('d:9401') });
    assert.equal(eqRes.status, 200);
    assert.ok(eqRes.body.points.length >= 1);

    const moodRes = await httpReq(port, { path: '/api/economy/market/mood', headers: svcHeaders(null) });
    assert.equal(moodRes.status, 200);
    assert.ok(moodRes.body.mood.score >= 0 && moodRes.body.mood.score <= 100);

    // 5. SSE Canlı Akış: Last-Event-ID ile kaldığı yerden olayları sırayla alır ve hesaba etiketli olay yayınlar
    const ev1 = h.market.sse.publish('tick', { ts: h.getNow(), prices: { PYDH: '101000' } });
    const ev2 = h.market.sse.publish('wallet', { acct: 'd:9401', walletPi: '4400' });
    const ev3 = h.market.sse.publish('fill', { acct: 'd:9401', orderId: 'ord_x', status: 'filled' });

    const sseChunk = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/economy/stream',
          method: 'GET',
          headers: svcHeaders(null, { 'Last-Event-ID': String(ev1.id) }),
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers['content-type']).includes('text/event-stream'));
          assert.ok(String(res.headers['cache-control']).includes('no-transform'));
          let buf = '';
          res.on('data', (d) => {
            buf += d.toString('utf8');
            if (buf.includes(`id: ${ev3.id}`)) {
              req.destroy();
              resolve(buf);
            }
          });
        }
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end();
    });

    // ev1 atlandı (Last-Event-ID), ev2 (wallet) ve ev3 (fill) sırayla geldi!
    assert.equal(sseChunk.includes(`id: ${ev1.id}`), false);
    assert.ok(sseChunk.includes(`id: ${ev2.id}\nevent: wallet`));
    assert.ok(sseChunk.includes(`id: ${ev3.id}\nevent: fill`));
    assert.ok(sseChunk.includes('"acct":"d:9401"'));
  } finally {
    server.close();
    economyRoutes.setEconomyServiceForApi(null);
    economyRoutes.setMarketServiceForApi(null);
    economyRoutes.resetEconomyApiState();
    h.cleanup();
  }
});
