/**
 * Pi_COİN Ekonomi İyileştirmeleri ve 9. Oyun (Piyade Kazı Kazan) Kapsamlı Test Paketi
 *
 * Kapsam:
 * 1. Kâr/Zarar (PnL) hatası düzeltmesi: 5000 başlangıç, -3310 oyun kaybı, +1000 günlük, 993 portföy fixture'ı,
 *    equityStartOfDay, equityNow, pnl.todayPct (base<=0 -> null), çok günlük gerçekleşmemiş K/Z farkı, transfer hariç
 * 2. Banka kalitesinde hareket geçmişi (/api/economy/history): balanceAfter defter tutarlılığı, kararlı snake_case kodlar
 *    (ham noktalı tür sızıntısı sıfır), category, ref (varlık kodu / tur / karşı taraf görünen adı)
 * 3. Ekonomi kişi rehberi (/api/economy/directory & /directory/lookup): site-service zorunluluğu (403), uygunluk,
 *    çağıran hariç tutma, Türkçe harf toleranslı arama, alfabetik/cursor, Roblox>Discord avatar, yalnız 4 alan, 30 sn önbellek
 * 4. Taç Çarkı 48-dilim yerleşimi (deterministik/sabit v1, komşu aynı çarpan yok, orantılı sayım, yüksek çarpan dağılımı,
 *    sliceIndex eşleşmesi, 1.000.000 simüle çevirme frekans ±%0.3 & RTP %92±0.3, kanıt sliceIndex doğrulaması, bedava çark)
 * 5. Yazı-Tura yüz bilgisi (pick, face, win, payout, proof) & Discord embed (🪙 YAZI / 👑 TURA, ✅ Bildin / ❌ Bilemedin)
 * 6. Haftalık Piyango netliği (sıralı #0001.. bilet numaraları, /lottery participants/totalTickets/payoutMode,
 *    /lottery/me son 8 hafta kişisel, lottery.result kazanan/kaybeden/rollover SSE, otomatik cüzdan ödemesi)
 * 7. Piyade Kazı Kazan (kazikazan): analitik çözücü, 3.000.000 bilet Monte Carlo RTP & sıklıklar, tam 3 eşleşme / <3 kuralı,
 *    kaybeden max 2 & yapay yakın kaçırma yok, çarpan & Taç 1000x muafiyeti, MAX_PAYOUT=100.000, sunucu gizliliği,
 *    reveal (0-8/'mult'/'all'), 10 dk otomatik tamamlama, yeniden başlatma kurtarması, escrow/defter değişmezleri,
 *    sorumlu oyun, Discord bileşen sınırları (<=25 bileşen, customId<=100), /sans kazikazan autocomplete
 * 8. Düello ve Transfer bildirimleri: Discord alıcıda komut kanalı mention + butonlar, Google alıcıda Discord'a sıfır mesaj,
 *    iki platformdan tek sefer kilitli kabul, mesaj güncelleme ve buton kaldırma, süre dolumu, yetersiz bakiye/iflas hatası,
 *    GET /duels?scope=pending, duel.offer/update/result ve transfer.received SSE, 2 dk silinen transfer notu
 * 9. Kimlik doğrulama (403), Idempotency-Key ve hız sınırı kontrolleri
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');

const rootConfig = require('../config');
process.env.API_SECRET = process.env.API_SECRET || 'test_secret_eco_imp_999';
rootConfig.API_SECRET = process.env.API_SECRET;
const economyConfig = require('../config/economy.config');
const gamesEcoConfig = require('../config/games.economy.config');
const { createEconomyService, formatDiscordAcct, formatGoogleAcct } = require('../src/economy');
const { getIstanbulDay } = require('../src/economy/time');
const { createMarketService } = require('../src/economy/market');
const { createGamesService } = require('../src/economy/games');
const {
  deriveCoinFlip,
  deriveWheelSpin,
  deriveFreeWheelSpin,
  deriveScratchTicket,
  generateServerSeedCommit,
  verifyRoundProof,
} = require('../src/economy/games/provablyFair');
const {
  buildInstantGameResultPayload,
  buildScratchActivePayload,
  buildScratchResultPayload,
  handleGamesButton,
  shutdownGamesUiTimers,
} = require('../src/economy/games/ui');
const sansCmd = require('../src/commands/sans');
const { apiKeyAuth, enforceActorPolicy } = require('../src/api/middleware/auth');
const economyRouter = require('../src/api/routes/economy');
const robloxService = require('../src/services/roblox');
const { solveScratchTables } = require('../scripts/scratch-solve');
const { simulateWheel, simulateScratch } = require('../scripts/games-simulate');

const TEST_NOTICE_CH = economyConfig.NOTICE_CHANNEL_ID; // '1559316204030533722'

/**
 * Tam izole ekonomi + borsa + oyun + mock Discord sunucu (kanal mesaj takibi dahil) test düzeneği.
 */
function createFullHarness({ initialNow = Date.UTC(2026, 11, 8, 9, 0, 0) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piyade-eco-imp-'));
  let nowMs = initialNow;
  const getNow = () => nowMs;
  const setNow = (ms) => {
    nowMs = ms;
  };
  const advanceMs = (ms) => {
    nowMs += ms;
  };

  const registrations = [];
  const mockDb = {
    getRegistration: (id) => registrations.find((r) => String(r.discordId) === String(id)) || null,
    getAllRegistrations: () => [...registrations],
    setRegistration: (reg) => {
      const idx = registrations.findIndex((r) => String(r.discordId) === String(reg.discordId));
      if (idx >= 0) registrations[idx] = reg;
      else registrations.push(reg);
    },
  };

  const membersMap = new Map();
  const sentMessages = []; // { id, channelId, payload, edits: [], deleted: false }
  let msgSeq = 1;

  function makeChannel(chId) {
    const msgStore = new Map();
    return {
      id: String(chId),
      send: async (payload) => {
        const id = `msg_${msgSeq++}`;
        const record = {
          id,
          channelId: String(chId),
          payload,
          edits: [],
          deleted: false,
          edit: async (nextPayload) => {
            record.edits.push(nextPayload);
            record.payload = { ...record.payload, ...nextPayload };
            return record;
          },
          delete: async () => {
            record.deleted = true;
            return true;
          },
        };
        msgStore.set(id, record);
        sentMessages.push(record);
        return record;
      },
      messages: {
        cache: msgStore,
        fetch: async (id) => msgStore.get(String(id)) || null,
      },
    };
  }

  const channelsMap = new Map();
  channelsMap.set(String(TEST_NOTICE_CH), makeChannel(TEST_NOTICE_CH));
  if (economyConfig.LOG_CHANNEL_ID) {
    channelsMap.set(String(economyConfig.LOG_CHANNEL_ID), makeChannel(economyConfig.LOG_CHANNEL_ID));
  }

  const guild = {
    id: rootConfig.GUILD_ID,
    channels: {
      cache: channelsMap,
      fetch: async (id) => channelsMap.get(String(id)) || null,
    },
    members: {
      cache: membersMap,
      fetch: async (arg) => {
        if (typeof arg === 'string') return membersMap.get(arg) || null;
        return membersMap;
      },
    },
  };

  const addMember = ({
    id,
    displayName = `Uye${id}`,
    registered = true,
    suspended = false,
    banned = false,
    bot = false,
    joinedDaysAgo = 30,
    robloxId = null,
    robloxUsername = null,
  }) => {
    const roles = new Set();
    if (registered) roles.add(rootConfig.ROLES.REGISTERED_CHECK);
    if (suspended) roles.add(rootConfig.ROLES.SUSPENDED);
    if (banned) roles.add(rootConfig.ROLES.BANNED);
    const m = {
      id: String(id),
      displayName,
      joinedTimestamp: nowMs - joinedDaysAgo * 24 * 3600 * 1000,
      user: {
        id: String(id),
        username: displayName.toLowerCase(),
        globalName: displayName,
        bot,
        displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}/avatar.png?size=128`,
      },
      roles: { cache: { has: (rid) => roles.has(rid) } },
    };
    membersMap.set(String(id), m);
    if (registered) {
      mockDb.setRegistration({
        discordId: String(id),
        displayName,
        approvedAt: nowMs - joinedDaysAgo * 24 * 3600 * 1000,
        robloxId,
        robloxUsername,
        games: robloxId ? [{ id: 'roblox', robloxId, username: robloxUsername || `rb_${id}` }] : [],
      });
    }
    return m;
  };

  const economy = createEconomyService({
    dataDir: dir,
    db: mockDb,
    nowFn: getNow,
  });
  economy.init();
  economy._guild = guild;

  const market = createMarketService({
    economy,
    dataDir: dir,
    nowFn: getNow,
  });
  market.init();

  const games = createGamesService({
    economy,
    market,
    dataDir: dir,
    nowFn: getNow,
  });
  games.init({ recoverOnBoot: false });
  games._guild = guild;

  const cleanup = () => {
    shutdownGamesUiTimers();
    games.shutdown();
    market.shutdown();
    economy.shutdown();
    economyRouter.setEconomyServiceForApi(null);
    economyRouter.setMarketServiceForApi(null);
    economyRouter.setGamesServiceForApi(null);
    economyRouter.resetEconomyApiState();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    guild,
    mockDb,
    economy,
    market,
    games,
    sentMessages,
    addMember,
    getNow,
    setNow,
    advanceMs,
    cleanup,
  };
}

function createApiApp(h) {
  economyRouter.setEconomyServiceForApi(h.economy);
  economyRouter.setMarketServiceForApi(h.market);
  economyRouter.setGamesServiceForApi(h.games);
  economyRouter.resetEconomyApiState();

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.guild = h.guild;
    next();
  });
  app.use('/api', apiKeyAuth, enforceActorPolicy);
  app.use('/api/economy', economyRouter);
  return app;
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const rawBody = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(rawBody ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => {
          data += c.toString('utf8');
        });
        res.on('end', () => {
          let json = null;
          try {
            json = data ? JSON.parse(data) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text: data, json });
        });
      }
    );
    req.on('error', reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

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
  function nextInt(maxExclusive) {
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    while (true) {
      const v = nextUint32();
      if (v < limit) return v % maxExclusive;
    }
  }
  return { nextUint32, nextInt };
}

// =========================================================================
// 1. KÂR/ZARAR (PnL) HATASI DÜZELTMESİ — EXACT FİXTURE TESTİ
// =========================================================================

test('1. Kâr/Zarar (PnL) fixture: başlangıç 5000, -3310 oyun kaybı, +1000 günlük, 993 portföy -> doğru pnl.today, equityStartOfDay, todayPct', async () => {
  const h = createFullHarness();
  try {
    const m1 = h.addMember({ id: '91001', displayName: 'Atlas' });
    const m2 = h.addMember({ id: '91002', displayName: 'Bora' });
    const acct1 = formatDiscordAcct(m1.id);
    const acct2 = formatDiscordAcct(m2.id);

    // 1. Hesap başlangıcı: 5000 Pi (faucet.start ASLA bugünkü kâr sayılmamalı!)
    const s0 = await h.economy.getBalanceSummary({ acct: acct1, member: m1, guild: h.guild });
    await h.economy.getBalanceSummary({ acct: acct2, member: m2, guild: h.guild });
    assert.equal(s0.equityStartOfDay, '5000');
    assert.equal(s0.equityNow, '5000');
    assert.equal(s0.pnl.today.net, '0', 'Yeni açılan hesabın bugünkü K/Z 0 olmalı (5000 başlangıç kâr değildir!)');
    assert.equal(s0.pnl.today.rewards, '0', 'faucet.start ödül/kâr sayılmamalı');
    assert.equal(s0.pnl.todayPct, 0);

    // 2. Günlük ödül (+1000 Pi exact fixture; claimDaily ilk gün 1000+100 seri=1100 verir, exact 1000 için faucet.daily ile test!)
    const sys = economyConfig.SYSTEM_ACCOUNTS;
    await h.economy.store.appendLedger({
      ts: h.getNow(),
      type: 'faucet.daily',
      from: sys.MINT,
      to: acct1,
      amount: 1000n,
      meta: { streak: 0 },
    });

    // 3. 3.310 Pi net oyun kaybı (escrow -> treasury)
    await h.economy.store.appendLedger([
      { ts: h.getNow(), type: 'game.bet', from: acct1, to: sys.ESCROW, amount: 3310n, meta: { game: 'yazitura', roundId: 'fx_1' } },
      { ts: h.getNow(), type: 'game.settle', from: sys.ESCROW, to: sys.TREASURY, amount: 3310n, meta: { game: 'yazitura', roundId: 'fx_1' } },
    ]);

    // 4. 1000 Pi'lik borsa alımı -> %0.5 ücret (5 Pi) -> 995 Pi maliyet; fiyat hafifçe inip portföy 993 Pi değerinde olsun
    const buy = await h.market.buy({ acct: acct1, code: 'PYDH', amountPi: 1000, guild: h.guild });
    assert.equal(buy.ok, true);
    // Pozisyonun değerini tam 993 Pi yapacak şekilde PYDH fiyatını hafifçe ayarla
    const pos = h.market.getPortfolio(acct1).positions.find((p) => p.code === 'PYDH');
    const mu = BigInt(pos.microUnits);
    const targetPriceMilli = (993n * 1_000_000_000n + mu - 1n) / mu;
    h.market.engine.states.get('PYDH').priceMilli = targetPriceMilli;

    const s1 = await h.economy.getBalanceSummary({ acct: acct1, member: m1, guild: h.guild });
    // Hesap doğrulaması:
    // Başlangıç: 5000, Günlük: +1000, Oyun kaybı: -3310, Borsa alış ücreti: -5, Borsa gerçekleşmemiş: ~-2 (993 - 995)
    // Toplam bugün net = 1000 - 3310 - 5 + unrealizedDelta ≈ -2317 Pi (ASLA +2805 / +%100 DEĞİL!)
    const todayNetNum = Number(s1.pnl.today.net);
    const eqStartNum = Number(s1.equityStartOfDay);
    const eqNowNum = Number(s1.equityNow);
    assert.equal(eqStartNum, 5000);
    assert.ok(Math.abs(Number(s1.portfolio) - 993) <= 1, `Portföy ~993 Pi olmalı (${s1.portfolio})`);
    assert.ok(todayNetNum < -2000 && todayNetNum > -2400, `Bugünkü net yaklaşık -2317 Pi olmalı (${todayNetNum})`);
    assert.equal(eqNowNum - eqStartNum, todayNetNum, 'Transfer yokken equityNow - equityStartOfDay === pnl.today.net olmalı!');
    const expectedPct = Number(((todayNetNum / eqStartNum) * 100).toFixed(2));
    assert.equal(s1.pnl.todayPct, expectedPct, 'pnl.todayPct kesinlikle (todayNet / equityStartOfDay * 100) olmalı!');
    assert.ok(s1.pnl.todayPct < -40 && s1.pnl.todayPct > -50, `Yüzde yaklaşık -%46 olmalı (${s1.pnl.todayPct}%)`);
    assert.equal(s1.pnl.week.net, s1.pnl.week7.net, 'pnl.week aliası week7 ile eşleşmeli');

    // 5. Transfer K/Z'ye dahil edilmemeli!
    const tr = await h.economy.transfer({ fromAcct: acct2, toAcct: acct1, amount: 500, guild: h.guild });
    assert.equal(tr.ok, true);
    const sAfterTransfer = await h.economy.getBalanceSummary({ acct: acct1, member: m1, guild: h.guild });
    assert.equal(sAfterTransfer.pnl.today.net, s1.pnl.today.net, 'Gelen transfer bugünkü K/Z değerini değiştirmemeli!');

    // 6. Ertesi güne geçiş: yeni günün başlangıç equity'si dünün kapanış equity'si olur, pnl.today sıfırlanır!
    h.advanceMs(24 * 3600 * 1000);
    h.market.engine._captureDayStartPortfoliosIfNeeded?.(h.getNow());
    // Tick sırasında gün başı portföy snapshot'ı alınır; doğrudan getBalanceSummary kontrolü
    const sDay2 = await h.economy.getBalanceSummary({ acct: acct1, member: m1, guild: h.guild });
    assert.equal(sDay2.equityStartOfDay, sAfterTransfer.equityNow, 'Yeni gün başı serveti bir önceki kapanışa eşit olmalı');

    // 7. equityStartOfDay === 0 iken todayPct === null olmalı
    const acc1 = h.economy.store.getAccount(acct1);
    const curDayKey = getIstanbulDay(h.getNow());
    acc1.dayBaseline = { day: curDayKey, equity: 0n, unrealizedPnl: 0n };
    delete h.market.dayStartPortfolios[acct1];
    h.market.dayStartPortfolios.day = null;
    const sZeroBase = await h.economy.getBalanceSummary({ acct: acct1, member: m1, guild: h.guild });
    assert.equal(sZeroBase.equityStartOfDay, '0');
    assert.equal(sZeroBase.pnl.todayPct, null, 'Başlangıç tabanı 0 ise pnl.todayPct null olmalı');
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 2. BANKA KALİTESİNDE HAREKET GEÇMİŞİ (balanceAfter & KARARLI KODLAR)
// =========================================================================

test('2. GET /api/economy/history: balanceAfter defter tutarlılığı, kararlı snake_case kodlar, kategori ve ref', async () => {
  const h = createFullHarness();
  const app = createApiApp(h);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    const mA = h.addMember({ id: '92001', displayName: 'Deniz' });
    const mB = h.addMember({ id: '92002', displayName: 'Kerem' });
    const acctA = formatDiscordAcct(mA.id);
    const acctB = formatDiscordAcct(mB.id);

    const baseHeaders = {
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': acctA,
    };

    // Çeşitli hareketler üret: günlük, borsa al/sat, transfer, yazı-tura, kazı kazan, düello
    await h.economy.claimDaily({ acct: acctA, member: mA, guild: h.guild });
    await h.market.buy({ acct: acctA, code: 'PYDH', amountPi: 200, guild: h.guild });
    h.advanceMs(15_000);
    await h.economy.transfer({ fromAcct: acctA, toAcct: acctB, amount: 100, guild: h.guild });
    h.advanceMs(10_000);
    await h.games.startGame({ acct: acctA, gameId: 'yazitura', bet: 50, options: { choice: 'yazi' }, member: mA, guild: h.guild });
    h.advanceMs(10_000);
    const sc = await h.games.startGame({ acct: acctA, gameId: 'kazikazan', bet: 25, platform: 'site', guild: h.guild });
    await h.games.performSessionAction({ acct: acctA, sessionId: sc.sessionId, type: 'reveal', cell: 'all', platform: 'site', guild: h.guild });
    h.advanceMs(10_000);
    const duel = await h.games.createDuel({ challengerAcct: acctA, opponentAcct: acctB, bet: 100, platform: 'site', guild: h.guild });
    await h.games.respondDuel({ acct: acctB, duelId: duel.duel.duelId, action: 'accept', platform: 'site', guild: h.guild });

    const res = await httpRequest(port, {
      reqPath: '/api/economy/history?limit=50',
      headers: baseHeaders,
    });
    assert.equal(res.status, 200);
    const items = res.json.items;
    assert.ok(items.length >= 7, `En az 7 hareket olmalı (${items.length})`);

    const validCategories = new Set(['oyun', 'borsa', 'odul', 'transfer', 'ucret']);
    const seenTypes = new Set();

    // 1. Hiçbir ham noktalı tür (market.buy, game.bet, faucet.daily vb.) API dışına sızmamalı!
    for (const item of items) {
      assert.ok(typeof item.id === 'string' && item.id.length > 0);
      assert.ok(typeof item.ts === 'number');
      assert.ok(typeof item.type === 'string' && !item.type.includes('.'), `Ham noktalı tür sızdı: ${item.type}`);
      assert.ok(/^[a-z0-9_]+$/.test(item.type), `Kararlı snake_case olmalı: ${item.type}`);
      assert.ok(validCategories.has(item.category), `Geçersiz kategori: ${item.category}`);
      assert.ok(typeof item.amount === 'string' && /^-?\d+$/.test(item.amount));
      assert.ok(typeof item.balanceAfter === 'string' && /^\d+$/.test(item.balanceAfter));
      assert.ok(Object.prototype.hasOwnProperty.call(item, 'ref'));
      seenTypes.add(item.type);
    }

    assert.ok(seenTypes.has('daily'));
    assert.ok(seenTypes.has('market_buy'));
    assert.ok(seenTypes.has('market_fee'));
    assert.ok(seenTypes.has('transfer_out'));
    assert.ok(seenTypes.has('transfer_fee'));
    assert.ok(seenTypes.has('game_coinflip'));
    assert.ok(seenTypes.has('game_scratch'));
    assert.ok(seenTypes.has('game_duel'));

    // 2. ref kontrolleri: borsa -> PYDH, transfer -> Kerem, düello -> Kerem
    const mBuy = items.find((i) => i.type === 'market_buy');
    assert.equal(mBuy.ref, 'PYDH');
    const trOut = items.find((i) => i.type === 'transfer_out');
    assert.equal(trOut.ref, 'Kerem');
    const duelItem = items.find((i) => i.type === 'game_duel');
    assert.equal(duelItem.ref, 'Kerem');

    // 3. balanceAfter defterdeki tam kronolojik bakiye sırasıyla %100 tutarlı!
    // items yeninden eskiye sıralıdır; ters çevirince başlangıçtan güncel bakiyeye adım adım toplanmalı.
    const chrono = [...items].reverse();
    let running = 0n;
    for (const row of chrono) {
      running += BigInt(row.amount);
      assert.equal(BigInt(row.balanceAfter), running, `balanceAfter tutarsızlığı (${row.id} ${row.type})`);
    }
    const accNow = h.economy.store.getAccount(acctA);
    assert.equal(running, accNow.balance, 'Son balanceAfter mevcut cüzdan bakiyesine eşit olmalı');

    // Kategori filtresi çalışmalı
    const onlyGames = await httpRequest(port, {
      reqPath: '/api/economy/history?category=oyun&limit=50',
      headers: baseHeaders,
    });
    assert.equal(onlyGames.status, 200);
    assert.ok(onlyGames.json.items.length >= 3);
    assert.ok(onlyGames.json.items.every((i) => i.category === 'oyun'));
  } finally {
    server.close();
    h.cleanup();
  }
});

// =========================================================================
// 3. EKONOMİ KİŞİ REHBERİ (/api/economy/directory & /directory/lookup)
// =========================================================================

test('3. Ekonomi kişi rehberi: site-service 403, uygunluk, çağıran hariç, Türkçe arama, Roblox>Discord avatar, yalnız 4 alan, önbellek', async () => {
  const h = createFullHarness();
  const app = createApiApp(h);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  // Roblox avatar çözücüyü testte mock'la (dış ağa çıkma)
  const origHeadshots = robloxService.getAvatarHeadshots;
  robloxService.getAvatarHeadshots = async (ids) => {
    const map = new Map();
    for (const id of ids) {
      if (String(id) === '777001') map.set(String(id), 'https://tr.rbxcdn.com/30DAY-AvatarHeadshot-test/150/150/AvatarHeadshot/Png');
    }
    return map;
  };

  try {
    h.addMember({ id: '93001', displayName: 'Şule Yılmaz', robloxId: '777001', robloxUsername: 'sule_rbx' });
    h.addMember({ id: '93002', displayName: 'İşık Demir' });
    h.addMember({ id: '93003', displayName: 'Ahmet Çınar' });
    h.addMember({ id: '93004', displayName: 'Dondurulmuş Kişi' });
    h.addMember({ id: '93005', displayName: 'Kayıtsız Kişi', registered: false });
    h.addMember({ id: '93006', displayName: 'Askıda Kişi', suspended: true });
    h.addMember({ id: '93007', displayName: 'Yasaklı Kişi', banned: true });
    h.addMember({ id: '93008', displayName: 'Bot Kişi', bot: true });

    // 93004 hesabını dondur -> rehberde görünmemeli!
    await h.economy.setAccountStatus({ acct: 'd:93004', status: 'frozen', actorId: 'dev', guild: h.guild });

    const siteHeaders = {
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': 'd:93003', // Ahmet çağıran -> listeden hariç tutulmalı!
    };

    // site-service dışı aktör (discord / site-guest) -> 403 ACTOR_NOT_ALLOWED
    const denyDiscord = await httpRequest(port, {
      reqPath: '/api/economy/directory',
      headers: { Authorization: `Bearer ${rootConfig.API_SECRET}`, 'X-Actor-Type': 'discord', 'X-Actor-Id': '93003' },
    });
    assert.equal(denyDiscord.status, 403);
    assert.equal(denyDiscord.json.code, 'ACTOR_NOT_ALLOWED');

    const denyGuest = await httpRequest(port, {
      reqPath: '/api/economy/directory',
      headers: { Authorization: `Bearer ${rootConfig.API_SECRET}`, 'X-Actor-Type': 'site-guest', 'X-Actor-Id': `g_${'a'.repeat(32)}` },
    });
    assert.equal(denyGuest.status, 403);

    // Tam liste (Ahmet hariç, dondurulmuş/kayıtsız/askıda/yasaklı/bot hariç -> yalnız İşık ve Şule, alfabetik!)
    const listRes = await httpRequest(port, { reqPath: '/api/economy/directory', headers: siteHeaders });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.items.length, 2);
    assert.deepEqual(
      listRes.json.items.map((x) => x.acct),
      ['d:93002', 'd:93001'], // isik < sule alfabetik!
      'Sonuçlar alfabetik olmalı ve çağıran + uygunsuz hesaplar hariç tutulmalı'
    );

    // Kesinlikle YALNIZCA 4 alan dönmeli: acct, displayName, avatarUrl, badge
    for (const item of listRes.json.items) {
      assert.deepEqual(Object.keys(item).sort(), ['acct', 'avatarUrl', 'badge', 'displayName']);
      assert.equal(item.badge, 'discord');
    }
    // Roblox avatarı > Discord avatarı
    const sule = listRes.json.items.find((x) => x.acct === 'd:93001');
    const isik = listRes.json.items.find((x) => x.acct === 'd:93002');
    assert.match(sule.avatarUrl, /rbxcdn\.com/, 'Roblox avatarı öncelikli olmalı');
    assert.match(isik.avatarUrl, /cdn\.discordapp\.com/, 'Roblox yoksa Discord avatarına düşmeli');

    // Türkçe harf toleranslı arama: "sule" -> "Şule Yılmaz", "isik" -> "İşık Demir"
    const qSule = await httpRequest(port, { reqPath: '/api/economy/directory?q=sule', headers: siteHeaders });
    assert.equal(qSule.status, 200);
    assert.equal(qSule.json.items.length, 1);
    assert.equal(qSule.json.items[0].acct, 'd:93001');

    const qIsik = await httpRequest(port, { reqPath: '/api/economy/directory?q=isik', headers: siteHeaders });
    assert.equal(qIsik.status, 200);
    assert.equal(qIsik.json.items.length, 1);
    assert.equal(qIsik.json.items[0].acct, 'd:93002');

    // Cursor sayfalama (limit=1)
    const p1 = await httpRequest(port, { reqPath: '/api/economy/directory?limit=1', headers: siteHeaders });
    assert.equal(p1.json.items.length, 1);
    assert.equal(p1.json.hasMore, true);
    assert.ok(p1.json.nextCursor);
    const p2 = await httpRequest(port, {
      reqPath: `/api/economy/directory?limit=1&cursor=${encodeURIComponent(p1.json.nextCursor)}`,
      headers: siteHeaders,
    });
    assert.equal(p2.json.items.length, 1);
    assert.equal(p2.json.hasMore, false);
    assert.notEqual(p1.json.items[0].acct, p2.json.items[0].acct);

    // POST /directory/lookup: 50 sınır kontrolü + istek sırası + yalnız 4 alan + uygunsuz hariç
    const tooMany = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/directory/lookup',
      headers: siteHeaders,
      body: { accts: Array.from({ length: 51 }, (_, i) => `d:${100 + i}`) },
    });
    assert.equal(tooMany.status, 400);

    const lookupRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/directory/lookup',
      headers: siteHeaders,
      body: { accts: ['d:93001', 'd:93004', 'g:m_google', 'd:93003'] },
    });
    assert.equal(lookupRes.status, 200);
    assert.deepEqual(
      lookupRes.json.items.map((x) => x.acct),
      ['d:93001', 'd:93003']
    );
    for (const item of lookupRes.json.items) {
      assert.deepEqual(Object.keys(item).sort(), ['acct', 'avatarUrl', 'badge', 'displayName']);
    }
  } finally {
    robloxService.getAvatarHeadshots = origHeadshots;
    server.close();
    h.cleanup();
  }
});

// =========================================================================
// 4. TAÇ ÇARKI: 48 DİLİM YERLEŞİMİ, 1.000.000 SİMÜLASYON & KANIT
// =========================================================================

test('4. Taç Çarkı: deterministik 48 dilim, komşu aynı çarpan yok, orantılı sayım, 1M simülasyon (±%0.3), sliceIndex kanıtı', async () => {
  const cfg = gamesEcoConfig.GAMES.cark;

  // A) Ücretli çark yerleşim kuralları
  assert.equal(cfg.SLICE_COUNT, 48);
  assert.equal(cfg.LAYOUT.length, 48);
  assert.equal(cfg.LAYOUT_VERSION, 'v1');

  const countByMult = new Map();
  for (let i = 0; i < 48; i += 1) {
    assert.equal(cfg.LAYOUT[i].index, i);
    const next = cfg.LAYOUT[(i + 1) % 48];
    assert.notEqual(cfg.LAYOUT[i].mult, next.mult, `Dairesel komşu aynı çarpan bulundu: #${i} ve #${(i + 1) % 48}`);
    countByMult.set(cfg.LAYOUT[i].mult, (countByMult.get(cfg.LAYOUT[i].mult) || 0) + 1);
  }
  // Ağırlıklarla orantılı dilim sayıları toplamı 48
  const totalSlices = [...countByMult.values()].reduce((a, b) => a + b, 0);
  assert.equal(totalSlices, 48);
  assert.equal(countByMult.get(0), 22);
  assert.equal(countByMult.get(25), 1);
  assert.equal(countByMult.get(10), 1);
  assert.equal(countByMult.get(5), 1);
  // Yüksek çarpanlar (25x, 10x, 5x, 3x) birbirine yakın değil (min dairesel mesafe >= 6)
  const highIndices = cfg.LAYOUT.filter((s) => s.mult >= 3).map((s) => s.index);
  for (let i = 0; i < highIndices.length; i += 1) {
    for (let j = i + 1; j < highIndices.length; j += 1) {
      const diff = Math.abs(highIndices[i] - highIndices[j]);
      const circDist = Math.min(diff, 48 - diff);
      assert.ok(circDist >= 6, `Yüksek çarpanlar çok yakın: #${highIndices[i]} ve #${highIndices[j]} (mesafe=${circDist})`);
    }
  }

  // B) Ücretsiz çark 48 dilim yerleşimi (komşu aynı ödül yok)
  assert.equal(cfg.FREE_SLICE_COUNT, 48);
  assert.equal(cfg.FREE_LAYOUT.length, 48);
  for (let i = 0; i < 48; i += 1) {
    assert.notEqual(cfg.FREE_LAYOUT[i].amount, cfg.FREE_LAYOUT[(i + 1) % 48].amount);
  }

  // C) 1.000.000 simüle çevirmede frekanslar ±%0.3 ve RTP %92±0.5 (standart hata %0.16)
  const rng = createFastCryptoPool();
  const sim = simulateWheel(rng, 1_000_000);
  assert.equal(sim.sliceMismatches, 0);
  assert.ok(sim.maxFreqDiffPct <= 0.3, `1M çevirmede maksimum frekans sapması <= %0.3 olmalı (${sim.maxFreqDiffPct}%)`);
  assert.ok(Math.abs(sim.rtpPct - 92.0) <= 0.5, `1M çevirmede RTP %92 civarında olmalı (${sim.rtpPct}%)`);

  // D) Gerçek oyun servisi + katalog + sliceIndex kanıt doğrulaması
  const h = createFullHarness();
  try {
    const m1 = h.addMember({ id: '94001', displayName: 'Mert' });
    const acct = formatDiscordAcct(m1.id);

    const cat = await h.games.getGamesCatalog({ acct, guild: h.guild });
    assert.equal(cat.wheel.sliceCount, 48);
    assert.equal(cat.wheel.layout.length, 48);
    assert.equal(cat.wheel.version, 'v1');
    assert.equal(cat.wheel.free.sliceCount, 48);

    const spin = await h.games.startGame({ acct, gameId: 'cark', bet: 100, member: m1, guild: h.guild });
    assert.equal(spin.ok, true);
    assert.equal(spin.sliceCount, 48);
    assert.equal(cfg.LAYOUT[spin.sliceIndex].mult, spin.multiplier, 'sliceIndex seçilen çarpana ait olmalı');
    assert.equal(spin.proof.sliceIndex, spin.sliceIndex);

    // Kanıt sliceIndex'i doğrular; bozulmuş sliceIndex RED!
    const validProof = h.games.getRoundProof(spin.roundId);
    assert.equal(validProof.verification.valid, true);
    const badSlice = verifyRoundProof({
      ...validProof.round,
      outcome: { ...validProof.round.outcome, sliceIndex: (spin.sliceIndex + 1) % 48 },
    });
    assert.equal(badSlice.valid, false, 'Değiştirilmiş sliceIndex kanıt doğrulamasından geçmemeli!');

    // Discord embed çıktısı kazanılan dilim (#N/48) ve çarpanı net göstermeli
    const uiCard = buildInstantGameResultPayload({ userId: m1.id, gameId: 'cark', res: spin, lang: 'tr' });
    const desc = uiCard.embeds[0].toJSON().description;
    assert.match(desc, new RegExp(`#${spin.sliceIndex + 1}/48`));
    assert.match(desc, new RegExp(`${spin.multiplier}x`));

    // Bedava çark da sliceIndex + kanıt döndürmeli
    const free = await h.games.spinFreeWheel({ acct, member: m1, guild: h.guild });
    assert.equal(free.ok, true);
    assert.equal(free.sliceCount, 48);
    assert.equal(cfg.FREE_LAYOUT[free.sliceIndex].amount, Number(free.amount));
    const freeProof = h.games.getRoundProof(free.roundId);
    assert.equal(freeProof.verification.valid, true);
    const badFreeSlice = verifyRoundProof({
      ...freeProof.round,
      outcome: { ...freeProof.round.outcome, sliceIndex: (free.sliceIndex + 1) % 48 },
    });
    assert.equal(badFreeSlice.valid, false);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 5. YAZI-TURA YÜZ BİLGİSİ
// =========================================================================

test('5. Yazı-Tura: pick, face, win, payout, proof ve Discord embed yüz/durum metni', async () => {
  const h = createFullHarness();
  try {
    const m1 = h.addMember({ id: '95001', displayName: 'Arda' });
    const acct = formatDiscordAcct(m1.id);

    const r = await h.games.startGame({ acct, gameId: 'yazitura', bet: 100, options: { choice: 'tura' }, member: m1, guild: h.guild });
    assert.equal(r.ok, true);
    assert.equal(r.pick, 'tura');
    assert.ok(r.face === 'yazi' || r.face === 'tura');
    assert.equal(typeof r.win, 'boolean');
    assert.equal(r.win, r.face === r.pick);
    assert.equal(r.payout, r.win ? '200' : '0');
    assert.equal(r.proof.roundId, r.roundId);
    assert.equal(r.proof.serverSeed, r.serverSeed);

    const cardTr = buildInstantGameResultPayload({ userId: m1.id, gameId: 'yazitura', res: r, lang: 'tr' });
    const descTr = cardTr.embeds[0].toJSON().description;
    if (r.face === 'yazi') assert.match(descTr, /🪙 YAZI/);
    else assert.match(descTr, /👑 TURA/);
    if (r.win) assert.match(descTr, /✅ Bildin/);
    else assert.match(descTr, /❌ Bilemedin/);

    assert.equal(gamesEcoConfig.GAMES.yazitura.WIN_PCT, 47.5);
    assert.equal(gamesEcoConfig.GAMES.yazitura.ANIM_FRAMES, 3);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 6. HAFTALIK PİYANGO NETLİĞİ (#0001..., /lottery/me, lottery.result SSE)
// =========================================================================

test('6. Haftalık Piyango: sıralı bilet numaraları, /lottery/me, kazanan/kaybeden/rollover SSE ve otomatik ödeme', async () => {
  const h = createFullHarness();
  const app = createApiApp(h);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    const m1 = h.addMember({ id: '96001', displayName: 'Ali' });
    const m2 = h.addMember({ id: '96002', displayName: 'Veli' });
    const m3 = h.addMember({ id: '96003', displayName: 'Can' });
    const m4 = h.addMember({ id: '96004', displayName: 'Ece' });
    const a1 = formatDiscordAcct(m1.id);
    const a2 = formatDiscordAcct(m2.id);
    const a3 = formatDiscordAcct(m3.id);
    const a4 = formatDiscordAcct(m4.id);

    // SSE olaylarını canlı kaydet
    const emittedEvents = [];
    const origPublish = h.market.sse.publish.bind(h.market.sse);
    h.market.sse.publish = (event, data) => {
      emittedEvents.push({ event, data });
      return origPublish(event, data);
    };

    const siteHdr = (acct) => ({
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': acct,
    });

    // Bilet 1-2: Ali (#0001, #0002)
    const b1 = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/lottery/tickets',
      headers: { ...siteHdr(a1), 'Idempotency-Key': 'lot_1' },
      body: { count: 2 },
    });
    assert.equal(b1.status, 201);
    assert.deepEqual(b1.json.tickets, [{ no: '#0001' }, { no: '#0002' }]);
    assert.equal(b1.json.totalMine, 2);
    assert.equal(b1.json.participants, 1);
    assert.equal(b1.json.totalTickets, 2);
    assert.equal(b1.json.minTicketsForDraw, 3);
    assert.equal(b1.json.payoutMode, 'auto');

    // < 3 bilet varken zorla çekiliş -> ROLLOVER + lottery.result (rollover) SSE!
    const rollRes = await h.games.runLotteryDraw({ force: true, guild: h.guild });
    assert.equal(rollRes.rollover, true);
    const rollEv = emittedEvents.find((e) => e.event === 'lottery.result' && e.data.acct === a1 && e.data.result === 'rollover');
    assert.ok(rollEv, 'Rollover durumunda katılımcıya lottery.result rollover SSE gitmeli');

    // Veli (#0003), Can (#0004), Ece (#0005) alsın -> 4 katılımcı, 5 bilet -> en az 1 kaybeden kesin var!
    await h.games.buyLotteryTickets({ acct: a2, count: 1, guild: h.guild });
    await h.games.buyLotteryTickets({ acct: a3, count: 1, guild: h.guild });
    const b4 = await h.games.buyLotteryTickets({ acct: a4, count: 1, guild: h.guild });
    assert.deepEqual(b4.tickets, [{ no: '#0005' }]);

    // GET /api/economy/lottery -> participants=4, totalTickets=5, payoutMode='auto'
    const stateRes = await httpRequest(port, { reqPath: '/api/economy/lottery', headers: siteHdr(a1) });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.participants, 4);
    assert.equal(stateRes.json.totalTickets, 5);
    assert.equal(stateRes.json.payoutMode, 'auto');

    // Çekiliş yap! (Ödül otomatik cüzdana yatar!)
    const balBefore = new Map([a1, a2, a3, a4].map((a) => [a, h.economy.store.getAccount(a).balance]));
    const drawRes = await h.games.runLotteryDraw({ force: true, guild: h.guild });
    assert.equal(drawRes.ok, true);
    assert.equal(drawRes.rollover, false);
    assert.equal(drawRes.payoutMode, 'auto');

    // Her katılımcıya hesap etiketli lottery.result SSE (kazanan -> 'won', kaybeden -> 'lost')!
    const drawEvents = emittedEvents.filter(
      (e) => e.event === 'lottery.result' && e.data.drawId === drawRes.drawId && e.data.result !== 'rollover'
    );
    assert.equal(drawEvents.length, 4, '4 katılımcının tamamına ayrı lottery.result olayı gitmeli');
    const wonEvents = drawEvents.filter((e) => e.data.result === 'won');
    const lostEvents = drawEvents.filter((e) => e.data.result === 'lost');
    assert.ok(wonEvents.length >= 1, 'En az 1 kazanan olayı olmalı');
    assert.ok(lostEvents.length >= 1, 'En az 1 kaybeden olayı olmalı');

    // Kazananların bakiyesi otomatik artmış olmalı
    for (const ev of wonEvents) {
      const afterBal = h.economy.store.getAccount(ev.data.acct).balance;
      assert.equal(afterBal - balBefore.get(ev.data.acct), BigInt(ev.data.prize), 'Piyango ödülü cüzdana otomatik yatmalı');
    }

    // GET /api/economy/lottery/me (son 8 hafta kişisel geçmiş!)
    const me1 = await httpRequest(port, { reqPath: '/api/economy/lottery/me', headers: siteHdr(a1) });
    assert.equal(me1.status, 200);
    assert.deepEqual(me1.json.weekTickets, []); // Yeni haftada bilet 0
    assert.equal(me1.json.payoutMode, 'auto');
    assert.ok(me1.json.pastDraws.length >= 2, 'Rollover + tamamlanan çekiliş kişisel geçmişte görünmeli');
    assert.ok(me1.json.pastDraws.length <= 8);
    const latestPersonal = me1.json.pastDraws[0];
    assert.ok(['won', 'lost'].includes(latestPersonal.result));
    assert.deepEqual(latestPersonal.myTicketNos, ['#0001', '#0002']);
  } finally {
    server.close();
    h.cleanup();
  }
});

// =========================================================================
// 7. 9. OYUN: PİYADE KAZI KAZAN (ÇÖZÜCÜ, 3M MONTE CARLO, KURALLAR, GİZLİLİK, UI)
// =========================================================================

test('7A. Piyade Kazı Kazan: analitik çözücü, 3.000.000 bilet Monte Carlo, ızgara kuralları, çarpan/jackpot muafiyeti ve MAX_PAYOUT', () => {
  // 1. Analitik çözücü tüm fiyatlar için RTP %91±0.3 ve sıklık hedeflerini sağlamalı
  const solved = solveScratchTables();
  assert.equal(solved.ok, true, 'scripts/scratch-solve.js tüm fiyatlarda hedefleri sağlamalı');
  for (const entry of Object.values(solved.byPrice)) {
    const row = entry.metrics;
    assert.ok(Math.abs(row.rtpPct - 91.0) <= 0.3, `${row.price} Pi analitik RTP %91±0.3 olmalı (${row.rtpPct}%)`);
    assert.ok(row.anyPayoutPct >= 27.0 && row.anyPayoutPct <= 32.0);
    assert.ok(row.gePricePct >= 20.0);
    assert.ok(row.gtPricePct >= 11.0);
  }

  // 2. 3.000.000 bilet Monte Carlo doğrulaması (crypto.randomBytes)
  const rng = createFastCryptoPool();
  const mc = simulateScratch(rng, 3_000_000);
  assert.equal(mc.rounds, 3_000_000);
  assert.equal(mc.ok, true, `3M Kazı Kazan Monte Carlo başarısız: ${JSON.stringify(mc)}`);
  assert.ok(Math.abs(mc.exactRtpPct - 91.0) <= 0.3);
  assert.ok(mc.nonJpDiffPct <= 0.3, `3M bilette <=50x RTP sapması <= %0.3 olmalı (${mc.nonJpDiffPct}%)`);
  assert.ok(mc.anyWinPct >= 27.0 && mc.anyWinPct <= 32.0);
  assert.ok(mc.gtePricePct >= 20.0);
  assert.ok(mc.profitPct >= 11.0);

  // 3. 5.000 gerçek HMAC bileti üzerinde katı ızgara + çarpan + tavan doğrulaması
  const { serverSeed } = generateServerSeedCommit();
  let winCount = 0;
  let lossCount = 0;
  let lossTwoPairCount = 0;
  const maxPayout = gamesEcoConfig.GAMES.kazikazan.MAX_PAYOUT;

  for (let i = 1; i <= 5000; i += 1) {
    const price = [25, 50, 100, 250][i % 4];
    const t = deriveScratchTicket({ serverSeed, acct: 'd:12345', nonce: i, price });
    assert.equal(t.cells.length, 9);
    assert.ok([1, 2, 3, 5].includes(t.multiplier));
    assert.ok(t.payout <= maxPayout, 'Ödeme MAX_PAYOUT tavanını asla aşmamalı');

    const counts = new Map();
    for (const c of t.cells) counts.set(c.id, (counts.get(c.id) || 0) + 1);
    const triplesOrMore = [...counts.entries()].filter(([, cnt]) => cnt >= 3);

    if (t.winTierId) {
      winCount += 1;
      assert.equal(triplesOrMore.length, 1, 'Kazanan bilette TAM 1 sembol 3 kez görünmeli');
      assert.equal(triplesOrMore[0][0], t.winTierId);
      assert.equal(triplesOrMore[0][1], 3, 'Kazanan sembol tam 3 kez görünmeli (4+ değil)');
      const expectedEff = t.winTierId === 'crown' ? 1 : t.multiplier;
      assert.equal(t.effectiveMult, expectedEff);
      const expectedPay = Math.min(maxPayout, Math.floor(price * t.winTierMult * expectedEff));
      assert.equal(t.payout, expectedPay);
    } else {
      lossCount += 1;
      assert.equal(triplesOrMore.length, 0, 'Kaybeden bilette HİÇBİR sembol 3+ kez görünemez');
      assert.equal(t.payout, 0);
      const pairs = [...counts.values()].filter((c) => c === 2).length;
      if (pairs >= 2) lossTwoPairCount += 1;
    }
  }
  assert.ok(winCount > 1200 && lossCount > 3000);
  // Kaybeden biletler saf uniform rejection sampling: yapay "4 çift / hepsi yakın kaçırma" şişirmesi yok!
  assert.ok(lossTwoPairCount / lossCount < 0.99);

  // 4. Taç 1000x çarpan muafiyeti ve MAX_PAYOUT = 100.000 tavanı doğrudan testi (özel tek kazanan kademeli cfg ile)
  const forcedCrownTiers = gamesEcoConfig.GAMES.kazikazan.TIERS.map((t) => ({
    ...t,
    ppm: t.id === 'crown' ? 1_000_000 : 0,
  }));
  const forcedCrownCfg = {
    ...gamesEcoConfig.GAMES.kazikazan,
    TIERS: forcedCrownTiers,
    TIERS_BY_PRICE: {
      250: forcedCrownTiers,
      50: forcedCrownTiers,
    },
    MULTIPLIERS: [{ mult: 5, weight: 100 }], // Çarpan zorla 5x!
  };
  const crown50 = deriveScratchTicket({ serverSeed, acct: 'd:1', nonce: 1, price: 50, cfg: forcedCrownCfg });
  assert.equal(crown50.multiplier, 5);
  assert.equal(crown50.effectiveMult, 1, 'Taç 1000x çarpandan etkilenmemeli!');
  assert.equal(crown50.payout, 50_000, '50 × 1000 × 1 = 50.000 (5x uygulanmamalı!)');

  const crown250 = deriveScratchTicket({ serverSeed, acct: 'd:1', nonce: 2, price: 250, cfg: forcedCrownCfg });
  assert.equal(crown250.payout, 100_000, '250 × 1000 = 250.000 -> MAX_PAYOUT 100.000 Pi tavanına kesilmeli!');
});

test('7B. Piyade Kazı Kazan: sunucu gizliliği, reveal (0-8/mult/all), 10 dk otomatik tamamlama, yeniden başlatma, sorumlu oyun & Discord UI', async () => {
  const h = createFullHarness();
  const app = createApiApp(h);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    const m1 = h.addMember({ id: '97001', displayName: 'Selin' });
    const mNew = h.addMember({ id: '97002', displayName: 'YeniUye', joinedDaysAgo: 0.1 });
    const acct = formatDiscordAcct(m1.id);
    const acctNew = formatDiscordAcct(mNew.id);

    const hdr = {
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': acct,
    };

    // 1. Katalogda kazikazan tam tablo ve hedef RTP ile yer almalı
    const catRes = await httpRequest(port, { reqPath: '/api/economy/games', headers: hdr });
    assert.equal(catRes.status, 200);
    const scCat = catRes.json.games.find((g) => g.id === 'kazikazan');
    assert.ok(scCat);
    assert.deepEqual(scCat.prices, [25, 50, 100, 250]);
    assert.equal(scCat.maxPayout, 100_000);
    assert.equal(scCat.targetRtpPct, 91);

    // 2. Geçersiz bilet fiyatı reddedilmeli (örn: 75 Pi)
    const badPrice = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/games/kazikazan/start',
      headers: { ...hdr, 'Idempotency-Key': 'sc_bad_1' },
      body: { price: 75 },
    });
    assert.equal(badPrice.status, 400);

    // 3. Yeni üye (<24 saat) için eski 100 Pi oyun bahis sınırı kaldırıldı -> 250 Pi bilet açılabilir!
    const newMemberTicket = await h.games.startGame({
      acct: acctNew,
      gameId: 'kazikazan',
      bet: 250,
      platform: 'discord',
      member: mNew,
      guild: h.guild,
    });
    assert.equal(newMemberTicket.ok, true);
    await h.games.performSessionAction({
      acct: acctNew,
      sessionId: newMemberTicket.sessionId,
      type: 'reveal',
      cell: 'all',
      platform: 'discord',
    });

    // 4. Sunucu gizliliği testi: start yanıtında HİÇBİR hücre / çarpan / payout / serverSeed sızmamalı!
    const startRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/games/kazikazan/start',
      headers: { ...hdr, 'Idempotency-Key': 'sc_start_1' },
      body: { price: 100 },
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.status, 'active');
    assert.equal(startRes.json.price, '100');
    assert.ok(startRes.json.sessionId);
    assert.ok(startRes.json.expiresAt > h.getNow());
    assert.equal(startRes.json.serverSeed, undefined, 'Açık bilette serverSeed ASLA sızmamalı');
    assert.equal(startRes.json.payout, undefined, 'Açık bilette payout ASLA sızmamalı');
    assert.deepEqual(startRes.json.publicState.cells, Array(9).fill(null), 'Başlangıçta tüm 9 hücre null olmalı');
    assert.equal(startRes.json.publicState.multiplier, null, 'Başlangıçta çarpan gizli olmalı');
    // Emanet (escrow) kontrolü: 100 Pi emanette kilitli!
    assert.equal(h.economy.store.escrow, 100n);

    // Tek hücre aç (cell: 4) -> yalnız indeks 4 görünür, diğer 8 hücre null kalır!
    const rev4 = await httpRequest(port, {
      method: 'POST',
      reqPath: `/api/economy/games/sessions/${startRes.json.sessionId}/action`,
      headers: { ...hdr, 'Idempotency-Key': 'sc_act_1' },
      body: { type: 'reveal', cell: 4 },
    });
    assert.equal(rev4.status, 200);
    assert.equal(rev4.json.status, 'active');
    assert.ok(rev4.json.revealed.symbol && rev4.json.revealed.symbol.emoji);
    assert.equal(rev4.json.publicState.cells[4].id, rev4.json.revealed.symbol.id);
    assert.equal(rev4.json.publicState.cells.filter((c) => c !== null).length, 1);
    assert.equal(rev4.json.publicState.multiplier, null);

    // Çarpan aç (cell: 'mult') -> yalnız çarpan görünür, diğer 8 hücre hâlâ null!
    const revMult = await httpRequest(port, {
      method: 'POST',
      reqPath: `/api/economy/games/sessions/${startRes.json.sessionId}/action`,
      headers: { ...hdr, 'Idempotency-Key': 'sc_act_2' },
      body: { type: 'reveal', cell: 'mult' },
    });
    assert.equal(revMult.status, 200);
    assert.equal(revMult.json.status, 'active');
    assert.ok([1, 2, 3, 5].includes(revMult.json.publicState.multiplier));
    assert.equal(revMult.json.publicState.cells.filter((c) => c !== null).length, 1);

    // Hepsini aç (cell: 'all') -> tur biter, serverSeed açıklanır, kanıt doğrulanır, escrow=0!
    const revAll = await httpRequest(port, {
      method: 'POST',
      reqPath: `/api/economy/games/sessions/${startRes.json.sessionId}/action`,
      headers: { ...hdr, 'Idempotency-Key': 'sc_act_3' },
      body: { type: 'reveal', cell: 'all' },
    });
    assert.equal(revAll.status, 200);
    assert.equal(revAll.json.status, 'settled');
    assert.ok(revAll.json.serverSeed);
    assert.equal(revAll.json.outcome.cells.length, 9);
    assert.equal(h.economy.store.escrow, 0n);
    const proof = h.games.getRoundProof(startRes.json.sessionId);
    assert.equal(proof.verification.valid, true);

    // 5. Süre dolumu (10 dk = SESSION_TTL_MIN): otomatik tamamlanır ve ödeme yapılır (iade YOK!)
    h.advanceMs(10_000);
    const sTimeout = await h.games.startGame({ acct, gameId: 'kazikazan', bet: 50, platform: 'site', guild: h.guild });
    assert.equal(sTimeout.ok, true);
    h.advanceMs(10 * 60 * 1000 + 1000); // 10 dk + 1 sn
    const recTimeout = await h.games.recoverOpenRounds({ now: h.getNow(), isBoot: false });
    assert.equal(recTimeout.resolvedSessions, 1);
    const timeoutProof = h.games.getRoundProof(sTimeout.roundId);
    assert.equal(timeoutProof.ok, true);
    assert.equal(timeoutProof.round.outcome.autoReason, 'timeout');
    assert.equal(timeoutProof.verification.valid, true);
    assert.equal(h.economy.store.escrow, 0n);

    // 6. Bot yeniden başlatma (isBoot: true) kurtarması
    h.advanceMs(10_000);
    const sBoot = await h.games.startGame({ acct, gameId: 'kazikazan', bet: 25, platform: 'discord', member: m1, guild: h.guild });
    assert.equal(sBoot.ok, true);
    const gamesReboot = createGamesService({ economy: h.economy, market: h.market, dataDir: h.dir, nowFn: h.getNow });
    gamesReboot.init({ recoverOnBoot: false });
    const recBoot = await gamesReboot.recoverOpenRounds({ now: h.getNow(), isBoot: true });
    assert.equal(recBoot.resolvedSessions, 1);
    assert.equal(gamesReboot.getRoundProof(sBoot.roundId).round.outcome.autoReason, 'restart_recovery');
    gamesReboot.shutdown();
    // Ana örneği diskle senkronize et
    h.games.sessions.clear();
    h.games._loaded = false;
    h.games.init({ recoverOnBoot: false });

    // 7. Discord bileşen sınırları (<= 5 satır, <= 25 bileşen, customId <= 100) + sahip kontrolü + autocomplete
    h.advanceMs(10_000);
    const sDisc = await h.games.startGame({ acct, gameId: 'kazikazan', bet: 25, platform: 'discord', member: m1, guild: h.guild });
    const activePayload = buildScratchActivePayload({ userId: m1.id, publicState: sDisc.publicState, lang: 'tr' });
    assert.ok(activePayload.components.length <= 5, 'En fazla 5 ActionRow');
    let totalButtons = 0;
    for (const row of activePayload.components) {
      const json = row.toJSON();
      for (const comp of json.components) {
        totalButtons += 1;
        assert.ok(comp.custom_id.length <= 100, `customId <= 100 olmalı (${comp.custom_id})`);
      }
    }
    assert.equal(totalButtons, 11, '3×3 (9) + ÇARPAN (1) + Hepsini Aç (1) = 11 düğme (<=25)');

    // Başkası butona basarsa engellenmeli
    let wrongOwnerReply = null;
    await handleGamesButton(
      {
        customId: `gam_kk:${m1.id}:${sDisc.sessionId}:c:0`,
        user: { id: '99999' },
        guild: h.guild,
        reply: async (p) => {
          wrongOwnerReply = p;
        },
      },
      { games: h.games }
    );
    assert.ok(wrongOwnerReply && /tur sahibi|owner of this round/i.test(wrongOwnerReply.content));

    // Sahibi "Hepsini Aç" butonuna basınca sonuç kartı güncellenmeli
    let updatedPayload = null;
    await handleGamesButton(
      {
        customId: `gam_kk:${m1.id}:${sDisc.sessionId}:a:0`,
        user: { id: m1.id },
        member: m1,
        guild: h.guild,
        id: 'int_kk_all',
        update: async (p) => {
          updatedPayload = p;
        },
      },
      { games: h.games }
    );
    assert.ok(updatedPayload && updatedPayload.embeds.length === 1);
    const resEmbedDesc = updatedPayload.embeds[0].toJSON().description;
    assert.match(resEmbedDesc, /Kazı Kazan|Çarpan/);

    // Tekrar oyna düğmesi her zaman mevcuttur (3 tekrar sınırı kaldırıldı) ve altbilgide 🔞 yoktur
    const fakeResWithReplay = {
      ...h.games.getRoundProof(sDisc.roundId).round,
      betAmount: '25',
      winAmount: '0',
      netDelta: '-25',
      balance: '4000',
    };
    const replayCard = buildScratchResultPayload({ userId: m1.id, res: fakeResWithReplay, lang: 'tr' });
    assert.equal(replayCard.components.length, 1, 'Tekrar oyna düğmesi görünmeye devam etmeli');
    assert.equal(replayCard.embeds[0].toJSON().footer.text.includes('🔞'), false);

    // /sans kazikazan autocomplete testi (25, 50, 100, 250 Pi)
    let autoChoices = null;
    await sansCmd.autocomplete({
      options: { getFocused: () => ({ name: 'bilet', value: '' }) },
      respond: async (c) => {
        autoChoices = c;
      },
    });
    assert.deepEqual(
      autoChoices.map((c) => c.value),
      [25, 50, 100, 250]
    );

    // İflas durumunda (cüzdan < bilet fiyatı 25 Pi) Kazı Kazan BANKRUPT ile reddedilmeli
    const balNow = h.economy.store.getAccount(acct).balance;
    await h.economy.adminAdjustBalance({
      acct,
      delta: -(balNow - 10n),
      adminId: '9999',
      reason: 'TEST_BANKRUPT',
      idempotencyKey: 'sc_bankrupt',
    });
    h.advanceMs(10_000);
    const onBankrupt = await h.games.startGame({ acct, gameId: 'kazikazan', bet: 25, platform: 'site', guild: h.guild });
    assert.equal(onBankrupt.ok, false);
    assert.equal(onBankrupt.code, 'BANKRUPT');

    // Defter değişmezleri (eco:verify eşdeğeri) %100 temiz!
    const inv = h.economy.store.verifyInvariants();
    assert.equal(inv.ok, true, `Defter değişmezi hatası: ${inv.reason || ''}`);
  } finally {
    server.close();
    h.cleanup();
  }
});

// =========================================================================
// 8. DÜELLO VE TRANSFER BİLDİRİMLERİ (DISCORD vs GOOGLE + TEK SEFER KABUL + SSE)
// =========================================================================

test('8. Düello ve Transfer bildirimleri: Discord mention+buton, Google alıcıda Discord mesajı YOK, tek sefer kilitli kabul, süre dolumu, SSE', async () => {
  const h = createFullHarness();
  const app = createApiApp(h);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    const mA = h.addMember({ id: '98001', displayName: 'Emre' });
    const mB = h.addMember({ id: '98002', displayName: 'Zeynep' });
    const acctA = formatDiscordAcct(mA.id);
    const acctB = formatDiscordAcct(mB.id);
    const acctG = formatGoogleAcct('m_google_user_01');
    await h.economy.getBalanceSummary({ acct: acctG, guild: h.guild });
    // Yeni üye (<24sa) tavanına takılmaması için 48 saat önce oluşturulmuş say
    const accGObj = h.economy.store.getAccount(acctG);
    accGObj.createdAt = h.getNow() - 48 * 3600 * 1000;
    accGObj.registeredAt = h.getNow() - 48 * 3600 * 1000;

    // SSE olaylarını yakala
    const sseEvents = [];
    const origPublish = h.market.sse.publish.bind(h.market.sse);
    h.market.sse.publish = (event, data) => {
      sseEvents.push({ event, data });
      return origPublish(event, data);
    };

    const siteHdr = (acct) => ({
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': acct,
    });

    // A) Siteden Discord alıcısına (Zeynep) düello teklifi -> komut kanalına mention + [✅ Kabul Et] [✖️ Reddet]!
    const dToDiscord = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/duels',
      headers: { ...siteHdr(acctG), 'Idempotency-Key': 'duel_not_1' },
      body: { to: acctB, bet: 200 },
    });
    assert.equal(dToDiscord.status, 201, JSON.stringify(dToDiscord.json));
    const duelId1 = dToDiscord.json.duel.duelId;

    const noticeMsg = h.sentMessages.find((m) => m.channelId === TEST_NOTICE_CH);
    assert.ok(noticeMsg, 'Discord alıcıya komut kanalından bildirim mesajı gönderilmeli');
    assert.match(noticeMsg.payload.content, new RegExp(`<@${mB.id}>`));
    assert.deepEqual(noticeMsg.payload.allowedMentions, { users: [mB.id] }, 'Yalnızca alıcı etiketlenmeli');
    assert.equal(noticeMsg.payload.components.length, 1);
    const btnLabels = noticeMsg.payload.components[0].toJSON().components.map((b) => b.label);
    assert.deepEqual(btnLabels, ['✅ Kabul Et', '✖️ Reddet']);

    // duel.offer SSE olayı alıcıya gitmiş olmalı
    assert.ok(sseEvents.some((e) => e.event === 'duel.offer' && e.data.acct === acctB && e.data.duelId === duelId1));

    // GET /api/economy/duels?scope=pending yalnızca bekleyen teklifi dönmeli!
    const pendRes = await httpRequest(port, {
      reqPath: '/api/economy/duels?scope=pending',
      headers: siteHdr(acctB),
    });
    assert.equal(pendRes.status, 200);
    assert.equal(pendRes.json.items.length, 1);
    assert.equal(pendRes.json.items[0].duelId, duelId1);
    assert.equal(pendRes.json.items[0].role, 'incoming');

    // İki platformdan (site + Discord) eşzamanlı kabul -> TAM 1 başarılı, diğeri OFFER_EXPIRED; mesaj güncellenip butonlar kalkmalı!
    const [rSite, rDisc] = await Promise.all([
      h.games.respondDuel({ acct: acctB, duelId: duelId1, action: 'accept', platform: 'site', guild: h.guild }),
      h.games.respondDuel({ acct: acctB, duelId: duelId1, action: 'accept', platform: 'discord', member: mB, guild: h.guild }),
    ]);
    assert.equal([rSite.ok, rDisc.ok].filter(Boolean).length, 1, 'Eşzamanlı kabul yalnızca 1 kez gerçekleşmeli');
    assert.ok(noticeMsg.edits.length >= 1, 'Kabul sonrası Discord mesajı güncellenmeli');
    assert.deepEqual(noticeMsg.edits[noticeMsg.edits.length - 1].components, [], 'Kabul sonrası butonlar kaldırılmalı');
    assert.ok(sseEvents.some((e) => e.event === 'duel.result' && e.data.acct === acctB && e.data.duelId === duelId1));
    assert.ok(sseEvents.some((e) => e.event === 'duel.result' && e.data.acct === acctG && e.data.duelId === duelId1));

    // B) Google alıcısına (g:...) düello teklifi -> Discord'a HİÇBİR ŞEY yazılmamalı, yalnız duel.offer SSE!
    const beforeMsgCount = h.sentMessages.length;
    h.advanceMs(10_000);
    const dToGoogle = await h.games.createDuel({
      challengerAcct: acctA,
      opponentAcct: acctG,
      bet: 150,
      platform: 'site',
      guild: h.guild,
    });
    assert.equal(dToGoogle.ok, true);
    assert.equal(h.sentMessages.length, beforeMsgCount, "Alıcı Google üyesiyse Discord'a HİÇBİR ŞEY yazılmamalı!");
    assert.ok(sseEvents.some((e) => e.event === 'duel.offer' && e.data.acct === acctG && e.data.duelId === dToGoogle.duel.duelId));

    // C) Düello süre dolumu: Discord mesajı güncellenmeli, butonlar kalkmalı, duel.update SSE gitmeli
    h.advanceMs(10_000);
    const dExpire = await h.games.createDuel({
      challengerAcct: acctA,
      opponentAcct: acctB,
      bet: 100,
      platform: 'site',
      guild: h.guild,
    });
    assert.equal(dExpire.ok, true);
    const expMsg = h.sentMessages[h.sentMessages.length - 1];
    h.advanceMs(10 * 60 * 1000 + 2000);
    const recExp = await h.games.recoverOpenRounds({ now: h.getNow(), guild: h.guild });
    assert.ok(recExp.expiredDuels >= 1);
    assert.ok(expMsg.edits.length >= 1);
    assert.deepEqual(expMsg.edits[expMsg.edits.length - 1].components, []);
    assert.ok(sseEvents.some((e) => e.event === 'duel.update' && e.data.duelId === dExpire.duel.duelId && e.data.status === 'expired'));

    // D) Alıcı iflas durumundaysa veya bakiyesi yetersizse kabul anında nazik hata dönmeli
    h.advanceMs(10_000);
    const dLowBal = await h.games.createDuel({
      challengerAcct: acctA,
      opponentAcct: acctB,
      bet: 100,
      platform: 'site',
      guild: h.guild,
    });
    assert.equal(dLowBal.ok, true);
    const bBal = h.economy.store.getAccount(acctB).balance;
    await h.economy.adminAdjustBalance({
      acct: acctB,
      delta: -(bBal - 5n),
      adminId: '9999',
      reason: 'TEST_DRAIN_B',
      idempotencyKey: 'duel_drain_b',
    });
    const accBankrupt = await h.games.respondDuel({ acct: acctB, duelId: dLowBal.duel.duelId, action: 'accept', platform: 'site', guild: h.guild });
    assert.equal(accBankrupt.ok, false);
    assert.equal(accBankrupt.code, 'BANKRUPT');
    await h.economy.adminAdjustBalance({
      acct: acctB,
      delta: bBal - 5n,
      adminId: '9999',
      reason: 'TEST_RESTORE_B',
      idempotencyKey: 'duel_restore_b',
    });
    await h.games.respondDuel({ acct: acctA, duelId: dLowBal.duel.duelId, action: 'cancel', platform: 'site', guild: h.guild });

    // E) TRANSFER BİLDİRİMİ: Discord alıcı -> komut kanalına mention'lı not + transfer.received SSE
    const beforeTrDiscord = h.sentMessages.length;
    const trDiscord = await h.economy.transfer({ fromAcct: acctA, toAcct: acctB, amount: 120, guild: h.guild });
    assert.equal(trDiscord.ok, true);
    assert.equal(h.sentMessages.length, beforeTrDiscord + 1, 'Discord alıcıya transfer notu düşmeli');
    const trMsg = h.sentMessages[h.sentMessages.length - 1];
    assert.equal(trMsg.channelId, TEST_NOTICE_CH);
    assert.match(trMsg.payload.content, /💸/);
    assert.match(trMsg.payload.content, new RegExp(`<@${mB.id}>`));
    assert.deepEqual(trMsg.payload.allowedMentions, { users: [mB.id] });
    assert.ok(
      sseEvents.some(
        (e) => e.event === 'transfer.received' && e.data.acct === acctB && e.data.fromDisplayName === 'Emre' && e.data.amount === '120'
      ),
      'Alıcıya transfer.received SSE olayı gitmeli'
    );

    // F) TRANSFER BİLDİRİMİ: Google alıcı -> Discord'a SIFIR mesaj, yalnız transfer.received SSE!
    h.advanceMs(65_000);
    const beforeTrGoogle = h.sentMessages.length;
    const trGoogle = await h.economy.transfer({ fromAcct: acctA, toAcct: acctG, amount: 130, guild: h.guild });
    assert.equal(trGoogle.ok, true);
    assert.equal(h.sentMessages.length, beforeTrGoogle, "Alıcı Google üyesiyse transferde Discord'a HİÇBİR ŞEY yazılmamalı!");
    assert.ok(
      sseEvents.some((e) => e.event === 'transfer.received' && e.data.acct === acctG && e.data.amount === '130')
    );

    // Defter değişmezleri temiz
    const inv = h.economy.store.verifyInvariants();
    assert.equal(inv.ok, true);
  } finally {
    server.close();
    h.cleanup();
  }
});

// =========================================================================
// 9. KİMLİK DOĞRULAMA, IDEMPOTENCY VE HIZ SINIRI KONTROLLERİ
// =========================================================================

test('9. Yeni API uçları kimlik doğrulama (403), Idempotency-Key (400) ve hız sınırı koruması', async () => {
  const h = createFullHarness();
  const app = createApiApp(h);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  try {
    h.addMember({ id: '99001', displayName: 'TestUye' });

    // Bearer olmadan -> 401
    const noAuth = await httpRequest(port, { reqPath: '/api/economy/lottery/me' });
    assert.equal(noAuth.status, 401);

    // site-guest -> 403
    const guestLot = await httpRequest(port, {
      reqPath: '/api/economy/lottery/me',
      headers: {
        Authorization: `Bearer ${rootConfig.API_SECRET}`,
        'X-Actor-Type': 'site-guest',
        'X-Actor-Id': `g_${'b'.repeat(32)}`,
        'X-Acting-Account': 'd:99001',
      },
    });
    assert.equal(guestLot.status, 403);

    // Kazı kazan start Idempotency-Key olmadan -> 400
    const noIdemp = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/games/kazikazan/start',
      headers: {
        Authorization: `Bearer ${rootConfig.API_SECRET}`,
        'X-Actor-Type': 'site-service',
        'X-Actor-Id': 'site',
        'X-Acting-Account': 'd:99001',
      },
      body: { price: 25 },
    });
    assert.equal(noIdemp.status, 400);
    assert.equal(noIdemp.json.code, 'VALIDATION_ERROR');

    // Hız sınırı (hesap başına yazma 30/dk): 31. istek 429 RATE_LIMITED dönmeli
    const limitHdr = {
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': 'd:99001',
    };
    let lastStatus = 200;
    let lastCode = null;
    for (let i = 1; i <= 32; i += 1) {
      const r = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/economy/games/kazikazan/start',
        headers: { ...limitHdr, 'Idempotency-Key': `rl_sc_${i}` },
        body: { price: 75 }, // 400 geçersiz fiyat -> yazma hız sınırını tüketir, cüzdana dokunmaz
      });
      lastStatus = r.status;
      lastCode = r.json?.code;
      if (lastStatus === 429) break;
    }
    assert.equal(lastStatus, 429, '30/dk yazma hız sınırı aşılınca 429 dönmeli');
    assert.equal(lastCode, 'RATE_LIMITED');
  } finally {
    server.close();
    h.cleanup();
  }
});
