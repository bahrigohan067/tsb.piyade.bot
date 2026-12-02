/**
 * /ai Slash Komutu — YALNIZCA Developer Rolü
 *
 * Alt komutlar:
 * - durum: Piyade AI durumu, görsel durumu, modeller, anahtar kaynağı (değer YOK), günlük kimliksiz sayaçlar, thread/KB özeti ve uyarılar
 * - ac / kapat: Genel Piyade AI anahtarı (giriş mesajını günceller)
 * - gorsel <ac|kapat>: Görsel üretimi aç/kapat
 * - yasakla <kullanici> <sure>: 1 saat / 24 saat / 7 gün / süresiz AI yasağı
 * - yasagi-kaldir <kullanici>: AI yasağını kaldırır
 * - bilgi-yenile: knowledge/ klasörünü yeniden başlatma olmadan belleğe yeniden yükler
 */

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const config = require('../../config');
const database = require('../utils/database');
const { resolveLang } = require('../utils/i18n');
const aiManager = require('../ai/aiManager');

const BAN_DURATIONS_MS = Object.freeze({
  '1h': { ms: 60 * 60 * 1000, tr: '1 saat', en: '1 hour' },
  '24h': { ms: 24 * 60 * 60 * 1000, tr: '24 saat', en: '24 hours' },
  '7d': { ms: 7 * 24 * 60 * 60 * 1000, tr: '7 gün', en: '7 days' },
  perm: { ms: null, tr: 'Süresiz', en: 'Permanent' },
});

/**
 * Sıkı Developer rolü doğrulaması (Yönetici veya Kurucu izni tek başına YETMEZ).
 */
function isStrictDeveloper(interaction) {
  const devRoleId = config.ROLES?.DEVELOPER ? String(config.ROLES.DEVELOPER) : null;
  if (!devRoleId) return false;
  return Boolean(interaction?.member?.roles?.cache?.has?.(devRoleId));
}

/**
 * Yasaklama veya kapatma eylemleri için mevcut yetkili log kanalına içeriksiz kısa tek satır yazar.
 */
async function logStaffActionWithoutContent(guild, text) {
  if (!guild || !text) return;
  const logChId = config.CHANNELS?.WEB_AUDIT_LOG || config.CHANNELS?.REGISTRATION_EDIT_LOG || null;
  if (!logChId) return;
  const ch = guild.channels?.cache?.get?.(String(logChId)) || null;
  if (!ch || typeof ch.send !== 'function') return;
  await ch
    .send({
      content: text,
      allowedMentions: { parse: [] },
    })
    .catch(() => {});
}

const data = new SlashCommandBuilder()
  .setName('ai')
  .setNameLocalization('en-US', 'ai')
  .setDescription('Piyade AI yönetim komutları (yalnızca Developer)')
  .setDescriptionLocalization('en-US', 'Piyade AI administration commands (Developer only)')
  .addSubcommand((sub) =>
    sub
      .setName('durum')
      .setNameLocalization('en-US', 'status')
      .setDescription('Piyade AI sistem durumu, modeller, sayaçlar ve uyarılar')
      .setDescriptionLocalization('en-US', 'Show Piyade AI status, models, counters, and warnings')
  )
  .addSubcommand((sub) =>
    sub
      .setName('ac')
      .setNameLocalization('en-US', 'enable')
      .setDescription('Piyade AI sistemini açar')
      .setDescriptionLocalization('en-US', 'Enable Piyade AI')
  )
  .addSubcommand((sub) =>
    sub
      .setName('kapat')
      .setNameLocalization('en-US', 'disable')
      .setDescription('Piyade AI sistemini kapatır')
      .setDescriptionLocalization('en-US', 'Disable Piyade AI')
  )
  .addSubcommand((sub) =>
    sub
      .setName('gorsel')
      .setNameLocalization('en-US', 'image')
      .setDescription('Piyade AI görsel üretimini açar veya kapatır')
      .setDescriptionLocalization('en-US', 'Enable or disable Piyade AI image generation')
      .addStringOption((opt) =>
        opt
          .setName('durum')
          .setNameLocalization('en-US', 'state')
          .setDescription('Aç veya kapat')
          .setDescriptionLocalization('en-US', 'Enable or disable')
          .setRequired(true)
          .addChoices(
            { name: 'Aç / Enable', value: 'ac' },
            { name: 'Kapat / Disable', value: 'kapat' }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('yasakla')
      .setNameLocalization('en-US', 'ban')
      .setDescription('Bir üyenin Piyade AI erişimini geçici veya süresiz kısıtlar')
      .setDescriptionLocalization('en-US', 'Restrict a member from using Piyade AI')
      .addUserOption((opt) =>
        opt
          .setName('kullanici')
          .setNameLocalization('en-US', 'user')
          .setDescription('Kısıtlanacak üye')
          .setDescriptionLocalization('en-US', 'Target member')
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('sure')
          .setNameLocalization('en-US', 'duration')
          .setDescription('Yasak süresi')
          .setDescriptionLocalization('en-US', 'Ban duration')
          .setRequired(true)
          .addChoices(
            { name: '1 saat / 1 hour', value: '1h' },
            { name: '24 saat / 24 hours', value: '24h' },
            { name: '7 gün / 7 days', value: '7d' },
            { name: 'Süresiz / Permanent', value: 'perm' }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('yasagi-kaldir')
      .setNameLocalization('en-US', 'unban')
      .setDescription('Bir üyenin Piyade AI yasağını kaldırır')
      .setDescriptionLocalization('en-US', 'Lift a member\'s Piyade AI ban')
      .addUserOption((opt) =>
        opt
          .setName('kullanici')
          .setNameLocalization('en-US', 'user')
          .setDescription('Yasağı kaldırılacak üye')
          .setDescriptionLocalization('en-US', 'Target member')
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('bilgi-yenile')
      .setNameLocalization('en-US', 'reload-knowledge')
      .setDescription('Bilgi tabanını yeniden başlatma olmadan belleğe yeniden yükler')
      .setDescriptionLocalization('en-US', 'Reload knowledge base files into memory without restarting')
  );

async function execute(interaction, deps = {}) {
  const mgr = deps.aiManager || aiManager;
  const db = deps.db || database;
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  if (!isStrictDeveloper(interaction)) {
    return interaction.reply({
      content: isEn
        ? '❌ Only **Developer** role members can use `/ai`.'
        : '❌ `/ai` komutunu yalnızca **Developer** rolündeki yetkililer kullanabilir.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const sub = interaction.options.getSubcommand();
  const actorId = String(interaction.user.id);
  const guild = interaction.guild;

  if (sub === 'durum') {
    const st = mgr.getStatusSnapshot();
    const c = st.counters;
    const warnLines =
      st.warnings.length > 0
        ? st.warnings.map((w) => `• ${w}`).join('\n')
        : isEn
          ? '• None'
          : '• Yok';

    const text = isEn
      ? `**🤖 Piyade AI — System Status**\n` +
        `• **State:** ${st.enabled ? '🟢 Enabled' : '🔴 Disabled'} | **Image Gen:** ${st.imageEnabled ? '🟢 Enabled' : '🔴 Disabled'}\n` +
        `• **Models:** Chat \`${st.chatModel}\` | Fallback \`${st.fallbackModel}\` | Image \`${st.imageModel}\`\n` +
        `• **Model Check:** ${st.modelCheckSummary}\n` +
        `• **API Key Source:** \`${st.apiKeySource}\` *(value hidden)*\n` +
        `• **Today (${c.day}) Counters (anonymous):** req=\`${c.requests}\`, tokens=\`${c.tokens}\`, img=\`${c.images}\`, err=\`${c.errors}\`, ref=\`${c.refusals}\`, rl=\`${c.rateLimited}\`, viol=\`${c.violations}\`\n` +
        `• **Active Threads:** \`${st.activeThreadCount} / ${st.maxActiveThreads}\`\n` +
        `• **Knowledge Base:** \`v${st.knowledgeVersion}\` (\`${st.knowledgeChunks}\` chunks)\n` +
        `**Warnings:**\n${warnLines}`
      : `**🤖 Piyade AI — Sistem Durumu**\n` +
        `• **Durum:** ${st.enabled ? '🟢 Açık' : '🔴 Kapalı'} | **Görsel Üretimi:** ${st.imageEnabled ? '🟢 Açık' : '🔴 Kapalı'}\n` +
        `• **Modeller:** Sohbet \`${st.chatModel}\` | Yedek \`${st.fallbackModel}\` | Görsel \`${st.imageModel}\`\n` +
        `• **Model Doğrulama:** ${st.modelCheckSummary}\n` +
        `• **Anahtar Kaynağı:** \`${st.apiKeySource}\` *(değer gizli)*\n` +
        `• **Bugün (${c.day}) Kimliksiz Sayaçlar:** istek=\`${c.requests}\`, token=\`${c.tokens}\`, görsel=\`${c.images}\`, hata=\`${c.errors}\`, ret=\`${c.refusals}\`, hızSınırı=\`${c.rateLimited}\`, ihlal=\`${c.violations}\`\n` +
        `• **Aktif Başlıklar:** \`${st.activeThreadCount} / ${st.maxActiveThreads}\`\n` +
        `• **Bilgi Tabanı:** \`v${st.knowledgeVersion}\` (\`${st.knowledgeChunks}\` parça)\n` +
        `**Uyarılar:**\n${warnLines}`;

    return interaction.reply({
      content: text.slice(0, 2000),
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'ac' || sub === 'kapat') {
    const enable = sub === 'ac';
    db.setAiSetting({ enabled: enable }, { updatedBy: actorId, nowMs: mgr.now(), immediate: true });
    await mgr.ensureEntryPanelMessage(guild).catch(() => {});

    if (!enable) {
      await logStaffActionWithoutContent(
        guild,
        `🛡️ [Piyade AI] Genel anahtar Developer tarafından **KAPATILDI**.`
      );
    }

    return interaction.reply({
      content: enable
        ? isEn
          ? '🟢 Piyade AI has been **enabled** and the entry panel was updated.'
          : '🟢 Piyade AI **açıldı** ve giriş mesajı güncellendi.'
        : isEn
          ? '🔴 Piyade AI has been **disabled** and the entry panel was updated.'
          : '🔴 Piyade AI **kapatıldı** ve giriş mesajı güncellendi.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'gorsel') {
    const val = interaction.options.getString('durum', true);
    const enableImg = val === 'ac';
    db.setAiSetting({ imageEnabled: enableImg }, { updatedBy: actorId, nowMs: mgr.now(), immediate: true });
    if (enableImg) {
      mgr.imageAutoDisabledUntil = 0;
      mgr.imageAutoDisableReason = null;
    }
    await mgr.ensureEntryPanelMessage(guild).catch(() => {});

    return interaction.reply({
      content: enableImg
        ? isEn
          ? '🎨 Piyade AI image generation is now **enabled**.'
          : '🎨 Piyade AI görsel üretimi **açıldı**.'
        : isEn
          ? '🎨 Piyade AI image generation is now **disabled**.'
          : '🎨 Piyade AI görsel üretimi **kapatıldı**.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'yasakla') {
    const targetUser = interaction.options.getUser('kullanici', true);
    const durKey = interaction.options.getString('sure', true);
    const dur = BAN_DURATIONS_MS[durKey] || BAN_DURATIONS_MS['24h'];
    const now = mgr.now();
    const until = dur.ms === null ? null : now + dur.ms;
    const prev = db.getAiBanRecordRaw(targetUser.id);

    db.setAiBan(targetUser.id, {
      until,
      strikes: (Number(prev?.strikes) || 0) + 1,
      nowMs: now,
      immediate: true,
    });

    await logStaffActionWithoutContent(
      guild,
      `🚫 [Piyade AI] Bir üye için AI erişimi kısıtlandı (süre: **${dur.tr}**).`
    );

    return interaction.reply({
      content: isEn
        ? `🚫 Piyade AI access restricted for **${targetUser.username}** (${dur.en}).`
        : `🚫 **${targetUser.username}** için Piyade AI erişimi kısıtlandı (**${dur.tr}**).`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'yasagi-kaldir') {
    const targetUser = interaction.options.getUser('kullanici', true);
    const removed = db.removeAiBan(targetUser.id, { immediate: true });
    mgr.userViolations?.delete?.(String(targetUser.id));

    return interaction.reply({
      content: removed
        ? isEn
          ? `✅ Piyade AI ban lifted for **${targetUser.username}**.`
          : `✅ **${targetUser.username}** için Piyade AI yasağı kaldırıldı.`
        : isEn
          ? `ℹ️ **${targetUser.username}** does not have an active Piyade AI ban.`
          : `ℹ️ **${targetUser.username}** için aktif bir Piyade AI yasağı bulunmuyor.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'bilgi-yenile') {
    const summary = mgr.reloadKnowledgeBase();
    return interaction.reply({
      content: isEn
        ? `📚 Knowledge base reloaded: **v${summary.version}** (**${summary.chunkCount}** chunks).`
        : `📚 Bilgi tabanı yeniden yüklendi: **v${summary.version}** (**${summary.chunkCount}** parça).`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }
}

module.exports = {
  data,
  execute,
  isStrictDeveloper,
};
