const { Events } = require('discord.js');
const privateRoomManager = require('../utils/privateRoomManager');

// Özel oda kanalı elle silindiğinde veritabanı kaydını ve bekleyen istekleri anında temizler
module.exports = {
  name: Events.ChannelDelete,
  execute(channel) {
    privateRoomManager.handleChannelDelete(channel).catch(() => {});
  },
};
