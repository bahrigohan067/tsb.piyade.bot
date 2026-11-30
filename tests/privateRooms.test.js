const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ActivityType,
  ChannelType,
  Collection,
  Events,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

// Testler için izole geçici veri klasörü
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-private-rooms-test-'));
process.env.DATA_DIR = tempDataDir;
process.env.API_SECRET = 'test-private-rooms-secret';
process.env.GUILD_ID = '1559313292651008040';

const config = require('../config');
const activityConfig = require('../activity.config');
const database = require('../src/utils/database');
const activityTracker = require('../src/utils/activityTracker');
const { ActivityTracker, TRANSFER_REASONS } = activityTracker;
const privateRoomManager = require('../src/utils/privateRoomManager');
const {
  PrivateRoomManager,
  OWNER_CHANNEL_PERMISSIONS,
  sanitizeAndValidateRoomName,
  buildLobbyPromptPayload,
  buildCreateRoomModal,
} = privateRoomManager;
const { createConfiguredClient } = require('../index');

function createFakeClock(startMs = Date.parse('2026-11-22T15:00:00Z')) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();

  const setTimeoutFn = (fn, delay = 0) => {
    const id = nextId++;
    timers.set(id, { id, fn, runAt: now + Math.max(0, Number(delay) || 0), interval: null });
    return { _id: id, unref() {} };
  };
  const clearTimeoutFn = (handle) => {
    if (handle && handle._id) timers.delete(handle._id);
  };
  const setIntervalFn = (fn, delay = 1000) => {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 1000);
    timers.set(id, { id, fn, runAt: now + step, interval: step });
    return { _id: id, unref() {} };
  };
  const clearIntervalFn = clearTimeoutFn;

  const advanceBy = async (ms) => {
    const target = now + Math.max(0, Number(ms) || 0);
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt)) {
          earliest = t;
        }
      }
      if (!earliest) break;
      now = earliest.runAt;
      if (earliest.interval) {
        earliest.runAt = now + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn();
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
    now = target;
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };

  return {
    nowFn: () => now,
    setNow: (ms) => {
      now = ms;
    },
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advanceBy,
  };
}

function makeTestPrConfig(overrides = {}) {
  return {
    ...config.PRIVATE_ROOMS,
    CREATE_QUEUE_GAP_MS: 0,
    ...overrides,
  };
}

function createMockGuildEnv({
  lobbyExists = true,
  cmdExists = true,
  staffRoleExists = true,
  botHasAdmin = false,
  botDeniedPerms = [],
  lobbyDeniedPerms = [],
  cmdDeniedPerms = [],
  channelCreateHook = null,
} = {}) {
  const prCfg = config.PRIVATE_ROOMS;
  const apiLog = {
    cmdMessages: [],
    roomChatMessages: [],
    createdChannels: [],
    deletedChannels: [],
    moves: [],
    permEdits: [],
  };

  const rolesCache = new Collection();
  if (staffRoleExists) {
    rolesCache.set(prCfg.STAFF_ROLE_ID, { id: prCfg.STAFF_ROLE_ID, name: '🛡️| Yetkili', position: 40 });
  }
  rolesCache.set(config.ROLES.REGISTERED_CHECK, { id: config.ROLES.REGISTERED_CHECK, name: 'Cengaver', position: 20 });
  for (const [k, fam] of Object.entries(activityConfig.FAMILIES)) {
    rolesCache.set(fam.roleId, { id: fam.roleId, name: `${k} Aktif`, position: 10, members: new Collection() });
  }

  const channelsCache = new Collection();
  const cmdMsgMap = new Collection();

  const cmdChannel = {
    id: prCfg.COMMAND_CHANNEL_ID,
    name: 'komutlar',
    type: ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => ({
      has: (bit) => !cmdDeniedPerms.includes(bit),
    }),
    messages: {
      cache: cmdMsgMap,
      fetch: async (id) => cmdMsgMap.get(String(id)) || null,
    },
    send: async (payload) => {
      const id = `cmd_m_${apiLog.cmdMessages.length + 1}`;
      const msg = {
        id,
        content: payload.content,
        components: payload.components || [],
        allowedMentions: payload.allowedMentions,
        edits: [],
        deleted: false,
        edit: async (patch) => {
          msg.edits.push(patch);
          if (patch.content !== undefined) msg.content = patch.content;
          if (patch.components !== undefined) msg.components = patch.components;
          return msg;
        },
        delete: async () => {
          msg.deleted = true;
          cmdMsgMap.delete(id);
        },
      };
      apiLog.cmdMessages.push(msg);
      cmdMsgMap.set(id, msg);
      return msg;
    },
  };
  if (cmdExists) channelsCache.set(cmdChannel.id, cmdChannel);

  const LOBBY_CATEGORY_ID = 'cat_private_rooms_1';
  const lobbyChannel = {
    id: prCfg.LOBBY_CHANNEL_ID,
    name: '🔒 ÖZEL ODA Oluşturma/Bekleme',
    type: ChannelType.GuildVoice,
    parentId: LOBBY_CATEGORY_ID,
    members: new Collection(),
    permissionsFor: () => ({
      has: (bit) => !lobbyDeniedPerms.includes(bit),
    }),
  };
  if (lobbyExists) channelsCache.set(lobbyChannel.id, lobbyChannel);

  const generalVoice = {
    id: '910000000000000111',
    name: 'Genel Sohbet',
    type: ChannelType.GuildVoice,
    parentId: 'cat_general',
    members: new Collection(),
    permissionsFor: () => ({ has: () => true }),
  };
  channelsCache.set(generalVoice.id, generalVoice);

  const returnChannel = {
    id: activityConfig.RETURN_CHANNEL_ID,
    name: 'Salon 1 [ Oyun Algılayıcı `Aktif 🟢` ]',
    type: ChannelType.GuildVoice,
    members: new Collection(),
    permissionsFor: () => ({ has: () => true }),
    setName: async (n) => { returnChannel.name = n; },
  };
  channelsCache.set(returnChannel.id, returnChannel);

  for (const game of activityConfig.GAMES) {
    for (const chId of game.voiceChannelIds) {
      if (!channelsCache.has(chId)) {
        channelsCache.set(chId, {
          id: chId,
          name: `${game.name} Voice`,
          type: ChannelType.GuildVoice,
          members: new Collection(),
          permissionsFor: () => ({ has: () => true }),
        });
      }
    }
  }
  for (const chId of activityConfig.ROBLOX_UNKNOWN.voiceChannelIds) {
    if (!channelsCache.has(chId)) {
      channelsCache.set(chId, {
        id: chId,
        name: 'OTHER GAMES',
        type: ChannelType.GuildVoice,
        members: new Collection(),
        permissionsFor: () => ({ has: () => true }),
      });
    }
  }

  let nextChannelSeq = 1;
  function makeCreatedVoiceChannel(opts) {
    const id = `999000000000000${String(nextChannelSeq++).padStart(3, '0')}`;
    const ch = {
      id,
      name: opts.name,
      type: opts.type || ChannelType.GuildVoice,
      parentId: opts.parent || null,
      permissionOverwrites: {
        raw: opts.permissionOverwrites || [],
        edit: async (targetId, permsObj, options) => {
          apiLog.permEdits.push({ channelId: id, targetId: String(targetId), permsObj, options });
        },
      },
      members: new Collection(),
      permissionsFor: () => ({ has: () => true }),
      send: async (payload) => {
        const entry = { channelId: id, content: payload.content, allowedMentions: payload.allowedMentions };
        apiLog.roomChatMessages.push(entry);
        return { id: `rc_m_${apiLog.roomChatMessages.length}` };
      },
      delete: async (reason) => {
        apiLog.deletedChannels.push({ channelId: id, reason });
        channelsCache.delete(id);
      },
    };
    channelsCache.set(id, ch);
    apiLog.createdChannels.push({ id, opts, channel: ch });
    return ch;
  }

  const membersCache = new Collection();
  const presencesCache = new Collection();
  const voiceStatesCache = new Collection();

  const guild = {
    id: config.GUILD_ID,
    name: 'Piyade Test Guild',
    roles: { cache: rolesCache },
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(String(id)) || null,
      create: async (opts) => {
        if (typeof channelCreateHook === 'function') {
          await channelCreateHook(opts);
        }
        return makeCreatedVoiceChannel(opts);
      },
    },
    members: {
      me: {
        id: 'bot_999',
        roles: { highest: { position: 80 } },
        permissions: {
          has: (bit) => {
            if (bit === PermissionFlagsBits.Administrator) return Boolean(botHasAdmin);
            if (botHasAdmin) return true;
            return !botDeniedPerms.includes(bit);
          },
        },
      },
      cache: membersCache,
      fetch: async (id) => membersCache.get(String(id)) || null,
    },
    presences: { cache: presencesCache },
    voiceStates: { cache: voiceStatesCache },
  };

  function makeMember(id, { username = `user_${id}`, displayName = null, isStaff = false, bot = false, voiceChannel = null } = {}) {
    const uid = String(id);
    const roleMap = new Collection();
    roleMap.set(config.ROLES.REGISTERED_CHECK, rolesCache.get(config.ROLES.REGISTERED_CHECK));
    if (isStaff && staffRoleExists) {
      roleMap.set(prCfg.STAFF_ROLE_ID, rolesCache.get(prCfg.STAFF_ROLE_ID));
    }

    const member = {
      id: uid,
      guild,
      displayName: displayName || username,
      user: {
        id: uid,
        username,
        globalName: displayName || username,
        tag: `${username}#0001`,
        bot,
      },
      presence: null,
      roles: {
        cache: roleMap,
        add: async (rid) => {
          const rObj = rolesCache.get(rid) || { id: rid, name: rid };
          roleMap.set(rid, rObj);
        },
        remove: async (rid) => {
          roleMap.delete(rid);
        },
      },
      voice: {
        channelId: voiceChannel ? voiceChannel.id : null,
        channel: voiceChannel || null,
        setChannel: async (targetId, reason) => {
          const prev = member.voice.channel;
          const next = targetId ? channelsCache.get(String(targetId)) || null : null;
          apiLog.moves.push({ userId: uid, from: prev?.id || null, to: next?.id || null, reason });
          if (prev?.members) prev.members.delete(uid);
          member.voice.channelId = next ? next.id : null;
          member.voice.channel = next;
          if (next?.members) next.members.set(uid, member);
          voiceStatesCache.set(uid, { id: uid, guild, member, channelId: member.voice.channelId, channel: next });
        },
      },
    };
    membersCache.set(uid, member);
    if (voiceChannel) {
      voiceChannel.members.set(uid, member);
      voiceStatesCache.set(uid, { id: uid, guild, member, channelId: voiceChannel.id, channel: voiceChannel });
    }
    return member;
  }

  function moveMemberVoice(member, nextChannel, manager = null) {
    const oldState = {
      id: member.id,
      guild,
      member,
      channelId: member.voice.channelId,
      channel: member.voice.channel,
    };
    if (member.voice.channel?.members) member.voice.channel.members.delete(member.id);
    member.voice.channelId = nextChannel ? nextChannel.id : null;
    member.voice.channel = nextChannel || null;
    if (nextChannel?.members) nextChannel.members.set(member.id, member);
    const newState = {
      id: member.id,
      guild,
      member,
      channelId: member.voice.channelId,
      channel: member.voice.channel,
    };
    if (nextChannel) voiceStatesCache.set(member.id, newState);
    else voiceStatesCache.delete(member.id);
    if (manager) manager.handleVoiceStateUpdate(oldState, newState);
    return { oldState, newState };
  }

  return {
    guild,
    apiLog,
    cmdChannel,
    lobbyChannel,
    generalVoice,
    returnChannel,
    LOBBY_CATEGORY_ID,
    makeMember,
    moveMemberVoice,
    makeCreatedVoiceChannel,
  };
}

function resetDb() {
  const curMonth = database.getCurrentIstanbulMonth();
  database.data.privateRooms = { rooms: {}, requests: {}, prompts: {} };
  database.data.activityPrefs = {};
  database.data.activityStats = { month: curMonth, users: {} };
  database.data.activityVoice = { month: curMonth, users: {} };
  database.data.activityMeta = {
    announcedAt: Date.now(),
    returnAnnouncedAt: Date.now(),
    manualAnnouncedAt: Date.now(),
    voiceRoleAnnouncedAt: Date.now(),
    voiceAnnouncedAt: Date.now(),
    lastResetMonth: curMonth,
    globalTransfer: { enabled: true, updatedAt: null, updatedBy: null },
  };
  database.data.languagePrefs = {};
  database.data.localeHints = {};
  database.save();
}

function makeButtonInter({ guild, member, customId, message = null, locale = 'tr' }) {
  const replies = [];
  const updates = [];
  const modals = [];
  return {
    replies,
    updates,
    modals,
    guild,
    member,
    user: member.user,
    customId,
    message,
    locale,
    reply: async (p) => replies.push(p),
    update: async (p) => {
      updates.push(p);
      if (message && typeof message.edit === 'function') {
        await message.edit(p);
      }
    },
    showModal: async (m) => modals.push(m),
  };
}

function makeModalInter({ guild, member, customId, roomName, locale = 'tr' }) {
  const replies = [];
  const editReplies = [];
  const deferCalls = [];
  return {
    replies,
    editReplies,
    deferCalls,
    guild,
    member,
    user: member.user,
    customId,
    locale,
    fields: {
      getTextInputValue: (k) => (k === 'pr_room_name' ? roomName : ''),
    },
    reply: async (p) => replies.push(p),
    deferReply: async (p) => deferCalls.push(p),
    editReply: async (p) => editReplies.push(p),
  };
}

function makeSelectInter({ guild, member, customId, values, locale = 'tr' }) {
  const replies = [];
  return {
    replies,
    guild,
    member,
    user: member.user,
    customId,
    values,
    locale,
    reply: async (p) => replies.push(p),
  };
}

test.before(() => {
  database.init();
});

test.after(() => {
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {}
});

// =========================================================================
// 1. YAPILANDIRMA, AÇILIŞ DOĞRULAMASI VE TEK DİNLEYİCİ KONTROLÜ
// =========================================================================

test('1. PRIVATE_ROOMS sabitleri, açılış izin/kanal doğrulaması (çökmeden) ve tek voiceStateUpdate dinleyicisi', () => {
  assert.equal(config.PRIVATE_ROOMS.LOBBY_CHANNEL_ID, '1576645331360284913');
  assert.equal(config.PRIVATE_ROOMS.STAFF_ROLE_ID, '1568543109720317992');
  assert.equal(config.PRIVATE_ROOMS.COMMAND_CHANNEL_ID, '1559316204030533722');
  assert.equal(config.PRIVATE_ROOMS.DELETE_HOUR, 3);
  assert.equal(config.PRIVATE_ROOMS.MAX_ROOMS, 15);
  assert.equal(config.PRIVATE_ROOMS.MAX_ROOMS_PER_OWNER, 1);

  const warnings = [];
  const mgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    logger: { log: () => {}, warn: (m) => warnings.push(m), error: () => {} },
  });

  const badEnv = createMockGuildEnv({
    lobbyExists: false,
    cmdExists: false,
    staffRoleExists: false,
    botDeniedPerms: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.MoveMembers],
  });
  const res = mgr.validateConfigWithGuild(badEnv.guild);
  assert.equal(res.ok, false);
  assert.equal(res.capabilities.lobbyOk, false);
  assert.equal(res.capabilities.commandChannelOk, false);
  assert.equal(res.capabilities.staffRoleOk, false);
  assert.equal(res.capabilities.canCreateRooms, false);
  assert.equal(res.capabilities.canMoveMembers, false);
  assert.ok(warnings.length >= 5);

  // Tek merkezi voiceStateUpdate dinleyicisi kontrolü
  const client = createConfiguredClient({ includePresenceIntent: false });
  assert.equal(client.listenerCount(Events.VoiceStateUpdate), 1);
  assert.equal(client.listenerCount(Events.ChannelDelete), 1);
});

// =========================================================================
// 2. LOBİYE GİRİŞ, BUTONLAR, COOLDOWN, MUTE YOKSAYMA VE TTL SİLME
// =========================================================================

test('2. Lobiye giriş: Yetkili 2 buton, normal üye 1 buton, yalnızca o üye etiketli, mute/deafen yoksay, cooldown ve TTL/çıkış silme', async () => {
  resetDb();
  const clock = createFakeClock();
  const env = createMockGuildEnv();
  const mgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild);

  const staff = env.makeMember('10001', { username: 'YetkiliAli', isStaff: true });
  const regular = env.makeMember('10002', { username: 'NormalVeli', isStaff: false });
  const botMember = env.makeMember('10099', { username: 'BotTest', bot: true });

  // Bot girişi yoksayılır
  env.moveMemberVoice(botMember, env.lobbyChannel, mgr);
  await Promise.resolve();
  assert.equal(env.apiLog.cmdMessages.length, 0);

  // Yetkili lobiye girer -> 2 buton (Oda Kur + Odaya Katıl), yalnızca yetkili etiketli, TR+EN
  env.moveMemberVoice(staff, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  assert.equal(env.apiLog.cmdMessages.length, 1);
  const staffMsg = env.apiLog.cmdMessages[0];
  assert.deepEqual(staffMsg.allowedMentions, { parse: [], users: [staff.id] });
  assert.match(staffMsg.content, /Özel Oda Sistemi/);
  assert.match(staffMsg.content, /Private Room System/);
  const staffBtns = staffMsg.components[0].toJSON().components;
  assert.equal(staffBtns.length, 2);
  assert.equal(staffBtns[0].custom_id, `pr_make:${staff.id}`);
  assert.equal(staffBtns[1].custom_id, `pr_join:${staff.id}`);
  for (const b of staffBtns) {
    assert.ok(b.label.length <= 80);
    assert.ok(b.custom_id.length <= 100);
  }

  // Aynı kanalda mute/deafen değişimi tetiklemez
  mgr.handleVoiceStateUpdate(
    { id: staff.id, guild: env.guild, member: staff, channelId: env.lobbyChannel.id, selfMute: false },
    { id: staff.id, guild: env.guild, member: staff, channelId: env.lobbyChannel.id, selfMute: true }
  );
  await clock.advanceBy(10);
  assert.equal(env.apiLog.cmdMessages.length, 1);

  // PROMPT_COOLDOWN_SEC (30 sn) içinde çıkıp tekrar girince ikinci mesaj ATILMAZ
  env.moveMemberVoice(staff, env.generalVoice, mgr);
  await clock.advanceBy(10000);
  env.moveMemberVoice(staff, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  assert.equal(env.apiLog.cmdMessages.length, 1, '30 sn cooldown içinde ikinci prompt atılmamalı');

  // Başka biri başkasının butonuna basarsa reddedilir
  const wrongClick = makeButtonInter({ guild: env.guild, member: regular, customId: `pr_make:${staff.id}`, message: staffMsg });
  await mgr.handleButton(wrongClick);
  assert.equal(wrongClick.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(wrongClick.replies[0].content, /sana ait değil/i);

  // Normal üye lobiye girer -> YALNIZCA 1 buton (Odaya Katıl)
  env.moveMemberVoice(regular, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  assert.equal(env.apiLog.cmdMessages.length, 2);
  const regMsg = env.apiLog.cmdMessages[1];
  const regBtns = regMsg.components[0].toJSON().components;
  assert.equal(regBtns.length, 1);
  assert.equal(regBtns[0].custom_id, `pr_join:${regular.id}`);
  assert.deepEqual(regMsg.allowedMentions, { parse: [], users: [regular.id] });

  // Normal üye lobiden çıkıp işlem yapmazsa 60 sn tolerans sonrası mesaj silinir
  env.moveMemberVoice(regular, null, mgr);
  await clock.advanceBy(59000);
  assert.equal(regMsg.deleted, false);
  await clock.advanceBy(2000);
  assert.equal(regMsg.deleted, true, 'Lobiden çıktıktan 60 sn sonra prompt silinmeli');

  // Yetkili lobide kalsa bile PROMPT_TTL_MIN (10 dk) sonunda prompt silinir
  await clock.advanceBy(10 * 60 * 1000);
  assert.equal(staffMsg.deleted, true, '10 dk TTL dolunca prompt silinmeli');

  mgr.shutdown();
});

// =========================================================================
// 3. ODA KURMA: YETKİ, AD TEMİZLİĞİ, İZİNLER, EKSİK BOT İZNİ, SINIRLAR, ÇİFT TIKLAMA
// =========================================================================

test('3. Oda Kur: yetki, ad temizliği/çift 🔒, izinler (@everyone/Yetkili/Sahip/Bot + MentionEveryone/ManageWebhooks hariç), eksik izin yedeği, sınırlar ve çift tıklama', async () => {
  resetDb();

  // A) Ad temizliği ve doğrulama testleri
  assert.equal(sanitizeAndValidateRoomName('🔒 Takım Sohbeti').channelName, '🔒 Takım Sohbeti');
  assert.equal(sanitizeAndValidateRoomName('🔒🔒 VIP Oda').channelName, '🔒 VIP Oda');
  assert.equal(sanitizeAndValidateRoomName('  @#Oyun   Odası  ').channelName, '🔒 Oyun Odası');
  assert.equal(sanitizeAndValidateRoomName('@everyone').ok, false);
  assert.equal(sanitizeAndValidateRoomName('https://evil.com').ok, false);
  assert.equal(sanitizeAndValidateRoomName('discord.gg/abc').ok, false);
  assert.equal(sanitizeAndValidateRoomName('orospu').ok, false);
  assert.equal(sanitizeAndValidateRoomName('a').ok, false);
  assert.equal(sanitizeAndValidateRoomName('x'.repeat(41)).ok, false);
  assert.equal(sanitizeAndValidateRoomName('yok').ok, false);

  const clock = createFakeClock();
  // Botun UseSoundboard ve PrioritySpeaker izinlerinin olmadığını simüle et -> eksik izin alt kümesi uygulanıp bildirilmeli
  const env = createMockGuildEnv({
    botDeniedPerms: [PermissionFlagsBits.UseSoundboard, PermissionFlagsBits.PrioritySpeaker],
  });
  const warnings = [];
  const mgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: (m) => warnings.push(m), error: () => {} },
  });
  await mgr.initForGuild(env.guild);

  const staff = env.makeMember('20001', { username: 'YetkiliKuran', isStaff: true });
  const regular = env.makeMember('20002', { username: 'NormalUye', isStaff: false });

  // Normal üye pr_make basarsa reddedilir
  env.moveMemberVoice(regular, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  const regPrompt = env.apiLog.cmdMessages[0];
  const nonStaffMake = makeButtonInter({ guild: env.guild, member: regular, customId: `pr_make:${regular.id}`, message: regPrompt });
  await mgr.handleButton(nonStaffMake);
  assert.match(nonStaffMake.replies[0].content, /yalnızca Yetkililer/i);

  // Yetkili lobiye girer, Oda Kur butonuna basar -> modal açılır (başlık <= 45)
  env.moveMemberVoice(staff, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  const staffPrompt = env.apiLog.cmdMessages[1];
  const makeBtn = makeButtonInter({ guild: env.guild, member: staff, customId: `pr_make:${staff.id}`, message: staffPrompt });
  await mgr.handleButton(makeBtn);
  assert.equal(makeBtn.modals.length, 1);
  const modalJson = makeBtn.modals[0].toJSON();
  assert.equal(modalJson.custom_id, `pr_name:${staff.id}`);
  assert.ok(modalJson.title.length <= 45);

  // Çift tıklama koruması: aynı anda iki modal gönderilirse yalnızca TEK oda kurulur
  const m1 = makeModalInter({ guild: env.guild, member: staff, customId: `pr_name:${staff.id}`, roomName: '🔒 VIP Sohbet' });
  const m2 = makeModalInter({ guild: env.guild, member: staff, customId: `pr_name:${staff.id}`, roomName: 'İkinci Deneme' });
  await Promise.all([mgr.handleModalSubmit(m1), mgr.handleModalSubmit(m2)]);

  assert.equal(env.apiLog.createdChannels.length, 1, 'Çift tıklamada yalnızca 1 oda kurulmalı');
  const created = env.apiLog.createdChannels[0];
  assert.equal(created.opts.name, '🔒 VIP Sohbet');
  assert.ok(created.opts.name.length <= 100);
  assert.equal(created.opts.parent, env.LOBBY_CATEGORY_ID, 'Lobinin kategorisinde açılmalı');

  // İzinler kontrolü
  const overwrites = created.opts.permissionOverwrites;
  const everyoneOv = overwrites.find((o) => o.id === env.guild.id);
  assert.ok(everyoneOv.allow.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(everyoneOv.deny.includes(PermissionFlagsBits.Connect));
  assert.ok(everyoneOv.deny.includes(PermissionFlagsBits.Speak));
  assert.ok(everyoneOv.deny.includes(PermissionFlagsBits.Stream));

  const staffRoleOv = overwrites.find((o) => o.id === config.PRIVATE_ROOMS.STAFF_ROLE_ID);
  assert.ok(staffRoleOv.allow.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(staffRoleOv.deny.includes(PermissionFlagsBits.Connect), 'Yetkili rolü istek olmadan girememeli');

  const botOv = overwrites.find((o) => o.id === env.guild.members.me.id);
  assert.ok(botOv.allow.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(botOv.allow.includes(PermissionFlagsBits.Connect));
  assert.ok(botOv.allow.includes(PermissionFlagsBits.ManageChannels));
  assert.ok(botOv.allow.includes(PermissionFlagsBits.ManageRoles));
  assert.ok(botOv.allow.includes(PermissionFlagsBits.MoveMembers));

  const ownerOv = overwrites.find((o) => o.id === staff.id);
  assert.ok(ownerOv.allow.includes(PermissionFlagsBits.ManageChannels));
  assert.ok(ownerOv.allow.includes(PermissionFlagsBits.ManageRoles));
  assert.ok(ownerOv.allow.includes(PermissionFlagsBits.MoveMembers));
  assert.equal(ownerOv.allow.includes(PermissionFlagsBits.MentionEveryone), false, 'MentionEveryone VERİLMEMELİ');
  assert.equal(ownerOv.allow.includes(PermissionFlagsBits.ManageWebhooks), false, 'ManageWebhooks VERİLMEMELİ');
  // Botun sahip olmadığı 2 izin alt kümeden çıkarılıp Yetkiliye ve konsola bildirilmiş olmalı
  assert.equal(ownerOv.allow.includes(PermissionFlagsBits.UseSoundboard), false);
  assert.equal(ownerOv.allow.includes(PermissionFlagsBits.PrioritySpeaker), false);
  assert.match(m1.editReplies[0].content, /UseSoundboard/);
  assert.ok(warnings.some((w) => w.includes('UseSoundboard')));
  assert.equal(OWNER_CHANNEL_PERMISSIONS.length, 19);

  // Prompt güncellendi, butonlar kalktı ve sahip lobiden yeni odaya taşındı
  assert.match(staffPrompt.content, /Oda kuruldu/);
  assert.equal(staffPrompt.components.length, 0);
  assert.equal(staff.voice.channelId, created.id, 'Sahip lobideyse yeni odaya taşınmalı');

  // Sahip odadan çıkıp oda boşalsa bile SİLİNMEZ
  env.moveMemberVoice(staff, null, mgr);
  await clock.advanceBy(120000);
  assert.ok(database.getPrivateRoom(created.id), 'Oda boşalsa bile silinmemeli');
  assert.equal(env.apiLog.deletedChannels.length, 0);

  // MAX_ROOMS_PER_OWNER=1: ikinci oda kurmaya çalışınca "Zaten bir odan var" der
  env.moveMemberVoice(staff, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  const staffPrompt2 = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];
  const makeAgain = makeButtonInter({ guild: env.guild, member: staff, customId: `pr_make:${staff.id}`, message: staffPrompt2 });
  await mgr.handleButton(makeAgain);
  assert.match(makeAgain.replies[0].content, /Zaten bir odan var/);

  // MAX_ROOMS=1 sınırı (env.guild'deki ilk oda hâlâ açıkken başka Yetkili 2. odayı açamaz)
  const capMgr = new PrivateRoomManager({
    config: makeTestPrConfig({ MAX_ROOMS: 1 }),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await capMgr.initForGuild(env.guild);
  const staff2 = env.makeMember('20066', { username: 'YetkiliCap', isStaff: true });
  const modalCap = makeModalInter({ guild: env.guild, member: staff2, customId: `pr_name:${staff2.id}`, roomName: 'Sinir Oda' });
  await capMgr.handleModalSubmit(modalCap);
  assert.match(modalCap.editReplies[0].content, /maksimum açık özel oda sınırına/i);

  // Kategori dolu (50 kanal / 50035) hatası net mesaj verir
  const fullEnv = createMockGuildEnv({
    channelCreateHook: async () => {
      const err = new Error('Maximum number of channels in category reached (50)');
      err.code = 50035;
      throw err;
    },
  });
  const fullMgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await fullMgr.initForGuild(fullEnv.guild);
  const staffFull = fullEnv.makeMember('20055', { username: 'YetkiliFull', isStaff: true });
  const modalFull = makeModalInter({ guild: fullEnv.guild, member: staffFull, customId: `pr_name:${staffFull.id}`, roomName: 'Kategori Dolu' });
  await fullMgr.handleModalSubmit(modalFull);
  assert.match(modalFull.editReplies[0].content, /50/);

  // 50013 (Discord izin reddi) durumunda temel alt küme ile yedek oluşturma + uyarı
  let attempt50013 = 0;
  const retryWarnings = [];
  const retryEnv = createMockGuildEnv({
    channelCreateHook: async () => {
      attempt50013 += 1;
      if (attempt50013 === 1) {
        const err = new Error('Missing Permissions');
        err.code = 50013;
        throw err;
      }
    },
  });
  const retryMgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: (m) => retryWarnings.push(m), error: () => {} },
  });
  await retryMgr.initForGuild(retryEnv.guild);
  const staffRetry = retryEnv.makeMember('20077', { username: 'YetkiliRetry', isStaff: true });
  const modalRetry = makeModalInter({ guild: retryEnv.guild, member: staffRetry, customId: `pr_name:${staffRetry.id}`, roomName: 'Yedek Izin' });
  await retryMgr.handleModalSubmit(modalRetry);
  assert.equal(attempt50013, 2, '50013 sonrası temel alt küme ile 2. deneme yapılmalı');
  assert.equal(retryEnv.apiLog.createdChannels.length, 1);
  assert.match(modalRetry.editReplies[0].content, /Özel odan kuruldu/);
  assert.ok(retryWarnings.some((w) => w.includes('50013')));

  mgr.shutdown();
  fullMgr.shutdown();
  capMgr.shutdown();
  retryMgr.shutdown();
});

// =========================================================================
// 4. ODAYA KATIL, YETKİLİ-YETKİLİ İSTEK AKIŞI, ONAY/RET, SÜRE DOLMASI VE YENİDEN BAŞLATMA
// =========================================================================

test('4. Odaya Katıl: liste (<=25), açık oda yok, Yetkili-Yetkili istek, onay/izin/taşıma, ret, cooldown, TTL ve yeniden başlatma sonrası düğmeler', async () => {
  resetDb();
  const clock = createFakeClock();
  const env = createMockGuildEnv();
  const mgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild);

  const ownerStaff = env.makeMember('30001', { username: 'SahipYetkili', displayName: 'Sahip Yetkili', isStaff: true });
  const otherStaff = env.makeMember('30002', { username: 'DigerYetkili', displayName: 'Diğer Yetkili', isStaff: true });
  const normalUser = env.makeMember('30003', { username: 'Katilimci', displayName: 'Katılımcı', isStaff: false });

  // Açık oda yokken Odaya Katıl -> TR ve EN metin doğrulaması
  env.moveMemberVoice(normalUser, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  const joinEmpty = makeButtonInter({
    guild: env.guild,
    member: normalUser,
    customId: `pr_join:${normalUser.id}`,
    message: env.apiLog.cmdMessages[0],
  });
  await mgr.handleButton(joinEmpty);
  assert.match(joinEmpty.replies[0].content, /Şu an açık özel oda yok/);

  const joinEmptyEn = makeButtonInter({
    guild: env.guild,
    member: normalUser,
    customId: `pr_join:${normalUser.id}`,
    message: env.apiLog.cmdMessages[0],
    locale: 'en-US',
  });
  await mgr.handleButton(joinEmptyEn);
  assert.match(joinEmptyEn.replies[0].content, /no open private rooms/i);

  // Sahip Yetkili oda kurar ve yeni odada bulunur
  env.moveMemberVoice(ownerStaff, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  const createModal = makeModalInter({
    guild: env.guild,
    member: ownerStaff,
    customId: `pr_name:${ownerStaff.id}`,
    roomName: 'Yönetim Odası',
  });
  await mgr.handleModalSubmit(createModal);
  const roomId = env.apiLog.createdChannels[0].id;
  assert.equal(ownerStaff.voice.channelId, roomId);

  // Diğer Yetkili lobiye girer -> Odaya Katıl -> Sahip Yetkili'nin odasını seçer (Yetkili-Yetkili istek akışı!)
  env.moveMemberVoice(otherStaff, env.lobbyChannel, mgr);
  await clock.advanceBy(10);
  const otherStaffPrompt = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];
  const joinStaffBtn = makeButtonInter({
    guild: env.guild,
    member: otherStaff,
    customId: `pr_join:${otherStaff.id}`,
    message: otherStaffPrompt,
  });
  await mgr.handleButton(joinStaffBtn);
  const selectJson = joinStaffBtn.replies[0].components[0].toJSON().components[0];
  assert.equal(selectJson.custom_id, `pr_pick:${otherStaff.id}`);
  assert.equal(selectJson.options.length, 1);
  assert.equal(selectJson.options[0].value, roomId);

  const pickStaff = makeSelectInter({
    guild: env.guild,
    member: otherStaff,
    customId: `pr_pick:${otherStaff.id}`,
    values: [roomId],
  });
  await mgr.handleSelectMenu(pickStaff);
  assert.match(pickStaff.replies[0].content, /oda sahibine gönderildi/i);

  const reqMsg = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];
  assert.deepEqual(reqMsg.allowedMentions, { parse: [], users: [ownerStaff.id] }, 'Yalnızca oda sahibi etiketlenmeli');
  const reqBtns = reqMsg.components[0].toJSON().components;
  const okCustomId = reqBtns[0].custom_id;
  const noCustomId = reqBtns[1].custom_id;
  assert.ok(okCustomId.startsWith('pr_ok:'));
  assert.ok(noCustomId.startsWith('pr_no:'));
  for (const b of reqBtns) {
    assert.ok(b.label.length <= 80);
    assert.ok(b.custom_id.length <= 100);
  }

  // Aynı kişi aynı odaya tekrar istek gönderemez (bekleyen istek engeli)
  const dupPick = makeSelectInter({ guild: env.guild, member: otherStaff, customId: `pr_pick:${otherStaff.id}`, values: [roomId] });
  await mgr.handleSelectMenu(dupPick);
  assert.match(dupPick.replies[0].content, /bekleyen bir erişim isteğin var/i);

  // Oda sahibi olmayan biri Onayla'ya basarsa reddedilir
  const wrongApprove = makeButtonInter({ guild: env.guild, member: normalUser, customId: okCustomId, message: reqMsg });
  await mgr.handleButton(wrongApprove);
  assert.match(wrongApprove.replies[0].content, /yalnızca oda sahibi/i);

  // BOT YENİDEN BAŞLAR: yeni PrivateRoomManager + database.init() ile eski düğme çalışmaya devam eder!
  mgr.shutdown();
  database.data.privateRooms = { rooms: {}, requests: {}, prompts: {} };
  database.init();
  const mgr2 = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr2.initForGuild(env.guild);

  // Oda sahibi yeniden başlatmadan SONRA Onayla'ya basar -> izin verilir + lobi->oda taşınır
  const approveInter = makeButtonInter({ guild: env.guild, member: ownerStaff, customId: okCustomId, message: reqMsg });
  await mgr2.handleButton(approveInter);
  assert.equal(env.apiLog.permEdits.length, 1);
  assert.equal(env.apiLog.permEdits[0].targetId, otherStaff.id);
  assert.equal(env.apiLog.permEdits[0].permsObj.Connect, true);
  assert.equal(env.apiLog.permEdits[0].permsObj.ViewChannel, true);
  assert.ok(database.getPrivateRoom(roomId).approved.includes(otherStaff.id));
  assert.equal(otherStaff.voice.channelId, roomId, 'Onaylanınca lobideki üye odaya taşınmalı');
  assert.match(reqMsg.content, /Onaylandı/);

  // Normal üye istek atar -> Oda sahibi Reddeder -> kısa etiketli ret mesajı gider ve 2 dk sonra silinir
  const pickNormal = makeSelectInter({ guild: env.guild, member: normalUser, customId: `pr_pick:${normalUser.id}`, values: [roomId] });
  await mgr2.handleSelectMenu(pickNormal);
  const normReqMsg = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];
  const normNoId = normReqMsg.components[0].toJSON().components[1].custom_id;

  const rejectInter = makeButtonInter({ guild: env.guild, member: ownerStaff, customId: normNoId, message: normReqMsg });
  await mgr2.handleButton(rejectInter);
  assert.match(normReqMsg.content, /Reddedildi/);
  const rejectInfoMsg = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];
  assert.deepEqual(rejectInfoMsg.allowedMentions, { parse: [], users: [normalUser.id] });
  assert.match(rejectInfoMsg.content, /reddedildi/i);

  // Ret sonrası REQUEST_COOLDOWN_SEC (60 sn) içinde tekrar istek engellenir
  const cooldownPick = makeSelectInter({ guild: env.guild, member: normalUser, customId: `pr_pick:${normalUser.id}`, values: [roomId] });
  await mgr2.handleSelectMenu(cooldownPick);
  assert.match(cooldownPick.replies[0].content, /sn bekle/i);

  // 2 dk sonra geçici onay/ret bilgi mesajı silinir ve cooldown bitince yeni istek 15 dk sonra süresi dolar
  await clock.advanceBy(121000);
  assert.equal(rejectInfoMsg.deleted, true, 'Ret bilgisi 2 dk sonra silinmeli');

  const expirePick = makeSelectInter({ guild: env.guild, member: normalUser, customId: `pr_pick:${normalUser.id}`, values: [roomId] });
  await mgr2.handleSelectMenu(expirePick);
  const expReqMsg = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];
  await clock.advanceBy(15 * 60 * 1000 + 1000);
  assert.match(expReqMsg.content, /Süresi doldu/);
  assert.equal(expReqMsg.components.length, 0);

  // Kaydı bulunamayan eski düğme -> ephemeral "Bu mesaj eskidi."
  const staleBtn = makeButtonInter({ guild: env.guild, member: ownerStaff, customId: 'pr_ok:nonexistent_old_req' });
  await mgr2.handleButton(staleBtn);
  assert.match(staleBtn.replies[0].content, /Bu mesaj eskidi/);

  mgr2.shutdown();
});

// =========================================================================
// 5. GÜNLÜK 03:00 TEMİZLİĞİ, 02:50 UYARI, AÇILIŞ CATCH-UP, SAHİP AYRILMA & ELLE SİLME
// =========================================================================

test('5. 03:00 temizliği (02:50 oda içi uyarı, lobiye taşıma, istek kapama), açılışta eksik temizlik, sahip ayrılma ve elle silme', async () => {
  resetDb();
  // 2026-11-23 02:49:00 Europe/Istanbul = 2026-11-22T23:49:00Z
  const clock = createFakeClock(Date.parse('2026-11-22T23:49:00Z'));
  const env = createMockGuildEnv();
  const mgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild);

  const owner = env.makeMember('40001', { username: 'GeceSahip', isStaff: true, voiceChannel: env.lobbyChannel });
  const guest = env.makeMember('40002', { username: 'GeceMisafir', isStaff: false, voiceChannel: env.lobbyChannel });

  // Oda kur (02:49 Istanbul)
  const createM = makeModalInter({ guild: env.guild, member: owner, customId: `pr_name:${owner.id}`, roomName: 'Gece Sohbeti' });
  await mgr.handleModalSubmit(createM);
  const roomId = env.apiLog.createdChannels[0].id;
  const roomCh = env.guild.channels.cache.get(roomId);

  // Misafir odaya istek göndersin (bekleyen istek 03:00'te kapanmalı)
  const pickGuest = makeSelectInter({ guild: env.guild, member: guest, customId: `pr_pick:${guest.id}`, values: [roomId] });
  await mgr.handleSelectMenu(pickGuest);
  const pendingReqMsg = env.apiLog.cmdMessages[env.apiLog.cmdMessages.length - 1];

  const cmdCountBeforeWarn = env.apiLog.cmdMessages.length;

  // 1 dk ilerle -> 02:50 Istanbul: oda sohbetine uyarı gider, KOMUT KANALINA mesaj ATILMAZ
  await clock.advanceBy(60 * 1000);
  assert.equal(env.apiLog.roomChatMessages.length, 1);
  assert.equal(env.apiLog.roomChatMessages[0].channelId, roomId);
  assert.match(env.apiLog.roomChatMessages[0].content, /03:00'te silinecek/);
  assert.equal(env.apiLog.cmdMessages.length, cmdCountBeforeWarn, '02:50 uyarısı komut kanalına atılmamalı');

  // 10 dk ilerle -> 03:00 Istanbul: içerdeki sahip lobiye taşınır, kanal silinir, bekleyen istek kapatılır, DB temizlenir
  await clock.advanceBy(10 * 60 * 1000);
  assert.equal(owner.voice.channelId, env.lobbyChannel.id, 'Silmeden önce odadakiler lobiye taşınmalı');
  assert.equal(env.guild.channels.cache.has(roomId), false, 'Oda kanalı 03:00te silinmeli');
  assert.equal(database.getAllPrivateRooms().length, 0);
  assert.match(pendingReqMsg.content, /Süresi doldu/);

  mgr.shutdown();

  // Açılışta eksik 03:00 temizliği: 03:00'ten ÖNCE kurulmuş oda silinir, 03:00'ten SONRA kurulmuş oda kalır
  resetDb();
  const bootClock = createFakeClock(Date.parse('2026-11-23T01:30:00Z')); // 04:30 Istanbul (03:00 geçmiş)
  const bootEnv = createMockGuildEnv();
  const oldCh = bootEnv.makeCreatedVoiceChannel({ name: '🔒 Eski Oda' });
  const newCh = bootEnv.makeCreatedVoiceChannel({ name: '🔒 Yeni Oda' });
  database.setPrivateRoom(oldCh.id, {
    channelId: oldCh.id,
    ownerId: '40010',
    name: 'Eski Oda',
    createdAt: Date.parse('2026-11-22T22:00:00Z'), // 01:00 Istanbul (03:00 öncesi!)
    approved: [],
  });
  database.setPrivateRoom(newCh.id, {
    channelId: newCh.id,
    ownerId: '40011',
    name: 'Yeni Oda',
    createdAt: Date.parse('2026-11-23T00:30:00Z'), // 03:30 Istanbul (03:00 sonrası!)
    approved: [],
  });

  const bootMgr = new PrivateRoomManager({
    config: makeTestPrConfig(),
    db: database,
    nowFn: bootClock.nowFn,
    setTimeoutFn: bootClock.setTimeoutFn,
    clearTimeoutFn: bootClock.clearTimeoutFn,
    setIntervalFn: bootClock.setIntervalFn,
    clearIntervalFn: bootClock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await bootMgr.initForGuild(bootEnv.guild);
  assert.equal(database.getPrivateRoom(oldCh.id), null, '03:00 öncesi oda açılışta temizlenmeli');
  assert.ok(database.getPrivateRoom(newCh.id), '03:00 sonrası yeni oda korunmalı');

  // Sahip sunucudan ayrılınca odası hemen silinir
  const leavingOwner = bootEnv.makeMember('40011', { username: 'AyrilanSahip', isStaff: true });
  await bootMgr.handleMemberRemove(leavingOwner);
  assert.equal(database.getPrivateRoom(newCh.id), null, 'Sahip ayrılınca oda hemen silinmeli');
  assert.equal(bootEnv.guild.channels.cache.has(newCh.id), false);

  // Kanal elle silinirse kayıt ve bekleyen istekler temizlenir
  const manualCh = bootEnv.makeCreatedVoiceChannel({ name: '🔒 Elle Silinecek' });
  database.setPrivateRoom(manualCh.id, {
    channelId: manualCh.id,
    ownerId: '40020',
    name: 'Elle Silinecek',
    createdAt: bootClock.nowFn(),
    approved: [],
  });
  const mReqMsg = await bootEnv.cmdChannel.send({ content: 'pending req' });
  database.setPrivateRoomRequest('req_manual_1', {
    id: 'req_manual_1',
    channelId: manualCh.id,
    requesterId: '40021',
    ownerId: '40020',
    createdAt: bootClock.nowFn(),
    messageId: mReqMsg.id,
    status: 'pending',
  });
  await bootMgr.handleChannelDelete({ id: manualCh.id, guild: bootEnv.guild });
  assert.equal(database.getPrivateRoom(manualCh.id), null);
  assert.equal(database.getPrivateRoomRequest('req_manual_1'), null);
  assert.match(mReqMsg.content, /Süresi doldu/);

  assert.ok(roomCh);
  bootMgr.shutdown();
});

// =========================================================================
// 6. ACTIVITY TRACKER DIŞLAMASI VE SES SÜRESİ ETKİLEŞİMİ
// =========================================================================

test('6. activityTracker: lobi ve özel odalardan otomatik ses aktarma/dönüş YAPILMAZ (EXCLUDED_CHANNEL); lobi ses süresine sayılmaz, özel oda SAYILIR', async () => {
  resetDb();
  const clock = createFakeClock(Date.parse('2026-11-22T15:00:00Z'));
  const env = createMockGuildEnv();
  const tracker = new ActivityTracker({
    config: {
      ...activityConfig,
      TIMINGS: {
        ...activityConfig.TIMINGS,
        ROLE_QUEUE_GAP_MS: 0,
        MOVE_QUEUE_GAP_MS: 0,
        STARTUP_CLEANUP_DELAY_MS: 99999999,
        HOURLY_LOG_INTERVAL_MS: 99999999,
        MONTHLY_CHECK_INTERVAL_MS: 99999999,
        ROLE_CLEANUP_INTERVAL_MS: 99999999,
      },
    },
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await tracker.initForGuild(env.guild);

  const prChannel = env.makeCreatedVoiceChannel({ name: '🔒 Dinamik Ozel Oda' });
  database.setPrivateRoom(prChannel.id, {
    channelId: prChannel.id,
    ownerId: '50001',
    name: 'Dinamik Ozel Oda',
    createdAt: clock.nowFn(),
    approved: [],
  });

  const gamer = env.makeMember('50002', { username: 'OyuncuTest', voiceChannel: env.lobbyChannel });
  gamer.presence = {
    userId: gamer.id,
    user: gamer.user,
    member: gamer,
    guild: env.guild,
    status: 'online',
    activities: [{ type: ActivityType.Playing, name: 'Counter-Strike 2' }],
  };
  env.guild.presences.cache.set(gamer.id, gamer.presence);

  // 1) Lobide oyun oynarken aktarma YAPILMAZ (EXCLUDED_CHANNEL) ve lobi ses süresi SAYILMAZ
  assert.equal(tracker.isChannelBlockedForMove(env.guild, env.lobbyChannel), true);
  assert.equal(tracker.isVoiceChannelCountedForStats(env.guild, env.lobbyChannel.id, env.lobbyChannel), false);
  const resLobby = await tracker.evaluateTransfer(gamer, 'voice-join');
  assert.equal(resLobby.reason, TRANSFER_REASONS.EXCLUDED_CHANNEL);

  // 2) Özel odada oyun oynarken aktarma YAPILMAZ (EXCLUDED_CHANNEL) AMA özel oda ses süresi SAYILIR!
  assert.equal(tracker.isChannelBlockedForMove(env.guild, prChannel), true);
  assert.equal(tracker.isVoiceChannelCountedForStats(env.guild, prChannel.id, prChannel), true);
  env.moveMemberVoice(gamer, prChannel, tracker);
  const resPr = await tracker.evaluateTransfer(gamer, 'voice-switch');
  assert.equal(resPr.reason, TRANSFER_REASONS.EXCLUDED_CHANNEL);

  // Özel odada 65 sn kalsın -> 60 sn checkpoint ses süresi yazılmalı!
  await clock.advanceBy(65000);
  assert.equal(database.getUserVoiceSeconds(gamer.id), 60, 'Özel odada geçirilen ses süresi sayılmalı');

  // 3) Oyun bitişi Salon 1 dönüşü özel odadan ÇEKMEZ (RETURN_ONLY_FROM_GAME_CHANNELS false olsa bile!)
  tracker.config.RETURN_ONLY_FROM_GAME_CHANNELS = false;
  const retRes = await tracker.evaluateReturnToLobby({
    userId: gamer.id,
    member: gamer,
    guild: env.guild,
    displayGameName: 'CS2',
  });
  assert.equal(retRes.reason, TRANSFER_REASONS.RETURN_SKIPPED_NOT_GAME_CHANNEL);
  assert.equal(gamer.voice.channelId, prChannel.id);

  await tracker.shutdown();
});
