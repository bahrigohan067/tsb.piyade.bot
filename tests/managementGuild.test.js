/**
 * Yönetim Sunucusu Taşıması Çift Sunucu (Dual-Guild) Kapsamlı Testleri (tests/managementGuild.test.js)
 *
 * Tüm testler canlı Discord bağlantısı olmadan yerel bellek içi sahte sunucularla çalışır.
 * Kapsam (Adım 8):
 * 1. Config, değişmeyen crossGuild/staffChannels SHA-256 doğrulaması ve sıfır eski kanal kimliği kod taraması
 * 2. Açılış yönetim kanalı doğrulaması, eksik kanal saatte 1 uyarı ve çökmeme
 * 3. Kayıt onay/red akışının (Discord + Site) yönetim sunucusundan ana sunucuya etki etmesi (K1, K2, K3)
 * 4. Uyarı paneli tek kopya, /uyari-panel ve 🔍 Üye Bul akışı (fetch/search/çoklu seçim) + K2/K3
 * 5. Yasaklı kelime logu (K3 + yönetim sunucusu muafiyeti), denetim logu ve yönetici komutları K1/K2
 * 6. Shopier STORE_MODE ('everyone' | 'roles' | 'none'), ana sunucu buton yetkisi ve silinmiş eski kanal toleransı
 * 7. Bekleyen Discord ve Site kartlarının idempotent açılış taşıması (.bak-yonetim-tasima yedeği dahil)
 * 8. channelDelete (eski kanal silinmesi) koruması ve Piyade AI çift sunucu görünürlük + link temizleme testleri
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType, Collection, PermissionFlagsBits } = require('discord.js');

// Canlı data/database.json kirlenmesini önlemek için izole geçici klasör
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-mgmt-guild-test-'));
process.env.DATA_DIR = tempDataDir;

const config = require('../config');
const gamesConfig = require('../games.config');
const database = require('../src/utils/database');
const { validateManagementChannelsOnStartup } = require('../src/events/ready');
const { getStaffChannel } = require('../src/utils/staffChannels');
const interactionHandler = require('../src/events/interactionCreate');
const { SiteApplicationService, BTN_APPROVE_PREFIX } = require('../src/services/siteApplicationService');
const { createRegistrationApplication, resolveRegistrationPing } = require('../src/services/registrationService');
const { migratePendingCardsToManagement } = require('../src/services/managementMigration');
const warningManager = require('../src/utils/warningManager');
const uyariPanelCmd = require('../src/commands/uyariPanel');
const sesAktarmaCmd = require('../src/commands/sesAktarma');
const dilSifirlaCmd = require('../src/commands/dilSifirla');
const kayitDuzenleCmd = require('../src/commands/kayitDuzenle');
const moderationManager = require('../src/utils/moderationManager');
const { resolveAuditLogChannel, resolveManagementAlertMentions } = require('../src/api/utils/auditLogger');
const { resolveStorePing } = require('../src/integrations/shopier/format');
const { ShopierNotifier } = require('../src/integrations/shopier/notifier');
const { ShopierStateStore } = require('../src/integrations/shopier/state');
const channelDeleteEvent = require('../src/events/channelDelete');
const { KnowledgeRegistry, resolveViewerAccess } = require('../src/ai/registry');
const { sanitizeAiOutput } = require('../src/ai/security');
const integrationsConfig = require('../config/integrations.config');

test.before(() => {
  database.init();
});

test.after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {}
});

function sha256Normalized(relPath) {
  const full = path.join(__dirname, '..', relPath);
  const raw = fs.readFileSync(full, 'utf8').replace(/\r/g, '').trimEnd();
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function makePerms(allowAll = true, extraDenied = []) {
  const deniedSet = new Set(extraDenied);
  return {
    has: (bit) => (deniedSet.has(bit) ? false : allowAll),
  };
}

function makeMember({ id, displayName, username, roleIds = [], isAdmin = false, highestPos = 10, onSend = null }) {
  const roleMap = new Collection();
  for (const rid of roleIds) {
    roleMap.set(String(rid), { id: String(rid), name: `Role-${rid}`, position: highestPos });
  }
  const member = {
    id: String(id),
    displayName: displayName || username || String(id),
    joinedTimestamp: Date.now() - 86400000,
    permissions: {
      has: (bit) => Boolean(isAdmin && bit === PermissionFlagsBits.Administrator),
    },
    user: {
      id: String(id),
      username: username || `user_${id}`,
      globalName: displayName || username || String(id),
      tag: `${username || `user_${id}`}#0001`,
      displayAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png',
      createdTimestamp: Date.now() - 86400000 * 60,
      send: async (p) => {
        if (onSend) onSend(p);
        return { id: `dm_${Date.now()}` };
      },
    },
    roles: {
      cache: roleMap,
      highest: { position: highestPos },
      add: async (rId) => {
        const key = String(rId?.id || rId);
        roleMap.set(key, { id: key, name: `Role-${key}`, position: 10 });
      },
      remove: async (rId) => {
        const key = String(rId?.id || rId);
        roleMap.delete(key);
      },
    },
    setNickname: async (nick) => {
      member.displayName = nick;
      return member;
    },
  };
  return member;
}

function createDualGuildMock({
  includeAllMgmtChannels = true,
  mentionEveryone = true,
  mainMembersList = [],
  mgmtMembersList = [],
} = {}) {
  const mainChannels = new Collection();
  const mgmtChannels = new Collection();
  const globalChannels = new Collection();

  const makeMockChannel = (id, guildRef, name, type = ChannelType.GuildText, deniedPerms = []) => {
    const sent = [];
    const msgs = new Collection();
    let seq = 100;
    const ch = {
      id: String(id),
      guildId: String(guildRef.id),
      guild: guildRef,
      name,
      type,
      url: `https://discord.com/channels/${guildRef.id}/${id}`,
      sent,
      messages: {
        cache: msgs,
        fetch: async (arg) => {
          if (typeof arg === 'string') return msgs.get(arg) || null;
          return msgs;
        },
      },
      threads: {
        create: async ({ name: tName }) => {
          const tid = `th_${++seq}`;
          const thSent = [];
          const th = {
            id: tid,
            guildId: String(guildRef.id),
            name: tName,
            url: `https://discord.com/channels/${guildRef.id}/${tid}`,
            sent: thSent,
            members: { add: async () => {} },
            send: async (p) => {
              thSent.push(p);
              return { id: `tmsg_${++seq}` };
            },
            delete: async () => {
              th.deleted = true;
            },
          };
          mainChannels.set(tid, th);
          globalChannels.set(tid, th);
          return th;
        },
      },
      permissionsFor: () => makePerms(true, deniedPerms),
      send: async (payload) => {
        const mid = `msg_${++seq}`;
        const normEmbeds = (payload.embeds || []).map((e) => {
          const json = typeof e?.toJSON === 'function' ? e.toJSON() : e;
          return { ...json, data: e?.data || json, toJSON: () => json };
        });
        const msgObj = {
          id: mid,
          author: { id: 'bot_user_1' },
          channelId: String(id),
          guildId: String(guildRef.id),
          channel: ch,
          embeds: normEmbeds,
          components: payload.components || [],
          content: payload.content || '',
          editCalled: 0,
          deleted: false,
          edit: async (nextPayload) => {
            msgObj.editCalled += 1;
            if (nextPayload.embeds) {
              msgObj.embeds = nextPayload.embeds.map((e) => {
                const json = typeof e?.toJSON === 'function' ? e.toJSON() : e;
                return { ...json, data: e?.data || json, toJSON: () => json };
              });
            }
            if (nextPayload.components) msgObj.components = nextPayload.components;
            if (nextPayload.content !== undefined) msgObj.content = nextPayload.content;
            return msgObj;
          },
          delete: async () => {
            msgObj.deleted = true;
            msgs.delete(mid);
          },
          reply: async (replyPayload) => {
            sent.push({ replyTo: mid, ...replyPayload });
            return { id: `rep_${++seq}` };
          },
        };
        sent.push(payload);
        msgs.set(mid, msgObj);
        return msgObj;
      },
    };
    return ch;
  };

  const mainRoles = new Collection([
    [config.ROLES.VERIFIED, { id: config.ROLES.VERIFIED, name: 'Hesabı Onaylı', position: 15 }],
    [config.ROLES.CENGAVER, { id: config.ROLES.CENGAVER, name: 'Cengaver', position: 14 }],
    [config.ROLES.MALE, { id: config.ROLES.MALE, name: 'Erkek', position: 12 }],
    [config.ROLES.FEMALE, { id: config.ROLES.FEMALE, name: 'Kız', position: 12 }],
    [config.ROLES.UNREGISTERED, { id: config.ROLES.UNREGISTERED, name: 'Kayıtsız', position: 5 }],
    [config.ROLES.STAFF_GENERAL, { id: config.ROLES.STAFF_GENERAL, name: 'Yetkili', position: 30 }],
    [config.ROLES.TRYOUT_STAFF, { id: config.ROLES.TRYOUT_STAFF, name: 'Yönetmenlik', position: 40 }],
    [config.ROLES.DEVELOPER, { id: config.ROLES.DEVELOPER, name: 'Developer', position: 50 }],
  ]);
  for (const g of gamesConfig.GAMES || []) {
    if (g.roleId) mainRoles.set(g.roleId, { id: g.roleId, name: g.name.tr, position: 11 });
  }

  const mainMembers = new Collection();
  const mgmtMembers = new Collection();
  for (const m of mgmtMembersList) mgmtMembers.set(String(m.id), m);

  const client = {
    user: { id: 'bot_user_1' },
    guilds: { cache: new Collection() },
    channels: {
      cache: globalChannels,
      fetch: async (id) => globalChannels.get(String(id)) || null,
    },
    users: {
      fetch: async (id) => mainMembers.get(String(id))?.user || null,
    },
  };

  const mainGuild = {
    id: String(config.GUILD_ID),
    name: 'Ana Sunucu',
    ownerId: 'owner_main_1',
    client,
    roles: {
      cache: mainRoles,
      fetch: async () => mainRoles,
      create: async ({ name }) => {
        const rid = `role_${name}`;
        const r = { id: rid, name, position: 10 };
        mainRoles.set(rid, r);
        return r;
      },
    },
    members: {
      me: { id: 'bot_user_1', permissions: makePerms(true) },
      cache: mainMembers,
      fetch: async (id) => mainMembers.get(String(id)) || null,
      search: async ({ query }) => {
        const q = String(query || '').toLowerCase();
        const found = new Collection();
        for (const [id, m] of mainMembers.entries()) {
          if (
            m.displayName.toLowerCase().includes(q) ||
            m.user.username.toLowerCase().includes(q)
          ) {
            found.set(id, m);
          }
        }
        return found;
      },
    },
    channels: {
      cache: mainChannels,
      fetch: async (id) => mainChannels.get(String(id)) || null,
    },
  };

  const mgmtRoles = new Collection([
    ['mgmt_admin_only', { id: 'mgmt_admin_only', name: 'YonetimAdmin', position: 99 }],
  ]);

  const mgmtGuild = {
    id: String(config.MANAGEMENT_GUILD_ID),
    name: 'Yönetim Sunucusu',
    ownerId: 'owner_mgmt_only',
    client,
    roles: { cache: mgmtRoles, fetch: async () => mgmtRoles },
    members: {
      me: { id: 'bot_user_1', permissions: makePerms(true) },
      cache: mgmtMembers,
      fetch: async (id) => mgmtMembers.get(String(id)) || null,
    },
    channels: {
      cache: mgmtChannels,
      fetch: async (id) => mgmtChannels.get(String(id)) || null,
    },
  };

  client.guilds.cache.set(mainGuild.id, mainGuild);
  client.guilds.cache.set(mgmtGuild.id, mgmtGuild);

  for (const m of mainMembersList) {
    if (!m.guild) m.guild = mainGuild;
    mainMembers.set(String(m.id), m);
  }

  // Ana sunucu genel kanalları
  const registerCh = makeMockChannel(config.CHANNELS.REGISTER, mainGuild, 'kayıt');
  const warningLogCh = makeMockChannel(config.CHANNELS.WARNING_LOG, mainGuild, 'uyarılar');
  const commandsCh = makeMockChannel(config.CHANNELS.COMMANDS, mainGuild, 'bot-komut');
  const chatCh = makeMockChannel('1559315565615521823', mainGuild, 'sohbet');
  for (const c of [registerCh, warningLogCh, commandsCh, chatCh]) {
    mainChannels.set(c.id, c);
    globalChannels.set(c.id, c);
  }

  // Yönetim sunucusu yetkili kanalları
  if (includeAllMgmtChannels) {
    const regAppCh = makeMockChannel(config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS, mgmtGuild, 'kayıt-onay');
    const warnPanelCh = makeMockChannel(config.STAFF_CHANNELS.WARNING_PANEL, mgmtGuild, 'uyarı-panel');
    const bannedLogCh = makeMockChannel(config.STAFF_CHANNELS.BANNED_WORDS_LOG, mgmtGuild, 'yasaklı-kelime');
    const auditLogCh = makeMockChannel(config.STAFF_CHANNELS.AUDIT_LOG, mgmtGuild, 'denetim-logları');
    const storeCh = makeMockChannel(
      config.STAFF_CHANNELS.STORE_NOTIFICATIONS,
      mgmtGuild,
      'genel',
      ChannelType.GuildText,
      mentionEveryone ? [] : [PermissionFlagsBits.MentionEveryone]
    );
    for (const c of [regAppCh, warnPanelCh, bannedLogCh, auditLogCh, storeCh]) {
      mgmtChannels.set(c.id, c);
      globalChannels.set(c.id, c);
    }
  }

  return { client, mainGuild, mgmtGuild, mainChannels, mgmtChannels, mainMembers, mgmtMembers };
}

test('1. Yapılandırma, dokunulmayan SHA-256 dosyalar ve sıfır eski kanal kimliği kod taraması', () => {
  assert.equal(config.MANAGEMENT_GUILD_ID, '1581738878061256948');
  assert.deepEqual(config.STAFF_CHANNELS, {
    REGISTRATION_APPLICATIONS: '1581741748294779021',
    BANNED_WORDS_LOG: '1581742056806547628',
    WARNING_PANEL: '1581742664708137161',
    STORE_NOTIFICATIONS: '1581743616634654801',
    AUDIT_LOG: '1582445776217448499',
  });

  for (const oldKey of ['STAFF_APPROVAL', 'PROFANITY_LOG', 'WARNING_PANEL', 'WEB_AUDIT_LOG', 'REGISTRATION_EDIT_LOG']) {
    assert.equal(Object.prototype.hasOwnProperty.call(config.CHANNELS, oldKey), false, `CHANNELS.${oldKey} kaldırılmış olmalı`);
  }

  // Adım 1b: crossGuild.js ve staffChannels.js birebir SHA-256 korunmuş olmalı
  assert.equal(
    sha256Normalized('src/utils/crossGuild.js'),
    'bc72527b364cfae862857dd1a218de35d7c6c5e481469940207f673715c5721f'
  );
  assert.equal(
    sha256Normalized('src/utils/staffChannels.js'),
    '75c64351a6f9d878074b94d707ed0506dcae6703e68ea788b45f74cf800415af'
  );

  // Kod taraması: index.js, config/, src/ içinde eski 5 kimlik ASLA olmamalı
  const oldIds = Object.values(config.LEGACY_STAFF_CHANNELS);
  assert.equal(oldIds.length, 5);
  const scanRoots = [
    path.join(__dirname, '..', 'index.js'),
    path.join(__dirname, '..', 'config'),
    path.join(__dirname, '..', 'src'),
  ];
  const collectJs = (p) => {
    if (fs.statSync(p).isFile()) return p.endsWith('.js') ? [p] : [];
    return fs.readdirSync(p, { withFileTypes: true }).flatMap((e) => collectJs(path.join(p, e.name)));
  };
  for (const jsFile of scanRoots.flatMap(collectJs)) {
    const content = fs.readFileSync(jsFile, 'utf8');
    for (const oldId of oldIds) {
      assert.equal(content.includes(oldId), false, `Eski kanal ID ${oldId} şurada kalmamalı: ${jsFile}`);
    }
  }
});

test('2. Açılış doğrulaması, eksik kanalda saatte 1 uyarı ve çökmeden çalışma', async () => {
  const fullEnv = createDualGuildMock({ includeAllMgmtChannels: true, mentionEveryone: true });
  const logs = [];
  const warns = [];
  const resOk = await validateManagementChannelsOnStartup(fullEnv.client, config, {
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  assert.equal(resOk.okCount, 5);
  assert.equal(resOk.summaryText, '5/5 kanal erişilebilir');
  assert.equal(warns.length, 0);

  // Eksik kanallarda çökmeden uyarı vermeli ve saatte en fazla 1 uyarı basmalı
  const brokenEnv = createDualGuildMock({ includeAllMgmtChannels: false });
  const origWarn = console.warn;
  const capturedWarns = [];
  console.warn = (...args) => capturedWarns.push(args.join(' '));
  try {
    const chNull = await getStaffChannel(brokenEnv.client, config, 'AUDIT_LOG');
    assert.equal(chNull, null);
    const a1 = await resolveAuditLogChannel(brokenEnv.client, brokenEnv.mainGuild);
    const a2 = await resolveAuditLogChannel(brokenEnv.client, brokenEnv.mainGuild);
    assert.equal(a1, null);
    assert.equal(a2, null);
    const auditWarns = capturedWarns.filter((w) => w.includes('WEB AUDIT LOG'));
    assert.equal(auditWarns.length, 1, 'Eksik denetim kanalı uyarısı saatte en fazla 1 kez basılmalı');
  } finally {
    console.warn = origWarn;
  }
});

test('3. Kayıt Onay/Red (Discord & Site): yönetim sunucusu rolü yetmez (K2), işlem ana sunucuya uygulanır (K1/K3)', async () => {
  const applicant = makeMember({
    id: 'app_u_1',
    displayName: 'Arda',
    username: 'arda01',
    roleIds: [config.ROLES.UNREGISTERED],
  });
  const mainStaff = makeMember({
    id: 'staff_main_1',
    displayName: 'ModAyse',
    username: 'mod_ayse',
    roleIds: [config.ROLES.STAFF_GENERAL],
  });
  const mgmtOnlyAdmin = makeMember({
    id: 'fake_mgmt_admin_1',
    displayName: 'SadeceYonetimAdmin',
    username: 'mgmt_only',
    roleIds: ['mgmt_admin_only'],
    isAdmin: true,
  });

  const env = createDualGuildMock({
    mainMembersList: [applicant, mainStaff],
    mgmtMembersList: [mainStaff, mgmtOnlyAdmin],
  });

  // Başvuru oluştur -> kart yönetim sunucusundaki Kayıt Onay kanalına K3 biçimiyle gitmeli
  const createRes = await createRegistrationApplication({
    guild: env.mainGuild,
    member: applicant,
    user: applicant.user,
    name: 'Arda',
    gender: 'male',
    games: [{ id: 'cs2', username: 'ArdaCS' }],
  });
  assert.equal(createRes.success, true);

  const regAppCh = env.mgmtChannels.get(config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS);
  assert.equal(regAppCh.sent.length, 1);
  // Kayıt Onay kanalında yönetim sunucusu yetkili rolü etiketlenmeli
  assert.ok(config.MANAGEMENT_PING.REGISTRATION_ROLE_IDS.includes('1582154044053397656'));
  assert.equal(regAppCh.sent[0].content, '<@&1582154044053397656>');
  assert.deepEqual(regAppCh.sent[0].allowedMentions, {
    parse: [],
    roles: ['1582154044053397656'],
  });
  assert.deepEqual(resolveRegistrationPing({ MANAGEMENT_PING: { REGISTRATION_ROLE_IDS: [] } }), {
    content: undefined,
    allowedMentions: { parse: [], roles: [] },
  });
  const cardMsg = regAppCh.messages.cache.first();
  const cardJson = cardMsg.embeds[0].toJSON();
  const discordField = cardJson.fields.find((f) => f.name.includes('Discord'));
  const threadField = cardJson.fields.find((f) => f.name.includes('Özel Kayıt Odası'));
  assert.ok(discordField.value.includes('<@app_u_1>'));
  assert.ok(discordField.value.includes('@arda01'));
  assert.ok(threadField.value.includes(`https://discord.com/channels/${config.GUILD_ID}/`));

  // K2: Yönetim sunucusunda Administrator olup ANA sunucuda yetkisi olmayan kişi reddedilmeli
  const unauthReplies = [];
  await interactionHandler.handleApprove(
    {
      client: env.client,
      guild: env.mgmtGuild,
      user: mgmtOnlyAdmin.user,
      member: mgmtOnlyAdmin,
      message: cardMsg,
      reply: async (p) => unauthReplies.push(p),
      deferReply: async () => {},
      editReply: async () => {},
    },
    applicant.id
  );
  assert.equal(unauthReplies.length, 1);
  assert.match(unauthReplies[0].content, /ana sunucuda yetkili/i);

  // K1: Ana sunucu yetkilisi yönetim sunucusundan ONAYLA'ya basınca ANA sunucu üyesine rol + nick verir
  const okReplies = [];
  await interactionHandler.handleApprove(
    {
      client: env.client,
      guild: env.mgmtGuild,
      user: mainStaff.user,
      member: makeMember({ id: mainStaff.id, roleIds: [] }), // yönetim sunucusunda hiç rolü olmasa bile!
      message: cardMsg,
      reply: async (p) => okReplies.push(p),
      deferReply: async () => {},
      editReply: async (p) => okReplies.push(p),
    },
    applicant.id
  );
  assert.equal(applicant.roles.cache.has(config.ROLES.VERIFIED), true);
  assert.equal(applicant.roles.cache.has(config.ROLES.UNREGISTERED), false);
  assert.equal(applicant.displayName, 'Arda');
  assert.equal(cardMsg.editCalled, 1);

  // Ana sunucudan çıkmış üye için "ana sunucuda bulunamadı" mesajı dönmeli
  const leaverId = 'leaver_u_2';
  database.setActiveApplication(leaverId, {
    threadId: 'th_missing',
    displayName: 'Cikan',
    gender: 'E',
    games: [{ id: 'cs2', username: 'CikanCS' }],
    staffChannelId: regAppCh.id,
    staffMessageId: cardMsg.id,
  });
  const missingReplies = [];
  await interactionHandler.handleApprove(
    {
      client: env.client,
      guild: env.mgmtGuild,
      user: mainStaff.user,
      member: makeMember({ id: mainStaff.id, roleIds: [] }),
      message: cardMsg,
      reply: async (p) => missingReplies.push(p),
      deferReply: async () => {},
      editReply: async (p) => missingReplies.push(p),
    },
    leaverId
  );
  assert.match(missingReplies[0].content, /ana sunucuda bulunamadı/i);

  // Site Google Başvurusu K2 testi: yönetim sunucusu Admin yetmez, ana sunucu yetkilisi onaylar
  const siteSvc = new SiteApplicationService({ db: database, config });
  await siteSvc.initForGuild(env.mainGuild, env.client);
  const submitSite = await siteSvc.submitApplication({
    guild: env.mainGuild,
    body: {
      applicationId: `ga_${'a'.repeat(24)}`,
      ownerRef: 'm_dual_1',
      nickname: 'SiteUyesi',
      ageGroup: '18+',
      parentConsent: false,
      lang: 'tr',
      games: [{ id: 'cs2', username: 'SiteCS' }],
    },
  });
  assert.equal(submitSite.ok, true);
  const siteUnauth = [];
  await siteSvc.handleButton({
    customId: `${BTN_APPROVE_PREFIX}${submitSite.data.applicationId}`,
    client: env.client,
    guild: env.mgmtGuild,
    user: mgmtOnlyAdmin.user,
    member: mgmtOnlyAdmin,
    reply: async (p) => siteUnauth.push(p),
  });
  assert.match(siteUnauth[0].content, /ana sunucuda yetkili/i);

  const siteAuth = [];
  await siteSvc.handleButton({
    customId: `${BTN_APPROVE_PREFIX}${submitSite.data.applicationId}`,
    client: env.client,
    guild: env.mgmtGuild,
    user: mainStaff.user,
    member: makeMember({ id: mainStaff.id, roleIds: [] }),
    reply: async (p) => siteAuth.push(p),
    deferReply: async () => {},
    editReply: async (p) => siteAuth.push(p),
  });
  assert.equal(database.getSiteApplication(submitSite.data.applicationId).status, 'approved');
  siteSvc.shutdown();
});

test('4. Uyarı Paneli (/uyari-panel tek kopya) ve 🔍 Üye Bul akışı (fetch/search/çoklu) + K2', async () => {
  const mainDev = makeMember({
    id: 'dev_main_1',
    displayName: 'DevAli',
    username: 'devali',
    roleIds: [config.ROLES.DEVELOPER],
    highestPos: 60,
  });
  const targetA = makeMember({
    id: '1559313292651008091',
    displayName: 'Deniz Alpha',
    username: 'deniz_a',
    highestPos: 5,
  });
  const targetB = makeMember({
    id: '1559313292651008092',
    displayName: 'Deniz Beta',
    username: 'deniz_b',
    highestPos: 5,
  });
  const mgmtOnlyAdmin = makeMember({
    id: 'mgmt_fake_2',
    displayName: 'SahteAdmin',
    username: 'sahte_2',
    roleIds: ['mgmt_admin_only'],
    isAdmin: true,
  });

  const env = createDualGuildMock({
    mainMembersList: [mainDev, targetA, targetB],
    mgmtMembersList: [mainDev, mgmtOnlyAdmin],
  });

  // /uyari-panel: yönetim-only Admin reddedilir, ana sunucu Developer kurar ve ikinci çağrıda TEK kopya günceller
  const devReplies = [];
  await uyariPanelCmd.execute({
    client: env.client,
    guild: env.mgmtGuild,
    guildId: env.mgmtGuild.id,
    user: mainDev.user,
    member: makeMember({ id: mainDev.id, roleIds: [] }),
    deferReply: async () => {},
    editReply: async (p) => devReplies.push(p),
    reply: async (p) => devReplies.push(p),
  });
  await uyariPanelCmd.execute({
    client: env.client,
    guild: env.mgmtGuild,
    guildId: env.mgmtGuild.id,
    user: mainDev.user,
    member: makeMember({ id: mainDev.id, roleIds: [] }),
    deferReply: async () => {},
    editReply: async (p) => devReplies.push(p),
    reply: async (p) => devReplies.push(p),
  });

  const warnPanelCh = env.mgmtChannels.get(config.STAFF_CHANNELS.WARNING_PANEL);
  assert.equal(warnPanelCh.messages.cache.size, 1, 'Uyarı Paneli tek mesaj olarak korunmalı');
  assert.equal(warnPanelCh.messages.cache.first().editCalled, 1);

  // K2: yönetim sunucusu Admin'i 🔍 Üye Bul butonuna basarsa reddedilir
  const findDenied = [];
  await warningManager.handleWarningFindButton(
    {
      client: env.client,
      guild: env.mgmtGuild,
      user: mgmtOnlyAdmin.user,
      member: mgmtOnlyAdmin,
      reply: async (p) => findDenied.push(p),
    },
    'verbal'
  );
  assert.match(findDenied[0].content, /ana sunucuda yetkili/i);

  // 🔍 Üye Bul Modal: tek kullanıcı ID eşleşmesinde doğrudan btn_warn_open düğmesi döner
  const singleRes = [];
  await warningManager.handleWarningFindModalSubmit(
    {
      client: env.client,
      guild: env.mgmtGuild,
      user: mainDev.user,
      member: makeMember({ id: mainDev.id, roleIds: [] }),
      fields: { getTextInputValue: () => targetA.id },
      deferReply: async () => {},
      editReply: async (p) => singleRes.push(p),
      reply: async (p) => singleRes.push(p),
    },
    'verbal'
  );
  const singleBtnIds = singleRes[0].components[0].toJSON().components.map((c) => c.custom_id);
  assert.ok(singleBtnIds.includes(`btn_warn_open:verbal:${targetA.id}`));

  // 🔍 Üye Bul Modal: isim sorgusunda çoklu sonuç varsa StringSelect (select_warn_pick) döner
  const multiRes = [];
  await warningManager.handleWarningFindModalSubmit(
    {
      client: env.client,
      guild: env.mgmtGuild,
      user: mainDev.user,
      member: makeMember({ id: mainDev.id, roleIds: [] }),
      fields: { getTextInputValue: () => 'Deniz' },
      deferReply: async () => {},
      editReply: async (p) => multiRes.push(p),
      reply: async (p) => multiRes.push(p),
    },
    'official'
  );
  assert.equal(multiRes[0].components[0].toJSON().components[0].custom_id, 'select_warn_pick:official');
});

test('5. Yasaklı kelime logu (K3 + yönetim sunucusu muafiyeti), alert ping ve admin komutları K1/K2', async () => {
  const mainDev = makeMember({
    id: 'dev_cmd_1',
    displayName: 'DevCan',
    username: 'devcan',
    roleIds: [config.ROLES.DEVELOPER],
    highestPos: 60,
  });
  const offender = makeMember({
    id: 'offender_1',
    displayName: 'Kufurcu',
    username: 'kufurcu',
    roleIds: [config.ROLES.CENGAVER],
  });
  const mgmtOnlyMember = makeMember({
    id: 'mgmt_only_3',
    displayName: 'SahteDev',
    username: 'sahtedev',
    roleIds: ['mgmt_admin_only'],
    isAdmin: true,
  });

  const env = createDualGuildMock({
    mainMembersList: [mainDev, offender],
    mgmtMembersList: [mainDev, mgmtOnlyMember],
  });

  // Yasaklı kelime yönetim sunucusunda tetiklenirse görmezden gelinmeli
  const bannedLogCh = env.mgmtChannels.get(config.STAFF_CHANNELS.BANNED_WORDS_LOG);
  await moderationManager.moderateMessage({
    id: 'm_mgmt_skip',
    channelId: config.STAFF_CHANNELS.WARNING_PANEL,
    guild: env.mgmtGuild,
    client: env.client,
    author: mainDev.user,
    member: mainDev,
    content: 'orospu',
  });
  assert.equal(bannedLogCh.sent.length, 0, 'Yönetim sunucusu mesajları yasaklı kelimeye loglanmamalı');

  // Ana sunucuda uygunsuz kelime -> BANNED_WORDS_LOG'a K3 tam bağlantısıyla log düşmeli
  const chatCh = env.mainChannels.get('1559315565615521823');
  await moderationManager.moderateMessage({
    id: 'm_main_bad',
    channelId: chatCh.id,
    channel: chatCh,
    url: `https://discord.com/channels/${config.GUILD_ID}/${chatCh.id}/m_main_bad`,
    createdTimestamp: Date.now(),
    guild: env.mainGuild,
    client: env.client,
    author: offender.user,
    member: offender,
    content: 'orospu çocuğu test',
  });
  assert.equal(bannedLogCh.sent.length, 1);
  assert.ok(config.MANAGEMENT_PING.BANNED_WORDS_ROLE_IDS.includes('1582154044053397656'));
  assert.ok(String(bannedLogCh.sent[0].content || '').includes('<@&1582154044053397656>'));
  assert.deepEqual(bannedLogCh.sent[0].allowedMentions, {
    parse: [],
    roles: ['1582154044053397656'],
  });
  const modEmbed = bannedLogCh.sent[0].embeds[0].toJSON();
  const chanField = modEmbed.fields.find((f) => f.name.includes('Kanal'));
  assert.ok(chanField.value.includes(`https://discord.com/channels/${config.GUILD_ID}/1559315565615521823`));
  assert.equal(/<#[0-9]+>/.test(chanField.value), false, 'Yönetim logunda <#kanal> etiketi olmamalı');

  // Alert ping boşken allowedMentions.parse [] olmalı
  const emptyAlert = resolveManagementAlertMentions({ MANAGEMENT_PING: { ALERT_ROLE_IDS: [] } });
  assert.deepEqual(emptyAlert.allowedMentions, { parse: [] });
  assert.equal(emptyAlert.prefix, '');

  // Yönetim sunucusundan /ses-aktarma ve /dil-sifirla ve /kayıt-düzenle K2 + K1 testi
  const deniedSes = [];
  await sesAktarmaCmd.execute({
    client: env.client,
    guild: env.mgmtGuild,
    user: mgmtOnlyMember.user,
    member: mgmtOnlyMember,
    options: { getString: () => 'show' },
    reply: async (p) => deniedSes.push(p),
  });
  assert.match(deniedSes[0].content, /sadece Developer/i);

  const deniedEdit = [];
  await kayitDuzenleCmd.execute({
    client: env.client,
    guild: env.mgmtGuild,
    user: mgmtOnlyMember.user,
    member: mgmtOnlyMember,
    options: { getUser: () => offender.user },
    reply: async (p) => deniedEdit.push(p),
  });
  assert.match(deniedEdit[0].content, /sadece Developer/i);

  // /dil-sifirla yönetim sunucusundan ana sunucu Developer'ı ile çalışınca AUDIT_LOG'a log yazar ve ANA sunucuda rol arar
  database.setUserLang(offender.id, 'en');
  const dilOk = [];
  await dilSifirlaCmd.execute({
    client: env.client,
    guild: env.mgmtGuild,
    user: mainDev.user,
    member: makeMember({ id: mainDev.id, roleIds: [] }),
    options: { getUser: () => offender.user },
    reply: async (p) => dilOk.push(p),
  });
  assert.match(dilOk[0].content, /sıfırlandı/i);
  const auditCh = env.mgmtChannels.get(config.STAFF_CHANNELS.AUDIT_LOG);
  assert.equal(auditCh.sent.length, 1);
});

test('6. Shopier STORE_MODE (everyone/roles/none), ana sunucu buton yetkisi ve silinmiş eski kanal toleransı', async () => {
  const everyonePing = resolveStorePing({
    INTEGRATIONS: {
      SHOPIER: {
        MANAGEMENT_PING: { STORE_MODE: 'everyone', STORE_ROLE_IDS: [] },
      },
    },
  });
  assert.equal(everyonePing.mentionsStr, ' @everyone');
  assert.deepEqual(everyonePing.allowedMentions, { parse: ['everyone'] });

  const rolesPing = resolveStorePing({
    MANAGEMENT_PING: { STORE_MODE: 'roles', STORE_ROLE_IDS: ['901', '902'] },
  });
  assert.equal(rolesPing.mentionsStr, ' <@&901> <@&902>');
  assert.deepEqual(rolesPing.allowedMentions, { parse: [], roles: ['901', '902'], users: [] });

  const nonePing = resolveStorePing({
    MANAGEMENT_PING: { STORE_MODE: 'none', STORE_ROLE_IDS: [] },
  });
  assert.equal(nonePing.mentionsStr, '');
  assert.deepEqual(nonePing.allowedMentions, { parse: [], roles: [], users: [] });

  // K2 buton kontrolü ve silinmiş eski kanal toleransı (K5)
  const mainDev = makeMember({ id: 'dev_s_1', roleIds: [config.ROLES.DEVELOPER] });
  const mgmtOnlyAdmin = makeMember({ id: 'mgmt_s_1', roleIds: ['mgmt_admin_only'], isAdmin: true });
  const env = createDualGuildMock({
    mainMembersList: [mainDev],
    mgmtMembersList: [mgmtOnlyAdmin],
  });

  const state = new ShopierStateStore({ db: database });
  const notifier = new ShopierNotifier({
    state,
    config: integrationsConfig.SHOPIER,
    emojiResolver: { resolveEmojiText: () => '💸' },
  });
  notifier.setGuild(env.mainGuild, env.client);

  const btnDenied = [];
  await notifier.handleButton({
    customId: 'shop_claim:ORD-1',
    client: env.client,
    guild: env.mgmtGuild,
    user: mgmtOnlyAdmin.user,
    member: mgmtOnlyAdmin,
    reply: async (p) => btnDenied.push(p),
  });
  assert.match(btnDenied[0].content, /ana sunucuda yetkili/i);

  // Silinmiş eski kanaldaki bir sipariş güncellemesi hata fırlatmamalı ve sonsuz döngüye girmemeli (K5)
  state.upsertOrderRecord('ORD-LEGACY-DEL', {
    firstSeenAt: Date.now(),
    notifiedAt: Date.now(),
    messageId: 'old_m_999',
    channelId: config.LEGACY_STAFF_CHANNELS.STORE_NOTIFICATIONS,
    status: 'unfulfilled',
    paymentStatus: 'unpaid',
  });
  state.cacheTransientOrder({
    id: 'ORD-LEGACY-DEL',
    status: 'fulfilled',
    paymentStatus: 'paid',
  });
  await notifier._deliverOrderUpdateLocked(
    { orderId: 'ORD-LEGACY-DEL' },
    Date.now()
  );
  assert.equal(state.getOrderRecord('ORD-LEGACY-DEL').paymentStatus, 'paid');
});

test('7. Bekleyen Discord ve Site kartlarının idempotent açılış taşıması ve .bak-yonetim-tasima yedeği', async () => {
  const applicant = makeMember({
    id: 'mig_u_1',
    displayName: 'BekleyenUye',
    username: 'bekleyen1',
    roleIds: [config.ROLES.UNREGISTERED],
  });
  const env = createDualGuildMock({ mainMembersList: [applicant] });

  // Eski kanalı simüle et (Discord mesajı silinebilsin)
  const oldChannelSent = [];
  const oldMessages = new Collection();
  let deletedOldDiscordCard = false;
  const oldCardMsg = {
    id: 'old_card_msg_1',
    delete: async () => {
      deletedOldDiscordCard = true;
    },
  };
  oldMessages.set('old_card_msg_1', oldCardMsg);
  const oldRegChannel = {
    id: config.LEGACY_STAFF_CHANNELS.REGISTRATION_APPLICATIONS,
    messages: { fetch: async (id) => oldMessages.get(id) || null },
    sent: oldChannelSent,
  };
  env.client.channels.cache.set(oldRegChannel.id, oldRegChannel);

  // Bekleyen Discord başvurusu + bekleyen Site başvurusu + karara bağlanmış Site başvuruları ekle
  database.setActiveApplication(applicant.id, {
    threadId: 'th_old_1',
    displayName: 'BekleyenUye',
    gender: 'E',
    games: [{ id: 'cs2', username: 'MigCS2' }],
    staffChannelId: config.LEGACY_STAFF_CHANNELS.REGISTRATION_APPLICATIONS,
    staffMessageId: 'old_card_msg_1',
  });

  const pendingSiteId = `ga_${'b'.repeat(24)}`;
  const approvedSiteId = `ga_${'c'.repeat(24)}`;
  database.setSiteApplication(pendingSiteId, {
    id: pendingSiteId,
    source: 'google',
    status: 'pending',
    createdAt: Date.now() - 60000,
    cardChannelId: '999999999999999999', // silinmiş eski kanal simülasyonu (K5)
    cardMessageId: 'old_site_msg_1',
    applicant: { ownerRef: 'm_mig_1', nickname: 'GoogleBekleyen', accountName: 'GoogleBekleyen', ageGroup: '18+' },
    games: [{ id: 'cs2', username: 'GoogleMigCS' }],
  });
  database.setSiteApplication(approvedSiteId, {
    id: approvedSiteId,
    source: 'google',
    status: 'approved',
    createdAt: Date.now() - 120000,
    decidedAt: Date.now() - 60000,
    cardChannelId: config.LEGACY_STAFF_CHANNELS.REGISTRATION_APPLICATIONS,
    cardMessageId: 'old_approved_msg',
    applicant: { ownerRef: 'm_mig_2', nickname: 'ZatenOnayli', accountName: 'ZatenOnayli', ageGroup: '18+' },
    games: [{ id: 'cs2', username: 'ApprovedCS' }],
  });

  const migLogs = [];
  const res1 = await migratePendingCardsToManagement(env.client, {
    logger: { log: (m) => migLogs.push(m) },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.discordMigrated, 1);
  assert.equal(res1.siteMigrated, 1);
  assert.equal(deletedOldDiscordCard, true);
  assert.ok(migLogs.some((l) => l.includes('Discord=1, Site=1')));

  // Tek seferlik yedek alınmış olmalı
  const bakPath = `${database.getDbPath()}.bak-yonetim-tasima`;
  assert.equal(fs.existsSync(bakPath), true);

  // Veritabanında yeni kanal & mesaj ID'leri güncellenmiş, approved site başvurusu değişmemiş olmalı
  const updatedDiscord = database.getActiveApplication(applicant.id);
  const updatedPendingSite = database.getSiteApplication(pendingSiteId);
  const untouchedApprovedSite = database.getSiteApplication(approvedSiteId);
  assert.equal(updatedDiscord.staffChannelId, config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS);
  assert.equal(updatedPendingSite.cardChannelId, config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS);
  assert.equal(untouchedApprovedSite.cardChannelId, config.LEGACY_STAFF_CHANNELS.REGISTRATION_APPLICATIONS);

  // İdempotent ikinci çalışma: tekrar kart gönderilmez
  const regAppCh = env.mgmtChannels.get(config.STAFF_CHANNELS.REGISTRATION_APPLICATIONS);
  const sentBeforeSecond = regAppCh.sent.length;
  const res2 = await migratePendingCardsToManagement(env.client, {
    logger: { log: (m) => migLogs.push(m) },
  });
  assert.equal(res2.discordMigrated, 0);
  assert.equal(res2.siteMigrated, 0);
  assert.equal(regAppCh.sent.length, sentBeforeSecond);
});

test('8. Eski kanal silinme olayı (channelDelete) ve Piyade AI çift sunucu görünürlük/sanitasyon', async () => {
  const env = createDualGuildMock();
  // Eski 5 kanaldan biri silindiğinde bot çökmez, uyarı/yeniden oluşturma yapmaz
  for (const legacyId of Object.values(config.LEGACY_STAFF_CHANNELS)) {
    assert.doesNotThrow(() => {
      channelDeleteEvent.execute({ id: legacyId, guild: env.mainGuild });
    });
  }

  // Piyade AI çift sunucu registry doğrulaması + Kanal Rehberi görünürlük + sanitizer kontrolü
  const reg = new KnowledgeRegistry();
  reg.load();
  const valSummary = await reg.validateWithGuild(env.mainGuild);
  for (const movedId of Object.values(config.STAFF_CHANNELS)) {
    assert.equal(
      valSummary.missingChannels.some((m) => m.id === movedId),
      false,
      `Yönetim kanalı (${movedId}) çift sunucu önbelleğinde eksik sayılmamalı`
    );
  }

  const regularMember = makeMember({
    id: 'ai_reg_1',
    roleIds: [config.ROLES.VERIFIED, config.ROLES.CENGAVER],
  });
  const staffMember = makeMember({
    id: 'ai_staff_1',
    roleIds: [config.ROLES.VERIFIED, config.ROLES.STAFF_GENERAL],
  });

  const regAccess = resolveViewerAccess(regularMember, config.AI);
  const regVis = await reg.resolveMemberChannelVisibility(env.mainGuild, regularMember, regAccess);
  const regGroups = reg.getGuideGroupsForViewer({ viewerAccess: regAccess, visibilityMap: regVis });
  assert.equal(regGroups.staff.length, 0);

  const staffAccess = resolveViewerAccess(staffMember, config.AI);
  const staffVis = await reg.resolveMemberChannelVisibility(env.mainGuild, staffMember, staffAccess);
  const staffGroups = reg.getGuideGroupsForViewer({ viewerAccess: staffAccess, visibilityMap: staffVis });
  const warnPanelItem = staffGroups.staff.find((c) => c.id === config.STAFF_CHANNELS.WARNING_PANEL);
  assert.ok(warnPanelItem);
  assert.equal(warnPanelItem.url, `https://discord.com/channels/${config.MANAGEMENT_GUILD_ID}/${config.STAFF_CHANNELS.WARNING_PANEL}`);
  assert.equal(warnPanelItem.mention.includes('<#'), false);
  assert.equal(staffGroups.staff.some((c) => c.id === config.STAFF_CHANNELS.AUDIT_LOG), false);

  // Sanitizer: cross-guild URL normal üyede silinir, yetkilde korunur; <#mgmtId> normal üyede silinir, yetkilide tam link olur
  const rawAiOut = `Bakınız: https://discord.com/channels/${config.MANAGEMENT_GUILD_ID}/${config.STAFF_CHANNELS.WARNING_PANEL} ve <#${config.STAFF_CHANNELS.WARNING_PANEL}>`;
  const cleanReg = sanitizeAiOutput(rawAiOut, { registry: reg, viewerAccess: regAccess, visibilityMap: regVis });
  assert.equal(cleanReg.text.includes(config.STAFF_CHANNELS.WARNING_PANEL), false);
  assert.equal(cleanReg.text.includes('Uyarı Panel'), false);

  const cleanStaff = sanitizeAiOutput(rawAiOut, { registry: reg, viewerAccess: staffAccess, visibilityMap: staffVis });
  assert.equal(cleanStaff.text.includes(`<#${config.STAFF_CHANNELS.WARNING_PANEL}>`), false);
  assert.ok(cleanStaff.text.includes(`https://discord.com/channels/${config.MANAGEMENT_GUILD_ID}/${config.STAFF_CHANNELS.WARNING_PANEL}`));
});
