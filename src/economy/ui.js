/**
 * Pi_COİN Discord Arayüz (Components V2 + Embed) ve Etkileşim Yardımcıları (src/economy/ui.js)
 *
 * - /aktivitem görsel dilini ve Components V2 ContainerBuilder / SeparatorBuilder yapısını yeniden kullanır.
 * - Her kullanıcıya dönük metin ve altbilgide kapalı devre sanal para ibaresini zorunlu olarak ekler.
 * - Tüm 'eco_*' buton etkileşimlerini (transfer onayı, mola onayı, geçmiş sayfalama, bilgi yenileme,
 *   Developer bakiye düzeltme iki adımlı onayı) güvenli sahip/yetki kontrolüyle işler.
 */

const discordJs = require('discord.js');
const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = discordJs;

const rootConfig = require('../../config');
const economyConfig = require('../../config/economy.config');
const { resolveLang } = require('../utils/i18n');
const { escapeEmbedText } = require('../utils/inputSanitizer');
const { formatNumber, formatPi, formatSignedPi, toBigIntStrict } = require('./money');
const {
  economyService: defaultEconomyService,
  formatDiscordAcct,
  isStrictEconomyDeveloper,
} = require('./index');

const ECO_BTN_PREFIX = 'eco_';
const COLOR_GREEN = 0x2ECC71;
const COLOR_RED = 0xE74C3C;
const COLOR_BLUE = 0x3498DB;
const COLOR_PURPLE = 0x9B59B6;
const COLOR_AMBER = 0xF39C12;

/**
 * Kurulu discord.js sürümünün Components V2 bileşenlerini destekleyip desteklemediğini kontrol eder.
 */
function supportsComponentsV2(djs = discordJs) {
  return Boolean(
    djs &&
      typeof djs.ContainerBuilder === 'function' &&
      typeof djs.TextDisplayBuilder === 'function' &&
      typeof djs.SectionBuilder === 'function' &&
      typeof djs.ThumbnailBuilder === 'function' &&
      typeof djs.SeparatorBuilder === 'function' &&
      djs.SeparatorSpacingSize &&
      djs.MessageFlags &&
      typeof djs.MessageFlags.IsComponentsV2 === 'number'
  );
}

/**
 * Zorunlu sanal oyun parası altbilgi metnini dile göre döndürür (İlke 1).
 */
function getDisclaimer(lang = 'tr') {
  return lang === 'en' ? economyConfig.DISCLAIMERS.EN : economyConfig.DISCLAIMERS.TR;
}

/**
 * Pi Network ilişkisi yoktur notunu dile göre döndürür.
 */
function getPiNetworkNote(lang = 'tr') {
  return lang === 'en' ? economyConfig.DISCLAIMERS.PI_NETWORK_EN : economyConfig.DISCLAIMERS.PI_NETWORK_TR;
}

/**
 * CustomId'nin ekonomi butonlarına ait olup olmadığını kontrol eder.
 */
function isEconomyCustomId(customId) {
  return typeof customId === 'string' && customId.startsWith(ECO_BTN_PREFIX);
}

/**
 * Ekonomi hata kodunu kullanıcı dostu TR/EN metne çevirir (sanal para ibaresi dahil).
 */
function formatEconomyErrorMessage(res, lang = 'tr') {
  const isEn = lang === 'en';
  const code = res?.code || 'VALIDATION_ERROR';
  let body;

  switch (code) {
    case 'ACCOUNT_NOT_ELIGIBLE':
      body = isEn
        ? '❌ Your account is not eligible for this action (you must be a registered member without an active suspension or ban).'
        : '❌ Hesabın bu işlem için uygun değil (kayıtlı üye olmalı, Askıda veya Yasaklı olmamalısın).';
      break;
    case 'ACCOUNT_FROZEN':
      body = isEn
        ? '🧊 This Pi_COİN account is currently frozen (read-only mode).'
        : '🧊 Bu Pi_COİN hesabı şu an dondurulmuş durumda (yalnızca okuma açık).';
      break;
    case 'INSUFFICIENT_FUNDS':
      body = isEn
        ? '❌ Insufficient Pi_COİN balance for this operation.'
        : '❌ Bu işlem için Pi_COİN bakiyen yetersiz.';
      break;
    case 'INVALID_AMOUNT':
      body = isEn
        ? '❌ Please enter a valid positive whole number amount.'
        : '❌ Lütfen geçerli bir pozitif tam sayı tutar gir.';
      break;
    case 'NEW_MEMBER':
      body = isEn
        ? `🕒 New members cannot make transfers during their first ${economyConfig.NEW_MEMBER_HOURS} hours after registration.`
        : `🕒 Yeni üyeler kayıttan sonraki ilk ${economyConfig.NEW_MEMBER_HOURS} saat boyunca transfer yapamaz.`;
      break;
    case 'COOLDOWN': {
      const nextUnix = res?.nextDailyAt
        ? Math.floor(res.nextDailyAt / 1000)
        : res?.nextAvailableAt
          ? Math.floor(res.nextAvailableAt / 1000)
          : null;
      const timeHint = nextUnix ? ` (<t:${nextUnix}:R>)` : '';
      body = isEn
        ? `⏳ You need to wait before doing this again${timeHint}.`
        : `⏳ Bu işlemi tekrar yapabilmek için beklemelisin${timeHint}.`;
      break;
    }
    case 'LIMIT_REACHED':
      if (res?.reason === 'NETWORTH_ABOVE_THRESHOLD') {
        body = isEn
          ? `ℹ️ The help package is only available when your net worth is below ${formatPi(economyConfig.HELP_PACKAGE.THRESHOLD_NETWORTH, 'en')}.`
          : `ℹ️ Yardım paketi yalnızca net servetin ${formatPi(economyConfig.HELP_PACKAGE.THRESHOLD_NETWORTH, 'tr')} altındayken alınabilir.`;
      } else if (res?.reason === 'FAUCET_DAILY_CAP') {
        body = isEn
          ? '⚠️ Today’s global reward pool limit has been reached. Please try again tomorrow.'
          : '⚠️ Bugünkü sunucu geneli ödül dağıtım sınırı doldu. Yarın tekrar dene.';
      } else if (res?.reason === 'PAIR_DAILY_NET_CAP') {
        body = isEn
          ? '⚠️ You reached the daily net transfer limit with this recipient.'
          : '⚠️ Bu kişiyle bugünkü karşılıklı net transfer sınırına ulaştın.';
      } else {
        body = isEn
          ? '⚠️ You have reached the daily limit for this action.'
          : '⚠️ Bu işlem için günlük limite ulaştın.';
      }
      break;
    case 'ON_BREAK': {
      const untilUnix = res?.breakUntil ? Math.floor(res.breakUntil / 1000) : null;
      body = isEn
        ? `⏸️ You are currently on a responsible gaming break${untilUnix ? ` until <t:${untilUnix}:R>` : ''}. Breaks cannot be shortened or cancelled.`
        : `⏸️ Şu an aktif bir oyun molasındasın${untilUnix ? ` (bitiş: <t:${untilUnix}:R>)` : ''}. Mola kısaltılamaz veya geri alınamaz.`;
      break;
    }
    case 'LOSS_LIMIT_REACHED':
      body = isEn
        ? '🛡️ You reached your daily game loss limit. Games unlock at 00:00 (Europe/Istanbul).'
        : '🛡️ Günlük oyun kayıp limitine ulaştın. Oyunlar yarın 00:00 (Europe/Istanbul) itibarıyla tekrar açılır.';
      break;
    case 'ECONOMY_WRITE_LOCKED':
      body = isEn
        ? '⚠️ Economy write operations are temporarily locked for safety audit. Read-only queries still work.'
        : '⚠️ Ekonomi yazma işlemleri güvenlik denetimi nedeniyle geçici olarak kilitlidir. Okuma sorguları çalışır.';
      break;
    default:
      body = isEn
        ? `❌ Operation could not be completed (${code}).`
        : `❌ İşlem tamamlanamadı (${code}).`;
  }

  return `${body}\n-# ${getDisclaimer(lang)}`;
}

/**
 * Defter işlem türünü TR/EN okunabilir etikete çevirir.
 */
function getLedgerTypeLabel(type, lang = 'tr') {
  const isEn = lang === 'en';
  const map = {
    // Yeni kararlı banka tür kodları
    start_balance: isEn ? 'Welcome Balance' : 'Başlangıç Bakiyesi',
    daily: isEn ? 'Daily Reward' : 'Günlük Ödül',
    help: isEn ? 'Help Package' : 'Yardım Paketi',
    transfer_in: isEn ? 'Transfer Received' : 'Gelen Transfer',
    transfer_out: isEn ? 'Transfer Sent' : 'Giden Transfer',
    transfer_fee: isEn ? 'Transfer Fee' : 'Transfer Ücreti',
    market_buy: isEn ? 'Market Buy' : 'Borsa Alış',
    market_sell: isEn ? 'Market Sell' : 'Borsa Satış',
    market_fee: isEn ? 'Market Fee' : 'Borsa Komisyonu',
    market_tax: isEn ? 'Profit Tax' : 'Kâr Vergisi',
    dividend: isEn ? 'Dividend' : 'Temettü',
    game_coinflip: isEn ? 'Coin Flip' : 'Yazı-Tura',
    game_slot: isEn ? 'Piyade Slots' : 'Piyade Slot',
    game_blackjack: isEn ? 'Blackjack' : 'Blackjack',
    game_rocket: isEn ? 'Crown Rocket' : 'Taç Roketi',
    game_mines: isEn ? 'Mines' : 'Mayın',
    game_wheel: isEn ? 'Crown Wheel' : 'Taç Çarkı',
    game_wheel_free: isEn ? 'Daily Free Wheel' : 'Günlük Bedava Çark',
    game_lottery: isEn ? 'Weekly Lottery' : 'Haftalık Piyango',
    game_scratch: isEn ? 'Piyade Scratch' : 'Piyade Kazı Kazan',
    game_duel: isEn ? 'Duel' : 'Düello',
    game_other: isEn ? 'Chance Game' : 'Şans Oyunu',
    admin_adjust: isEn ? 'Admin Adjustment' : 'Yönetici Düzeltmesi',
    admin_break_reset: isEn ? 'Admin Break Reset' : 'Yönetici Mola Sıfırlama',
    account_delete: isEn ? 'Account Closure Burn' : 'Hesap Kapanış Yakımı',
    // Geriye dönük iç tür eşlemeleri
    'faucet.start': isEn ? 'Welcome Balance' : 'Başlangıç Bakiyesi',
    'faucet.daily': isEn ? 'Daily Reward' : 'Günlük Ödül',
    'faucet.help': isEn ? 'Help Package' : 'Yardım Paketi',
    'faucet.wheel': isEn ? 'Daily Free Wheel' : 'Günlük Bedava Çark',
    transfer: isEn ? 'Transfer' : 'Transfer',
    'fee.transfer': isEn ? 'Transfer Fee' : 'Transfer Ücreti',
    'game.bet': isEn ? 'Game Bet' : 'Oyun Bahsi',
    'game.win': isEn ? 'Game Win' : 'Oyun Kazancı',
    'game.refund': isEn ? 'Game Refund' : 'Oyun İadesi',
    'game.settle': isEn ? 'Game Settlement' : 'Oyun Kasa Aktarımı',
    'fee.lottery': isEn ? 'Lottery Fee' : 'Piyango Payı',
    'fee.duel': isEn ? 'Duel Fee' : 'Düello Komisyonu',
    'market.buy': isEn ? 'Market Buy' : 'Borsa Alış',
    'market.sell': isEn ? 'Market Sell' : 'Borsa Satış',
    'admin.adjust': isEn ? 'Admin Adjustment' : 'Yönetici Düzeltmesi',
    'admin.break.reset': isEn ? 'Admin Break Reset' : 'Yönetici Mola Sıfırlama',
    'account.delete.burn': isEn ? 'Account Closure Burn' : 'Hesap Kapanış Yakımı',
  };
  return map[type] || type;
}

/**
 * /pi bakiye kartını Components V2 Container (veya destek yoksa Embed) olarak üretir.
 */
function buildBalanceCardPayload({
  summary,
  displayName,
  avatarUrl = null,
  fact = null,
  lang = 'tr',
  ephemeral = true,
  useV2 = supportsComponentsV2(),
}) {
  const isEn = lang === 'en';
  const safeName = escapeEmbedText(displayName || (isEn ? 'Member' : 'Üye'), 64) || 'Üye';
  const cur = economyConfig.CURRENCY;

  const todayNet = toBigIntStrict(summary.pnl.today.net, { allowZero: true, allowNegative: true });
  const accentColor = todayNet >= 0n ? COLOR_GREEN : COLOR_RED;

  const titleText = isEn
    ? `${cur.EMOJI} ${cur.NAME} Wallet & Summary`
    : `${cur.EMOJI} ${cur.NAME} Cüzdan ve Özet`;

  const balancesBlock = isEn
    ? [
        `${cur.EMOJI} **Wallet:** \`${formatPi(summary.wallet, 'en', cur.SHORT)}\``,
        `📈 **Portfolio:** \`${formatPi(summary.portfolio, 'en', cur.SHORT)}\``,
        `💎 **Net Worth:** \`${formatPi(summary.netWorth, 'en', cur.SHORT)}\``,
        ...(summary.status === 'frozen' ? ['🧊 **Status:** `FROZEN (Read-only)`'] : []),
      ].join('\n')
    : [
        `${cur.EMOJI} **Cüzdan:** \`${formatPi(summary.wallet, 'tr', cur.SHORT)}\``,
        `📈 **Portföy:** \`${formatPi(summary.portfolio, 'tr', cur.SHORT)}\``,
        `💎 **Net Servet:** \`${formatPi(summary.netWorth, 'tr', cur.SHORT)}\``,
        ...(summary.status === 'frozen' ? ['🧊 **Durum:** `DONDURULMUŞ (Sadece okuma)`'] : []),
      ].join('\n');

  const pToday = summary.pnl.today;
  const pWeek = summary.pnl.week7;
  const pTotal = summary.pnl.total;

  const pnlHeadline = isEn
    ? `📊 **Profit / Loss**\n• **Today:** ${formatSignedPi(pToday.net, 'en')} | **7 Days:** ${formatSignedPi(pWeek.net, 'en')} | **Total:** ${formatSignedPi(pTotal.net, 'en')}`
    : `📊 **Kâr / Zarar**\n• **Bugün:** ${formatSignedPi(pToday.net, 'tr')} | **7 Gün:** ${formatSignedPi(pWeek.net, 'tr')} | **Toplam:** ${formatSignedPi(pTotal.net, 'tr')}`;

  const feesNeg = -toBigIntStrict(pTotal.fees, { allowZero: true, allowNegative: false });
  const pnlBreakdown = isEn
    ? [
        `• 🎰 Games: ${formatSignedPi(pTotal.games, 'en')} • 📊 Market: ${formatSignedPi(pTotal.market, 'en')}`,
        `• 🎁 Rewards: ${formatSignedPi(pTotal.rewards, 'en')} • 💸 Fees: ${formatSignedPi(feesNeg, 'en')}`,
        `• 🔁 Transfers (Net, excl. P/L): ${formatSignedPi(pTotal.transfersNet, 'en')}`,
      ].join('\n')
    : [
        `• 🎰 Oyunlar: ${formatSignedPi(pTotal.games, 'tr')} • 📊 Borsa: ${formatSignedPi(pTotal.market, 'tr')}`,
        `• 🎁 Ödüller: ${formatSignedPi(pTotal.rewards, 'tr')} • 💸 Ücretler: ${formatSignedPi(feesNeg, 'tr')}`,
        `• 🔁 Transfer (Net, K/Z hariç): ${formatSignedPi(pTotal.transfersNet, 'tr')}`,
      ].join('\n');

  const dailyUnix = Math.floor((Number(summary.daily.nextDailyAt) || Date.now()) / 1000);
  const dailyLine = summary.daily.claimedToday
    ? isEn
      ? `🔥 **Daily Streak:** \`${summary.daily.streak}\` • Next claim: <t:${dailyUnix}:R>`
      : `🔥 **Günlük Seri:** \`${summary.daily.streak}\` • Sonraki alım: <t:${dailyUnix}:R>`
    : isEn
      ? `🔥 **Daily Streak:** \`${summary.daily.streak}\` • ✅ Daily reward ready (\`/pi daily\`)`
      : `🔥 **Günlük Seri:** \`${summary.daily.streak}\` • ✅ Günlük ödül hazır (\`/pi gunluk\`)`;

  const resp = summary.responsible;
  const limitPendingText = resp.pendingLimitIncrease
    ? isEn
      ? ` *(pending ${formatPi(resp.pendingLimitIncrease.amount, 'en')} <t:${Math.floor(resp.pendingLimitIncrease.effectiveAt / 1000)}:R>)*`
      : ` *(bekleyen ${formatPi(resp.pendingLimitIncrease.amount, 'tr')} <t:${Math.floor(resp.pendingLimitIncrease.effectiveAt / 1000)}:R>)*`
    : '';
  const breakText = resp.onBreak && resp.breakUntil
    ? isEn
      ? `⏸️ Active until <t:${Math.floor(resp.breakUntil / 1000)}:R>`
      : `⏸️ Aktif (<t:${Math.floor(resp.breakUntil / 1000)}:R>)`
    : isEn
      ? 'None'
      : 'Yok';

  const responsibleLine = isEn
    ? `🛡️ **Daily Loss Limit:** \`${formatPi(resp.dailyLossLimit, 'en')}\`${limitPendingText} • **Break:** ${breakText}`
    : `🛡️ **Günlük Kayıp Limiti:** \`${formatPi(resp.dailyLossLimit, 'tr')}\`${limitPendingText} • **Mola:** ${breakText}`;

  const factLine = fact
    ? isEn
      ? `💡 **Did you know?** ${fact.text}`
      : `💡 **Biliyor muydun?** ${fact.text}`
    : null;

  const disclaimerLine = `-# ${getDisclaimer(lang)}`;

  if (useV2) {
    const {
      ContainerBuilder,
      TextDisplayBuilder,
      SectionBuilder,
      ThumbnailBuilder,
      SeparatorBuilder,
      SeparatorSpacingSize,
    } = discordJs;

    const container = new ContainerBuilder().setAccentColor(accentColor);
    const headerContent = `### ${titleText}\n👤 **${safeName}**`;
    if (avatarUrl) {
      container.addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerContent))
          .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl))
      );
    } else {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerContent));
    }

    container
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(balancesBlock))
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${pnlHeadline}\n${pnlBreakdown}`))
      .addSeparatorComponents(
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small)
      )
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
          [dailyLine, responsibleLine, ...(factLine ? ['', factLine] : []), disclaimerLine].join('\n')
        )
      );

    return {
      components: [container],
      flags: ephemeral
        ? MessageFlags.Ephemeral | MessageFlags.IsComponentsV2
        : MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] },
    };
  }

  // Embed yedeği (Components V2 desteklenmeyen ortamlarda)
  const embed = new EmbedBuilder()
    .setTitle(titleText)
    .setColor(accentColor)
    .setDescription(
      [
        `👤 **${safeName}**`,
        '━━━━━━━━━━━━━━━━━━━━',
        balancesBlock,
        '━━━━━━━━━━━━━━━━━━━━',
        pnlHeadline,
        pnlBreakdown,
        '━━━━━━━━━━━━━━━━━━━━',
        dailyLine,
        responsibleLine,
        ...(factLine ? ['', factLine] : []),
      ]
        .join('\n')
        .slice(0, 4096)
    )
    .setFooter({ text: getDisclaimer(lang) });

  if (avatarUrl) {
    embed.setThumbnail(avatarUrl);
  }

  return {
    embeds: [embed],
    ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
    allowedMentions: { parse: [] },
  };
}

/**
 * Geçmiş sayfasını Embed + sayfalama butonlarıyla oluşturur.
 */
function buildHistoryPayload({ userId, historyRes, page = 1, lang = 'tr', service = defaultEconomyService }) {
  const isEn = lang === 'en';
  const cur = economyConfig.CURRENCY;
  const pageSize = 15;
  const safePage = Math.max(1, Number(page) || 1);

  // Sayfalama için en fazla safePage * pageSize + 1 kayıt çek
  const acct = formatDiscordAcct(userId);
  const full = historyRes || service.getHistory(acct, { limit: Math.min(50, safePage * pageSize + 1) });
  const allItems = full.items || [];
  const start = (safePage - 1) * pageSize;
  const slice = allItems.slice(start, start + pageSize);
  const hasPrev = safePage > 1;
  const hasNext = allItems.length > start + pageSize || Boolean(full.hasMore && slice.length === pageSize);

  const lines =
    slice.length === 0
      ? [isEn ? '*No ledger movements found yet.*' : '*Henüz kayıtlı bir hareket bulunmuyor.*']
      : slice.map((item) => {
          const unix = Math.floor((Number(item.ts) || 0) / 1000);
          const label = getLedgerTypeLabel(item.type, lang);
          const signedVal = item.signedAmount !== undefined ? item.signedAmount : item.amount;
          const signedStr = formatSignedPi(signedVal, lang, { includeUnit: true, unit: cur.SHORT });
          const refPart = item.ref ? ` (${escapeEmbedText(item.ref, 32)})` : '';
          const rowId = item.id ?? item.seq;
          return `\`#${rowId}\` ${signedStr} — **${label}**${refPart} • <t:${unix}:R>`;
        });

  const embed = new EmbedBuilder()
    .setTitle(
      isEn
        ? `📜 ${cur.NAME} Transaction History (Page ${safePage})`
        : `📜 ${cur.NAME} Hesap Geçmişi (Sayfa ${safePage})`
    )
    .setColor(COLOR_BLUE)
    .setDescription(lines.join('\n').slice(0, 4096))
    .setFooter({ text: getDisclaimer(lang) });

  const components = [];
  if (hasPrev || hasNext) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`eco_hist:${userId}:${safePage - 1}`)
          .setLabel(isEn ? '◀ Previous' : '◀ Önceki')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(!hasPrev),
        new ButtonBuilder()
          .setCustomId(`eco_hist:${userId}:${safePage + 1}`)
          .setLabel(isEn ? 'Next ▶' : 'Sonraki ▶')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(!hasNext)
      )
    );
  }

  return {
    embeds: [embed],
    components,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

/**
 * /pi bilgi kartını üretir (Pi_COİN nedir + Pi Network notu + rastgele bilgi kartı).
 */
function buildInfoCardPayload({ userId, fact, lang = 'tr' }) {
  const isEn = lang === 'en';
  const cur = economyConfig.CURRENCY;

  const desc = isEn
    ? [
        `**What is ${cur.NAME}?**`,
        `${cur.EMOJI} **${cur.NAME}** (\`${cur.SHORT}\`) is the closed-loop virtual community currency of **${rootConfig.BRAND_NAME}**.`,
        '',
        `• **No Real Value:** ${getDisclaimer('en')}`,
        `• **Independent:** ${getPiNetworkNote('en')}`,
        `• **No Buy/Cashout:** ${cur.NAME} cannot be purchased, sold, or converted into real money, Robux, or any external asset.`,
        '',
        fact ? `💡 **Did you know?** *(Rarity: \`${fact.rarity}\`)*\n> ${fact.text}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    : [
        `**${cur.NAME} Nedir?**`,
        `${cur.EMOJI} **${cur.NAME}** (\`${cur.SHORT}\`), **${rootConfig.BRAND_NAME}** topluluğunun kapalı devre sanal oyun birimidir.`,
        '',
        `• **Gerçek Değeri Yoktur:** ${getDisclaimer('tr')}`,
        `• **Bağımsızdır:** ${getPiNetworkNote('tr')}`,
        `• **Alım/Satım/Çekim Yok:** ${cur.NAME} gerçek paraya, Robux'a veya herhangi bir dış varlığa çevrilemez ve satılamaz.`,
        '',
        fact ? `💡 **Biliyor muydun?** *(Nadirlik: \`${fact.rarity}\`)*\n> ${fact.text}` : '',
      ]
        .filter(Boolean)
        .join('\n');

  const embed = new EmbedBuilder()
    .setTitle(isEn ? `${cur.EMOJI} About ${cur.NAME}` : `${cur.EMOJI} ${cur.NAME} Hakkında`)
    .setColor(COLOR_PURPLE)
    .setDescription(desc)
    .setFooter({ text: getDisclaimer(lang) });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`eco_fact:${userId}:${fact?.id || 'none'}`)
      .setLabel(isEn ? '🎲 Another Fact' : '🎲 Başka Bilgi')
      .setStyle(ButtonStyle.Secondary)
  );

  return {
    embeds: [embed],
    components: [row],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

/**
 * Tüm 'eco_*' buton etkileşimlerini yönetir.
 */
async function handleEconomyButton(interaction, { service = defaultEconomyService } = {}) {
  const customId = String(interaction.customId || '');
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';
  const cur = economyConfig.CURRENCY;

  // 1. Transfer > 1000 Onayla: eco_tr_ok:<token>
  if (customId.startsWith('eco_tr_ok:')) {
    const token = customId.slice('eco_tr_ok:'.length);
    const consumed = service.consumeConfirmationToken(token, {
      kind: 'transfer',
      ownerId: interaction.user.id,
    });

    if (!consumed.ok) {
      return interaction.update({
        content:
          consumed.reason === 'NOT_OWNER'
            ? isEn
              ? `❌ Only the sender can confirm this transfer.\n-# ${getDisclaimer('en')}`
              : `❌ Bu transferi yalnızca gönderen kişi onaylayabilir.\n-# ${getDisclaimer('tr')}`
            : isEn
              ? `⌛ This transfer confirmation has expired or was already used.\n-# ${getDisclaimer('en')}`
              : `⌛ Bu transfer onayının süresi doldu veya zaten işlendi.\n-# ${getDisclaimer('tr')}`,
        embeds: [],
        components: [],
      });
    }

    const p = consumed.payload;
    const res = await service.transfer({
      fromAcct: p.fromAcct,
      toAcct: p.toAcct,
      amount: p.amount,
      fromMember: interaction.member,
      guild: interaction.guild,
      idempotencyKey: p.idempotencyKey,
    });

    if (!res.ok) {
      return interaction.update({
        content: formatEconomyErrorMessage(res, lang),
        embeds: [],
        components: [],
      });
    }

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `✅ ${cur.NAME} Transfer Complete` : `✅ ${cur.NAME} Transferi Tamamlandı`)
      .setColor(COLOR_GREEN)
      .setDescription(
        isEn
          ? `• **Recipient:** ${escapeEmbedText(p.recipientName, 64)}\n• **Sent:** \`${formatPi(res.amount, 'en')}\`\n• **Fee (to Treasury):** \`${formatPi(res.fee, 'en')}\`\n• **New Balance:** \`${formatPi(res.senderBalance, 'en')}\``
          : `• **Alıcı:** ${escapeEmbedText(p.recipientName, 64)}\n• **Gönderilen:** \`${formatPi(res.amount, 'tr')}\`\n• **Ücret (Kasaya):** \`${formatPi(res.fee, 'tr')}\`\n• **Yeni Bakiye:** \`${formatPi(res.senderBalance, 'tr')}\``
      )
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.update({ content: '', embeds: [embed], components: [] });
  }

  // 2. Transfer İptal: eco_tr_no:<token>
  if (customId.startsWith('eco_tr_no:')) {
    const token = customId.slice('eco_tr_no:'.length);
    service.cancelConfirmationToken(token, { ownerId: interaction.user.id });
    return interaction.update({
      content: isEn
        ? `❌ Transfer cancelled.\n-# ${getDisclaimer('en')}`
        : `❌ Transfer iptal edildi.\n-# ${getDisclaimer('tr')}`,
      embeds: [],
      components: [],
    });
  }

  // 3. Mola Onay: eco_brk_ok:<userId>:<hours>
  if (customId.startsWith('eco_brk_ok:')) {
    const [, ownerId, rawHours] = customId.split(':');
    if (ownerId !== interaction.user.id) {
      return interaction.reply({
        content: isEn
          ? `❌ Only the command owner can confirm this break.\n-# ${getDisclaimer('en')}`
          : `❌ Bu molayı yalnızca komutu kullanan kişi onaylayabilir.\n-# ${getDisclaimer('tr')}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    const res = await service.takeBreak({
      acct: formatDiscordAcct(interaction.user.id),
      hours: Number(rawHours),
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.update({
        content: formatEconomyErrorMessage(res, lang),
        embeds: [],
        components: [],
      });
    }

    const untilUnix = Math.floor(res.breakUntil / 1000);
    const embed = new EmbedBuilder()
      .setTitle(isEn ? '⏸️ Responsible Gaming Break Active' : '⏸️ Sorumlu Oyun Molası Başlatıldı')
      .setColor(COLOR_AMBER)
      .setDescription(
        isEn
          ? `Games of chance are now locked until <t:${untilUnix}:F> (<t:${untilUnix}:R>).\nThis break **cannot be shortened or undone**. Wallet and market remain accessible.`
          : `Şans oyunları <t:${untilUnix}:F> (<t:${untilUnix}:R>) tarihine kadar kilitlendi.\nBu mola **kısaltılamaz ve geri alınamaz**. Cüzdan ve borsa açık kalır.`
      )
      .setFooter({ text: getDisclaimer(lang) });

    return interaction.update({ content: '', embeds: [embed], components: [] });
  }

  // 4. Mola Vazgeç: eco_brk_no:<userId>
  if (customId.startsWith('eco_brk_no:')) {
    const ownerId = customId.slice('eco_brk_no:'.length);
    if (ownerId !== interaction.user.id) {
      return interaction.reply({
        content: isEn ? '❌ Not your menu.' : '❌ Bu menü sana ait değil.',
        flags: MessageFlags.Ephemeral,
      });
    }
    return interaction.update({
      content: isEn
        ? `❌ Break request cancelled.\n-# ${getDisclaimer('en')}`
        : `❌ Mola isteği iptal edildi.\n-# ${getDisclaimer('tr')}`,
      embeds: [],
      components: [],
    });
  }

  // 5. Geçmiş Sayfalama: eco_hist:<userId>:<page>
  if (customId.startsWith('eco_hist:')) {
    const [, ownerId, rawPage] = customId.split(':');
    if (ownerId !== interaction.user.id) {
      return interaction.reply({
        content: isEn ? '❌ Not your history view.' : '❌ Bu geçmiş görünümü sana ait değil.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const payload = buildHistoryPayload({
      userId: ownerId,
      page: Number(rawPage) || 1,
      lang,
      service,
    });
    return interaction.update({
      embeds: payload.embeds,
      components: payload.components,
    });
  }

  // 6. Bilgi Kartı Yenileme: eco_fact:<userId>:<lastId>
  if (customId.startsWith('eco_fact:')) {
    const [, ownerId, lastId] = customId.split(':');
    if (ownerId !== interaction.user.id) {
      return interaction.reply({
        content: isEn ? '❌ Not your info card.' : '❌ Bu bilgi kartı sana ait değil.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const nextFact = service.getRandomFactCard(lang, { excludeId: lastId });
    const payload = buildInfoCardPayload({ userId: ownerId, fact: nextFact, lang });
    return interaction.update({
      embeds: payload.embeds,
      components: payload.components,
    });
  }

  // 7. Developer İki Adımlı Bakiye Düzeltme Onayı: eco_adm_ok:<token>
  if (customId.startsWith('eco_adm_ok:')) {
    if (!isStrictEconomyDeveloper(interaction.member)) {
      return interaction.reply({
        content: isEn
          ? '⛔ This action is restricted strictly to the **Developer** role.'
          : '⛔ Bu işlem yalnızca **Developer** rolüne özeldir.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const token = customId.slice('eco_adm_ok:'.length);
    const consumed = service.consumeConfirmationToken(token, {
      kind: 'admin_adjust',
      ownerId: interaction.user.id,
    });
    if (!consumed.ok) {
      return interaction.update({
        content: isEn
          ? '⌛ Confirmation expired or already used.'
          : '⌛ Onay süresi doldu veya zaten işlendi.',
        embeds: [],
        components: [],
      });
    }

    const p = consumed.payload;
    const res = await service.adminAdjustBalance({
      acct: p.targetAcct,
      delta: p.delta,
      adminId: interaction.user.id,
      reason: p.reason,
      guild: interaction.guild,
      idempotencyKey: p.idempotencyKey,
    });

    if (!res.ok) {
      return interaction.update({
        content: formatEconomyErrorMessage(res, lang),
        embeds: [],
        components: [],
      });
    }

    return interaction.update({
      content: isEn
        ? `✅ Balance adjusted for \`${res.acct}\`: \`${formatSignedPi(res.delta, 'en', { includeUnit: true })}\` → New balance: \`${formatPi(res.balance, 'en')}\` (Ledger \`#${res.seq}\`)`
        : `✅ \`${res.acct}\` bakiyesi düzeltildi: \`${formatSignedPi(res.delta, 'tr', { includeUnit: true })}\` → Yeni bakiye: \`${formatPi(res.balance, 'tr')}\` (Defter \`#${res.seq}\`)`,
      embeds: [],
      components: [],
    });
  }

  // 8. Developer Düzeltme İptal: eco_adm_no:<token>
  if (customId.startsWith('eco_adm_no:')) {
    const token = customId.slice('eco_adm_no:'.length);
    service.cancelConfirmationToken(token, { ownerId: interaction.user.id });
    return interaction.update({
      content: isEn ? '❌ Admin adjustment cancelled.' : '❌ Bakiye düzeltme işlemi iptal edildi.',
      embeds: [],
      components: [],
    });
  }

  return null;
}

module.exports = {
  ECO_BTN_PREFIX,
  COLOR_GREEN,
  COLOR_RED,
  COLOR_BLUE,
  COLOR_PURPLE,
  COLOR_AMBER,
  supportsComponentsV2,
  getDisclaimer,
  getPiNetworkNote,
  isEconomyCustomId,
  formatEconomyErrorMessage,
  getLedgerTypeLabel,
  buildBalanceCardPayload,
  buildHistoryPayload,
  buildInfoCardPayload,
  handleEconomyButton,
};
