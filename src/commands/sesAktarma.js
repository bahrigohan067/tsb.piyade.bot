/**
 * Yalnızca Developer Rolüne Özel /ses-aktarma (/voice-transfer) Slash Komutu
 *
 * - Oyuna göre otomatik ses aktarmayı ve oyun bitişinde Salon 1'e otomatik dönüşü
 *   TÜM üyeler için tek anahtarla açar, kapatır veya mevcut durumunu gösterir.
 * - Durum veritabanında activityMeta.globalTransfer içinde kalıcı olarak saklanır (varsayılan açık).
 * - Kapatıldığında bekleyen tüm geri sayımlar iptal edilir (hak tüketilmez), Salon 1 kanal adı
 *   "Kapalı 🔴" olarak eşitlenir ve komut kanalına etiketsiz tek satır duyuru gönderilir.
 * - Açıldığında sürpriz taşıma olmaz (sesteki üyelerin mevcut oturum hakları tüketilmiş sayılır),
 *   Salon 1 kanal adı "Aktif 🟢" olarak eşitlenir ve komut kanalına tek satır duyuru gönderilir.
 * - Roller (aktiflik rolleri), oyun süresi, /oyun manuel rolleri ve aylık ses süresi NORMAL çalışır.
 */

const { SlashCommandBuilder, MessageFlags } = require('discord.js');

const config = require('../../config');
const activityConfig = require('../../activity.config');
const activityTracker = require('../utils/activityTracker');
const { resolveLang } = require('../utils/i18n');
const { neutralizeMentions, sanitizeTextInput } = require('../utils/inputSanitizer');
const { channelUrl, getMainGuild, userHasAnyMainRole } = require('../utils/crossGuild');
const { resolveAuditLogChannel, resolveManagementAlertMentions } = require('../api/utils/auditLogger');

/**
 * Kullanıcının YALNIZCA Developer rolüne (config.ROLES.DEVELOPER) sahip olup olmadığını doğrular.
 * Yönetmenlik, Kurucu, Community Official veya Administrator izni tek başına yeterli değildir.
 */
function hasSesAktarmaAuthority(member) {
  const devRoleId = config.ROLES?.DEVELOPER;
  if (!devRoleId) return false;
  const roleCache = member?.roles?.cache;
  if (!roleCache || typeof roleCache.has !== 'function') return false;
  return Boolean(roleCache.has(devRoleId));
}

/**
 * K2: /ses-aktarma yetkisini ANA sunucudaki Developer rolüyle doğrular.
 */
async function hasMainSesAktarmaAuthority(interaction) {
  const devRoleId = config.ROLES?.DEVELOPER;
  if (!devRoleId) return false;
  const clientObj = interaction?.client || interaction?.guild?.client || null;
  if (clientObj?.guilds?.cache) {
    const uid = interaction?.user?.id || interaction?.member?.id;
    if (!uid) return false;
    return userHasAnyMainRole(clientObj, config.GUILD_ID, uid, [devRoleId]);
  }
  if (interaction?.guild && String(interaction.guild.id) === String(config.MANAGEMENT_GUILD_ID)) {
    return false;
  }
  return hasSesAktarmaAuthority(interaction?.member);
}

/**
 * Kullanıcı veya üye nesnesinden etiketsiz düz ad üretir.
 */
function getPlainActorName(member, user, fallbackId = null) {
  const raw =
    member?.displayName ||
    user?.globalName ||
    user?.tag ||
    user?.username ||
    member?.user?.tag ||
    member?.user?.username ||
    (fallbackId ? `ID:${fallbackId}` : 'Bilinmiyor');
  return neutralizeMentions(sanitizeTextInput(String(raw))) || 'Bilinmiyor';
}

/**
 * Durum değiştiğinde COMMAND_CHANNEL_ID kanalına gönderilecek tek satırlık, etiketsiz TR/EN duyuru metnini üretir.
 */
function buildGlobalTransferAnnouncement(enabled) {
  if (enabled) {
    return (
      '🔔 Oyuna göre otomatik ses aktarma yöneticiler tarafından açıldı. • ' +
      'Game-based automatic voice transfer has been turned on by administrators.'
    );
  }
  return (
    '🔕 Oyuna göre otomatik ses aktarma yöneticiler tarafından kapatıldı. • ' +
    'Game-based automatic voice transfer has been turned off by administrators.'
  );
}

/**
 * /ses-aktarma yürütücüsü (testlerde özel tracker enjekte edebilmek için dışa aktarılır).
 */
async function executeSesAktarma(interaction, { tracker = activityTracker } = {}) {
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  // 1. Sadece sunucu içinde çalışır
  if (!interaction.guild) {
    return interaction.reply({
      content: isEn
        ? '❌ This command can only be used inside a server.'
        : '❌ Bu komut yalnızca sunucu içinde kullanılabilir.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 2. Yetki kontrolü: YALNIZCA ANA sunucudaki Developer rolü (K2)
  if (!(await hasMainSesAktarmaAuthority(interaction))) {
    return interaction.reply({
      content: isEn
        ? '❌ Only Developers on the main server can use this command.'
        : '❌ Bu komutu sadece Developer kullanabilir. (Ana sunucuda Developer rolüne sahip olmalısın.)',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const choice =
    interaction.options.getString('durum') || interaction.options.getString('status') || 'show';

  // 3. "Göster / Show" seçeneği
  if (choice === 'show') {
    const state = tracker.getGlobalTransferState();
    const pendingCount = tracker.activeCountdowns?.size || 0;
    const statusText = state.enabled
      ? isEn
        ? '✅ **On (Active)**'
        : '✅ **Açık (Aktif)**'
      : isEn
        ? '⏸️ **Off (Paused)**'
        : '⏸️ **Kapalı (Duraklatıldı)**';

    let updatedByLabel;
    if (state.updatedBy) {
      const prevMember = interaction.guild.members?.cache?.get?.(String(state.updatedBy)) || null;
      updatedByLabel = getPlainActorName(prevMember, prevMember?.user || null, state.updatedBy);
    } else {
      updatedByLabel = isEn ? 'Default (not changed yet)' : 'Varsayılan (henüz değiştirilmedi)';
    }

    const updatedAtText = state.updatedAt
      ? `<t:${Math.floor(state.updatedAt / 1000)}:R>`
      : isEn
        ? '-'
        : '-';

    const content = isEn
      ? `🔊 **Game-Based Auto Voice Transfer Status**\n` +
        `• **Current State:** ${statusText}\n` +
        `• **Last Updated By:** ${updatedByLabel}\n` +
        `• **Last Updated:** ${updatedAtText}\n` +
        `• **Pending Countdowns:** \`${pendingCount}\``
      : `🔊 **Oyuna Göre Otomatik Ses Aktarma Durumu**\n` +
        `• **Mevcut Durum:** ${statusText}\n` +
        `• **Son Değiştiren:** ${updatedByLabel}\n` +
        `• **Değişiklik Zamanı:** ${updatedAtText}\n` +
        `• **Bekleyen Geri Sayım:** \`${pendingCount}\``;

    return interaction.reply({
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 4. "Aç / On" veya "Kapat / Off" (K1: hedef sunucu daima ana sunucu)
  const mainGuild =
    (interaction.client?.guilds?.cache && getMainGuild(interaction.client, config.GUILD_ID)) ||
    (interaction.guild && String(interaction.guild.id) === String(config.GUILD_ID) ? interaction.guild : null);
  const targetEnabled = choice === 'on';
  const result = await tracker.setGlobalTransferEnabled(targetEnabled, {
    updatedBy: interaction.user.id,
    guild: mainGuild,
  });

  // Aynı durum tekrar seçildiyse komut kanalına duyuru ATMA
  if (!result.changed) {
    const alreadyText = targetEnabled
      ? isEn
        ? 'ℹ️ Game-based automatic voice transfer is already **on**.'
        : 'ℹ️ Oyuna göre otomatik ses aktarma zaten **açık**.'
      : isEn
        ? 'ℹ️ Game-based automatic voice transfer is already **off**.'
        : 'ℹ️ Oyuna göre otomatik ses aktarma zaten **kapalı**.';

    return interaction.reply({
      content: alreadyText,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // Durum DEĞİŞTİ: ana sunucudaki COMMAND_CHANNEL_ID kanalına kimseyi etiketlemeyen kısa, herkese açık tek satır mesaj gönder
  const cmdChannelId = tracker.config?.COMMAND_CHANNEL_ID || activityConfig.COMMAND_CHANNEL_ID;
  const cmdChannel = cmdChannelId ? mainGuild?.channels?.cache?.get?.(cmdChannelId) || null : null;
  if (cmdChannel && typeof cmdChannel.send === 'function') {
    await cmdChannel
      .send({
        content: buildGlobalTransferAnnouncement(targetEnabled),
        allowedMentions: { parse: [] },
      })
      .catch(() => {});
  }

  const actorPlainName = getPlainActorName(interaction.member, interaction.user, interaction.user.id);
  const unixSec = Math.floor((result.state?.updatedAt || Date.now()) / 1000);

  // Yönetim denetim kanalına ses-aktarma değişiklik kaydı (bulunamazsa ana akışı durdurmaz)
  const auditChannel = await resolveAuditLogChannel(interaction.client, interaction.guild, { warnIfMissing: false });
  if (auditChannel && typeof auditChannel.send === 'function') {
    const uname = interaction.user.username || interaction.user.tag || interaction.user.id;
    const chLink = interaction.channelId
      ? channelUrl(interaction.guildId || config.GUILD_ID, interaction.channelId)
      : '`Bilinmiyor`';
    const alertMentions = resolveManagementAlertMentions(config);
    await auditChannel
      .send({
        content:
          `${alertMentions.prefix}🔊 **Ses Aktarma Durumu Değiştirildi (\`/ses-aktarma\`):** ` +
          `${targetEnabled ? '✅ Açıldı' : '⏸️ Kapatıldı'} • **Yetkili:** <@${interaction.user.id}> (${actorPlainName} (@${uname}) • ${interaction.user.id}) • **Kanal:** ${chLink}`,
        allowedMentions: alertMentions.allowedMentions,
      })
      .catch(() => {});
  }
  const newStatusLabel = targetEnabled
    ? isEn
      ? '✅ On'
      : '✅ Açık'
    : isEn
      ? '⏸️ Off'
      : '⏸️ Kapalı';

  const syncWarn =
    result.nameSyncResult && !result.nameSyncResult.ok && !result.nameSyncResult.skipped
      ? isEn
        ? `\n⚠️ *Lounge 1 name sync note: ${result.nameSyncResult.reason}*`
        : `\n⚠️ *Salon 1 ad eşitleme notu: ${result.nameSyncResult.reason}*`
      : '';

  const replyContent = isEn
    ? `🔊 **Game-based automatic voice transfer updated.**\n` +
      `• **New State:** ${newStatusLabel}\n` +
      `• **Updated By:** ${actorPlainName}\n` +
      `• **Time:** <t:${unixSec}:R>\n` +
      `• **Cancelled Pending Countdowns:** \`${result.cancelledCount}\`${syncWarn}`
    : `🔊 **Oyuna göre otomatik ses aktarma güncellendi.**\n` +
      `• **Yeni Durum:** ${newStatusLabel}\n` +
      `• **Değiştiren:** ${actorPlainName}\n` +
      `• **Zaman:** <t:${unixSec}:R>\n` +
      `• **İptal Edilen Geri Sayım:** \`${result.cancelledCount}\`${syncWarn}`;

  return interaction.reply({
    content: replyContent,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

module.exports = {
  hasSesAktarmaAuthority,
  buildGlobalTransferAnnouncement,
  executeSesAktarma,

  data: new SlashCommandBuilder()
    .setName('ses-aktarma')
    .setNameLocalizations({
      'en-US': 'voice-transfer',
      'en-GB': 'voice-transfer',
    })
    .setDescription('Oyuna göre otomatik ses aktarmayı aç/kapat (sadece Developer) 🔊')
    .setDescriptionLocalizations({
      'en-US': 'Turn game-based auto voice transfer on/off (Developer only) 🔊',
      'en-GB': 'Turn game-based auto voice transfer on/off (Developer only) 🔊',
    })
    .setDMPermission(false)
    .addStringOption((option) =>
      option
        .setName('durum')
        .setNameLocalizations({
          'en-US': 'status',
          'en-GB': 'status',
        })
        .setDescription('Otomatik ses aktarma durumu')
        .setDescriptionLocalizations({
          'en-US': 'Auto voice transfer state',
          'en-GB': 'Auto voice transfer state',
        })
        .setRequired(true)
        .addChoices(
          { name: 'Aç / On', value: 'on' },
          { name: 'Kapat / Off', value: 'off' },
          { name: 'Göster / Show', value: 'show' }
        )
    ),

  async execute(interaction) {
    return executeSesAktarma(interaction);
  },
};
