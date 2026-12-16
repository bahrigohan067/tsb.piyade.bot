'use strict';
/** Ana sunucudaki üye ve rol işlemleri için yardımcılar (yönetim sunucusundan gelen tıklamalar için). */
function getMainGuild(client, mainGuildId) {
  return client.guilds.cache.get(String(mainGuildId)) || null;
}

/** Üyeyi ANA sunucudan getirir; ana sunucuda değilse null döner (hata fırlatmaz). */
async function getMainMember(client, mainGuildId, userId) {
  const guild = getMainGuild(client, mainGuildId);
  if (!guild) return null;
  try {
    return await guild.members.fetch(String(userId));
  } catch (e) {
    return null; // 10007 Unknown Member vb.
  }
}

/** Kullanıcının ANA sunucudaki rollerinden en az biri verilen listede mi? */
async function userHasAnyMainRole(client, mainGuildId, userId, roleIds) {
  const m = await getMainMember(client, mainGuildId, userId);
  if (!m) return false;
  return (roleIds || []).some((id) => m.roles.cache.has(String(id)));
}

const channelUrl = (guildId, channelId) => `https://discord.com/channels/${guildId}/${channelId}`;
const messageUrl = (guildId, channelId, messageId) => `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

module.exports = { getMainGuild, getMainMember, userHasAnyMainRole, channelUrl, messageUrl };
