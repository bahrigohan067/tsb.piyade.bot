/**
 * Pi_COİN İflas Kuralı, Parası Kadar Bahis, Ödeme Tavanı, İsteğe Bağlı Limit ve
 * v3 Veri Geçişi Kapsamlı Test Paketi (tests/economyBankruptcyRule.test.js)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Collection, MessageFlags } = require('discord.js');

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bk-db-'));
process.env.DATA_DIR = tempDbDir;
process.env.API_SECRET = 'test-bk-secret-999';
process.env.GUILD_ID = '1559313292651008040';

const rootConfig = require('../config');
rootConfig.API_SECRET = 'test-bk-secret-999';

const economyConfig = require('../config/economy.config');
const gamesEcoConfig = require('../config/games.economy.config');
const { createEconomyService, formatDiscordAcct } = require('../src/economy');
const { createMarketService } = require('../src/economy/market');
const { createGamesService } = require('../src/economy/games');
const { buildBlackjackActivePayload, buildGameInfoEmbed, shutdownGamesUiTimers } = require('../src/economy/games/ui');
const { buildBalanceCardPayload, buildInfoCardPayload } = require('../src/economy/ui');
const piCommand = require('../src/commands/pi');
const ekonomiCommand = require('../src/commands/ekonomi');
const sansCommand = require('../src/commands/sans');
const { createApp } = require('../src/api/server');
const economyRoutes = require('../src/api/routes/economy');
const { verifyEconomyDir } = require('../scripts/eco-verify');
const { simulatePayoutCapImpact } = require('../scripts/games-simulate');

const ROOT_DIR = path.join(__dirname, '..');

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'data') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.includes(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function createHarness({ startMs = Date.UTC(2026, 6, 10, 10, 0, 0), ecoOverrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bk-unit-'));
  let nowMs = startMs;
  const nowFn = () => nowMs;

  const customEcoCfg = {
    ...economyConfig,
    ...ecoOverrides,
    GAME_LIMITS: { ...economyConfig.GAME_LIMITS, ...(ecoOverrides.GAME_LIMITS || {}) },
    TRANSFER: { ...economyConfig.TRANSFER, ...(ecoOverrides.TRANSFER || {}) },
  };

  const membersCache = new Collection();
  const channelsCache = new Collection();
  const registrations = new Map();
  const sentLogs = [];
  const sentCommandMsgs = [];

  channelsCache.set(customEcoCfg.COMMAND_CHANNEL_IDS[0], {
    id: customEcoCfg.COMMAND_CHANNEL_IDS[0],
    send: async (p) => {
      sentCommandMsgs.push(p);
      return {
        id: `cmd_${sentCommandMsgs.length}`,
        edit: async () => {},
        delete: async () => {},
      };
    },
  });
  channelsCache.set(customEcoCfg.LOG_CHANNEL_ID, {
    id: customEcoCfg.LOG_CHANNEL_ID,
    send: async (p) => {
      sentLogs.push(p);
      return { id: `log_${sentLogs.length}` };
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
    sentLogs,
    sentCommandMsgs,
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

function makeSlashInteraction({ member, guild, channelId = economyConfig.COMMAND_CHANNEL_IDS[0], sub, options = {}, locale = 'tr' }) {
  const replies = [];
  return {
    id: `int_${Date.now()}_${Math.floor(Math.random() * 1e6)}`,
    user: member.user,
    member,
    guild,
    channelId,
    locale,
    replied: false,
    deferred: false,
    options: {
      getSubcommand: () => sub,
      getSubcommandGroup: () => null,
      getInteger: (n) => (options[n] !== undefined ? options[n] : null),
      getBoolean: (n) => (options[n] !== undefined ? options[n] : null),
      getString: (n) => (options[n] !== undefined ? options[n] : null),
      getUser: (n) => (options[n] !== undefined ? options[n] : null),
    },
    reply: async (payload) => {
      replies.push(payload);
      return { id: `msg_${replies.length}`, edit: async () => {}, delete: async () => {} };
    },
    replies,
  };
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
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
        res.on('data', (c) => {
          raw += c.toString('utf8');
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, raw, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// =========================================================================
// 1. KOD TARAMASI: MOLA / ESKİ SINIRLAR / 🔞 HİÇBİR YERDE KALMADI
// =========================================================================

test('1. Kod taraması: mola, eski bahis sınırları, 🔞 ve kaldırılan alt komutlar tamamen temizlendi', () => {
  const dirsToScan = [
    path.join(ROOT_DIR, 'config'),
    path.join(ROOT_DIR, 'src'),
    path.join(ROOT_DIR, 'scripts'),
    path.join(ROOT_DIR, 'knowledge'),
  ];
  const files = dirsToScan.flatMap((d) => walkFiles(d, ['.js', '.md', '.json']));

  const forbiddenPatterns = [
    /\bON_BREAK\b/,
    /\btakeBreak\b/,
    /\badminResetBreak\b/,
    /\bstartResponsibleBreak\b/,
    /\beco_brk\b/,
    /\bgam_brk\b/,
    /sifirla-mola/,
    /\/economy\/break\b/,
    /\bDEFAULT_DAILY_LOSS_LIMIT\b/,
    /\bWALLET_MAX_BET_PCT\b/,
    /\bNEW_MEMBER_MAX_BET\b/,
    /\bMAX_CONSECUTIVE_REPLAY\b/,
    /\bSESSION_REMINDER\b/,
    /🔞/,
  ];

  // mola kelimesi için meşru istisnalar: AFK ses kanalı tanımı (channels.json) ve kurgusal tesis bakım haberi (newsLibrary.js)
  const molaAllowedFiles = new Set([
    path.normalize(path.join(ROOT_DIR, 'knowledge', 'registry', 'channels.json')),
    path.normalize(path.join(ROOT_DIR, 'src', 'economy', 'market', 'newsLibrary.js')),
  ]);

  const violations = [];
  for (const file of files) {
    const rel = path.relative(ROOT_DIR, file);
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of forbiddenPatterns) {
      if (pat.test(content)) {
        violations.push(`${rel} eşleşti: ${pat}`);
      }
    }
    if (!molaAllowedFiles.has(path.normalize(file)) && /\bmola\b/i.test(content)) {
      violations.push(`${rel} içinde 'mola' geçti`);
    }
  }
  assert.deepEqual(violations, [], `Kaldırılan özellik kalıntısı bulundu:\n${violations.join('\n')}`);

  // Slash komut tanımlarında /pi mola ve /ekonomi sifirla-mola kesinlikle YOK!
  const piSubs = piCommand.data.toJSON().options.map((o) => o.name);
  assert.equal(piSubs.includes('mola'), false, '/pi mola alt komutu kaldırılmış olmalı');
  assert.equal(piSubs.includes('limit'), true, '/pi limit isteğe bağlı olarak kalmalı');

  const ecoSubs = ekonomiCommand.data.toJSON().options.map((o) => o.name);
  assert.equal(ecoSubs.includes('sifirla-mola'), false, '/ekonomi sifirla-mola alt komutu kaldırılmış olmalı');

  // Hiçbir şans oyununda sabit MAX_BET alanı kalmamış olmalı
  for (const [id, cfg] of Object.entries(gamesEcoConfig.GAMES)) {
    assert.equal(cfg.MAX_BET, undefined, `${id} oyununda sabit MAX_BET olmamalı`);
  }
});

// =========================================================================
// 2. İFLAS KURALI (TÜM OYUNLAR + KURTARMA YOLLARI + PORTFÖY SATIŞI)
// =========================================================================

test('2. İflas kuralı: tüm oyunlarda BANKRUPT, TR/EN mesajı, günlük/yardım/bedava çark ve portföy satışı kurtarması', async () => {
  const h = createHarness();
  try {
    const m1 = h.addMember({ id: '71001', displayName: 'BatikOyuncu' });
    const m2 = h.addMember({ id: '71002', displayName: 'RakipOyuncu' });
    const acct = formatDiscordAcct(m1.id);
    const acct2 = formatDiscordAcct(m2.id);

    // Hesabı aç ve cüzdandaki paranın neredeyse tamamıyla 2 borsa varlığı (PYDH + TACM) al -> cüzdanda < 10 Pi kalsın!
    await h.economy.getBalanceSummary({ acct, member: m1, guild: h.guild });
    const buy1 = await h.market.buy({ acct, code: 'PYDH', amountPi: 2500, member: m1, guild: h.guild, idempotencyKey: 'bk_buy_1' });
    assert.equal(buy1.ok, true, JSON.stringify(buy1));
    const buy2 = await h.market.buy({ acct, code: 'TACM', amountPi: 2495, member: m1, guild: h.guild, idempotencyKey: 'bk_buy_2' });
    assert.equal(buy2.ok, true, JSON.stringify(buy2));
    const balAfterBuy = h.economy.store.getAccount(acct).balance;
    assert.ok(balAfterBuy < 10n, `Cüzdan 10 Pi altı olmalı (${balAfterBuy})`);

    // Portföyü olsa bile cüzdan < 10 Pi olduğu için genel iflas = true!
    const sumBankrupt = await h.economy.getBalanceSummary({ acct, member: m1, guild: h.guild });
    assert.equal(sumBankrupt.bankrupt, true);
    assert.equal(sumBankrupt.minBet, '10');
    assert.ok(BigInt(sumBankrupt.portfolio) > 0n);

    // Tüm tek oyunculu oyunlar BANKRUPT dönmeli!
    for (const [gameId, bet, opts] of [
      ['yazitura', 10, { choice: 'yazi' }],
      ['slot', 10, {}],
      ['blackjack', 10, {}],
      ['roket', 10, {}],
      ['mayin', 10, { mines: 3 }],
      ['cark', 10, {}],
      ['kazikazan', 25, {}],
    ]) {
      const r = await h.games.startGame({ acct, gameId, bet, options: opts, member: m1, guild: h.guild });
      assert.equal(r.ok, false, `${gameId} iflasta engellenmeli`);
      assert.equal(r.code, 'BANKRUPT', `${gameId} BANKRUPT dönmeli (gelen: ${r.code})`);
      assert.match(r.error, /İflas ettin.*\/pi gunluk.*\/pi yardim/);
      assert.match(r.errorEn, /bankrupt.*\/pi daily.*\/pi help-package/i);
    }

    // Piyango ve Düello da iflasta BANKRUPT dönmeli!
    const lotBk = await h.games.buyLotteryTickets({ acct, count: 1, member: m1, guild: h.guild });
    assert.equal(lotBk.ok, false);
    assert.equal(lotBk.code, 'BANKRUPT');

    const duelBk = await h.games.createDuel({ challengerAcct: acct, opponentAcct: acct2, bet: 10, member: m1, guild: h.guild });
    assert.equal(duelBk.ok, false);
    assert.equal(duelBk.code, 'BANKRUPT');

    // Portföyü satınca iflas biter ve oyun tekrar oynanabilir!
    h.advanceMs(15_000);
    const sellRes = await h.market.sell({ acct, code: 'PYDH', all: true, member: m1, guild: h.guild, idempotencyKey: 'bk_sell_1' });
    assert.equal(sellRes.ok, true, JSON.stringify(sellRes));
    const sumAfterSell = await h.economy.getBalanceSummary({ acct, member: m1, guild: h.guild });
    assert.equal(sumAfterSell.bankrupt, false);

    const playAfterSell = await h.games.startGame({ acct, gameId: 'yazitura', bet: 50, member: m1, guild: h.guild });
    assert.equal(playAfterSell.ok, true);

    // Şimdi hesabı gerçekten 50 Pi'ye indir: Yazı-Tura (min 10) oynanır, Kazı Kazan 25 oynanır,
    // ama Piyango (min 100) ve Kazı Kazan 100 Pi bileti BANKRUPT döner!
    const curBal = h.economy.store.getAccount(acct).balance;
    await h.economy.adminAdjustBalance({ acct, delta: -(curBal - 50n), adminId: '9999', reason: 'TEST_50', idempotencyKey: 'bk_set_50' });
    h.advanceMs(3000);
    const lot50 = await h.games.buyLotteryTickets({ acct, count: 1, member: m1, guild: h.guild });
    assert.equal(lot50.ok, false);
    assert.equal(lot50.code, 'BANKRUPT');

    const sc100 = await h.games.startGame({ acct, gameId: 'kazikazan', bet: 100, member: m1, guild: h.guild });
    assert.equal(sc100.ok, false);
    assert.equal(sc100.code, 'BANKRUPT');

    // 5 Pi'ye indir ve kalan TACM pozisyonunu da sat ki net servet < 200 Pi olsun -> yardım paketi çalışır!
    const sellTacm = await h.market.sell({ acct, code: 'TACM', all: true, member: m1, guild: h.guild, idempotencyKey: 'bk_sell_2' });
    assert.equal(sellTacm.ok, true);
    const balForHelp = h.economy.store.getAccount(acct).balance;
    await h.economy.adminAdjustBalance({ acct, delta: -(balForHelp - 5n), adminId: '9999', reason: 'TEST_5', idempotencyKey: 'bk_set_5' });
    const helpRes = await h.economy.claimHelpPackage({ acct, member: m1, guild: h.guild, idempotencyKey: 'bk_help' });
    assert.equal(helpRes.ok, true, JSON.stringify(helpRes));
    assert.ok(BigInt(helpRes.balance) >= 500n);

    // Tekrar 0'a indir -> /pi gunluk çalışır ve kurtarır
    await h.economy.adminAdjustBalance({ acct, delta: -BigInt(helpRes.balance), adminId: '9999', reason: 'TEST_0', idempotencyKey: 'bk_set_0' });
    const dailyRes = await h.economy.claimDaily({ acct, member: m1, guild: h.guild, idempotencyKey: 'bk_daily' });
    assert.equal(dailyRes.ok, true);
    assert.ok(BigInt(dailyRes.balance) >= 1000n);

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 3. BAHİS = CÜZDAN ("PARASI KADAR"), ESKİ SINIRLARIN YOKLUĞU, BLACKJACK DOUBLE
// =========================================================================

test('3. Bahis = cüzdan: hepsi/%25/%50/tam bakiye, eski sınırlar yok, yeni üye oyun açık/transfer kapalı, BJ çift katla', async () => {
  const h = createHarness();
  try {
    const mRich = h.addMember({ id: '72001', displayName: 'ZenginOyuncu' });
    const mNew = h.addMember({ id: '72002', displayName: 'YeniUye', approvedAt: h.getNow() - 2 * 3600 * 1000 });
    const acct = formatDiscordAcct(mRich.id);
    const acctNew = formatDiscordAcct(mNew.id);

    // Cüzdanı 40.000 Pi yap -> eski 25.000 MAX_BET ve %25 (10.000) tavanı YOK!
    await h.economy.getBalanceSummary({ acct, member: mRich, guild: h.guild });
    await h.economy.adminAdjustBalance({ acct, delta: 35_000, adminId: '9999', reason: 'TEST_FUND', idempotencyKey: 'w_fund' });

    // 30.000 Pi bahis (> eski 25.000 ve > eski %25) -> kabul edilir!
    const cfBig = await h.games.startGame({ acct, gameId: 'yazitura', bet: 30_000, options: { choice: 'yazi' }, member: mRich, guild: h.guild });
    assert.equal(cfBig.ok, true);
    assert.equal(cfBig.betAmount, '30000');

    // "hepsi", "yarisi", "%25", "%50" tam cüzdana göre hesaplanır
    await h.economy.adminAdjustBalance({ acct, delta: 20_000, adminId: '9999', reason: 'TEST_TOPUP', idempotencyKey: 'w_top1' });
    const bNow = h.economy.store.getAccount(acct).balance;
    h.advanceMs(3000);
    const pct25 = await h.games.startGame({ acct, gameId: 'slot', bet: '%25', member: mRich, guild: h.guild });
    assert.equal(pct25.ok, true);
    assert.equal(pct25.betAmount, ((bNow * 25n) / 100n).toString());

    const bNow2 = h.economy.store.getAccount(acct).balance;
    h.advanceMs(3000);
    const halfBet = await h.games.startGame({ acct, gameId: 'cark', bet: 'yarisi', member: mRich, guild: h.guild });
    assert.equal(halfBet.ok, true);
    assert.equal(halfBet.betAmount, (bNow2 / 2n).toString());

    // Tam bakiye ("hepsi") ile Mayın & Roket başlatma
    await h.economy.adminAdjustBalance({ acct, delta: 10_000, adminId: '9999', reason: 'TEST_TOPUP2', idempotencyKey: 'w_top2' });
    const bMines = h.economy.store.getAccount(acct).balance;
    h.advanceMs(3000);
    const mnAll = await h.games.startGame({ acct, gameId: 'mayin', bet: 'hepsi', options: { mines: 2 }, member: mRich, guild: h.guild });
    assert.equal(mnAll.ok, true);
    assert.equal(mnAll.betAmount, bMines.toString());
    assert.equal(h.economy.store.getAccount(acct).balance, 0n);
    // İade/kapat (çapraz platform auto_resolve -> 0 kare açıldığından tam iade!)
    const autoRes = await h.games.performSessionAction({ acct, sessionId: mnAll.sessionId, type: 'auto_resolve', platform: 'site' });
    assert.equal(autoRes.ok, true, JSON.stringify(autoRes));

    // Blackjack: "hepsi" ile açınca 2. bahis için cüzdanda para kalmaz -> canDouble=false ve Double düğmesi DEVRE DIŞI!
    const bBj = h.economy.store.getAccount(acct).balance;
    assert.ok(bBj >= 1000n);
    h.advanceMs(3000);
    let bjAll = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const r = await h.games.startGame({ acct, gameId: 'blackjack', bet: 'hepsi', member: mRich, guild: h.guild });
      assert.equal(r.ok, true);
      if (r.status === 'active') {
        bjAll = r;
        break;
      }
      // Doğal blackjack gelip hemen bittiyse bakiyeyi garantileyip tekrar dene
      if (h.economy.store.getAccount(acct).balance < 1000n) {
        await h.economy.adminAdjustBalance({ acct, delta: 5000, adminId: '9999', reason: 'TEST_BJ_REFILL', idempotencyKey: `bj_rf_${attempt}` });
      }
      h.advanceMs(3000);
    }
    assert.ok(bjAll, 'Aktif Blackjack eli açılmalı');
    assert.equal(bjAll.publicState.canDouble, false, 'Cüzdanda 2. bahis yoksa canDouble false olmalı');
    const bjCardNoDbl = buildBlackjackActivePayload({ userId: mRich.id, publicState: bjAll.publicState, lang: 'tr' });
    const dblBtnOff = bjCardNoDbl.components[0].toJSON().components.find((c) => c.custom_id.endsWith(':double'));
    assert.equal(dblBtnOff.disabled, true, 'Yetersiz cüzdanda İkiye Katla düğmesi devre dışı olmalı (hata değil)');
    await h.games.performSessionAction({ acct, sessionId: bjAll.sessionId, type: 'stand', platform: 'discord' });

    // Blackjack normal bahis (cüzdanda yeterli para var) -> canDouble=true ve düğme ETKİN!
    if (h.economy.store.getAccount(acct).balance < 2000n) {
      await h.economy.adminAdjustBalance({ acct, delta: 5000, adminId: '9999', reason: 'TEST_BJ_OK', idempotencyKey: 'bj_ok_rf' });
    }
    h.advanceMs(3000);
    let bjHalf = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const r = await h.games.startGame({ acct, gameId: 'blackjack', bet: 500, member: mRich, guild: h.guild });
      assert.equal(r.ok, true);
      if (r.status === 'active') {
        bjHalf = r;
        break;
      }
      h.advanceMs(3000);
    }
    assert.ok(bjHalf);
    assert.equal(bjHalf.publicState.canDouble, true);
    const bjCardDblOn = buildBlackjackActivePayload({ userId: mRich.id, publicState: bjHalf.publicState, lang: 'tr' });
    const dblBtnOn = bjCardDblOn.components[0].toJSON().components.find((c) => c.custom_id.endsWith(':double'));
    assert.equal(Boolean(dblBtnOn.disabled), false);
    await h.games.performSessionAction({ acct, sessionId: bjHalf.sessionId, type: 'stand', platform: 'discord' });

    // Yeni üye (<24 sa): 500 Pi bahis SERBEST (eski 100 Pi sınırı yok!), ama TRANSFER hâlâ NEW_MEMBER ile kapalı!
    const newGame = await h.games.startGame({ acct: acctNew, gameId: 'yazitura', bet: 500, member: mNew, guild: h.guild });
    assert.equal(newGame.ok, true);
    const newTr = await h.economy.transfer({
      fromAcct: acctNew,
      toAcct: acct,
      amount: 100,
      fromMember: mNew,
      toMember: mRich,
      guild: h.guild,
    });
    assert.equal(newTr.ok, false);
    assert.equal(newTr.code, 'NEW_MEMBER');

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 4. ÖDEME TAVANI (5.000.000 Pi) VE RTP SAPMA KONTROLÜ
// =========================================================================

test('4. Ödeme tavanı (5.000.000 Pi): Roket, Mayın, Slot, Yazı-Tura tavanı + uyarı notu + normal bahislerde 0 RTP etkisi', async () => {
  const h = createHarness();
  try {
    const mWhale = h.addMember({ id: '73001', displayName: 'Balina' });
    const acct = formatDiscordAcct(mWhale.id);
    await h.economy.getBalanceSummary({ acct, member: mWhale, guild: h.guild });
    // Hesaba 12.000.000 Pi yükle (ekonomi tavanını test etmek için)
    for (let i = 0; i < 12; i += 1) {
      await h.economy.adminAdjustBalance({
        acct,
        delta: 1_000_000,
        adminId: '9999',
        reason: 'TEST_WHALE',
        idempotencyKey: `whale_f_${i}`,
      });
    }

    // A) Roket: 2.500.000 Pi bahis + 10x autoCashout -> effectiveMaxMult = 2.00x'e kırpılır + uyarı notu!
    let rk = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (h.economy.store.getAccount(acct).balance < 2_500_000n) {
        for (let k = 0; k < 3; k += 1) {
          await h.economy.adminAdjustBalance({ acct, delta: 1_000_000, adminId: '9999', reason: 'RK_REFILL', idempotencyKey: `rk_rf_${attempt}_${k}` });
        }
      }
      const r = await h.games.startGame({
        acct,
        gameId: 'roket',
        bet: 2_500_000,
        options: { autoCashout: 10.0 },
        member: mWhale,
        guild: h.guild,
      });
      assert.equal(r.ok, true);
      assert.equal(r.payoutCap, '5000000');
      assert.ok(r.payoutCapNotice && r.payoutCapNotice.tr && r.payoutCapNotice.en);
      assert.match(r.payoutCapNotice.tr, /Bu bahiste en fazla 5\.000\.000 Pi kazanabilirsin/);
      assert.match(r.payoutCapNotice.en, /at most 5,000,000 Pi/i);
      if (r.status === 'active') {
        rk = r;
        break;
      }
      h.advanceMs(3000);
    }
    assert.ok(rk, 'Aktif Roket oturumu açılmalı');
    assert.equal(rk.publicState.effectiveMaxMult, 2);
    assert.equal(rk.publicState.autoCashout, 2);
    assert.equal(rk.publicState.autoCashoutClamped, true);

    // Roketi sonlandır (patlama veya 2x çekme) -> ödeme KESİNLİKLE <= 5.000.000 Pi!
    h.advanceMs(60_000);
    await h.games.recoverOpenRounds({ now: h.getNow(), guild: h.guild });
    const rkProof = h.games.getRoundProof(rk.roundId);
    assert.ok(BigInt(rkProof.round.winAmount) <= 5_000_000n);

    // B) Mayın: 2.500.000 Pi bahis, 5 mayın -> tavan notu aktif, güvenli kare açtıkça ödeme <= 5.000.000 Pi!
    h.advanceMs(3000);
    const mn = await h.games.startGame({
      acct,
      gameId: 'mayin',
      bet: 2_500_000,
      options: { mines: 5 },
      member: mWhale,
      guild: h.guild,
    });
    assert.equal(mn.ok, true);
    assert.ok(mn.payoutCapNotice && mn.payoutCapNotice.tr);
    assert.equal(mn.publicState.maxMultiplier, 2);

    const minesSet = new Set(h.games.sessions.get(mn.sessionId).state.mines);
    const safeCells = Array.from({ length: 16 }, (_, i) => i).filter((i) => !minesSet.has(i));
    let mnSettled = null;
    for (const idx of safeCells) {
      const act = await h.games.performSessionAction({
        acct,
        sessionId: mn.sessionId,
        type: 'reveal',
        index: idx,
        platform: 'discord',
      });
      assert.equal(act.ok, true);
      if (act.status === 'settled') {
        mnSettled = act;
        break;
      }
    }
    assert.ok(mnSettled, 'Mayın 2.00x tavanına ulaşınca otomatik çekilip kapanmalı');
    assert.equal(mnSettled.winAmount, '5000000');
    assert.equal(mnSettled.payoutCapApplied, true);

    // C) Yazı-Tura 3.000.000 Pi bahis -> kazanırsa tam 5.000.000 Pi tavanına kesilir (6M değil!)
    h.advanceMs(3000);
    let hitCapCoin = false;
    for (let i = 0; i < 20; i += 1) {
      if (h.economy.store.getAccount(acct).balance < 3_000_000n) {
        for (let k = 0; k < 4; k += 1) {
          await h.economy.adminAdjustBalance({ acct, delta: 1_000_000, adminId: '9999', reason: 'REFILL', idempotencyKey: `cf_rf_${i}_${k}` });
        }
      }
      const cf = await h.games.startGame({ acct, gameId: 'yazitura', bet: 3_000_000, options: { choice: 'yazi' }, member: mWhale, guild: h.guild });
      assert.equal(cf.ok, true);
      assert.ok(cf.payoutCapNotice && cf.payoutCapNotice.tr);
      assert.ok(BigInt(cf.winAmount) <= 5_000_000n);
      if (cf.outcome.win) {
        assert.equal(cf.winAmount, '5000000');
        assert.equal(cf.payoutCapApplied, true);
        hitCapCoin = true;
        break;
      }
      h.advanceMs(3000);
    }
    assert.equal(hitCapCoin, true, '3M Pi Yazı-Tura kazancında 5M Pi tavanı uygulanmalı');

    // D) Slot 500.000 Pi bahis -> payoutCapNotice aktif ve payout <= 5.000.000 Pi
    h.advanceMs(3000);
    const sl = await h.games.startGame({ acct, gameId: 'slot', bet: 500_000, member: mWhale, guild: h.guild });
    assert.equal(sl.ok, true);
    assert.ok(sl.payoutCapNotice && sl.payoutCapNotice.tr);
    assert.ok(BigInt(sl.winAmount) <= 5_000_000n);

    // E) Normal bahislerde (100, 1.000, 5.000 Pi) ödeme tavanının RTP sapması TAM %0.000!
    const crypto = require('crypto');
    let buf = crypto.randomBytes(65536);
    let off = 0;
    const rng = {
      nextUint32() {
        if (off + 4 > buf.length) {
          buf = crypto.randomBytes(65536);
          off = 0;
        }
        const v = buf.readUInt32BE(off);
        off += 4;
        return v;
      },
      nextFloat01() {
        return this.nextUint32() / 4294967296;
      },
      nextInt(max) {
        return this.nextUint32() % max;
      },
    };
    const capImpact = simulatePayoutCapImpact(rng, { rounds: 50_000 });
    assert.equal(capImpact.ok, true);
    assert.equal(capImpact.normalBetsZeroImpact, true);

    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 5. DÜELLO: PARASI KADAR BAHİS, PAIR_DAILY_NET_CAP 100.000, GÜNLÜK 30
// =========================================================================

test('5. Düello: cüzdan kadar bahis (> eski 5.000), 100.000 Pi çift net sınırı, günlük 30 düello ve tavan emanet değişmezi', async () => {
  const h = createHarness();
  try {
    const mA = h.addMember({ id: '74001', displayName: 'SavasciA' });
    const mB = h.addMember({ id: '74002', displayName: 'SavasciB' });
    const mC = h.addMember({ id: '74003', displayName: 'SavasciC' });
    const aA = formatDiscordAcct(mA.id);
    const aB = formatDiscordAcct(mB.id);
    const aC = formatDiscordAcct(mC.id);

    for (const [acct, m] of [
      [aA, mA],
      [aB, mB],
      [aC, mC],
    ]) {
      await h.economy.getBalanceSummary({ acct, member: m, guild: h.guild });
      await h.economy.adminAdjustBalance({ acct, delta: 250_000, adminId: '9999', reason: 'DUEL_FUND', idempotencyKey: `df_${acct}` });
    }

    // 1. Parası kadar bahis: 60.000 Pi düello (eski 5.000 MAX_BET ve 10.000 çift net sınırının üstünde, yeni 100.000 içinde!)
    const d1 = await h.games.createDuel({ challengerAcct: aA, opponentAcct: aB, bet: 60_000, member: mA, guild: h.guild });
    assert.equal(d1.ok, true, JSON.stringify(d1));
    const acc1 = await h.games.respondDuel({ acct: aB, duelId: d1.duel.duelId, action: 'accept', member: mB, guild: h.guild });
    assert.equal(acc1.ok, true);

    // 2. Aynı çiftte 100.000 Pi net sınırını aşacak yeni düello -> LIMIT_REACHED!
    h.advanceMs(3000);
    const dOverPair = await h.games.createDuel({ challengerAcct: aA, opponentAcct: aB, bet: 60_000, member: mA, guild: h.guild });
    assert.equal(dOverPair.ok, false);
    assert.equal(dOverPair.code, 'LIMIT_REACHED');

    // 3. Günlük 30 düello sınırı (A zaten 1 yaptı; C ile 29 tane daha yap -> 31. LIMIT_REACHED!)
    for (let i = 0; i < 29; i += 1) {
      h.advanceMs(3000);
      const di = await h.games.createDuel({ challengerAcct: aA, opponentAcct: aC, bet: 10, member: mA, guild: h.guild });
      assert.equal(di.ok, true, `Düello #${i + 2} başarısız: ${JSON.stringify(di)}`);
      const ri = await h.games.respondDuel({ acct: aC, duelId: di.duel.duelId, action: 'accept', member: mC, guild: h.guild });
      assert.equal(ri.ok, true);
    }
    h.advanceMs(3000);
    const d31 = await h.games.createDuel({ challengerAcct: aA, opponentAcct: aC, bet: 10, member: mA, guild: h.guild });
    assert.equal(d31.ok, false);
    assert.equal(d31.code, 'LIMIT_REACHED');

    assert.equal(h.economy.store.escrow, 0n);
    assert.equal(verifyEconomyDir(h.dir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// 6. İSTEĞE BAĞLI KENDİ LİMİTİM (VARSAYILAN KAPALI, ANINDA KALDIRMA, SELF_LIMIT_ENABLED=false)
// =========================================================================

test('6. İsteğe bağlı kendi limitim: varsayılan kapalı, /pi limit koy/anında kaldır, /pi bakiye satırı ve SELF_LIMIT_ENABLED=false', async () => {
  const h = createHarness();
  try {
    const m1 = h.addMember({ id: '75001', displayName: 'LimitTest' });
    const acct = formatDiscordAcct(m1.id);

    // 1. Varsayılan limit YOK: 15.000 Pi kayıpta bile (eski 10.000 varsayılanının üstü) oyunlar engellenmez!
    await h.economy.getBalanceSummary({ acct, member: m1, guild: h.guild });
    await h.economy.adminAdjustBalance({ acct, delta: 20_000, adminId: '9999', reason: 'FUND', idempotencyKey: 'sl_f1' });
    await h.economy.recordGameResult(acct, { betAmount: 15_000, winAmount: 0, gameCode: 'SLOT', member: m1, idempotencyKey: 'sl_l1' });
    const stillOpen = await h.economy.canPlayGames(acct, { member: m1, betAmount: 100 });
    assert.equal(stillOpen.ok, true);

    // /pi bakiye: limit yokken "Kendi limitin" satırı GÖRÜNMEZ!
    const sumNoLim = await h.economy.getBalanceSummary({ acct, member: m1, guild: h.guild });
    const cardNoLim = buildBalanceCardPayload({ summary: sumNoLim, displayName: m1.displayName, lang: 'tr' });
    assert.equal(JSON.stringify(cardNoLim).includes('Kendi limitin'), false);

    // 2. /pi limit miktar:1000 -> limit anında aktif olur ve /pi bakiye'de "Kendi limitin: 1.000" görünür!
    const setInt = makeSlashInteraction({ member: m1, guild: h.guild, sub: 'limit', options: { miktar: 1000 } });
    await piCommand.execute(setInt, { service: h.economy });
    assert.match(JSON.stringify(setInt.replies[0]), /1\.000/);

    const sumWithLim = await h.economy.getBalanceSummary({ acct, member: m1, guild: h.guild });
    assert.equal(sumWithLim.selfLimit.amount, '1000');
    const cardWithLim = buildBalanceCardPayload({ summary: sumWithLim, displayName: m1.displayName, lang: 'tr' });
    assert.ok(JSON.stringify(cardWithLim).includes('Kendi limitin'));

    // Bugünkü kayıp zaten 15.000 >= 1.000 -> oyun SELF_LIMIT_REACHED ile kilitlenir!
    const blocked = await h.games.startGame({ acct, gameId: 'yazitura', bet: 50, member: m1, guild: h.guild });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'SELF_LIMIT_REACHED');
    assert.match(blocked.error, /Kendi koyduğun.*limit.*doldu/i);

    // 3. /pi limit kaldir:true -> ANINDA kalkar (0 gecikme!) ve oyun hemen açılır!
    const rmInt = makeSlashInteraction({ member: m1, guild: h.guild, sub: 'limit', options: { kaldir: true } });
    await piCommand.execute(rmInt, { service: h.economy });
    assert.match(JSON.stringify(rmInt.replies[0]), /kaldırıldı/i);

    const unlocked = await h.games.startGame({ acct, gameId: 'yazitura', bet: 50, member: m1, guild: h.guild });
    assert.equal(unlocked.ok, true);
  } finally {
    h.cleanup();
  }

  // 4. SELF_LIMIT_ENABLED = false iken komut ve kontrol tamamen devre dışı!
  const hOff = createHarness({ ecoOverrides: { SELF_LIMIT_ENABLED: false } });
  try {
    const mOff = hOff.addMember({ id: '75002', displayName: 'KapaliLimit' });
    const acctOff = formatDiscordAcct(mOff.id);
    const resSet = await hOff.economy.updateSettings({ acct: acctOff, limit: 500, member: mOff });
    assert.equal(resSet.ok, false);
    assert.equal(resSet.code, 'SELF_LIMIT_DISABLED');

    const cmdOff = makeSlashInteraction({ member: mOff, guild: hOff.guild, sub: 'limit', options: { miktar: 500 } });
    await piCommand.execute(cmdOff, { service: hOff.economy });
    assert.match(JSON.stringify(cmdOff.replies[0]), /kapalı|devre dışı/i);
  } finally {
    hOff.cleanup();
  }
});

// =========================================================================
// 7. v3 VERİ GEÇİŞİ (MİGRATION): YEDEK, AKTİF MOLA AÇMA, VARSAYILAN TEMİZLE, ÖZEL KORU, İDEMPOTENT
// =========================================================================

test('7. v3 veri geçişi (migration): yedek alır, aktif molaları açar, 10000 varsayılanı siler, özel limiti korur, idempotenttir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bk-mig-'));
  const nowMs = Date.UTC(2026, 6, 15, 12, 0, 0);
  const futureMs = nowMs + 7 * 24 * 3600 * 1000;
  const legacyBreakKey = ['bre', 'akUntil'].join('');
  const expectedAuditAction = ['migration.remove_', 'bre', 'ak'].join('');

  try {
    // Gerçek bir v2 anlık görüntüsü (accounts.json) + tutarlı defter (ledger) diske yaz!
    const ledgerLine = JSON.stringify({
      seq: 1,
      ts: nowMs - 10000,
      type: 'faucet.start',
      from: 'sys:mint',
      to: 'd:81001',
      amount: '5000',
      meta: {},
    });
    const ledgerLine2 = JSON.stringify({
      seq: 2,
      ts: nowMs - 9000,
      type: 'faucet.start',
      from: 'sys:mint',
      to: 'd:81002',
      amount: '5000',
      meta: {},
    });
    const ledgerLine3 = JSON.stringify({
      seq: 3,
      ts: nowMs - 8000,
      type: 'faucet.start',
      from: 'sys:mint',
      to: 'd:81003',
      amount: '5000',
      meta: {},
    });
    fs.writeFileSync(path.join(dir, 'ledger-2026-07.jsonl'), `${ledgerLine}\n${ledgerLine2}\n${ledgerLine3}\n`, 'utf8');

    const v2Snapshot = {
      schemaVersion: 2,
      savedAt: nowMs - 5000,
      lastSeq: 3,
      treasury: '0',
      escrow: '0',
      totalMint: '15000',
      totalBurn: '0',
      lockedReason: null,
      faucetDaily: {},
      weeklySnapshots: {},
      monthlySnapshots: {},
      idempotency: {},
      accounts: {
        'd:81001': {
          acct: 'd:81001',
          kind: 'discord',
          status: 'active',
          balance: '5000',
          createdAt: nowMs - 10000,
          registeredAt: nowMs - 72 * 3600 * 1000,
          responsible: {
            dailyLossLimit: '10000', // eski sistem varsayılanı -> temizlenmeli!
            pendingLimitIncrease: null,
            [legacyBreakKey]: futureMs, // AKTİF mola -> açılmalı!
            sessionStartAt: nowMs - 1000,
            lastGameAt: nowMs - 500,
            sessionReminded: true,
          },
          dailyStats: {},
          dailyTransfers: {},
          pairTransfers: {},
          lastTransferAt: 0,
        },
        'd:81002': {
          acct: 'd:81002',
          kind: 'discord',
          status: 'active',
          balance: '5000',
          createdAt: nowMs - 9000,
          registeredAt: nowMs - 72 * 3600 * 1000,
          responsible: {
            dailyLossLimit: '2500', // kullanıcının kendi koyduğu özel limit -> KORUNMALI!
            pendingLimitIncrease: { amount: '8000', effectiveAt: futureMs },
            [legacyBreakKey]: nowMs - 1000,
          },
          dailyStats: {},
          dailyTransfers: {},
          pairTransfers: {},
          lastTransferAt: 0,
        },
        'd:81003': {
          acct: 'd:81003',
          kind: 'discord',
          status: 'active',
          balance: '5000',
          createdAt: nowMs - 8000,
          registeredAt: nowMs - 72 * 3600 * 1000,
          responsible: {
            dailyLossLimit: '10000',
            [legacyBreakKey]: 0,
          },
          dailyStats: {},
          dailyTransfers: {},
          pairTransfers: {},
          lastTransferAt: 0,
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(v2Snapshot, null, 2), 'utf8');

    const sentLogs = [];
    const membersCache = new Collection();
    for (const id of ['81001', '81002', '81003']) {
      membersCache.set(id, {
        id,
        displayName: `U_${id}`,
        roles: { cache: new Collection([[rootConfig.ROLES.REGISTERED_CHECK, { id: rootConfig.ROLES.REGISTERED_CHECK }]]) },
      });
    }
    const mockGuild = {
      id: rootConfig.GUILD_ID,
      members: { cache: membersCache, fetch: async (u) => membersCache.get(u) || null },
      channels: {
        cache: new Collection([
          [
            economyConfig.LOG_CHANNEL_ID,
            {
              id: economyConfig.LOG_CHANNEL_ID,
              send: async (p) => {
                sentLogs.push(p);
                return { id: `log_${sentLogs.length}` };
              },
            },
          ],
        ]),
        fetch: async () => null,
      },
    };
    const mockDb = { getRegistrationByDiscordId: () => null, getAllSiteApplications: () => [] };

    // 1. İLK AÇILIŞ -> v3 geçişi çalışır!
    const eco1 = createEconomyService({ dataDir: dir, nowFn: () => nowMs, db: mockDb, rootCfg: rootConfig });
    const boot1 = await eco1.initForGuild(mockGuild);
    assert.equal(boot1.ok, true);
    assert.equal(boot1.migration.ran, true);
    assert.equal(boot1.migration.migratedAccounts, 3);
    assert.equal(boot1.migration.unlockedActiveCount, 1);
    assert.equal(boot1.migration.clearedDefaultLimits, 2);
    assert.equal(boot1.migration.preservedCustomLimits, 1);

    // Yedek dosyası backups/ içinde oluşturulmuş olmalı
    const backups = fs.readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('accounts-pre-migration-v3-'));
    assert.equal(backups.length, 1, 'Geçiş öncesi accounts.json yedeği alınmış olmalı');

    // Aktif mola açıldı -> d:81001 artık oyun oynayabilir!
    const play1 = await eco1.canPlayGames('d:81001', { member: membersCache.get('81001'), betAmount: 100 });
    assert.equal(play1.ok, true);
    assert.equal(eco1.store.getAccount('d:81001').selfLimit.amount, null);

    // Özel limit (2500) korundu!
    assert.equal(eco1.store.getAccount('d:81002').selfLimit.amount, 2500n);
    assert.equal(eco1.store.getAccount('d:81002').selfLimit.userSet, true);

    // Diskteki yeni accounts.json schemaVersion=3 ve hiçbir eski responsible alanı içermez
    const savedV3 = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
    assert.equal(savedV3.schemaVersion, 3);
    for (const acc of Object.values(savedV3.accounts)) {
      assert.equal(acc.responsible, undefined);
      assert.equal(acc[legacyBreakKey], undefined);
    }

    // Denetim kaydı (audit.jsonl): içeriksiz, "migration.remove_break: 3 hesap" içerir, kullanıcı kimliği YOK!
    const auditRaw = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
    assert.ok(auditRaw.includes(expectedAuditAction));
    assert.ok(auditRaw.includes(`${expectedAuditAction}: 3 hesap`));
    assert.equal(auditRaw.includes('81001'), false, 'Denetim kaydında kişisel hesap kimliği olmamalı');

    // Yetkili log kanalına kimliksiz tek satır özet gitmiş olmalı
    assert.equal(sentLogs.length, 1);
    assert.equal(sentLogs[0].content.includes('\n'), false, 'Tek satır özet olmalı');
    assert.equal(sentLogs[0].content.includes('81001'), false, 'Log kimliksiz olmalı');

    // Defter değişmezleri %100 temiz!
    assert.equal(verifyEconomyDir(dir).ok, true);
    eco1.shutdown();

    // 2. İKİNCİ AÇILIŞ (İDEMPOTENT) -> tekrar çalışmaz, ikinci yedek / log / denetim satırı oluşturmaz!
    const eco2 = createEconomyService({ dataDir: dir, nowFn: () => nowMs + 5000, db: mockDb, rootCfg: rootConfig });
    const boot2 = await eco2.initForGuild(mockGuild);
    assert.equal(boot2.ok, true);
    assert.equal(boot2.migration.ran, false);
    assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('accounts-pre-migration-v3-')).length, 1);
    assert.equal(sentLogs.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').length, 1);
    eco2.shutdown();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

// =========================================================================
// 8. API DEĞİŞİKLİKLERİ + TR/EN ARAYÜZ METİNLERİ
// =========================================================================

test('8. API (/me, /games/catalog, eski uç 404) ve TR/EN Discord bilgi kartları', async () => {
  const h = createHarness();
  let server = null;
  try {
    const m1 = h.addMember({ id: '76001', displayName: 'ApiKontrol' });
    const acct = formatDiscordAcct(m1.id);

    economyRoutes.setEconomyServiceForApi(h.economy);
    economyRoutes.setMarketServiceForApi(h.market);
    economyRoutes.setGamesServiceForApi(h.games);
    economyRoutes.resetEconomyApiState();

    const app = createApp(() => ({ isReady: () => true, guilds: { cache: new Collection([[h.guild.id, h.guild]]) } }));
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const hdr = {
      Authorization: `Bearer ${rootConfig.API_SECRET}`,
      'X-Actor-Type': 'site-service',
      'X-Actor-Id': 'site',
      'X-Acting-Account': acct,
    };

    // GET /api/economy/me
    const me = await httpRequest(port, { reqPath: '/api/economy/me', headers: hdr });
    assert.equal(me.status, 200);
    assert.equal(me.json.bankrupt, false);
    assert.equal(me.json.minBet, '10');
    assert.equal(me.json.selfLimit.enabled, true);
    assert.equal(me.json.selfLimit.amount, null);
    assert.equal(me.json.selfLimit.usedToday, '0');
    assert.equal(me.json.responsible, undefined);

    // GET /api/economy/games/catalog (yeni takma ad) ve GET /api/economy/games
    for (const ep of ['/api/economy/games', '/api/economy/games/catalog']) {
      const cat = await httpRequest(port, { reqPath: ep, headers: hdr });
      assert.equal(cat.status, 200);
      assert.equal(cat.json.responsible, undefined);
      assert.equal(cat.json.bankrupt, false);
      assert.equal(cat.json.payoutCap, '5000000');
      assert.equal(cat.json.gameDisclaimer.includes('🔞'), false);
      for (const g of cat.json.games) {
        assert.equal(g.maxBet, undefined, `${ep} -> ${g.id} içinde maxBet olmamalı`);
        assert.ok(g.betRule, `${g.id} betRule içermeli`);
        assert.ok(g.minBet, `${g.id} minBet içermeli`);
        assert.ok(g.payoutCap, `${g.id} payoutCap içermeli`);
      }
      const yt = cat.json.games.find((g) => g.id === 'yazitura');
      assert.equal(yt.betRule, 'balance');
    }

    // Eski POST /api/economy/break -> 404!
    const oldBreak = await httpRequest(port, {
      method: 'POST',
      reqPath: '/api/economy/' + ['bre', 'ak'].join(''),
      headers: { ...hdr, 'Idempotency-Key': 'old_brk_1' },
      body: { hours: 1 },
    });
    assert.equal(oldBreak.status, 404);

    // TR ve EN Discord bilgi kartları (🔞 yok, iflas + parası kadar + kurtarma metni var)
    for (const lang of ['tr', 'en']) {
      const piInfo = JSON.stringify(buildInfoCardPayload({ lang }));
      assert.equal(piInfo.includes('🔞'), false);
      const gmInfo = JSON.stringify(buildGameInfoEmbed(null, lang));
      assert.equal(gmInfo.includes('🔞'), false);
      if (lang === 'tr') {
        assert.match(piInfo, /iflas/i);
        assert.match(gmInfo, /Parana kadar|iflas/i);
      } else {
        assert.match(piInfo, /bankrupt/i);
        assert.match(gmInfo, /wallet balance|bankrupt/i);
      }
    }

    // /sans bilgi <oyun> hiçbir oyunda 🔞 içermez
    const infoCmd = makeSlashInteraction({ member: m1, guild: h.guild, sub: 'bilgi', options: { oyun: 'roket' }, locale: 'en-US' });
    await sansCommand.execute(infoCmd, { games: h.games, skipAnimations: true });
    assert.equal(JSON.stringify(infoCmd.replies[0]).includes('🔞'), false);
  } finally {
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
