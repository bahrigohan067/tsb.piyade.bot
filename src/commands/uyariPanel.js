const { SlashCommandBuilder } = require('discord.js');
const {
  isDeveloper,
  upsertWarningPanelMessage,
} = require('../utils/warningManager');
const {
  getMainGuild,
  userHasAnyMainRole,
  channelUrl,
} = require('../utils/crossGuild');
const config = require('../../config');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('uyari-panel')
    .setDescription('Yönetim sunucusundaki Uyarı Panelini kurar/günceller ve uyarı rollerini hazırlar. (Sadece Developer)'),

  async execute(interaction) {
    // K2: Developer yetkisini her zaman ana sunucudaki roller üzerinden doğrula
    const mainGuild = getMainGuild(interaction.client, config.GUILD_ID);
    const hasDevPerm = mainGuild
      ? await userHasAnyMainRole(interaction.client, config.GUILD_ID, interaction.user.id, [config.ROLES.DEVELOPER])
      : String(interaction.guildId || '') === String(config.GUILD_ID) && isDeveloper(interaction.member);

    if (!hasDevPerm) {
      return interaction.reply({
        content: '❌ Bu işlem için ana sunucuda yetkili (Developer) rolüne sahip olmalısın.',
        ephemeral: true,
      });
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      const res = await upsertWarningPanelMessage(interaction.client, mainGuild || interaction.guild);
      if (!res.ok) {
        return interaction.editReply({
          content: '❌ Yönetim sunucusundaki Uyarı Paneli kanalı bulunamadı veya erişilemiyor!',
        });
      }

      const panelLink = channelUrl(config.MANAGEMENT_GUILD_ID, res.channel.id);
      const statusText =
        res.action === 'updated'
          ? 'mevcut mesaj düzenlenerek güncellendi (ikinci kopya açılmadı)'
          : 'kuruldu';

      return interaction.editReply({
        content:
          `✅ **Sunucu Uyarı Paneli** ${panelLink} kanalında ${statusText}!\n` +
          `🛡️ Katılımcı (\`Uyarı 1-5\`, \`Yasaklı\`) ve Yetkili (\`Yetkili Uyarı 1-3\`) kademe rolleri ana sunucuda otomatik olarak hazırlandı.`,
      });
    } catch (err) {
      console.error('[UYARI PANELİ KURULUM HATASI]:', err);
      return interaction.editReply({
        content: `❌ Panel kurulurken bir hata oluştu: ${err.message}`,
      });
    }
  },
};
