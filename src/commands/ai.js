/**
 * /ai Slash Komutu — YALNIZCA Developer Rolü
 *
 * Alt komutlar:
 * - durum: Piyade AI durumu, model zinciri + sağlık tablosu, model başına devre kesici,
 *          son 1 saat başarı oranı, p50/p95, aktif otomatik yeniden deneme, en sık hata sınıfı,
 *          anahtar ayrımı uyarısı, günlük kimliksiz sayaçlar ve son 10 kimliksiz hata satırı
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
const { safeDeferReply, safeRespond } = require('../ai/interactionSafety');
const { resolveAuditLogChannel, resolveManagementAlertMentions } = require('../api/utils/auditLogger');
const { getMainGuild, userHasAnyMainRole } = require('../utils/crossGuild');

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
 * K2: /ai komutu için Developer rolünü her zaman ANA sunucudan doğrular.
 */
async function isMainStrictDeveloper(interaction) {
  const devRoleId = config.ROLES?.DEVELOPER ? String(config.ROLES.DEVELOPER) : null;
  if (!devRoleId) return false;
  const clientObj = interaction?.client || interaction?.guild?.client || null;
  if (clientObj?.guilds?.cache) {
    const uid = interaction?.user?.id || interaction?.member?.id;
    if (!uid) return false;
    return userHasAnyMainRole(clientObj, config.GUILD_ID, uid, [devRoleId]);
  }
  if (interaction?.guild && String(interaction.guild.id) === String(config.MANAGEMENT_GUILD_ID)) {
    return false;
  }
  return isStrictDeveloper(interaction);
}

/**
 * Yasaklama veya kapatma eylemleri için yönetim denetim log kanalına içeriksiz kısa tek satır yazar.
 */
async function logStaffActionWithoutContent(guild, text, client = null) {
  if (!text) return;
  const ch = await resolveAuditLogChannel(client || guild?.client, guild);
  if (!ch || typeof ch.send !== 'function') return;
  const alertMentions = resolveManagementAlertMentions(config);
  await ch
    .send({
      content: `${alertMentions.prefix}${text}`,
      allowedMentions: alertMentions.allowedMentions,
    })
    .catch(() => {});
}

function fmtMsVal(val) {
  return typeof val === 'number' && Number.isFinite(val) ? `${val}ms` : '-';
}

/**
 * /ai durum çıktısını Discord 2000 karakter sınırına kesin sığacak ve sıfır kimlik/içerik
 * içerecek şekilde biçimlendirir.
 */
function formatAiStatusMessage(st, isEn = false) {
  const c = st.counters || {};
  const m = st.metrics || {};
  const chainHealth = Array.isArray(st.modelHealth) ? st.modelHealth : [];
  const recentFailures = Array.isArray(st.recentFailures) ? st.recentFailures : [];
  const warnings = Array.isArray(st.warnings) ? st.warnings : [];

  const chainLines =
    chainHealth.length > 0
      ? chainHealth.slice(0, 6).map((item, idx) => {
          const brk =
            item.breakerState === 'OPEN'
              ? `OPEN(${item.breakerRemainingSec}s)`
              : item.breakerState || 'CLOSED';
          const ttft = item.avgTtftMs !== null && item.avgTtftMs !== undefined ? `${item.avgTtftMs}ms` : '-';
          const lastErr = item.lastErrorClass ? ` err:${item.lastErrorClass}` : '';
          return `  ${idx + 1}. \`${item.model}\` — %${item.successRate} (${item.attempts}) | TTFT:${ttft} | ${brk}${lastErr}`;
        })
      : [isEn ? '  • (empty chain)' : '  • (boş zincir)'];

  const keySepText = st.keySeparation?.sharedWithProfanity
    ? isEn
      ? `\`${st.apiKeySource}\` ⚠️ **Shared with profanity filter** (separate Google Cloud project key recommended)`
      : `\`${st.apiKeySource}\` ⚠️ **Küfür filtresiyle AYNI anahtar/proje** (ayrı proje anahtarı önerilir)`
    : isEn
      ? `\`${st.apiKeySource}\` ✅ Separate *(value hidden)*`
      : `\`${st.apiKeySource}\` ✅ Ayrı *(değer gizli)*`;

  const topErrLabel = m.topErrorClass
    ? `\`${m.topErrorClass}\` (${m.topErrorCount || 0})`
    : isEn
      ? 'None'
      : 'Yok';

  const aud = st.knowledgeByAudience || { public: st.knowledgeChunks || 0, staff: 0, management: 0, developer: 0 };
  const reg = st.registryValidation || {};
  const regMissing = Array.isArray(reg.missingChannels) ? reg.missingChannels.length : 0;
  const regLastStr = reg.lastValidatedAt
    ? new Date(reg.lastValidatedAt).toISOString().slice(11, 19)
    : '-';
  const regStatusLineEn = `• **Registry & KB:** channels=\`${reg.validChannels ?? 0}/${reg.totalChannels ?? 0}\` (missing:\`${regMissing}\`, check:\`${regLastStr}\`) | KB \`v${st.knowledgeVersion || '-'}\` (\`${st.knowledgeChunks || 0}\`: pub=${aud.public || 0}, staff=${aud.staff || 0}, mgmt=${aud.management || 0})`;
  const regStatusLineTr = `• **Kayıt Defteri & KB:** kanal=\`${reg.validChannels ?? 0}/${reg.totalChannels ?? 0}\` (eksik:\`${regMissing}\`, kontrol:\`${regLastStr}\`) | KB \`v${st.knowledgeVersion || '-'}\` (\`${st.knowledgeChunks || 0}\`: genel=${aud.public || 0}, yetkili=${aud.staff || 0}, yön=${aud.management || 0})`;
  const guardCountersLineEn = `• **KB/Guard Counters:** cards=\`${m.channelCardUses || 0}\` linkValRemoved=\`${m.linksRemovedByValidation || 0}\` staffBlocked=\`${m.unauthorizedStaffBlocks || 0}\` rules=\`${m.ruleAnswers || 0}\``;
  const guardCountersLineTr = `• **Bilgi/Koruma Sayaç:** kart=\`${m.channelCardUses || 0}\` linkDoğr=\`${m.linksRemovedByValidation || 0}\` yetkisizEngel=\`${m.unauthorizedStaffBlocks || 0}\` kural=\`${m.ruleAnswers || 0}\``;

  const lines = isEn
    ? [
        `**🤖 Piyade AI — System Status**`,
        `• **State:** ${st.enabled ? '🟢 Enabled' : '🔴 Disabled'} | **Image:** ${st.imageEnabled ? '🟢 On' : '🔴 Off'} | **Thinking:** \`${st.thinkingMode || 'off'}\``,
        `• **API Key:** ${keySepText}`,
        `• **Discovery:** ${st.modelCheckSummary} | **Image Model:** \`${st.imageModel}\``,
        `**Model Chain & Health (per-model breaker):**`,
        ...chainLines,
        `**Last 1h Telemetry (anonymous):**`,
        `• req=\`${m.totalRequests || 0}\` ok=\`${m.successRatePct ?? 100}%\` failover=\`${m.failovers || 0}\` hedge=\`${m.hedges || 0}\`(backup:${m.hedgeBackupWins || 0}) autoRetry=\`${m.autoRetries || 0}\`(ok:${m.autoRetrySuccesses || 0}, active:${m.activeAutoRetries || 0})`,
        `• **Latency:** TTFT p50=\`${fmtMsVal(m.ttftP50)}\` p95=\`${fmtMsVal(m.ttftP95)}\` | Total p50=\`${fmtMsVal(m.totalP50)}\` p95=\`${fmtMsVal(m.totalP95)}\` | **Top Error:** ${topErrLabel} | 429/min=\`${m.rateLimitedLastMin || 0}\``,
        `• **Today (${c.day || '-'}):** req=\`${c.requests || 0}\` tok=\`${c.tokens || 0}\` img=\`${c.images || 0}\` err=\`${c.errors || 0}\` ref=\`${c.refusals || 0}\` rl=\`${c.rateLimited || 0}\` | Threads: \`${st.activeThreadCount}/${st.maxActiveThreads}\``,
        regStatusLineEn,
        guardCountersLineEn,
      ]
    : [
        `**🤖 Piyade AI — Sistem Durumu**`,
        `• **Durum:** ${st.enabled ? '🟢 Açık' : '🔴 Kapalı'} | **Görsel:** ${st.imageEnabled ? '🟢 Açık' : '🔴 Kapalı'} | **Düşünme:** \`${st.thinkingMode || 'off'}\``,
        `• **Anahtar:** ${keySepText}`,
        `• **Model Keşfi:** ${st.modelCheckSummary} | **Görsel Model:** \`${st.imageModel}\``,
        `**Model Zinciri ve Sağlık (model başına devre kesici):**`,
        ...chainLines,
        `**Son 1 Saat Ölçüm (kimliksiz):**`,
        `• istek=\`${m.totalRequests || 0}\` başarı=\`%${m.successRatePct ?? 100}\` failover=\`${m.failovers || 0}\` hedge=\`${m.hedges || 0}\`(yedek:${m.hedgeBackupWins || 0}) otoRetry=\`${m.autoRetries || 0}\`(başarı:${m.autoRetrySuccesses || 0}, aktif:${m.activeAutoRetries || 0})`,
        `• **Gecikme:** ilk-token p50=\`${fmtMsVal(m.ttftP50)}\` p95=\`${fmtMsVal(m.ttftP95)}\` | toplam p50=\`${fmtMsVal(m.totalP50)}\` p95=\`${fmtMsVal(m.totalP95)}\` | **En Sık Hata:** ${topErrLabel} | 429/dk=\`${m.rateLimitedLastMin || 0}\``,
        `• **Bugün (${c.day || '-'}):** istek=\`${c.requests || 0}\` tok=\`${c.tokens || 0}\` görsel=\`${c.images || 0}\` hata=\`${c.errors || 0}\` ret=\`${c.refusals || 0}\` rl=\`${c.rateLimited || 0}\` | Başlık: \`${st.activeThreadCount}/${st.maxActiveThreads}\``,
        regStatusLineTr,
        guardCountersLineTr,
      ];

  if (warnings.length > 0) {
    lines.push(isEn ? '**Warnings:**' : '**Uyarılar:**');
    for (const w of warnings.slice(0, 4)) {
      lines.push(`• ${String(w).slice(0, 140)}`);
    }
  }

  if (recentFailures.length > 0) {
    lines.push(
      isEn
        ? `**Last ${recentFailures.length} User-Visible Failures (anonymous):**`
        : `**Son ${recentFailures.length} Kullanıcıya Görünen Hata (kimliksiz):**`
    );
    for (const f of recentFailures.slice(-10)) {
      const line = `• \`${f.timeLabel}\` [${f.errorClass}] ${String(f.chainSummary || '').slice(0, 90)}`;
      if (lines.join('\n').length + line.length + 1 <= 1980) {
        lines.push(line);
      }
    }
  }

  return lines.join('\n').slice(0, 2000);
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

  // 10062 koruması: herhangi bir ağ/DB/dosya işinden ÖNCE ephemeral deferReply çağır
  await safeDeferReply(interaction, { metrics: mgr.metrics, flags: MessageFlags.Ephemeral });

  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  if (!(await isMainStrictDeveloper(interaction))) {
    return safeRespond(
      interaction,
      {
        content: isEn
          ? '❌ Only **Developer** role members on the main server can use `/ai`.'
          : '❌ `/ai` komutunu yalnızca ana sunucudaki **Developer** rolündeki yetkililer kullanabilir.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
  }

  const sub = interaction.options.getSubcommand();
  const actorId = String(interaction.user.id);
  const guild =
    (interaction.client?.guilds?.cache && getMainGuild(interaction.client, config.GUILD_ID)) ||
    interaction.guild;

  if (sub === 'durum') {
    const st = mgr.getStatusSnapshot();
    const text = formatAiStatusMessage(st, isEn);

    return safeRespond(
      interaction,
      {
        content: text,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
  }

  if (sub === 'ac' || sub === 'kapat') {
    const enable = sub === 'ac';
    db.setAiSetting({ enabled: enable }, { updatedBy: actorId, nowMs: mgr.now(), immediate: true });
    await mgr.ensureEntryPanelMessage(guild).catch(() => {});

    if (!enable) {
      await logStaffActionWithoutContent(
        guild,
        `🛡️ [Piyade AI] Genel anahtar Developer tarafından **KAPATILDI**.`,
        interaction.client
      );
    }

    return safeRespond(
      interaction,
      {
        content: enable
          ? isEn
            ? '🟢 Piyade AI has been **enabled** and the entry panel was updated.'
            : '🟢 Piyade AI **açıldı** ve giriş mesajı güncellendi.'
          : isEn
            ? '🔴 Piyade AI has been **disabled** and the entry panel was updated.'
            : '🔴 Piyade AI **kapatıldı** ve giriş mesajı güncellendi.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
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

    return safeRespond(
      interaction,
      {
        content: enableImg
          ? isEn
            ? '🎨 Piyade AI image generation is now **enabled**.'
            : '🎨 Piyade AI görsel üretimi **açıldı**.'
          : isEn
            ? '🎨 Piyade AI image generation is now **disabled**.'
            : '🎨 Piyade AI görsel üretimi **kapatıldı**.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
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
      `🚫 [Piyade AI] Bir üye için AI erişimi kısıtlandı (süre: **${dur.tr}**).`,
      interaction.client
    );

    return safeRespond(
      interaction,
      {
        content: isEn
          ? `🚫 Piyade AI access restricted for **${targetUser.username}** (${dur.en}).`
          : `🚫 **${targetUser.username}** için Piyade AI erişimi kısıtlandı (**${dur.tr}**).`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
  }

  if (sub === 'yasagi-kaldir') {
    const targetUser = interaction.options.getUser('kullanici', true);
    const removed = db.removeAiBan(targetUser.id, { immediate: true });
    mgr.userViolations?.delete?.(String(targetUser.id));

    return safeRespond(
      interaction,
      {
        content: removed
          ? isEn
            ? `✅ Piyade AI ban lifted for **${targetUser.username}**.`
            : `✅ **${targetUser.username}** için Piyade AI yasağı kaldırıldı.`
          : isEn
            ? `ℹ️ **${targetUser.username}** does not have an active Piyade AI ban.`
            : `ℹ️ **${targetUser.username}** için aktif bir Piyade AI yasağı bulunmuyor.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
  }

  if (sub === 'bilgi-yenile') {
    const summary = mgr.reloadKnowledgeBase();
    const regVal =
      typeof mgr.validateRegistry === 'function' ? await mgr.validateRegistry(guild).catch(() => null) : null;
    const regNoteTr = regVal
      ? ` • Kayıt defteri: **${regVal.validChannels}/${regVal.totalChannels}** kanal geçerli (eksik: ${regVal.missingChannels.length}).`
      : '';
    const regNoteEn = regVal
      ? ` • Registry: **${regVal.validChannels}/${regVal.totalChannels}** channels valid (missing: ${regVal.missingChannels.length}).`
      : '';
    return safeRespond(
      interaction,
      {
        content: isEn
          ? `📚 Knowledge base reloaded: **v${summary.version}** (**${summary.chunkCount}** chunks).${regNoteEn}`
          : `📚 Bilgi tabanı yeniden yüklendi: **v${summary.version}** (**${summary.chunkCount}** parça).${regNoteTr}`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      },
      { metrics: mgr.metrics }
    );
  }
}

module.exports = {
  data,
  execute,
  isStrictDeveloper,
  formatAiStatusMessage,
};
