'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection, PermissionFlagsBits, WebhookClient } = require('discord.js');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piyade-globalchat-test-'));
process.env.DATA_DIR = tempDir;

const globalChat = require('../globalchat');
const config = require('../config');
const guildCreateEvent = require('../src/events/guildCreate');
const messageCreateEvent = require('../src/events/messageCreate');
const interactionCreateEvent = require('../src/events/interactionCreate');
const guildMemberRemoveEvent = require('../src/events/guildMemberRemove');

const OWNER_ID = '1133815339898122320';
const SEED_A_GUILD = '1559313292651008040';
const SEED_A_CHAN = '1569286557859586089';
const SEED_B_GUILD = '1529545898294509589';
const SEED_B_CHAN = '1583251628180373684';
const SEED_C_GUILD = '1572682758424240168';
const SEED_C_CHAN = '1583251412077248632';

function makeChannel({
  id,
  guildId,
  guildName,
  canManageWebhooks = true,
  existingHooks = [],
  onSend = null,
}) {
  const sentMessages = [];
  const createdWebhooks = [];
  let hookSeq = 1;

  const guild = {
    id: guildId,
    name: guildName,
    members: {
      me: { id: 'bot_1' },
      cache: new Collection([['bot_1', { id: 'bot_1' }]]),
    },
  };

  const channel = {
    id,
    guildId,
    guild,
    client: null, // client bağlanınca set edilir
    isTextBased: () => true,
    permissionsFor: () => ({
      has: (flag) => {
        if (flag === PermissionFlagsBits.ManageWebhooks) return canManageWebhooks;
        return true;
      },
    }),
    fetchWebhooks: async () => new Collection(existingHooks.map((h) => [h.id, h])),
    createWebhook: async ({ name }) => {
      const wh = { id: `wh_${guildId}_${hookSeq++}`, token: `tok_${guildId}_${hookSeq}`, name, owner: { id: 'bot_1' } };
      createdWebhooks.push(wh);
      return wh;
    },
    send: async (payload) => {
      sentMessages.push(payload);
      if (onSend) return onSend(payload);
      return { id: `msg_${sentMessages.length}` };
    },
    _sentMessages: sentMessages,
    _createdWebhooks: createdWebhooks,
  };
  return { guild, channel };
}

function makeClient(guildChannelPairs) {
  const guildsCache = new Collection();
  const channelsMap = new Map();
  const client = {
    user: { id: 'bot_1' },
    guilds: { cache: guildsCache },
    channels: {
      fetch: async (cid) => channelsMap.get(String(cid)) || null,
    },
  };

  for (const { guild, channel } of guildChannelPairs) {
    channel.client = client;
    guildsCache.set(guild.id, guild);
    channelsMap.set(channel.id, channel);
  }
  return client;
}

function makeMessage({
  guild,
  channelId,
  authorId = 'u_1',
  displayName = 'Ahmet',
  content = 'Merhaba!',
  bot = false,
  webhookId = null,
  system = false,
  attachments = [],
  client = null,
}) {
  const reactions = [];
  const attCol = new Collection(attachments.map((a, idx) => [String(idx), a]));
  return {
    id: `m_${Date.now()}_${Math.random()}`,
    guild,
    guildId: guild?.id,
    channelId,
    content,
    webhookId,
    system,
    client,
    attachments: attCol,
    member: { displayName },
    author: {
      id: authorId,
      username: displayName,
      globalName: displayName,
      bot,
      displayAvatarURL: () => `https://cdn.discordapp.com/avatars/${authorId}/a.png`,
    },
    react: async (emoji) => {
      reactions.push(emoji);
    },
    _reactions: reactions,
  };
}

test('1. init() ve bozuk globalchat.json dosyasından çökmeden toparlanma', () => {
  const jsonFile = path.join(tempDir, 'globalchat.json');
  fs.writeFileSync(jsonFile, '{ bozuk json !!!', 'utf8');

  globalChat.init();

  assert.ok(fs.existsSync(jsonFile), 'globalchat.json otomatik oluşturulmalı');
  const saved = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  assert.equal(saved.enabled, true);
  assert.equal(Object.keys(saved.channels).length, 9, 'Tüm 9 SEED sunucusu yüklenmeli');
  assert.equal(saved.channels[SEED_B_GUILD].channelId, SEED_B_CHAN);
  assert.equal(saved.channels[SEED_A_GUILD].channelId, SEED_A_CHAN);
  assert.equal(saved.channels['1554170531505242295'].channelId, '1583251599034155221');
});

test('2. Mesaj aktarımı, kendine geri göndermeme, kullanıcı adı temizleme, allowedMentions ve ekler', async (t) => {
  fs.rmSync(path.join(tempDir, 'globalchat.json'), { force: true });
  globalChat.init();

  const origSend = WebhookClient.prototype.send;
  const origFetch = globalThis.fetch;
  const webhookCalls = [];
  const fetchUrls = [];

  t.after(() => {
    WebhookClient.prototype.send = origSend;
    globalThis.fetch = origFetch;
  });

  WebhookClient.prototype.send = async function mockedWebhookSend(payload) {
    webhookCalls.push({ webhookId: this.id, payload });
    return { id: `wh_msg_${webhookCalls.length}` };
  };

  globalThis.fetch = async (url) => {
    fetchUrls.push(url);
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from(`bytes:${url}`),
    };
  };

  const pairA = makeChannel({ id: SEED_A_CHAN, guildId: SEED_A_GUILD, guildName: 'Piyade • Main Discord' });
  const pairB = makeChannel({ id: SEED_B_CHAN, guildId: SEED_B_GUILD, guildName: 'Sunucu B' });
  const pairC = makeChannel({ id: SEED_C_CHAN, guildId: SEED_C_GUILD, guildName: 'Sunucu C' });
  const client = makeClient([pairA, pairB, pairC]);

  const msg = makeMessage({
    guild: pairA.guild,
    channelId: SEED_A_CHAN,
    authorId: 'u_relay_1',
    displayName: '@Discord_Clyde#99:',
    content: 'Selam @everyone @here <@&12345> <@99999>!',
    client,
    attachments: [
      { name: 'SPOILER_gizli.png', size: 1024, url: 'https://cdn.example/s.png', spoiler: true },
      { name: 'rehber.pdf', size: 2048, url: 'https://cdn.example/r.pdf' },
      { name: 'buyuk.zip', size: 9 * 1024 * 1024, url: 'https://cdn.example/big.zip' },
      { name: 'trojan.exe', size: 512, url: 'https://cdn.example/bad.exe' },
    ],
  });

  await globalChat.handleMessage(msg, client);

  // Tehlikeli .exe dosyasına 🚫 tepkisi verilmiş olmalı
  assert.ok(msg._reactions.includes('🚫'));

  // Yalnızca B ve C'ye iletilmeli, kaynak A'ya tekrar gitmemeli; diğer 6 eksik sunucu hata vermeden atlanmalı
  assert.equal(webhookCalls.length, 2, 'Yalnızca diğer 2 katılımcı sunucuya gitmeli');
  assert.equal(pairA.channel._createdWebhooks.length, 0, 'Kaynak sunucuda webhook açılmamalı');
  assert.equal(pairB.channel._createdWebhooks.length, 1);
  assert.equal(pairC.channel._createdWebhooks.length, 1);

  // Her ek dosya sunucu sayısından bağımsız yalnızca 1 kez indirilmeli (2 güvenli küçük dosya -> 2 fetch)
  assert.equal(fetchUrls.length, 2);

  for (const call of webhookCalls) {
    assert.deepEqual(call.payload.allowedMentions, { parse: [] });
    assert.ok(!/discord/i.test(call.payload.username), 'discord kelimesi temizlenmeli');
    assert.ok(!/clyde/i.test(call.payload.username), 'clyde kelimesi temizlenmeli');
    assert.ok(!/[@#:`]/.test(call.payload.username), 'özel karakterler temizlenmeli');
    assert.ok(call.payload.username.length <= 80);
    assert.ok(call.payload.username.includes('•'));
    assert.equal(call.payload.files.length, 2);
    assert.equal(call.payload.files[0].name, 'SPOILER_gizli.png');
    assert.equal(call.payload.files[1].name, 'rehber.pdf');
    assert.ok(call.payload.content.includes('https://cdn.example/big.zip'), '8MB üstü dosya link olarak eklenmeli');
    assert.ok(!call.payload.content.includes('bad.exe'), 'Yasaklı .exe URL olarak da sızmamalı');
  }

  // Bot / webhook / sistem mesajları ve yalnız .exe mesajı iletilmemeli
  const countBefore = webhookCalls.length;
  await globalChat.handleMessage(
    makeMessage({ guild: pairA.guild, channelId: SEED_A_CHAN, authorId: 'bot_x', bot: true, content: 'bot', client }),
    client
  );
  await globalChat.handleMessage(
    makeMessage({ guild: pairA.guild, channelId: SEED_A_CHAN, authorId: 'u_wh', webhookId: 'w_99', content: 'wh', client }),
    client
  );
  const onlyExe = makeMessage({
    guild: pairA.guild,
    channelId: SEED_A_CHAN,
    authorId: 'u_exe_only',
    content: '',
    attachments: [{ name: 'patch.EXE', size: 100, url: 'https://cdn.example/p.exe' }],
    client,
  });
  await globalChat.handleMessage(onlyExe, client);
  assert.ok(onlyExe._reactions.includes('🚫'));
  assert.equal(webhookCalls.length, countBefore);
});

test('3. Davet engeli, cooldown (⏳) ve webhook 10015 / yetkisiz yedek gönderim', async (t) => {
  fs.rmSync(path.join(tempDir, 'globalchat.json'), { force: true });
  globalChat.init();

  const origSend = WebhookClient.prototype.send;
  t.after(() => {
    WebhookClient.prototype.send = origSend;
  });

  let throw10015Once = true;
  const sentHooks = [];
  WebhookClient.prototype.send = async function mockedWebhookSend(payload) {
    if (throw10015Once && this.id === 'old_dead_wh') {
      throw10015Once = false;
      const err = new Error('Unknown Webhook');
      err.code = 10015;
      throw err;
    }
    sentHooks.push({ webhookId: this.id, payload });
    return { id: 'ok' };
  };

  // B kanalında eski ölü webhook var (10015 alınca yenisini açacak), C kanalında webhook yetkisi yok (normal mesaj yedeği)
  const pairA = makeChannel({ id: SEED_A_CHAN, guildId: SEED_A_GUILD, guildName: 'Sunucu A' });
  const pairB = makeChannel({ id: SEED_B_CHAN, guildId: SEED_B_GUILD, guildName: 'Sunucu B' });
  const pairC = makeChannel({ id: SEED_C_CHAN, guildId: SEED_C_GUILD, guildName: 'Sunucu C', canManageWebhooks: false });
  const client = makeClient([pairA, pairB, pairC]);

  // globalchat.json içine ölü webhook yazıp tekrar yükle
  const jsonFile = path.join(tempDir, 'globalchat.json');
  const st = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  st.channels[SEED_B_GUILD].webhookId = 'old_dead_wh';
  st.channels[SEED_B_GUILD].webhookToken = 'old_tok';
  fs.writeFileSync(jsonFile, JSON.stringify(st, null, 2));
  globalChat.init();

  // Davet linki reddedilmeli
  const invMsg = makeMessage({
    guild: pairA.guild,
    channelId: SEED_A_CHAN,
    authorId: 'u_inv',
    content: 'Gel sunucuma discord.gg/test123',
    client,
  });
  await globalChat.handleMessage(invMsg, client);
  assert.ok(invMsg._reactions.includes('🚫'));
  assert.equal(sentHooks.length, 0);
  assert.equal(pairC.channel._sentMessages.length, 0);

  // İlk normal mesaj: B'de 10015 sonrası yeni webhook oluşturup göndermeli; C'de fallback send çalışmalı
  const okMsg = makeMessage({
    guild: pairA.guild,
    channelId: SEED_A_CHAN,
    authorId: 'u_fast',
    displayName: 'Mehmet',
    content: 'İlk mesaj',
    client,
  });
  await globalChat.handleMessage(okMsg, client);
  assert.equal(pairB.channel._createdWebhooks.length, 1, '10015 sonrası yeni webhook açılmalı');
  assert.equal(sentHooks.length, 1);
  assert.equal(pairC.channel._sentMessages.length, 1);
  assert.deepEqual(pairC.channel._sentMessages[0].allowedMentions, { parse: [] });
  assert.ok(pairC.channel._sentMessages[0].content.includes('Mehmet • Sunucu A'));

  // 2 sn dolmadan ikinci mesaj: ⏳ tepkisi alıp atlanmalı
  const fastMsg = makeMessage({
    guild: pairA.guild,
    channelId: SEED_A_CHAN,
    authorId: 'u_fast',
    content: 'Çok hızlı',
    client,
  });
  await globalChat.handleMessage(fastMsg, client);
  assert.ok(fastMsg._reactions.includes('⏳'));
  assert.equal(sentHooks.length, 1);
});

test('4. /globalchat sahibi yetkisi, yasaklama, aç/kapa, kanal-ayarla, durum ve olay bağlantıları', async (t) => {
  fs.rmSync(path.join(tempDir, 'globalchat.json'), { force: true });
  globalChat.init();

  const origSend = WebhookClient.prototype.send;
  t.after(() => {
    WebhookClient.prototype.send = origSend;
  });
  const sentHooks = [];
  WebhookClient.prototype.send = async function mockedWebhookSend(payload) {
    sentHooks.push(payload);
    return { id: 'ok' };
  };

  const pairA = makeChannel({ id: SEED_A_CHAN, guildId: SEED_A_GUILD, guildName: 'Piyade Main' });
  const pairB = makeChannel({ id: SEED_B_CHAN, guildId: SEED_B_GUILD, guildName: 'Partner B' });
  const client = makeClient([pairA, pairB]);

  function makeSlashInteraction({ userId, subcommand, targetUser = null, targetChannel = null, guildId = SEED_A_GUILD }) {
    const replies = [];
    return {
      isChatInputCommand: () => true,
      isAutocomplete: () => false,
      commandName: 'globalchat',
      user: { id: userId, tag: 'Sahip#0001', username: 'Sahip' },
      guildId,
      client,
      options: {
        getSubcommand: () => subcommand,
        getUser: () => targetUser,
        getChannel: () => targetChannel,
      },
      reply: async (p) => { replies.push(p); },
      deferReply: async () => {},
      editReply: async (p) => { replies.push(p); },
      _replies: replies,
    };
  }

  // Yetkisiz kişi reddedilmeli (interactionCreate yönlendirmesi üzerinden)
  const unauth = makeSlashInteraction({ userId: '999999999999999999', subcommand: 'durum' });
  await interactionCreateEvent.execute(unauth);
  assert.match(unauth._replies[0].content, /sadece bot sahibi/i);

  // Bot sahibi durum görebilmeli
  const durumInt = makeSlashInteraction({ userId: OWNER_ID, subcommand: 'durum' });
  await interactionCreateEvent.execute(durumInt);
  assert.match(durumInt._replies[0].content, /Piyade Main/);
  assert.match(durumInt._replies[0].content, /⏳/);

  // Kullanıcı yasaklama -> mesajı ⛔ alır, iletilmez
  const banInt = makeSlashInteraction({
    userId: OWNER_ID,
    subcommand: 'yasakla',
    targetUser: { id: 'u_bad', tag: 'Bad#1' },
  });
  await globalChat.handleCommand(banInt, client);
  const badMsg = makeMessage({ guild: pairA.guild, channelId: SEED_A_CHAN, authorId: 'u_bad', content: 'selam', client });
  await globalChat.handleMessage(badMsg, client);
  assert.ok(badMsg._reactions.includes('⛔'));
  assert.equal(sentHooks.length, 0);

  // Yasağı kaldır
  const unbanInt = makeSlashInteraction({
    userId: OWNER_ID,
    subcommand: 'yasak-kaldir',
    targetUser: { id: 'u_bad', tag: 'Bad#1' },
  });
  await globalChat.handleCommand(unbanInt, client);

  // kapat & ac
  await globalChat.handleCommand(makeSlashInteraction({ userId: OWNER_ID, subcommand: 'kapat' }), client);
  await globalChat.handleMessage(
    makeMessage({ guild: pairA.guild, channelId: SEED_A_CHAN, authorId: 'u_bad', content: 'kapaliyken', client }),
    client
  );
  assert.equal(sentHooks.length, 0);
  await globalChat.handleCommand(makeSlashInteraction({ userId: OWNER_ID, subcommand: 'ac' }), client);

  // onGuildCreate: B sunucusuna girişte hoş geldin embedi gider
  await guildCreateEvent.execute({ ...pairB.guild, client });
  assert.equal(pairB.channel._sentMessages.length, 1);

  // Partner sunucuda messageCreate Event -> sadece globalChat çalışır, main sunucuya özel diğer işlemler bulaşmaz
  await messageCreateEvent.execute(
    makeMessage({ guild: pairB.guild, channelId: SEED_B_CHAN, authorId: 'u_partner', content: 'Partnerden selam', client })
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentHooks.length, 1);

  // Partner sunucudan üye çıkışı main sunucu ekonomisine/verisine dokunmamalı
  assert.doesNotThrow(() => {
    guildMemberRemoveEvent.execute({ id: 'u_partner', user: { id: 'u_partner' }, guild: pairB.guild });
  });

  // kanal-ayarla kalıcı olmalı
  assert.notEqual(SEED_B_GUILD, config.GUILD_ID);
  const newChInt = makeSlashInteraction({
    userId: OWNER_ID,
    subcommand: 'kanal-ayarla',
    guildId: SEED_B_GUILD,
    targetChannel: { id: '199999999999999999', toString: () => '<#199999999999999999>' },
  });
  await globalChat.handleCommand(newChInt, client);
  const savedAfter = JSON.parse(fs.readFileSync(path.join(tempDir, 'globalchat.json'), 'utf8'));
  assert.equal(savedAfter.channels[SEED_B_GUILD].channelId, '199999999999999999');

  fs.rmSync(tempDir, { recursive: true, force: true });
});
