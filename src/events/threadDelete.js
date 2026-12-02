const { Events } = require('discord.js');
const aiManager = require('../ai/aiManager');

// Kayıtlı Piyade AI gizli alt başlığı elle silindiğinde kayıt defterini anında temizler
module.exports = {
  name: Events.ThreadDelete,
  execute(thread) {
    aiManager.handleThreadDelete(thread).catch(() => {});
  },
};
