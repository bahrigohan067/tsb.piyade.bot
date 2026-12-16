/**
 * Site Google Başvuruları & Yetenek Bildirimi Kapsamlı Test Paketi (tests/siteApplications.test.js)
 *
 * Gerçek Discord veya Roblox API'sine istek ATMAZ; tamamı sahte Discord/Roblox ve sahte saatle çalışır.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, PermissionFlagsBits } = require('discord.js');

// Testler için izole geçici veri klasörü ve gizli anahtar
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-site-apps-test-'));
process.env.DATA_DIR = tempDataDir;
process.env.API_SECRET = 'test-site-apps-secret-999';
process.env.GUILD_ID = '1559313292651008040';

const pkg = require('../package.json');
const config = require('../config');
config.API_SECRET = 'test-site-apps-secret-999';

const database = require('../src/utils/database');
const { DatabaseManager } = require('../src/utils/database');
const robloxService = require('../src/services/roblox');
const siteApplicationService = require('../src/services/siteApplicationService');
const {
  SiteApplicationService,
  SITE_APP_CARD_COLOR,
  PENDING_EXPIRE_MS,
  DECIDED_RETENTION_MS,
  buildSiteApplicationEmbed,
} = require('../src/services/siteApplicationService');
const { createApp } = require('../src/api/server');
const { resetSiteApplicationsRateLimiters } = require('../src/api/routes/siteApplications');
const interactionCreateEvent = require('../src/events/interactionCreate');

const SITE_HEADERS = {
  Authorization: 'Bearer test-site-apps-secret-999',
  'X-Actor-Type': 'site-service',
  'X-Actor-Id': 'site',
  'Content-Type': 'application/json',
};

const GUEST_HEADERS = {
  Authorization: 'Bearer test-site-apps-secret-999',
  'X-Actor-Type': 'site-guest',
  'X-Actor-Id': 'g_0123456789abcdef0123456789abcdef',
  'Content-Type': 'application/json',
};

const DISCORD_HEADERS = {
  Authorization: 'Bearer test-site-apps-secret-999',
  'X-Actor-Type': 'discord',
  'X-Actor-Id': '9001',
  'Content-Type': 'application/json',
};

function makeAppId(hexSuffix) {
  const clean = String(hexSuffix).replace(/[^0-9a-f]/gi, '').padStart(24, '0').slice(-24);
  return `ga_${clean}`;
}

function makeFakeRobloxUser(overrides = {}) {
  const createdMs = Date.now() - 10 * 24 * 60 * 60 * 1000; // 10 günlük yeni hesap
  return {
    id: 77712345,
    name: 'DenizProRB',
    displayName: 'Deniz',
    profileUrl: 'https://www.roblox.com/users/77712345/profile',
    avatarUrl: 'https://tr.rbxcdn.com/mock-avatar/150/150/AvatarHeadshot/Png/noFilter',
    createdAt: new Date(createdMs).toISOString(),
    accountAgeDays: 10,
    isNewAccount: true,
    hasVerifiedBadge: false,
    about: 'Merhaba @everyone https://evil.test oynuyorum!',
    friendsCount: 42,
    followersCount: 15,
    followingsCount: 8,
    ...overrides,
  };
}

function createMockDiscordEnv({
  hasStaffChannel = true,
  staffSendThrows = false,
  staffMissingPerm = false,
  botReady = true,
} = {}) {
  const sentMessages = new Map();
  const createdThreads = [];
  let seq = 0;

  const regChannelId = config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS;
  const staffChannel = {
    id: regChannelId,
    permissionsFor: () => ({
      has: (bit) => {
        if (staffMissingPerm && bit === PermissionFlagsBits.SendMessages) return false;
        return true;
      },
    }),
    threads: {
      create: async (opts) => {
        createdThreads.push(opts);
        return { id: 'should_not_exist' };
      },
    },
    messages: {
      fetch: async (msgId) => sentMessages.get(String(msgId)) || null,
    },
    send: async (payload) => {
      if (staffSendThrows) {
        throw new Error('Discord 50013 Missing Permissions');
      }
      seq += 1;
      const msg = {
        id: `card_msg_${seq}`,
        channelId: regChannelId,
        embeds: payload.embeds || [],
        components: payload.components || [],
        allowedMentions: payload.allowedMentions,
        edits: [],
        edit: async (next) => {
          msg.embeds = next.embeds ?? msg.embeds;
          msg.components = next.components ?? msg.components;
          msg.edits.push(next);
          return msg;
        },
      };
      sentMessages.set(msg.id, msg);
      return msg;
    },
  };

  const channelsMap = new Collection();
  if (hasStaffChannel && regChannelId) {
    channelsMap.set(regChannelId, staffChannel);
  }

  const guild = {
    id: config.GUILD_ID,
    ownerId: '9001',
    members: {
      me: { id: 'bot_me_1' },
      cache: new Collection(),
      fetch: async () => null,
    },
    channels: {
      cache: channelsMap,
      fetch: async (id) => channelsMap.get(String(id)) || null,
    },
    roles: {
      cache: new Collection(),
    },
  };

  staffChannel.guild = {
    id: config.MANAGEMENT_GUILD_ID,
    members: { me: { id: 'bot_me_1' } },
  };

  const client = {
    isReady: () => botReady,
    user: { id: 'bot_me_1', tag: 'MockBot#0001' },
    guilds: {
      cache: new Collection([[guild.id, guild]]),
    },
    channels: {
      cache: channelsMap,
      fetch: async (id) => channelsMap.get(String(id)) || null,
    },
  };

  return { client, guild, staffChannel, sentMessages, createdThreads };
}

function makeStaffMember(id, { isStaff = true, displayName = 'Yetkili Ali', admin = false } = {}) {
  const roleMap = new Collection();
  if (isStaff) {
    roleMap.set(config.ROLES.STAFF, { id: config.ROLES.STAFF, name: 'Başvuru Yetkilisi' });
  }
  return {
    id: String(id),
    displayName,
    user: { id: String(id), username: `user_${id}`, globalName: displayName, tag: `user_${id}#0001` },
    roles: {
      cache: roleMap,
      add: async () => {
        throw new Error('Google site üyesine Discord rolü verilmemeli!');
      },
    },
    permissions: {
      has: (bit) => (admin && bit === PermissionFlagsBits.Administrator) || false,
    },
  };
}

function makeButtonInteraction({ customId, member, guild, message = null, delayDeferMs = 0 }) {
  const replies = [];
  const modals = [];
  const inter = {
    customId,
    user: member.user,
    member,
    guild,
    message,
    deferred: false,
    replied: false,
    replies,
    modals,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isUserSelectMenu: () => false,
    isModalSubmit: () => false,
    deferReply: async () => {
      if (delayDeferMs > 0) {
        await new Promise((r) => setTimeout(r, delayDeferMs));
      }
      inter.deferred = true;
    },
    reply: async (p) => {
      inter.replied = true;
      replies.push(p);
      return p;
    },
    editReply: async (p) => {
      replies.push(p);
      return p;
    },
    showModal: async (m) => {
      modals.push(m);
      return m;
    },
  };
  return inter;
}

function makeModalInteraction({ customId, member, guild, reasonValue }) {
  const replies = [];
  const inter = {
    customId,
    user: member.user,
    member,
    guild,
    deferred: false,
    replied: false,
    replies,
    fields: {
      getTextInputValue: (k) => (k === 'reject_reason' ? reasonValue : ''),
    },
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isUserSelectMenu: () => false,
    isModalSubmit: () => true,
    deferReply: async () => {
      inter.deferred = true;
    },
    reply: async (p) => {
      inter.replied = true;
      replies.push(p);
      return p;
    },
    editReply: async (p) => {
      replies.push(p);
      return p;
    },
  };
  return inter;
}

async function startTestServer(clientOrGetter) {
  const app = createApp(clientOrGetter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function resetState() {
  database.data.siteApplications = {};
  database.data.siteRobloxClaims = {};
  database.data.registrations = [];
  database.lastSaveOk = true;
  database.save();
  siteApplicationService.clearLocks();
  siteApplicationService.now = () => Date.now();
  resetSiteApplicationsRateLimiters();
}

const origResolveUser = robloxService.resolveUser.bind(robloxService);

test.after(() => {
  robloxService.resolveUser = origResolveUser;
  siteApplicationService.shutdown();
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {}
});

// =========================================================================
// 1. YETENEK BİLDİRİMİ (GET /api/capabilities)
// =========================================================================

test('1. GET /api/capabilities: özellik listesi, önbellek başlığı <= 30 sn ve yapılandırma eksikliğinde kapalı bildirim', async () => {
  resetState();
  let env = createMockDiscordEnv({ hasStaffChannel: true });
  const srv = await startTestServer(() => env.client);

  try {
    // A) Sağlıklı durumda tüm özellikler açık ve Cache-Control <= 30 sn
    const resOk = await fetch(`${srv.baseUrl}/api/capabilities`, { headers: SITE_HEADERS });
    assert.equal(resOk.status, 200);
    assert.match(resOk.headers.get('cache-control') || '', /max-age=30/);
    const bodyOk = await resOk.json();
    assert.equal(bodyOk.version, pkg.version);
    assert.ok(Array.isArray(bodyOk.features));
    for (const f of ['games', 'roblox-lookup', 'directory', 'site-applications']) {
      assert.ok(bodyOk.features.includes(f), `Özellik listesinde "${f}" olmalı`);
    }
    assert.equal(Object.keys(bodyOk.disabledReasons).length, 0);
    assert.equal(typeof bodyOk.time, 'number');

    // Diğer aktörler (discord, site-guest) de okuyabilir; Bearer yoksa 401
    const resGuest = await fetch(`${srv.baseUrl}/api/capabilities`, { headers: GUEST_HEADERS });
    assert.equal(resGuest.status, 200);
    const resDiscord = await fetch(`${srv.baseUrl}/api/capabilities`, { headers: DISCORD_HEADERS });
    assert.equal(resDiscord.status, 200);
    const resUnauth = await fetch(`${srv.baseUrl}/api/capabilities`);
    assert.equal(resUnauth.status, 401);

    // B) Yetkili kanalı sunucuda yoksa 'site-applications' listede OLMAZ, disabledReasons'ta nedeni yazar
    env = createMockDiscordEnv({ hasStaffChannel: false });
    const resNoCh = await fetch(`${srv.baseUrl}/api/capabilities`, { headers: SITE_HEADERS });
    const bodyNoCh = await resNoCh.json();
    assert.equal(bodyNoCh.features.includes('site-applications'), false);
    assert.equal(bodyNoCh.disabledReasons['site-applications'], 'STAFF_CHANNEL_NOT_FOUND');

    // C) Botun yetkili kanalına yazma izni yoksa kapalı bildirir
    env = createMockDiscordEnv({ hasStaffChannel: true, staffMissingPerm: true });
    const resNoPerm = await fetch(`${srv.baseUrl}/api/capabilities`, { headers: SITE_HEADERS });
    const bodyNoPerm = await resNoPerm.json();
    assert.equal(bodyNoPerm.features.includes('site-applications'), false);
    assert.equal(bodyNoPerm.disabledReasons['site-applications'], 'STAFF_CHANNEL_NO_PERMISSION');

    // D) Config'te REGISTRATION_APPLICATIONS eksikse kapalı bildirir
    const origStaffId = config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS;
    config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS = '';
    try {
      const resNoCfg = await fetch(`${srv.baseUrl}/api/capabilities`, { headers: SITE_HEADERS });
      const bodyNoCfg = await resNoCfg.json();
      assert.equal(bodyNoCfg.features.includes('site-applications'), false);
      assert.equal(bodyNoCfg.disabledReasons['site-applications'], 'STAFF_CHANNEL_NOT_CONFIGURED');
    } finally {
      config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS = origStaffId;
    }
  } finally {
    await srv.close();
  }
});

// =========================================================================
// 2. BAŞVURU OLUŞTURMA: DOĞRULAMA, YAŞ/VELİ, ROBLOX, ÇOKLU HESAP, İDEMPOTENT & 503
// =========================================================================

test('2. POST /api/site-applications: doğrulama hataları, yaş/veli, Roblox durumları, çoklu hesap, claim, idempotent ve 503 geri alma', async () => {
  resetState();
  let env = createMockDiscordEnv({ hasStaffChannel: true });
  const srv = await startTestServer(() => env.client);

  const postApp = (body) =>
    fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify(body),
    });

  const basePayload = (overrides = {}) => ({
    applicationId: makeAppId('1'),
    ownerRef: 'm_user_100',
    nickname: 'Deniz',
    accountName: 'Deniz | DenizProRB',
    ageGroup: '18+',
    parentConsent: false,
    lang: 'tr',
    games: [
      { id: 'minecraft', username: 'DenizMC_1' },
      { id: 'roblox', username: 'DenizProRB' },
    ],
    submittedAt: Date.now(),
    ...overrides,
  });

  try {
    // A) Geçersiz applicationId / ownerRef
    let r = await postApp(basePayload({ applicationId: 'bad_id' }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'VALIDATION_ERROR');

    // B) Takma ad hataları (kısa, mention, URL, küfür)
    for (const badNick of ['a', 'Deniz @everyone', 'https://evil.com', 'siktirgit']) {
      r = await postApp(basePayload({ nickname: badNick }));
      assert.equal(r.status, 400);
      assert.equal((await r.json()).code, 'NAME_INVALID');
    }

    // C) Yaş / veli kuralları (<13 red, 13-17 veli onaysız red)
    r = await postApp(basePayload({ ageGroup: '<13', parentConsent: true }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'AGE_INVALID');

    r = await postApp(basePayload({ ageGroup: '13-17', parentConsent: false }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'AGE_INVALID');

    // D) Oyun seçimi hataları (0 oyun, >4 oyun, Minecraft kural dışı kullanıcı adı)
    r = await postApp(basePayload({ games: [] }));
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'NO_GAME_SELECTED');

    r = await postApp(
      basePayload({
        games: [
          { id: 'roblox', username: 'abc' },
          { id: 'cs2', username: 'abc' },
          { id: 'zula', username: 'abc' },
          { id: 'minecraft', username: 'abc' },
          { id: 'extra', username: 'abc' },
        ],
      })
    );
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'VALIDATION_ERROR');

    r = await postApp(basePayload({ games: [{ id: 'minecraft', username: 'geçersiz boşluk!' }] }));
    assert.equal(r.status, 400);
    const mcErr = await r.json();
    assert.equal(mcErr.code, 'GAME_USERNAME_INVALID');
    assert.equal(mcErr.details?.game, 'minecraft');

    // E) Roblox durumları: NOT_FOUND, BANNED, geçici API hatası (503)
    robloxService.resolveUser = async () => ({ success: false, error: 'NOT_FOUND' });
    r = await postApp(basePayload());
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'ROBLOX_NOT_FOUND');

    robloxService.resolveUser = async () => ({ success: false, error: 'BANNED' });
    r = await postApp(basePayload());
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'ROBLOX_BANNED');

    robloxService.resolveUser = async () => ({ success: false, error: 'RATE_LIMITED' });
    r = await postApp(basePayload());
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'ROBLOX_LOOKUP_FAILED');

    // F) Çoklu hesap: Discord kaydında varsa 409 (kim olduğu SIZMAZ)
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 55501 }) });
    database.addRegistration({ discordId: '111222333', displayName: 'EskiUye', robloxId: '55501', robloxUsername: 'DenizProRB' });
    r = await postApp(basePayload());
    assert.equal(r.status, 409);
    const dupDiscord = await r.json();
    assert.equal(dupDiscord.code, 'ROBLOX_ALREADY_REGISTERED');
    assert.equal(JSON.stringify(dupDiscord).includes('111222333'), false);

    // G) Çoklu hesap: başka ownerRef'in claim'inde varsa 409 (kim olduğu SIZMAZ)
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 55502 }) });
    database.claimSiteRobloxId('55502', 'm_other_owner');
    r = await postApp(basePayload());
    assert.equal(r.status, 409);
    const dupClaim = await r.json();
    assert.equal(dupClaim.code, 'ROBLOX_ALREADY_REGISTERED');
    assert.equal(JSON.stringify(dupClaim).includes('m_other_owner'), false);

    // H) Yetkili kanalı gönderim hatasında 503 STAFF_CHANNEL_UNAVAILABLE, kayıt OLUŞMAZ ve botun koyduğu claim geri alınır!
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 55503 }) });
    env = createMockDiscordEnv({ hasStaffChannel: true, staffSendThrows: true });
    r = await postApp(basePayload({ applicationId: makeAppId('a1'), ownerRef: 'm_rollback_user' }));
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'STAFF_CHANNEL_UNAVAILABLE');
    assert.equal(database.getSiteApplication(makeAppId('a1')), null, '503 sonrası DB kaydı oluşmamalı');
    assert.equal(database.getSiteRobloxClaim('55503'), null, '503 sonrası yeni claim geri alınmalı');

    // I) Başarılı başvuru (13-17 + veli onayı true; bot claim'i kendisi koyar; oyun sırası Roblox -> Minecraft)
    env = createMockDiscordEnv({ hasStaffChannel: true });
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 55504 }) });
    const okRes = await postApp(
      basePayload({
        applicationId: makeAppId('b1'),
        ownerRef: 'm_user_ok_1',
        ageGroup: '13-17',
        parentConsent: true,
        // Kişisel veri sızıntısı denemesi (asla saklanmamalı ve karta konmamalı!)
        email: 'gizli@example.com',
        googleName: 'Gizli Gerçek Ad',
        ip: '203.0.113.55',
      })
    );
    assert.equal(okRes.status, 201);
    const createdBody = await okRes.json();
    assert.equal(createdBody.applicationId, makeAppId('b1'));
    assert.equal(createdBody.status, 'pending');
    assert.equal(database.getSiteRobloxClaim('55504')?.ownerRef, 'm_user_ok_1');
    assert.equal(env.sentMessages.size, 1);
    assert.equal(env.createdThreads.length, 0, 'Google site üyesi için thread AÇILMAMALI');

    // J) Aynı applicationId tekrar gelirse -> idempotent 200, YENİ KART ATILMAZ!
    const idemRes = await postApp(
      basePayload({
        applicationId: makeAppId('b1'),
        ownerRef: 'm_user_ok_1',
        ageGroup: '13-17',
        parentConsent: true,
      })
    );
    assert.equal(idemRes.status, 200);
    const idemBody = await idemRes.json();
    assert.equal(idemBody.applicationId, makeAppId('b1'));
    assert.equal(idemBody.status, 'pending');
    assert.equal(env.sentMessages.size, 1, 'İdempotent tekrarda yeni kart atılmamalı');

    // K) Aynı ownerRef için farklı applicationId ile yeni başvuru -> 409 PENDING_EXISTS + mevcut applicationId
    const pendRes = await postApp(
      basePayload({
        applicationId: makeAppId('b2'),
        ownerRef: 'm_user_ok_1',
        ageGroup: '18+',
      })
    );
    assert.equal(pendRes.status, 409);
    const pendBody = await pendRes.json();
    assert.equal(pendBody.code, 'PENDING_EXISTS');
    assert.equal(pendBody.applicationId, makeAppId('b1'));

    // L) Aynı ownerRef'in önceden aldığı claim ile başvuru sorunsuz geçer
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 55505 }) });
    database.claimSiteRobloxId('55505', 'm_preclaimed');
    const preClaimRes = await postApp(
      basePayload({
        applicationId: makeAppId('b3'),
        ownerRef: 'm_preclaimed',
      })
    );
    assert.equal(preClaimRes.status, 201);
  } finally {
    await srv.close();
  }
});

// =========================================================================
// 3. YETKİLİ KARTI İÇERİĞİ VE KİŞİSEL VERİ AZALTMA
// =========================================================================

test('3. Yetkili kartı: Google etiketi, mavi renk, e-posta/IP yok, butonlar, Roblox bloğu, ping yok ve sınırlar', async () => {
  resetState();
  const env = createMockDiscordEnv({ hasStaffChannel: true });
  robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 88801 }) });
  const srv = await startTestServer(() => env.client);

  try {
    const appId = makeAppId('c1');
    const res = await fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({
        applicationId: appId,
        ownerRef: 'm_card_test',
        nickname: 'Kerem',
        accountName: 'Kerem | DenizProRB',
        ageGroup: '13-17',
        parentConsent: true,
        lang: 'tr',
        games: [
          { id: 'minecraft', username: 'Kerem_MC' },
          { id: 'roblox', username: 'DenizProRB' },
        ],
        email: 'kerem.gizli@gmail.com',
        googleName: 'Kerem Gerçek Soyad',
        ip: '198.51.100.77',
      }),
    });
    assert.equal(res.status, 201);

    const cardMsg = Array.from(env.sentMessages.values())[0];
    assert.deepEqual(cardMsg.allowedMentions, { parse: [] });
    const embedJson = cardMsg.embeds[0].toJSON();
    const fullStr = JSON.stringify(embedJson);

    assert.equal(embedJson.color, SITE_APP_CARD_COLOR);
    assert.equal(embedJson.title, '📋 Yeni Kayıt Başvurusu — 🌐 Google ile Giriş (Site Üyesi)');
    assert.match(embedJson.description, /Google hesabıyla giriş yaptı; Discord hesabı YOK/i);
    assert.match(fullStr, /13-17 \(veli\/vasi izni beyan etti ✔️\)/);
    assert.match(fullStr, /⚠️ Yeni hesap \(<30 gün\)/);
    assert.equal(embedJson.thumbnail?.url, 'https://tr.rbxcdn.com/mock-avatar/150/150/AvatarHeadshot/Png/noFilter');

    // Oyunlar games.config.js sırasıyla (Roblox önce, Minecraft sonra)
    const gamesField = embedJson.fields.find((f) => f.name.includes('Oyunlar'));
    assert.ok(gamesField);
    assert.ok(gamesField.value.indexOf('Roblox') < gamesField.value.indexOf('Minecraft'));

    // Kişisel veri azaltma: e-posta, Google gerçek adı ve IP NE kartta NE veritabanında YOK!
    const savedRec = database.getSiteApplication(appId);
    for (const secretPii of ['kerem.gizli@gmail.com', 'Kerem Gerçek Soyad', '198.51.100.77']) {
      assert.equal(fullStr.includes(secretPii), false, `Kartta PII ("${secretPii}") bulunmamalı`);
      assert.equal(JSON.stringify(savedRec).includes(secretPii), false, `DB'de PII ("${secretPii}") bulunmamalı`);
    }

    // Butonlar: Onayla, Reddet, Roblox Profili (Link)
    const rowBtns = cardMsg.components[0].toJSON().components;
    assert.equal(rowBtns.length, 3);
    assert.equal(rowBtns[0].custom_id, `sapp_ok:${appId}`);
    assert.equal(rowBtns[1].custom_id, `sapp_no:${appId}`);
    assert.equal(rowBtns[2].url, 'https://www.roblox.com/users/88801/profile');

    // Embed uzunluk sınırı
    assert.ok(fullStr.length < 6000);
    assert.ok(buildSiteApplicationEmbed(savedRec).toJSON().fields.every((f) => f.value.length <= 1024));
  } finally {
    await srv.close();
  }
});

// =========================================================================
// 4. ONAY / RED (YETKİ, ÇİFT KARAR, KİLİT, CLAIM BIRAKMA, MODAL, SİLİNMİŞ KART)
// =========================================================================

test('4. Onay / Red: yetki kontrolü, eşzamanlı kilit, çift karar engeli, claim koruma/bırakma, modal sanitize ve silinmiş kart toleransı', async () => {
  resetState();
  const env = createMockDiscordEnv({ hasStaffChannel: true });
  robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 91001 }) });
  const srv = await startTestServer(() => env.client);

  const staff1 = makeStaffMember('5001', { isStaff: true, displayName: 'Yetkili Can' });
  const staff2 = makeStaffMember('5002', { isStaff: true, displayName: 'Yetkili Ece' });
  const regularUser = makeStaffMember('5003', { isStaff: false, displayName: 'Normal Uye' });

  try {
    // 1. Başvuru oluştur (Onay senaryosu)
    const appApproveId = makeAppId('d1');
    let res = await fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({
        applicationId: appApproveId,
        ownerRef: 'm_approve_target',
        nickname: 'Mert',
        ageGroup: '18+',
        parentConsent: false,
        lang: 'tr',
        games: [{ id: 'roblox', username: 'DenizProRB' }],
      }),
    });
    assert.equal(res.status, 201);
    const approveCard = Array.from(env.sentMessages.values())[0];

    // A) Yetkisiz kullanıcı Onayla'ya basarsa ephemeral red
    const unauthInter = makeButtonInteraction({
      customId: `sapp_ok:${appApproveId}`,
      member: regularUser,
      guild: env.guild,
      message: approveCard,
    });
    await interactionCreateEvent.execute(unauthInter);
    assert.match(unauthInter.replies[0].content, /sadece Kayıt Yetkilileri/i);
    assert.equal(database.getSiteApplication(appApproveId).status, 'pending');

    // B) Eşzamanlı 2 yetkili aynı anda Onayla'ya basar -> yalnız biri kazanır, diğeri kilit uyarısı alır!
    const interA = makeButtonInteraction({
      customId: `sapp_ok:${appApproveId}`,
      member: staff1,
      guild: env.guild,
      message: approveCard,
      delayDeferMs: 40,
    });
    const interB = makeButtonInteraction({
      customId: `sapp_ok:${appApproveId}`,
      member: staff2,
      guild: env.guild,
      message: approveCard,
    });
    await Promise.all([interactionCreateEvent.execute(interA), interactionCreateEvent.execute(interB)]);

    const approvedApp = database.getSiteApplication(appApproveId);
    assert.equal(approvedApp.status, 'approved');
    assert.equal(approvedApp.decidedBy, staff1.id);
    assert.match(interB.replies[0].content, /başka bir yetkili şu an işlem yapıyor/i);

    // Onay sonrası: kart yeşile döner, butonlar kalkar, yetkili adı ETİKETSİZ yazılır, Roblox claim KALIR!
    const updatedApproveJson = approveCard.embeds[0].toJSON();
    assert.equal(updatedApproveJson.color, config.COLORS.SUCCESS);
    assert.match(updatedApproveJson.title, /✅ Onaylandı/);
    assert.equal(approveCard.components.length, 0);
    const staffField = updatedApproveJson.fields.find((f) => f.name.includes('Onaylayan'));
    assert.ok(staffField && staffField.value.includes('Yetkili Can'));
    assert.equal(staffField.value.includes('<@'), false, 'Onaylayan yetkili etiketsiz adla yazılmalı');
    assert.equal(database.getSiteRobloxClaim('91001')?.ownerRef, 'm_approve_target', 'Onayda claim KALMALI');

    // C) Zaten onaylanmış başvuruya tekrar basınca "zaten sonuçlanmış"
    const repeatInter = makeButtonInteraction({
      customId: `sapp_ok:${appApproveId}`,
      member: staff2,
      guild: env.guild,
      message: approveCard,
    });
    await interactionCreateEvent.execute(repeatInter);
    assert.match(repeatInter.replies[0].content, /zaten sonuçlanmış/i);

    // 2. Red senaryosu (modal doğrulama + claim bırakma)
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 91002 }) });
    const appRejectId = makeAppId('d2');
    res = await fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({
        applicationId: appRejectId,
        ownerRef: 'm_reject_target',
        nickname: 'Bora',
        ageGroup: '18+',
        parentConsent: false,
        lang: 'tr',
        games: [{ id: 'roblox', username: 'DenizProRB' }],
      }),
    });
    assert.equal(res.status, 201);
    assert.equal(database.getSiteRobloxClaim('91002')?.ownerRef, 'm_reject_target');

    // Reddet butonu modalı açar
    const rejBtnInter = makeButtonInteraction({
      customId: `sapp_no:${appRejectId}`,
      member: staff1,
      guild: env.guild,
    });
    await interactionCreateEvent.execute(rejBtnInter);
    assert.equal(rejBtnInter.modals.length, 1);
    assert.equal(rejBtnInter.modals[0].toJSON().custom_id, `sapp_no_modal:${appRejectId}`);

    // Geçersiz red sebepleri (<5 karakter, link, mention, küfür) reddedilir, başvuru pending kalır
    for (const badReason of ['kısa', 'Bak https://evil.com buraya', 'Hey @everyone reddedildi', 'bu siktir bir sebep']) {
      const badModal = makeModalInteraction({
        customId: `sapp_no_modal:${appRejectId}`,
        member: staff1,
        guild: env.guild,
        reasonValue: badReason,
      });
      await interactionCreateEvent.execute(badModal);
      assert.match(badModal.replies[0].content, /❌/);
      assert.equal(database.getSiteApplication(appRejectId).status, 'pending');
    }

    // Geçerli red sebebi -> status 'rejected', claim BIRAKILIR, kart kırmızıya döner!
    const okModal = makeModalInteraction({
      customId: `sapp_no_modal:${appRejectId}`,
      member: staff1,
      guild: env.guild,
      reasonValue: 'Oyun kullanıcı adı doğrulanamadı, lütfen tekrar kontrol edin.',
    });
    await interactionCreateEvent.execute(okModal);

    const rejectedApp = database.getSiteApplication(appRejectId);
    assert.equal(rejectedApp.status, 'rejected');
    assert.equal(rejectedApp.reason, 'Oyun kullanıcı adı doğrulanamadı, lütfen tekrar kontrol edin.');
    assert.equal(database.getSiteRobloxClaim('91002'), null, 'Reddedilince claim BIRAKILMALI');

    const rejectCard = env.sentMessages.get(rejectedApp.cardMessageId);
    assert.equal(rejectCard.embeds[0].toJSON().color, config.COLORS.DANGER);
    assert.match(rejectCard.embeds[0].toJSON().title, /✖️ Reddedildi/);
    assert.equal(rejectCard.components.length, 0);

    // 3. Kart mesajı silinmiş olsa bile onay çalışır ve yeni kart ATMAZ
    robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 91003 }) });
    const appDeletedCardId = makeAppId('d3');
    await fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({
        applicationId: appDeletedCardId,
        ownerRef: 'm_deleted_card_user',
        nickname: 'Selin',
        ageGroup: '18+',
        parentConsent: false,
        lang: 'tr',
        games: [{ id: 'cs2', username: 'SelinCS2' }],
      }),
    });
    const delRec = database.getSiteApplication(appDeletedCardId);
    const totalCardsBefore = env.sentMessages.size;
    env.sentMessages.delete(delRec.cardMessageId); // Kart Discord'dan silinmiş!

    const approveNoCard = makeButtonInteraction({
      customId: `sapp_ok:${appDeletedCardId}`,
      member: staff1,
      guild: env.guild,
      message: null,
    });
    await interactionCreateEvent.execute(approveNoCard);
    assert.equal(database.getSiteApplication(appDeletedCardId).status, 'approved');
    assert.equal(env.sentMessages.size, totalCardsBefore - 1, 'Silinmiş kart yerine yeni kart atılmamalı');
  } finally {
    await srv.close();
  }
});

// =========================================================================
// 5. DURUM SORGULAMA, TOPLU SORGU, GERİ ÇEKME, YETKİLER VE HIZ SINIRI
// =========================================================================

test('5. GET tekil/toplu sorgu (yetkili kimliği dönmez, 404), withdraw, aktör yetkileri (403) ve hız sınırı', async () => {
  resetState();
  const env = createMockDiscordEnv({ hasStaffChannel: true });
  robloxService.resolveUser = async () => ({ success: true, user: makeFakeRobloxUser({ id: 92001 }) });
  const srv = await startTestServer(() => env.client);

  try {
    const id1 = makeAppId('e1');
    const id2 = makeAppId('e2');
    const unknownId = makeAppId('ffff');

    await fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({
        applicationId: id1,
        ownerRef: 'm_q1',
        nickname: 'Arda',
        ageGroup: '18+',
        parentConsent: false,
        lang: 'tr',
        games: [{ id: 'roblox', username: 'DenizProRB' }],
      }),
    });
    await fetch(`${srv.baseUrl}/api/site-applications`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({
        applicationId: id2,
        ownerRef: 'm_q2',
        nickname: 'Kaan',
        ageGroup: '18+',
        parentConsent: false,
        lang: 'tr',
        games: [{ id: 'zula', username: 'KaanZula' }],
      }),
    });

    // Yetkili id2'yi reddetsin
    const staff = makeStaffMember('5100', { isStaff: true, displayName: 'Yetkili Cem' });
    await interactionCreateEvent.execute(
      makeModalInteraction({
        customId: `sapp_no_modal:${id2}`,
        member: staff,
        guild: env.guild,
        reasonValue: 'Kullanıcı adı eksik yazılmış.',
      })
    );

    // A) Tekil GET: yetkili kimliği (decidedBy) ASLA dönmez!
    const get2 = await fetch(`${srv.baseUrl}/api/site-applications/${id2}`, { headers: SITE_HEADERS });
    assert.equal(get2.status, 200);
    const body2 = await get2.json();
    assert.deepEqual(Object.keys(body2).sort(), ['decidedAt', 'expiresAt', 'id', 'reason', 'status']);
    assert.equal(body2.status, 'rejected');
    assert.equal(body2.reason, 'Kullanıcı adı eksik yazılmış.');
    assert.equal('decidedBy' in body2, false);
    assert.equal(JSON.stringify(body2).includes('5100'), false);

    // Bilinmeyen kimlik -> 404 UNKNOWN_APPLICATION
    const getMissing = await fetch(`${srv.baseUrl}/api/site-applications/${unknownId}`, { headers: SITE_HEADERS });
    assert.equal(getMissing.status, 404);
    assert.equal((await getMissing.json()).code, 'UNKNOWN_APPLICATION');

    // B) Toplu GET (?ids=...): 50 sınırı & yetkili kimliği yok
    const batchRes = await fetch(`${srv.baseUrl}/api/site-applications?ids=${id1},${id2},${unknownId}`, {
      headers: SITE_HEADERS,
    });
    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.applications.length, 2);
    assert.deepEqual(batchBody.missing, [unknownId]);
    assert.equal(JSON.stringify(batchBody).includes('5100'), false);

    const fiftyOne = Array.from({ length: 51 }, (_, i) => makeAppId(String(i + 100))).join(',');
    const tooManyRes = await fetch(`${srv.baseUrl}/api/site-applications?ids=${fiftyOne}`, { headers: SITE_HEADERS });
    assert.equal(tooManyRes.status, 400);
    assert.equal((await tooManyRes.json()).code, 'TOO_MANY_IDS');

    // C) Geri çekme (withdraw): pending -> withdrawn, kart güncellenir, claim bırakılır; zaten karara bağlanmışsa 409!
    assert.equal(database.getSiteRobloxClaim('92001')?.ownerRef, 'm_q1');
    const wdRes = await fetch(`${srv.baseUrl}/api/site-applications/${id1}/withdraw`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({ ownerRef: 'm_q1' }),
    });
    assert.equal(wdRes.status, 200);
    assert.equal((await wdRes.json()).status, 'withdrawn');
    assert.equal(database.getSiteRobloxClaim('92001'), null, 'Geri çekilince claim bırakılmalı');
    const wdCard = env.sentMessages.get(database.getSiteApplication(id1).cardMessageId);
    assert.match(wdCard.embeds[0].toJSON().title, /↩️ Başvuru Geri Çekildi/);
    assert.equal(wdCard.components.length, 0);

    // Zaten karara bağlanmış başvuruda withdraw -> 409
    const wdAgain = await fetch(`${srv.baseUrl}/api/site-applications/${id1}/withdraw`, {
      method: 'POST',
      headers: SITE_HEADERS,
      body: JSON.stringify({}),
    });
    assert.equal(wdAgain.status, 409);

    // D) Aktör yetkileri: discord ve site-guest TÜM site-applications uçlarında 403 ACTOR_NOT_ALLOWED!
    for (const headers of [DISCORD_HEADERS, GUEST_HEADERS]) {
      const rPost = await fetch(`${srv.baseUrl}/api/site-applications`, { method: 'POST', headers, body: '{}' });
      assert.equal(rPost.status, 403);
      assert.equal((await rPost.json()).code, 'ACTOR_NOT_ALLOWED');

      const rGet = await fetch(`${srv.baseUrl}/api/site-applications/${id1}`, { headers });
      assert.equal(rGet.status, 403);
      assert.equal((await rGet.json()).code, 'ACTOR_NOT_ALLOWED');

      const rBatch = await fetch(`${srv.baseUrl}/api/site-applications?ids=${id1}`, { headers });
      assert.equal(rBatch.status, 403);
      assert.equal((await rBatch.json()).code, 'ACTOR_NOT_ALLOWED');

      const rWd = await fetch(`${srv.baseUrl}/api/site-applications/${id1}/withdraw`, { method: 'POST', headers, body: '{}' });
      assert.equal(rWd.status, 403);
      assert.equal((await rWd.json()).code, 'ACTOR_NOT_ALLOWED');
    }

    // E) POST hız sınırı (dakikada 30 -> 31. istekte 429 RATE_LIMITED)
    resetSiteApplicationsRateLimiters();
    let got429 = false;
    for (let i = 0; i < 32; i++) {
      const rlRes = await fetch(`${srv.baseUrl}/api/site-applications/${unknownId}/withdraw`, {
        method: 'POST',
        headers: SITE_HEADERS,
        body: '{}',
      });
      if (rlRes.status === 429) {
        got429 = true;
        assert.equal((await rlRes.json()).code, 'RATE_LIMITED');
        break;
      }
    }
    assert.equal(got429, true, 'POST site-applications 30/dk hız sınırını uygulamalı');
  } finally {
    await srv.close();
  }
});

// =========================================================================
// 6. SÜRE DOLUMU, 30 GÜNLÜK VERİ TEMİZLİĞİ VE YENİDEN BAŞLATMA KALICILIĞI
// =========================================================================

test('6. Süre dolumu (30 gün pending -> expired + claim bırak), 30 gün sonra silme, kalıcılık ve eski butonlar', async () => {
  resetState();
  const env = createMockDiscordEnv({ hasStaffChannel: true });
  let fakeNow = 1_750_000_000_000;
  const logs = [];

  const svc = new SiteApplicationService({
    db: database,
    robloxService: {
      resolveUser: async () => ({ success: true, user: makeFakeRobloxUser({ id: 93001 }) }),
    },
    nowFn: () => fakeNow,
    logger: { log: (m) => logs.push(String(m)), warn: () => {}, error: () => {} },
  });

  // A) Pending başvuru oluştur
  const oldPendingId = makeAppId('f1');
  const submitRes = await svc.submitApplication({
    guild: env.guild,
    body: {
      applicationId: oldPendingId,
      ownerRef: 'm_expire_user',
      nickname: 'Yusuf',
      ageGroup: '18+',
      parentConsent: false,
      lang: 'tr',
      games: [{ id: 'roblox', username: 'DenizProRB' }],
    },
  });
  assert.equal(submitRes.ok, true);
  assert.equal(database.getSiteRobloxClaim('93001')?.ownerRef, 'm_expire_user');

  // 29 gün sonra -> hâlâ pending!
  fakeNow += 29 * 24 * 60 * 60 * 1000;
  let mRes = await svc.runMaintenance(env.guild);
  assert.equal(mRes.expiredCount, 0);
  assert.equal(database.getSiteApplication(oldPendingId).status, 'pending');

  // 30+ gün sonra -> expired, claim bırakıldı, kart "⌛ Süresi Doldu" oldu!
  fakeNow += 2 * 24 * 60 * 60 * 1000;
  mRes = await svc.runMaintenance(env.guild);
  assert.equal(mRes.expiredCount, 1);
  assert.equal(database.getSiteApplication(oldPendingId).status, 'expired');
  assert.equal(database.getSiteRobloxClaim('93001'), null, 'Süresi dolunca claim bırakılmalı');
  const expCard = env.sentMessages.get(database.getSiteApplication(oldPendingId).cardMessageId);
  assert.match(expCard.embeds[0].toJSON().title, /⌛ Süresi Doldu/);
  assert.equal(expCard.components.length, 0);

  // Konsol loglarında kullanıcı verisi (Yusuf / m_expire_user) ASLA yazılmamalı
  assert.ok(logs.some((l) => l.includes('süresiDolan=1')));
  assert.equal(logs.join('\n').includes('Yusuf'), false);
  assert.equal(logs.join('\n').includes('m_expire_user'), false);

  // Karara bağlandıktan 30 gün sonra kayıt kalıcı silinir (kişisel veri azaltma)
  fakeNow += DECIDED_RETENTION_MS + 1000;
  mRes = await svc.runMaintenance(env.guild);
  assert.equal(mRes.purgedCount, 1);
  assert.equal(database.getSiteApplication(oldPendingId), null, '30 gün sonra karara bağlanmış kayıt silinmeli');

  // B) Yeniden başlatma kalıcılığı (diskten taze DatabaseManager yükleme + buton çalışması + bulunamayan eski buton)
  const persistId = makeAppId('f2');
  const sub2 = await svc.submitApplication({
    guild: env.guild,
    body: {
      applicationId: persistId,
      ownerRef: 'm_persist_user',
      nickname: 'Emre',
      ageGroup: '18+',
      parentConsent: false,
      lang: 'tr',
      games: [{ id: 'cs2', username: 'EmreCS2' }],
    },
  });
  assert.equal(sub2.ok, true);

  // Yeni DatabaseManager örneği diskten okur -> siteApplications kaybolmaz!
  const reloadedDb = new DatabaseManager();
  const reloadedApp = reloadedDb.getSiteApplication(persistId);
  assert.ok(reloadedApp, 'Yeniden başlatma sonrası siteApplications diskten geri yüklenmeli');
  assert.equal(reloadedApp.applicant.nickname, 'Emre');
  assert.equal(reloadedApp.status, 'pending');

  // Yeniden başlatma sonrası butonlar çalışmaya devam eder
  const freshSvc = new SiteApplicationService({ db: reloadedDb, nowFn: () => fakeNow });
  const staff = makeStaffMember('5200', { isStaff: true, displayName: 'Yetkili Deniz' });
  const afterRestartInter = makeButtonInteraction({
    customId: `sapp_ok:${persistId}`,
    member: staff,
    guild: env.guild,
  });
  await freshSvc.handleButton(afterRestartInter);
  assert.equal(reloadedDb.getSiteApplication(persistId).status, 'approved');

  // Silinmiş/bulunamayan eski buton -> ephemeral "Bu başvuru bulunamadı"
  const staleBtnInter = makeButtonInteraction({
    customId: `sapp_ok:${oldPendingId}`,
    member: staff,
    guild: env.guild,
  });
  await freshSvc.handleButton(staleBtnInter);
  assert.match(staleBtnInter.replies[0].content, /Bu başvuru bulunamadı/i);

  assert.equal(PENDING_EXPIRE_MS, 30 * 24 * 60 * 60 * 1000);
  svc.shutdown();
  freshSvc.shutdown();
});
