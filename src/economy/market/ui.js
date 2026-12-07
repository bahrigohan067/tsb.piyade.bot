/**
 * Pi_COİN Kurgusal Borsa Discord Arayüz ve Etkileşim İşleyicileri (src/economy/market/ui.js)
 *
 * - Her kullanıcı çıktısında kurgusal oyun piyasası ibaresini zorunlu olarak gösterir.
 * - Yatırım tavsiyesi veya yönlendirme dili KESİNLİKLE içermez.
 * - 'mkt_*' buton ve açılır menü etkileşimlerini güvenli sahip kontrolüyle işler.
 */

const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  MessageFlags,
} = require('discord.js');

const rootConfig = require('../../../config');
const marketConfig = require('../../../config/market.config');
const { resolveLang } = require('../../utils/i18n');
const { escapeEmbedText } = require('../../utils/inputSanitizer');
const { formatPi, formatSignedPi } = require('../money');
const { formatDiscordAcct } = require('../index');
const { marketService: defaultMarketService } = require('./index');
const { SECTORS } = require('./assets');
const {
  formatPriceMilli,
  formatMicroUnits,
  formatPctChange,
  renderSparkline,
} = require('./math');

const MKT_PREFIX = 'mkt_';
const COLOR_BLUE = 0x3498DB;
const COLOR_GREEN = 0x2ECC71;
const COLOR_RED = 0xE74C3C;
const COLOR_AMBER = 0xF39C12;
const COLOR_PURPLE = 0x9B59B6;

function isMarketCustomId(customId) {
  return typeof customId === 'string' && customId.startsWith(MKT_PREFIX);
}

function getMarketDisclaimer(lang = 'tr') {
  return lang === 'en' ? marketConfig.DISCLAIMERS.EN : marketConfig.DISCLAIMERS.TR;
}

function formatMarketError(res, lang = 'tr') {
  const isEn = lang === 'en';
  const code = res?.code || 'VALIDATION_ERROR';
  let msg;

  switch (code) {
    case 'MARKET_HALTED':
      msg = isEn
        ? '🛑 Trading on this asset (or the market) is currently paused/halted.'
        : '🛑 Bu varlıkta veya piyasada işlemler şu an geçici olarak durdurulmuş durumda.';
      break;
    case 'ACCOUNT_NOT_ELIGIBLE':
      msg = isEn
        ? '❌ Your account is not eligible for market trades (must be registered, not suspended or banned).'
        : '❌ Hesabın borsa işlemi için uygun değil (kayıtlı üye olmalı, Askıda veya Yasaklı olmamalısın).';
      break;
    case 'ACCOUNT_FROZEN':
      msg = isEn
        ? '🧊 Your economy account is currently frozen (read-only).'
        : '🧊 Ekonomi hesabın dondurulmuş durumda (yalnızca okuma).';
      break;
    case 'INSUFFICIENT_FUNDS':
      msg = isEn ? '❌ Insufficient balance or position size.' : '❌ Yetersiz bakiye veya pozisyon adedi.';
      break;
    case 'LIMIT_REACHED':
      msg = isEn
        ? `⚠️ Position or order limit reached.${res?.maxPositionPi ? ` Max position: ${formatPi(res.maxPositionPi, 'en')}` : ''}`
        : `⚠️ Pozisyon veya emir üst sınırına ulaştın.${res?.maxPositionPi ? ` En yüksek pozisyon: ${formatPi(res.maxPositionPi, 'tr')}` : ''}`;
      break;
    case 'COOLDOWN':
      msg = isEn
        ? '⏳ Please wait a few seconds before trading the same asset again.'
        : '⏳ Aynı varlıkta yeni işlem yapmadan önce birkaç saniye bekle.';
      break;
    case 'NOT_FOUND':
      msg = isEn ? '❌ Asset or order not found.' : '❌ Varlık veya emir bulunamadı.';
      break;
    default:
      msg = isEn
        ? `❌ Market request failed (${code}).`
        : `❌ İşlem gerçekleştirilemedi (${code}).`;
  }

  return `${msg}\n-# ${getMarketDisclaimer(lang)}`;
}

/**
 * /borsa liste sayfasını (ilk 3 sabit + sektör filtresi + sparkline + sayfalama) oluşturur.
 */
function buildMarketListPayload({ userId, page = 1, filter = 'all', lang = 'tr', service = defaultMarketService }) {
  const isEn = lang === 'en';
  const allMarkets = service.engine.getPublicMarkets();
  const filtered =
    filter === 'all'
      ? allMarkets
      : filter === 'tier1'
        ? allMarkets.filter((m) => m.tier === 1)
        : filter === 'tier2'
          ? allMarkets.filter((m) => m.tier === 2)
          : filter === 'tier3'
            ? allMarkets.filter((m) => m.tier === 3)
            : allMarkets.filter((m) => m.sector === filter);

  const pageSize = 8;
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, Number(page) || 1));
  const slice = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const lines =
    slice.length === 0
      ? [isEn ? '*No assets match this filter.*' : '*Bu filtrede varlık bulunamadı.*']
      : slice.map((m) => {
          const sec = SECTORS[m.sector] || { emoji: '📈', tr: m.sector, en: m.sector };
          const pin = m.pinned ? '📌 ' : '';
          const haltBadge = m.status === 'halted' ? ' 🛑' : m.status === 'paused' ? ' ⏸️' : '';
          const spark = renderSparkline(m.sparkline, 12);
          const pctStr = formatPctChange(m.change24hPct, lang);
          const priceStr = formatPriceMilli(m.priceMilli, lang);
          const nameStr = escapeEmbedText(isEn ? m.name.en : m.name.tr, 28);
          return `${pin}${sec.emoji} **\`${m.code}\`** ${nameStr}${haltBadge}\n┗ **${priceStr}** • ${pctStr} • \`${spark}\``;
        });

  const mood = service.engine.mood;
  const moodStr = isEn
    ? `Mood: **${mood.score}/100** (${mood.labelEn})`
    : `Piyasa Havası: **${mood.score}/100** (${mood.labelTr})`;

  const embed = new EmbedBuilder()
    .setTitle(
      isEn
        ? `📈 Piyade Fictional Exchange (${safePage}/${totalPages})`
        : `📈 Piyade Kurgusal Borsası (${safePage}/${totalPages})`
    )
    .setColor(COLOR_BLUE)
    .setDescription(`${moodStr}\n\n${lines.join('\n')}`.slice(0, 4096))
    .setFooter({ text: getMarketDisclaimer(lang) });

  const navRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`mkt_list:${userId}:${safePage - 1}:${filter}`)
      .setLabel(isEn ? '◀ Prev' : '◀ Önceki')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(safePage <= 1),
    new ButtonBuilder()
      .setCustomId(`mkt_list:${userId}:${safePage + 1}:${filter}`)
      .setLabel(isEn ? 'Next ▶' : 'Sonraki ▶')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(safePage >= totalPages)
  );

  const filterRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`mkt_sec:${userId}`)
      .setPlaceholder(isEn ? 'Filter by tier or category...' : 'Kategori veya risk seviyesi seç...')
      .addOptions([
        { label: isEn ? 'All Assets (24)' : 'Tüm Varlıklar', value: 'all', default: filter === 'all' },
        { label: isEn ? 'Tier 1 (Core & Defensive)' : 'Tier 1 (Ana & Defansif)', value: 'tier1', default: filter === 'tier1' },
        { label: isEn ? 'Tier 2 (Sector Stocks)' : 'Tier 2 (Sektör Hisseleri)', value: 'tier2', default: filter === 'tier2' },
        { label: isEn ? 'Tier 3 (High Volatility)' : 'Tier 3 (Yüksek Oynaklık)', value: 'tier3', default: filter === 'tier3' },
        { label: isEn ? 'Index Funds & Bonds' : 'Endeks Fonları', value: 'index', default: filter === 'index' },
        { label: isEn ? 'Commodities' : 'Emtialar', value: 'commodity', default: filter === 'commodity' },
      ])
  );

  return {
    embeds: [embed],
    components: [navRow, filterRow],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

/**
 * Tüm 'mkt_*' buton etkileşimlerini yönetir.
 */
async function handleMarketButton(interaction, { service = defaultMarketService } = {}) {
  const customId = String(interaction.customId || '');
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  // 1. Liste sayfalama: mkt_list:<userId>:<page>:<filter>
  if (customId.startsWith('mkt_list:')) {
    const [, ownerId, rawPage, filter = 'all'] = customId.split(':');
    if (ownerId !== interaction.user.id) {
      return interaction.reply({
        content: isEn ? '❌ This menu belongs to another user.' : '❌ Bu liste başka bir üyeye ait.',
        flags: MessageFlags.Ephemeral,
      });
    }
    const payload = buildMarketListPayload({
      userId: ownerId,
      page: Number(rawPage) || 1,
      filter,
      lang,
      service,
    });
    return interaction.update({ embeds: payload.embeds, components: payload.components });
  }

  // 2. Alım onayı: mkt_buy_ok:<token>
  if (customId.startsWith('mkt_buy_ok:')) {
    const token = customId.slice('mkt_buy_ok:'.length);
    const consumed = service.economy.consumeConfirmationToken(token, {
      kind: 'market_buy',
      ownerId: interaction.user.id,
    });
    if (!consumed.ok) {
      return interaction.update({
        content: `${isEn ? '⌛ Trade preview expired or already processed.' : '⌛ Alım onayının süresi doldu veya zaten işlendi.'}\n-# ${getMarketDisclaimer(lang)}`,
        embeds: [],
        components: [],
      });
    }

    const p = consumed.payload;
    const res = await service.buy({
      acct: formatDiscordAcct(interaction.user.id),
      code: p.code,
      amountPi: p.amountPi,
      pct: p.pct,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: p.idempotencyKey,
    });

    if (!res.ok) {
      return interaction.update({
        content: formatMarketError(res, lang),
        embeds: [],
        components: [],
      });
    }

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `✅ Bought ${res.code}` : `✅ ${res.code} Alımı Tamamlandı`)
      .setColor(COLOR_GREEN)
      .setDescription(
        isEn
          ? [
              `• **Price:** \`${formatPriceMilli(res.priceMilli, 'en')}\``,
              `• **Units Acquired:** \`${formatMicroUnits(res.microUnitsBought, 'en')}\``,
              `• **Spent / Fee:** \`${formatPi(res.spendPi, 'en')}\` *(Fee: \`${formatPi(res.feePi, 'en')}\`)*`,
              `• **Wallet / Net Worth:** \`${formatPi(res.walletBalancePi, 'en')}\` / \`${formatPi(res.netWorthPi, 'en')}\``,
            ].join('\n')
          : [
              `• **İşlem Fiyatı:** \`${formatPriceMilli(res.priceMilli, 'tr')}\``,
              `• **Alınan Adet:** \`${formatMicroUnits(res.microUnitsBought, 'tr')}\``,
              `• **Toplam / Ücret:** \`${formatPi(res.spendPi, 'tr')}\` *(Ücret: \`${formatPi(res.feePi, 'tr')}\`)*`,
              `• **Cüzdan / Net Servet:** \`${formatPi(res.walletBalancePi, 'tr')}\` / \`${formatPi(res.netWorthPi, 'tr')}\``,
            ].join('\n')
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    return interaction.update({ content: '', embeds: [embed], components: [] });
  }

  // 3. Satım onayı: mkt_sell_ok:<token>
  if (customId.startsWith('mkt_sell_ok:')) {
    const token = customId.slice('mkt_sell_ok:'.length);
    const consumed = service.economy.consumeConfirmationToken(token, {
      kind: 'market_sell',
      ownerId: interaction.user.id,
    });
    if (!consumed.ok) {
      return interaction.update({
        content: `${isEn ? '⌛ Sell preview expired or already processed.' : '⌛ Satım onayının süresi doldu veya zaten işlendi.'}\n-# ${getMarketDisclaimer(lang)}`,
        embeds: [],
        components: [],
      });
    }

    const p = consumed.payload;
    const res = await service.sell({
      acct: formatDiscordAcct(interaction.user.id),
      code: p.code,
      microUnits: p.microUnits,
      pct: p.pct,
      all: p.all,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: p.idempotencyKey,
    });

    if (!res.ok) {
      return interaction.update({
        content: formatMarketError(res, lang),
        embeds: [],
        components: [],
      });
    }

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `✅ Sold ${res.code}` : `✅ ${res.code} Satışı Tamamlandı`)
      .setColor(COLOR_GREEN)
      .setDescription(
        isEn
          ? [
              `• **Price:** \`${formatPriceMilli(res.priceMilli, 'en')}\``,
              `• **Units Sold:** \`${formatMicroUnits(res.microUnitsSold, 'en')}\``,
              `• **Realized P/L:** ${formatSignedPi(res.realizedPnlPi, 'en', { includeUnit: true })}`,
              `• **Fee / Profit Tax:** \`${formatPi(res.feePi, 'en')}\` / \`${formatPi(res.taxPi, 'en')}\``,
              `• **Net Payout:** \`${formatPi(res.netPayoutPi, 'en')}\` → Wallet: \`${formatPi(res.walletBalancePi, 'en')}\``,
            ].join('\n')
          : [
              `• **İşlem Fiyatı:** \`${formatPriceMilli(res.priceMilli, 'tr')}\``,
              `• **Satılan Adet:** \`${formatMicroUnits(res.microUnitsSold, 'tr')}\``,
              `• **Realize K/Z:** ${formatSignedPi(res.realizedPnlPi, 'tr', { includeUnit: true })}`,
              `• **Ücret / Kâr Vergisi:** \`${formatPi(res.feePi, 'tr')}\` / \`${formatPi(res.taxPi, 'tr')}\``,
              `• **Net Ödeme:** \`${formatPi(res.netPayoutPi, 'tr')}\` → Cüzdan: \`${formatPi(res.walletBalancePi, 'tr')}\``,
            ].join('\n')
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    return interaction.update({ content: '', embeds: [embed], components: [] });
  }

  // 4. İşlem iptali: mkt_cancel:<token>
  if (customId.startsWith('mkt_cancel:')) {
    const token = customId.slice('mkt_cancel:'.length);
    service.economy.cancelConfirmationToken(token, { ownerId: interaction.user.id });
    return interaction.update({
      content: `${isEn ? '❌ Trade cancelled.' : '❌ Borsa işlemi iptal edildi.'}\n-# ${getMarketDisclaimer(lang)}`,
      embeds: [],
      components: [],
    });
  }

  return null;
}

/**
 * 'mkt_sec:<userId>' sektör/risk filtresi açılır menüsünü işler.
 */
async function handleMarketSelectMenu(interaction, { service = defaultMarketService } = {}) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith('mkt_sec:')) return null;
  const ownerId = customId.slice('mkt_sec:'.length);
  const lang = resolveLang(interaction);
  if (ownerId !== interaction.user.id) {
    return interaction.reply({
      content: lang === 'en' ? '❌ This menu belongs to another user.' : '❌ Bu menü sana ait değil.',
      flags: MessageFlags.Ephemeral,
    });
  }
  const picked = interaction.values?.[0] || 'all';
  const payload = buildMarketListPayload({ userId: ownerId, page: 1, filter: picked, lang, service });
  return interaction.update({ embeds: payload.embeds, components: payload.components });
}

function getSiteMarketUrl() {
  const base = rootConfig.AI?.SITE_BASE_URL || 'https://piyade-team-tsb.up.railway.app';
  return `${base.replace(/\/+$/, '')}/borsa`;
}

module.exports = {
  MKT_PREFIX,
  COLOR_BLUE,
  COLOR_GREEN,
  COLOR_RED,
  COLOR_AMBER,
  COLOR_PURPLE,
  isMarketCustomId,
  getMarketDisclaimer,
  formatMarketError,
  buildMarketListPayload,
  handleMarketButton,
  handleMarketSelectMenu,
  getSiteMarketUrl,
};
