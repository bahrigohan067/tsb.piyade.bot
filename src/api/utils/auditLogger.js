const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const config = require('../../../config');
const { getStaffChannel } = require('../../utils/staffChannels');

// Yönetim sunucusundaki denetim kanalı bulunamazsa saatlik uyarı sınırı
const AUDIT_CH_WARN_INTERVAL_MS = 60 * 60 * 1000;
let lastMissingAuditLogWarnAt = 0;

/**
 * Yönetim sunucusundaki AUDIT_LOG kanalını bulur; kanal yoksa hata fırlatmaz, saatte 1 kez uyarır.
 */
async function resolveAuditLogChannel(client, guild = null, { warnIfMissing = true } = {}) {
  const targetChannelId = config.STAFF_CHANNELS?.AUDIT_LOG;
  if (!targetChannelId) return null;

  const clientObj = client || guild?.client || null;
  let logChannel = clientObj ? await getStaffChannel(clientObj, config, 'AUDIT_LOG') : null;
  if (!logChannel && guild) {
    logChannel =
      guild.channels?.cache?.get?.(String(targetChannelId)) ||
      (await guild.channels?.fetch?.(String(targetChannelId)).catch(() => null)) ||
      null;
  }

  if (!logChannel && warnIfMissing && Date.now() - lastMissingAuditLogWarnAt >= AUDIT_CH_WARN_INTERVAL_MS) {
    lastMissingAuditLogWarnAt = Date.now();
    console.warn(`[WEB AUDIT LOG] Yönetim denetim log kanalı bulunamadı! (Kanal ID: ${targetChannelId})`);
  }
  return logChannel || null;
}

/**
 * K3: Yönetim sunucusundaki bildirimlerde belirli MANAGEMENT_PING rol listesini çözer.
 */
function resolveManagementRoleMentions(cfg = config, fieldKey = 'ALERT_ROLE_IDS') {
  const raw = Array.isArray(cfg?.MANAGEMENT_PING?.[fieldKey])
    ? cfg.MANAGEMENT_PING[fieldKey]
    : [];
  const roles = Array.from(
    new Set(raw.map((r) => String(r || '').trim()).filter((r) => /^\d{15,22}$/.test(r)))
  );
  const content = roles.length > 0 ? roles.map((r) => `<@&${r}>`).join(' ') : undefined;
  const prefix = content ? `${content} ` : '';
  const allowedMentions = roles.length > 0 ? { parse: [], roles } : { parse: [] };
  return { roles, content, prefix, allowedMentions };
}

/**
 * K3: Yönetim sunucusunda denetim/sağlık mesajlarında kullanılacak MANAGEMENT_PING.ALERT_ROLE_IDS bilgisini döner.
 */
function resolveManagementAlertMentions(cfg = config) {
  return resolveManagementRoleMentions(cfg, 'ALERT_ROLE_IDS');
}

/** K3 üye biçimi: `<@id> (Görünen Ad (@kullanıcıadı) • ID)` */
function formatAuditMemberLine(u, fallbackDisplay = null) {
  if (!u || !u.id) return '`Bilinmiyor`';
  const uname = u.username || u.tag || u.id;
  const disp = u.displayName || u.globalName || fallbackDisplay || uname;
  return `<@${u.id}> (${disp} (@${uname}) • ${u.id})`;
}

/**
 * Web sitesi paneli üzerinden yapılan yönetim işlemlerini yönetim sunucusundaki AUDIT_LOG kanalına gönderir.
 */
async function sendWebAuditLog(guild, { actor, target = null, action, details = '', warnId = null, extraFields = [] }) {
  if (!guild) return;

  const logChannel = await resolveAuditLogChannel(guild.client, guild);
  if (!logChannel || typeof logChannel.send !== 'function') {
    return;
  }

  const embed = new EmbedBuilder()
    .setTitle('🌐 Web Paneli Denetim Logu')
    .setColor(0x5865F2) // Discord Blurple
    .setDescription(
      `Web yönetim paneli üzerinden yeni bir idari işlem gerçekleştirildi.\n\n` +
      `• **İşlemi Yapan Yetkili:** ${formatAuditMemberLine(actor)}\n` +
      (target ? `• **Hedef Kullanıcı:** ${formatAuditMemberLine(target)}\n` : '') +
      `• **Yapılan İşlem:** **${action}**\n` +
      (warnId ? `• **Uyarı ID:** \`#${warnId}\`\n` : '') +
      `• **Zaman:** <t:${Math.floor(Date.now() / 1000)}:F> (<t:${Math.floor(Date.now() / 1000)}:R>)\n\n` +
      (details ? `>>> **Detaylar:**\n${details}` : '')
    )
    .setFooter({
      text: `Piyade Team • Web Panel Denetim Sistemi • Kaynak: Web API`,
    })
    .setTimestamp();

  if (Array.isArray(extraFields) && extraFields.length > 0) {
    embed.addFields(extraFields);
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('btn_warn_log_en_audit')
      .setLabel('🇬🇧 English')
      .setStyle(ButtonStyle.Secondary)
  );

  const alertMentions = resolveManagementAlertMentions(config);
  try {
    await logChannel.send({
      content: alertMentions.prefix ? alertMentions.prefix.trim() : undefined,
      embeds: [embed],
      components: [row],
      allowedMentions: alertMentions.allowedMentions,
    });
  } catch (err) {
    console.error('[WEB AUDIT LOG HATASI]:', err.message);
  }
}

module.exports = {
  sendWebAuditLog,
  resolveAuditLogChannel,
  resolveManagementRoleMentions,
  resolveManagementAlertMentions,
};
