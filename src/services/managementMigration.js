/**
 * Yönetim Sunucusu Açılış Taşıma Servisi (src/services/managementMigration.js)
 *
 * - Eski ana sunucu yetkili kanalında kalmış bekleyen ("pending") Discord kayıt kartlarını
 *   ve Site (Google ile Giriş) başvuru kartlarını yönetim sunucusundaki yeni kanala taşır.
 * - Karara bağlanmış (onaylı/reddedilmiş/geri çekilmiş/süresi dolmuş) hiçbir karta DOKUNMAZ.
 * - İlk taşımadan önce veritabanı dosyasının `<dbPath>.bak-yonetim-tasima` yedeğini tek seferlik alır.
 * - Tamamen idempotenttir: taşınmış kartın yeni `staffChannelId`/`cardChannelId` değeri hedef kanala
 *   eşit olduğu için sonraki açılışlarda aynı kartı tekrar göndermez.
 */

const fs = require('fs');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = require('discord.js');
const config = require('../../config');
const database = require('../utils/database');
const { parseGenderInput } = require('../utils/i18n');
const { getMainGuild, channelUrl } = require('../utils/crossGuild');
const { getStaffChannel } = require('../utils/staffChannels');
const { buildStaffApprovalEmbed } = require('./registrationService');
const {
  buildSiteApplicationEmbed,
  buildSiteApplicationButtons,
} = require('./siteApplicationService');

/**
 * Eski kanaldaki mesajı en iyi çabayla siler; eski kanal/mesaj yoksa sessizce yoksayar (K5).
 */
async function bestEffortDeleteOldCard(client, oldChannelId, oldMessageId, targetChannelId) {
  if (!oldChannelId || !oldMessageId) return false;
  if (String(oldChannelId) === String(targetChannelId)) return false;

  try {
    let ch = null;
    if (typeof client?.channels?.fetch === 'function') {
      ch = await client.channels.fetch(String(oldChannelId)).catch(() => null);
    }
    if (!ch && client?.channels?.cache?.get) {
      ch = client.channels.cache.get(String(oldChannelId)) || null;
    }
    if (!ch || !ch.messages || typeof ch.messages.fetch !== 'function') return false;

    const msg = await ch.messages.fetch(String(oldMessageId)).catch(() => null);
    if (msg && typeof msg.delete === 'function') {
      await msg.delete().catch(() => {});
      return true;
    }
  } catch {
    // Eski kanal veya mesaj silinmişse sorun çıkarmadan geç
  }
  return false;
}

/**
 * Discord aktif başvuruyu mevcut kart düzeniyle hedef kanala yeniden gönderir.
 */
async function resendDiscordPendingCard({ client, cfg, mainGuild, targetChannel, discordId, app }) {
  const guildForCard = mainGuild || { id: cfg.GUILD_ID, roles: { cache: new Map() } };

  let member = null;
  if (mainGuild?.members) {
    member =
      mainGuild.members.cache?.get?.(String(discordId)) ||
      (typeof mainGuild.members.fetch === 'function'
        ? await mainGuild.members.fetch(String(discordId)).catch(() => null)
        : null);
  }

  let user = member?.user || null;
  if (!user && typeof client?.users?.fetch === 'function') {
    user = await client.users.fetch(String(discordId)).catch(() => null);
  }
  if (!user) {
    user = {
      id: String(discordId),
      username: app.displayName || app.realName || String(discordId),
    };
  }

  const genderInfo = parseGenderInput(app.gender || 'E') || { isFemale: false, tr: 'Erkek' };
  const games = Array.isArray(app.games) ? app.games : [];
  const robloxUser = app.robloxId
    ? {
        id: String(app.robloxId),
        name: app.robloxUsername || String(app.robloxId),
        displayName: app.robloxDisplayName || app.robloxUsername || String(app.robloxId),
      }
    : null;
  const thread = app.threadId
    ? {
        id: String(app.threadId),
        url: channelUrl(guildForCard.id, String(app.threadId)),
      }
    : null;

  const staffEmbed = buildStaffApprovalEmbed({
    guild: guildForCard,
    member,
    user,
    displayName: app.displayName || app.realName || user.username,
    genderInfo,
    langCode: app.lang || 'tr',
    source: app.source || 'discord',
    games,
    robloxUser,
    duplicateGameNotices: [],
    thread,
  });

  const buttons = [
    new ButtonBuilder()
      .setCustomId(`btn_approve_${discordId}`)
      .setLabel('✅ ONAYLA')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`btn_reject_${discordId}`)
      .setLabel('✖️ REDDET')
      .setStyle(ButtonStyle.Danger),
  ];

  if (robloxUser && /^\d+$/.test(String(robloxUser.id))) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('🧱 Roblox Profili')
        .setStyle(ButtonStyle.Link)
        .setURL(`https://www.roblox.com/users/${robloxUser.id}/profile`)
    );
  }

  const alertRoles = Array.isArray(cfg.MANAGEMENT_PING?.ALERT_ROLE_IDS)
    ? cfg.MANAGEMENT_PING.ALERT_ROLE_IDS.map(String).filter(Boolean)
    : [];

  return targetChannel
    .send({
      content: alertRoles.length > 0 ? alertRoles.map((r) => `<@&${r}>`).join(' ') : undefined,
      embeds: [staffEmbed],
      components: [new ActionRowBuilder().addComponents(buttons)],
      allowedMentions: {
        parse: [],
        roles: alertRoles,
      },
    })
    .catch(() => null);
}

/**
 * Bekleyen ("pending") Discord ve Site başvuru kartlarını yönetim sunucusundaki
 * `STAFF_CHANNELS.REGISTRATION_APPLICATIONS` kanalına idempotent biçimde taşır.
 */
async function migratePendingCardsToManagement(client, options = {}) {
  const cfg = options.config || config;
  const db = options.db || database;
  const logger = options.logger || console;
  const dbPath =
    options.dbPath !== undefined
      ? options.dbPath
      : typeof db.getDbPath === 'function'
        ? db.getDbPath()
        : null;

  const targetChannelId = cfg.STAFF_CHANNELS?.REGISTRATION_APPLICATIONS
    ? String(cfg.STAFF_CHANNELS.REGISTRATION_APPLICATIONS).trim()
    : '';
  if (!targetChannelId) {
    return { ok: false, skipped: true, reason: 'NO_TARGET_CHANNEL', discordMigrated: 0, siteMigrated: 0 };
  }

  const targetChannel = await getStaffChannel(client, cfg, 'REGISTRATION_APPLICATIONS');
  if (!targetChannel || typeof targetChannel.send !== 'function') {
    return { ok: false, skipped: true, reason: 'CHANNEL_UNAVAILABLE', discordMigrated: 0, siteMigrated: 0 };
  }

  // Bot izin kontrolü: yazma veya embed izni yoksa eski kartlara dokunulmaz
  const botMember = targetChannel.guild?.members?.me || null;
  if (botMember && typeof targetChannel.permissionsFor === 'function') {
    const perms = targetChannel.permissionsFor(botMember);
    if (
      perms &&
      typeof perms.has === 'function' &&
      (!perms.has(PermissionFlagsBits.ViewChannel) ||
        !perms.has(PermissionFlagsBits.SendMessages) ||
        !perms.has(PermissionFlagsBits.EmbedLinks))
    ) {
      return { ok: false, skipped: true, reason: 'MISSING_PERMISSIONS', discordMigrated: 0, siteMigrated: 0 };
    }
  }

  // 1. Taşınması gereken bekleyen kayıtları topla (yalnızca henüz yeni kanala geçmemiş olanlar)
  const allActiveDiscord =
    typeof db.getAllActiveApplications === 'function'
      ? db.getAllActiveApplications()
      : Object.entries(db.data?.activeApplications || {}).map(([discordId, rec]) => ({ discordId, ...rec }));

  const pendingDiscord = allActiveDiscord.filter(
    (app) => app && app.discordId && String(app.staffChannelId || '') !== targetChannelId
  );

  const allSiteApps =
    typeof db.getAllSiteApplications === 'function'
      ? db.getAllSiteApplications()
      : Object.values(db.data?.siteApplications || {});

  const pendingSite = allSiteApps.filter(
    (app) => app && app.status === 'pending' && String(app.cardChannelId || '') !== targetChannelId
  );

  if (pendingDiscord.length === 0 && pendingSite.length === 0) {
    return { ok: true, skipped: false, discordMigrated: 0, siteMigrated: 0 };
  }

  // 2. İlk taşıma öncesi veritabanı dosyasının tek seferlik yedeğini al
  if (dbPath && fs.existsSync(dbPath)) {
    const bakPath = `${dbPath}.bak-yonetim-tasima`;
    if (!fs.existsSync(bakPath)) {
      fs.copyFileSync(dbPath, bakPath);
    }
  }

  const mainGuild =
    options.mainGuild ||
    (client?.guilds?.cache ? getMainGuild(client, cfg.GUILD_ID) : null);

  let discordMigrated = 0;
  let siteMigrated = 0;

  // 3. Bekleyen Discord başvurularını taşı
  for (const app of pendingDiscord) {
    const discordId = String(app.discordId);
    const oldChannelId = app.staffChannelId || null;
    const oldMessageId = app.staffMessageId || null;

    const sentMsg = await resendDiscordPendingCard({
      client,
      cfg,
      mainGuild,
      targetChannel,
      discordId,
      app,
    });
    if (!sentMsg || !sentMsg.id) continue;

    // Yeni kanal/mesaj kimliğini anında diske yaz
    db.setActiveApplication(discordId, {
      ...app,
      staffChannelId: String(targetChannel.id),
      staffMessageId: String(sentMsg.id),
    });

    await bestEffortDeleteOldCard(client, oldChannelId, oldMessageId, targetChannelId);
    discordMigrated += 1;
  }

  // 4. Bekleyen Site (Google) başvurularını taşı
  for (const app of pendingSite) {
    const oldChannelId = app.cardChannelId || null;
    const oldMessageId = app.cardMessageId || null;

    const sentMsg = await targetChannel
      .send({
        embeds: [buildSiteApplicationEmbed(app)],
        components: [buildSiteApplicationButtons(app)],
        allowedMentions: { parse: [] },
      })
      .catch(() => null);
    if (!sentMsg || !sentMsg.id) continue;

    // Yeni kanal/mesaj kimliğini anında diske yaz
    db.updateSiteApplication(
      app.id,
      {
        cardChannelId: String(targetChannel.id),
        cardMessageId: String(sentMsg.id),
      },
      { immediate: true }
    );

    await bestEffortDeleteOldCard(client, oldChannelId, oldMessageId, targetChannelId);
    siteMigrated += 1;
  }

  if (discordMigrated > 0 || siteMigrated > 0) {
    logger.log?.(`[YÖNETİM TAŞIMA] Taşınan bekleyen kart: Discord=${discordMigrated}, Site=${siteMigrated}`);
  }

  return {
    ok: true,
    skipped: false,
    discordMigrated,
    siteMigrated,
  };
}

module.exports = {
  migratePendingCardsToManagement,
};
