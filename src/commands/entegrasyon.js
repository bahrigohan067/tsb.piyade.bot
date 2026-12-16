/**
 * /entegrasyon Slash Komutu — YALNIZCA Developer Rolü (src/commands/entegrasyon.js)
 *
 * - Sıkı Developer rolü kontrolü (yalnızca config.ROLES.DEVELOPER; diğerlerine ephemeral red).
 * - Tüm yanıtlar ephemeral'dır; SHOPIER_TOKEN, webhook sırrı ve müşteri kişisel verileri ASLA gösterilmez.
 * - Alt komut grupları modülerdir: şu an 'shopier' grubu bulunur; ileride 'youtube' vb.
 *   yeni alt komut grupları aynı komuta kolayca eklenebilir.
 */

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const config = require('../../config');
const { shopierService: defaultShopierService } = require('../integrations/shopier');
const { youtubeService: defaultYoutubeService } = require('../integrations/youtube');
const { validateManagementChannelsOnStartup } = require('../events/ready');
const { channelUrl, userHasAnyMainRole } = require('../utils/crossGuild');
const { formatShopierMoney, describePaymentStatus, describeOrderStatus } = require('../integrations/shopier/format');

/**
 * Yalnızca config.ROLES.DEVELOPER rolüne sahip üyeye izin verir.
 */
function isStrictDeveloper(member) {
  const devRoleId = config.ROLES?.DEVELOPER ? String(config.ROLES.DEVELOPER) : null;
  if (!devRoleId || !member?.roles?.cache) return false;
  return Boolean(member.roles.cache.has(devRoleId));
}

/**
 * K2: /entegrasyon yetkisini ANA sunucudaki Developer rolünden doğrular.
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
  return isStrictDeveloper(interaction?.member);
}

const data = new SlashCommandBuilder()
  .setName('entegrasyon')
  .setNameLocalizations({ 'en-US': 'integrations' })
  .setDescription('Entegrasyonları yönet (sadece Developer) 🔌')
  .setDescriptionLocalizations({ 'en-US': 'Manage integrations (Developer only) 🔌' })
  .addSubcommandGroup((group) =>
    group
      .setName('shopier')
      .setDescription('Shopier sipariş bildirimi yönetimi')
      .setDescriptionLocalizations({ 'en-US': 'Shopier order notification management' })
      .addSubcommand((sub) =>
        sub
          .setName('durum')
          .setNameLocalizations({ 'en-US': 'status' })
          .setDescription('Shopier bağlantısı, webhook, kuyruk, kanal/rol izinleri ve son 5 sipariş özeti')
          .setDescriptionLocalizations({ 'en-US': 'Shopier health, webhook, queue, permissions, and last 5 orders summary' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('test')
          .setDescription('Sipariş kanalına örnek sarı TEST bildirimi gönderir (gerçek kayıt açmaz)')
          .setDescriptionLocalizations({ 'en-US': 'Send a sample yellow TEST notification (does not record a real order)' })
          .addBooleanOption((opt) =>
            opt
              .setName('etiketle')
              .setNameLocalizations({ 'en-US': 'ping' })
              .setDescription('5 yetkili rolünü etiketlesin mi? (varsayılan: Hayır)')
              .setDescriptionLocalizations({ 'en-US': 'Ping the 5 staff roles? (default: false)' })
              .setRequired(false)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('yoklama')
          .setNameLocalizations({ 'en-US': 'poll' })
          .setDescription('Shopier API yoklamasını hemen çalıştırır ve yeni siparişleri kontrol eder')
          .setDescriptionLocalizations({ 'en-US': 'Run a Shopier API poll immediately' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('webhook-yenile')
          .setNameLocalizations({ 'en-US': 'webhook-refresh' })
          .setDescription('Shopier webhook aboneliklerini silip yeniden kurar (sır gösterilmez)')
          .setDescriptionLocalizations({ 'en-US': 'Recreate Shopier webhook subscriptions (secret is never shown)' })
      )
  )
  .addSubcommandGroup((group) =>
    group
      .setName('youtube')
      .setDescription('YouTube video duyurusu yönetimi')
      .setDescriptionLocalizations({ 'en-US': 'YouTube video announcement management' })
      .addSubcommand((sub) =>
        sub
          .setName('durum')
          .setNameLocalizations({ 'en-US': 'status' })
          .setDescription('Kanal kimliği doğrulama, son yoklama, görülen video, emoji ve izin durumu')
          .setDescriptionLocalizations({ 'en-US': 'Channel verification, last poll, seen videos, emojis and permissions' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('onizleme')
          .setNameLocalizations({ 'en-US': 'preview' })
          .setDescription('En son videoyu duyuru olarak yalnızca sana önizler (kanala gönderilmez)')
          .setDescriptionLocalizations({ 'en-US': 'Preview the latest video announcement only to you (not sent to the channel)' })
          .addIntegerOption((opt) =>
            opt
              .setName('sablon')
              .setNameLocalizations({ 'en-US': 'template' })
              .setDescription('Şablon numarası (boşsa otomatik seçim)')
              .setDescriptionLocalizations({ 'en-US': 'Template number (auto if empty)' })
              .setMinValue(1)
              .setMaxValue(20)
              .setRequired(false)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('test')
          .setDescription('Aynı mesajı duyuru kanalına 🧪 TEST etiketiyle gönderir (ping yok, kayıt açmaz)')
          .setDescriptionLocalizations({ 'en-US': 'Send the same message to the channel labeled TEST (no ping, no record)' })
          .addIntegerOption((opt) =>
            opt
              .setName('sablon')
              .setNameLocalizations({ 'en-US': 'template' })
              .setDescription('Şablon numarası (boşsa otomatik seçim)')
              .setDescriptionLocalizations({ 'en-US': 'Template number (auto if empty)' })
              .setMinValue(1)
              .setMaxValue(20)
              .setRequired(false)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('yoklama')
          .setNameLocalizations({ 'en-US': 'poll' })
          .setDescription('YouTube RSS yoklamasını hemen çalıştırır')
          .setDescriptionLocalizations({ 'en-US': 'Run a YouTube RSS poll immediately' })
      )
  );

function formatRelativeTs(ms) {
  if (!ms || !Number.isFinite(ms)) return 'Henüz yok';
  const sec = Math.floor(ms / 1000);
  return `<t:${sec}:R> (<t:${sec}:T>)`;
}

/**
 * /entegrasyon shopier durum embed'ini üretir (GİZLİ BİLGİ VE KİŞİSEL VERİ YOK).
 */
function buildShopierStatusEmbed(report) {
  const hasWarn = Array.isArray(report.warnings) && report.warnings.length > 0;
  const color = !report.enabled ? 0x95A5A6 : hasWarn ? 0xE67E22 : 0x2ECC71;

  // Token ve Genel Sağlık
  const tokenText = !report.hasToken
    ? '❌ `SHOPIER_TOKEN` tanımlı değil (pasif)'
    : report.tokenHealth?.ok
      ? '✅ Sağlıklı (`GET /shop/owner` başarılı)'
      : `⚠️ Sorunlu (\`${report.tokenHealth?.code || 'HATA'}\`)`;

  // Yoklama
  const pollStatus =
    report.poll.lastPollAt === null
      ? '⏳ Henüz yoklama yapılmadı'
      : report.poll.lastPollOk
        ? `✅ Başarılı • ${formatRelativeTs(report.poll.lastPollAt)}`
        : `⚠️ Hatalı (\`${report.poll.lastError || 'HATA'}\`) • ${formatRelativeTs(report.poll.lastPollAt)}`;
  const pollText = [
    `Aralık: **${report.poll.intervalSec} sn**`,
    `Son yoklama: ${pollStatus}`,
    `İlk kurulum: ${report.poll.initializedAt ? formatRelativeTs(report.poll.initializedAt) : 'Bekleniyor'}`,
  ].join('\n');

  // Webhook (sır ASLA gösterilmez!)
  const subList = (report.webhook.subscriptions || [])
    .map((s) => `• \`${s.event}\` (anahtar: ${s.hasSecret ? 'kayıtlı 🔒' : 'yok ⚠️'})`)
    .join('\n');
  const webhookText = [
    report.webhook.active
      ? `✅ Kuruldu (\`${report.webhook.urlSource || 'URL'}\`)`
      : `⚠️ Devre dışı (${report.webhook.reason || 'URL yok; yoklama aktif'})`,
    report.webhook.url ? `Adres: \`${report.webhook.url}\`` : null,
    `Son olay: ${formatRelativeTs(report.webhook.lastEventAt)}`,
    subList || null,
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1024);

  // Emoji & Kanal
  const emojiText = report.emoji?.found
    ? `✅ Bulundu: ${report.emoji.formatted} (\`${report.emoji.name}\`${report.emoji.animated ? ', animasyonlu' : ''})`
    : `⚠️ Bulunamadı (\`${report.emoji?.name || '808643flyingmoney'}\`) → yedek: ${report.emoji?.formatted || '💸'}`;

  const storeChannelUrl = channelUrl(config.MANAGEMENT_GUILD_ID, report.channel?.channelId);
  const channelText = report.channel?.found
    ? report.channel.ok
      ? `✅ ${storeChannelUrl} (4/4 izin tam)`
      : `⚠️ ${storeChannelUrl} — Eksik izin: ${report.channel.missingPermissions.join(', ')}`
    : `❌ Kanal bulunamadı (\`${report.channel?.channelId}\`)`;

  // 5 Rolün Etiketlenebilirlik Durumu
  const rolesLines = (report.roles || []).map((r) => {
    if (!r.exists) return `⚠️ \`${r.id}\` — Sunucuda bulunamadı`;
    return r.canPing
      ? `✅ **${r.name}** (\`${r.id}\`)`
      : `⚠️ **${r.name}** (\`${r.id}\`) — Etiketlenemiyor!`;
  });
  const rolesText = (rolesLines.length > 0 ? rolesLines.join('\n') : 'Kontrol edilmedi').slice(0, 1024);

  // Son 5 Sipariş Özeti (YALNIZCA zaman, tutar, durum — KİŞİSEL VERİ YOK!)
  const recentLines = (report.recentOrders || []).map((o) => {
    const t = o.time ? `<t:${Math.floor(o.time / 1000)}:R>` : '-';
    const money = o.total !== null && o.total !== undefined ? formatShopierMoney(o.total, o.currency) : '-';
    const pay = describePaymentStatus(o.paymentStatus).label;
    const st = describeOrderStatus(o.status);
    const doneMark = o.completed ? ' • ✅' : o.claimed ? ' • 🙋' : '';
    return `• \`#${o.orderId}\` | ${t} | **${money}** | ${pay} / ${st}${doneMark}`;
  });
  const recentText = (recentLines.length > 0 ? recentLines.join('\n') : '*Henüz bildirilen sipariş yok.*').slice(0, 1024);

  const fields = [
    { name: '🔑 Token Sağlığı', value: tokenText, inline: false },
    { name: '🔄 Yoklama (Polling)', value: pollText, inline: false },
    { name: '⚡ Webhook', value: webhookText, inline: false },
    {
      name: '📬 Kuyruk & Emoji',
      value: `Bekleyen kuyruk: **${report.queueLength}** • Takip edilen sipariş: **${report.totalTrackedOrders}**\nPara emojisi: ${emojiText}`,
      inline: false,
    },
    { name: '📢 Kanal & İzinler', value: channelText, inline: false },
    report.managementSummary
      ? { name: '🏛️ Yönetim Sunucusu', value: report.managementSummary, inline: false }
      : null,
    { name: '🏷️ Bildirim Rolleri (Etiketlenebilirlik)', value: rolesText, inline: false },
    { name: '🧾 Son 5 Sipariş Özeti (Kişisel Verisiz)', value: recentText, inline: false },
  ].filter(Boolean);

  if (hasWarn) {
    fields.push({
      name: '⚠️ Uyarılar',
      value: report.warnings
        .slice(0, 8)
        .map((w) => `• ⚠️ ${w}`)
        .join('\n')
        .slice(0, 1024),
      inline: false,
    });
  }

  return new EmbedBuilder()
    .setColor(color)
    .setTitle('🔌 Shopier Entegrasyon Durumu')
    .setDescription(
      report.enabled
        ? hasWarn
          ? '⚠️ Entegrasyon aktif ancak dikkat edilmesi gereken uyarılar var.'
          : '✅ Shopier sipariş bildirimi sağlıklı çalışıyor.'
        : '⏸️ Shopier entegrasyonu şu an pasif (`SHOPIER_TOKEN` bekleniyor).'
    )
    .addFields(fields)
    .setFooter({ text: 'Piyade World • Entegrasyon Yönetimi (Sadece Developer)' })
    .setTimestamp();
}

/**
 * 'shopier' alt komut grubunu yürütür.
 */
async function handleShopierGroup(interaction, { shopierService }) {
  const sub = interaction.options.getSubcommand();

  if (sub === 'durum') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const report = await shopierService.getStatusReport(interaction.guild);
    if (!report.managementSummary && interaction.client) {
      const mgmt = interaction.client.managementChannelStatus || (await validateManagementChannelsOnStartup(interaction.client, config, { log: () => {}, warn: () => {} }));
      report.managementSummary = mgmt.summaryText;
    }
    const embed = buildShopierStatusEmbed(report);
    return interaction.editReply({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'test') {
    const pingRoles = Boolean(interaction.options.getBoolean('etiketle'));
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await shopierService.sendTestNotification(interaction.guild, { pingRoles });
    if (!res.ok) {
      return interaction.editReply({
        content: `❌ Test bildirimi gönderilemedi (\`${res.code || 'HATA'}\`). Kanal erişimini kontrol edin.`,
        allowedMentions: { parse: [] },
      });
    }
    const storeChanUrl = channelUrl(config.MANAGEMENT_GUILD_ID, res.channelId);
    return interaction.editReply({
      content: `✅ ${storeChanUrl} kanalına sarı **🧪 TEST** bildirimi gönderildi (${pingRoles ? 'yönetim etiketi atıldı' : 'etiketsiz'}, düğmeler devre dışı, gerçek sipariş kaydı oluşturulmadı).`,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'yoklama') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await shopierService.runManualPoll();
    if (!res.ok) {
      return interaction.editReply({
        content: `⚠️ Manuel yoklama başarısız oldu (\`${res.errorCode || 'HATA'}\`).`,
        allowedMentions: { parse: [] },
      });
    }
    if (res.skipped) {
      return interaction.editReply({
        content: 'ℹ️ Şu an başka bir yoklama zaten çalışıyor; birkaç saniye sonra tekrar deneyin.',
        allowedMentions: { parse: [] },
      });
    }
    return interaction.editReply({
      content: `✅ Manuel yoklama tamamlandı • Taranan: **${res.fetched || 0}** (${res.pagesFetched || 1} sayfa) • Yeni sipariş: **${res.newOrders || 0}** • Güncelleme: **${res.updates || 0}** • İade: **${res.refunds || 0}**${res.firstRun ? ` • Sessiz ilk taban: **${res.baselined || 0}**` : ''}.`,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'webhook-yenile') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await shopierService.refreshWebhooks();
    if (!res.ok || !res.active) {
      return interaction.editReply({
        content: `⚠️ Webhook yenilenemedi (${res.reason || 'devre dışı'}). Yoklama yedek katmanı çalışmaya devam ediyor.`,
        allowedMentions: { parse: [] },
      });
    }
    return interaction.editReply({
      content: `✅ Shopier webhook abonelikleri yeniden kuruldu (yeni: **${res.created}**, silinen: **${res.deleted}**). Adres: \`${res.url}\` *(İmzalama sırrı güvenlik gereği gösterilmez.)*`,
      allowedMentions: { parse: [] },
    });
  }

  return interaction.reply({
    content: '❌ Bilinmeyen Shopier alt komutu.',
    flags: MessageFlags.Ephemeral,
  });
}

/**
 * 'youtube' alt komut grubunu yürütür (tüm yanıtlar ephemeral ve kısa).
 */
async function handleYoutubeGroup(interaction, { youtubeService }) {
  const sub = interaction.options.getSubcommand();
  const ts = (ms) => (ms ? `<t:${Math.floor(ms / 1000)}:R>` : 'Henüz yok');
  const noMentions = { parse: [] };

  if (sub === 'durum') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const r = await youtubeService.getStatusReport(interaction.guild);
    const v = r.verification;
    const verifyText = !v.checked
      ? '⏳ Henüz doğrulanmadı'
      : v.resolved
        ? v.match
          ? `✅ Eşleşti (\`${v.resolved}\`)`
          : `⚠️ UYUŞMAZLIK: yapılandırılan \`${v.configured}\` ≠ sayfa \`${v.resolved}\` → sayfadaki kimlik kullanılıyor`
        : `⚠️ Sayfadan okunamadı; kullanılan: \`${r.channelId}\``;
    const emo = (e) => (e ? (e.ok ? `✅ ${e.formatted}` : `⚠️ yedek ${e.formatted} (${e.reason})`) : '—');
    const pollText = [
      r.poll.lastPollAt
        ? `${r.poll.lastPollOk ? '✅ Başarılı' : `⚠️ Hatalı`} • ${ts(r.poll.lastPollAt)} • her ${r.poll.intervalSec} sn (±%20)`
        : '⏳ Henüz yoklama yapılmadı',
      `Son kaynak: \`${r.lastSource || 'henüz yok'}\``,
      r.poll.lastError ? `Son hata: \`${r.poll.lastError.slice(0, 120)}\`` : null,
    ].filter(Boolean).join('\n');
    const last = r.lastAnnounced
      ? `${String(r.lastAnnounced.title || '-').replace(/[`*_~|>\[\]\\@]/g, '')} • ${ts(r.lastAnnounced.at)}`
      : 'Henüz duyuru yok';
    const channelText = r.channel.found
      ? r.channel.ok
        ? `✅ <#${r.channel.channelId}> (izinler tam)`
        : `⚠️ <#${r.channel.channelId}> — eksik: ${r.channel.missingPermissions.join(', ')}`
      : `❌ Kanal bulunamadı (\`${r.channel.channelId}\`)`;

    const embed = new EmbedBuilder()
      .setColor(r.warnings.length ? 0xE67E22 : 0x2ECC71)
      .setTitle('📺 YouTube Duyuru Durumu')
      .setDescription(r.enabled ? (r.warnings.length ? '⚠️ Aktif, ancak uyarılar var.' : '✅ Sağlıklı çalışıyor.') : '⏸️ Kapalı.')
      .addFields(
        { name: '🆔 Kanal Kimliği', value: verifyText.slice(0, 1024) },
        { name: '🔄 Son Yoklama (RSS)', value: pollText },
        { name: '🎞️ Videolar', value: `Görülen: **${r.seenCount}** • Duyurulan: **${r.announcedCount}** • Kuyruk: **${r.queueLength}**\nSon duyuru: ${last}`.slice(0, 1024) },
        { name: '😀 Emojiler', value: `YouTube: ${emo(r.emojis.yt)}\nPiyade: ${emo(r.emojis.piyade)}` },
        { name: '📢 Kanal & İzinler', value: channelText },
        { name: '🔑 API Anahtarı', value: r.apiKey ? '✅ Tanımlı (süre/canlı bilgisi için)' : 'Tanımlı değil (yalnızca RSS)' }
      )
      .setFooter({ text: 'Piyade World • Entegrasyon Yönetimi (Sadece Developer)' })
      .setTimestamp();
    if (r.warnings.length) {
      embed.addFields({ name: '⚠️ Uyarılar', value: r.warnings.slice(0, 6).map((w) => `• ${w}`).join('\n').slice(0, 1024) });
    }
    if (interaction.client) {
      const mgmt = interaction.client.managementChannelStatus || (await validateManagementChannelsOnStartup(interaction.client, config, { log: () => {}, warn: () => {} }));
      embed.addFields({ name: '🏛️ Yönetim Sunucusu', value: mgmt.summaryText });
    }
    return interaction.editReply({ embeds: [embed], allowedMentions: noMentions });
  }

  if (sub === 'onizleme' || sub === 'test') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const templateNumber = interaction.options.getInteger?.('sablon') ?? null;
    try {
      if (sub === 'onizleme') {
        const prev = await youtubeService.buildPreview({ templateNumber, guild: interaction.guild });
        if (!prev.ok) {
          return interaction.editReply({ content: '⚠️ Önizleme için kanalda video bulunamadı.', allowedMentions: noMentions });
        }
        return interaction.editReply({
          content: `👁️ **Önizleme** (kanala gönderilmedi) • tür: \`${prev.kind}\` • şablon ${prev.templateNumber}/${prev.templateCount}`,
          embeds: prev.payload.embeds,
          components: prev.payload.components,
          allowedMentions: noMentions,
        });
      }
      const res = await youtubeService.sendTest({ templateNumber, guild: interaction.guild });
      if (!res.ok) {
        return interaction.editReply({
          content: `❌ Test gönderilemedi (\`${res.code || 'HATA'}\`).`,
          allowedMentions: noMentions,
        });
      }
      return interaction.editReply({ content: `✅ <#${res.channelId}> kanalına 🧪 TEST duyurusu gönderildi (ping yok, kayıt oluşmadı).`, allowedMentions: noMentions });
    } catch (err) {
      return interaction.editReply({ content: `⚠️ İşlem başarısız (\`${err?.code || 'HATA'}\`). RSS erişimini kontrol edin.`, allowedMentions: noMentions });
    }
  }

  if (sub === 'yoklama') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await youtubeService.runManualPoll();
    if (res.skipped) {
      return interaction.editReply({ content: 'ℹ️ Başka bir yoklama sürüyor; birazdan tekrar deneyin.', allowedMentions: noMentions });
    }
    if (!res.ok) {
      return interaction.editReply({ content: `⚠️ Yoklama başarısız (\`${res.errorCode || 'HATA'}\`).`, allowedMentions: noMentions });
    }
    return interaction.editReply({
      content: `✅ Yoklama tamamlandı • taranan: **${res.fetched}** • yeni video: **${res.newVideos}**${res.firstRun ? ` • sessiz ilk taban: **${res.baselined}**` : ''}.`,
      allowedMentions: noMentions,
    });
  }

  return interaction.reply({ content: '❌ Bilinmeyen YouTube alt komutu.', flags: MessageFlags.Ephemeral });
}

// Modüler alt komut grubu haritası (yeni gruplar buraya eklenir)
const GROUP_HANDLERS = {
  shopier: handleShopierGroup,
  youtube: handleYoutubeGroup,
};

async function execute(interaction, deps = {}) {
  if (!(await isMainStrictDeveloper(interaction))) {
    return interaction.reply({
      content: '❌ Bu komutu yalnızca ana sunucudaki **Developer** rolüne sahip yetkililer kullanabilir.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const group = interaction.options.getSubcommandGroup(false);
  const handler = group ? GROUP_HANDLERS[group] : null;
  if (!handler) {
    return interaction.reply({
      content: '❌ Desteklenmeyen entegrasyon grubu.',
      flags: MessageFlags.Ephemeral,
    });
  }

  return handler(interaction, {
    shopierService: deps.shopierService || defaultShopierService,
    youtubeService: deps.youtubeService || defaultYoutubeService,
  });
}

module.exports = {
  data,
  execute,
  isStrictDeveloper,
  buildShopierStatusEmbed,
};
