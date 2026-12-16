const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require('discord.js');

const config = require('../../config');
const database = require('./database');
const { analyzeMessage } = require('./profanityFilter');
const { resolveLang } = require('./i18n');
const { channelUrl, messageUrl } = require('./crossGuild');
const { getStaffChannel, isStaffChannelId } = require('./staffChannels');

// Yönetim sunucusundaki yasaklı kelime log kanalı bulunamazsa saatlik uyarı sınırı
const STAFF_CH_WARN_INTERVAL_MS = 60 * 60 * 1000;
let lastMissingBannedLogWarnAt = 0;

// Kullanıcıya DM spam'ini önlemek için bekleme süresi (aynı kişiye en fazla 15 sn'de bir DM)
const dmCooldowns = new Map();
const DM_COOLDOWN_MS = 15 * 1000;

// Küfür filtresi aktif çağrı sayacı (yalnızca gözlem; filtre davranışını/kotasını DEĞİŞTİRMEZ)
let activeProfanityCalls = 0;

function isProfanityBusy() {
  return activeProfanityCalls > 0;
}

/** Mesaj içeriğini kod bloğu içinde güvenle göstermek için temizler ve kısaltır */
function toCodeBlock(content, max = 1000) {
  const safe = String(content || '*(boş)*').replace(/`/g, "'");
  const trimmed = safe.length > max ? `${safe.slice(0, max)}…` : safe;
  return `\`\`\`\n${trimmed}\n\`\`\``;
}

/** K3: Üyenin en yüksek 5 rolünün adını düz metin olarak döndürür (yönetim sunucusunda rol etiketi çalışmaz) */
function getTopRoles(member) {
  if (!member) return '`Bilinmiyor`';
  const roles = member.roles.cache
    .filter((r) => r.id !== member.guild.id)
    .sort((a, b) => b.position - a.position)
    .first(5);
  return roles.length > 0 ? roles.map((r) => r.name).join(', ') : '`Rol yok`';
}

/**
 * Kullanıcıya gönderilen temiz uyarı DM'i (Turuncu)
 */
function buildWarningDm(message, result, violationCount) {
  const isEn = resolveLang(message) === 'en';

  const embed = new EmbedBuilder()
    .setTitle(isEn ? '⚠️ Warning | Inappropriate Language Detected' : '⚠️ Uyarı | Uygunsuz Dil Kullanımı')
    .setColor(config.COLORS.WARNING_ORANGE)
    .setDescription(
      isEn
        ? `Hello <@${message.author.id}>,\n\n` +
          `Inappropriate language (**profanity / slang / insult**) was detected in a message you sent in **${message.guild.name}**.\n` +
          `Please follow our chat rules to keep the community welcoming for everyone. 🙏`
        : `Merhaba <@${message.author.id}>,\n\n` +
          `**${message.guild.name}** sunucusunda yazdığın bir mesajda **uygunsuz ifade (küfür / argo)** tespit edildi.\n` +
          `Hepimiz için daha keyifli bir ortam sağlamak adına lütfen sohbet kurallarına dikkat et. 🙏`
    )
    .addFields(
      {
        name: isEn ? '💬 Your Message' : '💬 Gönderdiğin Mesaj',
        value: toCodeBlock(message.content, 900),
        inline: false,
      },
      {
        name: isEn ? '📍 Channel' : '📍 Kanal',
        value: `<#${message.channel.id}>`,
        inline: true,
      },
      {
        name: isEn ? '🕒 Time' : '🕒 Zaman',
        value: `<t:${Math.floor(message.createdTimestamp / 1000)}:F>`,
        inline: true,
      },
      {
        name: isEn ? '📌 Reminder' : '📌 Hatırlatma',
        value: isEn
          ? `> This is an automated warning. Repeated violations may result in official penalties from our staff.\n> Total profanity warnings: **${violationCount}**`
          : `> Bu kez yalnızca bir uyarı yapılmıştır. Tekrarlanması hâlinde yetkililer tarafından ` +
            `yaptırım uygulanabilir.\n> Toplam uyarı sayın: **${violationCount}**`,
        inline: false,
      }
    )
    .setFooter({
      text: isEn
        ? `${config.BRAND_NAME} • Automated Chat Protection System`
        : `${config.BRAND_NAME} • Otomatik Sohbet Koruma Sistemi`,
    })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel(isEn ? 'Jump to Message' : 'Mesaja Git')
      .setEmoji('🔗')
      .setStyle(ButtonStyle.Link)
      .setURL(message.url)
  );

  return { embeds: [embed], components: [row] };
}

/**
 * Yetkililer için detaylı log kartı (Kırmızı)
 */
function buildLogMessage(message, result, violationCount, dmStatus) {
  const member = message.member;
  const author = message.author;
  const disp = member?.displayName || author.globalName || author.username || author.id;
  const uname = author.username || author.tag || author.id;
  const chanId = message.channel?.id || message.channelId;
  const fullChannelUrl = channelUrl(message.guild.id, chanId);
  const fullMsgUrl = messageUrl(message.guild.id, chanId, message.id);

  const embed = new EmbedBuilder()
    .setTitle('🚨 Uygunsuz İçerik Tespit Edildi')
    .setColor(config.COLORS.DANGER)
    .setThumbnail(author.displayAvatarURL({ size: 256 }))
    .setDescription(
      `<@${author.id}> (${disp} (@${uname}) • ${author.id}) adlı kullanıcının mesajında **${result.category}** tespit edildi.\n` +
      `-# Mesaj silinmedi, yerinde duruyor. Kullanıcıya uyarı gönderildi.`
    )
    .addFields(
      {
        name: '👤 Kullanıcı',
        value: `<@${author.id}>\n${disp} (@${uname}) • ${author.id}`,
        inline: true,
      },
      {
        name: '📍 Kanal & Mesaj',
        value: `\`#${message.channel?.name || chanId}\`\n${fullChannelUrl}\n${fullMsgUrl}`,
        inline: true,
      },
      {
        name: '🕒 Mesaj Zamanı',
        value: `<t:${Math.floor(message.createdTimestamp / 1000)}:F>\n(<t:${Math.floor(message.createdTimestamp / 1000)}:R>)`,
        inline: true,
      },
      {
        name: '⚠️ Kategori',
        value: `\`${result.category}\``,
        inline: true,
      },
      {
        name: '📊 Şiddet',
        value: `\`${result.severity}\``,
        inline: true,
      },
      {
        name: '🤖 Tespit Yöntemi',
        value: `\`${result.method}\``,
        inline: true,
      },
      {
        name: '🔎 Yakalanan İfadeler',
        value: result.matches && result.matches.length > 0
          ? result.matches.map((w) => `\`${w}\``).join(' • ')
          : '`Belirtilmedi (bağlamsal tespit)`',
        inline: false,
      },
      {
        name: '💬 Mesaj İçeriği',
        value: toCodeBlock(message.content, 1000),
        inline: false,
      }
    );

  if (result.reason) {
    embed.addFields({
      name: '🧠 Yapay Zeka Analizi',
      value: `> ${result.reason}`,
      inline: false,
    });
  }

  embed.addFields(
    {
      name: '📈 Kullanıcı Geçmişi',
      value: `Bu kullanıcının **${violationCount}.** ihlali`,
      inline: true,
    },
    {
      name: '📩 DM Durumu',
      value: dmStatus,
      inline: true,
    },
    {
      name: '🗑️ Mesaj Durumu',
      value: '`Silinmedi`',
      inline: true,
    },
    {
      name: '📅 Hesap Açılış',
      value: `<t:${Math.floor(author.createdTimestamp / 1000)}:D>`,
      inline: true,
    },
    {
      name: '📥 Sunucuya Katılış',
      value: member?.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : '`Bilinmiyor`',
      inline: true,
    },
    {
      name: '🎭 Üst Roller',
      value: getTopRoles(member),
      inline: false,
    }
  );

  embed
    .setFooter({ text: `Mesaj ID: ${message.id} • Kullanıcı ID: ${author.id}` })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Mesaja Git')
      .setEmoji('🔗')
      .setStyle(ButtonStyle.Link)
      .setURL(message.url || fullMsgUrl)
  );

  // K3: Ana sunucunun <@&rol> etiketi yönetim sunucusunda çalışmaz; yönetim alert rolleri varsa etiketle
  const alertRoles = Array.isArray(config.MANAGEMENT_PING?.ALERT_ROLE_IDS)
    ? config.MANAGEMENT_PING.ALERT_ROLE_IDS.map(String).filter(Boolean)
    : [];
  const pingPrefix = alertRoles.length > 0 ? `${alertRoles.map((r) => `<@&${r}>`).join(' ')} ` : '';

  return {
    content: `${pingPrefix}🚨 **Uygunsuz içerik bildirimi!** (Mesaj Denetimcisi)`,
    embeds: [embed],
    components: [row],
    allowedMentions: { parse: [], roles: alertRoles },
  };
}

/**
 * Bir mesajı inceler; uygunsuz içerik varsa kullanıcıya DM atar ve yönetim log kanalına detaylı kart gönderir.
 * Mesaj SİLİNMEZ.
 */
async function moderateMessage(message) {
  if (!message || !message.guild || !message.author || message.author.bot) return;
  if (config.MANAGEMENT_GUILD_ID && String(message.guild.id) === String(config.MANAGEMENT_GUILD_ID)) return;
  if (isStaffChannelId(config, message.channelId)) return;

  // Kayıtlı Piyade AI özel alt başlıkları küfür filtresi taramasından muaftır (AI kendi güvenlik katmanıyla çalışır)
  if (config.AI?.EXEMPT_FROM_PROFANITY_FILTER !== false && database.isAiThread(message.channelId)) {
    return;
  }

  const content = message.content;
  if (!content || content.trim().length === 0) return;

  // Komut mesajlarını (!temizle vb.) atla
  if (content.trim().startsWith('!')) return;

  activeProfanityCalls += 1;
  let result;
  try {
    result = await analyzeMessage(content, message.author.id);
  } finally {
    activeProfanityCalls = Math.max(0, activeProfanityCalls - 1);
  }
  if (!result) return;

  const violationCount = database.addProfanityViolation(message.author.id);

  // 1. Kullanıcıya DM (Turuncu uyarı)
  let dmStatus = '`✅ Gönderildi`';
  const lastDm = dmCooldowns.get(message.author.id) || 0;

  if (Date.now() - lastDm < DM_COOLDOWN_MS) {
    dmStatus = '`⏳ Atlandı (kısa sürede tekrar)`';
  } else {
    dmCooldowns.set(message.author.id, Date.now());
    try {
      await message.author.send(buildWarningDm(message, result, violationCount));
    } catch (err) {
      dmStatus = '`❌ Gönderilemedi (DM kapalı)`';
    }
  }

  // 2. Yetkili Log Kanalı (Yönetim sunucusunda BANNED_WORDS_LOG)
  const clientObj = message.client || message.guild?.client;
  const logChannel = clientObj ? await getStaffChannel(clientObj, config, 'BANNED_WORDS_LOG') : null;

  if (!logChannel) {
    if (Date.now() - lastMissingBannedLogWarnAt >= STAFF_CH_WARN_INTERVAL_MS) {
      lastMissingBannedLogWarnAt = Date.now();
      console.warn(
        `[KÜFÜR FİLTRESİ] Yönetim sunucusu log kanalı (${config.STAFF_CHANNELS?.BANNED_WORDS_LOG || 'tanımsız'}) bulunamadı; bildirim atlandı.`
      );
    }
    return;
  }

  await logChannel
    .send(buildLogMessage(message, result, violationCount, dmStatus))
    .catch((err) => console.error('[KÜFÜR LOG HATASI]:', err.message));
}

module.exports = {
  moderateMessage,
  isProfanityBusy,
};
