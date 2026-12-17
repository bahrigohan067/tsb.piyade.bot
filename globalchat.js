'use strict';
const fs = require('fs');
const path = require('path');
const {
  SlashCommandBuilder, PermissionFlagsBits, WebhookClient,
  ChannelType, EmbedBuilder, MessageFlags,
} = require('discord.js');

// ---- AYARLAR ----
// Railway Volume (/app/data veya RAILWAY_VOLUME_MOUNT_PATH) ya da test/yerel DATA_DIR desteği; mevcut dosyalara dokunmaz
const DATA_DIR =
  process.env.DATA_DIR ||
  (process.env.RAILWAY_VOLUME_MOUNT_PATH && process.env.RAILWAY_VOLUME_MOUNT_PATH.trim()) ||
  (fs.existsSync('/app/data') ? '/app/data' : path.join(__dirname, 'data'));
const FILE = path.join(DATA_DIR, 'globalchat.json');
const OWNER_IDS = ['1133815339898122320']; // Bot sahibinin Discord kullanıcı ID'si
const isOwner = (id) => OWNER_IDS.includes(String(id || ''));

const SEED = [
  ['1529545898294509589', '1583251628180373684'],
  ['1559313292651008040', '1569286557859586089'],
  ['1572682758424240168', '1583251412077248632'],
  ['1576574601247461617', '1583251452137312356'],
  ['1567286671719006370', '1583251482378240091'],
  ['1566131356784787516', '1583251511134257184'],
  ['1582021718862467114', '1583251545699516536'],
  ['1582113140169252886', '1583251572387749979'],
  ['1554170531505242295', '1583251599034155221'],
];

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 4;
const COOLDOWN_MS = 2000;
const BLOCKED_EXT = new Set(['exe', 'bat', 'cmd', 'com', 'scr', 'msi', 'js', 'jar', 'vbs', 'ps1', 'apk', 'dll', 'lnk', 'reg', 'sh', 'hta']);
const INVITE_RE = /(discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg|discord\.me)\/\S+/i;

// ---- DURUM ----
let state = { enabled: true, channels: {}, banned: [] };
const lastSent = new Map();
const webhookClients = new Map();

function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[GlobalChat] Kayıt hatası (bot çalışmaya devam eder):', e.message);
  }
}

function load() {
  state = { enabled: true, channels: {}, banned: [] };
  webhookClients.clear();
  lastSent.clear();
  try {
    if (fs.existsSync(FILE)) {
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        state = {
          enabled: raw.enabled !== false,
          channels: raw.channels && typeof raw.channels === 'object' && !Array.isArray(raw.channels) ? raw.channels : {},
          banned: Array.isArray(raw.banned) ? raw.banned : [],
        };
      }
    }
  } catch (e) {
    console.error('[GlobalChat] Okuma hatası, varsayılanla devam:', e.message);
  }
  for (const [g, c] of SEED) {
    if (!state.channels[g]) state.channels[g] = { channelId: c };
  }
  save();
}

// ---- YARDIMCILAR ----
function cleanName(s) {
  let n = String(s || 'Kullanıcı')
    .replace(/discord/gi, 'dc')
    .replace(/clyde/gi, 'cl')
    .replace(/[@#:`]/g, '')
    .trim();
  if (n.length < 2) n = 'Kullanıcı';
  return n;
}

function makeUsername(displayName, guildName) {
  const d = cleanName(displayName);
  const g = cleanName(guildName);
  let u = `${d} • ${g}`;
  if (u.length > 80) {
    const keep = Math.max(2, 80 - d.length - 3);
    u = `${d} • ${g.slice(0, keep)}`.slice(0, 80);
  }
  return u;
}

async function getTarget(client, guildId) {
  const entry = state.channels[guildId];
  if (!entry) return null;
  const channel = await client.channels.fetch(entry.channelId).catch(() => null);
  if (!channel || !channel.isTextBased?.() || channel.guildId !== guildId) return null;
  return { entry, channel };
}

async function getWebhook(channel, entry) {
  if (entry.webhookId && entry.webhookToken) {
    if (!webhookClients.has(entry.webhookId)) {
      webhookClients.set(entry.webhookId, new WebhookClient({ id: entry.webhookId, token: entry.webhookToken }));
    }
    return webhookClients.get(entry.webhookId);
  }
  const me =
    channel.guild?.members?.me ||
    (channel.client?.user?.id ? channel.guild?.members?.cache?.get?.(channel.client.user.id) : null);
  if (!me || !channel.permissionsFor?.(me)?.has(PermissionFlagsBits.ManageWebhooks)) return null;
  try {
    // Önce botun daha önce açtığı webhook varsa onu kullan (çift webhook olmasın)
    const hooks = await channel.fetchWebhooks().catch(() => null);
    const mine = hooks?.find((h) => h.owner?.id === channel.client.user.id && h.token);
    const wh = mine || (await channel.createWebhook({ name: 'Global Chat' }));
    entry.webhookId = wh.id;
    entry.webhookToken = wh.token;
    save();
    webhookClients.set(wh.id, new WebhookClient({ id: wh.id, token: wh.token }));
    return webhookClients.get(wh.id);
  } catch (e) {
    console.error('[GlobalChat] Webhook oluşturulamadı:', channel.guildId, e.message);
    return null;
  }
}

async function deliverTo(client, guildId, payload, fallbackText) {
  const t = await getTarget(client, guildId);
  if (!t) return false;
  const { entry, channel } = t;

  let hook = await getWebhook(channel, entry);
  if (hook) {
    try {
      await hook.send(payload);
      return true;
    } catch (e) {
      if (e?.code === 10015) { // webhook silinmiş -> yenisini aç
        webhookClients.delete(entry.webhookId);
        delete entry.webhookId;
        delete entry.webhookToken;
        save();
        hook = await getWebhook(channel, entry);
        if (hook) {
          try { await hook.send(payload); return true; } catch (e2) { /* yedeğe geç */ }
        }
      } else {
        console.error('[GlobalChat] Webhook gönderim hatası:', guildId, e.message);
      }
    }
  }
  // Yedek: webhook yetkisi yoksa normal mesaj olarak gönder
  try {
    await channel.send({ content: fallbackText, files: payload.files, allowedMentions: { parse: [] } });
    return true;
  } catch (e) {
    console.error('[GlobalChat] Yedek gönderim hatası:', guildId, e.message);
    return false;
  }
}

// ---- MESAJ İŞLEME ----
async function handleMessage(message, client) {
  try {
    if (!state.enabled) return;
    if (!message || !message.guild || !message.author || message.author.bot || message.webhookId || message.system) return;
    const src = state.channels[message.guild.id];
    if (!src || src.channelId !== message.channelId) return;

    if (state.banned.includes(message.author.id)) { await message.react('⛔').catch(() => {}); return; }

    const now = Date.now();
    if (now - (lastSent.get(message.author.id) || 0) < COOLDOWN_MS) {
      await message.react('⏳').catch(() => {});
      return;
    }

    let text = (message.content || '').trim();
    if (INVITE_RE.test(text)) { await message.react('🚫').catch(() => {}); return; }

    // Dosyalar (bir kez indirilir, tüm hedeflere aynı veriden iletilir; SPOILER_ ön eki korunur)
    const files = [];
    const extraLinks = [];
    if (message.attachments && typeof message.attachments.values === 'function') {
      for (const att of message.attachments.values()) {
        const rawName = att.name || 'dosya';
        const name = att.spoiler && !rawName.startsWith('SPOILER_') ? `SPOILER_${rawName}` : rawName;
        const ext = rawName.includes('.') ? rawName.split('.').pop().toLowerCase() : '';
        if (BLOCKED_EXT.has(ext)) { await message.react('🚫').catch(() => {}); continue; }
        if (files.length >= MAX_FILES || att.size > MAX_FILE_BYTES) { extraLinks.push(att.url); continue; }
        try {
          const fetchOpts = globalThis.AbortSignal?.timeout ? { signal: globalThis.AbortSignal.timeout(10000) } : undefined;
          const res = await globalThis.fetch(att.url, fetchOpts);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          files.push({ attachment: Buffer.from(await res.arrayBuffer()), name });
        } catch (e) {
          extraLinks.push(att.url);
        }
      }
    }
    if (extraLinks.length) text += (text ? '\n' : '') + extraLinks.join('\n');
    if (!text && files.length === 0) return;
    if (text.length > 1900) text = text.slice(0, 1900) + '…';

    lastSent.set(message.author.id, now);

    const displayName = message.member?.displayName || message.author.globalName || message.author.username;
    const username = makeUsername(displayName, message.guild.name);
    const avatarURL = typeof message.author.displayAvatarURL === 'function'
      ? message.author.displayAvatarURL({ extension: 'png', size: 128 })
      : undefined;
    const payload = {
      content: text || undefined,
      username,
      avatarURL,
      files,
      allowedMentions: { parse: [] },
    };
    const fallbackText = (text ? `**${username}:** ${text}` : `**${username}:**`).slice(0, 2000);

    const targets = Object.keys(state.channels).filter((g) => g !== message.guild.id);
    await Promise.allSettled(targets.map((g) => deliverTo(client, g, payload, fallbackText)));
  } catch (e) {
    console.error('[GlobalChat] handleMessage hatası:', e);
  }
}

// ---- BOT YENİ BİR SUNUCUYA EKLENİNCE ----
async function onGuildCreate(guild, client) {
  try {
    if (!guild || !guild.id) return;
    const t = await getTarget(client, guild.id);
    if (!t) return;
    await getWebhook(t.channel, t.entry);
    await t.channel.send({
      embeds: [new EmbedBuilder()
        .setTitle('🌐 Global Chat aktif')
        .setDescription('Bu kanala yazdığın mesajlar bağlı tüm sunuculara iletilir. Davet linkleri, zararlı dosyalar ve etiketler (@everyone, rol, kişi) engellenir.')],
    }).catch(() => {});
  } catch (e) {
    console.error('[GlobalChat] onGuildCreate hatası:', e.message);
  }
}

// ---- SLASH KOMUTU ----
const commandData = new SlashCommandBuilder()
  .setName('globalchat')
  .setDescription('Global chat yönetimi (sadece bot sahibi)')
  .addSubcommand((s) => s.setName('durum').setDescription('Bağlı sunucuları ve durumu göster'))
  .addSubcommand((s) => s.setName('ac').setDescription('Global chat’i aç'))
  .addSubcommand((s) => s.setName('kapat').setDescription('Global chat’i kapat'))
  .addSubcommand((s) => s.setName('yasakla').setDescription('Kullanıcıyı global chat’ten yasakla')
    .addUserOption((o) => o.setName('kullanici').setDescription('Kullanıcı').setRequired(true)))
  .addSubcommand((s) => s.setName('yasak-kaldir').setDescription('Kullanıcının yasağını kaldır')
    .addUserOption((o) => o.setName('kullanici').setDescription('Kullanıcı').setRequired(true)))
  .addSubcommand((s) => s.setName('kanal-ayarla').setDescription('Bu sunucunun global chat kanalını değiştir')
    .addChannelOption((o) => o.setName('kanal').setDescription('Yeni global chat kanalı')
      .addChannelTypes(ChannelType.GuildText).setRequired(true)));

async function handleCommand(interaction, client) {
  const eph = MessageFlags.Ephemeral;
  if (!isOwner(interaction.user.id)) {
    return interaction.reply({ content: '⛔ Bu komutu sadece bot sahibi kullanabilir.', flags: eph });
  }
  const sub = interaction.options.getSubcommand();

  if (sub === 'ac' || sub === 'kapat') {
    state.enabled = sub === 'ac';
    save();
    return interaction.reply({ content: state.enabled ? '✅ Global chat açıldı.' : '⏸️ Global chat kapatıldı.', flags: eph });
  }
  if (sub === 'yasakla') {
    const u = interaction.options.getUser('kullanici');
    if (!state.banned.includes(u.id)) state.banned.push(u.id);
    save();
    return interaction.reply({ content: `⛔ ${u.tag || u.username || u.id} global chat'ten yasaklandı.`, flags: eph });
  }
  if (sub === 'yasak-kaldir') {
    const u = interaction.options.getUser('kullanici');
    state.banned = state.banned.filter((x) => x !== u.id);
    save();
    return interaction.reply({ content: `✅ ${u.tag || u.username || u.id} yasağı kaldırıldı.`, flags: eph });
  }
  if (sub === 'kanal-ayarla') {
    const ch = interaction.options.getChannel('kanal');
    const old = state.channels[interaction.guildId];
    if (old?.webhookId) webhookClients.delete(old.webhookId);
    state.channels[interaction.guildId] = { channelId: ch.id };
    save();
    return interaction.reply({ content: `✅ Bu sunucunun global chat kanalı ${ch} yapıldı.`, flags: eph });
  }
  if (sub === 'durum') {
    await interaction.deferReply({ flags: eph });
    const lines = [];
    for (const g of Object.keys(state.channels)) {
      const guild = client.guilds.cache.get(g);
      if (!guild) { lines.push(`⏳ ${g} → bot bu sunucuda değil`); continue; }
      const t = await getTarget(client, g);
      lines.push(t ? `✅ ${guild.name} → <#${t.channel.id}>` : `⚠️ ${guild.name} → kanala erişilemiyor`);
    }
    lines.push(`\nDurum: ${state.enabled ? 'AÇIK' : 'KAPALI'} | Yasaklı kişi: ${state.banned.length}`);
    return interaction.editReply({ content: lines.join('\n') });
  }
}

module.exports = { init: load, handleMessage, handleCommand, onGuildCreate, commandData };
