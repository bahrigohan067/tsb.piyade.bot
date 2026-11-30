const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {
  ActivityType,
  ChannelType,
  Collection,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

// Testler için izole geçici veri klasörü
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-voice-mgmt-test-'));
process.env.DATA_DIR = tempDataDir;
process.env.API_SECRET = 'test-voice-mgmt-secret';
process.env.GUILD_ID = '1559313292651008040';

const config = require('../config');
const activityConfig = require('../activity.config');
const database = require('../src/utils/database');
const activityTracker = require('../src/utils/activityTracker');
const { ActivityTracker, TRANSFER_REASONS, computeSyncedChannelName } = activityTracker;
const sesAktarmaCmd = require('../src/commands/sesAktarma');
const aktivitemCmd = require('../src/commands/aktivitem');
const oyunCmd = require('../src/commands/oyun');
const { startApiServer } = require('../src/api/server');

// Deterministik sahte saat (setTimeout / setInterval kontrollü)
function createFakeClock(startMs = Date.parse('2026-11-22T12:00:00Z')) {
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
      await Promise.resolve();
      await Promise.resolve();
    }
    now = target;
    await Promise.resolve();
    await Promise.resolve();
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
    activeTimerCount: () => timers.size,
  };
}

function makeTestConfig(overrides = {}) {
  return {
    ...activityConfig,
    TIMINGS: {
      ...activityConfig.TIMINGS,
      ROLE_QUEUE_GAP_MS: 0,
      MOVE_QUEUE_GAP_MS: 0,
      VOICE_DEBOUNCE_SEC: 3,
      CONFIRM_SEC: 15,
      STOP_GRACE_SEC: 5,
      COUNTDOWN_SEC: 10,
      CHECKPOINT_SEC: 60,
      SWEEP_SEC: 30,
      STARTUP_CLEANUP_DELAY_MS: 99999999,
      HOURLY_LOG_INTERVAL_MS: 99999999,
      MONTHLY_CHECK_INTERVAL_MS: 99999999,
      ROLE_CLEANUP_INTERVAL_MS: 99999999,
      ...(overrides.TIMINGS || {}),
    },
    VOICE_STATS: {
      EXCLUDE_CHANNEL_IDS: [],
      ...(overrides.VOICE_STATS || {}),
    },
    ...overrides,
  };
}

function createMockEnv({
  returnChannelName = 'Salon 1 [ Oyun Algılayıcı `Aktif 🟢` ]',
  returnChannelExists = true,
  returnChannelManagePerm = true,
  returnSetNameBehavior = null,
  afkChannelId = '900000000000000999',
  privateLobbyId = '900000000000000888',
  excludedExtraChannelId = '900000000000000777',
} = {}) {
  const apiLog = {
    commandMessages: [],
    moves: [],
    roleAdds: [],
    roleRemoves: [],
    setNameCalls: [],
  };

  const rolesCache = new Collection();
  for (const [k, fam] of Object.entries(activityConfig.FAMILIES)) {
    rolesCache.set(fam.roleId, { id: fam.roleId, name: `${k} Aktif`, position: 10, members: new Collection() });
  }
  rolesCache.set(config.ROLES.DEVELOPER, { id: config.ROLES.DEVELOPER, name: 'Developer', position: 60 });
  rolesCache.set(config.ROLES.FOUNDER, { id: config.ROLES.FOUNDER, name: 'Founder', position: 55 });
  rolesCache.set(config.ROLES.COMMUNITY_OFFICIAL, { id: config.ROLES.COMMUNITY_OFFICIAL, name: 'Official', position: 65 });
  rolesCache.set(config.ROLES.TRYOUT_STAFF, { id: config.ROLES.TRYOUT_STAFF, name: 'Yönetmenlik', position: 50 });
  rolesCache.set(config.ROLES.STAFF, { id: config.ROLES.STAFF, name: 'Yetkili', position: 30 });
  rolesCache.set(config.ROLES.REGISTERED_CHECK, { id: config.ROLES.REGISTERED_CHECK, name: 'Cengaver', position: 20 });

  function makeVoiceChannel(id, name, { type = ChannelType.GuildVoice, userLimit = 0, managePerm = true, setNameBehavior = null } = {}) {
    const members = new Collection();
    const ch = {
      id: String(id),
      name,
      type,
      userLimit,
      members,
      permissionsFor: () => ({
        has: (perm) => {
          if (perm === PermissionFlagsBits.ManageChannels) return managePerm;
          return true;
        },
      }),
      setName: async (nextName, reason) => {
        apiLog.setNameCalls.push({ channelId: String(id), nextName, reason });
        if (typeof setNameBehavior === 'function') {
          await setNameBehavior(nextName, ch);
        }
        ch.name = nextName;
        return ch;
      },
    };
    return ch;
  }

  const channelsCache = new Collection();
  const cmdChannel = {
    id: activityConfig.COMMAND_CHANNEL_ID,
    name: 'komutlar',
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      const msgRecord = {
        id: `cmd_msg_${apiLog.commandMessages.length + 1}`,
        content: payload.content,
        components: payload.components || [],
        allowedMentions: payload.allowedMentions,
        edits: [],
        deleted: false,
        edit: async (editPayload) => {
          msgRecord.edits.push(editPayload);
          if (editPayload.content !== undefined) msgRecord.content = editPayload.content;
          if (editPayload.components !== undefined) msgRecord.components = editPayload.components;
          return msgRecord;
        },
        delete: async () => {
          msgRecord.deleted = true;
        },
      };
      apiLog.commandMessages.push(msgRecord);
      return msgRecord;
    },
  };
  channelsCache.set(cmdChannel.id, cmdChannel);

  const returnChannel = makeVoiceChannel(activityConfig.RETURN_CHANNEL_ID, returnChannelName, {
    managePerm: returnChannelManagePerm,
    setNameBehavior: returnSetNameBehavior,
  });
  if (returnChannelExists) {
    channelsCache.set(returnChannel.id, returnChannel);
  }

  const generalVoice = makeVoiceChannel('900000000000000111', 'Genel Sohbet');
  const stageChannel = makeVoiceChannel('900000000000000222', 'Sahne Odasi', { type: ChannelType.GuildStageVoice });
  const afkChannel = makeVoiceChannel(afkChannelId, 'AFK');
  const privateLobbyChannel = makeVoiceChannel(privateLobbyId, 'Ozel Oda Olustur');
  const excludedExtraChannel = makeVoiceChannel(excludedExtraChannelId, 'Sessiz Oda');
  channelsCache.set(generalVoice.id, generalVoice);
  channelsCache.set(stageChannel.id, stageChannel);
  channelsCache.set(afkChannel.id, afkChannel);
  channelsCache.set(privateLobbyChannel.id, privateLobbyChannel);
  channelsCache.set(excludedExtraChannel.id, excludedExtraChannel);

  for (const game of activityConfig.GAMES) {
    for (const chId of game.voiceChannelIds) {
      if (!channelsCache.has(chId)) {
        channelsCache.set(chId, makeVoiceChannel(chId, `${game.name} Voice`));
      }
    }
  }
  for (const chId of activityConfig.ROBLOX_UNKNOWN.voiceChannelIds) {
    if (!channelsCache.has(chId)) {
      channelsCache.set(chId, makeVoiceChannel(chId, 'OTHER GAMES'));
    }
  }

  const membersCache = new Collection();
  const presencesCache = new Collection();
  const voiceStatesCache = new Collection();

  const guild = {
    id: config.GUILD_ID,
    name: 'Piyade Test Guild',
    afkChannelId,
    roles: { cache: rolesCache },
    channels: { cache: channelsCache, fetch: async (id) => channelsCache.get(id) || null },
    members: {
      me: {
        id: 'bot_999',
        roles: { highest: { position: 80 } },
        permissions: { has: (perm) => (perm === PermissionFlagsBits.ManageChannels ? returnChannelManagePerm : true) },
      },
      cache: membersCache,
      fetch: async (id) => membersCache.get(String(id)) || null,
    },
    presences: { cache: presencesCache },
    voiceStates: { cache: voiceStatesCache },
  };

  function makeMember(
    id,
    {
      username = `user_${id}`,
      displayName = null,
      roleIds = [config.ROLES.REGISTERED_CHECK],
      voiceChannel = null,
      bot = false,
      isAdmin = false,
    } = {}
  ) {
    const uid = String(id);
    const roleMap = new Collection();
    for (const rid of roleIds) {
      const rObj = rolesCache.get(rid) || { id: rid, name: `Role-${rid}`, position: 10 };
      roleMap.set(rid, rObj);
      if (rObj.members) rObj.members.set(uid, null);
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
        displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${uid}/avatar.png`,
      },
      presence: null,
      permissions: {
        has: (perm) => (perm === PermissionFlagsBits.Administrator ? isAdmin : false),
      },
      roles: {
        cache: roleMap,
        add: async (rid, reason) => {
          apiLog.roleAdds.push({ userId: uid, roleId: rid, reason });
          const rObj = rolesCache.get(rid) || { id: rid, name: rid };
          roleMap.set(rid, rObj);
          if (rObj.members) rObj.members.set(uid, member);
        },
        remove: async (rid, reason) => {
          apiLog.roleRemoves.push({ userId: uid, roleId: rid, reason });
          roleMap.delete(rid);
          const rObj = rolesCache.get(rid);
          if (rObj?.members) rObj.members.delete(uid);
        },
      },
      voice: {
        channelId: voiceChannel ? voiceChannel.id : null,
        channel: voiceChannel || null,
        setChannel: async (targetId, reason) => {
          const prevCh = member.voice.channel;
          const nextCh = targetId ? channelsCache.get(String(targetId)) || null : null;
          apiLog.moves.push({
            userId: uid,
            fromChannelId: prevCh?.id || null,
            toChannelId: nextCh?.id || null,
            reason,
          });
          if (prevCh?.members) prevCh.members.delete(uid);
          member.voice.channelId = nextCh ? nextCh.id : null;
          member.voice.channel = nextCh;
          if (nextCh?.members) nextCh.members.set(uid, member);
          voiceStatesCache.set(uid, {
            id: uid,
            guild,
            member,
            channelId: member.voice.channelId,
            channel: member.voice.channel,
          });
        },
      },
    };

    membersCache.set(uid, member);
    for (const rid of roleIds) {
      const rObj = rolesCache.get(rid);
      if (rObj?.members) rObj.members.set(uid, member);
    }
    if (voiceChannel) {
      voiceChannel.members.set(uid, member);
      voiceStatesCache.set(uid, {
        id: uid,
        guild,
        member,
        channelId: voiceChannel.id,
        channel: voiceChannel,
      });
    }
    return member;
  }

  function setMemberVoice(member, nextChannel, tracker = null) {
    const oldState = {
      id: member.id,
      guild,
      member,
      channelId: member.voice.channelId,
      channel: member.voice.channel,
    };
    if (member.voice.channel?.members) {
      member.voice.channel.members.delete(member.id);
    }
    member.voice.channelId = nextChannel ? nextChannel.id : null;
    member.voice.channel = nextChannel || null;
    if (nextChannel?.members) {
      nextChannel.members.set(member.id, member);
    }
    const newState = {
      id: member.id,
      guild,
      member,
      channelId: member.voice.channelId,
      channel: member.voice.channel,
    };
    if (nextChannel) {
      voiceStatesCache.set(member.id, newState);
    } else {
      voiceStatesCache.delete(member.id);
    }
    if (tracker) {
      tracker.handleVoiceStateUpdate(oldState, newState);
    }
    return { oldState, newState };
  }

  function makePresence(member, activities = [], status = 'online') {
    const p = {
      userId: member.id,
      user: member.user,
      member,
      guild,
      status,
      activities,
    };
    member.presence = p;
    presencesCache.set(member.id, p);
    return p;
  }

  return {
    guild,
    apiLog,
    cmdChannel,
    returnChannel,
    generalVoice,
    stageChannel,
    afkChannel,
    privateLobbyChannel,
    excludedExtraChannel,
    cs2Channel: channelsCache.get('1571915418728271973'),
    tsbChannel: channelsCache.get('1571912346773885050'),
    makeMember,
    setMemberVoice,
    makePresence,
  };
}

function resetDb({ month = '2026-11', voiceAnnounced = true } = {}) {
  database.data.activityPrefs = {};
  database.data.activityStats = { month, users: {} };
  database.data.activityVoice = { month, users: {} };
  database.data.activityManual = { day: '2026-11-22', users: {} };
  database.data.activityAllTime = { since: Date.parse('2026-11-01T00:00:00Z'), games: {} };
  database.data.activityMeta = {
    announcedAt: Date.parse('2026-11-01T00:00:00Z'),
    returnAnnouncedAt: Date.parse('2026-11-01T00:00:00Z'),
    manualAnnouncedAt: Date.parse('2026-11-01T00:00:00Z'),
    voiceRoleAnnouncedAt: Date.parse('2026-11-01T00:00:00Z'),
    voiceAnnouncedAt: voiceAnnounced ? Date.parse('2026-11-01T00:00:00Z') : null,
    lastResetMonth: month,
    globalTransfer: { enabled: true, updatedAt: null, updatedBy: null },
  };
  database.data.languagePrefs = {};
  database.data.localeHints = {};
  database.save();
  aktivitemCmd.resetActivityCooldowns();
  oyunCmd.resetManualButtonCooldowns();
}

function makeSesAktarmaInteraction({ guild, member, durum, locale = 'tr' }) {
  const replies = [];
  return {
    replies,
    guild,
    member,
    user: member.user,
    locale,
    options: {
      getString: (name) => (name === 'durum' || name === 'status' ? durum : null),
    },
    reply: async (p) => {
      replies.push(p);
    },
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
// 1. /ses-aktarma YETKİ, KALICILIK, KAPALI/AÇIK AKIŞI VE SALON 1 AD EŞİTLEME
// =========================================================================

test('1.1 /ses-aktarma tanımı ve sıkı Developer-only yetki denetimi (TR/EN)', async () => {
  resetDb();
  const json = sesAktarmaCmd.data.toJSON();
  assert.equal(json.name, 'ses-aktarma');
  assert.equal(json.name_localizations['en-US'], 'voice-transfer');
  assert.equal(json.name_localizations['en-GB'], 'voice-transfer');
  assert.equal(json.dm_permission, false);
  assert.equal(json.options[0].name, 'durum');
  assert.equal(json.options[0].required, true);
  assert.deepEqual(
    json.options[0].choices.map((c) => c.value),
    ['on', 'off', 'show']
  );

  const clock = createFakeClock();
  const env = createMockEnv();
  const tracker = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await tracker.initForGuild(env.guild);

  // Developer dışı herkes (Yönetmenlik, Founder, Community Official, Admin, normal üye) reddedilir
  const deniedList = [
    env.makeMember('m_mgmt', { roleIds: [config.ROLES.TRYOUT_STAFF] }),
    env.makeMember('m_founder', { roleIds: [config.ROLES.FOUNDER], isAdmin: true }),
    env.makeMember('m_official', { roleIds: [config.ROLES.COMMUNITY_OFFICIAL], isAdmin: true }),
    env.makeMember('m_admin', { roleIds: [config.ROLES.REGISTERED_CHECK], isAdmin: true }),
    env.makeMember('m_norm', { roleIds: [config.ROLES.REGISTERED_CHECK] }),
  ];

  for (const actor of deniedList) {
    const interTr = makeSesAktarmaInteraction({ guild: env.guild, member: actor, durum: 'off', locale: 'tr' });
    await sesAktarmaCmd.executeSesAktarma(interTr, { tracker });
    assert.equal(interTr.replies[0].flags, MessageFlags.Ephemeral);
    assert.match(interTr.replies[0].content, /sadece Developer/i);
  }

  const interEn = makeSesAktarmaInteraction({ guild: env.guild, member: deniedList[0], durum: 'off', locale: 'en-US' });
  await sesAktarmaCmd.executeSesAktarma(interEn, { tracker });
  assert.match(interEn.replies[0].content, /Only Developers/i);

  // Developer erişir
  const dev = env.makeMember('m_dev', { username: 'DevUsta', roleIds: [config.ROLES.DEVELOPER] });
  const showInter = makeSesAktarmaInteraction({ guild: env.guild, member: dev, durum: 'show', locale: 'tr' });
  await sesAktarmaCmd.executeSesAktarma(showInter, { tracker });
  assert.equal(showInter.replies[0].flags, MessageFlags.Ephemeral);
  assert.match(showInter.replies[0].content, /Açık/);

  await tracker.shutdown();
});

test('1.2 /ses-aktarma kalıcılığı, kapalıyken aktarma/dönüş/rearm engeli, bekleyen geri sayım iptali, açılışta sürpriz taşıma olmaması ve duyuru tekilliği', async () => {
  resetDb();
  const clock = createFakeClock();
  const env = createMockEnv();
  const tracker = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await tracker.initForGuild(env.guild);

  const dev = env.makeMember('100000000000000001', { username: 'DevUsta', roleIds: [config.ROLES.DEVELOPER] });
  const p1 = env.makeMember('200000000000000001', { username: 'Oyuncu1', voiceChannel: env.generalVoice });
  const p2 = env.makeMember('200000000000000002', { username: 'Oyuncu2', voiceChannel: env.cs2Channel });
  const pOutVoice = env.makeMember('200000000000000003', { username: 'OyuncuDis', voiceChannel: null });

  // p1 CS2 oynarken 10 sn geri sayım başlasın
  tracker.handlePresenceUpdate(null, env.makePresence(p1, [{ type: ActivityType.Playing, name: 'Counter-Strike 2' }]));
  await clock.advanceBy(15000);
  assert.equal(tracker.activeCountdowns.has(p1.id), true, 'p1 geri sayımda olmalı');
  const pendingMsg = tracker.activeCountdowns.get(p1.id).message;

  // p2 CS2 kanalında zaten CS2 oynuyor (onaylı)
  tracker.handlePresenceUpdate(null, env.makePresence(p2, [{ type: ActivityType.Playing, name: 'Counter-Strike 2' }]));
  await clock.advanceBy(15000);
  // p1'in geri sayımı 10sn'de bitmesin diye p1 için yeni geri sayım başlatıp 2 sn sonra kapatma senaryosu yapalım:
  // Önce p1'i genel sese geri koyup yeni oyun açalım
  env.setMemberVoice(p1, env.generalVoice);
  tracker.handlePresenceUpdate(
    p1.presence,
    env.makePresence(p1, [{ type: ActivityType.Playing, name: 'Zula' }])
  );
  await clock.advanceBy(15000);
  assert.equal(tracker.activeCountdowns.has(p1.id), true);
  const zulaPendingMsg = tracker.activeCountdowns.get(p1.id).message;

  // 1) Developer /ses-aktarma kapat der
  const msgsBeforeOff = env.apiLog.commandMessages.length;
  const offInter = makeSesAktarmaInteraction({ guild: env.guild, member: dev, durum: 'off' });
  await sesAktarmaCmd.executeSesAktarma(offInter, { tracker });

  assert.equal(tracker.isGlobalTransferEnabled(), false);
  assert.equal(tracker.activeCountdowns.size, 0, 'Bekleyen geri sayımlar iptal edilmeli');
  assert.match(offInter.replies[0].content, /İptal Edilen Geri Sayım.*`1`/);
  assert.equal(tracker.sessions.get(p1.id).moveToken, true, 'İptalde hak TÜKETİLMEMELİ');
  assert.match(zulaPendingMsg.content, /Otomatik aktarma yöneticiler tarafından kapatıldı/);
  assert.equal(zulaPendingMsg.deleted, false);
  await clock.advanceBy(5000);
  assert.equal(zulaPendingMsg.deleted, true, 'Güncellenen geri sayım mesajı 5 sn sonra silinmeli');

  // Komut kanalına tek satır duyuru gitti, etiket yok
  assert.equal(env.apiLog.commandMessages.length, msgsBeforeOff + 1);
  const offAnn = env.apiLog.commandMessages[env.apiLog.commandMessages.length - 1];
  assert.match(offAnn.content, /🔕/);
  assert.deepEqual(offAnn.allowedMentions, { parse: [] });

  // Salon 1 adı "Kapalı 🔴" olarak eşitlendi, geri kalan ad aynen korundu
  assert.equal(env.returnChannel.name, 'Salon 1 [ Oyun Algılayıcı `Kapalı 🔴` ]');

  // Aynı durum ("off") tekrar seçilince duyuru ATILMAZ
  const offAgain = makeSesAktarmaInteraction({ guild: env.guild, member: dev, durum: 'off' });
  await sesAktarmaCmd.executeSesAktarma(offAgain, { tracker });
  assert.match(offAgain.replies[0].content, /zaten \*\*kapalı\*\*/i);
  assert.equal(env.apiLog.commandMessages.length, msgsBeforeOff + 1);

  // Kalıcılık: DB'den yeniden yüklenince hâlâ kapalı olmalı
  database.data.activityMeta = {};
  database.init();
  assert.equal(database.getGlobalTransferState().enabled, false);
  assert.equal(database.getGlobalTransferState().updatedBy, dev.id);

  // 2) KAPALIYKEN hiçbir tetikleyicide aktarma / geri sayım / dönüş YAPILMAZ ama roller, oyun süresi, /oyun ve ses süresi NORMAL çalışır
  const movesBefore = env.apiLog.moves.length;

  // 2a) game-confirmed tetikleyicisi: pOutVoice ses dışında TSB açar, sonra sese girer -> rol verilir ama aktarma YOK (GLOBAL_TRANSFER_OFF)
  tracker.handlePresenceUpdate(null, env.makePresence(pOutVoice, [{ type: ActivityType.Playing, name: 'The Strongest Battlegrounds' }]));
  await clock.advanceBy(15000);
  assert.equal(tracker.sessions.get(pOutVoice.id)?.confirmed, true);

  // voice-join tetikleyicisi
  env.setMemberVoice(pOutVoice, env.generalVoice, tracker);
  await clock.advanceBy(3500);
  assert.equal(env.apiLog.moves.length, movesBefore, 'Kapalıyken voice-join aktarma yapmamalı');
  assert.equal(tracker.activeCountdowns.size, 0);
  assert.equal(tracker.getLastDecision(pOutVoice.id)?.reason, TRANSFER_REASONS.GLOBAL_TRANSFER_OFF);
  assert.equal(pOutVoice.roles.cache.has(activityConfig.FAMILIES.roblox.roleId), true, 'Kapalıyken aktiflik rolü normal verilmeli');

  // voice-switch tetikleyicisi
  env.setMemberVoice(pOutVoice, env.returnChannel, tracker);
  await clock.advanceBy(3500);
  assert.equal(tracker.getLastDecision(pOutVoice.id)?.reason, TRANSFER_REASONS.GLOBAL_TRANSFER_OFF);
  assert.equal(tracker.getLastDecision(pOutVoice.id)?.trigger, 'voice-switch');

  // sweep tetikleyicisi
  await clock.advanceBy(25000);
  await tracker.runSweep(env.guild);
  assert.equal(tracker.getLastDecision(pOutVoice.id)?.reason, TRANSFER_REASONS.GLOBAL_TRANSFER_OFF);

  // voice-disconnect rearm engeli
  env.setMemberVoice(pOutVoice, null, tracker);
  assert.equal(tracker.getLastDecision(pOutVoice.id)?.reason, TRANSFER_REASONS.GLOBAL_TRANSFER_OFF);

  // 2b) Oyun bitişinde Salon 1'e dönüş YAPILMAZ (RETURN_SKIPPED_GLOBAL_OFF), ama aktiflik rolü ve süre normal çalışır
  await clock.advanceBy(60000); // checkpoint oyun ve ses süresini yazsın
  assert.ok((database.getUserActivityStats(p2.id).games.cs2 || 0) >= 60, 'Kapalıyken oyun süresi normal sayılmalı');
  tracker.handlePresenceUpdate(p2.presence, env.makePresence(p2, []));
  await clock.advanceBy(6000);
  assert.equal(p2.voice.channelId, env.cs2Channel.id, 'Kapalıyken Salon 1e taşınmamalı');
  assert.equal(tracker.getLastDecision(p2.id)?.reason, TRANSFER_REASONS.RETURN_SKIPPED_GLOBAL_OFF);
  assert.equal(p2.roles.cache.has(activityConfig.FAMILIES.cs2.roleId), false, 'Kapalıyken oyun bitince rol normal alınmalı');

  // 2c) Mobil /oyun normal çalışır
  let mobReply = null;
  await oyunCmd.handleManualGameRoleButton(
    {
      customId: `act_gr:minecraft:${p2.id}`,
      user: p2.user,
      member: p2,
      guild: env.guild,
      locale: 'tr',
      update: async (p) => { mobReply = p; },
    },
    { tracker, db: database }
  );
  assert.equal(p2.roles.cache.has(activityConfig.FAMILIES.minecraft.roleId), true);
  assert.ok(mobReply);

  // 2d) Panel & Teşhis metinleri (TR/EN)
  const panelTr = aktivitemCmd.buildSettingsPanelPayload(p1.id, 'tr', null, database, { member: dev, guild: env.guild });
  const panelEn = aktivitemCmd.buildSettingsPanelPayload(p1.id, 'en', null, database, { member: dev, guild: env.guild });
  assert.match(panelTr.content, /Otomatik ses aktarma şu an yöneticiler tarafından kapatılmış/);
  assert.match(panelEn.content, /Automatic voice transfer is currently turned off by administrators/);

  const whyTr = aktivitemCmd.buildWhyNotMovedPayload({ userId: p2.id, lang: 'tr', tracker });
  const whyEn = aktivitemCmd.buildWhyNotMovedPayload({ userId: p2.id, lang: 'en', tracker });
  assert.match(whyTr.content, /Yöneticiler otomatik ses aktarmayı geçici olarak kapattı/);
  assert.match(whyEn.content, /Administrators have temporarily turned off automatic voice transfer/);

  const sysTr = aktivitemCmd.buildSystemStatusPayload({ guild: env.guild, lang: 'tr', tracker, db: database });
  assert.match(sysTr.content, /KAPALI/);
  assert.match(sysTr.content, /GLOBAL_TRANSFER_OFF=/);
  assert.match(sysTr.content, /RETURN_SKIPPED_GLOBAL_OFF=/);
  assert.ok(sysTr.content.length <= 2000);

  // 3) AÇILIRKEN: o an sesteki p1'in hakkı tüketilmiş sayılır (sürpriz taşıma YOK); ses dışındaki pOutVoice'un hakkı korunur
  assert.equal(p1.voice.channelId, env.generalVoice.id);
  assert.equal(pOutVoice.voice.channelId, null);
  const movesBeforeOn = env.apiLog.moves.length;

  const onInter = makeSesAktarmaInteraction({ guild: env.guild, member: dev, durum: 'on' });
  await sesAktarmaCmd.executeSesAktarma(onInter, { tracker });
  assert.equal(tracker.isGlobalTransferEnabled(), true);
  assert.equal(env.apiLog.moves.length, movesBeforeOn, 'Açma anında kimse taşınmamalı');
  assert.equal(tracker.sessions.get(p1.id).moveToken, false, 'Sesteki p1 hakkı tüketilmiş sayılmalı');
  assert.equal(tracker.sessions.get(pOutVoice.id).moveToken, true, 'Ses dışındaki pOutVoice hakkı korunmalı');
  assert.equal(env.returnChannel.name, 'Salon 1 [ Oyun Algılayıcı `Aktif 🟢` ]');

  // pOutVoice sonradan sese girince geri sayım başlayıp TSB kanalına aktarılmalı!
  env.setMemberVoice(pOutVoice, env.generalVoice, tracker);
  await clock.advanceBy(3500);
  assert.equal(tracker.activeCountdowns.has(pOutVoice.id), true);
  await clock.advanceBy(10500);
  assert.equal(pOutVoice.voice.channelId, env.tsbChannel.id);

  assert.ok(pendingMsg);
  await tracker.shutdown();
});

test('1.3 Salon 1 ad eşitleme: kalıp koruma, birleştirme (coalesce), 429 retry-after, kalıp yoksa dokunmama ve açılışta eşitleme', async () => {
  resetDb();
  // Saf kalıp koruma testi
  const r1 = computeSyncedChannelName('Salon 1 [ Oyun Algılayıcı `Aktif 🟢` ]', false);
  assert.equal(r1.matched, true);
  assert.equal(r1.changed, true);
  assert.equal(r1.nextName, 'Salon 1 [ Oyun Algılayıcı `Kapalı 🔴` ]');

  const r2 = computeSyncedChannelName('Sadece Salon 1', false);
  assert.equal(r2.matched, false);
  assert.equal(r2.changed, false);
  assert.equal(r2.nextName, 'Sadece Salon 1');

  // 429 Retry-After + hızla birden fazla değişimin son hedefe birleştirilmesi
  const clock = createFakeClock();
  let failFirst429 = true;
  const env = createMockEnv({
    returnChannelName: 'Salon 1 [ Oyun Algılayıcı `Aktif 🟢` ]',
    returnSetNameBehavior: async () => {
      if (failFirst429) {
        failFirst429 = false;
        const err = new Error('Too Many Requests 429');
        err.code = 429;
        err.retryAfter = 5000;
        throw err;
      }
    },
  });
  const warnings = [];
  const tracker = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: (m) => warnings.push(m), error: () => {} },
  });
  await tracker.initForGuild(env.guild);

  // Kapatma dener -> 429 yer (5 sn bekler)
  await tracker.syncReturnChannelStatusName(env.guild, false);
  assert.equal(env.apiLog.setNameCalls.length, 1);
  assert.equal(tracker.returnChannelNameSyncStatus.reason, 'RATE_LIMITED');

  // 429 beklerken tekrar açıp sonra tekrar kapatalım -> birleşip tek son hedef ("Kapalı 🔴") uygulanmalı
  await tracker.syncReturnChannelStatusName(env.guild, true);
  await tracker.syncReturnChannelStatusName(env.guild, false);
  assert.equal(env.apiLog.setNameCalls.length, 1, '429 beklemesi sırasında ek çağrı atılmamalı');

  await clock.advanceBy(5000);
  assert.equal(env.apiLog.setNameCalls.length, 2, 'Retry-After dolunca tek birleştirilmiş çağrı atılmalı');
  assert.equal(env.returnChannel.name, 'Salon 1 [ Oyun Algılayıcı `Kapalı 🔴` ]');
  assert.equal(tracker.returnChannelNameSyncStatus.ok, true);
  await tracker.shutdown();

  // Kalıp yoksa ada dokunmaz ve tek satır uyarı yazar; Sistem Durumu'nda ⚠️ gösterir
  const noPatWarnings = [];
  const noPatEnv = createMockEnv({ returnChannelName: 'Sohbet Odasi' });
  const noPatTracker = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: (m) => noPatWarnings.push(m), error: () => {} },
  });
  await noPatTracker.initForGuild(noPatEnv.guild);
  assert.equal(noPatEnv.apiLog.setNameCalls.length, 0);
  assert.equal(noPatEnv.returnChannel.name, 'Sohbet Odasi');
  assert.ok(noPatWarnings.some((w) => w.includes('SALON 1 AD EŞİTLEME UYARI')));
  const sysWarn = aktivitemCmd.buildSystemStatusPayload({
    guild: noPatEnv.guild,
    lang: 'tr',
    tracker: noPatTracker,
    db: database,
  });
  assert.match(sysWarn.content, /⚠️ AdEşitle/);
  await noPatTracker.shutdown();

  // Açılışta durum (kapalı) ile kanal adı ("Aktif 🟢") uyuşmuyorsa açılışta otomatik düzeltilir
  database.setGlobalTransferState({ enabled: false, updatedBy: 'dev1', updatedAt: clock.nowFn() });
  const driftEnv = createMockEnv({ returnChannelName: 'Salon 1 [ Oyun Algılayıcı `Aktif 🟢` ]' });
  const driftTracker = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await driftTracker.initForGuild(driftEnv.guild);
  assert.equal(driftEnv.returnChannel.name, 'Salon 1 [ Oyun Algılayıcı `Kapalı 🔴` ]');
  await driftTracker.shutdown();
});

// =========================================================================
// 2. AYLIK SES SÜRESİ SAYIMI, HARİÇ KANALLAR, SIGTERM, AY DÖNÜMÜ VE API
// =========================================================================

test('2.1 Ses süresi: giriş/çıkış/geçiş, sahne sayılır, AFK/lobi/hariç/mute/bot/tracking:false kuralları, bot taşımaları ve çift sayım olmaması', async () => {
  resetDb();
  const origPrivateRooms = config.PRIVATE_ROOMS;
  config.PRIVATE_ROOMS = { LOBBY_CHANNEL_ID: '900000000000000888' };

  const clock = createFakeClock(Date.parse('2026-11-22T12:00:00Z'));
  const env = createMockEnv();
  const tracker = new ActivityTracker({
    config: makeTestConfig({
      VOICE_STATS: { EXCLUDE_CHANNEL_IDS: ['900000000000000777'] },
    }),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  try {
    await tracker.initForGuild(env.guild);

    const u1 = env.makeMember('300000000000000001', { username: 'SesUye1' });
    const botUser = env.makeMember('300000000000000099', { username: 'MuzikBot', bot: true });

    // Bot hesap sayılmaz
    env.setMemberVoice(botUser, env.generalVoice, tracker);
    await clock.advanceBy(120000);
    assert.equal(database.getUserVoiceSeconds(botUser.id), 0);

    // 1) Normal ses kanalına gir -> 90 sn kal (60 sn checkpoint + 30 sn canlı)
    env.setMemberVoice(u1, env.generalVoice, tracker);
    await clock.advanceBy(60000);
    assert.equal(database.getUserVoiceSeconds(u1.id), 60, '60 sn checkpoint ses süresini yazmalı');

    // Aynı kanalda sessize alma / kamera değişimi sayacı ETKİLEMEZ
    tracker.handleVoiceStateUpdate(
      { id: u1.id, guild: env.guild, member: u1, channelId: env.generalVoice.id, channel: env.generalVoice, selfMute: false },
      { id: u1.id, guild: env.guild, member: u1, channelId: env.generalVoice.id, channel: env.generalVoice, selfMute: true }
    );
    await clock.advanceBy(30000);

    // 2) Bot taşıması dahil sayılan -> sayılan geçiş (Genel -> Sahne) aynı saniye kesintisiz devam eder
    tracker.markBotMoveIgnore(u1.id, env.stageChannel.id);
    env.setMemberVoice(u1, env.stageChannel, tracker);
    await clock.advanceBy(30000); // toplam 120 sn (ikinci 60 sn checkpoint)
    assert.equal(database.getUserVoiceSeconds(u1.id), 120, 'Bot taşıması ve Sahne kanalında süre kesintisiz ve çift sayımsız devam etmeli');

    // 3) Sayılan -> AFK (sayılmayan) geçişte sayaç durur ve son süre hemen kaydedilir
    await clock.advanceBy(15000);
    env.setMemberVoice(u1, env.afkChannel, tracker);
    assert.equal(database.getUserVoiceSeconds(u1.id), 135, 'AFK geçişinde 15 sn hemen yazılıp sayaç durmalı');
    assert.equal(tracker.voiceSessions.has(u1.id), false);

    // AFK, özel oda lobisi ve EXCLUDE_CHANNEL_IDS içinde geçen süre SAYILMAZ
    await clock.advanceBy(120000);
    env.setMemberVoice(u1, env.privateLobbyChannel, tracker);
    await clock.advanceBy(120000);
    env.setMemberVoice(u1, env.excludedExtraChannel, tracker);
    await clock.advanceBy(120000);
    assert.equal(database.getUserVoiceSeconds(u1.id), 135, 'AFK, lobi ve hariç kanallarda süre eklenmemeli');

    // 4) Sayılmayan -> Sayılan geçişte yeniden başlar; çıkışta kalan süre eklenir
    env.setMemberVoice(u1, env.returnChannel, tracker);
    await clock.advanceBy(45000);
    env.setMemberVoice(u1, null, tracker);
    assert.equal(database.getUserVoiceSeconds(u1.id), 180);

    // 5) Tracking kapatıldığında bu ayki ses süresi SİLİNİR ve yeni süre sayılmaz
    env.setMemberVoice(u1, env.generalVoice, tracker);
    await clock.advanceBy(20000);
    database.setActivityPrefs(u1.id, { tracking: false });
    await tracker.disableTrackingForUser(u1.id, u1);
    assert.equal(database.getUserVoiceSeconds(u1.id), 0, 'Tracking kapatılınca ses süresi silinmeli');
    assert.equal(tracker.voiceSessions.has(u1.id), false);
    await clock.advanceBy(120000);
    assert.equal(database.getUserVoiceSeconds(u1.id), 0);

    await tracker.shutdown();
  } finally {
    config.PRIVATE_ROOMS = origPrivateRooms;
  }
});

test('2.2 Ses süresi: SIGTERM/shutdown kaydı, açılış sürekliliği (geçmişe dönük ekleme yok), ay dönümü (devam eden oturum) ve tek seferlik duyuru', async () => {
  resetDb({ month: '2026-11', voiceAnnounced: false });
  const clock = createFakeClock(Date.parse('2026-11-30T20:55:00Z')); // 23:55 Europe/Istanbul
  const env = createMockEnv();
  const u1 = env.makeMember('300000000000000010', { username: 'GeceSes', voiceChannel: env.generalVoice });

  // 1) Açılış: voiceStates önbelleğindeki üye AÇILIŞ ANINDAN başlar + tek seferlik ses duyurusu atılır
  const tracker1 = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await tracker1.initForGuild(env.guild);
  assert.equal(database.getUserVoiceSeconds(u1.id), 0, 'Açılışta geçmişe dönük süre eklenmemeli');
  assert.equal(tracker1.voiceSessions.has(u1.id), true);
  assert.ok(typeof database.getActivityMeta().voiceAnnouncedAt === 'number');
  assert.ok(
    env.apiLog.commandMessages.some((m) => m.content.includes('ses kanallarında geçirdiğin toplam süreyi')),
    'Tek seferlik ses süresi duyurusu gönderilmeli'
  );
  const annCountAfterFirst = env.apiLog.commandMessages.length;

  // 3 dakika geçir -> 180 sn
  await clock.advanceBy(180000);
  assert.equal(database.getUserVoiceSeconds(u1.id), 180);

  // 25 sn daha geçir ve SIGTERM (shutdown) simüle et -> 205 sn diske yazılmalı
  await clock.advanceBy(25000);
  await tracker1.shutdown();
  database.data.activityVoice = { month: '1999-01', users: {} };
  database.init();
  assert.equal(database.getUserVoiceSeconds(u1.id), 205, 'SIGTERM/shutdown sonrası diskten 205 sn yüklenmeli');

  // 2) Yeniden başlatma (23:58:25 Istanbul) -> duyuru TEKRAR atılmaz, oturum açılıştan devam eder
  const tracker2 = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await tracker2.initForGuild(env.guild);
  assert.equal(env.apiLog.commandMessages.length, annCountAfterFirst, 'İlk duyuru ikinci açılışta tekrar atılmamalı');

  // 3) Ay dönümünü geç: 23:58:25 -> 00:02:00 Istanbul (2026-12-01, 215 sn ilerle -> 95 sn Kasım + 120 sn Aralık)
  await clock.advanceBy(215000);
  assert.equal(database.data.activityVoice.month, '2026-12');
  assert.equal(database.data.activityStats.month, '2026-12');
  // Yeni ayda YALNIZCA 00:00:00 sonrası geçen 120 sn olmalı (Kasım'daki 205 + 95 sn eklenmemeli!)
  const liveAfterRollover = tracker2.getLiveVoiceInfo(u1.id);
  assert.equal(liveAfterRollover.totalSeconds, 120, 'Ay dönümünde yalnızca yeni ayın 120 sn payı sayılmalı');
  assert.ok(
    env.apiLog.commandMessages.some((m) => /oyun ve ses süreleri sıfırlandı/i.test(m.content)),
    'Aylık sıfırlama duyurusu oyun ve ses sürelerini birlikte belirtmeli'
  );

  await tracker2.shutdown();
});

test('2.3 API GET /api/member/:id/activity geriye dönük uyumlu voiceSeconds alanını döndürür', async () => {
  resetDb();
  const env = createMockEnv();
  const member = env.makeMember('300000000000000055', { username: 'ApiVoice', voiceChannel: env.generalVoice });
  database.addActivitySeconds(member.id, 'cs2', 600, { immediate: true });
  database.addVoiceSeconds(member.id, 3660, { immediate: true });

  const mockClient = {
    guilds: { cache: new Collection([[config.GUILD_ID, env.guild]]) },
  };
  const server = startApiServer(mockClient, 0);
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/member/${member.id}/activity?lang=tr`,
          method: 'GET',
          headers: { Authorization: `Bearer ${process.env.API_SECRET}` },
        },
        (r) => {
          let raw = '';
          r.on('data', (d) => (raw += d));
          r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(raw) }));
        }
      );
      req.on('error', reject);
      req.end();
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.totalSeconds, 600);
    assert.equal(res.body.voiceSeconds, 3660);
    assert.equal(res.body.games[0].id, 'cs2');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// =========================================================================
// 3. /aktivitem COMPONENTS V2, BÖLME ÇİZGİSİ, EMBED YEDEĞİ VE TR/EN DURUMLARI
// =========================================================================

test('3.1 /aktivitem Components V2 Container: mor renk, thumbnail, oyun listesi + gerçek Separator + ses süresi + canlı rozet (kanal adı yok) + düğme', () => {
  resetDb();
  assert.equal(aktivitemCmd.supportsComponentsV2(), true, 'discord.js 14.27 Components V2 desteklemeli');

  const clock = createFakeClock(Date.parse('2026-11-22T15:00:00Z'));
  const env = createMockEnv();
  const tracker = new ActivityTracker({
    config: makeTestConfig(),
    db: database,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  const member = env.makeMember('400000000000000001', { username: 'V2Oyuncu', voiceChannel: env.generalVoice });
  database.addActivitySeconds(member.id, 'tsb', 7200, { immediate: true });
  database.addVoiceSeconds(member.id, 12 * 3600 + 39 * 60, { immediate: true });
  // Canlı 60 sn ses oturumu (toplam 12 sa 40 dk)
  tracker.voiceSessions.set(member.id, {
    channelId: env.generalVoice.id,
    since: clock.nowFn() - 60000,
    lastCountedAt: clock.nowFn() - 60000,
  });

  // A) Türkçe V2 yanıtı
  const payloadTr = aktivitemCmd.buildActivitySummaryPayload({
    user: member.user,
    member,
    lang: 'tr',
    tracker,
    db: database,
  });
  assert.equal(payloadTr.flags, MessageFlags.IsComponentsV2);
  assert.equal(payloadTr.content, undefined, 'V2 mesajda content olmamalı');
  assert.equal(payloadTr.embeds, undefined, 'V2 mesajda embed olmamalı');
  assert.deepEqual(payloadTr.allowedMentions, { parse: [] });
  assert.equal(payloadTr.components.length, 1);

  const container = payloadTr.components[0].toJSON();
  assert.equal(container.type, 17, 'ContainerBuilder (type 17) olmalı');
  assert.equal(container.accent_color, config.COLORS.PURPLE);

  // Başlık bölümü + avatar thumbnail
  const headerSection = container.components[0];
  assert.equal(headerSection.type, 9, 'SectionBuilder (type 9) olmalı');
  assert.equal(headerSection.accessory.type, 11, 'ThumbnailBuilder (type 11) olmalı');
  assert.ok(headerSection.accessory.media.url.includes(member.id));

  // Oyun listesi -> GERÇEK Separator (type 14, divider: true, spacing: 1) -> Ses bölümü sırası
  const gamesIdx = container.components.findIndex((c) => c.type === 10 && c.content.includes('Oynadığın Oyunlar'));
  const sepIdx = container.components.findIndex((c) => c.type === 14 && c.divider === true && c.spacing === 1);
  const voiceIdx = container.components.findIndex((c) => c.type === 10 && c.content.includes('🔊 **Ses Kanallarında**'));
  assert.ok(gamesIdx >= 0 && sepIdx > gamesIdx && voiceIdx > sepIdx, 'Separator oyun listesi ile ses bölümü arasında olmalı');

  const voiceContent = container.components[voiceIdx].content;
  assert.match(voiceContent, /⏱️ 12 sa 40 dk/);
  assert.match(voiceContent, /🟢 şu an sayılıyor/);
  assert.equal(voiceContent.includes('Genel Sohbet'), false, 'Kanal adı ASLA gösterilmemeli');

  // Altta ⚙️ Ayarlarım düğmesi
  const actionRow = container.components.find((c) => c.type === 1);
  assert.ok(actionRow);
  assert.equal(actionRow.components[0].custom_id, 'act_settings');

  // B) İngilizce V2 yanıtı ("12h 40m", "counting now")
  const payloadEn = aktivitemCmd.buildActivitySummaryPayload({
    user: member.user,
    member,
    lang: 'en',
    tracker,
    db: database,
  });
  const enJson = JSON.stringify(payloadEn.components[0].toJSON());
  assert.match(enJson, /In Voice Channels/);
  assert.match(enJson, /12h 40m/);
  assert.match(enJson, /🟢 counting now/);

  // C) Embed yedeği (useComponentsV2: false)
  const fallbackPayload = aktivitemCmd.buildActivitySummaryPayload({
    user: member.user,
    member,
    lang: 'tr',
    tracker,
    db: database,
    useComponentsV2: false,
  });
  assert.equal(fallbackPayload.flags, undefined);
  assert.equal(fallbackPayload.embeds.length, 1);
  const fbDesc = fallbackPayload.embeds[0].toJSON().description;
  assert.match(fbDesc, /━━━━━━━━━━━━━━━━━━━━[\s\S]*🔊 \*\*Ses Kanallarında\*\*/);
  assert.match(fbDesc, /12 sa 40 dk/);

  // D) Boş durumlar: oyun yok ama ses bölümü görünür; ses de yoksa boş mesajı gösterir
  const emptyUser = env.makeMember('400000000000000002', { username: 'BosUye' });
  const emptyTr = aktivitemCmd.buildActivitySummaryPayload({
    user: emptyUser.user,
    member: emptyUser,
    lang: 'tr',
    tracker,
    db: database,
  });
  const emptyTrStr = JSON.stringify(emptyTr.components[0].toJSON());
  assert.match(emptyTrStr, /Bu ay henüz kaydedilmiş oyun süren yok/);
  assert.match(emptyTrStr, /🔊 \*\*Ses Kanallarında\*\*/);
  assert.match(emptyTrStr, /Bu ay henüz ses kanalında süre kaydı yok/);

  const emptyEn = aktivitemCmd.buildActivitySummaryPayload({
    user: emptyUser.user,
    member: emptyUser,
    lang: 'en',
    tracker,
    db: database,
  });
  assert.match(JSON.stringify(emptyEn.components[0].toJSON()), /No voice channel time recorded this month yet/);

  // E) Takip kapalı kullanıcıya mevcut "takibi kapattın" mesajı ve iki buton (Takibi Aç + Ayarlarım)
  database.setActivityPrefs(emptyUser.id, { tracking: false });
  const offPayload = aktivitemCmd.buildActivitySummaryPayload({
    user: emptyUser.user,
    member: emptyUser,
    lang: 'tr',
    tracker,
    db: database,
  });
  const offContainer = offPayload.components[0].toJSON();
  const offStr = JSON.stringify(offContainer);
  assert.match(offStr, /Etkinlik takibini kapattın/);
  assert.equal(offStr.includes('Ses Kanallarında'), false);
  const offRow = offContainer.components.find((c) => c.type === 1);
  assert.deepEqual(
    offRow.components.map((b) => b.custom_id),
    ['act_enable_track', 'act_settings']
  );
});
