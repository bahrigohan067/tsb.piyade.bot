'use strict';
/**
 * Yetkili kanallarını TEK yerden bulur (config.STAFF_CHANNELS). Kodda sabit kanal kimliği kullanılmaz.
 * cfg örneği: { MANAGEMENT_GUILD_ID: '...', STAFF_CHANNELS: { WARNING_PANEL: '...', ... } }
 */
async function getStaffChannel(client, cfg, key) {
  const id = cfg && cfg.STAFF_CHANNELS && cfg.STAFF_CHANNELS[key];
  if (!id) return null;
  try {
    return await client.channels.fetch(String(id));
  } catch (e) {
    return null; // kanal yok veya bot göremiyor
  }
}

/** Kanalın tam bağlantısı (başka sunucudan da tıklanabilir). */
function staffChannelUrl(cfg, key) {
  const id = cfg && cfg.STAFF_CHANNELS && cfg.STAFF_CHANNELS[key];
  return id ? `https://discord.com/channels/${cfg.MANAGEMENT_GUILD_ID}/${id}` : null;
}

/** Bir kanal kimliğinin yetkili kanallarından biri olup olmadığı (eski/yeni kimlik karşılaştırması için). */
function isStaffChannelId(cfg, channelId) {
  const map = (cfg && cfg.STAFF_CHANNELS) || {};
  return Object.values(map).includes(String(channelId));
}

module.exports = { getStaffChannel, staffChannelUrl, isStaffChannelId };
