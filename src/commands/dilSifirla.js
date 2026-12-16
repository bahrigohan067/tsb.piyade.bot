const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const config = require('../../config');
const database = require('../utils/database');
const { findEnglishRoleInGuild } = require('../utils/i18n');
const { getMainGuild } = require('../utils/crossGuild');
const { resolveAuditLogChannel, resolveManagementAlertMentions } = require('../api/utils/auditLogger');

/**
 * Yalnızca Developer ve Yönetmenlik (WARNING_AUTHORITIES) veya Yönetici yetkisini kontrol eder.
 */
function hasLanguageResetAuthority(member) {
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.Administrator)) return true;
  const allowedRoles = config.ROLES.WARNING_AUTHORITIES || [];
  return allowedRoles.some((roleId) => member.roles?.cache?.has?.(roleId));
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('dil-sifirla')
    .setDescription('Bir kullanıcının kayıtlı dil tercihini ve English rolünü sıfırlar. (Yetkili)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addUserOption((option) =>
      option
        .setName('kullanici')
        .setDescription('Dil tercihi sıfırlanacak Discord kullanıcısı')
        .setRequired(true)
    ),

  hasLanguageResetAuthority,

  async execute(interaction) {
    // 1. Yetki Kontrolü
    if (!hasLanguageResetAuthority(interaction.member)) {
      return interaction.reply({
        content: '❌ Bu komutu yalnızca **Developer** ve **Yönetmenlik** yetkilileri kullanabilir.',
        ephemeral: true,
        allowedMentions: { parse: [] },
      });
    }

    const targetUser = interaction.options.getUser('kullanici', true);
    const prevInfo = database.getUserLangInfo(targetUser.id);
    const dbCleared = database.clearUserLang(targetUser.id);

    // 2. En iyi çabayla English rolünü kaldır
    let roleStatus = 'Üyede English rolü bulunmuyordu';
    let auditRoleStatus = 'Üyede English rolü bulunmuyordu';
    const guild =
      (interaction.client?.guilds?.cache && getMainGuild(interaction.client, config.GUILD_ID)) ||
      (interaction.guild && String(interaction.guild.id) === String(config.GUILD_ID) ? interaction.guild : null);
    if (guild && targetUser.id) {
      const targetMember = await guild.members?.fetch?.(targetUser.id).catch(() => null);
      const enRole = findEnglishRoleInGuild(guild);
      if (targetMember && enRole && targetMember.roles?.cache?.has?.(enRole.id)) {
        try {
          await targetMember.roles.remove(
            enRole.id,
            `Dil tercihi sıfırlandı (/dil-sifirla - Yetkili: ${interaction.user.tag})`
          );
          roleStatus = `<@&${enRole.id}> rolü kaldırıldı`;
          auditRoleStatus = `**${enRole.name || 'English'}** rolü kaldırıldı`;
        } catch (err) {
          roleStatus = `<@&${enRole.id}> rolü yetki nedeniyle kaldırılamadı (${err.message})`;
          auditRoleStatus = `**${enRole.name || 'English'}** rolü yetki nedeniyle kaldırılamadı (${err.message})`;
        }
      }
    }

    const prevText = prevInfo
      ? `\`${prevInfo.lang}\` (kaynak: \`${prevInfo.source}\`)`
      : '*Kayıtlı tercih yoktu*';

    // 3. Denetim logu (yönetim sunucusundaki AUDIT_LOG kanalına)
    const logChannel = await resolveAuditLogChannel(interaction.client, guild);
    if (logChannel && typeof logChannel.send === 'function') {
      const actorDisp = interaction.member?.displayName || interaction.user.globalName || interaction.user.username || interaction.user.id;
      const actorUname = interaction.user.username || interaction.user.tag || interaction.user.id;
      const targetUname = targetUser.username || targetUser.tag || targetUser.id;
      const targetDisp = targetUser.globalName || targetUname;
      const auditEmbed = new EmbedBuilder()
        .setTitle('🌐 Dil Tercihi Sıfırlandı (/dil-sifirla)')
        .setColor(config.COLORS.PRIMARY)
        .addFields(
          {
            name: '👮 Yetkili',
            value: `<@${interaction.user.id}> (${actorDisp} (@${actorUname}) • ${interaction.user.id})`,
            inline: true,
          },
          {
            name: '👤 Hedef Kullanıcı',
            value: `<@${targetUser.id}> (${targetDisp} (@${targetUname}) • ${targetUser.id})`,
            inline: true,
          },
          { name: '📄 Önceki Kayıt', value: prevText, inline: true },
          { name: '🎭 Rol Durumu', value: auditRoleStatus, inline: false }
        )
        .setFooter({ text: `${config.BRAND_NAME} • Dil Yönetimi` })
        .setTimestamp();

      const alertMentions = resolveManagementAlertMentions(config);
      await logChannel
        .send({
          content: alertMentions.prefix ? alertMentions.prefix.trim() : undefined,
          embeds: [auditEmbed],
          allowedMentions: alertMentions.allowedMentions,
        })
        .catch(() => {});
    }

    return interaction.reply({
      content:
        `✅ <@${targetUser.id}> kullanıcısının dil tercihi sıfırlandı.\n` +
        `• **Veritabanı:** ${dbCleared ? `Silindi (önceki: ${prevText})` : 'Kayıt bulunmuyordu'}\n` +
        `• **Rol:** ${roleStatus}`,
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  },
};
