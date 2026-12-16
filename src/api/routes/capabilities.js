/**
 * Yetenek Bildirimi Uç Noktası (GET /api/capabilities)
 *
 * Web sitesinin (site-service ve diğer aktörler) botun hangi özellikleri gerçekten
 * desteklediğini ve hangilerinin yapılandırma/hazırlık eksikliğinden kapalı olduğunu
 * tahmin yerine kesin bilgiyle okuyabilmesini sağlar.
 * - Önbellek başlığı: en çok 30 saniye.
 */

const express = require('express');
const { PermissionFlagsBits } = require('discord.js');
const router = express.Router();

const pkg = require('../../../package.json');
const config = require('../../../config');
const gamesConfig = require('../../../games.config');
const database = require('../../utils/database');
const { getStaffChannel } = require('../../utils/staffChannels');
const robloxService = require('../../services/roblox');
const { economyService } = require('../../economy');
const { marketService } = require('../../economy/market');
const { gamesService } = require('../../economy/games');

/**
 * Verilen Express isteğinin canlı client/guild/config bağlamına göre etkin özellikleri
 * ve kapalı olanların nedenlerini (disabledReasons) hesaplar.
 */
async function evaluateCapabilities({
  client,
  guild,
  cfg = config,
  db = database,
  games = gamesConfig,
  roblox = robloxService,
  economy = economyService,
  market = marketService,
  chanceGames = gamesService,
} = {}) {
  const features = [];
  const disabledReasons = {};

  // 1. games
  const enabledGames = typeof games?.getEnabledGames === 'function' ? games.getEnabledGames() : [];
  if (Array.isArray(enabledGames) && enabledGames.length > 0) {
    features.push('games');
  } else {
    disabledReasons.games = 'NO_ENABLED_GAMES';
  }

  // 2. roblox-lookup
  if (typeof roblox?.resolveUser === 'function') {
    features.push('roblox-lookup');
  } else {
    disabledReasons['roblox-lookup'] = 'ROBLOX_SERVICE_UNAVAILABLE';
  }

  // 3. roblox-avatars
  if (typeof roblox?.getAvatarHeadshots === 'function') {
    features.push('roblox-avatars');
  } else {
    disabledReasons['roblox-avatars'] = 'ROBLOX_AVATARS_UNAVAILABLE';
  }

  // 4. roblox-site-claims
  if (db && db.lastSaveOk !== false && typeof db.claimSiteRobloxId === 'function') {
    features.push('roblox-site-claims');
  } else {
    disabledReasons['roblox-site-claims'] = 'DATABASE_UNAVAILABLE';
  }

  // 5. directory
  const clientReady = !client || typeof client.isReady !== 'function' || Boolean(client.isReady());
  if (guild && clientReady) {
    features.push('directory');
  } else {
    disabledReasons.directory = guild ? 'BOT_NOT_READY' : 'GUILD_UNAVAILABLE';
  }

  // 6. site-applications (yönetim/yetkili kanal varlığı, izin ve DB yazılabilirliği denetimi)
  const staffChannelId = cfg?.STAFF_CHANNELS?.REGISTRATION_APPLICATIONS
    ? String(cfg.STAFF_CHANNELS.REGISTRATION_APPLICATIONS).trim()
    : '';
  if (!staffChannelId) {
    disabledReasons['site-applications'] = 'STAFF_CHANNEL_NOT_CONFIGURED';
  } else if (db && db.lastSaveOk === false) {
    disabledReasons['site-applications'] = 'DATABASE_UNAVAILABLE';
  } else if (!guild || !clientReady) {
    disabledReasons['site-applications'] = guild ? 'BOT_NOT_READY' : 'GUILD_UNAVAILABLE';
  } else {
    let staffChannel = client ? await getStaffChannel(client, cfg, 'REGISTRATION_APPLICATIONS') : null;
    if (!staffChannel && guild) {
      staffChannel = guild.channels?.cache?.get?.(staffChannelId) || null;
      if (!staffChannel && typeof guild.channels?.fetch === 'function') {
        staffChannel = await guild.channels.fetch(staffChannelId).catch(() => null);
      }
    }

    if (!staffChannel || typeof staffChannel.send !== 'function') {
      disabledReasons['site-applications'] = 'STAFF_CHANNEL_NOT_FOUND';
    } else {
      const botMember = staffChannel.guild?.members?.me || guild.members?.me || null;
      const perms =
        botMember && typeof staffChannel.permissionsFor === 'function'
          ? staffChannel.permissionsFor(botMember)
          : null;

      const missingPerm =
        perms &&
        typeof perms.has === 'function' &&
        (!perms.has(PermissionFlagsBits.ViewChannel) ||
          !perms.has(PermissionFlagsBits.SendMessages) ||
          !perms.has(PermissionFlagsBits.EmbedLinks));

      if (missingPerm) {
        disabledReasons['site-applications'] = 'STAFF_CHANNEL_NO_PERMISSION';
      } else {
        features.push('site-applications');
      }
    }
  }

  // 7. economy-core (Pi_COİN çekirdek ekonomi sağlık denetimi)
  if (economy && economy.store) {
    if (economy.store.writeLocked) {
      disabledReasons['economy-core'] = 'ECONOMY_WRITE_LOCKED';
    } else {
      features.push('economy-core');
    }
  } else {
    disabledReasons['economy-core'] = 'ECONOMY_UNAVAILABLE';
  }

  // 8. economy-market (Pi_COİN kurgusal borsa sağlık denetimi)
  if (market && market.engine && economy && !economy.store?.writeLocked) {
    if (market.engine.paused) {
      disabledReasons['economy-market'] = 'MARKET_PAUSED';
    } else {
      features.push('economy-market');
    }
  } else {
    disabledReasons['economy-market'] = 'MARKET_UNAVAILABLE';
  }

  // 9. economy-games (Pi_COİN 8 şans oyunu sağlık denetimi)
  if (chanceGames && economy && !economy.store?.writeLocked) {
    features.push('economy-games');
  } else {
    disabledReasons['economy-games'] = 'GAMES_UNAVAILABLE';
  }

  return {
    version: String(pkg?.version || '1.0.0'),
    features,
    disabledReasons,
    time: Date.now(),
  };
}

/**
 * GET /api/capabilities
 */
router.get('/', async (req, res) => {
  try {
    const payload = await evaluateCapabilities({
      client: req.client,
      guild: req.guild,
    });
    res.setHeader('Cache-Control', 'private, max-age=30');
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({
      error: 'Yetenek bilgileri hesaplanırken hata oluştu.',
      code: 'INTERNAL_ERROR',
    });
  }
});

module.exports = router;
module.exports.evaluateCapabilities = evaluateCapabilities;
