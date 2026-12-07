/**
 * /borsa Slash Komutu (src/commands/borsa.js — en-US: /market)
 *
 * Kurgusal Pi_COİN Borsası kullanıcı komutları:
 * - liste (her yerde ephemeral; ilk 3 sabit, sparkline, sayfalama + kategori filtresi)
 * - bilgi <kod> (her yerde ephemeral; hikâye, fiyat, 24s/7g, ATH/ATL, sparkline, temettü, son haber)
 * - al <kod> <miktar> (yalnızca komut kanalında; Pi tutarı veya %25/%50/%100; onay düğmeli önizleme)
 * - sat <kod> <adet> (yalnızca komut kanalında; adet, % veya 'tumu'; onay düğmeli önizleme)
 * - portfoy (her yerde ephemeral; pozisyonlar, ± renkli K/Z, toplam)
 * - emir ekle / liste / iptal (yalnızca komut kanalında)
 * - haber (her yerde ephemeral; son 8 kurgusal haber)
 * - grafik <kod> [sure] (her yerde ephemeral; ASCII mini grafik + site bağlantısı)
 * - hava (her yerde ephemeral; 0-100 Korku-Açgözlülük göstergesi)
 *
 * Otomatik tamamlama: varlık kodları ve TR/EN adları Türkçe/İngilizce harf duyarsız eşleşir.
 * Her çıktıda kurgusal oyun piyasası ibaresi yer alır; yatırım tavsiyesi dili KESİNLİKLE YOKTUR.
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
const marketConfig = require('../../config/market.config');
const { resolveLang } = require('../utils/i18n');
const { escapeEmbedText } = require('../utils/inputSanitizer');
const { formatPi, formatSignedPi } = require('../economy/money');
const { formatDiscordAcct } = require('../economy');
const { marketService: defaultMarketService } = require('../economy/market');
const { SECTORS } = require('../economy/market/assets');
const {
  formatPriceMilli,
  formatMicroUnits,
  formatPctChange,
  parseShareInputToMicro,
  parsePriceInputToMilli,
  renderSparkline,
  renderAsciiChart,
} = require('../economy/market/math');
const {
  COLOR_BLUE,
  COLOR_GREEN,
  COLOR_RED,
  COLOR_AMBER,
  COLOR_PURPLE,
  getMarketDisclaimer,
  formatMarketError,
  buildMarketListPayload,
  getSiteMarketUrl,
} = require('../economy/market/ui');

const TR_FOLD_MAP = { ç: 'c', ğ: 'g', ı: 'i', İ: 'i', ö: 'o', ş: 's', ü: 'u' };
function normalizeSearchText(str) {
  return String(str || '')
    .replace(/[çğıİöşü]/g, (c) => TR_FOLD_MAP[c] || c)
    .toLowerCase()
    .trim();
}

function isAllowedCommandChannel(channelId) {
  const allowed = Array.isArray(economyConfig.COMMAND_CHANNEL_IDS) ? economyConfig.COMMAND_CHANNEL_IDS : [];
  if (allowed.length === 0) return true;
  return allowed.includes(String(channelId || ''));
}

function buildWrongChannelReply(lang = 'tr') {
  const chId = economyConfig.COMMAND_CHANNEL_IDS?.[0] || '1559316204030533722';
  const msg =
    lang === 'en'
      ? `📍 Please use trading commands in the bot commands channel: <#${chId}>`
      : `📍 Borsa işlem ve emir komutlarını bot komut kanalında kullan: <#${chId}>`;
  return {
    content: `${msg}\n-# ${getMarketDisclaimer(lang)}`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

const data = new SlashCommandBuilder()
  .setName('borsa')
  .setNameLocalizations({ 'en-US': 'market' })
  .setDescription('Pi_COİN kurgusal oyun borsası (yatırım tavsiyesi değildir)')
  .setDescriptionLocalizations({ 'en-US': 'Pi_COİN fictional game exchange (not investment advice)' })
  .addSubcommand((sub) =>
    sub
      .setName('liste')
      .setNameLocalizations({ 'en-US': 'list' })
      .setDescription('Tüm kurgusal borsa varlıklarını fiyat ve mini çizgiyle gör')
      .setDescriptionLocalizations({ 'en-US': 'Browse all fictional market assets with sparklines' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('bilgi')
      .setNameLocalizations({ 'en-US': 'info' })
      .setDescription('Bir kurgusal varlığın hikâyesini, istatistiklerini ve son haberlerini gör')
      .setDescriptionLocalizations({ 'en-US': 'View asset lore, stats, dividend and recent news' })
      .addStringOption((opt) =>
        opt
          .setName('kod')
          .setNameLocalizations({ 'en-US': 'code' })
          .setDescription('Varlık kodu veya adı (örn: PYDH, TACM)')
          .setDescriptionLocalizations({ 'en-US': 'Asset code or name (e.g., PYDH, TACM)' })
          .setAutocomplete(true)
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('al')
      .setNameLocalizations({ 'en-US': 'buy' })
      .setDescription('Kurgusal varlık al (Pi miktarı veya %25/%50/%100)')
      .setDescriptionLocalizations({ 'en-US': 'Buy a fictional asset (Pi amount or %25/%50/%100)' })
      .addStringOption((opt) =>
        opt
          .setName('kod')
          .setNameLocalizations({ 'en-US': 'code' })
          .setDescription('Varlık kodu')
          .setDescriptionLocalizations({ 'en-US': 'Asset code' })
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('miktar')
          .setNameLocalizations({ 'en-US': 'amount' })
          .setDescription('Pi tutarı (örn: 500) veya yüzde (örn: %25, %50, %100)')
          .setDescriptionLocalizations({ 'en-US': 'Pi amount (e.g., 500) or percentage (e.g., 25%, 50%, 100%)' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('sat')
      .setNameLocalizations({ 'en-US': 'sell' })
      .setDescription('Kurgusal varlık sat (adet, yüzde veya "tumu")')
      .setDescriptionLocalizations({ 'en-US': 'Sell a fictional asset (units, percentage, or "all")' })
      .addStringOption((opt) =>
        opt
          .setName('kod')
          .setNameLocalizations({ 'en-US': 'code' })
          .setDescription('Varlık kodu')
          .setDescriptionLocalizations({ 'en-US': 'Asset code' })
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('adet')
          .setNameLocalizations({ 'en-US': 'quantity' })
          .setDescription('Adet (örn: 2.5), yüzde (%50) veya tumu')
          .setDescriptionLocalizations({ 'en-US': 'Units (e.g., 2.5), percent (50%), or all' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('portfoy')
      .setNameLocalizations({ 'en-US': 'portfolio' })
      .setDescription('Açık pozisyonlarını, ortalama maliyetini ve gerçekleşmemiş K/Z durumunu gör')
      .setDescriptionLocalizations({ 'en-US': 'View open positions, average cost, and unrealized P/L' })
  )
  .addSubcommandGroup((grp) =>
    grp
      .setName('emir')
      .setNameLocalizations({ 'en-US': 'order' })
      .setDescription('Otomatik limit, zarar durdur ve kâr al emirleri')
      .setDescriptionLocalizations({ 'en-US': 'Limit, stop-loss, and take-profit orders' })
      .addSubcommand((sub) =>
        sub
          .setName('ekle')
          .setNameLocalizations({ 'en-US': 'add' })
          .setDescription('Yeni otomatik emir ekle (en çok 10 aktif, 7 gün süre)')
          .setDescriptionLocalizations({ 'en-US': 'Place a new order (max 10 active, 7-day expiry)' })
          .addStringOption((opt) =>
            opt
              .setName('tur')
              .setNameLocalizations({ 'en-US': 'type' })
              .setDescription('Emir türü')
              .setDescriptionLocalizations({ 'en-US': 'Order type' })
              .setRequired(true)
              .addChoices(
                { name: 'Limit Al (fiyat düşünce al)', name_localizations: { 'en-US': 'Limit Buy' }, value: 'limit_buy' },
                { name: 'Limit Sat (fiyat çıkınca sat)', name_localizations: { 'en-US': 'Limit Sell' }, value: 'limit_sell' },
                { name: 'Zarar Durdur (fiyat düşünce sat)', name_localizations: { 'en-US': 'Stop Loss' }, value: 'stop_loss' },
                { name: 'Kâr Al (hedef fiyatta sat)', name_localizations: { 'en-US': 'Take Profit' }, value: 'take_profit' }
              )
          )
          .addStringOption((opt) =>
            opt
              .setName('kod')
              .setNameLocalizations({ 'en-US': 'code' })
              .setDescription('Varlık kodu')
              .setDescriptionLocalizations({ 'en-US': 'Asset code' })
              .setAutocomplete(true)
              .setRequired(true)
          )
          .addStringOption((opt) =>
            opt
              .setName('hedef-fiyat')
              .setNameLocalizations({ 'en-US': 'target-price' })
              .setDescription('Tetiklenecek Pi fiyatı (örn: 95.5)')
              .setDescriptionLocalizations({ 'en-US': 'Trigger price in Pi (e.g., 95.5)' })
              .setRequired(true)
          )
          .addStringOption((opt) =>
            opt
              .setName('miktar')
              .setNameLocalizations({ 'en-US': 'amount' })
              .setDescription('Alım için Pi tutarı; satım için adet veya "tumu"')
              .setDescriptionLocalizations({ 'en-US': 'Pi budget for buy; units or "all" for sell' })
              .setRequired(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('liste')
          .setNameLocalizations({ 'en-US': 'list' })
          .setDescription('Aktif emirlerini listele')
          .setDescriptionLocalizations({ 'en-US': 'List your active orders' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('iptal')
          .setNameLocalizations({ 'en-US': 'cancel' })
          .setDescription('Aktif bir emri kimliğiyle iptal et')
          .setDescriptionLocalizations({ 'en-US': 'Cancel an active order by ID' })
          .addStringOption((opt) =>
            opt
              .setName('emir-id')
              .setNameLocalizations({ 'en-US': 'order-id' })
              .setDescription('İptal edilecek emir kimliği (örn: ord_...)')
              .setDescriptionLocalizations({ 'en-US': 'Order ID to cancel (e.g., ord_...)' })
              .setRequired(true)
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('haber')
      .setNameLocalizations({ 'en-US': 'news' })
      .setDescription('Kurgusal borsadaki son 8 haberi gör')
      .setDescriptionLocalizations({ 'en-US': 'Read the latest 8 fictional market headlines' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('grafik')
      .setNameLocalizations({ 'en-US': 'chart' })
      .setDescription('Bir varlığın ASCII mini grafiğini ve istatistiklerini gör')
      .setDescriptionLocalizations({ 'en-US': 'View an ASCII mini chart and stats for an asset' })
      .addStringOption((opt) =>
        opt
          .setName('kod')
          .setNameLocalizations({ 'en-US': 'code' })
          .setDescription('Varlık kodu')
          .setDescriptionLocalizations({ 'en-US': 'Asset code' })
          .setAutocomplete(true)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('sure')
          .setNameLocalizations({ 'en-US': 'timeframe' })
          .setDescription('Mum zaman dilimi')
          .setDescriptionLocalizations({ 'en-US': 'Candle timeframe' })
          .setRequired(false)
          .addChoices(
            { name: '1 dakika (1m)', value: '1m' },
            { name: '5 dakika (5m)', value: '5m' },
            { name: '15 dakika (15m)', value: '15m' },
            { name: '1 saat (1h)', value: '1h' },
            { name: '1 gün (1d)', value: '1d' }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('hava')
      .setNameLocalizations({ 'en-US': 'mood' })
      .setDescription('Kurgusal piyasa havasını (0-100 Korku-Açgözlülük) gör')
      .setDescriptionLocalizations({ 'en-US': 'Check the fictional market mood (0-100 Fear & Greed)' })
  );

/**
 * Varlık kodları ve TR/EN adları için Türkçe/İngilizce harf duyarsız otomatik tamamlama.
 */
async function autocomplete(interaction, { service = defaultMarketService } = {}) {
  const focused = interaction.options.getFocused(true);
  if (!focused || focused.name !== 'kod') {
    return interaction.respond([]);
  }
  service.init();
  const query = normalizeSearchText(focused.value);
  const lang = resolveLang(interaction);
  const all = service.engine.getPublicMarkets();

  const matches = all
    .filter((m) => {
      if (!query) return true;
      const hay = normalizeSearchText(`${m.code} ${m.name.tr} ${m.name.en}`);
      return hay.includes(query);
    })
    .slice(0, 25)
    .map((m) => ({
      name: `${m.code} — ${lang === 'en' ? m.name.en : m.name.tr} (${formatPriceMilli(m.priceMilli, lang)})`.slice(0, 100),
      value: m.code,
    }));

  return interaction.respond(matches);
}

/**
 * Yüzde veya tutar girdisini ayrıştırır ("%25", "25%", "500" -> { pct?, amount? }).
 */
function parseBuyAmountInput(raw) {
  const s = String(raw || '').trim();
  const pctMatch = /^%?(\d{1,3})%?$/.exec(s);
  if ((s.startsWith('%') || s.endsWith('%')) && pctMatch) {
    return { pct: Number(pctMatch[1]), amountPi: null };
  }
  return { pct: null, amountPi: s };
}

function parseSellQtyInput(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (['tumu', 'tümü', 'all', 'hepsi', '%100', '100%'].includes(s)) {
    return { all: true, pct: null, microUnits: null };
  }
  const pctMatch = /^%?(\d{1,3})%?$/.exec(s);
  if ((s.startsWith('%') || s.endsWith('%')) && pctMatch) {
    return { all: false, pct: Number(pctMatch[1]), microUnits: null };
  }
  const micro = parseShareInputToMicro(s);
  return { all: false, pct: null, microUnits: micro };
}

async function execute(interaction, { service = defaultMarketService } = {}) {
  service.init();
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';
  const group = interaction.options.getSubcommandGroup(false);
  const sub = interaction.options.getSubcommand();
  const acct = formatDiscordAcct(interaction.user.id);

  // Komut kanalı kuralı: işlem ve emir komutları yalnızca COMMAND_CHANNEL_IDS içinde çalışır
  const requiresCommandChannel = group === 'emir' || sub === 'al' || sub === 'sat';
  if (requiresCommandChannel && !isAllowedCommandChannel(interaction.channelId)) {
    return interaction.reply(buildWrongChannelReply(lang));
  }

  // 1. /borsa liste
  if (!group && sub === 'liste') {
    const payload = buildMarketListPayload({ userId: interaction.user.id, page: 1, filter: 'all', lang, service });
    return interaction.reply(payload);
  }

  // 2. /borsa bilgi <kod>
  if (!group && sub === 'bilgi') {
    const code = interaction.options.getString('kod', true).trim().toUpperCase();
    const detail = service.engine.getPublicAssetDetail(code);
    if (!detail) {
      return interaction.reply({
        content: formatMarketError({ code: 'NOT_FOUND' }, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    const sec = SECTORS[detail.sector] || { tr: detail.sector, en: detail.sector, emoji: '📈' };
    const spark = renderSparkline(detail.sparkline, 24);
    const divStr =
      detail.dividend?.weeklyYieldPct > 0
        ? isEn
          ? `%${detail.dividend.weeklyYieldPct}/week (Sun 20:00 TR)`
          : `Haftalık %${detail.dividend.weeklyYieldPct} (Pazar 20:00 TR)`
        : detail.dailyFixedYieldPct > 0
          ? isEn
            ? `Fixed %${detail.dailyFixedYieldPct}/day`
            : `Günlük sabit %${detail.dailyFixedYieldPct}`
          : isEn
            ? 'None'
            : 'Yok';

    const newsLines =
      detail.recentNews.length > 0
        ? detail.recentNews
            .slice(0, 3)
            .map((n) => `• ${isEn ? n.en : n.tr} (<t:${Math.floor(n.ts / 1000)}:R>)`)
            .join('\n')
        : isEn
          ? '*No recent asset-specific headlines.*'
          : '*Son dönemde bu varlığa özel haber yok.*';

    const embed = new EmbedBuilder()
      .setTitle(`${sec.emoji} ${detail.code} — ${isEn ? detail.name.en : detail.name.tr}`)
      .setColor(detail.change24hPct >= 0 ? COLOR_GREEN : COLOR_RED)
      .setDescription(
        [
          `*${isEn ? detail.lore.en : detail.lore.tr}*`,
          '',
          `• **${isEn ? 'Price' : 'Fiyat'}:** \`${formatPriceMilli(detail.priceMilli, lang)}\` | **24s:** ${formatPctChange(detail.change24hPct, lang)} | **7g:** ${formatPctChange(detail.change7dPct, lang)}`,
          `• **${isEn ? '24h High / Low' : '24s En Yüksek / Düşük'}:** \`${formatPriceMilli(detail.high24hMilli, lang)}\` / \`${formatPriceMilli(detail.low24hMilli, lang)}\``,
          `• **${isEn ? 'All-Time High / Low' : 'Tüm Zamanlar En Yük. / Düş.'}:** \`${formatPriceMilli(detail.allTimeHighMilli, lang)}\` / \`${formatPriceMilli(detail.allTimeLowMilli, lang)}\``,
          `• **${isEn ? 'Sector / Tier / Dividend' : 'Sektör / Kademe / Temettü'}:** ${isEn ? sec.en : sec.tr} • Tier \`${detail.tier}\` • ${divStr}`,
          `• **${isEn ? 'Trend' : 'Çizgi'}:** \`${spark}\``,
          ...(detail.status === 'halted'
            ? [isEn ? '• 🛑 **Status:** Trading halted (circuit breaker)' : '• 🛑 **Durum:** İşlem geçici durduruldu (devre kesici)']
            : []),
          '',
          `**${isEn ? 'Latest Headlines' : 'Son Haberler'}**\n${newsLines}`,
        ].join('\n')
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 3. /borsa al <kod> <miktar> (onay düğmeli ephemeral önizleme)
  if (!group && sub === 'al') {
    const code = interaction.options.getString('kod', true).trim().toUpperCase();
    const rawInput = interaction.options.getString('miktar', true);
    const { pct, amountPi } = parseBuyAmountInput(rawInput);

    // İlk kullanımda tembel hesap açılışı için bakiye özetini güvenceye al
    await service.economy.getBalanceSummary({ acct, member: interaction.member, guild: interaction.guild });
    const preview = service.previewBuy({ acct, code, amountPi, pct });
    if (!preview.ok) {
      return interaction.reply({
        content: formatMarketError(preview, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    const token = service.economy.createConfirmationToken({
      kind: 'market_buy',
      ownerId: interaction.user.id,
      payload: {
        code: preview.asset.code,
        amountPi: preview.quote.spend.toString(),
        pct: null,
        idempotencyKey: `discord:${interaction.id}`,
      },
    });

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `🛒 Confirm Buy: ${preview.asset.code}` : `🛒 Alım Önizlemesi: ${preview.asset.code}`)
      .setColor(COLOR_AMBER)
      .setDescription(
        isEn
          ? [
              `• **Asset:** ${escapeEmbedText(preview.asset.name.en, 48)} (\`${preview.asset.code}\`)`,
              `• **Current Price:** \`${formatPriceMilli(preview.quote.priceMilli, 'en')}\``,
              `• **Estimated Units:** \`${formatMicroUnits(preview.quote.microUnits, 'en')}\``,
              `• **Fee (${marketConfig.FEE.BUY_PCT}%):** \`${formatPi(preview.quote.fee, 'en')}\``,
              `• **Total Wallet Debit:** \`${formatPi(preview.quote.spend, 'en')}\``,
            ].join('\n')
          : [
              `• **Varlık:** ${escapeEmbedText(preview.asset.name.tr, 48)} (\`${preview.asset.code}\`)`,
              `• **Güncel Fiyat:** \`${formatPriceMilli(preview.quote.priceMilli, 'tr')}\``,
              `• **Tahmini Adet:** \`${formatMicroUnits(preview.quote.microUnits, 'tr')}\``,
              `• **İşlem Ücreti (%${marketConfig.FEE.BUY_PCT}):** \`${formatPi(preview.quote.fee, 'tr')}\``,
              `• **Cüzdandan Düşecek Toplam:** \`${formatPi(preview.quote.spend, 'tr')}\``,
            ].join('\n')
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`mkt_buy_ok:${token}`)
        .setLabel(isEn ? '✅ Confirm Buy' : '✅ Alımı Onayla')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`mkt_cancel:${token}`)
        .setLabel(isEn ? '❌ Cancel' : '❌ İptal')
        .setStyle(ButtonStyle.Danger)
    );

    return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
  }

  // 4. /borsa sat <kod> <adet> (onay düğmeli ephemeral önizleme)
  if (!group && sub === 'sat') {
    const code = interaction.options.getString('kod', true).trim().toUpperCase();
    const rawQty = interaction.options.getString('adet', true);
    const parsedQty = parseSellQtyInput(rawQty);

    const preview = service.previewSell({
      acct,
      code,
      microUnits: parsedQty.microUnits,
      pct: parsedQty.pct,
      all: parsedQty.all,
    });
    if (!preview.ok) {
      return interaction.reply({
        content: formatMarketError(preview, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    const token = service.economy.createConfirmationToken({
      kind: 'market_sell',
      ownerId: interaction.user.id,
      payload: {
        code: preview.asset.code,
        microUnits: parsedQty.all ? null : preview.quote.sellMicroUnits.toString(),
        pct: null,
        all: parsedQty.all,
        idempotencyKey: `discord:${interaction.id}`,
      },
    });

    const q = preview.quote;
    const embed = new EmbedBuilder()
      .setTitle(isEn ? `💵 Confirm Sell: ${preview.asset.code}` : `💵 Satış Önizlemesi: ${preview.asset.code}`)
      .setColor(COLOR_AMBER)
      .setDescription(
        isEn
          ? [
              `• **Units to Sell:** \`${formatMicroUnits(q.sellMicroUnits, 'en')}\` @ \`${formatPriceMilli(preview.priceMilli, 'en')}\``,
              `• **Gross Value:** \`${formatPi(q.grossValue, 'en')}\``,
              `• **Estimated Realized P/L:** ${formatSignedPi(q.realizedPnl, 'en', { includeUnit: true })}`,
              `• **Fee (${marketConfig.FEE.SELL_PCT}%) / Profit Tax (${marketConfig.TAX_PROFIT_PCT}%):** \`${formatPi(q.fee, 'en')}\` / \`${formatPi(q.tax, 'en')}\``,
              `• **Estimated Net Payout:** \`${formatPi(q.netPayout, 'en')}\``,
            ].join('\n')
          : [
              `• **Satılacak Adet:** \`${formatMicroUnits(q.sellMicroUnits, 'tr')}\` @ \`${formatPriceMilli(preview.priceMilli, 'tr')}\``,
              `• **Brüt Değer:** \`${formatPi(q.grossValue, 'tr')}\``,
              `• **Tahmini Realize K/Z:** ${formatSignedPi(q.realizedPnl, 'tr', { includeUnit: true })}`,
              `• **Ücret (%${marketConfig.FEE.SELL_PCT}) / Kâr Vergisi (%${marketConfig.TAX_PROFIT_PCT}):** \`${formatPi(q.fee, 'tr')}\` / \`${formatPi(q.tax, 'tr')}\``,
              `• **Cüzdana Net Ödeme:** \`${formatPi(q.netPayout, 'tr')}\``,
            ].join('\n')
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`mkt_sell_ok:${token}`)
        .setLabel(isEn ? '✅ Confirm Sell' : '✅ Satışı Onayla')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`mkt_cancel:${token}`)
        .setLabel(isEn ? '❌ Cancel' : '❌ İptal')
        .setStyle(ButtonStyle.Danger)
    );

    return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
  }

  // 5. /borsa portfoy
  if (!group && sub === 'portfoy') {
    const pf = service.getPortfolio(acct);
    const lines =
      pf.positions.length === 0
        ? [isEn ? '*You do not hold any fictional market positions yet.*' : '*Henüz açık bir borsa pozisyonun bulunmuyor.*']
        : pf.positions.map(
            (p) =>
              `**\`${p.code}\`** (\`${formatMicroUnits(p.microUnits, lang)}\`) — \`${formatPi(p.valuePi, lang)}\` | ${formatSignedPi(p.unrealizedPnlPi, lang)} (\`${p.unrealizedPct >= 0 ? '+' : ''}${p.unrealizedPct}%\`)\n┗ ${isEn ? 'Avg' : 'Ort.'}: \`${formatPriceMilli(p.avgCostMilli, lang)}\` → ${isEn ? 'Now' : 'Şimdi'}: \`${formatPriceMilli(p.priceMilli, lang)}\``
          );

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '💼 Fictional Market Portfolio' : '💼 Kurgusal Borsa Portföyün')
      .setColor(BigInt(pf.unrealizedPnlPi) >= 0n ? COLOR_GREEN : COLOR_RED)
      .setDescription(
        [
          `🪙 **${isEn ? 'Wallet' : 'Cüzdan'}:** \`${formatPi(pf.walletPi, lang)}\` | 📈 **${isEn ? 'Portfolio' : 'Portföy'}:** \`${formatPi(pf.portfolioValuePi, lang)}\` | 💎 **${isEn ? 'Net Worth' : 'Net Servet'}:** \`${formatPi(pf.netWorthPi, lang)}\``,
          `📊 **${isEn ? 'Unrealized P/L' : 'Gerçekleşmemiş K/Z'}:** ${formatSignedPi(pf.unrealizedPnlPi, lang, { includeUnit: true })}`,
          '',
          ...lines,
        ]
          .join('\n')
          .slice(0, 4096)
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 6. /borsa emir ekle | liste | iptal
  if (group === 'emir') {
    if (sub === 'ekle') {
      const orderType = interaction.options.getString('tur', true);
      const code = interaction.options.getString('kod', true).trim().toUpperCase();
      const rawPrice = interaction.options.getString('hedef-fiyat', true);
      const rawAmt = interaction.options.getString('miktar', true);

      const triggerPriceMilli = parsePriceInputToMilli(rawPrice);
      if (!triggerPriceMilli) {
        return interaction.reply({
          content: formatMarketError({ code: 'INVALID_AMOUNT' }, lang),
          flags: MessageFlags.Ephemeral,
        });
      }

      const sellAll = ['tumu', 'tümü', 'all', 'hepsi'].includes(rawAmt.trim().toLowerCase());
      const res = await service.placeOrder({
        acct,
        code,
        type: orderType,
        triggerPriceMilli,
        amountPi: orderType === 'limit_buy' ? rawAmt : null,
        microUnits: orderType !== 'limit_buy' && !sellAll ? parseShareInputToMicro(rawAmt) : null,
        all: orderType !== 'limit_buy' && sellAll,
        member: interaction.member,
        guild: interaction.guild,
        idempotencyKey: `discord:${interaction.id}`,
      });

      if (!res.ok) {
        return interaction.reply({ content: formatMarketError(res, lang), flags: MessageFlags.Ephemeral });
      }

      const expUnix = Math.floor(res.order.expiresAt / 1000);
      return interaction.reply({
        content:
          (isEn
            ? `✅ Order \`${res.order.id}\` placed: \`${res.order.type}\` **${res.order.code}** @ \`${formatPriceMilli(res.order.triggerPriceMilli, 'en')}\` (expires <t:${expUnix}:R>).\n*Note: Funds are not locked on placement; fills execute at the tick price when triggered.*`
            : `✅ \`${res.order.id}\` emri oluşturuldu: \`${res.order.type}\` **${res.order.code}** @ \`${formatPriceMilli(res.order.triggerPriceMilli, 'tr')}\` (bitiş <t:${expUnix}:R>).\n*Not: Emir anında bakiye kilitlenmez; tetiklenen tick fiyatından dolar.*`) +
          `\n-# ${getMarketDisclaimer(lang)}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'liste') {
      const list = service.listOrders(acct);
      const lines =
        list.items.length === 0
          ? [isEn ? '*No active orders.*' : '*Aktif emrin yok.*']
          : list.items.map((o) => {
              const expUnix = Math.floor(o.expiresAt / 1000);
              const qtyText = o.amountPi
                ? formatPi(o.amountPi, lang)
                : o.sellAll
                  ? isEn
                    ? 'ALL'
                    : 'TÜMÜ'
                  : formatMicroUnits(o.microUnits, lang);
              return `• \`${o.id}\` — **${o.code}** \`${o.type}\` @ \`${formatPriceMilli(o.triggerPriceMilli, lang)}\` (${qtyText}) • <t:${expUnix}:R>`;
            });

      const embed = new EmbedBuilder()
        .setTitle(isEn ? '📋 Active Market Orders' : '📋 Aktif Borsa Emirlerin')
        .setColor(COLOR_BLUE)
        .setDescription(lines.join('\n').slice(0, 4096))
        .setFooter({ text: getMarketDisclaimer(lang) });

      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }

    if (sub === 'iptal') {
      const orderId = interaction.options.getString('emir-id', true).trim();
      const res = service.cancelOrder({ acct, orderId, idempotencyKey: `discord:${interaction.id}` });
      if (!res.ok) {
        return interaction.reply({ content: formatMarketError(res, lang), flags: MessageFlags.Ephemeral });
      }
      return interaction.reply({
        content: `${isEn ? `✅ Order \`${orderId}\` cancelled.` : `✅ \`${orderId}\` emri iptal edildi.`}\n-# ${getMarketDisclaimer(lang)}`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  // 7. /borsa haber (son 8)
  if (!group && sub === 'haber') {
    const newsRes = service.engine.news.getPublicNews({ limit: 8 });
    const lines =
      newsRes.items.length === 0
        ? [isEn ? '*No market news published yet.*' : '*Henüz kurgusal piyasa haberi yayınlanmadı.*']
        : newsRes.items.map((n) => {
            const dot = n.sentiment === 'positive' ? '🟢' : n.sentiment === 'negative' ? '🔴' : '⚪';
            const codes = n.codes.length > 0 ? `[${n.codes.join(', ')}] ` : '';
            return `${dot} ${codes}${isEn ? n.en : n.tr} • <t:${Math.floor(n.ts / 1000)}:R>`;
          });

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '📰 Fictional Exchange News (Latest 8)' : '📰 Kurgusal Borsa Haberleri (Son 8)')
      .setColor(COLOR_PURPLE)
      .setDescription(lines.join('\n').slice(0, 4096))
      .setFooter({ text: getMarketDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 8. /borsa grafik <kod> [sure]
  if (!group && sub === 'grafik') {
    const code = interaction.options.getString('kod', true).trim().toUpperCase();
    const tf = interaction.options.getString('sure') || '5m';
    const detail = service.engine.getPublicAssetDetail(code);
    if (!detail) {
      return interaction.reply({ content: formatMarketError({ code: 'NOT_FOUND' }, lang), flags: MessageFlags.Ephemeral });
    }

    const candleRes = service.engine.candles.getCandles(code, { tf, limit: 36 });
    const closeSeries =
      candleRes.candles.length >= 2
        ? candleRes.candles.map((c) => Number(c.c))
        : detail.sparkline.map(Number);

    const ascii = renderAsciiChart(closeSeries, { width: 30, height: 8, lang });
    const siteUrl = getSiteMarketUrl();
    const historyNote = candleRes.historyBuilding
      ? isEn
        ? '\n*(Live history is still accumulating on the exchange.)*'
        : '\n*(Canlı piyasa geçmişi birikiyor.)*'
      : '';

    const embed = new EmbedBuilder()
      .setTitle(`📊 ${detail.code} (${tf}) — ${formatPriceMilli(detail.priceMilli, lang)}`)
      .setColor(detail.change24hPct >= 0 ? COLOR_GREEN : COLOR_RED)
      .setDescription(
        [
          `\`\`\`\n${ascii}\n\`\`\``,
          `• **24s:** ${formatPctChange(detail.change24hPct, lang)} | **${isEn ? 'High / Low' : 'Yüksek / Düşük'}:** \`${formatPriceMilli(detail.high24hMilli, lang)}\` / \`${formatPriceMilli(detail.low24hMilli, lang)}\``,
          `• 🌐 ${isEn ? 'Detailed interactive chart:' : 'Ayrıntılı canlı grafik:'} ${siteUrl}${historyNote}`,
        ].join('\n')
      )
      .setFooter({ text: getMarketDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 9. /borsa hava
  const mood = service.engine.mood;
  const filled = Math.round(mood.score / 10);
  const bar = `${'█'.repeat(filled)}${'░'.repeat(10 - filled)}`;
  const embed = new EmbedBuilder()
    .setTitle(isEn ? '🌡️ Fictional Market Mood (Fear & Greed)' : '🌡️ Kurgusal Piyasa Havası (Korku–Açgözlülük)')
    .setColor(mood.score >= 55 ? COLOR_GREEN : mood.score <= 40 ? COLOR_RED : COLOR_AMBER)
    .setDescription(
      isEn
        ? `**${mood.score} / 100 — ${mood.labelEn}**\n\`[${bar}]\`\n• Advancing assets (24h breadth): \`%${mood.breadthPct}\``
        : `**${mood.score} / 100 — ${mood.labelTr}**\n\`[${bar}]\`\n• Yükselen varlık oranı (24s genişlik): \`%${mood.breadthPct}\``
    )
    .setFooter({ text: getMarketDisclaimer(lang) });

  return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

module.exports = {
  data,
  execute,
  autocomplete,
  normalizeSearchText,
  parseBuyAmountInput,
  parseSellQtyInput,
};
