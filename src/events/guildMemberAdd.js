const { Events } = require('discord.js');
const config = require('../../config');
const { resolveAuditLogChannel, resolveManagementAlertMentions } = require('../api/utils/auditLogger');

const ROLE_ALERT_INTERVAL_MS = 60 * 60 * 1000; // Saatte en çok 1 kez log/uyarı
const lastAlertAt = new Map();

function canEmitHourlyAlert(key, now = Date.now()) {
  const prev = lastAlertAt.get(key) || 0;
  if (now - prev < ROLE_ALERT_INTERVAL_MS) return false;
  lastAlertAt.set(key, now);
  return true;
}

function _resetRoleAlertStateForTests() {
  lastAlertAt.clear();
}

/**
 * Rolü önce kimliğiyle, bulunamazsa adı ("Kayıtsız", Türkçe/küçük-büyük harf duyarsız) ile arar.
 */
function resolveRoleByIdOrName(guild, id, name) {
  const byId = guild.roles.cache.get(String(id));
  if (byId) return { role: byId, changed: false };
  const norm = (s) => String(s || '').trim().toLocaleLowerCase('tr-TR');
  const byName = guild.roles.cache.find((r) => norm(r.name) === norm(name));
  return byName ? { role: byName, changed: true } : { role: null, changed: false };
}

/**
 * Rol bulunamadığında yönetim sunucusundaki AUDIT_LOG kanalına uyarı gönderir.
 */
async function sendMissingRoleChannelNotice(guild, text) {
  const ch = await resolveAuditLogChannel(guild?.client, guild, { warnIfMissing: false });
  if (!ch || typeof ch.send !== 'function') return;
  const alertMentions = resolveManagementAlertMentions(config);
  await ch
    .send({
      content: `${alertMentions.prefix}${text}`,
      allowedMentions: alertMentions.allowedMentions,
    })
    .catch(() => {});
}

module.exports = {
  name: Events.GuildMemberAdd,
  resolveRoleByIdOrName,
  _resetRoleAlertStateForTests,
  async execute(member) {
    try {
      // Yalnızca ana sunucuya yeni katılan üyelere Kayıtsız rolü ver (partner/yönetim sunucularına karışma)
      if (config.GUILD_ID && member?.guild?.id && String(member.guild.id) !== String(config.GUILD_ID)) {
        return;
      }

      const unregisteredRoleId = config.ROLES.UNREGISTERED;
      if (!unregisteredRoleId || !member?.guild?.roles?.cache) return;

      let res = resolveRoleByIdOrName(member.guild, unregisteredRoleId, 'Kayıtsız');
      if (!res.role && typeof member.guild.roles.fetch === 'function') {
        await member.guild.roles.fetch().catch(() => {});
        res = resolveRoleByIdOrName(member.guild, unregisteredRoleId, 'Kayıtsız');
      }

      if (res.role) {
        if (res.changed && canEmitHourlyAlert(`changed:${unregisteredRoleId}`)) {
          console.warn(
            `[OTOMATİK ROL] 'Kayıtsız' rolünün kimliği değişmiş: eski ${unregisteredRoleId} yeni ${res.role.id}. config.js içindeki kimliği güncelle.`
          );
        }
        await member.roles.add(res.role, 'Yeni üye - Otomatik Kayıtsız rolü verildi.');
        console.log(`[OTOMATİK ROL] ${member.user.tag} kullanıcısına Kayıtsız rolü verildi.`);
      } else if (canEmitHourlyAlert(`missing:${unregisteredRoleId}`)) {
        const msg = `[OTOMATİK ROL] Kayıtsız rolü (${unregisteredRoleId}) sunucuda ve ad aramasında bulunamadı (rol otomatik oluşturulmadı).`;
        console.error(msg);
        await sendMissingRoleChannelNotice(member.guild, `⚠️ ${msg}`);
      }
    } catch (err) {
      console.error(`[OTOMATİK ROL] Rol verilirken hata (${member?.user?.tag || 'üye'}):`, err.message);
    }
  },
};
