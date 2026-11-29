const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, PermissionFlagsBits, MessageFlags } = require('discord.js');

// Testler için izole geçici veri klasörü
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-kayit-duzenle-test-'));
process.env.DATA_DIR = tempDataDir;
process.env.API_SECRET = 'test-duzenle-secret-123';
process.env.GUILD_ID = '1559313292651008040';

const config = require('../config');
const gamesConfig = require('../games.config');
const activityConfig = require('../activity.config');
const database = require('../src/utils/database');
const robloxService = require('../src/services/roblox');
const activityTracker = require('../src/utils/activityTracker');
const directoryRoutes = require('../src/api/routes/directory');
const statsRoutes = require('../src/api/routes/stats');
const registrationService = require('../src/services/registrationService');
const kayitDuzenle = require('../src/commands/kayitDuzenle');
const kayitBilgi = require('../src/commands/kayitBilgi');
const profilimCommand = require('../src/commands/profilim');
const interactionCreateEvent = require('../src/events/interactionCreate');
const readyEvent = require('../src/events/ready');

const DEV_ID = '111111111111111111';
const TARGET_ID = '222222222222222222';
const OTHER_USER_ID = '333333333333333333';
const CMD_CHANNEL_ID = '444444444444444444';

test.before(() => {
  database.init();
});

test.after(() => {
  kayitDuzenle.clearAllEditRetryDrafts();
  registrationService.clearMemberOperationLocks();
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {}
});

function resetDbState() {
  database.data.registrations = [];
  database.data.activeApplications = {};
  database.data.rejectedApplications = {};
  database.data.siteRobloxClaims = {};
  database.data.languagePrefs = {};
  database.data.localeHints = {};
  database.save();
  kayitDuzenle.clearAllEditRetryDrafts();
  registrationService.clearMemberOperationLocks();
}

function createMockGuildEnv({
  targetRoleIds = [
    config.ROLES.REGISTERED_CHECK,
    config.ROLES.VERIFIED,
    config.ROLES.GAME_ROBLOX,
    config.ROLES.GAME_CS2,
    activityConfig.FAMILIES.roblox.roleId,
  ],
  targetNickname = 'EskiAd | OldRbx',
  targetDisplayName = 'EskiAd | OldRbx',
  targetUsername = 'hedef_uye',
  targetBot = false,
  targetInGuild = true,
  setNicknameError = null,
  roleAddErrorById = {},
  roleRemoveErrorById = {},
  omitGuildRoleIds = [],
  logChannelExists = true,
  logChannelSendError = null,
  logChannelPerms = { SendMessages: true, EmbedLinks: true },
  cmdChannelSendError = null,
} = {}) {
  const guildRoles = new Collection([
    [config.ROLES.DEVELOPER, { id: config.ROLES.DEVELOPER, name: '💻| DEVELOPER', position: 50 }],
    [config.ROLES.COMMUNITY_OFFICIAL, { id: config.ROLES.COMMUNITY_OFFICIAL, name: '| Community Official', position: 60 }],
    [config.ROLES.FOUNDER, { id: config.ROLES.FOUNDER, name: 'FOUNDER', position: 45 }],
    [config.ROLES.TRYOUT_STAFF, { id: config.ROLES.TRYOUT_STAFF, name: 'Yönetmenlik', position: 40 }],
    [config.ROLES.STAFF_GENERAL, { id: config.ROLES.STAFF_GENERAL, name: '🛡️| Yetkili', position: 35 }],
    [config.ROLES.STAFF, { id: config.ROLES.STAFF, name: '| Başvuru Yetkilisi', position: 30 }],
    [config.ROLES.REGISTERED_CHECK, { id: config.ROLES.REGISTERED_CHECK, name: '♾️| Cengaver', position: 20 }],
    [config.ROLES.VERIFIED, { id: config.ROLES.VERIFIED, name: '| Hesabı Onaylı', position: 19 }],
    [config.ROLES.MALE, { id: config.ROLES.MALE, name: '| Erkek', position: 18 }],
    [config.ROLES.FEMALE, { id: config.ROLES.FEMALE, name: '| Kız', position: 18 }],
    [config.ROLES.UNREGISTERED, { id: config.ROLES.UNREGISTERED, name: '| Kayıtsız', position: 5 }],
    [config.ROLES.GAME_ROBLOX, { id: config.ROLES.GAME_ROBLOX, name: '🧱 Roblox', position: 15 }],
    [config.ROLES.GAME_CS2, { id: config.ROLES.GAME_CS2, name: '🔫 CS2', position: 14 }],
    [config.ROLES.GAME_ZULA, { id: config.ROLES.GAME_ZULA, name: '🪖 Zula', position: 13 }],
    [config.ROLES.GAME_MINECRAFT, { id: config.ROLES.GAME_MINECRAFT, name: '⛏️ Minecraft', position: 12 }],
    [activityConfig.FAMILIES.roblox.roleId, { id: activityConfig.FAMILIES.roblox.roleId, name: 'Roblox Aktif', position: 10 }],
    [activityConfig.FAMILIES.cs2.roleId, { id: activityConfig.FAMILIES.cs2.roleId, name: 'CS2 Aktif', position: 10 }],
  ]);

  for (const rid of omitGuildRoleIds) {
    guildRoles.delete(rid);
  }

  function makeMember({
    id,
    username,
    roleIds = [],
    nickname = null,
    displayName = null,
    bot = false,
    isAdmin = false,
  }) {
    const roleMap = new Collection();
    for (const rid of roleIds) {
      const rObj = guildRoles.get(rid) || { id: rid, name: `Role-${rid}`, position: 10 };
      roleMap.set(rid, rObj);
    }

    const dmCalls = [];
    const roleAddCalls = [];
    const roleRemoveCalls = [];
    const nickCalls = [];

    const user = {
      id,
      username,
      globalName: username,
      tag: `${username}#0001`,
      bot,
      displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${id}/avatar.png`,
      send: async (payload) => {
        dmCalls.push(payload);
      },
    };

    const member = {
      id,
      nickname,
      displayName: displayName || nickname || username,
      user,
      dmCalls,
      roleAddCalls,
      roleRemoveCalls,
      nickCalls,
      send: async (payload) => {
        dmCalls.push(payload);
      },
      permissions: {
        has: (perm) => (perm === PermissionFlagsBits.Administrator ? isAdmin : false),
      },
      roles: {
        cache: roleMap,
        add: async (roleId, reason) => {
          roleAddCalls.push({ roleId, reason });
          if (id === TARGET_ID && roleAddErrorById[roleId]) {
            throw new Error(roleAddErrorById[roleId]);
          }
          const rObj = guildRoles.get(roleId) || { id: roleId, name: `Role-${roleId}` };
          roleMap.set(roleId, rObj);
        },
        remove: async (roleId, reason) => {
          roleRemoveCalls.push({ roleId, reason });
          if (id === TARGET_ID && roleRemoveErrorById[roleId]) {
            throw new Error(roleRemoveErrorById[roleId]);
          }
          roleMap.delete(roleId);
        },
      },
      setNickname: async (newNick, reason) => {
        nickCalls.push({ newNick, reason });
        if (id === TARGET_ID && setNicknameError) {
          throw new Error(setNicknameError);
        }
        member.nickname = newNick;
        member.displayName = newNick || username;
      },
    };
    return member;
  }

  const devMember = makeMember({
    id: DEV_ID,
    username: 'DevAli',
    displayName: 'DevAli',
    roleIds: [config.ROLES.DEVELOPER],
  });

  const targetMember = makeMember({
    id: TARGET_ID,
    username: targetUsername,
    nickname: targetNickname,
    displayName: targetDisplayName,
    roleIds: targetRoleIds,
    bot: targetBot,
  });

  const membersCache = new Collection([[DEV_ID, devMember]]);
  if (targetInGuild) {
    membersCache.set(TARGET_ID, targetMember);
  }

  const cmdChannelMessages = [];
  const cmdChannel = {
    id: CMD_CHANNEL_ID,
    isTextBased: () => true,
    send: async (payload) => {
      if (cmdChannelSendError) throw new Error(cmdChannelSendError);
      cmdChannelMessages.push(payload);
      return { id: `msg_${cmdChannelMessages.length}` };
    },
  };

  const logChannelMessages = [];
  const logChannel = {
    id: config.CHANNELS.REGISTRATION_EDIT_LOG,
    isTextBased: () => true,
    permissionsFor: () => ({
      has: (perm) => {
        if (perm === PermissionFlagsBits.SendMessages) return Boolean(logChannelPerms.SendMessages);
        if (perm === PermissionFlagsBits.EmbedLinks) return Boolean(logChannelPerms.EmbedLinks);
        return true;
      },
    }),
    send: async (payload) => {
      if (logChannelSendError) throw new Error(logChannelSendError);
      logChannelMessages.push(payload);
      return { id: `log_${logChannelMessages.length}` };
    },
  };

  const channelsCache = new Collection([[CMD_CHANNEL_ID, cmdChannel]]);
  if (logChannelExists) {
    channelsCache.set(config.CHANNELS.REGISTRATION_EDIT_LOG, logChannel);
  }

  const guild = {
    id: config.GUILD_ID,
    name: 'Piyade Test Guild',
    roles: { cache: guildRoles },
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(id) || null,
    },
    members: {
      me: { id: '999999999999999999' },
      cache: membersCache,
      fetch: async (id) => {
        const m = membersCache.get(id);
        if (!m) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return m;
      },
    },
  };

  return {
    guild,
    devMember,
    targetMember,
    cmdChannel,
    cmdChannelMessages,
    logChannel,
    logChannelMessages,
    makeMember,
    membersCache,
    guildRoles,
  };
}

function createMockSlashInteraction({
  guild,
  member,
  targetUser,
  channel = null,
  locale = 'tr',
  optionName = 'kişi',
}) {
  const replies = [];
  const modals = [];
  return {
    replies,
    modals,
    guild,
    channel,
    channelId: channel?.id || CMD_CHANNEL_ID,
    member,
    user: member.user,
    locale,
    replied: false,
    deferred: false,
    options: {
      getUser: (name) => (name === optionName ? targetUser : null),
      getString: () => null,
    },
    reply: async (payload) => {
      replies.push(payload);
    },
    showModal: async (modal) => {
      modals.push(modal);
    },
  };
}

function createMockModalInteraction({
  guild,
  member,
  channel,
  customId = `ke_form:${TARGET_ID}`,
  fields = {},
  locale = 'tr',
  supportDeleteReply = true,
}) {
  const replies = [];
  const editReplies = [];
  const deferCalls = [];
  let deletedReply = false;

  const interaction = {
    replies,
    editReplies,
    deferCalls,
    get deletedReply() {
      return deletedReply;
    },
    guild,
    channel,
    channelId: channel?.id || CMD_CHANNEL_ID,
    member,
    user: member.user,
    customId,
    locale,
    replied: false,
    deferred: false,
    isModalSubmit: () => true,
    isButton: () => false,
    isChatInputCommand: () => false,
    isStringSelectMenu: () => false,
    isUserSelectMenu: () => false,
    fields: {
      getTextInputValue: (id) => (Object.prototype.hasOwnProperty.call(fields, id) ? fields[id] : ''),
    },
    reply: async (payload) => {
      interaction.replied = true;
      replies.push(payload);
    },
    deferReply: async (payload) => {
      interaction.deferred = true;
      deferCalls.push(payload);
    },
    editReply: async (payload) => {
      editReplies.push(payload);
    },
  };

  if (supportDeleteReply) {
    interaction.deleteReply = async () => {
      deletedReply = true;
    };
  }

  return interaction;
}

function createMockButtonInteraction({
  guild,
  member,
  channel,
  customId,
  locale = 'tr',
}) {
  const replies = [];
  const modals = [];
  return {
    replies,
    modals,
    guild,
    channel,
    channelId: channel?.id || CMD_CHANNEL_ID,
    member,
    user: member.user,
    customId,
    locale,
    replied: false,
    deferred: false,
    isButton: () => true,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
    isStringSelectMenu: () => false,
    isUserSelectMenu: () => false,
    reply: async (payload) => {
      replies.push(payload);
    },
    showModal: async (modal) => {
      modals.push(modal);
    },
  };
}

function seedTargetRegistration(overrides = {}) {
  database.addRegistration({
    discordId: TARGET_ID,
    displayName: 'EskiAd',
    realName: 'EskiAd',
    gender: 'Erkek',
    lang: 'tr',
    games: [
      {
        id: 'roblox',
        username: 'OldRbx',
        verified: true,
        robloxId: '10001',
        robloxProfileUrl: 'https://www.roblox.com/users/10001/profile',
      },
      {
        id: 'cs2',
        username: 'OldCS2',
        verified: false,
      },
    ],
    robloxId: '10001',
    robloxUsername: 'OldRbx',
    approvedBy: '555555555555555555',
    approvedAt: 1700000000000,
    registeredAt: 1700000000000,
    ...overrides,
  });
}

// =========================================================================
// 1. YAPILANDIRMA, KOMUT TANIMI, UNICODE FALLBACK VE AÇILIŞ KONTROLÜ
// =========================================================================

test('Yapılandırma sabitleri ve /kayıt-düzenle slash komut tanımı doğrulanır', () => {
  assert.equal(config.CHANNELS.REGISTRATION_EDIT_LOG, '1570045724580913152');
  assert.equal(config.COLORS.EDIT, 0x9B59B6);

  const json = kayitDuzenle.data.toJSON();
  assert.equal(json.name, 'kayıt-düzenle');
  assert.equal(json.name_localizations['en-US'], 'edit-registration');
  assert.equal(json.name_localizations['en-GB'], 'edit-registration');
  assert.equal(json.dm_permission, false);
  assert.equal(json.options.length, 1);
  assert.equal(json.options[0].name, 'kişi');
  assert.equal(json.options[0].name_localizations['en-US'], 'member');
  assert.equal(json.options[0].required, true);
});

test('ready.js Unicode ad reddedilirse kayit-duzenle / kisi adına güvenli düşer', async () => {
  const sentPayloads = [];
  const mockCommandsManager = {
    set: async (data) => {
      sentPayloads.push(data);
      if (sentPayloads.length === 1) {
        const err = new Error('Invalid Form Body: kayıt-düzenle APPLICATION_COMMAND_INVALID_NAME');
        err.code = 50035;
        throw err;
      }
    },
  };
  const mockClient = {
    commands: new Collection([['kayıt-düzenle', kayitDuzenle]]),
  };

  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const res = await readyEvent.deploySlashCommandsWithFallback(
      mockCommandsManager,
      [kayitDuzenle.data.toJSON()],
      mockClient
    );
    assert.equal(res.usedAsciiFallback, true);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1][0].name, 'kayit-duzenle');
    assert.equal(sentPayloads[1][0].options[0].name, 'kisi');
    assert.equal(mockClient.commands.get('kayit-duzenle'), kayitDuzenle);
    assert.ok(warnings.some((w) => w.includes('kayit-duzenle')));
  } finally {
    console.warn = origWarn;
  }
});

test('Açılış log kanalı denetimi varlık ve SendMessages/EmbedLinks izinlerini doğrular, çökmez', async () => {
  const okEnv = createMockGuildEnv({ logChannelExists: true, logChannelPerms: { SendMessages: true, EmbedLinks: true } });
  const okRes = await kayitDuzenle.checkRegistrationEditLogChannelOnStartup(okEnv.guild);
  assert.equal(okRes.ok, true);

  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const missingEnv = createMockGuildEnv({ logChannelExists: false });
    const missingRes = await kayitDuzenle.checkRegistrationEditLogChannelOnStartup(missingEnv.guild);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.reason, 'CHANNEL_NOT_FOUND');

    const noPermEnv = createMockGuildEnv({ logChannelExists: true, logChannelPerms: { SendMessages: true, EmbedLinks: false } });
    const noPermRes = await kayitDuzenle.checkRegistrationEditLogChannelOnStartup(noPermEnv.guild);
    assert.equal(noPermRes.ok, false);
    assert.equal(noPermRes.reason, 'MISSING_PERMISSIONS');
    assert.deepEqual(noPermRes.missing, ['EmbedLinks']);
    assert.ok(warnings.length >= 2);
  } finally {
    console.warn = origWarn;
  }
});

// =========================================================================
// 2. YETKİ KONTROLÜ (SADECE DEVELOPER + MODAL AÇIKKEN ROL ALINMASI)
// =========================================================================

test('Yetki: Developer erişir; diğer tüm roller (FOUNDER, Community Official, Yönetmenlik, Yetkili, Admin) reddedilir', async () => {
  resetDbState();
  seedTargetRegistration();
  const env = createMockGuildEnv();

  // Developer erişebilmeli
  const devInter = createMockSlashInteraction({
    guild: env.guild,
    member: env.devMember,
    targetUser: env.targetMember.user,
    channel: env.cmdChannel,
  });
  await kayitDuzenle.execute(devInter);
  assert.equal(devInter.modals.length, 1);
  assert.equal(devInter.replies.length, 0);

  // Diğer tüm roller ve Administrator reddedilmeli
  const unauthorizedCases = [
    { id: 'u_founder', roleIds: [config.ROLES.FOUNDER], isAdmin: true },
    { id: 'u_official', roleIds: [config.ROLES.COMMUNITY_OFFICIAL], isAdmin: true },
    { id: 'u_tryout', roleIds: [config.ROLES.TRYOUT_STAFF], isAdmin: false }, // Yönetmenlik
    { id: 'u_staff', roleIds: [config.ROLES.STAFF, config.ROLES.STAFF_GENERAL], isAdmin: false },
    { id: 'u_admin', roleIds: [config.ROLES.REGISTERED_CHECK], isAdmin: true },
    { id: 'u_member', roleIds: [config.ROLES.REGISTERED_CHECK], isAdmin: false },
  ];

  for (const c of unauthorizedCases) {
    const actor = env.makeMember({ id: c.id, username: c.id, roleIds: c.roleIds, isAdmin: c.isAdmin });
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: actor,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0, `${c.id} modal açamamalı`);
    assert.equal(inter.replies.length, 1);
    assert.equal(inter.replies[0].flags, MessageFlags.Ephemeral);
    assert.match(inter.replies[0].content, /sadece Developer/i);
  }

  // Modal açıkken Developer rolü alınmışsa modal gönderimi reddedilir
  env.devMember.roles.cache.delete(config.ROLES.DEVELOPER);
  const modalInter = createMockModalInteraction({
    guild: env.guild,
    member: env.devMember,
    channel: env.cmdChannel,
    fields: { ke_name: 'YeniAd', ke_roblox: 'OldRbx', ke_cs2: 'YeniCS2' },
  });
  await kayitDuzenle.handleEditModalSubmit(modalInter);
  assert.equal(modalInter.replies.length, 1);
  assert.equal(modalInter.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(modalInter.replies[0].content, /sadece Developer/i);
  assert.equal(database.getRegistrationByDiscordId(TARGET_ID).displayName, 'EskiAd');
});

// =========================================================================
// 3. ÖN KONTROLLER (BOT, SUNUCUDA DEĞİL, KAYITSIZ, AKTİF BAŞVURU, KİLİT)
// =========================================================================

test('Ön kontroller: bot, sunucu dışı, kayıtsız/DB yok, aktif başvuru ve aktif kilit modal açmadan reddedilir', async () => {
  resetDbState();

  // 1) Bot hedef
  {
    const env = createMockGuildEnv({ targetBot: true });
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: env.devMember,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0);
    assert.match(inter.replies[0].content, /Bot/i);
  }

  // 2) Sunucuda değil
  {
    const env = createMockGuildEnv({ targetInGuild: false });
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: env.devMember,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0);
    assert.match(inter.replies[0].content, /sunucuda bulunamadı/i);
  }

  // 3) Veritabanında kayıt yok (rolü olsa bile)
  {
    const env = createMockGuildEnv();
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: env.devMember,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0);
    assert.match(inter.replies[0].content, /kayıt kaydı yok/i);
  }

  // 4) DB kaydı var ama isRegisteredMember (Cengaver rolü) yok
  {
    seedTargetRegistration();
    const env = createMockGuildEnv({ targetRoleIds: [config.ROLES.UNREGISTERED] });
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: env.devMember,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0);
    assert.match(inter.replies[0].content, /kayıt kaydı yok/i);
  }

  // 5) Bekleyen (aktif) başvurusu var
  {
    const env = createMockGuildEnv();
    database.setActiveApplication(TARGET_ID, { threadId: '999', displayName: 'EskiAd' });
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: env.devMember,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0);
    assert.match(inter.replies[0].content, /Bekleyen başvurusu var/i);
    database.removeActiveApplication(TARGET_ID);
  }

  // 6) Üye kilitli (başka işlem sürüyor)
  {
    const env = createMockGuildEnv();
    assert.equal(registrationService.acquireMemberOperationLock(TARGET_ID), true);
    const inter = createMockSlashInteraction({
      guild: env.guild,
      member: env.devMember,
      targetUser: env.targetMember.user,
      channel: env.cmdChannel,
    });
    await kayitDuzenle.execute(inter);
    assert.equal(inter.modals.length, 0);
    assert.match(inter.replies[0].content, /başka bir işlem sürüyor/i);
    registrationService.releaseMemberOperationLock(TARGET_ID);
  }
});

// =========================================================================
// 4. MODAL YAPISI, SINIRLAR VE ÖN DOLU DEĞERLER (ESKİ FORMAT + 4+ OYUN UYARISI)
// =========================================================================

test('Modal: <= 5 alan, etiket <= 45, başlık <= 45, ön dolu değerler, eski format ve 4+ oyun uyarısı', () => {
  resetDbState();
  const env = createMockGuildEnv({
    targetDisplayName: 'CokUzunBirKullaniciGorunenAdiDiscordIcinKirkBesKarakteriGecenIsim',
    targetNickname: 'NickOncesi | OldRbx',
  });

  // Yeni formatlı 4 oyunlu kayıt
  const fullReg = {
    discordId: TARGET_ID,
    displayName: 'Ahmet',
    games: [
      { id: 'roblox', username: 'AhmetRbx', verified: true, robloxId: '101' },
      { id: 'cs2', username: 'AhmetCS2', verified: false },
      { id: 'zula', username: 'AhmetZula', verified: false },
      { id: 'minecraft', username: 'Ahmet_MC', verified: false },
    ],
  };

  const modal = kayitDuzenle.buildEditRegistrationModal({
    targetId: TARGET_ID,
    targetMember: env.targetMember,
    targetUser: env.targetMember.user,
    registration: fullReg,
    lang: 'tr',
  });

  const json = modal.toJSON();
  assert.equal(json.custom_id, `ke_form:${TARGET_ID}`);
  assert.ok(json.custom_id.length <= 100);
  assert.ok(json.title.length <= 45, `Başlık 45 karakteri aştı: ${json.title.length}`);
  assert.ok(json.title.startsWith('Kayıt Düzenle • '));
  assert.equal(json.components.length, 5);

  const inputs = json.components.map((row) => row.components[0]);
  for (const inp of inputs) {
    assert.ok(inp.label.length <= 45, `Etiket 45 karakteri aştı: ${inp.label}`);
  }

  assert.equal(inputs[0].custom_id, 'ke_name');
  assert.equal(inputs[0].required, true);
  assert.equal(inputs[0].value, 'Ahmet');
  assert.equal(inputs[0].min_length, 2);
  assert.equal(inputs[0].max_length, 32);

  assert.equal(inputs[1].custom_id, 'ke_roblox');
  assert.equal(inputs[1].required, false);
  assert.equal(inputs[1].value, 'AhmetRbx');
  assert.equal(inputs[1].max_length, 100);

  assert.equal(inputs[2].custom_id, 'ke_cs2');
  assert.equal(inputs[2].required, false);
  assert.equal(inputs[2].value, 'AhmetCS2');
  assert.equal(inputs[2].min_length, 2);
  assert.equal(inputs[2].max_length, 32);

  assert.equal(inputs[3].custom_id, 'ke_zula');
  assert.equal(inputs[3].value, 'AhmetZula');

  assert.equal(inputs[4].custom_id, 'ke_minecraft');
  assert.equal(inputs[4].value, 'Ahmet_MC');
  assert.equal(inputs[4].min_length, 3);
  assert.equal(inputs[4].max_length, 16);

  // Eski formatlı kayıt (games[] yok, sadece realName + robloxUsername)
  const legacyReg = {
    discordId: TARGET_ID,
    realName: 'EskiFormatAd',
    robloxUsername: 'LegacyRbx',
    robloxId: '777',
  };
  const legacyModal = kayitDuzenle.buildEditRegistrationModal({
    targetId: TARGET_ID,
    targetMember: env.targetMember,
    targetUser: env.targetMember.user,
    registration: legacyReg,
    lang: 'tr',
  }).toJSON();
  const legacyInputs = legacyModal.components.map((r) => r.components[0]);
  assert.equal(legacyInputs[0].value, 'EskiFormatAd');
  assert.equal(legacyInputs[1].value, 'LegacyRbx');
  assert.equal(legacyInputs[2].value, undefined);

  // Kayıtta ad yoksa sunucu takma adının " | " öncesinden okur
  const fallbackName = kayitDuzenle.resolvePrefillName({}, env.targetMember, env.targetMember.user);
  assert.equal(fallbackName, 'NickOncesi');

  // 4'ten fazla etkin oyun yapılandırılmışsa konsola uyarı yazar ve en çok 4 oyun (5 alan) gösterir
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const fakeCfg = {
      getAllEnabledGames: () => [
        ...gamesConfig.GAMES,
        { id: 'valorant', emoji: '🎯', buttonLabel: { tr: 'Valorant', en: 'Valorant' }, validate: { min: 2, max: 32 }, enabled: true },
      ],
    };
    const cappedModal = kayitDuzenle.buildEditRegistrationModal({
      targetId: TARGET_ID,
      targetMember: env.targetMember,
      registration: fullReg,
      cfg: fakeCfg,
    }).toJSON();
    assert.equal(cappedModal.components.length, 5);
    assert.ok(warnings.some((w) => w.includes('5 aktif oyun')));
  } finally {
    console.warn = origWarn;
  }
});

// =========================================================================
// 5. DOĞRULAMA & TEKRAR DENE TASLAĞI (10 DK TTL)
// =========================================================================

test('Doğrulama: mention, URL, davet, küfür, kısa ad, anlamsız girdi, Minecraft kuralı ve hepsi boş reddedilir; Tekrar dene değerleri geri yükler', async () => {
  resetDbState();
  seedTargetRegistration();
  const env = createMockGuildEnv();

  const invalidCases = [
    { desc: 'mention in name', fields: { ke_name: '@everyone', ke_roblox: 'OldRbx' }, expectRe: /Ad \/ Takma ad/i },
    { desc: 'user tag in cs2', fields: { ke_name: 'EskiAd', ke_roblox: 'OldRbx', ke_cs2: '<@123456789>' }, expectRe: /CS2/i },
    { desc: 'url in name', fields: { ke_name: 'https://evil.com', ke_roblox: 'OldRbx' }, expectRe: /Ad \/ Takma ad/i },
    { desc: 'discord invite in zula', fields: { ke_name: 'EskiAd', ke_roblox: 'OldRbx', ke_zula: 'discord.gg/abc123' }, expectRe: /Zula/i },
    { desc: 'profanity in name', fields: { ke_name: 'orospu', ke_roblox: 'OldRbx' }, expectRe: /Ad \/ Takma ad/i },
    { desc: 'short name', fields: { ke_name: 'a', ke_roblox: 'OldRbx' }, expectRe: /Ad \/ Takma ad/i },
    { desc: 'meaningless cs2', fields: { ke_name: 'EskiAd', ke_roblox: 'OldRbx', ke_cs2: 'yok' }, expectRe: /CS2/i },
    { desc: 'invalid minecraft regex', fields: { ke_name: 'EskiAd', ke_roblox: 'OldRbx', ke_minecraft: 'bad mc!' }, expectRe: /Minecraft/i },
    { desc: 'all games empty', fields: { ke_name: 'EskiAd', ke_roblox: '', ke_cs2: '', ke_zula: '', ke_minecraft: '' }, expectRe: /En az bir oyun/i },
  ];

  for (const c of invalidCases) {
    const inter = createMockModalInteraction({
      guild: env.guild,
      member: env.devMember,
      channel: env.cmdChannel,
      fields: c.fields,
    });
    await kayitDuzenle.handleEditModalSubmit(inter);
    assert.equal(inter.deferCalls[0].flags, MessageFlags.Ephemeral);
    assert.equal(inter.editReplies.length, 1, `Fail case: ${c.desc}`);
    assert.match(inter.editReplies[0].content, c.expectRe, `Fail regex for ${c.desc}: ${inter.editReplies[0].content}`);
    assert.equal(inter.editReplies[0].components.length, 1, `Tekrar dene butonu bekleniyordu: ${c.desc}`);
    const retryBtn = inter.editReplies[0].components[0].toJSON().components[0];
    assert.equal(retryBtn.custom_id, `ke_retry:${TARGET_ID}`);
  }

  // Son geçersiz gönderimde (hepsi boş) veya önceki Minecraft hatalı gönderimde "Tekrar dene" modalı girilen değerlerle açar
  const badMcInter = createMockModalInteraction({
    guild: env.guild,
    member: env.devMember,
    channel: env.cmdChannel,
    fields: { ke_name: 'YeniAdDeneme', ke_roblox: 'OldRbx', ke_cs2: '', ke_minecraft: 'bad mc!' },
  });
  await kayitDuzenle.handleEditModalSubmit(badMcInter);

  const retryBtnInter = createMockButtonInteraction({
    guild: env.guild,
    member: env.devMember,
    channel: env.cmdChannel,
    customId: `ke_retry:${TARGET_ID}`,
  });
  await kayitDuzenle.handleEditRetryButton(retryBtnInter);
  assert.equal(retryBtnInter.modals.length, 1);
  const retryInputs = retryBtnInter.modals[0].toJSON().components.map((r) => r.components[0]);
  assert.equal(retryInputs[0].value, 'YeniAdDeneme');
  assert.equal(retryInputs[1].value, 'OldRbx');
  assert.equal(retryInputs[2].value, undefined); // Boşaltılan CS2 boş kalmalı!
  assert.equal(retryInputs[4].value, 'bad mc!');

  // 10 dk TTL dolunca taslak sıfırlanır
  const now = Date.now();
  kayitDuzenle.saveEditRetryDraft(DEV_ID, TARGET_ID, { name: 'TaslakAd', games: { cs2: 'TaslakCS2' } }, now);
  assert.equal(kayitDuzenle.getEditRetryDraft(DEV_ID, TARGET_ID, now + 5 * 60 * 1000).name, 'TaslakAd');
  assert.equal(kayitDuzenle.getEditRetryDraft(DEV_ID, TARGET_ID, now + 10 * 60 * 1000 + 1), null);
});

// =========================================================================
// 6. ROBLOX DOĞRULAMA DALLARI, ÇAKIŞMA VE ROBLOX ALANINI BOŞALTMA
// =========================================================================

test('Roblox: değişmediyse sorgu YOK; değiştiyse bulundu/NOT_FOUND/BANNED/geçici hata/Discord çakışması/claim çakışması/kendi eski hesabı ve boşaltma', async () => {
  resetDbState();
  seedTargetRegistration();

  // Başka Discord üyesi + site claim ekle
  database.addRegistration({
    discordId: OTHER_USER_ID,
    displayName: 'BaskaUye',
    games: [{ id: 'roblox', username: 'TakenDiscordRbx', verified: true, robloxId: '50001' }],
    robloxId: '50001',
    robloxUsername: 'TakenDiscordRbx',
  });
  database.claimSiteRobloxId('60001', 'm_google_secret_owner');

  const origResolve = robloxService.resolveUser;
  let resolveCallCount = 0;
  let nextResolveResult = null;
  robloxService.resolveUser = async (input) => {
    resolveCallCount += 1;
    if (typeof nextResolveResult === 'function') return nextResolveResult(input);
    return nextResolveResult;
  };

  try {
    // A) Roblox değişmedi (farklı büyük/küçük harf veya @ veya ID/link) -> 0 API çağrısı!
    {
      const env = createMockGuildEnv();
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: '@oldrbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.equal(resolveCallCount, 0, 'Değişmeyen Roblox için resolveUser çağrılmamalı');
      const updated = database.getRegistrationByDiscordId(TARGET_ID);
      assert.equal(updated.robloxId, '10001');
      assert.equal(updated.robloxUsername, 'OldRbx');
      assert.equal(updated.games.find((g) => g.id === 'cs2').username, 'YeniCS2');
    }

    // B) Roblox değişti -> NOT_FOUND
    {
      const env = createMockGuildEnv();
      nextResolveResult = { success: false, error: 'NOT_FOUND' };
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: 'NonExistentRbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.equal(resolveCallCount, 1);
      assert.match(inter.editReplies[0].content, /bulunamadı/i);
      assert.equal(inter.editReplies[0].components.length, 1);
    }

    // C) Roblox değişti -> BANNED
    {
      const env = createMockGuildEnv();
      nextResolveResult = { success: false, error: 'BANNED' };
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: 'BannedRbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.match(inter.editReplies[0].content, /yasaklı/i);
    }

    // D) Roblox değişti -> Geçici hata (RATE_LIMITED)
    {
      const env = createMockGuildEnv();
      nextResolveResult = { success: false, error: 'RATE_LIMITED' };
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: 'TempErrRbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.match(inter.editReplies[0].content, /geçici bir hata/i);
      assert.equal(inter.editReplies[0].components.length, 1);
    }

    // E) Başka Discord üyesinde kayıtlı Roblox ID -> reddedilir ve kimin olduğu SIZDIRILMAZ
    {
      const env = createMockGuildEnv();
      nextResolveResult = {
        success: true,
        user: { id: 50001, name: 'TakenDiscordRbx', displayName: 'Taken' },
      };
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: 'TakenDiscordRbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.match(inter.editReplies[0].content, /başka bir üyede zaten kayıtlı/i);
      assert.ok(!inter.editReplies[0].content.includes(OTHER_USER_ID), 'Başka üyenin Discord ID\'si sızdırılmamalı');
    }

    // F) siteRobloxClaims çakışması -> reddedilir ve ownerRef SIZDIRILMAZ
    {
      const env = createMockGuildEnv();
      nextResolveResult = {
        success: true,
        user: { id: 60001, name: 'ClaimedSiteRbx', displayName: 'Claimed' },
      };
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: 'ClaimedSiteRbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.match(inter.editReplies[0].content, /başka bir üyede zaten kayıtlı/i);
      assert.ok(!inter.editReplies[0].content.includes('m_google_secret_owner'), 'ownerRef sızdırılmamalı');
    }

    // G) Aynı üyenin kendi eski Roblox ID'si (isim değişmiş olsa bile) -> İZİN VERİLİR
    {
      const env = createMockGuildEnv();
      nextResolveResult = {
        success: true,
        user: { id: 10001, name: 'RenamedOwnRbx', displayName: 'Renamed Display' },
      };
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'EskiAd', ke_roblox: 'RenamedOwnRbx', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      const updated = database.getRegistrationByDiscordId(TARGET_ID);
      assert.equal(updated.robloxUsername, 'RenamedOwnRbx');
      assert.equal(updated.robloxId, '10001');
      assert.equal(env.targetMember.nickname, 'EskiAd | RenamedOwnRbx');
      // Log embed içinde Roblox Doğrulama alanı olmalı
      const logJson = env.logChannelMessages[0].embeds[0].toJSON();
      const rbField = logJson.fields.find((f) => f.name.includes('Roblox Doğrulama'));
      assert.ok(rbField, 'Roblox değiştiğinde log embed Roblox Doğrulama alanı içermeli');
      assert.match(rbField.value, /10001/);
      assert.match(rbField.value, /Renamed Display/);
    }

    // H) Roblox alanı BOŞALTILINCA: oyun kaldırılır, robloxId/robloxProfileUrl/robloxUsername temizlenir, rol alınır, takma ad "<Ad>" olur
    {
      const env = createMockGuildEnv({ targetNickname: 'EskiAd | RenamedOwnRbx' });
      const prevCalls = resolveCallCount;
      const inter = createMockModalInteraction({
        guild: env.guild,
        member: env.devMember,
        channel: env.cmdChannel,
        fields: { ke_name: 'YeniTekAd', ke_roblox: '', ke_cs2: 'YeniCS2' },
      });
      await kayitDuzenle.handleEditModalSubmit(inter);
      assert.equal(resolveCallCount, prevCalls, 'Roblox boşaltıldığında resolveUser çağrılmamalı');
      const updated = database.getRegistrationByDiscordId(TARGET_ID);
      assert.equal(updated.robloxId, null);
      assert.equal(updated.robloxUsername, null);
      assert.equal(updated.robloxProfileUrl, null);
      assert.equal(updated.games.some((g) => g.id === 'roblox'), false);
      assert.equal(env.targetMember.nickname, 'YeniTekAd');
      assert.equal(env.targetMember.roles.cache.has(config.ROLES.GAME_ROBLOX), false);
      // Oyun aktiflik rolüne DOKUNULMAMALI!
      assert.equal(env.targetMember.roles.cache.has(activityConfig.FAMILIES.roblox.roleId), true);
    }
  } finally {
    robloxService.resolveUser = origResolve;
  }
});

// =========================================================================
// 7. DIFF, TAKMA AD 32 KARAKTER, ROL KUYRUĞU, KISMİ HATALAR, DB & ÖNBELLEK
// =========================================================================

test('Diff, 32 karakter takma ad, rol kuyruğu, kısmi hatalar (hiyerarşi/eksik rol/rol hatası), DB atomik güncelleme, önbellek ve çift gönderim', async () => {
  resetDbState();
  seedTargetRegistration();

  // Rol kuyruğunu casusla (enqueue çağrısını doğrula)
  const origQueue = activityTracker.roleQueue;
  let queueEnqueueCount = 0;
  activityTracker.roleQueue = {
    _closed: false,
    enqueue: async (fn) => {
      queueEnqueueCount += 1;
      return fn();
    },
  };

  // Önbellek temizleme casusları
  const origClearDir = directoryRoutes.clearDirectoryCache;
  const origClearSum = statsRoutes.clearSummaryCache;
  const origClearTop = statsRoutes.clearTopGamesCache;
  let dirCleared = 0;
  let sumCleared = 0;
  let topCleared = 0;
  directoryRoutes.clearDirectoryCache = (...args) => {
    dirCleared += 1;
    return origClearDir(...args);
  };
  statsRoutes.clearSummaryCache = (...args) => {
    sumCleared += 1;
    return origClearSum(...args);
  };
  statsRoutes.clearTopGamesCache = (...args) => {
    topCleared += 1;
    return origClearTop(...args);
  };

  try {
    // Hiyerarşi takma ad hatası + Zula rolü sunucuda yok + Minecraft eklenirken API hatası,
    // ama CS2 rolü kaldırılır, DB atomik güncellenir ve işlem DURMAZ!
    const env = createMockGuildEnv({
      setNicknameError: 'Missing Permissions (Role hierarchy)',
      omitGuildRoleIds: [config.ROLES.GAME_ZULA],
      roleAddErrorById: { [config.ROLES.GAME_MINECRAFT]: 'Missing Access (50013)' },
    });

    const longName = 'CokUzunBirAdYirmiBesKarakter'; // 28 chars -> "<Ad> | OldRbx" 32 karaktere kısaltılacak
    const inter = createMockModalInteraction({
      guild: env.guild,
      member: env.devMember,
      channel: env.cmdChannel,
      fields: {
        ke_name: longName,
        ke_roblox: 'OldRbx',    // değişmedi
        ke_cs2: '',             // kaldırıldı -> rol al
        ke_zula: 'YeniZula',    // eklendi -> rol sunucuda yok (uyarı)
        ke_minecraft: 'Steve_99', // eklendi -> rol ekleme hatası (uyarı)
      },
    });

    await kayitDuzenle.handleEditModalSubmit(inter);

    // 1) Takma ad 32 karakter sınırı denendi ve hata olmasına rağmen işlem devam etti
    assert.equal(env.targetMember.nickCalls.length, 1);
    assert.ok(env.targetMember.nickCalls[0].newNick.length <= 32);
    assert.ok(env.targetMember.nickCalls[0].newNick.endsWith(' | OldRbx'));

    // 2) Rol kuyruğu üzerinden CS2 rolü alındı ve Minecraft denendi; aktiflik rolü korundu
    assert.ok(queueEnqueueCount >= 2, `Rol kuyruğu en az 2 kez çağrılmalı (çağrılan: ${queueEnqueueCount})`);
    assert.equal(env.targetMember.roles.cache.has(config.ROLES.GAME_CS2), false);
    assert.equal(env.targetMember.roles.cache.has(activityConfig.FAMILIES.roblox.roleId), true);

    // 3) DB atomik güncellendi: eski alan aynaları + lastEditedAt/lastEditedBy + geçmiş DİZİSİ YOK + gender/lang korundu
    const reg = database.getRegistrationByDiscordId(TARGET_ID);
    assert.equal(reg.displayName, longName);
    assert.equal(reg.realName, longName);
    assert.equal(reg.robloxUsername, 'OldRbx');
    assert.equal(reg.robloxId, '10001');
    assert.equal(reg.gender, 'Erkek');
    assert.equal(reg.lang, 'tr');
    assert.equal(reg.approvedBy, '555555555555555555');
    assert.equal(reg.lastEditedBy, DEV_ID);
    assert.ok(typeof reg.lastEditedAt === 'number' && reg.lastEditedAt > 0);
    assert.equal(reg.editHistory, undefined);

    // Diskten yeniden okuyarak atomik kalıcılığı doğrula
    const rawOnDisk = JSON.parse(fs.readFileSync(path.join(tempDataDir, 'database.json'), 'utf8'));
    const diskReg = rawOnDisk.registrations.find((r) => r.discordId === TARGET_ID);
    assert.equal(diskReg.displayName, longName);
    assert.equal(diskReg.lastEditedBy, DEV_ID);

    // 4) Önbellekler geçersiz kılındı
    assert.ok(dirCleared >= 1);
    assert.ok(sumCleared >= 1);
    assert.ok(topCleared >= 1);

    // 5) Komut kanalına kısa mor embed (ephemeral DEĞİL, en çok 2 satır, etiketsiz)
    assert.equal(env.cmdChannelMessages.length, 1);
    const shortMsg = env.cmdChannelMessages[0];
    assert.deepEqual(shortMsg.allowedMentions, { parse: [] });
    const shortEmbedJson = shortMsg.embeds[0].toJSON();
    assert.equal(shortEmbedJson.color, 0x9B59B6);
    assert.ok(shortEmbedJson.description.includes('✏️'));
    assert.ok(!shortEmbedJson.description.includes('<@'), 'Kısa mesajda ping olmamalı');
    assert.equal(shortEmbedJson.fields, undefined);
    assert.equal(shortEmbedJson.footer.text, 'DevAli');

    // 6) Log kanalına detaylı mor embed (tüm alanlar, yalnızca değişen oyunlar, uyarılar, etiketsiz)
    assert.equal(env.logChannelMessages.length, 1);
    const logMsg = env.logChannelMessages[0];
    assert.deepEqual(logMsg.allowedMentions, { parse: [] });
    const logJson = logMsg.embeds[0].toJSON();
    assert.equal(logJson.title, '📝 Kayıt Düzenlendi');
    assert.equal(logJson.color, 0x9B59B6);
    assert.ok(logJson.timestamp);
    const gamesField = logJson.fields.find((f) => f.name.includes('Oyunlar'));
    assert.ok(!gamesField.value.includes('Roblox'), 'Değişmeyen Roblox logdaki Oyunlar listesinde olmamalı');
    assert.match(gamesField.value, /Kaldırıldı.*CS2/i);
    assert.match(gamesField.value, /Eklendi.*Zula/i);
    assert.match(gamesField.value, /Eklendi.*Minecraft/i);
    const nickField = logJson.fields.find((f) => f.name.includes('Sunucu Takma Adı'));
    assert.match(nickField.value, /⚠️/);
    const warnField = logJson.fields.find((f) => f.name.includes('Uyarılar'));
    assert.ok(warnField && warnField.value.includes('Takma ad değiştirilemedi'));
    // Hiçbir alanda kullanıcı veya rol ping'i olmamalı (<@...>, <@&...>)
    for (const f of logJson.fields) {
      assert.ok(!/<@[!&]?\d+>/.test(f.value), `Log alanında ping tespit edildi: ${f.name} -> ${f.value}`);
    }

    // 7) Hedef üyeye DM ATILMADI
    assert.equal(env.targetMember.dmCalls.length, 0);

    // 8) Çift gönderim güvenli: aynı verilerle ikinci gönderim "Değişiklik yok" der ve mesaj atmaz
    const secondInter = createMockModalInteraction({
      guild: env.guild,
      member: env.devMember,
      channel: env.cmdChannel,
      fields: {
        ke_name: longName,
        ke_roblox: 'OldRbx',
        ke_cs2: '',
        ke_zula: 'YeniZula',
        ke_minecraft: 'Steve_99',
      },
    });
    await kayitDuzenle.handleEditModalSubmit(secondInter);
    assert.equal(secondInter.editReplies.length, 1);
    assert.match(secondInter.editReplies[0].content, /Değişiklik yok/i);
    assert.equal(env.cmdChannelMessages.length, 1);
    assert.equal(env.logChannelMessages.length, 1);
  } finally {
    activityTracker.roleQueue = origQueue;
    directoryRoutes.clearDirectoryCache = origClearDir;
    statsRoutes.clearSummaryCache = origClearSum;
    statsRoutes.clearTopGamesCache = origClearTop;
  }
});

// =========================================================================
// 8. LOG KANALI YOKSA UYARI + DÜZENLEME GEÇERLİ, EMBED SINIRLARI
// =========================================================================

test('Log kanalı yoksa Developer ephemeral uyarılır, konsola yazılır ama düzenleme geçerli kalır; embed sınırları zorlanır', async () => {
  resetDbState();
  seedTargetRegistration();

  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const env = createMockGuildEnv({ logChannelExists: false });
    const inter = createMockModalInteraction({
      guild: env.guild,
      member: env.devMember,
      channel: env.cmdChannel,
      fields: { ke_name: 'LogYokAd', ke_roblox: 'OldRbx', ke_cs2: 'OldCS2' },
    });
    await kayitDuzenle.handleEditModalSubmit(inter);

    // Düzenleme geçerli kalmış olmalı
    assert.equal(database.getRegistrationByDiscordId(TARGET_ID).displayName, 'LogYokAd');
    assert.equal(env.cmdChannelMessages.length, 1);
    // Developer'a ephemeral uyarı gitmiş olmalı
    assert.equal(inter.editReplies.length, 1);
    assert.match(inter.editReplies[0].content, /log kanalına yazılamadı/i);
    assert.ok(warnings.some((w) => w.includes('KAYIT DÜZENLE LOG UYARI')));
  } finally {
    console.warn = origWarn;
  }

  // Embed alan <= 1024 ve toplam <= 6000 sınırı testi
  const hugeWarnings = Array.from({ length: 40 }, (_, i) => `Uzun uyarı satırı ${i} ${'x'.repeat(200)}`);
  const hugeEmbed = kayitDuzenle.buildDetailedAuditLogEmbed({
    editorPlainName: 'DevAli',
    editorId: DEV_ID,
    targetPlainName: 'Hedef',
    targetId: TARGET_ID,
    channelId: CMD_CHANNEL_ID,
    diff: {
      oldDisplayName: 'A',
      newDisplayName: 'B',
      nameChanged: true,
      gameChanges: [],
    },
    nicknameResult: { before: 'A', after: 'B', ok: true, unchanged: false },
    resolvedRobloxUser: null,
    roleResults: Array.from({ length: 30 }, (_, i) => ({
      action: 'add',
      roleId: String(1000 + i),
      roleName: `Rol-${i}-${'r'.repeat(40)}`,
      ok: false,
      error: 'e'.repeat(150),
    })),
    warnings: hugeWarnings,
  });

  const hugeJson = hugeEmbed.toJSON();
  for (const field of hugeJson.fields) {
    assert.ok(field.value.length <= 1024, `Alan 1024 sınırını aştı: ${field.name} (${field.value.length})`);
  }
  assert.ok(kayitDuzenle.computeEmbedTotalLength(hugeEmbed) <= 6000, 'Toplam embed uzunluğu 6000 sınırını aştı');
});

// =========================================================================
// 9. EŞZAMANLI ONAY AKIŞIYLA KİLİT ÇAKIŞMASI, /kayit-bilgi VE /profilim
// =========================================================================

test('Eşzamanlı onay akışı (handleApprove) ile /kayıt-düzenle aynı kilidi paylaşır', async () => {
  resetDbState();
  seedTargetRegistration();
  const env = createMockGuildEnv();

  // /kayıt-düzenle kilidi tutarken handleApprove reddedilmeli
  assert.equal(registrationService.acquireMemberOperationLock(TARGET_ID), true);
  try {
    const staffMember = env.makeMember({
      id: '777777777777777777',
      username: 'Yetkili1',
      roleIds: [config.ROLES.STAFF],
    });
    const approveReplies = [];
    const approveInter = {
      guild: env.guild,
      member: staffMember,
      user: staffMember.user,
      locale: 'tr',
      customId: `btn_approve_${TARGET_ID}`,
      replied: false,
      deferred: false,
      isAutocomplete: () => false,
      isChatInputCommand: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      reply: async (payload) => {
        approveReplies.push(payload);
      },
    };
    await interactionCreateEvent.execute(approveInter);
    assert.equal(approveReplies.length, 1);
    assert.match(approveReplies[0].content, /zaten yürütülüyor/i);
  } finally {
    registrationService.releaseMemberOperationLock(TARGET_ID);
  }

  // interactionCreate yönlendirmesi: ke_form: ve ke_retry: doğrudan kayitDuzenle işleyicilerine yönlenir
  const modalViaRouter = createMockModalInteraction({
    guild: env.guild,
    member: env.devMember,
    channel: env.cmdChannel,
    fields: { ke_name: 'RouterAd', ke_roblox: 'OldRbx', ke_cs2: 'OldCS2' },
  });
  modalViaRouter.isAutocomplete = () => false;
  await interactionCreateEvent.execute(modalViaRouter);
  assert.equal(database.getRegistrationByDiscordId(TARGET_ID).displayName, 'RouterAd');
});

test('/kayit-bilgi "Son düzenleme: tarih • düzenleyen" satırını gösterir ve /profilim güncel veriyi yansıtır', async () => {
  resetDbState();
  seedTargetRegistration();
  const env = createMockGuildEnv();

  // Düzenleme öncesi /kayit-bilgi içinde "Son Düzenleme" olmamalı
  const beforeReplies = [];
  await kayitBilgi.execute({
    member: env.devMember,
    user: env.devMember.user,
    options: {
      getUser: (n) => (n === 'kullanici' ? env.targetMember.user : null),
      getString: () => null,
    },
    reply: async (p) => beforeReplies.push(p),
  });
  const beforeFields = beforeReplies[0].embeds[0].toJSON().fields;
  assert.equal(beforeFields.some((f) => f.name.includes('Son Düzenleme')), false);

  // /kayıt-düzenle ile güncelle
  const modalInter = createMockModalInteraction({
    guild: env.guild,
    member: env.devMember,
    channel: env.cmdChannel,
    fields: { ke_name: 'GuncelAd', ke_roblox: 'OldRbx', ke_cs2: 'GuncelCS2', ke_minecraft: 'Guncel_MC' },
  });
  await kayitDuzenle.handleEditModalSubmit(modalInter);

  // Düzenleme sonrası /kayit-bilgi "Son Düzenleme" alanını göstermeli
  const afterReplies = [];
  await kayitBilgi.execute({
    member: env.devMember,
    user: env.devMember.user,
    options: {
      getUser: (n) => (n === 'kullanici' ? env.targetMember.user : null),
      getString: () => null,
    },
    reply: async (p) => afterReplies.push(p),
  });
  const afterFields = afterReplies[0].embeds[0].toJSON().fields;
  const editField = afterFields.find((f) => f.name.includes('Son Düzenleme'));
  assert.ok(editField, '/kayit-bilgi çıktısında Son Düzenleme alanı bulunmalı');
  assert.match(editField.value, new RegExp(`<@${DEV_ID}>`));
  assert.match(editField.value, /<t:\d+:F>/);

  // /profilim güncel ad ve oyunları göstermeli
  const profReplies = [];
  await profilimCommand.execute({
    guild: env.guild,
    member: env.targetMember,
    user: env.targetMember.user,
    locale: 'tr',
    reply: async (p) => profReplies.push(p),
  });
  const profJson = profReplies[0].embeds[0].toJSON();
  const profText = JSON.stringify(profJson);
  assert.ok(profText.includes('GuncelAd'), '/profilim güncel adı göstermeli');
  assert.ok(profText.includes('GuncelCS2'), '/profilim güncel CS2 adını göstermeli');
  assert.ok(profText.includes('Guncel_MC'), '/profilim yeni Minecraft adını göstermeli');
});
