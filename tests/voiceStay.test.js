const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ChannelType, Collection, Events, PermissionFlagsBits } = require('discord.js');

const config = require('../config');
const { VoiceStayManager } = require('../src/utils/voiceStayManager');
const { createConfiguredClient } = require('../index');

function createFakeClock(startMs = Date.parse('2026-11-30T13:00:00Z')) {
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
      for (let i = 0; i < 8; i++) await Promise.resolve();
    }
    now = target;
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advanceBy,
  };
}

function createMockVoiceApi() {
  const VoiceConnectionStatus = {
    Signalling: 'signalling',
    Connecting: 'connecting',
    Ready: 'ready',
    Disconnected: 'disconnected',
    Destroyed: 'destroyed',
  };

  const joins = [];
  const connections = [];

  function joinVoiceChannel(opts) {
    const conn = new EventEmitter();
    conn.joinConfig = { ...opts };
    conn.state = { status: VoiceConnectionStatus.Signalling };
    conn.destroyed = false;
    conn.setStatus = (status) => {
      conn.state = { status };
      conn.emit(status);
    };
    conn.destroy = () => {
      if (conn.destroyed) return;
      conn.destroyed = true;
      conn.state = { status: VoiceConnectionStatus.Destroyed };
      conn.emit(VoiceConnectionStatus.Destroyed);
    };
    joins.push(opts);
    connections.push(conn);
    return conn;
  }

  function getVoiceConnection(guildId) {
    for (let i = connections.length - 1; i >= 0; i--) {
      if (
        connections[i].joinConfig.guildId === guildId &&
        connections[i].state.status !== VoiceConnectionStatus.Destroyed
      ) {
        return connections[i];
      }
    }
    return null;
  }

  return {
    VoiceConnectionStatus,
    joinVoiceChannel,
    getVoiceConnection,
    joins,
    connections,
  };
}

function createMockGuild({
  channelExists = true,
  channelType = ChannelType.GuildVoice,
  canConnect = true,
  botId = 'bot_100',
  targetChannelId = config.VOICE_STAY.CHANNEL_ID,
} = {}) {
  const channelsCache = new Collection();
  if (channelExists) {
    channelsCache.set(targetChannelId, {
      id: targetChannelId,
      name: 'Sabit Bot Odası',
      type: channelType,
      permissionsFor: () => ({
        has: (bit) => {
          if (bit === PermissionFlagsBits.Connect) return canConnect;
          return true;
        },
      }),
    });
  }

  const guild = {
    id: config.GUILD_ID,
    name: 'Piyade Test Guild',
    voiceAdapterCreator: () => ({}),
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(String(id)) || null,
    },
    members: {
      me: {
        id: botId,
        voice: { channelId: null },
      },
    },
  };

  const client = { user: { id: botId } };
  return { guild, client };
}

test('1. config.VOICE_STAY doğru kanal ID ile tanımlı ve tek voiceStateUpdate dinleyicisi korunur', () => {
  assert.equal(config.VOICE_STAY.CHANNEL_ID, '1574115652443316365');
  assert.equal(config.VOICE_STAY.SELF_DEAF, true);
  assert.equal(config.VOICE_STAY.SELF_MUTE, true);

  const client = createConfiguredClient({ includePresenceIntent: false });
  assert.equal(client.listenerCount(Events.VoiceStateUpdate), 1);
  client.destroy();
});

test('2. Açılışta hedef ses kanalına sessiz ve sağır olarak bağlanır, insan kullanıcıları yoksayar', async () => {
  const clock = createFakeClock();
  const voiceApi = createMockVoiceApi();
  const { guild, client } = createMockGuild();
  const logs = [];

  const mgr = new VoiceStayManager({
    config: { ...config.VOICE_STAY, RECONNECT_DELAY_MS: 5000, WATCHDOG_INTERVAL_MS: 60000 },
    voiceApi,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: (m) => logs.push(m), warn: () => {}, error: () => {} },
  });

  const res = await mgr.initForGuild(guild, client);
  assert.equal(res.ok, true);
  assert.equal(voiceApi.joins.length, 1);
  assert.equal(voiceApi.joins[0].channelId, '1574115652443316365');
  assert.equal(voiceApi.joins[0].guildId, config.GUILD_ID);
  assert.equal(voiceApi.joins[0].selfDeaf, true);
  assert.equal(voiceApi.joins[0].selfMute, true);

  // Ready durumuna geçince bağlantı logu düşer ve bot kanalda görünür
  voiceApi.connections[0].setStatus(voiceApi.VoiceConnectionStatus.Ready);
  guild.members.me.voice.channelId = '1574115652443316365';
  assert.ok(logs.some((l) => l.includes('1574115652443316365')));

  // Normal bir üyenin ses hareketleri hiçbir şekilde yeniden bağlanma tetiklemez
  mgr.handleVoiceStateUpdate(
    { id: 'human_999', guild, channelId: '1574115652443316365' },
    { id: 'human_999', guild, channelId: null }
  );
  await clock.advanceBy(15000);
  assert.equal(voiceApi.joins.length, 1);

  mgr.shutdown();
});

test('3. Bot kanaldan atılır, taşınır veya bağlantı 5 sn üstü koparsa otomatik geri döner; shutdown sonrası durur', async () => {
  const clock = createFakeClock();
  const voiceApi = createMockVoiceApi();
  const { guild, client } = createMockGuild();

  const mgr = new VoiceStayManager({
    config: { ...config.VOICE_STAY, RECONNECT_DELAY_MS: 5000, WATCHDOG_INTERVAL_MS: 60000 },
    voiceApi,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  await mgr.initForGuild(guild, client);
  const conn1 = voiceApi.connections[0];
  conn1.setStatus(voiceApi.VoiceConnectionStatus.Ready);
  guild.members.me.voice.channelId = '1574115652443316365';

  // A) Kısa geçici Disconnected -> 2 sn sonra Connecting/Ready olursa bağlantı YIKILMAZ
  conn1.setStatus(voiceApi.VoiceConnectionStatus.Disconnected);
  await clock.advanceBy(2000);
  conn1.setStatus(voiceApi.VoiceConnectionStatus.Connecting);
  conn1.setStatus(voiceApi.VoiceConnectionStatus.Ready);
  await clock.advanceBy(5000);
  assert.equal(conn1.destroyed, false);
  assert.equal(voiceApi.joins.length, 1);

  // B) Bot başka kanala taşınırsa 5 sn içinde hedef kanala geri döner
  guild.members.me.voice.channelId = '999999999999999999';
  mgr.handleVoiceStateUpdate(
    { id: client.user.id, guild, channelId: '1574115652443316365' },
    { id: client.user.id, guild, channelId: '999999999999999999' }
  );
  await clock.advanceBy(5000);
  assert.equal(voiceApi.joins.length, 2);
  assert.equal(voiceApi.joins[1].channelId, '1574115652443316365');
  const conn2 = voiceApi.connections[1];
  conn2.setStatus(voiceApi.VoiceConnectionStatus.Ready);
  guild.members.me.voice.channelId = '1574115652443316365';

  // C) 5 sn üstü Disconnected -> eski bağlantı yıkılır ve yeniden bağlanır
  conn2.setStatus(voiceApi.VoiceConnectionStatus.Disconnected);
  await clock.advanceBy(11000);
  assert.equal(conn2.destroyed, true);
  assert.equal(voiceApi.joins.length, 3);
  voiceApi.connections[2].setStatus(voiceApi.VoiceConnectionStatus.Ready);

  // D) Watchdog: bağlantı sessizce düşerse 60 sn güvenlik ağı geri bağlar
  guild.members.me.voice.channelId = null;
  voiceApi.connections[2].state = { status: voiceApi.VoiceConnectionStatus.Disconnected };
  await clock.advanceBy(60000);
  assert.equal(voiceApi.joins.length, 4);

  // E) Shutdown bağlantıyı temiz kapatır ve tekrar bağlanmayı durdurur
  mgr.shutdown();
  assert.equal(voiceApi.connections[3].destroyed, true);
  await clock.advanceBy(120000);
  assert.equal(voiceApi.joins.length, 4);
});

test('4. Eksik kanal veya eksik Bağlan izni durumunda bot çökmez, net uyarı verir', async () => {
  const clock = createFakeClock();
  const voiceApi = createMockVoiceApi();
  const warnings = [];
  const { guild, client } = createMockGuild({ canConnect: false });

  const mgr = new VoiceStayManager({
    config: { ...config.VOICE_STAY, RECONNECT_DELAY_MS: 5000, WATCHDOG_INTERVAL_MS: 60000 },
    voiceApi,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: (m) => warnings.push(m), error: () => {} },
  });

  const res = await mgr.initForGuild(guild, client);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'MISSING_PERMISSIONS');
  assert.equal(voiceApi.joins.length, 0);
  assert.ok(warnings.some((w) => w.includes('Görüntüle/Bağlan izni yok')));

  mgr.shutdown();
});
