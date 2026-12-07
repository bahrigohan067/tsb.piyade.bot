/**
 * /pi Slash Komutu (src/commands/pi.js)
 *
 * Pi_COİN sanal ekonomi kullanıcı komutları:
 * - bakiye [herkese-goster] (Components V2 kart, varsayılan ephemeral)
 * - gunluk (yalnızca komut kanalında)
 * - yardim (net servet < 200 ise 500 Pi yardım paketi)
 * - gonder (kisi, miktar — yalnızca komut kanalında; >1000 ise iki adımlı onay)
 * - siralama (yalnızca komut kanalında; haftalık/aylık net servet ilk 10)
 * - gecmis (son 15 hareket, sayfalı, ephemeral)
 * - limit (günlük oyun kayıp limiti: azaltma anında, artırma 24 sa gecikmeli)
 * - mola (geri alınamaz şans oyunları molası + onay)
 * - gizlilik (sıralamada adımı gizle/göster)
 * - bilgi (Pi_COİN açıklaması + rastgele bilgi kartı)
 * - yardim-menu (komut rehberi)
 *
 * Her kullanıcı çıktısında kapalı devre sanal para ibaresi yer alır.
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');

const economyConfig = require('../../config/economy.config');
const { resolveLang } = require('../utils/i18n');
const { escapeEmbedText } = require('../utils/inputSanitizer');
const { economyService, formatDiscordAcct } = require('../economy');
const { formatPi, formatNumber } = require('../economy/money');
const {
  COLOR_GREEN,
  COLOR_BLUE,
  COLOR_PURPLE,
  COLOR_AMBER,
  getDisclaimer,
  getPiNetworkNote,
  formatEconomyErrorMessage,
  buildBalanceCardPayload,
  buildHistoryPayload,
  buildInfoCardPayload,
} = require('../economy/ui');

// COMMAND_CHANNEL_IDS dışında çalışmayacak alt komutlar
const COMMAND_CHANNEL_ONLY_SUBCOMMANDS = new Set(['gunluk', 'gonder', 'siralama']);

function isAllowedCommandChannel(channelId, cfg = economyConfig) {
  const allowed = Array.isArray(cfg.COMMAND_CHANNEL_IDS) ? cfg.COMMAND_CHANNEL_IDS : [];
  if (allowed.length === 0) return true;
  return allowed.includes(String(channelId || ''));
}

function buildWrongChannelReply(lang = 'tr', cfg = economyConfig) {
  const chId = cfg.COMMAND_CHANNEL_IDS?.[0] || '1559316204030533722';
  const msg =
    lang === 'en'
      ? `📍 Please use this command in the bot commands channel: <#${chId}>`
      : `📍 Bu komutu bot komut kanalında kullan: <#${chId}>`;
  return {
    content: `${msg}\n-# ${getDisclaimer(lang)}`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

const data = new SlashCommandBuilder()
  .setName('pi')
  .setNameLocalizations({ 'en-US': 'pi' })
  .setDescription('Pi_COİN sanal ekonomi cüzdanı ve komutları')
  .setDescriptionLocalizations({ 'en-US': 'Pi_COİN virtual economy wallet and commands' })
  .addSubcommand((sub) =>
    sub
      .setName('bakiye')
      .setNameLocalizations({ 'en-US': 'balance' })
      .setDescription('Cüzdanını, kâr/zarar özetini ve sorumlu oyun durumunu gör')
      .setDescriptionLocalizations({ 'en-US': 'View your wallet, P/L summary, and responsible gaming status' })
      .addBooleanOption((opt) =>
        opt
          .setName('herkese-goster')
          .setNameLocalizations({ 'en-US': 'public' })
          .setDescription('Bot komut kanalında herkese açık göster (varsayılan gizli)')
          .setDescriptionLocalizations({ 'en-US': 'Show publicly in bot commands channel (private by default)' })
          .setRequired(false)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('gunluk')
      .setNameLocalizations({ 'en-US': 'daily' })
      .setDescription('Günlük Pi_COİN ödülünü al ve serini sürdür')
      .setDescriptionLocalizations({ 'en-US': 'Claim your daily Pi_COİN reward and build your streak' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('yardim')
      .setNameLocalizations({ 'en-US': 'help-package' })
      .setDescription('Net servetin 200 Pi altındaysa 24 saatte bir 500 Pi yardım paketi al')
      .setDescriptionLocalizations({ 'en-US': 'Claim 500 Pi help package once per 24h if net worth is under 200 Pi' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('gonder')
      .setNameLocalizations({ 'en-US': 'send' })
      .setDescription('Başka bir kayıtlı üyeye Pi_COİN gönder')
      .setDescriptionLocalizations({ 'en-US': 'Send Pi_COİN to another registered member' })
      .addUserOption((opt) =>
        opt
          .setName('kisi')
          .setNameLocalizations({ 'en-US': 'user' })
          .setDescription('Alıcı üye')
          .setDescriptionLocalizations({ 'en-US': 'Recipient member' })
          .setRequired(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('miktar')
          .setNameLocalizations({ 'en-US': 'amount' })
          .setDescription('Gönderilecek tam sayı Pi_COİN tutarı')
          .setDescriptionLocalizations({ 'en-US': 'Whole number Pi_COİN amount to send' })
          .setMinValue(1)
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('siralama')
      .setNameLocalizations({ 'en-US': 'leaderboard' })
      .setDescription('Net servete göre ilk 10 liderlik tablosunu gör')
      .setDescriptionLocalizations({ 'en-US': 'View the top 10 net worth leaderboard' })
      .addStringOption((opt) =>
        opt
          .setName('donem')
          .setNameLocalizations({ 'en-US': 'period' })
          .setDescription('Haftalık veya aylık sıralama')
          .setDescriptionLocalizations({ 'en-US': 'Weekly or monthly leaderboard' })
          .setRequired(false)
          .addChoices(
            { name: 'Haftalık', name_localizations: { 'en-US': 'Weekly' }, value: 'week' },
            { name: 'Aylık', name_localizations: { 'en-US': 'Monthly' }, value: 'month' }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('gecmis')
      .setNameLocalizations({ 'en-US': 'history' })
      .setDescription('Son 15 Pi_COİN hareketini sayfalı olarak gör')
      .setDescriptionLocalizations({ 'en-US': 'View your last 15 Pi_COİN movements with pagination' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('limit')
      .setNameLocalizations({ 'en-US': 'limit' })
      .setDescription('Günlük şans oyunu kayıp limitini ayarla veya varsayılana döndür')
      .setDescriptionLocalizations({ 'en-US': 'Set or reset your daily game loss limit' })
      .addIntegerOption((opt) =>
        opt
          .setName('miktar')
          .setNameLocalizations({ 'en-US': 'amount' })
          .setDescription('Yeni günlük kayıp limiti (azaltma anında, artırma 24 saat sonra)')
          .setDescriptionLocalizations({ 'en-US': 'New daily loss limit (decrease immediate, increase after 24h)' })
          .setMinValue(100)
          .setMaxValue(1000000)
          .setRequired(false)
      )
      .addBooleanOption((opt) =>
        opt
          .setName('varsayilan')
          .setNameLocalizations({ 'en-US': 'reset-default' })
          .setDescription('Limiti varsayılan değere döndür')
          .setDescriptionLocalizations({ 'en-US': 'Reset limit to default value' })
          .setRequired(false)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('mola')
      .setNameLocalizations({ 'en-US': 'break' })
      .setDescription('Şans oyunlarına geri alınamaz mola ver (cüzdan ve borsa açık kalır)')
      .setDescriptionLocalizations({ 'en-US': 'Take an irreversible break from games of chance' })
      .addIntegerOption((opt) =>
        opt
          .setName('sure')
          .setNameLocalizations({ 'en-US': 'duration' })
          .setDescription('Mola süresi')
          .setDescriptionLocalizations({ 'en-US': 'Break duration' })
          .setRequired(true)
          .addChoices(
            { name: '1 saat', name_localizations: { 'en-US': '1 hour' }, value: 1 },
            { name: '24 saat (1 gün)', name_localizations: { 'en-US': '24 hours (1 day)' }, value: 24 },
            { name: '7 gün', name_localizations: { 'en-US': '7 days' }, value: 168 },
            { name: '30 gün', name_localizations: { 'en-US': '30 days' }, value: 720 }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('gizlilik')
      .setNameLocalizations({ 'en-US': 'privacy' })
      .setDescription('Liderlik tablosunda adının gizlenip gizlenmeyeceğini seç')
      .setDescriptionLocalizations({ 'en-US': 'Toggle hiding your name on the leaderboard' })
      .addStringOption((opt) =>
        opt
          .setName('durum')
          .setNameLocalizations({ 'en-US': 'mode' })
          .setDescription('Sıralamada gizlilik tercihi')
          .setDescriptionLocalizations({ 'en-US': 'Leaderboard privacy mode' })
          .setRequired(true)
          .addChoices(
            { name: 'Gizle (Anonim görün)', name_localizations: { 'en-US': 'Hide (Show as Anonymous)' }, value: 'hide' },
            { name: 'Göster (Adımla görün)', name_localizations: { 'en-US': 'Show (Display my name)' }, value: 'show' }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('bilgi')
      .setNameLocalizations({ 'en-US': 'info' })
      .setDescription('Pi_COİN hakkında bilgi ve rastgele bir Bilgi Kartı gör')
      .setDescriptionLocalizations({ 'en-US': 'Learn about Pi_COİN and read a random lore fact card' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('yardim-menu')
      .setNameLocalizations({ 'en-US': 'help' })
      .setDescription('Tüm /pi komutlarının kısa rehberini gör')
      .setDescriptionLocalizations({ 'en-US': 'View the command guide for /pi' })
  );

async function execute(interaction, { service = economyService } = {}) {
  const sub = interaction.options.getSubcommand();
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';
  const cur = economyConfig.CURRENCY;
  const userAcct = formatDiscordAcct(interaction.user.id);

  // Komut kanalı zorunluluğu (gunluk, gonder, siralama)
  if (COMMAND_CHANNEL_ONLY_SUBCOMMANDS.has(sub) && !isAllowedCommandChannel(interaction.channelId)) {
    return interaction.reply(buildWrongChannelReply(lang));
  }

  // 1. /pi bakiye
  if (sub === 'bakiye') {
    const wantPublic = Boolean(interaction.options.getBoolean('herkese-goster'));
    const canBePublic = wantPublic && isAllowedCommandChannel(interaction.channelId);

    const summary = await service.getBalanceSummary({
      acct: userAcct,
      member: interaction.member,
      guild: interaction.guild,
    });
    if (!summary.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(summary, lang),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const fact = service.getRandomFactCard(lang);
    const displayName = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
    const avatarUrl =
      typeof interaction.user.displayAvatarURL === 'function'
        ? interaction.user.displayAvatarURL({ extension: 'png', size: 128 })
        : null;

    const payload = buildBalanceCardPayload({
      summary,
      displayName,
      avatarUrl,
      fact,
      lang,
      ephemeral: !canBePublic,
    });

    return interaction.reply(payload);
  }

  // 2. /pi gunluk
  if (sub === 'gunluk') {
    const res = await service.claimDaily({
      acct: userAcct,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const nextUnix = Math.floor(res.nextDailyAt / 1000);
    const embed = new EmbedBuilder()
      .setTitle(isEn ? `${cur.EMOJI} Daily ${cur.NAME} Claimed!` : `${cur.EMOJI} Günlük ${cur.NAME} Ödülü Alındı!`)
      .setColor(COLOR_GREEN)
      .setDescription(
        isEn
          ? [
              `• **Earned:** \`+${formatPi(res.amount, 'en')}\` *(Base \`${formatNumber(res.baseAmount, 'en')}\` + Streak bonus \`${formatNumber(res.streakBonus, 'en')}\`)*`,
              `• **Current Streak:** 🔥 \`${res.streak}\` day(s)`,
              `• **New Balance:** \`${formatPi(res.balance, 'en')}\``,
              `• **Next Claim:** <t:${nextUnix}:R>`,
            ].join('\n')
          : [
              `• **Kazanılan:** \`+${formatPi(res.amount, 'tr')}\` *(Taban \`${formatNumber(res.baseAmount, 'tr')}\` + Seri bonusu \`${formatNumber(res.streakBonus, 'tr')}\`)*`,
              `• **Güncel Seri:** 🔥 \`${res.streak}\` gün`,
              `• **Yeni Bakiye:** \`${formatPi(res.balance, 'tr')}\``,
              `• **Sonraki Alım:** <t:${nextUnix}:R>`,
            ].join('\n')
      )
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.reply({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  }

  // 3. /pi yardim
  if (sub === 'yardim') {
    const res = await service.claimHelpPackage({
      acct: userAcct,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const nextUnix = Math.floor(res.nextAvailableAt / 1000);
    const embed = new EmbedBuilder()
      .setTitle(isEn ? '🎁 Help Package Received' : '🎁 Yardım Paketi Alındı')
      .setColor(COLOR_GREEN)
      .setDescription(
        isEn
          ? `• **Received:** \`+${formatPi(res.amount, 'en')}\`\n• **New Balance:** \`${formatPi(res.balance, 'en')}\`\n• **Next Eligible:** <t:${nextUnix}:R>`
          : `• **Alınan:** \`+${formatPi(res.amount, 'tr')}\`\n• **Yeni Bakiye:** \`${formatPi(res.balance, 'tr')}\`\n• **Sonraki Alım:** <t:${nextUnix}:R>`
      )
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.reply({
      embeds: [embed],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 4. /pi gonder
  if (sub === 'gonder') {
    const targetUser = interaction.options.getUser('kisi', true);
    const rawAmount = interaction.options.getInteger('miktar', true);

    if (targetUser.bot) {
      return interaction.reply({
        content: `${isEn ? '❌ You cannot send Pi_COİN to bots.' : '❌ Botlara Pi_COİN gönderemezsin.'}\n-# ${getDisclaimer(lang)}`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const quote = service.calculateTransferQuote(rawAmount);
    if (!quote.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(quote, lang),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const toAcct = formatDiscordAcct(targetUser.id);
    const recipientName = targetUser.globalName || targetUser.username || 'Üye';

    // Tutar 1.000'in üstündeyse "Onayla" düğmeli ephemeral önizleme
    if (quote.amount > BigInt(economyConfig.TRANSFER.CONFIRM_ABOVE || 1000)) {
      const token = service.createConfirmationToken({
        kind: 'transfer',
        ownerId: interaction.user.id,
        payload: {
          fromAcct: userAcct,
          toAcct,
          amount: quote.amount.toString(),
          recipientName,
          idempotencyKey: `discord:${interaction.id}`,
        },
      });

      const embed = new EmbedBuilder()
        .setTitle(isEn ? `⚠️ Confirm ${cur.NAME} Transfer` : `⚠️ ${cur.NAME} Transfer Onayı`)
        .setColor(COLOR_AMBER)
        .setDescription(
          isEn
            ? [
                `• **Recipient:** ${escapeEmbedText(recipientName, 64)}`,
                `• **Transfer Amount:** \`${formatPi(quote.amount, 'en')}\``,
                `• **Fee (${economyConfig.TRANSFER.FEE_PCT}%, to Treasury):** \`${formatPi(quote.fee, 'en')}\``,
                `• **Total Deducted From You:** \`${formatPi(quote.totalDeduction, 'en')}\``,
                '',
                'Press **Confirm** below to complete this transfer.',
              ].join('\n')
            : [
                `• **Alıcı:** ${escapeEmbedText(recipientName, 64)}`,
                `• **Gönderilecek Tutar:** \`${formatPi(quote.amount, 'tr')}\``,
                `• **Transfer Ücreti (%${economyConfig.TRANSFER.FEE_PCT}, Kasaya):** \`${formatPi(quote.fee, 'tr')}\``,
                `• **Senden Düşecek Toplam:** \`${formatPi(quote.totalDeduction, 'tr')}\``,
                '',
                'İşlemi tamamlamak için aşağıdaki **Onayla** düğmesine bas.',
              ].join('\n')
        )
        .setFooter({ text: getDisclaimer(lang) });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`eco_tr_ok:${token}`)
          .setLabel(isEn ? '✅ Confirm' : '✅ Onayla')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`eco_tr_no:${token}`)
          .setLabel(isEn ? '❌ Cancel' : '❌ İptal')
          .setStyle(ButtonStyle.Danger)
      );

      return interaction.reply({
        embeds: [embed],
        components: [row],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // 1.000 ve altı doğrudan gönderilir
    const res = await service.transfer({
      fromAcct: userAcct,
      toAcct,
      amount: quote.amount,
      fromMember: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `✅ ${cur.NAME} Transfer Complete` : `✅ ${cur.NAME} Transferi Tamamlandı`)
      .setColor(COLOR_GREEN)
      .setDescription(
        isEn
          ? `• **Recipient:** ${escapeEmbedText(recipientName, 64)}\n• **Sent:** \`${formatPi(res.amount, 'en')}\`\n• **Fee (to Treasury):** \`${formatPi(res.fee, 'en')}\`\n• **Your Balance:** \`${formatPi(res.senderBalance, 'en')}\``
          : `• **Alıcı:** ${escapeEmbedText(recipientName, 64)}\n• **Gönderilen:** \`${formatPi(res.amount, 'tr')}\`\n• **Ücret (Kasaya):** \`${formatPi(res.fee, 'tr')}\`\n• **Yeni Bakiye:** \`${formatPi(res.senderBalance, 'tr')}\``
      )
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.reply({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  }

  // 5. /pi siralama
  if (sub === 'siralama') {
    const period = interaction.options.getString('donem') || 'week';
    const lb = service.getLeaderboard({
      scope: 'networth',
      period,
      guild: interaction.guild,
      lang,
    });

    const periodTitle =
      period === 'month'
        ? isEn
          ? 'Monthly Net Worth Leaderboard'
          : 'Aylık Net Servet Sıralaması'
        : isEn
          ? 'Weekly Net Worth Leaderboard'
          : 'Haftalık Net Servet Sıralaması';

    const medals = ['🥇', '🥈', '🥉'];
    const lines =
      lb.items.length === 0
        ? [isEn ? '*No active accounts yet.*' : '*Henüz aktif hesap bulunmuyor.*']
        : lb.items.map((item) => {
            const prefix = medals[item.rank - 1] || `**#${item.rank}**`;
            const staffBadge = item.isStaff ? (isEn ? ' `🛡️ Staff`' : ' `🛡️ Yönetim`') : '';
            const safeLabel = escapeEmbedText(item.label, 48);
            return `${prefix} **${safeLabel}**${staffBadge} — 💎 \`${formatPi(item.netWorth, lang)}\``;
          });

    const staffNote = isEn
      ? '\n-# Staff accounts are excluded from leaderboard rewards and titles.'
      : '\n-# Yetkili/Yönetim hesapları liderlik ödül ve ünvanlarından hariçtir.';

    const embed = new EmbedBuilder()
      .setTitle(`${cur.EMOJI} ${periodTitle} (${lb.periodKey})`)
      .setColor(COLOR_PURPLE)
      .setDescription(`${lines.join('\n')}${staffNote}`)
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.reply({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  }

  // 6. /pi gecmis
  if (sub === 'gecmis') {
    const payload = buildHistoryPayload({
      userId: interaction.user.id,
      page: 1,
      lang,
      service,
    });
    return interaction.reply(payload);
  }

  // 7. /pi limit
  if (sub === 'limit') {
    const rawLimit = interaction.options.getInteger('miktar');
    const resetDefault = Boolean(interaction.options.getBoolean('varsayilan'));

    if (rawLimit === null && !resetDefault) {
      const summary = await service.getBalanceSummary({
        acct: userAcct,
        member: interaction.member,
        guild: interaction.guild,
      });
      if (!summary.ok) {
        return interaction.reply({
          content: formatEconomyErrorMessage(summary, lang),
          flags: MessageFlags.Ephemeral,
        });
      }
      const r = summary.responsible;
      const pendingLine = r.pendingLimitIncrease
        ? isEn
          ? `\n• **Pending Increase:** \`${formatPi(r.pendingLimitIncrease.amount, 'en')}\` (takes effect <t:${Math.floor(r.pendingLimitIncrease.effectiveAt / 1000)}:R>)`
          : `\n• **Bekleyen Artış:** \`${formatPi(r.pendingLimitIncrease.amount, 'tr')}\` (<t:${Math.floor(r.pendingLimitIncrease.effectiveAt / 1000)}:R> yürürlüğe girer)`
        : '';
      const embed = new EmbedBuilder()
        .setTitle(isEn ? '🛡️ Daily Game Loss Limit' : '🛡️ Günlük Oyun Kayıp Limiti')
        .setColor(COLOR_BLUE)
        .setDescription(
          (isEn
            ? `• **Current Limit:** \`${formatPi(r.dailyLossLimit, 'en')}\`\n• **Today's Net Loss:** \`${formatPi(r.netLossToday, 'en')}\`\n• **Remaining Budget:** \`${formatPi(r.remainingLossBudget, 'en')}\`${pendingLine}`
            : `• **Güncel Limit:** \`${formatPi(r.dailyLossLimit, 'tr')}\`\n• **Bugünkü Net Kayıp:** \`${formatPi(r.netLossToday, 'tr')}\`\n• **Kalan Bütçe:** \`${formatPi(r.remainingLossBudget, 'tr')}\`${pendingLine}`) +
            (isEn
              ? '\n\n*Decreasing your limit takes effect immediately; increasing takes 24 hours.*'
              : '\n\n*Limiti azaltmak anında etkilidir; artırmak 24 saat sonra yürürlüğe girer.*')
        )
        .setFooter({ text: getDisclaimer(lang) });

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    const res = await service.updateSettings({
      acct: userAcct,
      limit: resetDefault ? undefined : rawLimit,
      resetLimit: resetDefault,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    const r = res.responsible;
    let desc;
    if (res.limitMode === 'delayed_increase' && r.pendingLimitIncrease) {
      const effUnix = Math.floor(r.pendingLimitIncrease.effectiveAt / 1000);
      desc = isEn
        ? `⏳ Limit increase to \`${formatPi(r.pendingLimitIncrease.amount, 'en')}\` has been scheduled and will take effect <t:${effUnix}:R> (${economyConfig.RESPONSIBLE.LIMIT_INCREASE_DELAY_HOURS}h safety delay). Current limit remains \`${formatPi(r.dailyLossLimit, 'en')}\`.`
        : `⏳ Limitini \`${formatPi(r.pendingLimitIncrease.amount, 'tr')}\` seviyesine yükseltme talebin alındı; güvenlik gereği ${economyConfig.RESPONSIBLE.LIMIT_INCREASE_DELAY_HOURS} saat sonra (<t:${effUnix}:R>) yürürlüğe girecek. Güncel limit: \`${formatPi(r.dailyLossLimit, 'tr')}\`.`;
    } else {
      desc = isEn
        ? `✅ Your daily game loss limit is now \`${formatPi(r.dailyLossLimit, 'en')}\` (effective immediately).`
        : `✅ Günlük oyun kayıp limitin anında \`${formatPi(r.dailyLossLimit, 'tr')}\` olarak güncellendi.`;
    }

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '🛡️ Daily Loss Limit Updated' : '🛡️ Günlük Kayıp Limiti Güncellendi')
      .setColor(COLOR_GREEN)
      .setDescription(desc)
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  // 8. /pi mola
  if (sub === 'mola') {
    const hours = interaction.options.getInteger('sure', true);
    const labelMap = {
      1: isEn ? '1 hour' : '1 saat',
      24: isEn ? '24 hours' : '24 saat',
      168: isEn ? '7 days' : '7 gün',
      720: isEn ? '30 days' : '30 gün',
    };

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '⏸️ Confirm Responsible Gaming Break' : '⏸️ Sorumlu Oyun Molası Onayı')
      .setColor(COLOR_AMBER)
      .setDescription(
        isEn
          ? [
              `You are about to lock **games of chance** on your account for **${labelMap[hours] || `${hours}h`}**.`,
              '',
              '⚠️ **Important:** Once started, a break **CANNOT be cancelled or shortened** until it expires naturally.',
              '✅ Your wallet, daily rewards, transfers, and market remain accessible.',
            ].join('\n')
          : [
              `Hesabında **şans oyunlarını** **${labelMap[hours] || `${hours} saat`}** boyunca kilitlemek üzeresin.`,
              '',
              '⚠️ **Önemli:** Mola başlatıldığında süre dolana kadar **GERİ ALINAMAZ ve kısaltılamaz**.',
              '✅ Cüzdanın, günlük ödüllerin, transferlerin ve borsa açık kalır.',
            ].join('\n')
      )
      .setFooter({ text: getDisclaimer(lang) });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`eco_brk_ok:${interaction.user.id}:${hours}`)
        .setLabel(isEn ? '✅ Start Break' : '✅ Molayı Başlat')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`eco_brk_no:${interaction.user.id}`)
        .setLabel(isEn ? '❌ Cancel' : '❌ Vazgeç')
        .setStyle(ButtonStyle.Secondary)
    );

    return interaction.reply({
      embeds: [embed],
      components: [row],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 9. /pi gizlilik
  if (sub === 'gizlilik') {
    const mode = interaction.options.getString('durum', true);
    const hide = mode === 'hide';

    const res = await service.updateSettings({
      acct: userAcct,
      privacyHidden: hide,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '🔒 Leaderboard Privacy Updated' : '🔒 Sıralama Gizliliği Güncellendi')
      .setColor(COLOR_BLUE)
      .setDescription(
        hide
          ? isEn
            ? '✅ Your name is now **hidden** on the leaderboard (`Anonymous #N`).'
            : '✅ Adın artık liderlik tablosunda **gizli** (`Anonim #N` olarak görünür).'
          : isEn
            ? '✅ Your name is now **visible** on the leaderboard.'
            : '✅ Adın artık liderlik tablosunda **görünür**.'
      )
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  // 10. /pi bilgi
  if (sub === 'bilgi') {
    const fact = service.getRandomFactCard(lang);
    const payload = buildInfoCardPayload({ userId: interaction.user.id, fact, lang });
    return interaction.reply(payload);
  }

  // 11. /pi yardim-menu
  const guide = isEn
    ? [
        `• \`/pi balance [public]\` — View wallet, P/L, streak, limits & fact card`,
        `• \`/pi daily\` — Claim daily reward *(commands channel)*`,
        `• \`/pi help-package\` — 500 Pi help package if net worth < 200 Pi`,
        `• \`/pi send <user> <amount>\` — Send Pi_COİN *(commands channel)*`,
        `• \`/pi leaderboard [period]\` — Top 10 net worth *(commands channel)*`,
        `• \`/pi history\` — Last 15 ledger movements`,
        `• \`/pi limit [amount|reset-default]\` — Manage daily game loss limit`,
        `• \`/pi break <duration>\` — Start an irreversible game break`,
        `• \`/pi privacy <mode>\` — Hide/show your name on the leaderboard`,
        `• \`/pi info\` — Learn about Pi_COİN & lore facts`,
        '',
        `ℹ️ ${getPiNetworkNote('en')}`,
      ].join('\n')
    : [
        `• \`/pi bakiye [herkese-goster]\` — Cüzdan, kâr/zarar, seri, limit ve bilgi kartı`,
        `• \`/pi gunluk\` — Günlük ödülünü al *(komut kanalında)*`,
        `• \`/pi yardim\` — Net servet 200 Pi altındaysa 500 Pi yardım paketi`,
        `• \`/pi gonder <kisi> <miktar>\` — Başka üyeye Pi_COİN gönder *(komut kanalında)*`,
        `• \`/pi siralama [donem]\` — Net servet ilk 10 *(komut kanalında)*`,
        `• \`/pi gecmis\` — Son 15 hareketin (sayfalı)`,
        `• \`/pi limit [miktar|varsayilan]\` — Günlük şans oyunu kayıp limitin`,
        `• \`/pi mola <sure>\` — Geri alınamaz şans oyunları molası`,
        `• \`/pi gizlilik <durum>\` — Sıralamada adını gizle/göster`,
        `• \`/pi bilgi\` — Pi_COİN hakkında bilgi ve rastgele Bilgi Kartı`,
        '',
        `ℹ️ ${getPiNetworkNote('tr')}`,
      ].join('\n');

  const embed = new EmbedBuilder()
    .setTitle(isEn ? `📘 ${cur.NAME} Command Guide` : `📘 ${cur.NAME} Komut Rehberi`)
    .setColor(COLOR_BLUE)
    .setDescription(guide)
    .setFooter({ text: getDisclaimer(lang) });

  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
}

module.exports = {
  data,
  execute,
  COMMAND_CHANNEL_ONLY_SUBCOMMANDS,
  isAllowedCommandChannel,
};
