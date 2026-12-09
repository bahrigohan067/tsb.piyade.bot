/**
 * Pi_COİN 8 Şans Oyunu Kapsamlı Birim ve Entegrasyon Test Paketi (tests/chanceGames.test.js)
 *
 * Doğrular:
 * 1. Math.random sıfır kod taraması + HMAC-SHA256 kanıtlanabilir adillik + hesap bağımsız eşit dağılım
 * 2. Yazı-Tura, Piyade Slot, Taç Çarkı ve Günlük Bedava Çark (günde 1, iflasta bile çalışır, faucet.wheel)
 * 3. Blackjack tüm kurallar (6:5, H17, 21-21 push, 17-18 kasa, ikiye katla) + zaman aşımı / yeniden başlatma kurtarma
 * 4. Taç Roketi sunucu saati (gecikme telafisi YOK!), otomatik çekme, gizli sızıntı yok + kurtarma
 * 5. Mayın 4x4 çarpan formülü, ilk açılış öncesi çekme engeli, yeniden başlatmada 0-kare iade / >=1-kare çekme
 * 6. Haftalık Piyango (20 bilet sınırı, kayıp limiti, rollover, 60/20/5 + %15 kasa, gizlilik Anonim, kanıt)
 * 7. Düello (iki platformdan kabul, tek sefer kilit, %5 komisyon, 10 dk iade, günlük/çift net sınırı, tekrar logu)
 * 8. İflas kuralı, bahis = cüzdan, isteğe bağlı kendi limiti, rol kapısı, 2 sn teknik bekleme, platform bütünlüğü
 *    + eco:verify 0 hata
 * 9. /sans, /ekonomi durum, REST API, SSE (lottery/duel/game), capabilities (economy-games),
 *    TR/EN, sanal para altbilgisi ve Piyade AI yatırım tavsiyesi reddi
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Collection, MessageFlags } = require('discord.js');

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-gam-db-'));
process.env.DATA_DIR = tempDbDir;
process.env.API_SECRET = 'test-games-secret-999';
process.env.GUILD_ID = '1559313292651008040';

const rootConfig = require('../config');
rootConfig.API_SECRET = 'test-games-secret-999';

const economyConfig = require('../config/economy.config');
const gamesEcoConfig = require('../config/games.economy.config');
const { createEconomyService, formatDiscordAcct, formatGoogleAcct } = require('../src/economy');
const { createMarketService } = require('../src/economy/market');
const {
  createGamesService,
  verifyRoundProof,
  computeMinesMultiplier,
  computeSlotTheoreticalStats,
  computeWheelTheoreticalStats,
  settleBlackjackHands,
  playDealerHand,
  computeRocketMultiplierAt,
  deriveCoinFlip,
  generateServerSeedCommit,
} = require('../src/economy/games');
const { handleGamesButton, buildInstantGameResultPayload, shutdownGamesUiTimers } = require('../src/economy/games/ui');
const sansCommand = require('../src/commands/sans');
const ekonomiCommand = require('../src/commands/ekonomi');
const { createApp } = require('../src/api/server');
const economyRoutes = require('../src/api/routes/economy');
const { evaluateCapabilities } = require('../src/api/routes/capabilities');
const { verifyEconomyDir } = require('../scripts/eco-verify');
const { runAllGamesMonteCarlo } = require('../scripts/games-simulate');

function createGamesHarness({ startMs = Date.UTC(2026, 5, 3, 12, 0, 0), ecoOverrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-gam-unit-'));
  let nowMs = startMs;
  const nowFn = () => nowMs;

  const customEcoCfg = {
    ...economyConfig,
    ...ecoOverrides,
    GAME_LIMITS: { ...economyConfig.GAME_LIMITS, ...(ecoOverrides.GAME_LIMITS || {}) },
  };

  const membersCache = new Collection();
  const channelsCache = new Collection();
  const registrations = new Map();
  const sentCommandMsgs = [];
  const sentStaffLogs = [];

  channelsCache.set(customEcoCfg.COMMAND_CHANNEL_IDS[0], {
    id: customEcoCfg.COMMAND_CHANNEL_IDS[0],
    send: async (p) => {
      sentCommandMsgs.push(p);
      return { id: `cmd_${sentCommandMsgs.length}` };
    },
  });
  channelsCache.set(customEcoCfg.LOG_CHANNEL_ID, {
    id: customEcoCfg.LOG_CHANNEL_ID,
    send: async (p) => {
      sentStaffLogs.push(p);
      return { id: `log_${sentStaffLogs.length}` };
    },
  });

  function addMember({
    id,
    displayName = `User_${id}`,
    registered = true,
    developer = false,
    extraRoles = [],
    approvedAt = startMs - 72 * 3600 * 1000,
  }) {
    const roleIds = [...extraRoles];
    if (registered) roleIds.push(rootConfig.ROLES.REGISTERED_CHECK);
    if (developer) roleIds.push(rootConfig.ROLES.DEVELOPER);
    const roleMap = new Collection(roleIds.map((r) => [String(r), { id: String(r) }]));
    const member = {
      id: String(id),
      displayName,
      joinedTimestamp: approvedAt,
      user: { id: String(id), username: displayName.toLowerCase(), globalName: displayName, bot: false },
      roles: { cache: roleMap },
      permissions: { has: () => false },
    };
    membersCache.set(String(id), member);
    if (registered) registrations.set(String(id), { discordId: String(id), displayName, approvedAt });
    return member;
  }

  const guild = {
    id: rootConfig.GUILD_ID,
    members: { cache: membersCache, fetch: async (u) => membersCache.get(String(u)) || null },
    channels: { cache: channelsCache, fetch: async (c) => channelsCache.get(String(c)) || null },
  };
  const db = {
    getRegistrationByDiscordId: (u) => registrations.get(String(u)) || null,
    getAllSiteApplications: () => [],
  };

  const economy = createEconomyService({ dataDir: dir, nowFn, config: customEcoCfg, db, rootCfg: rootConfig });
  economy.init();
  economy._guild = guild;

  const market = createMarketService({ economy, nowFn });
  market.init();
  market._guild = guild;

  const games = createGamesService({ economy, market, nowFn });
  games.init({ recoverOnBoot: false });
  games._guild = guild;

  return {
    dir,
    guild,
    economy,
    market,
    games,
    sentCommandMsgs,
    sentStaffLogs,
    addMember,
    getNow: () => nowMs,
    advanceMs: (ms) => {
      nowMs += ms;
    },
    cleanup: () => {
      shutdownGamesUiTimers();
      games.shutdown();
      market.shutdown();
      economy.shutdown();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

function makeMockInteraction({ user, member, guild, channelId, sub, options = {}, locale = 'tr', customId = null }) {
  const replies = [];
  const interaction = {
    id: `int_${Date.now()}_${Math.floor(Math.random() * 100000)}`, // Yalnız test mock ID'si
    user,
    member,
    guild,
    channelId: String(channelId || economyConfig.COMMAND_CHANNEL_IDS[0]),
    locale,
    customId,
    replies,
    options: {
      getSubcommand: () => sub,
      getSubcommandGroup: () => null,
      getString: (k) => (k in options ? options[k] : null),
      getInteger: (k) => (k in options ? options[k] : null),
      getNumber: (k) => (k in options ? options[k] : null),
      getUser: (k) => (k in options ? options[k] : null),
    },
    reply: async (p) => {
      replies.push({ type: 'reply', payload: p });
      return {
        id: `msg_${replies.length}`,
        edit: async (np) => replies.push({ type: 'edit', payload: np }),
        delete: async () => {},
      };
    },
    update: async (p) => {
      replies.push({ type: 'update', payload: p });
      return { id: `upd_${replies.length}` };
    },
    editReply: async (p) => {
      replies.push({ type: 'editReply', payload: p });
    },
  };
  return interaction;
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// =========================================================================
// 1. MATH.RANDOM KOD TARAMASI + PROVABLY FAIR HMAC + HESAP BAĞIMSIZ EŞİT DAĞILIM
// =========================================================================

test('1. Math.random sıfır kod taraması, HMAC-SHA256 kanıt doğrulama ve kişiye göre değişmeyen adil dağılım', () => {
  const dirsToScan = [
    path.join(__dirname, '..', 'src', 'economy', 'games'),
    path.join(__dirname, '..', 'config', 'games.economy.config.js'),
    path.join(__dirname, '..', 'src', 'commands', 'sans.js'),
    path.join(__dirname, '..', 'scripts', 'games-simulate.js'),
  ];

  const files = [];
  for (const target of dirsToScan) {
    if (fs.statSync(target).isDirectory()) {
      for (const f of fs.readdirSync(target)) {
        if (f.endsWith('.js')) files.push(path.join(target, f));
      }
    } else {
      files.push(target);
    }
  }

  for (const fp of files) {
    const raw = fs.readFileSync(fp, 'utf8');
    // Yalnızca çalıştırılabilir kodu tara (yorumları soy)
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\bMath\.random\b/.test(stripped), false, `${fp} kodunda Math.random KESİNLİKLE olmamalı!`);
  }

  // Kişiye göre şansın değişmediği testi: iki farklı hesap (d:rich vs d:poor) aynı akış dağılımında eşit kazanma oranı
  let winsA = 0;
  let winsB = 0;
  const N = 4000;
  for (let i = 0; i < N; i += 1) {
    const cA = generateServerSeedCommit();
    const cB = generateServerSeedCommit();
    if (deriveCoinFlip({ serverSeed: cA.serverSeed, acct: 'd:100000000000000001', nonce: i + 1, choice: 'yazi' }).won) winsA += 1;
    if (deriveCoinFlip({ serverSeed: cB.serverSeed, acct: 'd:999999999999999999', nonce: i + 1, choice: 'yazi' }).won) winsB += 1;
  }
  const rateA = winsA / N;
  const rateB = winsB / N;
  assert.ok(Math.abs(rateA - 0.475) < 0.035, `Hesap A kazanma oranı %47.5 civarında olmalı (${rateA})`);
  assert.ok(Math.abs(rateB - 0.475) < 0.035, `Hesap B kazanma oranı %47.5 civarında olmalı (${rateB})`);
  assert.ok(Math.abs(rateA - rateB) < 0.04, `İki farklı hesap dağılımı eşit olmalı (${rateA} vs ${rateB})`);

  // Kanıt değiştirme tespiti
  const { serverSeed, commitHash } = generateServerSeedCommit();
  const out = deriveCoinFlip({ serverSeed, acct: 'd:555', nonce: 1, choice: 'yazi' });
  const goodProof = verifyRoundProof({
    roundId: 'yaz_1',
    game: 'yazitura',
    acct: 'd:555',
    nonce: 1,
    commitHash,
    serverSeed,
    params: { choice: 'yazi' },
    outcome: out,
  });
  assert.equal(goodProof.valid, true);

  const tampered = verifyRoundProof({
    roundId: 'yaz_1',
    game: 'yazitura',
    acct: 'd:555',
    nonce: 1,
    commitHash,
    serverSeed,
    params: { choice: 'yazi' },
    outcome: { ...out, won: !out.won },
  });
  assert.equal(tampered.valid, false);
});

// =========================================================================
// 2. YAZI-TURA, SLOT, ÇARK & GÜNLÜK BEDAVA ÇARK (İFLASTA BİLE ÇALIŞIR, LİMİT DIŞI)
// =========================================================================

test('2. Yazı-Tura, Piyade Slot, Taç Çarkı ve Günlük Bedava Çark (günde 1, iflasta bile çalışır, faucet.wheel)', async () => {
  const h = createGamesHarness();
  try {
    const m1 = h.addMember({ id: '30001', displayName: 'Efe' });
    const acct = formatDiscordAcct(m1.id);

    // Teorik Slot ve Çark RTP + sıklık kontrolleri
    const slotTheo = computeSlotTheoreticalStats();
    assert.ok(Math.abs(slotTheo.rtpPct - 93) <= 0.5, `Slot teorik RTP %93±0.5 olmalı (${slotTheo.rtpPct})`);
    assert.ok(slotTheo.hitFreqPct >= 26, `Slot isabet sıklığı >= %26 olmalı (${slotTheo.hitFreqPct})`);

    const wheelTheo = computeWheelTheoreticalStats();
    assert.equal(wheelTheo.rtpPct, 92);
    assert.equal(wheelTheo.winFreqPct, 45);

    // Yazı-Tura
    const cf = await h.games.startGame({ acct, gameId: 'yazitura', bet: 100, options: { choice: 'tura' }, member: m1, guild: h.guild });
    assert.equal(cf.ok, true);
    assert.equal(h.games.getRoundProof(cf.roundId).verification.valid, true);

    // 2 sn teknik bekleme süresi zorlaması
    const tooSoon = await h.games.startGame({ acct, gameId: 'slot', bet: 100, member: m1, guild: h.guild });
    assert.equal(tooSoon.ok, false);
    assert.equal(tooSoon.code, 'COOLDOWN');

    h.advanceMs(3000);
    const sl = await h.games.startGame({ acct, gameId: 'slot', bet: 100, member: m1, guild: h.guild });
    assert.equal(sl.ok, true);
    assert.equal(h.games.getRoundProof(sl.roundId).verification.valid, true);

    h.advanceMs(3000);
    const wh = await h.games.startGame({ acct, gameId: 'cark', bet: 100, member: m1, guild: h.guild });
    assert.equal(wh.ok, true);
    assert.equal(h.games.getRoundProof(wh.roundId).verification.valid, true);

    // Cüzdan 5 Pi'ye (iflas) düşürülür -> bahisli oyun BANKRUPT ile engellenir ama GÜNLÜK BEDAVA ÇARK ÇALIŞIR!
    const curBal = h.economy.store.getAccount(acct).balance;
    await h.economy.adminAdjustBalance({
      acct,
      delta: -(curBal - 5n),
      adminId: '9999',
      reason: 'TEST_BANKRUPT',
      idempotencyKey: 't2_bankrupt',
    });

    h.advanceMs(3000);
    const blockedPaid = await h.games.startGame({ acct, gameId: 'cark', bet: 10, member: m1, guild: h.guild });
    assert.equal(blockedPaid.ok, false);
    assert.equal(blockedPaid.code, 'BANKRUPT');

    const lossBefore = h.economy.getLossStatus(acct).netLossToday;
    const free1 = await h.games.spinFreeWheel({ acct, member: m1, guild: h.guild });
    assert.equal(free1.ok, true, 'Bedava günlük çark iflas durumunda kurtarma olarak çalışmalı');
    const freeAmt = Number(free1.amount);
    assert.ok(freeAmt >= 50 && freeAmt <= 500, `Bedava ödül 50-500 arası olmalı (${freeAmt})`);
    assert.equal(h.games.getRoundProof(free1.roundId).verification.valid, true);

    // Kayıp limitine sayılmamalı
    assert.equal(h.economy.getLossStatus(acct).netLossToday, lossBefore);

    // Aynı gün 2. bedava çark -> COOLDOWN
    const free2 = await h.games.spinFreeWheel({ acct, member: m1, guild: h.guild });
    assert.equal(free2.ok, false);
    assert.equal(free2.code, 'COOLDOWN');

    // Ertesi gün tekrar alınabilir
    h.advanceMs(24 * 3600 * 1000);
    const freeNextDay = await h.games.spinFreeWheel({ acct, member: m1, guild: h.guild });
    assert.equal(freeNextDay.ok, true);

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 3. BLACKJACK KURALLARI + ZAMAN AŞIMI & YENİDEN BAŞLATMA KURTARMA
// =========================================================================

test('3. Blackjack kuralları (6:5, H17, 21-21 push, 17-18 kasa, double) ve yeniden başlatma otomatik Dur kurtarması', async () => {
  // Saf kural birim testleri
  const bjNatural = settleBlackjackHands([{ r: 'A', s: '♠' }, { r: 'K', s: '♥' }], [{ r: '10', s: '♦' }, { r: '9', s: '♣' }]);
  assert.equal(bjNatural.outcome, 'blackjack');
  assert.equal(bjNatural.multiplier, 2.2); // 6:5

  const bj21Push = settleBlackjackHands([{ r: 'A', s: '♠' }, { r: 'K', s: '♥' }], [{ r: 'Q', s: '♦' }, { r: 'A', s: '♣' }]);
  assert.equal(bj21Push.outcome, 'push');
  assert.equal(bj21Push.multiplier, 1.0);

  const nonNat21Push = settleBlackjackHands(
    [{ r: '7', s: '♠' }, { r: '7', s: '♥' }, { r: '7', s: '♦' }],
    [{ r: '10', s: '♣' }, { r: '6', s: '♠' }, { r: '5', s: '♥' }]
  );
  assert.equal(nonNat21Push.outcome, 'push');

  const tie17House = settleBlackjackHands([{ r: '10', s: '♠' }, { r: '7', s: '♥' }], [{ r: '9', s: '♦' }, { r: '8', s: '♣' }]);
  assert.equal(tie17House.outcome, 'tie_house');
  assert.equal(tie17House.multiplier, 0);

  const tie19Push = settleBlackjackHands([{ r: '10', s: '♠' }, { r: '9', s: '♥' }], [{ r: 'K', s: '♦' }, { r: '9', s: '♣' }]);
  assert.equal(tie19Push.outcome, 'push');

  // H17: kasa yumuşak 17'de (A+6) kart çeker
  const dp = playDealerHand([{ r: 'A', s: '♠' }, { r: '6', s: '♥' }], [{ r: '2', s: '♦' }], 0);
  assert.equal(dp.dealerHand.length, 3);

  // Canlı oturum + bot çökme/yeniden başlatma kurtarması
  const h = createGamesHarness();
  try {
    const m1 = h.addMember({ id: '30002', displayName: 'Mert' });
    const acct = formatDiscordAcct(m1.id);

    // Aktif bir Blackjack oturumu açılana kadar dene (doğal BJ gelirse 7 sn ilerlet)
    let activeBj = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const r = await h.games.startGame({ acct, gameId: 'blackjack', bet: 100, member: m1, guild: h.guild });
      assert.equal(r.ok, true);
      if (r.status === 'active') {
        activeBj = r;
        break;
      }
      h.advanceMs(7000);
    }
    assert.ok(activeBj, 'Aktif Blackjack oturumu açılmalı');

    // Aktifken tohum GİZLİ olmalı!
    const midProof = h.games.getRoundProof(activeBj.roundId);
    assert.equal(midProof.serverSeed, null);
    assert.ok(h.economy.store.escrow >= 100n);

    // Botu kapatmadan yeniden başlat (simüle restart) -> otomatik "Dur" ile çözülmeli!
    const gamesReboot = createGamesService({ economy: h.economy, market: h.market, nowFn: h.getNow });
    gamesReboot.init({ recoverOnBoot: false });
    const rec = await gamesReboot.recoverOpenRounds({ now: h.getNow(), isBoot: true });
    assert.equal(rec.resolvedSessions, 1);
    assert.equal(h.economy.store.escrow, 0n, 'Kurtarma sonrası escrow sıfırlanmalı');

    const finalProof = gamesReboot.getRoundProof(activeBj.roundId);
    assert.equal(finalProof.status, 'settled');
    assert.equal(finalProof.verification.valid, true);
    assert.equal(finalProof.round.outcome.autoReason, 'restart_recovery');
    gamesReboot.shutdown();

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 4. TAÇ ROKETİ: SUNUCU SAATİ (GECİKME TELAFİSİ YOK!), OTO-ÇEK & GİZLİLİK
// =========================================================================

test('4. Taç Roketi: sunucu saati (geç tıklama kayıp), otomatik çekme zamanında, çöküş noktası gizli ve kurtarma', async () => {
  const h = createGamesHarness();
  try {
    const m1 = h.addMember({ id: '30003', displayName: 'Arda' });
    const acct = formatDiscordAcct(m1.id);

    // 1) Geç tıklama -> gecikme telafisi YOK -> kayıp!
    let flying = null;
    for (let i = 0; i < 20; i += 1) {
      const r = await h.games.startGame({ acct, gameId: 'roket', bet: 100, member: m1, guild: h.guild });
      if (r.ok && r.status === 'active') {
        flying = r;
        break;
      }
      h.advanceMs(7000);
    }
    assert.ok(flying, 'Aktif roket uçuşu başlamalı');

    // Kamusal durum crashPoint ve serverSeed SIZDIRMAMALI!
    const pub = h.games.getSessionPublicState({ acct, sessionId: flying.sessionId });
    assert.equal(pub.ok, true);
    assert.equal('crashPoint' in pub.state, false);
    assert.equal('serverSeed' in pub.state, false);
    assert.equal(pub.state.growthRate, gamesEcoConfig.GAMES.roket.GROWTH_RATE);

    // Sunucu saatini patlama anının 1 ms SONRASINA al -> geç tıklama KAYIP olmalı!
    const internalSess = h.games.sessions.get(flying.sessionId);
    h.advanceMs(internalSess.state.crashAt - h.getNow() + 1);
    const lateClick = await h.games.performSessionAction({
      acct,
      sessionId: flying.sessionId,
      type: 'cashout',
      platform: 'discord',
      member: m1,
      guild: h.guild,
    });
    assert.equal(lateClick.ok, true);
    assert.equal(lateClick.outcome.crashed, true, 'Patlamadan 1 ms sonra bile geç tıklama kayıp olmalı (gecikme telafisi YOK)');
    assert.equal(lateClick.winAmount, '0');
    assert.equal(h.games.getRoundProof(lateClick.roundId).verification.valid, true);

    // 2) Otomatik çekme (autoCashout < crashPoint olduğunda sunucuda zamanında öder)
    h.advanceMs(7000);
    let autoWon = null;
    for (let i = 0; i < 30; i += 1) {
      const r = await h.games.startGame({
        acct,
        gameId: 'roket',
        bet: 100,
        options: { autoCashout: 1.15 },
        member: m1,
        guild: h.guild,
      });
      if (r.ok && r.status === 'active') {
        const s = h.games.sessions.get(r.sessionId);
        if (s && s.state.autoCashoutAt && s.state.crashPoint > 1.2) {
          // İstemci geç bile gelse autoCashout < crashPoint olduğu için tam 1.15x ödenir!
          h.advanceMs(s.state.crashAt - h.getNow() + 5000);
          autoWon = await h.games.performSessionAction({
            acct,
            sessionId: r.sessionId,
            type: 'tick',
            platform: 'discord',
            member: m1,
            guild: h.guild,
          });
          break;
        }
        // Çöküş <= 1.20 ise oturumu kapatıp sonraki denemeye geç
        await h.games.recoverOpenRounds({ now: h.getNow() + 200_000, isBoot: true });
      }
      h.advanceMs(7000);
    }
    assert.ok(autoWon && autoWon.outcome.crashed === false && autoWon.outcome.autoTriggered === true);
    assert.equal(autoWon.outcome.cashedOutAt, 1.15);
    assert.equal(autoWon.winAmount, '115');

    // Çarpan büyüme formülü kontrolü (t = 1 sn -> ~1.06x - 1.07x)
    const m1s = computeRocketMultiplierAt(1);
    assert.ok(m1s >= 1.06 && m1s <= 1.07, `1 saniyedeki çarpan ~1.07x olmalı (${m1s})`);

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 5. MAYIN 4x4 ÇARPAN FORMÜLÜ, ÇEKME KURALI & 0-KARE İADE / >=1-KARE KURTARMA
// =========================================================================

test('5. Mayın 4x4 çarpan formülü, ilk hamle öncesi çekme engeli ve yeniden başlatmada iade/otomatik çekme', async () => {
  // Exact formula: 3 mayın, 1. güvenli kare -> 0.95 * (16/13) = 1.1692
  assert.equal(computeMinesMultiplier(1, 3), Math.floor(0.95 * (16 / 13) * 10000) / 10000);
  // 3 mayın, 2. güvenli kare -> 0.95 * (16/13) * (15/12)
  assert.equal(computeMinesMultiplier(2, 3), Math.floor(0.95 * (16 / 13) * (15 / 12) * 10000) / 10000);

  const h = createGamesHarness();
  try {
    const m1 = h.addMember({ id: '30004', displayName: 'Kaan' });
    const acct = formatDiscordAcct(m1.id);

    // 1) 0 kare açılmışken çekme engeli + yeniden başlatmada TAM İADE!
    const balStart = h.economy.store.getAccount(acct)?.balance ?? 5000n;
    const mn1 = await h.games.startGame({ acct, gameId: 'mayin', bet: 200, options: { mines: 3 }, member: m1, guild: h.guild });
    assert.equal(mn1.ok, true);
    assert.equal('mines' in mn1.publicState, false, 'Mayın konumları aktifken ASLA sızmamalı');

    const earlyCash = await h.games.performSessionAction({ acct, sessionId: mn1.sessionId, type: 'cashout', platform: 'discord' });
    assert.equal(earlyCash.ok, false);
    assert.equal(earlyCash.code, 'NO_TILES_REVEALED');

    // Kurtarma -> 0 kare olduğu için tam iade (game.refund) ve günlük kayıp = 0!
    await h.games.recoverOpenRounds({ now: h.getNow(), isBoot: true });
    assert.equal(h.economy.store.getAccount(acct).balance, balStart, '0 kare açılmış Mayın tam iade edilmeli');
    assert.equal(h.economy.getLossStatus(acct).netLossToday, 0n, 'İade edilen bahis günlük kayıp limitinden düşmemeli');

    // 2) >= 1 güvenli kare açılıp yeniden başlatılırsa -> mevcut çarpanla OTOMATİK ÇEKME!
    h.advanceMs(7000);
    const mn2 = await h.games.startGame({ acct, gameId: 'mayin', bet: 200, options: { mines: 3 }, member: m1, guild: h.guild });
    const minesInternal = h.games.sessions.get(mn2.sessionId).state.mines;
    const safeTile = Array.from({ length: 16 }, (_, i) => i).find((i) => !minesInternal.includes(i));

    const rev = await h.games.performSessionAction({
      acct,
      sessionId: mn2.sessionId,
      type: 'reveal',
      index: safeTile,
      platform: 'discord',
    });
    assert.equal(rev.ok, true);
    assert.equal(rev.status, 'active');

    await h.games.recoverOpenRounds({ now: h.getNow(), isBoot: true });
    const proof2 = h.games.getRoundProof(mn2.roundId);
    assert.equal(proof2.status, 'settled');
    assert.equal(proof2.round.outcome.hitMine, false);
    assert.equal(Number(proof2.round.winAmount), Math.floor(200 * computeMinesMultiplier(1, 3)));
    assert.equal(proof2.verification.valid, true);
    assert.equal(h.economy.store.escrow, 0n);

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 6. HAFTALIK PİYANGO (20 BİLET SINIRI, ROLLOVER, 60/20/5 + %15 KASA, ANONİM)
// =========================================================================

test('6. Haftalık Piyango: 20 bilet sınırı, kayıp limiti, rollover (<3 bilet), %60/%20/%5 dağıtım ve Anonim gizlilik', async () => {
  const h = createGamesHarness();
  try {
    const m1 = h.addMember({ id: '30010', displayName: 'Selin' });
    const m2 = h.addMember({ id: '30011', displayName: 'Can' });
    const acct1 = formatDiscordAcct(m1.id);
    const acct2 = formatDiscordAcct(m2.id);

    // m1 gizlilik açsın (piyango duyurusunda "Anonim" görünmeli!)
    await h.economy.updateSettings({ acct: acct1, privacyHidden: true, member: m1, guild: h.guild });

    // 2 bilet al -> MIN_TICKETS_FOR_DRAW (3) altında -> ROLLOVER!
    const b1 = await h.games.buyLotteryTickets({ acct: acct1, count: 2, member: m1, guild: h.guild });
    assert.equal(b1.ok, true);
    assert.equal(h.economy.getLossStatus(acct1).netLossToday, 200n, 'Piyango bileti günlük kayıp limitine sayılmalı');

    const roll = await h.games.runLotteryDraw({ now: h.games.lottery.nextDrawAt + 1000, guild: h.guild });
    assert.equal(roll.ok, true);
    assert.equal(roll.rollover, true, '3 biletten azsa rollover olmalı');
    assert.equal(h.games.getLotteryState().totalTickets, 2, 'Rollover sonrası biletler korunmalı');

    // Haftalık 20 bilet sınırı kontrolü (2 + 19 = 21 -> red)
    const overLimit = await h.games.buyLotteryTickets({ acct: acct1, count: 19, member: m1, guild: h.guild });
    assert.equal(overLimit.ok, false);
    assert.equal(overLimit.code, 'LIMIT_REACHED');

    // m2 8 bilet alsın -> toplam 10 bilet = 1.000 Pi havuz!
    const b2 = await h.games.buyLotteryTickets({ acct: acct2, count: 8, member: m2, guild: h.guild });
    assert.equal(b2.ok, true);
    assert.equal(h.games.getLotteryState({ acct: acct2 }).userChancePct, 80);

    const draw = await h.games.runLotteryDraw({ now: h.games.lottery.nextDrawAt + 1000, guild: h.guild });
    assert.equal(draw.ok, true);
    assert.equal(draw.rollover, false);
    assert.equal(draw.pool, '1000');
    assert.equal(draw.winners[0].prize, '600');
    assert.equal(draw.winners[1].prize, '200');
    assert.equal(draw.winners[2].prize, '50');
    assert.equal(draw.houseSink, '150'); // %15 Kasa!
    assert.equal(h.economy.store.escrow, 0n);

    // Gizli kullanıcı "Anonim" görünmeli ve ping olmamalı!
    const ann = h.sentCommandMsgs[h.sentCommandMsgs.length - 1];
    assert.deepEqual(ann.allowedMentions, { parse: [] });
    if (draw.winners.some((w) => w.acct === 'anonymous')) {
      assert.equal(ann.content.includes('Selin'), false);
      assert.ok(ann.content.includes('Anonim'));
    }

    // Çekiliş kanıtı doğrulanmalı!
    assert.equal(h.games.getRoundProof(draw.drawId).verification.valid, true);
    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 7. DÜELLO (İKİ PLATFORMDAN KABUL, TEK SEFER KİLİT, %5 KOMİSYON, İADE, SINIRLAR)
// =========================================================================

test('7. Düello: iki platformdan kabul, tek sefer kilit, %5 komisyon, 10 dk iade, günlük/çift net sınırları', async () => {
  const h = createGamesHarness();
  try {
    const mA = h.addMember({ id: '30020', displayName: 'Ozan' });
    const mB = h.addMember({ id: '30021', displayName: 'Deniz' });
    const acctA = formatDiscordAcct(mA.id);
    const acctB = formatDiscordAcct(mB.id);

    // 1) Discord'da teklif -> Web sitesinden kabul + çift kabul engeli!
    const d1 = await h.games.createDuel({
      challengerAcct: acctA,
      opponentAcct: acctB,
      bet: 400,
      platform: 'discord',
      challengerMember: mA,
      opponentMember: mB,
      guild: h.guild,
    });
    assert.equal(d1.ok, true);
    assert.equal(h.economy.store.escrow, 400n);

    // Eşzamanlı çift kabul denemesi -> yalnızca 1'i başarılı olmalı!
    const [acc1, acc2] = await Promise.all([
      h.games.respondDuel({ acct: acctB, duelId: d1.duel.duelId, action: 'accept', platform: 'site', member: mB, guild: h.guild }),
      h.games.respondDuel({ acct: acctB, duelId: d1.duel.duelId, action: 'accept', platform: 'discord', member: mB, guild: h.guild }),
    ]);
    const okCount = [acc1, acc2].filter((r) => r.ok).length;
    assert.equal(okCount, 1, 'Düello yalnızca TEK SEFER kabul edilebilmeli');
    const settledDuel = acc1.ok ? acc1 : acc2;
    assert.equal(settledDuel.poolAmount, '800');
    assert.equal(settledDuel.feeAmount, '40'); // %5 of 800
    assert.equal(settledDuel.payoutAmount, '760');
    assert.equal(h.economy.store.escrow, 0n);
    assert.equal(h.games.getRoundProof(settledDuel.duelId).verification.valid, true);

    // 2) 10 dk zaman aşımında otomatik bahis iadesi
    h.advanceMs(7000);
    const balABefore = h.economy.store.getAccount(acctA).balance;
    const dExp = await h.games.createDuel({
      challengerAcct: acctA,
      opponentAcct: acctB,
      bet: 200,
      platform: 'discord',
      challengerMember: mA,
      opponentMember: mB,
      guild: h.guild,
    });
    assert.equal(dExp.ok, true);
    h.advanceMs(11 * 60 * 1000);
    const rec = await h.games.recoverOpenRounds({ now: h.getNow() });
    assert.equal(rec.expiredDuels, 1);
    assert.equal(h.economy.store.getAccount(acctA).balance, balABefore, 'Süresi dolan düello bahsi tam iade edilmeli');

    // 3) Aynı çift 4+ tekrar -> yetkili izleme uyarısı düşer!
    const logsBefore = h.sentStaffLogs.length;
    for (let i = 0; i < 3; i += 1) {
      h.advanceMs(7000);
      const di = await h.games.createDuel({
        challengerAcct: acctA,
        opponentAcct: acctB,
        bet: 50,
        challengerMember: mA,
        opponentMember: mB,
        guild: h.guild,
      });
      assert.equal(di.ok, true);
      const ri = await h.games.respondDuel({ acct: acctB, duelId: di.duel.duelId, action: 'accept', member: mB, guild: h.guild });
      assert.equal(ri.ok, true);
    }
    assert.ok(h.sentStaffLogs.length > logsBefore, 'Aynı çift 4+ düelloda yetkili izleme uyarısı düşmeli');

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 8. ROL KAPISI, PARASI KADAR BAHİS, İSTEĞE BAĞLI LİMİT, PLATFORM BÜTÜNLÜĞÜ & ECO:VERIFY
// =========================================================================

test('8. Rol kapısı, yeni üye parası kadar bahis, cüzdan tavanı (eski %25 yok), tekrar butonu kalıcı ve platform bütünlüğü', async () => {
  const h = createGamesHarness({
    ecoOverrides: {
      GAME_LIMITS: {
        ...economyConfig.GAME_LIMITS,
        GAMES_REQUIRE_ROLE_ID: '999888777666555444',
      },
    },
  });
  try {
    // A) Rol kapısı kontrolü
    const noRoleUser = h.addMember({ id: '30030', displayName: 'Rolsüz' });
    const roleBlocked = await h.games.startGame({
      acct: formatDiscordAcct(noRoleUser.id),
      gameId: 'yazitura',
      bet: 50,
      member: noRoleUser,
      guild: h.guild,
    });
    assert.equal(roleBlocked.ok, false);
    assert.equal(roleBlocked.code, 'ROLE_REQUIRED');

    // B) Yeni üye (1 saatlik) -> eski 100 Pi bahis sınırı KALDIRILDI; 150 Pi bahis geçer!
    const newUser = h.addMember({
      id: '30031',
      displayName: 'Yeni',
      extraRoles: ['999888777666555444'],
      approvedAt: h.getNow() - 3600 * 1000,
    });
    const newBigBet = await h.games.startGame({
      acct: formatDiscordAcct(newUser.id),
      gameId: 'yazitura',
      bet: 150,
      member: newUser,
      guild: h.guild,
    });
    assert.equal(newBigBet.ok, true);

    // C) Normal üye: eski %25 cüzdan tavanı YOK (5000 cüzdandan 1300 Pi geçer!), yalnız bakiye aşımı INSUFFICIENT_FUNDS
    const player = h.addMember({ id: '30032', displayName: 'Kerem', extraRoles: ['999888777666555444'] });
    const acct = formatDiscordAcct(player.id);

    const overBalance = await h.games.startGame({ acct, gameId: 'yazitura', bet: 9999, member: player, guild: h.guild });
    assert.equal(overBalance.ok, false);
    assert.equal(overBalance.code, 'INSUFFICIENT_FUNDS');

    const tooLow = await h.games.startGame({ acct, gameId: 'yazitura', bet: 5, member: player, guild: h.guild });
    assert.equal(tooLow.ok, false);
    assert.equal(tooLow.code, 'BET_TOO_LOW');

    const bigAllowed = await h.games.startGame({ acct, gameId: 'yazitura', bet: 1300, member: player, guild: h.guild });
    assert.equal(bigAllowed.ok, true);

    // Ardışık turlarda Tekrar Oyna düğmesi kaldırılmaz (3 tekrar kısıtı yok) ve oturum hatırlatması yok
    h.advanceMs(3000);
    const r1 = await h.games.startGame({ acct, gameId: 'yazitura', bet: 20, member: player, guild: h.guild });
    assert.equal(r1.ok, true);
    h.advanceMs(3000);
    const r2 = await h.games.startGame({ acct, gameId: 'yazitura', bet: 20, member: player, guild: h.guild });
    assert.equal(r2.ok, true);
    h.advanceMs(3000);
    const r3 = await h.games.startGame({ acct, gameId: 'yazitura', bet: 20, member: player, guild: h.guild });
    assert.equal(r3.ok, true);
    assert.equal(r3.sessionReminder, undefined);

    const card3 = buildInstantGameResultPayload({ userId: player.id, gameId: 'yazitura', res: r3, lang: 'tr' });
    assert.equal(card3.components.length, 1, 'Tekrar Oyna düğmesi 3+ ardışık turda da kalmalı');

    // Platform bütünlüğü: Discord'da Mayın aç -> Siteden hamle dene -> WRONG_PLATFORM!
    h.advanceMs(3000);
    const mn = await h.games.startGame({ acct, gameId: 'mayin', bet: 50, platform: 'discord', member: player, guild: h.guild });
    assert.equal(mn.ok, true);
    const crossSite = await h.games.performSessionAction({
      acct,
      sessionId: mn.sessionId,
      type: 'reveal',
      index: 0,
      platform: 'site',
    });
    assert.equal(crossSite.ok, false);
    assert.equal(crossSite.code, 'WRONG_PLATFORM');
    // Otomatik çöz seçeneği çalışmalı
    const resolved = await h.games.performSessionAction({
      acct,
      sessionId: mn.sessionId,
      type: 'auto_resolve',
      platform: 'site',
    });
    assert.equal(resolved.ok, true);

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 9. /sans, /ekonomi durum, REST API, SSE (lottery/duel/game), CAPABILITIES & AI PROMPT
// =========================================================================

test('9. /sans, /ekonomi durum, REST API, SSE olayları, capabilities (economy-games) ve Piyade AI yatırım reddi', async () => {
  const h = createGamesHarness();
  let server = null;
  try {
    const dev = h.addMember({ id: '30040', displayName: 'DevPatron', developer: true });
    const usr = h.addMember({ id: '30041', displayName: 'OyuncuAli' });
    const gAcct = formatGoogleAcct('m_games_user_1');

    // A) /sans komut kanalı zorlaması (bilgi her yerde, oyun yalnız komut kanalında)
    const wrongCh = makeMockInteraction({
      user: usr.user,
      member: usr,
      guild: h.guild,
      channelId: '999999999999999999',
      sub: 'yazitura',
      options: { bahis: '100', taraf: 'yazi' },
    });
    await sansCommand.execute(wrongCh, { games: h.games, skipAnimations: true });
    assert.equal(wrongCh.replies[0].payload.flags, MessageFlags.Ephemeral);
    assert.match(wrongCh.replies[0].payload.content, /komut kanalında|yalnızca/i);

    const infoAny = makeMockInteraction({
      user: usr.user,
      member: usr,
      guild: h.guild,
      channelId: '999999999999999999',
      sub: 'bilgi',
      options: { oyun: 'slot' },
    });
    await sansCommand.execute(infoAny, { games: h.games, skipAnimations: true });
    assert.equal(infoAny.replies[0].payload.flags, MessageFlags.Ephemeral);
    assert.match(infoAny.replies[0].payload.embeds[0].data.footer.text, /Sanal oyun parasıdır; gerçek değeri yoktur\./);
    assert.equal(infoAny.replies[0].payload.embeds[0].data.footer.text.includes('🔞'), false);

    // "hepsi" anahtar sözcüğü cüzdanın tamamını (5000 Pi) bahis yapar!
    const playAll = makeMockInteraction({
      user: usr.user,
      member: usr,
      guild: h.guild,
      channelId: economyConfig.COMMAND_CHANNEL_IDS[0],
      sub: 'yazitura',
      options: { bahis: 'hepsi', taraf: 'yazi' },
    });
    await sansCommand.execute(playAll, { games: h.games, skipAnimations: true });
    assert.match(playAll.replies[0].payload.embeds[0].data.footer.text, /Sanal oyun parasıdır; gerçek değeri yoktur\./);
    assert.equal(playAll.replies[0].payload.embeds[0].data.footer.text.includes('🔞'), false);

    // EN dil kontrolü
    const infoEn = makeMockInteraction({
      user: usr.user,
      member: usr,
      guild: h.guild,
      sub: 'bilgi',
      locale: 'en-US',
    });
    await sansCommand.execute(infoEn, { games: h.games, skipAnimations: true });
    assert.match(infoEn.replies[0].payload.embeds[0].data.footer.text, /Virtual game currency; no real-world value/);

    // B) /ekonomi durum şans oyunları 7g RTP tablosu ve Escrow gösterir
    const ecoStatus = makeMockInteraction({ user: dev.user, member: dev, guild: h.guild, sub: 'durum' });
    await ekonomiCommand.execute(ecoStatus, { service: h.economy, market: h.market, games: h.games });
    assert.match(ecoStatus.replies[0].payload.embeds[0].data.description, /Şans Oyunları|7g RTP/);
    assert.match(ecoStatus.replies[0].payload.embeds[0].data.description, /Escrow/);

    // C) REST API + Capabilities + SSE (lottery, duel, game)
    economyRoutes.setEconomyServiceForApi(h.economy);
    economyRoutes.setMarketServiceForApi(h.market);
    economyRoutes.setGamesServiceForApi(h.games);
    economyRoutes.resetEconomyApiState();

    const caps = await evaluateCapabilities({
      guild: h.guild,
      economy: h.economy,
      market: h.market,
      chanceGames: h.games,
    });
    assert.ok(caps.features.includes('economy-games'), 'capabilities economy-games içermeli');

    const app = createApp(() => ({ isReady: () => true, guilds: { cache: new Collection([[h.guild.id, h.guild]]) } }));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const siteHeaders = {
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': gAcct,
    };

    // site-guest reddedilmeli (403)
    const guestDeny = await httpRequest(port, {
      reqPath: '/api/economy/games',
      headers: {
        Authorization: `Bearer ${rootConfig.API_SECRET}`,
        'X-Actor-Type': 'site-guest',
        'X-Actor-Id': `g_${'a'.repeat(32)}`,
      },
    });
    assert.equal(guestDeny.status, 403);

    // GET /api/economy/games
    const catRes = await httpRequest(port, { reqPath: '/api/economy/games', headers: siteHeaders });
    assert.equal(catRes.status, 200);
    assert.equal(catRes.json.games.length, 9);
    assert.match(catRes.json.gameDisclaimer, /Sanal oyun parası/);

    // SSE bağlantısı aç ve game + lottery + duel olaylarını canlı dinle!
    let sseBuffer = '';
    const sseReq = http.request(
      { hostname: '127.0.0.1', port, path: '/api/economy/stream', method: 'GET', headers: siteHeaders },
      (res) => {
        res.on('data', (chunk) => {
          sseBuffer += chunk.toString('utf8');
        });
      }
    );
    sseReq.end();
    await new Promise((r) => setTimeout(r, 80));

    // POST /api/economy/games/yazitura/start
    const startRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/games/yazitura/start',
      headers: { ...siteHeaders, 'Idempotency-Key': 'api_gm_1' },
      body: { bet: 100, options: { choice: 'yazi' } },
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.ok, true);

    // GET /api/economy/games/rounds/:turId/proof
    const proofRes = await httpRequest(port, {
      reqPath: `/api/economy/games/rounds/${startRes.json.roundId}/proof`,
      headers: siteHeaders,
    });
    assert.equal(proofRes.status, 200);
    assert.equal(proofRes.json.verification.valid, true);

    // POST /api/economy/wheel/free
    const fwRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/wheel/free',
      headers: { ...siteHeaders, 'Idempotency-Key': 'api_fw_1' },
      body: {},
    });
    assert.equal(fwRes.status, 200);

    // POST /api/economy/lottery/tickets (yeni hesap bahis kısıtı kalktı -> 2 bilet=200 Pi -> 201!)
    const lotRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/lottery/tickets',
      headers: { ...siteHeaders, 'Idempotency-Key': 'api_lot_1' },
      body: { count: 2 },
    });
    assert.equal(lotRes.status, 201);

    // POST /api/economy/duels (site -> discord; usr önceki hepsi turunda kaybetmiş olabilir -> bakiye garantile)
    if (h.economy.store.getAccount(formatDiscordAcct(usr.id)).balance < 50n) {
      await h.economy.adminAdjustBalance({
        acct: formatDiscordAcct(usr.id),
        delta: 1000,
        adminId: dev.id,
        reason: 'TEST_REFILL',
        idempotencyKey: 't9_usr_refill',
      });
    }
    h.advanceMs(7000);
    const duelRes = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/duels',
      headers: { ...siteHeaders, 'Idempotency-Key': 'api_duel_1' },
      body: { to: formatDiscordAcct(usr.id), bet: 50 },
    });
    assert.equal(duelRes.status, 201);

    await new Promise((r) => setTimeout(r, 120));
    sseReq.destroy();

    assert.ok(sseBuffer.includes('event: game'), 'SSE akışı game olayı yayınlamalı');
    assert.ok(sseBuffer.includes('event: lottery'), 'SSE akışı lottery olayı yayınlamalı');
    assert.ok(sseBuffer.includes('event: duel'), 'SSE akışı duel olayı yayınlamalı');

    // D) Piyade AI sistem talimatında yatırım tavsiyesi reddi ve /ekonomi Developer kuralı mevcut
    const sysPrompt = fs.readFileSync(path.join(__dirname, '..', 'src', 'ai', 'prompts', 'system.tr.md'), 'utf8');
    assert.match(sysPrompt, /ASLA yatırım tavsiyesi verme/i);
    assert.match(sysPrompt, /tahmin edemem/i);
    assert.match(sysPrompt, /\/ekonomi.*Developer/i);

    // E) Tam ölçekli kriptografik RTP Monte Carlo doğrulaması (2M Slot, 1M Blackjack, 1M Çark, 500k+ diğerleri)
    const mc = runAllGamesMonteCarlo({ verbose: false, scale: 1 });
    assert.equal(mc.ok, true, `Monte Carlo RTP hedefleri sağlanmalı: ${JSON.stringify(mc.results)}`);

    // Düello teklifini iptal edip escrow'u temizle ve eco:verify 0 hata doğrula
    await h.games.respondDuel({ acct: gAcct, duelId: duelRes.json.duel.duelId, action: 'cancel' });
    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.market.sse.shutdown();
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    economyRoutes.setEconomyServiceForApi(null);
    economyRoutes.setMarketServiceForApi(null);
    economyRoutes.setGamesServiceForApi(null);
    h.cleanup();
  }
});

// Button handler modülü duman testi (lint / unused import önleme + gerçek düğme tıklama)
test('10. gam_bj ve gam_mn buton etkileşimi sahip doğrulaması ve çalışması', async () => {
  const h = createGamesHarness();
  try {
    const m1 = h.addMember({ id: '30050', displayName: 'Burak' });
    const m2 = h.addMember({ id: '30051', displayName: 'Yabancı' });
    const acct1 = formatDiscordAcct(m1.id);

    const mn = await h.games.startGame({ acct: acct1, gameId: 'mayin', bet: 100, options: { mines: 2 }, member: m1, guild: h.guild });
    assert.equal(mn.ok, true);

    // Başka üye basarsa -> NOT_YOUR_TURN ephemeral
    const wrongClick = makeMockInteraction({
      user: m2.user,
      member: m2,
      guild: h.guild,
      customId: `gam_mn:${m1.id}:${mn.sessionId}:r:0`,
    });
    await handleGamesButton(wrongClick, { games: h.games });
    assert.equal(wrongClick.replies[0].payload.flags, MessageFlags.Ephemeral);

    // Sahip güvenli kareye basar -> update döner!
    const minesArr = h.games.sessions.get(mn.sessionId).state.mines;
    const safeIdx = Array.from({ length: 16 }, (_, i) => i).find((i) => !minesArr.includes(i));
    const okClick = makeMockInteraction({
      user: m1.user,
      member: m1,
      guild: h.guild,
      customId: `gam_mn:${m1.id}:${mn.sessionId}:r:${safeIdx}`,
    });
    await handleGamesButton(okClick, { games: h.games });
    assert.equal(okClick.replies[0].type, 'update');

    // Çek düğmesi -> kazanır ve kapanır!
    const cashClick = makeMockInteraction({
      user: m1.user,
      member: m1,
      guild: h.guild,
      customId: `gam_mn:${m1.id}:${mn.sessionId}:c:0`,
    });
    await handleGamesButton(cashClick, { games: h.games });
    assert.equal(cashClick.replies[0].type, 'update');
    assert.equal(h.economy.store.escrow, 0n);
    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});
