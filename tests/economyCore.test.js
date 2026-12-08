/**
 * Pi_COİN Ekonomi Çekirdeği Kapsamlı Test Paketi (tests/economyCore.test.js)
 *
 * Sahte saat, geçici disk klasörü, sahte Discord ve gerçek HTTP Express sunucusuyla
 * ekonomi çekirdeğinin tüm değişmezlerini, kurallarını, komutlarını ve API uçlarını doğrular.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Collection, MessageFlags } = require('discord.js');

const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-eco-db-'));
process.env.DATA_DIR = tempDbDir;
process.env.API_SECRET = 'test-eco-api-secret-999';
process.env.GUILD_ID = '1559313292651008040';

const rootConfig = require('../config');
rootConfig.API_SECRET = 'test-eco-api-secret-999';

const economyConfig = require('../config/economy.config');
const money = require('../src/economy/money');
const { createEconomyService, formatDiscordAcct, formatGoogleAcct } = require('../src/economy');
const { EconomyFileStore } = require('../src/economy/store/fileStore');
const { getFactsCount, loadFacts } = require('../src/economy/facts');
const { handleEconomyButton, getDisclaimer } = require('../src/economy/ui');
const piCommand = require('../src/commands/pi');
const ekonomiCommand = require('../src/commands/ekonomi');
const { createApp } = require('../src/api/server');
const economyRoutes = require('../src/api/routes/economy');
const { verifyEconomyDir } = require('../scripts/eco-verify');
const { runCoreSimulation } = require('../scripts/eco-simulate-core');

/**
 * İzole sahte Discord + sahte saat + izole dosya depolu test ortamı kurar.
 */
function createTestHarness({ startMs = Date.UTC(2026, 4, 10, 10, 0, 0), cfgOverrides = {} } = {}) {
  const ecoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-eco-unit-'));
  let nowMs = startMs;
  const nowFn = () => nowMs;

  const customCfg = {
    ...economyConfig,
    ...cfgOverrides,
    TRANSFER: { ...economyConfig.TRANSFER, ...(cfgOverrides.TRANSFER || {}) },
    RESPONSIBLE: { ...economyConfig.RESPONSIBLE, ...(cfgOverrides.RESPONSIBLE || {}) },
    HELP_PACKAGE: { ...economyConfig.HELP_PACKAGE, ...(cfgOverrides.HELP_PACKAGE || {}) },
    LEADERBOARD: { ...economyConfig.LEADERBOARD, ...(cfgOverrides.LEADERBOARD || {}) },
    STORAGE: { ...economyConfig.STORAGE, ...(cfgOverrides.STORAGE || {}) },
  };

  const membersCache = new Collection();
  const channelsCache = new Collection();
  const registrations = new Map();
  const sentLogs = [];

  const logChannel = {
    id: customCfg.LOG_CHANNEL_ID,
    send: async (payload) => {
      sentLogs.push(payload);
      return { id: `log_${sentLogs.length}` };
    },
  };
  channelsCache.set(logChannel.id, logChannel);

  function addMember({
    id,
    displayName = `User_${id}`,
    registered = true,
    suspended = false,
    banned = false,
    staff = false,
    developer = false,
    yonetmen = false,
    extraRoles = [],
    approvedAt = startMs - 72 * 3600 * 1000,
  }) {
    const roleIds = [...extraRoles];
    if (registered) roleIds.push(rootConfig.ROLES.REGISTERED_CHECK);
    if (suspended) roleIds.push(rootConfig.ROLES.SUSPENDED);
    if (banned) roleIds.push(rootConfig.ROLES.BANNED);
    if (staff) roleIds.push(rootConfig.ROLES.STAFF_GENERAL);
    if (developer) roleIds.push(rootConfig.ROLES.DEVELOPER);
    if (yonetmen) roleIds.push(rootConfig.ROLES.TRYOUT_STAFF);

    const roleMap = new Collection(roleIds.map((r) => [String(r), { id: String(r) }]));
    const member = {
      id: String(id),
      displayName,
      joinedTimestamp: approvedAt,
      user: {
        id: String(id),
        username: displayName.toLowerCase(),
        globalName: displayName,
        bot: false,
        displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}/test.png`,
      },
      roles: { cache: roleMap },
      permissions: { has: () => false },
    };
    membersCache.set(String(id), member);
    if (registered) {
      registrations.set(String(id), { discordId: String(id), displayName, approvedAt });
    }
    return member;
  }

  const guild = {
    id: rootConfig.GUILD_ID,
    members: {
      cache: membersCache,
      fetch: async (uid) => membersCache.get(String(uid)) || null,
    },
    channels: {
      cache: channelsCache,
      fetch: async (cid) => channelsCache.get(String(cid)) || null,
    },
  };

  const mockDb = {
    getRegistrationByDiscordId: (uid) => registrations.get(String(uid)) || null,
    getAllSiteApplications: () => [],
  };

  const service = createEconomyService({
    dataDir: ecoDir,
    nowFn,
    config: customCfg,
    db: mockDb,
  });
  service.init();
  service._guild = guild;

  return {
    ecoDir,
    service,
    guild,
    mockDb,
    sentLogs,
    addMember,
    getNow: () => nowMs,
    setNow: (ms) => {
      nowMs = ms;
    },
    advanceMs: (delta) => {
      nowMs += delta;
    },
    cleanup: () => {
      service.shutdown();
      try {
        fs.rmSync(ecoDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

/**
 * Sahte slash komut etkileşimi üretir.
 */
function makeSlashInteraction({
  member,
  guild,
  channelId = economyConfig.COMMAND_CHANNEL_IDS[0],
  subcommand,
  options = {},
  locale = 'tr',
  id = `int_${Math.random().toString(36).slice(2, 10)}`,
}) {
  const replies = [];
  return {
    id,
    channelId,
    locale,
    guild,
    member,
    user: member.user,
    replies,
    options: {
      getSubcommand: () => subcommand,
      getBoolean: (k) => (k in options ? options[k] : null),
      getInteger: (k) => (k in options ? options[k] : null),
      getString: (k) => (k in options ? options[k] : null),
      getUser: (k) => (k in options ? options[k] : null),
    },
    reply: async (payload) => {
      replies.push(payload);
      return payload;
    },
  };
}

function makeButtonInteraction({ member, guild, customId, locale = 'tr', id = `btn_${Math.random().toString(36).slice(2, 10)}` }) {
  const updates = [];
  const replies = [];
  return {
    id,
    customId,
    locale,
    guild,
    member,
    user: member.user,
    updates,
    replies,
    update: async (payload) => {
      updates.push(payload);
      return payload;
    },
    reply: async (payload) => {
      replies.push(payload);
      return payload;
    },
  };
}

/**
 * Gerçek HTTP isteği atan hafif yardımcı (fetch yerine sıfır dış bağımlılık).
 */
function httpRequest(port, { method = 'GET', path: reqPath, headers = {}, body = null }) {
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
// TEST 1: BigInt Tam Sayı Aritmetiği, Aşağı Yuvarlama ve 10 Bilgi Kartı
// =========================================================================
test('1. Tam sayı/BigInt aritmetiği, aşağı yuvarlama, güvenli aralık üstü sayılar ve 10 bilgi kartı', () => {
  // Ondalıklı, NaN, bilimsel gösterim kesinlikle reddedilir
  assert.equal(money.parseAmount(10.5), null);
  assert.equal(money.parseAmount('10.5'), null);
  assert.equal(money.parseAmount('1e5'), null);
  assert.equal(money.parseAmount(NaN), null);
  assert.equal(money.parseAmount(Infinity), null);
  assert.equal(money.parseAmount(0), null);
  assert.equal(money.parseAmount(0, { allowZero: true }), 0n);

  // Number.MAX_SAFE_INTEGER ötesinde BigInt hassasiyeti
  const huge = '9007199254740993123456789';
  const parsedHuge = money.parseAmount(huge);
  assert.equal(parsedHuge.toString(), huge);
  assert.equal(money.floorMulDiv(parsedHuge, 5, 100), (parsedHuge * 5n) / 100n);

  // Aşağı yuvarlama + min ücret kuralı
  assert.equal(money.calculateTransferFee(10n, 5, 1), 1n); // floor(0.5) = 0 -> min 1
  assert.equal(money.calculateTransferFee(19n, 5, 1), 1n); // floor(0.95) = 0 -> min 1
  assert.equal(money.calculateTransferFee(39n, 5, 1), 1n); // floor(1.95) = 1
  assert.equal(money.calculateTransferFee(99n, 5, 1), 4n); // floor(4.95) = 4
  assert.equal(money.calculateTransferFee(100n, 5, 1), 5n);

  // İşaretli TR/EN biçimlendirme
  assert.equal(money.formatSignedPi(1250n, 'tr'), '🟢 +1.250');
  assert.equal(money.formatSignedPi(-300n, 'tr'), '🔴 −300');
  assert.equal(money.formatSignedPi(0n, 'tr'), '⚪ 0');
  assert.equal(money.formatSignedPi(1250n, 'en'), '🟢 +1,250');

  // Bilgi kartları: tam 10 onaylı kart, TR & EN ve nadirlik alanı
  const facts = loadFacts();
  assert.equal(getFactsCount(), 10);
  assert.equal(facts.length, 10);
  assert.ok(facts.every((f) => f.id && f.rarity && f.tr && f.en));
  assert.ok(facts[0].tr.includes('Piyade COİN'));
  assert.ok(facts[1].tr.includes('ER:LC Piyadeleri'));
});

// =========================================================================
// TEST 2: Değişmez Defter, Negatif Bakiye İmkânsızlığı, Çökme & .bak Toparlama
// =========================================================================
test('2. Defter değişmezleri, negatif bakiye engeli, serbest metin engeli, çökme sonrası replay, .bak toparlama ve yazma kilidi', async () => {
  const h = createTestHarness();
  try {
    const u1 = h.addMember({ id: '1001', displayName: 'Ali' });
    const u2 = h.addMember({ id: '1002', displayName: 'Veli' });

    // Tembel açılış ve başlangıç bakiyesi (5000)
    const sum1 = await h.service.getBalanceSummary({ acct: 'd:1001', member: u1 });
    assert.equal(sum1.wallet, '5000');

    // İzinsiz mint/burn türü kesinlikle reddedilir
    await assert.rejects(
      () =>
        h.service.store.appendLedger({
          type: 'transfer',
          from: economyConfig.SYSTEM_ACCOUNTS.MINT,
          to: 'd:1001',
          amount: 100n,
        }),
      /UNAUTHORIZED_MINT_TYPE/
    );

    // Negatif bakiye imkânsız
    await assert.rejects(
      () =>
        h.service.store.appendLedger({
          type: 'transfer',
          from: 'd:1001',
          to: 'd:1002',
          amount: 999999n,
        }),
      /INSUFFICIENT_FUNDS/
    );

    // Defterde kullanıcı serbest metni filtrelenir (meta'ya sızmaz)
    const [entry] = await h.service.store.appendLedger({
      type: 'transfer',
      from: 'd:1001',
      to: 'd:1002',
      amount: 100n,
      meta: { txId: 'tx_safe123', message: 'KULLANICI SERBEST METNI', code: 'bosluklu metin red' },
    });
    assert.equal(entry.meta.txId, 'tx_safe123');
    assert.equal(entry.meta.message, undefined);
    assert.equal(entry.meta.code, undefined);

    // Önce geçerli snapshot yaz (.bak için ikinci snapshot)
    h.service.store.snapshot(true);
    await h.service.claimDaily({ acct: 'd:1001', member: u1, idempotencyKey: 'daily_crash_test_1' });
    // Snapshot'ı YAZMADAN çökme simülasyonu!
    const expectedBal = h.service.store.getAccount('d:1001').balance;
    const expectedSeq = h.service.store.lastSeq;

    // Yeni örnek diskten yükler ve görüntü sonrası satırları yeniden oynatır
    const recovered = createEconomyService({
      dataDir: h.ecoDir,
      nowFn: h.getNow,
      db: h.mockDb,
    });
    const boot = recovered.init();
    assert.equal(boot.ok, true);
    assert.equal(boot.replayedCount >= 1, true);
    assert.equal(recovered.store.lastSeq, expectedSeq);
    assert.equal(recovered.store.getAccount('d:1001').balance, expectedBal);

    // Çökme öncesi idempotency anahtarı yeniden oynatmadan sonra da tekrar çalışmaz!
    const retryAfterCrash = await recovered.claimDaily({
      acct: 'd:1001',
      member: u1,
      idempotencyKey: 'daily_crash_test_1',
    });
    assert.equal(retryAfterCrash.ok, true);
    assert.equal(retryAfterCrash.idempotent, true);
    assert.equal(recovered.store.getAccount('d:1001').balance, expectedBal);

    // .bak yedeğinden bozuk accounts.json toparlama
    recovered.store.snapshot(true);
    recovered.store.snapshot(true); // .bak kesin oluşsun
    fs.writeFileSync(path.join(h.ecoDir, 'accounts.json'), '{BOZUK JSON!!!', 'utf8');
    const bakRecovered = createEconomyService({
      dataDir: h.ecoDir,
      nowFn: h.getNow,
      db: h.mockDb,
    });
    const bakBoot = bakRecovered.init();
    assert.equal(bakBoot.ok, true);
    assert.equal(bakBoot.recoveredFromBak, true);
    assert.equal(bakRecovered.store.getAccount('d:1001').balance, expectedBal);

    // eco:verify tam doğrulama
    const verifyOk = verifyEconomyDir(h.ecoDir);
    assert.equal(verifyOk.ok, true);
    assert.equal(verifyOk.snapshotMismatches, 0);

    // Değişmez ihlali (elle kurcalanan bakiye) -> YAZMA KİLİDİ + okuma çalışmaya devam eder + yetkili log
    const rawSnap = JSON.parse(fs.readFileSync(path.join(h.ecoDir, 'accounts.json'), 'utf8'));
    rawSnap.accounts['d:1001'].balance = '999999999';
    fs.writeFileSync(path.join(h.ecoDir, 'accounts.json'), JSON.stringify(rawSnap), 'utf8');

    const tampered = createEconomyService({
      dataDir: h.ecoDir,
      nowFn: h.getNow,
      db: h.mockDb,
    });
    const tBoot = await tampered.initForGuild(h.guild);
    assert.equal(tBoot.ok, false);
    assert.equal(tBoot.writeLocked, true);
    assert.ok(h.sentLogs.some((l) => String(l.content).includes('Yazma Kilidi')));

    // Okuma hâlâ çalışır, yazma kilitlidir
    const readStillWorks = await tampered.getBalanceSummary({ acct: 'd:1001', member: u1 });
    assert.equal(readStillWorks.ok, true);
    const writeBlocked = await tampered.claimDaily({ acct: 'd:1002', member: u2, idempotencyKey: 'k_lock' });
    assert.equal(writeBlocked.ok, false);
    assert.equal(writeBlocked.code, 'ECONOMY_WRITE_LOCKED');

    tampered.shutdown();
    recovered.shutdown();
    bakRecovered.shutdown();
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 3: Eşzamanlı 100 İşlem (Deadlock & Çifte Harcama Yok) + İdempotensi
// =========================================================================
test('3. Eşzamanlı 100 işlem (çifte harcama ve deadlock yok) ve 24 saatlik idempotensi', async () => {
  const h = createTestHarness({
    cfgOverrides: {
      TRANSFER: {
        COOLDOWN_SEC: 0,
        DAILY_CAP: 1000000,
        PAIR_DAILY_NET_CAP: 1000000,
      },
    },
  });
  try {
    const a = h.addMember({ id: '2001', displayName: 'Alpha' });
    const b = h.addMember({ id: '2002', displayName: 'Beta' });

    // İki hesabı da aç (her biri 5000 Pi)
    await h.service.getBalanceSummary({ acct: 'd:2001', member: a });
    await h.service.getBalanceSummary({ acct: 'd:2002', member: b });

    // Aynı anda 50 adet A->B (100 Pi) ve 50 adet B->A (100 Pi) = 100 eşzamanlı işlem!
    const jobs = [];
    for (let i = 0; i < 50; i += 1) {
      jobs.push(
        h.service.transfer({
          fromAcct: 'd:2001',
          toAcct: 'd:2002',
          amount: 100,
          fromMember: a,
          toMember: b,
          idempotencyKey: `conc_ab_${i}`,
        })
      );
      jobs.push(
        h.service.transfer({
          fromAcct: 'd:2002',
          toAcct: 'd:2001',
          amount: 100,
          fromMember: b,
          toMember: a,
          idempotencyKey: `conc_ba_${i}`,
        })
      );
    }

    const results = await Promise.all(jobs);
    const okCount = results.filter((r) => r.ok).length;
    assert.ok(okCount > 0);

    // Tüm değişmezler sıfır sapmayla tutmalı, hiçbir hesap negatif olmamalı
    const inv = h.service.store.verifyInvariants();
    assert.equal(inv.ok, true);
    assert.ok(h.service.store.getAccount('d:2001').balance >= 0n);
    assert.ok(h.service.store.getAccount('d:2002').balance >= 0n);

    // İdempotensi: aynı anahtarla tekrar çağrıldığında tam aynı sonuç döner ve bakiye değişmez
    const balBefore = h.service.store.getAccount('d:2001').balance;
    const seqBefore = h.service.store.lastSeq;
    const replaySameKey = await h.service.transfer({
      fromAcct: 'd:2001',
      toAcct: 'd:2002',
      amount: 100,
      fromMember: a,
      toMember: b,
      idempotencyKey: 'conc_ab_0',
    });
    assert.equal(replaySameKey.ok, true);
    assert.equal(replaySameKey.idempotent, true);
    assert.equal(h.service.store.getAccount('d:2001').balance, balBefore);
    assert.equal(h.service.store.lastSeq, seqBefore);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 4: Günlük Ödül (Seri, 00:00 Europe/Istanbul, Kaçırma, Faucet Sınırı) & Yardım Paketi
// =========================================================================
test('4. Günlük ödül (seri, 36 sa tolerans, 00:00 TR sınırı, faucet sınırı) ve yardım paketi', async () => {
  // 10 Mayıs 2026 23:50 Europe/Istanbul = 20:50 UTC
  const h = createTestHarness({
    startMs: Date.UTC(2026, 4, 10, 20, 50, 0),
    cfgOverrides: { FAUCET_DAILY_CAP: 10000 },
  });
  try {
    const u1 = h.addMember({ id: '3001', displayName: 'SeriOyuncu' });

    // 1. Gün alımı (23:50 TR): seri 1 -> 1000 + 100 = 1100
    const d1 = await h.service.claimDaily({ acct: 'd:3001', member: u1, idempotencyKey: 'd_1' });
    assert.equal(d1.ok, true);
    assert.equal(d1.streak, 1);
    assert.equal(d1.amount, '1100');

    // Aynı gün tekrar alınamaz
    const d1Dup = await h.service.claimDaily({ acct: 'd:3001', member: u1, idempotencyKey: 'd_1_dup' });
    assert.equal(d1Dup.ok, false);
    assert.equal(d1Dup.code, 'COOLDOWN');

    // 15 dakika ileri -> 11 Mayıs 00:05 TR (yeni takvim günü!) -> seri 2 -> 1000 + 200 = 1200
    h.advanceMs(15 * 60 * 1000);
    const d2 = await h.service.claimDaily({ acct: 'd:3001', member: u1, idempotencyKey: 'd_2' });
    assert.equal(d2.ok, true);
    assert.equal(d2.streak, 2);
    assert.equal(d2.amount, '1200');

    // 40 saat ileri (> 36 sa grace) -> seri sıfırlanır (1'e döner)
    h.advanceMs(40 * 3600 * 1000);
    const d3 = await h.service.claimDaily({ acct: 'd:3001', member: u1, idempotencyKey: 'd_3' });
    assert.equal(d3.ok, true);
    assert.equal(d3.streak, 1);
    assert.equal(d3.amount, '1100');

    // Yardım paketi: net servet >= 200 iken reddedilir
    const helpRich = await h.service.claimHelpPackage({ acct: 'd:3001', member: u1, idempotencyKey: 'h_1' });
    assert.equal(helpRich.ok, false);
    assert.equal(helpRich.code, 'LIMIT_REACHED');

    // Bakiyeyi 150'ye indir -> yardım paketi 500 Pi verir
    const bal = h.service.store.getAccount('d:3001').balance;
    await h.service.adminAdjustBalance({
      acct: 'd:3001',
      delta: -(bal - 150n),
      adminId: '9999',
      reason: 'TEST_LOW_BAL',
      idempotencyKey: 'adj_low',
    });
    const helpOk = await h.service.claimHelpPackage({ acct: 'd:3001', member: u1, idempotencyKey: 'h_2' });
    assert.equal(helpOk.ok, true);
    assert.equal(helpOk.amount, '500');
    assert.equal(helpOk.balance, '650');

    // 24 sa içinde tekrar alamaz (bakiyeyi tekrar 100 yap)
    await h.service.adminAdjustBalance({
      acct: 'd:3001',
      delta: -550n,
      adminId: '9999',
      reason: 'TEST_LOW_BAL2',
      idempotencyKey: 'adj_low2',
    });
    const helpCd = await h.service.claimHelpPackage({ acct: 'd:3001', member: u1, idempotencyKey: 'h_3' });
    assert.equal(helpCd.ok, false);
    assert.equal(helpCd.code, 'COOLDOWN');

    // Global günlük faucet sınırı (10.000) testi: çok sayıda yeni üye günlük alınca sınır dolar
    h.advanceMs(48 * 3600 * 1000);
    let capped = false;
    for (let i = 0; i < 15; i += 1) {
      const m = h.addMember({ id: `31${i}`, displayName: `Faucet_${i}` });
      const r = await h.service.claimDaily({ acct: `d:31${i}`, member: m, idempotencyKey: `fcap_${i}` });
      if (!r.ok && r.code === 'LIMIT_REACHED' && r.reason === 'FAUCET_DAILY_CAP') {
        capped = true;
        break;
      }
    }
    assert.equal(capped, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 5: Transfer Kuralları, Uygunluk, Yeni Üye, Çift Sınırı, Şüpheli Uyarı ve Hesap Silme
// =========================================================================
test('5. Transfer kuralları, uygunluk (Askıda/Yasaklı/Kayıtsız/Dondurulmuş), şüpheli uyarı ve hesap silme anonimleştirme', async () => {
  const h = createTestHarness();
  try {
    const uOld = h.addMember({ id: '4001', displayName: 'EskiUye' });
    const uPeer = h.addMember({ id: '4002', displayName: 'DigerUye' });
    const uNew = h.addMember({ id: '4003', displayName: 'YeniUye', approvedAt: h.getNow() - 2 * 3600 * 1000 });
    const uUnreg = h.addMember({ id: '4004', displayName: 'Kayitsiz', registered: false });
    const uSusp = h.addMember({ id: '4005', displayName: 'Askida', suspended: true });
    const uBan = h.addMember({ id: '4006', displayName: 'Yasakli', banned: true });

    // Uygun olmayan hesaplar yazan işlemlerde ACCOUNT_NOT_ELIGIBLE alır
    for (const [id, mem] of [
      ['4004', uUnreg],
      ['4005', uSusp],
      ['4006', uBan],
    ]) {
      const res = await h.service.claimDaily({ acct: `d:${id}`, member: mem, idempotencyKey: `elig_${id}` });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'ACCOUNT_NOT_ELIGIBLE');
      // Ama salt okunur bakiye sorgusu serbesttir
      const rd = await h.service.getBalanceSummary({ acct: `d:${id}`, member: mem });
      assert.equal(rd.ok, true);
    }

    // Yeni üye (<24 sa) transfer yapamaz (NEW_MEMBER) ama günlük ödül alabilir!
    const newDaily = await h.service.claimDaily({ acct: 'd:4003', member: uNew, idempotencyKey: 'new_d1' });
    assert.equal(newDaily.ok, true);
    const newTr = await h.service.transfer({
      fromAcct: 'd:4003',
      toAcct: 'd:4002',
      amount: 100,
      fromMember: uNew,
      toMember: uPeer,
      idempotencyKey: 'new_tr1',
    });
    assert.equal(newTr.ok, false);
    assert.equal(newTr.code, 'NEW_MEMBER');

    // Alt sınır (<10) reddedilir
    const tooSmall = await h.service.transfer({
      fromAcct: 'd:4001',
      toAcct: 'd:4002',
      amount: 5,
      fromMember: uOld,
      toMember: uPeer,
      idempotencyKey: 'tr_small',
    });
    assert.equal(tooSmall.ok, false);
    assert.equal(tooSmall.code, 'INVALID_AMOUNT');

    // Geçerli transfer: 1000 Pi -> ücret 50 Pi kasaya, alıcı tam 1000 alır, gönderen 1050 düşer
    const tr1 = await h.service.transfer({
      fromAcct: 'd:4001',
      toAcct: 'd:4002',
      amount: 1000,
      fromMember: uOld,
      toMember: uPeer,
      guild: h.guild,
      idempotencyKey: 'tr_ok_1',
    });
    assert.equal(tr1.ok, true);
    assert.equal(tr1.fee, '50');
    assert.equal(tr1.senderBalance, '3950');
    assert.equal(tr1.recipientBalance, '6000');
    assert.equal(h.service.store.treasury, 50n);

    // 60 sn bekleme süresi (COOLDOWN)
    const trCd = await h.service.transfer({
      fromAcct: 'd:4001',
      toAcct: 'd:4002',
      amount: 100,
      fromMember: uOld,
      toMember: uPeer,
      idempotencyKey: 'tr_cd',
    });
    assert.equal(trCd.ok, false);
    assert.equal(trCd.code, 'COOLDOWN');

    // Aynı çifte 3. tekrar -> işlem GEÇER ama şüpheli uyarı log kanalına düşer (etiketsiz, içeriksiz)
    h.advanceMs(65 * 1000);
    await h.service.transfer({
      fromAcct: 'd:4001',
      toAcct: 'd:4002',
      amount: 100,
      fromMember: uOld,
      toMember: uPeer,
      guild: h.guild,
      idempotencyKey: 'tr_ok_2',
    });
    h.advanceMs(65 * 1000);
    const tr3 = await h.service.transfer({
      fromAcct: 'd:4001',
      toAcct: 'd:4002',
      amount: 100,
      fromMember: uOld,
      toMember: uPeer,
      guild: h.guild,
      idempotencyKey: 'tr_ok_3',
    });
    assert.equal(tr3.ok, true);
    assert.equal(tr3.flagged, true);
    assert.ok(tr3.flags.includes('REPEATED_PAIR'));
    assert.ok(h.sentLogs.some((l) => String(l.content).includes('REPEATED_PAIR') && l.allowedMentions?.parse?.length === 0));

    // Günlük toplam sınırı (5000) aşımı engellenir (1200 gönderildi, 4000 daha > 5000)
    await h.service.adminAdjustBalance({ acct: 'd:4001', delta: 20000, adminId: '9999', reason: 'FUND', idempotencyKey: 'f_4001' });
    h.advanceMs(65 * 1000);
    const trOverDaily = await h.service.transfer({
      fromAcct: 'd:4001',
      toAcct: 'd:4002',
      amount: 4000,
      fromMember: uOld,
      toMember: uPeer,
      idempotencyKey: 'tr_over_daily',
    });
    assert.equal(trOverDaily.ok, false);
    assert.equal(trOverDaily.code, 'LIMIT_REACHED');

    // Hesap silme (sunucudan ayrılma): bakiye yakılır (burn), kişisel kayıt silinir, defter anonimleşir, eco:verify geçer!
    const peerBalBeforeDelete = h.service.store.getAccount('d:4002').balance;
    const delRes = await h.service.handleMemberRemove(uPeer);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.burnedAmount, peerBalBeforeDelete.toString());
    assert.equal(h.service.store.getAccount('d:4002'), null);

    // Defter dosyasında artık 'd:4002' kimliği kalmamış olmalı!
    const ledgerFiles = h.service.store.listLedgerFiles();
    for (const f of ledgerFiles) {
      const text = fs.readFileSync(f.fullPath, 'utf8');
      assert.equal(text.includes('d:4002'), false);
      assert.equal(text.includes('"deleted"'), true);
    }

    // Değişmez ve eco:verify hâlâ %100 temiz
    assert.equal(h.service.store.verifyInvariants().ok, true);
    assert.equal(verifyEconomyDir(h.ecoDir).ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 6: Kâr/Zarar Muhasebesi + Sorumlu Oyun (Limit, Geri Alınamaz Mola, Oturum Hatırlatma, Rol Kapısı)
// =========================================================================
test('6. Kâr/zarar pencereleri (transferler hariç) ve sorumlu oyun (limit, mola, 45 dk hatırlatma, rol kapısı, yeni üye bahis)', async () => {
  const h = createTestHarness();
  try {
    const u1 = h.addMember({ id: '5001', displayName: 'Oyuncu1' });
    const u2 = h.addMember({ id: '5002', displayName: 'Oyuncu2' });
    const uNew = h.addMember({ id: '5003', displayName: 'YeniOyuncu', approvedAt: h.getNow() - 1 * 3600 * 1000 });

    // Başlangıç (5000) + Günlük (+1100) + Transfer gönder (-1000, ücret -50) -> transfer net K/Z'ye dahil DEĞİL!
    await h.service.claimDaily({ acct: 'd:5001', member: u1, idempotencyKey: 'pnl_d1' });
    await h.service.transfer({
      fromAcct: 'd:5001',
      toAcct: 'd:5002',
      amount: 1000,
      fromMember: u1,
      toMember: u2,
      idempotencyKey: 'pnl_tr1',
    });

    // Oyun kaydı: 300 bahis, 100 kazanç -> oyun net -200
    const g1 = await h.service.recordGameResult('d:5001', {
      betAmount: 300,
      winAmount: 100,
      gameCode: 'DICE',
      member: u1,
      idempotencyKey: 'gm_1',
    });
    assert.equal(g1.ok, true);
    assert.equal(g1.sessionReminder, false);

    const summary = await h.service.getBalanceSummary({ acct: 'd:5001', member: u1 });
    // Başlangıç bakiyesi (5000 faucet.start) sermayedir, ödül/kâr SAYILMAZ!
    // rewards = 1100 (yalnız günlük), games = -200, fees = 50, transfersNet = -1000 (hariç)
    // net = 1100 - 200 - 50 = 850; equityStartOfDay = 5000; todayPct = +17
    assert.equal(summary.equityStartOfDay, '5000');
    assert.equal(summary.equityNow, '4850');
    assert.equal(summary.pnl.today.rewards, '1100');
    assert.equal(summary.pnl.today.games, '-200');
    assert.equal(summary.pnl.today.fees, '50');
    assert.equal(summary.pnl.today.transfersNet, '-1000');
    assert.equal(summary.pnl.today.net, '850');
    assert.equal(summary.pnl.todayPct, 17);

    // Yeni üye bahis üst sınırı (100 Pi): 150 bahis reddedilir, 50 geçer
    const newOverBet = await h.service.canPlayGames('d:5003', { member: uNew, betAmount: 150 });
    assert.equal(newOverBet.ok, false);
    assert.equal(newOverBet.reason, 'NEW_MEMBER_MAX_BET');
    const newOkBet = await h.service.canPlayGames('d:5003', { member: uNew, betAmount: 50 });
    assert.equal(newOkBet.ok, true);

    // Oturum hatırlatma: <10 dk aralıklarla 45 dk geçince TEK SEFERLİK hatırlatma döner
    for (let step = 1; step <= 6; step += 1) {
      h.advanceMs(8 * 60 * 1000); // her adımda +8 dk (<10 dk boşluk) -> 6*8 = 48 dk >= 45 dk!
      const gr = await h.service.recordGameResult('d:5001', {
        betAmount: 10,
        winAmount: 10,
        gameCode: 'DICE',
        member: u1,
        idempotencyKey: `gm_sess_${step}`,
      });
      assert.equal(gr.ok, true);
      if (step === 6) {
        assert.equal(gr.sessionReminder, true);
      } else {
        assert.equal(gr.sessionReminder, false);
      }
    }
    // Aynı oturumda sonraki oyunda tekrar hatırlatma yapılmaz
    h.advanceMs(5 * 60 * 1000);
    const afterRemind = await h.service.recordGameResult('d:5001', {
      betAmount: 10,
      winAmount: 10,
      gameCode: 'DICE',
      member: u1,
      idempotencyKey: 'gm_sess_after',
    });
    assert.equal(afterRemind.sessionReminder, false);

    // Limit AZALTMA anında etkili (10000 -> 250)
    const dec = await h.service.updateSettings({ acct: 'd:5001', limit: 250, member: u1, idempotencyKey: 'lim_dec' });
    assert.equal(dec.ok, true);
    assert.equal(dec.limitMode, 'immediate_decrease');
    assert.equal(dec.responsible.dailyLossLimit, '250');

    // Limit ARTIRMA 24 saat gecikmeli (250 -> 5000)
    const inc = await h.service.updateSettings({ acct: 'd:5001', limit: 5000, member: u1, idempotencyKey: 'lim_inc' });
    assert.equal(inc.ok, true);
    assert.equal(inc.limitMode, 'delayed_increase');
    assert.equal(inc.responsible.dailyLossLimit, '250'); // hâlâ 250!
    assert.equal(inc.responsible.pendingLimitIncrease.amount, '5000');

    // 100 kayıp daha -> toplam kayıp 300 >= 250 -> oyunlar kilitlenir (LOSS_LIMIT_REACHED)
    await h.service.recordGameResult('d:5001', {
      betAmount: 100,
      winAmount: 0,
      gameCode: 'DICE',
      member: u1,
      idempotencyKey: 'gm_hit_lim',
    });
    const blockedLoss = await h.service.canPlayGames('d:5001', { member: u1, betAmount: 10 });
    assert.equal(blockedLoss.ok, false);
    assert.equal(blockedLoss.reason, 'LOSS_LIMIT_REACHED');

    // 24 saat ileri -> bekleyen artış (5000) yürürlüğe girer ve gün döndüğü için oyunlar tekrar açılır!
    h.advanceMs(25 * 3600 * 1000);
    const afterDelay = await h.service.canPlayGames('d:5001', { member: u1, betAmount: 10 });
    assert.equal(afterDelay.ok, true);
    assert.equal(afterDelay.lossStatus.dailyLossLimit, 5000n);

    // Geri alınamaz mola (24 saat): kısaltılamaz, oyunları kilitler, cüzdan/günlük serbesttir
    const brk = await h.service.takeBreak({ acct: 'd:5001', hours: 24, member: u1, idempotencyKey: 'brk_24' });
    assert.equal(brk.ok, true);
    const shorten = await h.service.takeBreak({ acct: 'd:5001', hours: 1, member: u1, idempotencyKey: 'brk_1' });
    assert.equal(shorten.ok, false);
    assert.equal(shorten.code, 'ON_BREAK');
    const gameOnBreak = await h.service.canPlayGames('d:5001', { member: u1, betAmount: 10 });
    assert.equal(gameOnBreak.ok, false);
    assert.equal(gameOnBreak.reason, 'ON_BREAK');
    // Mola sırasında günlük ödül ve cüzdan serbest!
    const dailyOnBreak = await h.service.claimDaily({ acct: 'd:5001', member: u1, idempotencyKey: 'd_brk' });
    assert.equal(dailyOnBreak.ok, true);

    // Acil durumda Developer mola sıfırlama -> deftere 'admin.break.reset' yazar!
    const resetBrk = await h.service.adminResetBreak({
      acct: 'd:5001',
      adminId: '9999',
      reason: 'BUG_FIX',
      guild: h.guild,
    });
    assert.equal(resetBrk.ok, true);
    const afterReset = await h.service.canPlayGames('d:5001', { member: u1, betAmount: 10 });
    assert.equal(afterReset.ok, true);

    // Rol kapısı (GAMES_REQUIRE_ROLE_ID)
    h.service.config.RESPONSIBLE.GAMES_REQUIRE_ROLE_ID = '1568995152561971312';
    const noRole = await h.service.canPlayGames('d:5001', { member: u1, betAmount: 10 });
    assert.equal(noRole.ok, false);
    assert.equal(noRole.reason, 'GAMES_ROLE_REQUIRED');
    const uVip = h.addMember({ id: '5004', displayName: 'VipUye', extraRoles: ['1568995152561971312'] });
    const hasRole = await h.service.canPlayGames('d:5004', { member: uVip, betAmount: 10 });
    assert.equal(hasRole.ok, true);
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 7: Liderlik Tablosu, /pi & /ekonomi Komut Yetkileri, Kanal Kuralı ve Sanal Para İbaresi
// =========================================================================
test('7. Liderlik (gizlilik + yetkili hariç), /pi komut kanalı, /ekonomi sıkı Developer yetkisi, TR/EN ve sanal para ibaresi', async () => {
  const h = createTestHarness();
  try {
    const uReg = h.addMember({ id: '6001', displayName: 'NormalUye' });
    const uStaff = h.addMember({ id: '6002', displayName: 'YetkiliUye', staff: true });
    const uYonetmen = h.addMember({ id: '6003', displayName: 'Yonetmen', yonetmen: true });
    const uDev = h.addMember({ id: '6004', displayName: 'Gelistirici', developer: true });

    // Hesapları oluştur ve yetkiliyi en zengin yap
    await h.service.adminAdjustBalance({ acct: 'd:6002', delta: 50000, adminId: '6004', reason: 'TEST', idempotencyKey: 'lb_1' });
    await h.service.adminAdjustBalance({ acct: 'd:6001', delta: 20000, adminId: '6004', reason: 'TEST', idempotencyKey: 'lb_2' });
    await h.service.updateSettings({ acct: 'd:6001', privacyHidden: true, member: uReg, idempotencyKey: 'lb_priv' });

    const lb = h.service.getLeaderboard({ scope: 'networth', period: 'week', guild: h.guild, lang: 'tr' });
    assert.equal(lb.ok, true);
    assert.equal(lb.items[0].isStaff, true);
    assert.equal(lb.items[0].rewardEligible, false); // Yetkili ödülden hariç!
    assert.equal(lb.items[1].privacyHidden, true);
    assert.equal(lb.items[1].label, 'Anonim #1');
    assert.equal(lb.items[1].acct, null);

    // Kumar kazancı sıralaması kesinlikle reddedilir
    const badScope = h.service.getLeaderboard({ scope: 'gambling_profit' });
    assert.equal(badScope.ok, false);

    // Komut kanalı kuralı: /pi gunluk komut kanalı dışında çalışmaz (ephemeral yönlendirme + sanal para ibaresi)
    const wrongChInt = makeSlashInteraction({
      member: uReg,
      guild: h.guild,
      channelId: '999999999999999999',
      subcommand: 'gunluk',
      locale: 'tr',
    });
    await piCommand.execute(wrongChInt, { service: h.service });
    assert.equal(wrongChInt.replies.length, 1);
    assert.ok(wrongChInt.replies[0].content.includes('<#1559316204030533722>'));
    assert.ok(wrongChInt.replies[0].content.includes(getDisclaimer('tr')));
    assert.equal(Boolean(wrongChInt.replies[0].flags & MessageFlags.Ephemeral), true);

    // /pi bakiye komut kanalı dışında ephemeral çalışır ve TR/EN sanal para ibaresini taşır
    const balTrInt = makeSlashInteraction({
      member: uReg,
      guild: h.guild,
      channelId: '999999999999999999',
      subcommand: 'bakiye',
      options: { 'herkese-goster': true }, // dışarıda yine ephemeral kalmalı
      locale: 'tr',
    });
    await piCommand.execute(balTrInt, { service: h.service });
    assert.equal(Boolean(balTrInt.replies[0].flags & MessageFlags.Ephemeral), true);
    assert.ok(JSON.stringify(balTrInt.replies[0]).includes(getDisclaimer('tr')));

    const balEnInt = makeSlashInteraction({
      member: uReg,
      guild: h.guild,
      subcommand: 'bakiye',
      locale: 'en-US',
    });
    await piCommand.execute(balEnInt, { service: h.service });
    assert.ok(JSON.stringify(balEnInt.replies[0]).includes(getDisclaimer('en')));

    // /pi bilgi: Pi Network ilişkisi yoktur notu + bilgi kartı
    const infoInt = makeSlashInteraction({ member: uReg, guild: h.guild, subcommand: 'bilgi', locale: 'tr' });
    await piCommand.execute(infoInt, { service: h.service });
    const infoText = JSON.stringify(infoInt.replies[0]);
    assert.ok(infoText.includes('Pi Network'));
    assert.ok(infoText.includes(getDisclaimer('tr')));

    // /pi gonder > 1000: iki adımlı onay düğmesi + Onayla basılınca transfer tamamlanır
    const sendInt = makeSlashInteraction({
      member: uReg,
      guild: h.guild,
      subcommand: 'gonder',
      options: { kisi: uStaff.user, miktar: 1500 },
      locale: 'tr',
    });
    await piCommand.execute(sendInt, { service: h.service });
    const confirmBtnId = sendInt.replies[0].components[0].components[0].data.custom_id;
    assert.ok(confirmBtnId.startsWith('eco_tr_ok:'));

    const btnConfirm = makeButtonInteraction({ member: uReg, guild: h.guild, customId: confirmBtnId });
    await handleEconomyButton(btnConfirm, { service: h.service });
    assert.ok(JSON.stringify(btnConfirm.updates[0]).includes('Transferi Tamamlandı'));

    // /ekonomi: Yönetmenlik, Yetkili ve Normal üye KESİNLİKLE reddedilir; SADECE Developer geçer!
    for (const denied of [uReg, uStaff, uYonetmen]) {
      const denInt = makeSlashInteraction({ member: denied, guild: h.guild, subcommand: 'durum' });
      await ekonomiCommand.execute(denInt, { service: h.service });
      assert.ok(denInt.replies[0].content.includes('Developer'));
      assert.equal(Boolean(denInt.replies[0].flags & MessageFlags.Ephemeral), true);
    }

    const devStatus = makeSlashInteraction({ member: uDev, guild: h.guild, subcommand: 'durum' });
    await ekonomiCommand.execute(devStatus, { service: h.service });
    assert.equal(Boolean(devStatus.replies[0].flags & MessageFlags.Ephemeral), true);
    assert.ok(JSON.stringify(devStatus.replies[0]).includes('Merkez Kasası'));

    // /ekonomi bakiye-duzelt -> iki adımlı onay + audit.jsonl kaydı
    const devAdj = makeSlashInteraction({
      member: uDev,
      guild: h.guild,
      subcommand: 'bakiye-duzelt',
      options: { kisi: uReg.user, miktar: 250, sebep: 'TEST_ODUL' },
    });
    await ekonomiCommand.execute(devAdj, { service: h.service });
    const admBtnId = devAdj.replies[0].components[0].components[0].data.custom_id;
    assert.ok(admBtnId.startsWith('eco_adm_ok:'));

    const admBtn = makeButtonInteraction({ member: uDev, guild: h.guild, customId: admBtnId });
    await handleEconomyButton(admBtn, { service: h.service });
    assert.ok(admBtn.updates[0].content.includes('düzeltildi'));

    // audit.jsonl dosyasında kayıt mevcut
    const auditContent = fs.readFileSync(path.join(h.ecoDir, 'audit.jsonl'), 'utf8');
    assert.ok(auditContent.includes('"admin.adjust"'));
  } finally {
    h.cleanup();
  }
});

// =========================================================================
// TEST 8: REST API (/api/economy/* + /api/capabilities), Aktör Politikası, İdempotensi ve Hız Sınırı
// =========================================================================
test('8. REST API: site-service zorunluluğu (403), tüm uçlar, idempotensi, hata kodları, Google yaşam döngüsü ve hız sınırı', async () => {
  const h = createTestHarness();
  h.addMember({ id: '7001', displayName: 'ApiUser1' });
  h.addMember({ id: '7002', displayName: 'ApiUser2' });

  economyRoutes.setEconomyServiceForApi(h.service);
  economyRoutes.resetEconomyApiState();

  const mockClient = {
    isReady: () => true,
    user: { tag: 'TestBot#0001' },
    guilds: { cache: new Collection([[h.guild.id, h.guild]]) },
  };
  const app = createApp(mockClient);
  const server = app.listen(0);
  const port = server.address().port;

  const svcHeaders = (acct = 'd:7001', extra = {}) => ({
    Authorization: `Bearer ${rootConfig.API_SECRET}`,
    'X-Actor-Type': 'site-service',
    'X-Actor-Id': 'site',
    ...(acct ? { 'X-Acting-Account': acct } : {}),
    ...extra,
  });

  try {
    // 1. Başka aktör türleri (discord ve site-guest) 403 ACTOR_NOT_ALLOWED alır
    const discordActor = await httpRequest(port, {
      path: '/api/economy/me',
      headers: {
        Authorization: `Bearer ${rootConfig.API_SECRET}`,
        'X-Actor-Type': 'discord',
        'X-Actor-Id': '7001',
        'X-Acting-Account': 'd:7001',
      },
    });
    assert.equal(discordActor.status, 403);
    assert.equal(discordActor.body.code, 'ACTOR_NOT_ALLOWED');

    const guestActor = await httpRequest(port, {
      path: '/api/economy/me',
      headers: {
        Authorization: `Bearer ${rootConfig.API_SECRET}`,
        'X-Actor-Type': 'site-guest',
        'X-Actor-Id': 'g_0123456789abcdef0123456789abcdef',
      },
    });
    assert.equal(guestActor.status, 403);
    assert.equal(guestActor.body.code, 'ACTOR_NOT_ALLOWED');

    // 2. GET /api/economy/me (d:7001) + sanal para ibaresi
    const meRes = await httpRequest(port, { path: '/api/economy/me', headers: svcHeaders('d:7001') });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.wallet, '5000');
    assert.equal(meRes.body.disclaimer, getDisclaimer('tr'));

    // 3. Yazan uçta Idempotency-Key yoksa 400 VALIDATION_ERROR
    const noIdem = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/daily',
      headers: svcHeaders('d:7001'),
      body: {},
    });
    assert.equal(noIdem.status, 400);
    assert.equal(noIdem.body.code, 'VALIDATION_ERROR');

    // 4. POST /api/economy/daily + aynı Idempotency-Key ile idempotent tekrar
    const daily1 = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/daily',
      headers: svcHeaders('d:7001', { 'Idempotency-Key': 'api-daily-k1' }),
      body: {},
    });
    assert.equal(daily1.status, 200);
    assert.equal(daily1.body.amount, '1100');

    const daily1Again = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/daily',
      headers: svcHeaders('d:7001', { 'Idempotency-Key': 'api-daily-k1' }),
      body: {},
    });
    assert.equal(daily1Again.status, 200);
    assert.equal(daily1Again.body.idempotent, true);
    assert.equal(daily1Again.body.balance, daily1.body.balance);

    // 5. Aynı Idempotency-Key farklı gövde -> 409 DUPLICATE_REQUEST
    const dupConflict = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/daily',
      headers: svcHeaders('d:7001', { 'Idempotency-Key': 'api-daily-k1' }),
      body: { lang: 'en' },
    });
    assert.equal(dupConflict.status, 409);
    assert.equal(dupConflict.body.code, 'DUPLICATE_REQUEST');

    // 6. POST /api/economy/transfer + GET /api/economy/history + GET /api/economy/leaderboard + /facts/random
    const trRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/transfer',
      headers: svcHeaders('d:7001', { 'Idempotency-Key': 'api-tr-1' }),
      body: { to: 'd:7002', amount: 200 },
    });
    assert.equal(trRes.status, 200);
    assert.equal(trRes.body.fee, '10');

    const histRes = await httpRequest(port, {
      path: '/api/economy/history?limit=5',
      headers: svcHeaders('d:7001'),
    });
    assert.equal(histRes.status, 200);
    assert.ok(Array.isArray(histRes.body.items) && histRes.body.items.length >= 3);

    const lbRes = await httpRequest(port, {
      path: '/api/economy/leaderboard?scope=networth&period=week',
      headers: svcHeaders(null),
    });
    assert.equal(lbRes.status, 200);
    assert.equal(lbRes.body.scope, 'networth');

    const factRes = await httpRequest(port, {
      path: '/api/economy/facts/random?lang=en',
      headers: svcHeaders(null),
    });
    assert.equal(factRes.status, 200);
    assert.ok(factRes.body.fact?.text);

    // 7. POST /api/economy/settings & POST /api/economy/break
    const setRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/settings',
      headers: svcHeaders('d:7001', { 'Idempotency-Key': 'api-set-1' }),
      body: { limit: 1500, privacyHidden: true },
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.body.privacyHidden, true);
    assert.equal(setRes.body.responsible.dailyLossLimit, '1500');

    const brkRes = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/break',
      headers: svcHeaders('d:7001', { 'Idempotency-Key': 'api-brk-1' }),
      body: { hours: 24 },
    });
    assert.equal(brkRes.status, 200);
    assert.equal(brkRes.body.hours, 24);

    // 8. Google üye yaşam döngüsü: g:m_google_1 aç -> dondur -> sil (burn + anonim)
    const gMe = await httpRequest(port, {
      path: '/api/economy/me',
      headers: svcHeaders('g:m_google_1'),
    });
    assert.equal(gMe.status, 200);
    assert.equal(gMe.body.wallet, '5000');

    const gFreeze = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/accounts/g%3Am_google_1/status',
      headers: svcHeaders(null, { 'Idempotency-Key': 'api-g-frz' }),
      body: { status: 'frozen', reason: 'SITE_MOD' },
    });
    assert.equal(gFreeze.status, 200);
    assert.equal(gFreeze.body.status, 'frozen');

    const gDailyFrozen = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/daily',
      headers: svcHeaders('g:m_google_1', { 'Idempotency-Key': 'api-g-daily' }),
      body: {},
    });
    assert.equal(gDailyFrozen.status, 403);
    assert.equal(gDailyFrozen.body.code, 'ACCOUNT_FROZEN');

    const gDel = await httpRequest(port, {
      method: 'POST',
      path: '/api/economy/accounts/g%3Am_google_1/status',
      headers: svcHeaders(null, { 'Idempotency-Key': 'api-g-del' }),
      body: { status: 'deleted', reason: 'USER_DELETED_ACCOUNT' },
    });
    assert.equal(gDel.status, 200);
    assert.equal(gDel.body.burnedAmount, '5000');
    assert.equal(h.service.store.getAccount('g:m_google_1'), null);

    // 9. Yazan hız sınırı: hesap başına dakikada 30 -> 31. istek 429 RATE_LIMITED
    economyRoutes.resetEconomyApiState();
    let hit429 = false;
    for (let i = 0; i < 32; i += 1) {
      const r = await httpRequest(port, {
        method: 'POST',
        path: '/api/economy/settings',
        headers: svcHeaders('d:7002', { 'Idempotency-Key': `rl_w_${i}` }),
        body: { privacyHidden: i % 2 === 0 },
      });
      if (r.status === 429 && r.body.code === 'RATE_LIMITED') {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true);

    // 10. GET /api/capabilities içinde 'economy-core' görünür
    const capRes = await httpRequest(port, {
      path: '/api/capabilities',
      headers: svcHeaders(null),
    });
    assert.equal(capRes.status, 200);
    assert.ok(capRes.body.features.includes('economy-core'));
  } finally {
    server.close();
    economyRoutes.setEconomyServiceForApi(null);
    economyRoutes.resetEconomyApiState();
    h.cleanup();
  }
});

// =========================================================================
// TEST 9: 90 Günlük / 200 Hesaplık Simülasyon + Çökme Toparlama Kanıtı + 12 Ay Sıkıştırma & Yedek
// =========================================================================
test('9. 90 gün ve 200 hesaplık çekirdek simülasyonu (çökme toparlama + 90/90 gün değişmez + 12 ay sıkıştırma ve yedek)', async () => {
  const sim = await runCoreSimulation({ accountCount: 200, days: 90, verbose: false });
  assert.equal(sim.ok, true);
  assert.equal(sim.daysSimulated, 90);
  assert.ok(sim.crashRecoveries >= 7);
  assert.ok(sim.dailyClaims > 5000);
  assert.ok(sim.transfersOk > 100);
  assert.ok(BigInt(sim.treasury) > 0n);

  // 12 aydan eski defter sıkıştırma ve 7 günlük yedek saklama denetimi
  const h = createTestHarness({ startMs: Date.UTC(2025, 0, 15, 10, 0, 0) });
  try {
    const u1 = h.addMember({ id: '8001', displayName: 'ArsivUye', approvedAt: Date.UTC(2024, 11, 1, 0, 0, 0) });
    await h.service.claimDaily({ acct: 'd:8001', member: u1, idempotencyKey: 'arch_1' });
    h.service.store.snapshot(true);

    // 14 ay ileri -> 2025-01 defteri 12 aydan eski olur ve kimliksiz özet dosyasına sıkıştırılır
    h.setNow(Date.UTC(2026, 3, 15, 10, 0, 0));
    const comp = h.service.store.compactOldLedgers();
    assert.equal(comp.compacted, 1);
    const summaryFiles = h.service.store.listSummaryFiles();
    assert.equal(summaryFiles.length, 1);
    const summaryText = fs.readFileSync(summaryFiles[0].fullPath, 'utf8');
    assert.equal(summaryText.includes('8001'), false); // Özet dosyası tamamen kimliksiz!

    // Sıkıştırma sonrası yeni işlemler + eco:verify %100 tutarlı
    await h.service.claimDaily({ acct: 'd:8001', member: u1, idempotencyKey: 'arch_2' });
    h.service.store.snapshot(true);
    assert.equal(verifyEconomyDir(h.ecoDir).ok, true);

    // 7 günlük yedek rotasyonu (10 ayrı gün yedek al -> diskte en çok 7 dosya kalır)
    for (let d = 0; d < 10; d += 1) {
      h.advanceMs(24 * 3600 * 1000);
      h.service.store.createDailyBackup({ force: true });
    }
    const backups = fs.readdirSync(h.service.store.backupsDir).filter((f) => f.endsWith('.json'));
    assert.equal(backups.length, 7);
  } finally {
    h.cleanup();
  }
});
