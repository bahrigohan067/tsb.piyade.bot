const { Events } = require('discord.js');
const config = require('../../config');
const activityTracker = require('../utils/activityTracker');
const privateRoomManager = require('../utils/privateRoomManager');
const aiManager = require('../ai/aiManager');
const { economyService } = require('../economy');
const statsRoutes = require('../api/routes/stats');
const directoryRoutes = require('../api/routes/directory');

module.exports = {
  name: Events.GuildMemberRemove,
  execute(member) {
    // Yalnızca ana sunucudan ayrılma olayında Piyade verilerini temizle (partner sunucudan çıkınca hesap silinmez)
    if (config.GUILD_ID && member?.guild?.id && String(member.guild.id) !== String(config.GUILD_ID)) {
      return;
    }
    const memberId = member?.id || member?.user?.id || null;
    activityTracker.handleMemberRemove(member);
    privateRoomManager.handleMemberRemove(member).catch(() => {});
    aiManager.handleMemberRemove(member).catch(() => {});
    economyService.handleMemberRemove(member).catch(() => {});
    if (typeof statsRoutes.clearMemberLookupCache === 'function') {
      statsRoutes.clearMemberLookupCache(memberId);
    }
    if (typeof statsRoutes.clearSummaryCache === 'function') {
      statsRoutes.clearSummaryCache();
    }
    if (typeof statsRoutes.clearTopGamesCache === 'function') {
      statsRoutes.clearTopGamesCache();
    }
    if (typeof directoryRoutes.clearDirectoryMemberCache === 'function') {
      directoryRoutes.clearDirectoryMemberCache(memberId);
    }
  },
};
