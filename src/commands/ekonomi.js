/**
 * /ekonomi Slash Komutu — YALNIZCA Developer Rolü (src/commands/ekonomi.js)
 *
 * - Sıkı Developer rolü kontrolü (Yönetmenlik, Yönetici veya Kurucu izni tek başına YETMEZ).
 * - Tüm yanıtlar ephemeral'dır ve tüm eylemler ${VOLUME}/economy/audit.jsonl'e yazılır.
 * - Alt komutlar: durum, kullanici (dondur|ac), bakiye-duzelt (±1M, 2 adımlı onay),
 *   gecmis (son 30 hareket), rapor (üst 10 + şüpheli transferler), sifirla-mola, yedek-al.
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
const { economyService, formatDiscordAcct, isStrictEconomyDeveloper } = require('../economy');
const { formatPi, formatSignedPi, parseAmount, absBigInt } = require('../economy/money');
const { marketService: defaultMarketService } = require('../economy/market');
const { gamesService: defaultGamesService } = require('../economy/games');
const { GLOBAL_EVENTS } = require('../economy/market/newsLibrary');
const { SECTORS } = require('../economy/market/assets');
const { parsePriceInputToMilli, formatPriceMilli } = require('../economy/market/math');
const {
  COLOR_BLUE,
  COLOR_GREEN,
  COLOR_RED,
  COLOR_AMBER,
  COLOR_PURPLE,
  getLedgerTypeLabel,
  formatEconomyErrorMessage,
} = require('../economy/ui');

const data = new SlashCommandBuilder()
  .setName('ekonomi')
  .setNameLocalizations({ 'en-US': 'economy' })
  .setDescription('Pi_COİN yönetim ve denetim komutları (yalnızca Developer)')
  .setDescriptionLocalizations({ 'en-US': 'Pi_COİN administration and audit commands (Developer only)' })
  .addSubcommand((sub) =>
    sub
      .setName('durum')
      .setNameLocalizations({ 'en-US': 'status' })
      .setDescription('Toplam arz, Merkez Kasası, 24 saatlik akış ve sistem sağlığı')
      .setDescriptionLocalizations({ 'en-US': 'Total supply, treasury, 24h flow, and system health' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('kullanici')
      .setNameLocalizations({ 'en-US': 'user' })
      .setDescription('Bir üyenin ekonomi hesabını dondur veya aç')
      .setDescriptionLocalizations({ 'en-US': 'Freeze or unfreeze a member economy account' })
      .addStringOption((opt) =>
        opt
          .setName('islem')
          .setNameLocalizations({ 'en-US': 'action' })
          .setDescription('Dondur veya aç')
          .setDescriptionLocalizations({ 'en-US': 'Freeze or unfreeze' })
          .setRequired(true)
          .addChoices(
            { name: 'Dondur (yalnızca okuma)', name_localizations: { 'en-US': 'Freeze (read-only)' }, value: 'dondur' },
            { name: 'Aç (aktif et)', name_localizations: { 'en-US': 'Unfreeze (activate)' }, value: 'ac' }
          )
      )
      .addUserOption((opt) =>
        opt
          .setName('kisi')
          .setNameLocalizations({ 'en-US': 'user' })
          .setDescription('Hedef üye')
          .setDescriptionLocalizations({ 'en-US': 'Target member' })
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('sebep')
          .setNameLocalizations({ 'en-US': 'reason' })
          .setDescription('Denetim kaydı sebebi')
          .setDescriptionLocalizations({ 'en-US': 'Audit log reason' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('bakiye-duzelt')
      .setNameLocalizations({ 'en-US': 'adjust' })
      .setDescription('İki adımlı onayla bakiye düzelt (±1.000.000 sınır, deftere admin.adjust yazar)')
      .setDescriptionLocalizations({ 'en-US': 'Two-step confirmed balance adjustment (±1,000,000 cap)' })
      .addUserOption((opt) =>
        opt
          .setName('kisi')
          .setNameLocalizations({ 'en-US': 'user' })
          .setDescription('Hedef üye')
          .setDescriptionLocalizations({ 'en-US': 'Target member' })
          .setRequired(true)
      )
      .addIntegerOption((opt) =>
        opt
          .setName('miktar')
          .setNameLocalizations({ 'en-US': 'amount' })
          .setDescription('Artı veya eksi tam sayı tutar (±1.000.000)')
          .setDescriptionLocalizations({ 'en-US': 'Positive or negative whole integer (±1,000,000)' })
          .setMinValue(-1000000)
          .setMaxValue(1000000)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('sebep')
          .setNameLocalizations({ 'en-US': 'reason' })
          .setDescription('Zorunlu denetim sebebi')
          .setDescriptionLocalizations({ 'en-US': 'Required audit reason' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('gecmis')
      .setNameLocalizations({ 'en-US': 'history' })
      .setDescription('Bir üyenin son 30 defter hareketini gör')
      .setDescriptionLocalizations({ 'en-US': 'View the last 30 ledger entries for a member' })
      .addUserOption((opt) =>
        opt
          .setName('kisi')
          .setNameLocalizations({ 'en-US': 'user' })
          .setDescription('Hedef üye')
          .setDescriptionLocalizations({ 'en-US': 'Target member' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('rapor')
      .setNameLocalizations({ 'en-US': 'report' })
      .setDescription('Üst 10 net servet ve şüpheli transfer izleme listesi')
      .setDescriptionLocalizations({ 'en-US': 'Top 10 net worth and flagged transfer monitoring list' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('sifirla-mola')
      .setNameLocalizations({ 'en-US': 'reset-break' })
      .setDescription('Yalnızca hata durumunda bir üyenin aktif molasını kaldırır (deftere işler)')
      .setDescriptionLocalizations({ 'en-US': 'Emergency error-only break reset (logged to ledger)' })
      .addUserOption((opt) =>
        opt
          .setName('kisi')
          .setNameLocalizations({ 'en-US': 'user' })
          .setDescription('Hedef üye')
          .setDescriptionLocalizations({ 'en-US': 'Target member' })
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('sebep')
          .setNameLocalizations({ 'en-US': 'reason' })
          .setDescription('Hata/kurtarma sebebi')
          .setDescriptionLocalizations({ 'en-US': 'Error recovery reason' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('yedek-al')
      .setNameLocalizations({ 'en-US': 'backup' })
      .setDescription('Anlık görüntü yedeği alır (backups klasörüne)')
      .setDescriptionLocalizations({ 'en-US': 'Create an immediate snapshot backup' })
  )
  .addSubcommandGroup((grp) =>
    grp
      .setName('piyasa')
      .setNameLocalizations({ 'en-US': 'market' })
      .setDescription('Kurgusal borsa motoru yönetimi (yalnızca Developer)')
      .setDescriptionLocalizations({ 'en-US': 'Fictional exchange administration (Developer only)' })
      .addSubcommand((sub) =>
        sub
          .setName('durum')
          .setNameLocalizations({ 'en-US': 'status' })
          .setDescription('Varlık sayısı, motor sağlığı, tick gecikmesi, açık emirler ve Piyasa Dengesi')
          .setDescriptionLocalizations({ 'en-US': 'Asset count, engine health, lag, open orders, and market balance' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('duraklat')
          .setNameLocalizations({ 'en-US': 'pause' })
          .setDescription('Tüm kurgusal borsayı duyuruyla geçici olarak duraklatır')
          .setDescriptionLocalizations({ 'en-US': 'Temporarily pause the fictional exchange with announcement' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('devam')
          .setNameLocalizations({ 'en-US': 'resume' })
          .setDescription('Duraklatılmış kurgusal borsayı yeniden başlatır')
          .setDescriptionLocalizations({ 'en-US': 'Resume the paused fictional exchange' })
      )
      .addSubcommand((sub) =>
        sub
          .setName('olay-tetikle')
          .setNameLocalizations({ 'en-US': 'trigger-event' })
          .setDescription('Küresel borsa olayını 5 dk önceden herkese duyurarak tetikler')
          .setDescriptionLocalizations({ 'en-US': 'Announce and trigger a global market event with 5m delay' })
          .addStringOption((opt) =>
            opt
              .setName('olay')
              .setNameLocalizations({ 'en-US': 'event' })
              .setDescription('Tetiklenecek küresel olay')
              .setDescriptionLocalizations({ 'en-US': 'Global event to schedule' })
              .setRequired(true)
              .addChoices(
                ...GLOBAL_EVENTS.slice(0, 25).map((e) => ({
                  name: e.name.tr,
                  name_localizations: { 'en-US': e.name.en },
                  value: e.id,
                }))
              )
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName('varlik-ekle')
          .setNameLocalizations({ 'en-US': 'add-asset' })
          .setDescription('Yeni 4 harfli kurgusal varlık ekler (halka arz duyurusuyla)')
          .setDescriptionLocalizations({ 'en-US': 'List a new 4-letter fictional asset' })
          .addStringOption((opt) => opt.setName('kod').setDescription('4 karakter kod (örn: YENI)').setRequired(true))
          .addStringOption((opt) => opt.setName('ad').setDescription('Varlık adı').setRequired(true))
          .addStringOption((opt) =>
            opt
              .setName('sektor')
              .setDescription('Sektör anahtarı')
              .setRequired(true)
              .addChoices(
                ...Object.entries(SECTORS)
                  .slice(0, 20)
                  .map(([k, v]) => ({ name: v.tr, value: k }))
              )
          )
          .addIntegerOption((opt) =>
            opt
              .setName('tier')
              .setDescription('Risk kademesi (1, 2 veya 3)')
              .setRequired(true)
              .addChoices({ name: 'Tier 1', value: 1 }, { name: 'Tier 2', value: 2 }, { name: 'Tier 3', value: 3 })
          )
          .addStringOption((opt) => opt.setName('fiyat').setDescription('Başlangıç fiyatı (Pi, örn: 100)').setRequired(true))
          .addNumberOption((opt) => opt.setName('oynaklik').setDescription('Günlük oynaklık % (örn: 4.5)').setRequired(true))
      )
      .addSubcommand((sub) =>
        sub
          .setName('varlik-kaldir')
          .setNameLocalizations({ 'en-US': 'delist-asset' })
          .setDescription('Halka arz geri çekme: tüm sahiplere son fiyattan kapanış ödeyip kaldırır')
          .setDescriptionLocalizations({ 'en-US': 'Delist an asset and settle all holders at last price' })
          .addStringOption((opt) => opt.setName('kod').setDescription('Kaldırılacak varlık kodu').setRequired(true))
      )
      .addSubcommand((sub) =>
        sub
          .setName('varlik-ayar')
          .setNameLocalizations({ 'en-US': 'asset-config' })
          .setDescription('Mevcut bir varlığın oynaklık, temettü veya beta ayarını günceller')
          .setDescriptionLocalizations({ 'en-US': 'Update volatility, dividend, or beta of an existing asset' })
          .addStringOption((opt) => opt.setName('kod').setDescription('Varlık kodu').setRequired(true))
          .addNumberOption((opt) => opt.setName('oynaklik').setDescription('Yeni günlük oynaklık %').setRequired(false))
          .addNumberOption((opt) => opt.setName('temettu').setDescription('Haftalık temettü %').setRequired(false))
          .addNumberOption((opt) => opt.setName('beta').setDescription('Piyasa betası (-1.5 .. 2.5)').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub
          .setName('sezon-kapat')
          .setNameLocalizations({ 'en-US': 'close-season' })
          .setDescription('Haftalık veya aylık liderlik anlık kaydını alıp sezon kapanışı duyurur')
          .setDescriptionLocalizations({ 'en-US': 'Record weekly/monthly leaderboard snapshot and announce close' })
          .addStringOption((opt) =>
            opt
              .setName('donem')
              .setDescription('Haftalık veya aylık')
              .setRequired(true)
              .addChoices({ name: 'Haftalık', value: 'week' }, { name: 'Aylık', value: 'month' })
          )
      )
  );

async function execute(interaction, { service = economyService, market = defaultMarketService, games = defaultGamesService } = {}) {
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  // SIKI Developer rolü denetimi (Yönetmenlik / Yönetici tek başına YETMEZ)
  if (!isStrictEconomyDeveloper(interaction.member)) {
    return interaction.reply({
      content: isEn
        ? '⛔ The `/economy` command is restricted strictly to the **Developer** role.'
        : '⛔ `/ekonomi` komutu yalnızca **Developer** rolüne özeldir.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const group = typeof interaction.options.getSubcommandGroup === 'function'
    ? interaction.options.getSubcommandGroup(false)
    : null;
  const sub = interaction.options.getSubcommand();
  const cur = economyConfig.CURRENCY;

  // 0. /ekonomi piyasa ... alt komut grubu (seed-tohum ASLA açığa çıkarılmaz)
  if (group === 'piyasa') {
    if (sub === 'durum') {
      const mst = market.getAdminMarketStatus();
      const embed = new EmbedBuilder()
        .setTitle(isEn ? '🏛️ Fictional Exchange Engine Status' : '🏛️ Kurgusal Borsa Motor Durumu')
        .setColor(mst.paused ? COLOR_AMBER : mst.haltedCodes.length > 0 ? COLOR_RED : COLOR_GREEN)
        .setDescription(
          [
            `• **${isEn ? 'Engine' : 'Motor'}:** ${mst.paused ? '⏸️ Duraklatıldı' : '🟢 Çalışıyor'} | **${isEn ? 'Assets' : 'Varlık'}:** \`${mst.assetCount}\` | **Tick:** \`#${mst.tickCount}\` (Gecikme: \`${mst.lastTickLagMs}ms\`)`,
            `• **${isEn ? 'Market Balance (Treasury)' : 'Piyasa Dengesi (Kasa)'}:** \`${formatPi(mst.marketBalancePi, lang)}\``,
            `• **${isEn ? 'Open Orders' : 'Açık Emir'}:** \`${mst.openOrderCount}\` | **SSE:** \`${mst.sseClients}\` | **${isEn ? 'Mood' : 'Hava'}:** \`${mst.mood.score}/100\``,
            `• **${isEn ? 'Halts' : 'Devre Kesici (Halt)'}:** ${mst.haltedCodes.length > 0 ? mst.haltedCodes.map((c) => `\`${c}\``).join(', ') : isEn ? 'None' : 'Yok'}`,
            `• **${isEn ? 'Active Event' : 'Aktif Olay'}:** ${mst.activeEvent ? `${isEn ? mst.activeEvent.name.en : mst.activeEvent.name.tr} (<t:${Math.floor(mst.activeEvent.endsAt / 1000)}:R>)` : isEn ? 'None' : 'Yok'} (${isEn ? 'Pending manual' : 'Bekleyen manuel'}: \`${mst.pendingManualEvents}\`)`,
            `• **${isEn ? 'News Channel' : 'Haber Kanalı'}:** ${mst.newsChannelConfigured ? `<#${mst.newsChannelId}>` : isEn ? 'API/SSE only (not set)' : 'Yalnızca API/SSE (kanal tanımsız)'}`,
          ].join('\n')
        );
      return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }

    if (sub === 'duraklat' || sub === 'devam') {
      const res = await market.adminSetPaused({
        paused: sub === 'duraklat',
        adminId: interaction.user.id,
        guild: interaction.guild,
      });
      return interaction.reply({
        content: res.paused
          ? '⏸️ Kurgusal borsa duraklatıldı (duyuru + audit.jsonl yazıldı).'
          : '▶️ Kurgusal borsa yeniden işleme açıldı (duyuru + audit.jsonl yazıldı).',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'olay-tetikle') {
      const eventId = interaction.options.getString('olay', true);
      const res = await market.adminTriggerEvent({
        eventId,
        adminId: interaction.user.id,
        guild: interaction.guild,
      });
      if (!res.ok) {
        return interaction.reply({ content: `❌ ${res.error || res.code}`, flags: MessageFlags.Ephemeral });
      }
      return interaction.reply({
        content: `📣 \`${eventId}\` olayı herkese önceden duyuruldu ve **${res.delayMin} dakika sonra** (<t:${Math.floor(res.startsAt / 1000)}:R>) yürürlüğe girecek (audit.jsonl yazıldı).`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'varlik-ekle') {
      const code = interaction.options.getString('kod', true).trim().toUpperCase();
      const nameStr = interaction.options.getString('ad', true).trim();
      const sector = interaction.options.getString('sektor', true);
      const tier = interaction.options.getInteger('tier', true);
      const priceMilli = parsePriceInputToMilli(interaction.options.getString('fiyat', true));
      const dailyVol = interaction.options.getNumber('oynaklik', true);
      if (!priceMilli) {
        return interaction.reply({ content: '❌ Geçersiz başlangıç fiyatı.', flags: MessageFlags.Ephemeral });
      }
      const res = await market.adminAddAsset({
        rawDef: { code, name: { tr: nameStr, en: nameStr }, sector, tier, startPrice: Number(priceMilli), dailyVol },
        adminId: interaction.user.id,
        guild: interaction.guild,
      });
      if (!res.ok) return interaction.reply({ content: `❌ ${res.error || res.code}`, flags: MessageFlags.Ephemeral });
      return interaction.reply({
        content: `🔔 \`${res.asset.code}\` borsaya eklendi (${formatPriceMilli(res.asset.startPrice, 'tr')}, duyuru + audit.jsonl yazıldı).`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'varlik-kaldir') {
      const code = interaction.options.getString('kod', true).trim().toUpperCase();
      const res = await market.adminDelistAsset({
        code,
        adminId: interaction.user.id,
        guild: interaction.guild,
      });
      if (!res.ok) return interaction.reply({ content: `❌ ${res.error || res.code}`, flags: MessageFlags.Ephemeral });
      return interaction.reply({
        content: `📤 \`${res.code}\` halka arz geri çekme ile kaldırıldı; \`${res.settledHolders}\` sahibin pozisyonu son fiyattan (${formatPriceMilli(res.lastPriceMilli, 'tr')}) kapatıldı.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'varlik-ayar') {
      const code = interaction.options.getString('kod', true).trim().toUpperCase();
      const patch = {};
      const vol = interaction.options.getNumber('oynaklik');
      const div = interaction.options.getNumber('temettu');
      const beta = interaction.options.getNumber('beta');
      if (vol !== null) patch.dailyVol = vol;
      if (div !== null) patch.weeklyYieldPct = div;
      if (beta !== null) patch.beta = beta;
      const res = await market.adminUpdateAsset({ code, patch, adminId: interaction.user.id, guild: interaction.guild });
      if (!res.ok) return interaction.reply({ content: `❌ ${res.error || res.code}`, flags: MessageFlags.Ephemeral });
      return interaction.reply({
        content: `⚙️ \`${res.asset.code}\` parametreleri güncellendi (duyuru + audit.jsonl yazıldı).`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (sub === 'sezon-kapat') {
      const period = interaction.options.getString('donem', true);
      const res = await market.adminCloseSeason({ period, adminId: interaction.user.id, guild: interaction.guild });
      return interaction.reply({
        content: `🏆 \`${res.periodKey}\` (${period}) sezon kapanışı kaydedildi ve duyuruldu (audit.jsonl yazıldı).`,
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  // 1. /ekonomi durum (Piyasa Dengesi + Şans Oyunları kimliksiz 7g RTP & sapma tablosu dahil)
  if (sub === 'durum') {
    const st = service.getAdminStatus();
    const gStats = games.getAdminGamesStats();
    const allWarnings = [...st.warnings, ...(gStats.deviationWarnings || [])];

    const lastVerifyStr = st.lastVerifyResult
      ? `${st.lastVerifyResult.ok ? '✅ OK' : '⚠️ HATA'} (${st.lastVerifyResult.entriesChecked} satır, <t:${Math.floor(st.lastVerifyResult.checkedAt / 1000)}:R>)`
      : isEn
        ? 'Not run yet (`npm run eco:verify`)'
        : 'Henüz çalıştırılmadı (`npm run eco:verify`)';

    const warningsText =
      allWarnings.length > 0
        ? allWarnings.map((w) => `⚠️ \`${w}\``).join('\n')
        : isEn
          ? '✅ No active warnings'
          : '✅ Aktif uyarı yok';

    const gameLines = gStats.rows.map((r) => {
      const rtpStr = r.realizedRtp7dPct !== null ? `${r.realizedRtp7dPct}%` : '—';
      const warnTag = r.deviationWarning ? ' ⚠️' : '';
      return `${r.emoji} \`${r.id}\`: ${r.totalRounds} tur | 7g RTP \`${rtpStr}\` (hedef \`${r.targetRtpPct}%\`) | Kasa \`${formatSignedPi(r.houseNet, lang)}\`${warnTag}`;
    });

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `🏛️ ${cur.NAME} Economy Status` : `🏛️ ${cur.NAME} Ekonomi Durumu`)
      .setColor(allWarnings.length > 0 ? COLOR_RED : COLOR_GREEN)
      .setDescription(
        [
          `**${isEn ? 'Supply, Treasury & Escrow' : 'Arz, Merkez Kasası ve Escrow'}**`,
          `• ${isEn ? 'Net Supply' : 'Toplam Arz'}: \`${formatPi(st.totalSupply, lang)}\` (Mint: \`${formatPi(st.totalMint, lang)}\` | Burn: \`${formatPi(st.totalBurn, lang)}\`)`,
          `• ${isEn ? 'Treasury (Market Balance)' : 'Merkez Kasası (Piyasa Dengesi)'}: \`${formatPi(st.treasury, lang)}\` | Escrow: \`${formatPi(st.escrow || '0', lang)}\` | Seq: \`#${st.lastSeq}\``,
          '',
          `**${isEn ? 'Last 24h Flow' : 'Son 24 Saatlik Akış'}**`,
          `• Faucet: \`+${formatPi(st.flow24h.faucet, lang)}\` | ${isEn ? 'Fees' : 'Ücret'}: \`${formatPi(st.flow24h.fee, lang)}\` | ${isEn ? 'Tax' : 'Vergi'}: \`${formatPi(st.flow24h.tax, lang)}\` | ${isEn ? 'Burn' : 'Yakılan'}: \`${formatPi(st.flow24h.burn, lang)}\``,
          `• ${isEn ? 'Daily Faucet Pool' : 'Günlük Faucet Kotası'}: \`${formatPi(st.faucetDailyUsed, lang)}\` / \`${formatPi(st.faucetDailyCap, lang)}\``,
          '',
          `**${isEn ? 'Chance Games (Anonymous 7d RTP)' : 'Şans Oyunları (Kimliksiz 7g RTP)'}** (${isEn ? 'Open' : 'Açık'}: \`${gStats.activeSessionsCount}\` | ${isEn ? 'Duels' : 'Düello'}: \`${gStats.pendingDuelsCount}\`)`,
          ...gameLines,
          '',
          `**${isEn ? 'Accounts & Data' : 'Hesaplar ve Bilgi'}**`,
          `• ${isEn ? 'Active' : 'Aktif'}: \`${st.accounts.active}\` | ${isEn ? 'Frozen' : 'Dondurulmuş'}: \`${st.accounts.frozen}\` | ${isEn ? 'Deleted' : 'Silinen'}: \`${st.accounts.deleted}\` | ${isEn ? 'Fact Cards' : 'Bilgi Kartı'}: \`${st.factsCount}\``,
          `• ${isEn ? 'Last eco:verify' : 'Son eco:verify'}: ${lastVerifyStr}`,
          '',
          `**${isEn ? 'Alerts' : 'Uyarılar'}**\n${warningsText}`,
        ]
          .join('\n')
          .slice(0, 4096)
      );

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 2. /ekonomi kullanici dondur|ac
  if (sub === 'kullanici') {
    const action = interaction.options.getString('islem', true);
    const targetUser = interaction.options.getUser('kisi', true);
    const reason = interaction.options.getString('sebep', true);
    const targetAcct = formatDiscordAcct(targetUser.id);
    const nextStatus = action === 'dondur' ? 'frozen' : 'active';

    const res = await service.setAccountStatus({
      acct: targetAcct,
      status: nextStatus,
      actorId: interaction.user.id,
      reason,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    return interaction.reply({
      content: isEn
        ? `✅ Account \`${targetAcct}\` status updated to \`${nextStatus}\` (logged to audit.jsonl).`
        : `✅ \`${targetAcct}\` hesabının durumu \`${nextStatus}\` olarak güncellendi (audit.jsonl kaydı yazıldı).`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 3. /ekonomi bakiye-duzelt (iki adımlı onay)
  if (sub === 'bakiye-duzelt') {
    const targetUser = interaction.options.getUser('kisi', true);
    const rawDelta = interaction.options.getInteger('miktar', true);
    const reason = interaction.options.getString('sebep', true).trim();
    const targetAcct = formatDiscordAcct(targetUser.id);

    const delta = parseAmount(rawDelta, { allowZero: false, allowNegative: true });
    const maxAbs = BigInt(economyConfig.ADMIN.MAX_ADJUST_AMOUNT || 1_000_000);
    if (delta === null || absBigInt(delta) > maxAbs) {
      return interaction.reply({
        content: isEn
          ? '❌ Adjustment must be a non-zero integer within ±1,000,000.'
          : '❌ Düzeltme tutarı sıfır dışında ±1.000.000 aralığında tam sayı olmalıdır.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const token = service.createConfirmationToken({
      kind: 'admin_adjust',
      ownerId: interaction.user.id,
      payload: {
        targetAcct,
        delta: delta.toString(),
        reason,
        idempotencyKey: `discord:${interaction.id}`,
      },
    });

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '⚠️ Confirm Admin Balance Adjustment' : '⚠️ Bakiye Düzeltme İki Adımlı Onayı')
      .setColor(COLOR_AMBER)
      .setDescription(
        [
          `• **${isEn ? 'Target' : 'Hedef'}:** \`${targetAcct}\` (${escapeEmbedText(targetUser.username, 48)})`,
          `• **${isEn ? 'Adjustment' : 'Düzeltme'}:** ${formatSignedPi(delta, lang, { includeUnit: true })}`,
          `• **${isEn ? 'Reason' : 'Sebep'}:** \`${escapeEmbedText(reason, 120)}\``,
          `• **${isEn ? 'Ledger Type' : 'Defter Türü'}:** \`admin.adjust\` + \`audit.jsonl\` + yetkili log`,
        ].join('\n')
      );

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`eco_adm_ok:${token}`)
        .setLabel(isEn ? '✅ Confirm Adjustment' : '✅ Düzeltmeyi Onayla')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(`eco_adm_no:${token}`)
        .setLabel(isEn ? '❌ Cancel' : '❌ İptal')
        .setStyle(ButtonStyle.Secondary)
    );

    return interaction.reply({
      embeds: [embed],
      components: [row],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 4. /ekonomi gecmis (son 30 hareket)
  if (sub === 'gecmis') {
    const targetUser = interaction.options.getUser('kisi', true);
    const targetAcct = formatDiscordAcct(targetUser.id);
    const hist = service.getHistory(targetAcct, { limit: 30 });
    const lines =
      hist.items.length === 0
        ? [isEn ? '*No ledger entries found.*' : '*Defter hareketi bulunamadı.*']
        : hist.items.map((item) => {
            const unix = Math.floor((Number(item.ts) || 0) / 1000);
            const label = getLedgerTypeLabel(item.type, lang);
            const signedVal = item.signedAmount !== undefined ? item.signedAmount : item.amount;
            const rowId = item.id ?? item.seq;
            return `\`#${rowId}\` ${formatSignedPi(signedVal, lang, { includeUnit: true })} — ${label} • <t:${unix}:R>`;
          });

    const embed = new EmbedBuilder()
      .setTitle(
        isEn
          ? `📜 Admin History: ${targetAcct} (Last 30)`
          : `📜 Yönetici Geçmişi: ${targetAcct} (Son 30)`
      )
      .setColor(COLOR_BLUE)
      .setDescription(lines.join('\n').slice(0, 4096));

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 5. /ekonomi rapor
  if (sub === 'rapor') {
    const report = service.getAdminReport({ guild: interaction.guild });
    const topLines =
      report.topNetWorth.length === 0
        ? [isEn ? '*Empty*' : '*Boş*']
        : report.topNetWorth.map(
            (x) =>
              `**#${x.rank}** ${escapeEmbedText(x.label, 36)}${x.isStaff ? ' `🛡️`' : ''} — \`${formatPi(x.netWorth, lang)}\``
          );

    const suspLines =
      report.suspiciousTransfers.length === 0
        ? [isEn ? '✅ No flagged transfers.' : '✅ Şüpheli transfer kaydı yok.']
        : report.suspiciousTransfers.slice(0, 10).map((s) => {
            const unix = Math.floor((Number(s.ts) || 0) / 1000);
            return `• \`${s.from}\` ➜ \`${s.to}\` | \`${formatPi(s.amount, lang)}\` | \`${(s.flags || []).join(',')}\` | <t:${unix}:R>`;
          });

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '📊 Economy Admin Report' : '📊 Ekonomi Yönetici Raporu')
      .setColor(COLOR_PURPLE)
      .addFields(
        {
          name: isEn ? '💎 Top 10 Net Worth' : '💎 Üst 10 Net Servet',
          value: topLines.join('\n').slice(0, 1024),
        },
        {
          name: isEn ? '🔎 Flagged Transfers' : '🔎 Şüpheli Transfer İzleme Listesi',
          value: suspLines.join('\n').slice(0, 1024),
        }
      );

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 6. /ekonomi sifirla-mola
  if (sub === 'sifirla-mola') {
    const targetUser = interaction.options.getUser('kisi', true);
    const reason = interaction.options.getString('sebep', true);
    const targetAcct = formatDiscordAcct(targetUser.id);

    const res = await service.adminResetBreak({
      acct: targetAcct,
      adminId: interaction.user.id,
      reason,
      guild: interaction.guild,
    });

    if (!res.ok) {
      return interaction.reply({
        content: formatEconomyErrorMessage(res, lang),
        flags: MessageFlags.Ephemeral,
      });
    }

    return interaction.reply({
      content: isEn
        ? `🔓 Emergency break reset applied to \`${targetAcct}\` (Ledger \`#${res.seq}\`, audit.jsonl updated).`
        : `🔓 \`${targetAcct}\` hesabının molası hata kurtarma kapsamında sıfırlandı (Defter \`#${res.seq}\`, audit.jsonl yazıldı).`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 7. /ekonomi yedek-al
  const bak = service.adminTakeBackup({ adminId: interaction.user.id });
  return interaction.reply({
    content: isEn
      ? `💾 Economy snapshot backup created for \`${bak.day}\` (stored in \`backups/\`, audit.jsonl updated).`
      : `💾 \`${bak.day}\` günü için ekonomi anlık görüntü yedeği alındı (\`backups/\` klasörüne kaydedildi, audit.jsonl güncellendi).`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

module.exports = {
  data,
  execute,
};
