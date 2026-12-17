const { Events } = require('discord.js');
const globalChat = require('../../globalchat');

module.exports = {
  name: Events.GuildCreate,
  async execute(guild) {
    // Yeni bir sunucuya katılınca Global Chat kanalı ve webhook hazırlığını başlat
    await globalChat.onGuildCreate(guild, guild.client);
  },
};
