/**
 * /sans Slash Komutu — Pi_COİN 9 Şans Oyunu (src/commands/sans.js)
 *
 * - Yeni eklenen TEK slash komutudur (/sans, en-US: /games).
 * - Oynanan alt komutlar YALNIZCA COMMAND_CHANNEL_IDS içinde çalışır; bilgi ve dogrula her yerde ephemeral çalışır.
 * - Her mesajın altbilgisinde "Sanal oyun parasıdır; gerçek değeri yoktur." yer alır.
 * - Herkese açık oyun mesajları 15 dk sonra otomatik temizlenir; allowedMentions: { parse: [] } (düello B etiketi hariç).
 * - Bahis alanı tam sayı veya "%25", "%50", "yarisi", "hepsi" destekler (bahis tavanı cüzdanın tamamıdır).
 */

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');

const economyConfig = require('../../config/economy.config');
const gamesConfig = require('../../config/games.economy.config');
const { resolveLang } = require('../utils/i18n');
const { formatDiscordAcct } = require('../economy');
const { formatPi } = require('../economy/money');
const { COLOR_GREEN, COLOR_BLUE, COLOR_PURPLE } = require('../economy/ui');
const { gamesService: defaultGamesService } = require('../economy/games');
const {
  getGameDisclaimer,
  schedulePublicMessageCleanup,
  safeEditMessage,
  formatGameErrorMessage,
  buildBlackjackActivePayload,
  buildBlackjackResultPayload,
  buildMinesActivePayload,
  buildScratchActivePayload,
  buildRocketActivePayload,
  buildRocketResultPayload,
  startRocketDiscordLoop,
  buildDuelOfferPayload,
  buildInstantGameResultPayload,
  buildGameInfoEmbed,
  buildVerifyProofEmbed,
} = require('../economy/games/ui');

const GAME_CHOICES = [
  { name: '🪙 Yazı-Tura', name_localizations: { 'en-US': '🪙 Coin Flip' }, value: 'yazitura' },
  { name: '🎰 Piyade Slot', name_localizations: { 'en-US': '🎰 Piyade Slots' }, value: 'slot' },
  { name: '🃏 Blackjack', name_localizations: { 'en-US': '🃏 Blackjack' }, value: 'blackjack' },
  { name: '🚀 Taç Roketi', name_localizations: { 'en-US': '🚀 Crown Rocket' }, value: 'roket' },
  { name: '💎 Mayın', name_localizations: { 'en-US': '💎 Mines' }, value: 'mayin' },
  { name: '🎡 Taç Çarkı', name_localizations: { 'en-US': '🎡 Crown Wheel' }, value: 'cark' },
  { name: '🎟️ Haftalık Piyango', name_localizations: { 'en-US': '🎟️ Weekly Lottery' }, value: 'piyango' },
  { name: '⚔️ Düello', name_localizations: { 'en-US': '⚔️ Duel' }, value: 'duello' },
  { name: '🎫 Piyade Kazı Kazan', name_localizations: { 'en-US': '🎫 Piyade Scratch' }, value: 'kazikazan' },
];

const data = new SlashCommandBuilder()
  .setName('sans')
  .setNameLocalizations({ 'en-US': 'games' })
  .setDescription('Pi_COİN kanıtlanabilir adil sanal şans oyunları')
  .setDescriptionLocalizations({ 'en-US': 'Pi_COİN provably fair virtual chance games' })
  .addSubcommand((sub) =>
    sub
      .setName('yazitura')
      .setNameLocalizations({ 'en-US': 'coinflip' })
      .setDescription('Yazı-Tura oyna (%47.5 kazanma, 2.0x ödeme)')
      .setDescriptionLocalizations({ 'en-US': 'Play Coin Flip (47.5% win chance, 2.0x payout)' })
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (sayı, %25, yarisi veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (number, %25, half, or all)' })
          .setRequired(true)
      )
      .addStringOption((o) =>
        o
          .setName('taraf')
          .setNameLocalizations({ 'en-US': 'side' })
          .setDescription('Yazı veya Tura')
          .setDescriptionLocalizations({ 'en-US': 'Heads or Tails' })
          .addChoices(
            { name: 'Yazı', name_localizations: { 'en-US': 'Heads' }, value: 'yazi' },
            { name: 'Tura', name_localizations: { 'en-US': 'Tails' }, value: 'tura' }
          )
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('slot')
      .setNameLocalizations({ 'en-US': 'slots' })
      .setDescription('Piyade Slot oyna (3 makara, 250x max, %93 RTP)')
      .setDescriptionLocalizations({ 'en-US': 'Play Piyade Slots (3 reels, 250x max, 93% RTP)' })
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (sayı, %25, yarisi veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (number, %25, half, or all)' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('blackjack')
      .setNameLocalizations({ 'en-US': 'blackjack' })
      .setDescription('Blackjack oyna (6 deste, 6:5, Çek/Dur/İkiye Katla)')
      .setDescriptionLocalizations({ 'en-US': 'Play Blackjack (6 decks, 6:5, Hit/Stand/Double)' })
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (sayı, %25, yarisi veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (number, %25, half, or all)' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('roket')
      .setNameLocalizations({ 'en-US': 'rocket' })
      .setDescription('Taç Roketi oyna (patlamadan çek, 1000x max)')
      .setDescriptionLocalizations({ 'en-US': 'Play Crown Rocket (cashout before crash, 1000x max)' })
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (sayı, %25, yarisi veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (number, %25, half, or all)' })
          .setRequired(true)
      )
      .addNumberOption((o) =>
        o
          .setName('otomatik-cek')
          .setNameLocalizations({ 'en-US': 'auto-cashout' })
          .setDescription('İsteğe bağlı otomatik çekme çarpanı (örn: 2.5)')
          .setDescriptionLocalizations({ 'en-US': 'Optional auto-cashout target multiplier (e.g., 2.5)' })
          .setMinValue(1.05)
          .setMaxValue(1000)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('mayin')
      .setNameLocalizations({ 'en-US': 'mines' })
      .setDescription('4×4 Mayın oyna (2–8 mayın, her güvenli karede artan çarpan)')
      .setDescriptionLocalizations({ 'en-US': 'Play 4x4 Mines (2–8 mines, rising multiplier)' })
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (sayı, %25, yarisi veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (number, %25, half, or all)' })
          .setRequired(true)
      )
      .addIntegerOption((o) =>
        o
          .setName('mayin-sayisi')
          .setNameLocalizations({ 'en-US': 'mines' })
          .setDescription('Mayın sayısı (2–8, varsayılan 3)')
          .setDescriptionLocalizations({ 'en-US': 'Mine count (2–8, default 3)' })
          .setMinValue(2)
          .setMaxValue(8)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('cark')
      .setNameLocalizations({ 'en-US': 'wheel' })
      .setDescription('Taç Çarkı çevir (0x–25x, %92 RTP)')
      .setDescriptionLocalizations({ 'en-US': 'Spin Crown Wheel (0x–25x, 92% RTP)' })
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (sayı, %25, yarisi veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (number, %25, half, or all)' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('cark-bedava')
      .setNameLocalizations({ 'en-US': 'free-wheel' })
      .setDescription('Günlük bedava Taç Çarkı çevir (50–500 Pi, bahissiz)')
      .setDescriptionLocalizations({ 'en-US': 'Spin the daily free Crown Wheel (50–500 Pi, no bet)' })
  )
  .addSubcommand((sub) =>
    sub
      .setName('piyango')
      .setNameLocalizations({ 'en-US': 'lottery' })
      .setDescription('Haftalık Piyango durumu veya bilet alımı (Pazar 21:00 TR)')
      .setDescriptionLocalizations({ 'en-US': 'Weekly Lottery status or buy tickets (Sun 21:00 TR)' })
      .addStringOption((o) =>
        o
          .setName('islem')
          .setNameLocalizations({ 'en-US': 'action' })
          .setDescription('Durumu gör veya bilet al')
          .setDescriptionLocalizations({ 'en-US': 'View status or buy tickets' })
          .addChoices(
            { name: 'Durum', name_localizations: { 'en-US': 'Status' }, value: 'durum' },
            { name: 'Bilet Al', name_localizations: { 'en-US': 'Buy Tickets' }, value: 'bilet-al' }
          )
      )
      .addIntegerOption((o) =>
        o
          .setName('adet')
          .setNameLocalizations({ 'en-US': 'count' })
          .setDescription('Alınacak bilet adedi (1–20, her biri 100 Pi)')
          .setDescriptionLocalizations({ 'en-US': 'Number of tickets to buy (1–20, 100 Pi each)' })
          .setMinValue(1)
          .setMaxValue(20)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('duello')
      .setNameLocalizations({ 'en-US': 'duel' })
      .setDescription('Başka bir üyeye bahisle %50/%50 düello teklif et')
      .setDescriptionLocalizations({ 'en-US': 'Challenge another member to a 50/50 Pi_COİN duel' })
      .addUserOption((o) =>
        o
          .setName('kisi')
          .setNameLocalizations({ 'en-US': 'user' })
          .setDescription('Meydan okunacak üye')
          .setDescriptionLocalizations({ 'en-US': 'Member to challenge' })
          .setRequired(true)
      )
      .addStringOption((o) =>
        o
          .setName('bahis')
          .setNameLocalizations({ 'en-US': 'bet' })
          .setDescription('Bahis (en az 10 Pi, cüzdan bakiyen kadar veya hepsi)')
          .setDescriptionLocalizations({ 'en-US': 'Bet (min 10 Pi, up to your wallet balance or all)' })
          .setRequired(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('kazikazan')
      .setNameLocalizations({ 'en-US': 'scratch' })
      .setDescription('Piyade Kazı Kazan bileti aç (3×3 ızgara + Çarpan, 1000x max, %91 RTP)')
      .setDescriptionLocalizations({ 'en-US': 'Play Piyade Scratch (3x3 grid + Multiplier, 1000x max, 91% RTP)' })
      .addIntegerOption((o) =>
        o
          .setName('bilet')
          .setNameLocalizations({ 'en-US': 'ticket' })
          .setDescription('Bilet fiyatı (25, 50, 100 veya 250 Pi)')
          .setDescriptionLocalizations({ 'en-US': 'Ticket price (25, 50, 100, or 250 Pi)' })
          .setRequired(true)
          .setAutocomplete(true)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('bilgi')
      .setNameLocalizations({ 'en-US': 'info' })
      .setDescription('Oyun kuralları, ödeme tabloları, hedef RTP ve iflas kuralı')
      .setDescriptionLocalizations({ 'en-US': 'Game rules, paytables, target RTP, and bankruptcy rule' })
      .addStringOption((o) =>
        o
          .setName('oyun')
          .setNameLocalizations({ 'en-US': 'game' })
          .setDescription('Ayrıntı görmek istediğin oyun')
          .setDescriptionLocalizations({ 'en-US': 'Specific game to inspect' })
          .addChoices(...GAME_CHOICES)
      )
  )
  .addSubcommand((sub) =>
    sub
      .setName('dogrula')
      .setNameLocalizations({ 'en-US': 'verify' })
      .setDescription('Tamamlanan bir turun HMAC-SHA256 kanıtını ve sunucu tohumunu doğrula')
      .setDescriptionLocalizations({ 'en-US': 'Verify the provably fair HMAC-SHA256 seed of a round' })
      .addStringOption((o) =>
        o
          .setName('tur')
          .setNameLocalizations({ 'en-US': 'round' })
          .setDescription('Tur kimliği (örn: yaz_a1b2c3d4e5f6)')
          .setDescriptionLocalizations({ 'en-US': 'Round ID (e.g., yaz_a1b2c3d4e5f6)' })
          .setRequired(true)
      )
  );

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCommandChannel(channelId, cfg = economyConfig) {
  const allowed = Array.isArray(cfg.COMMAND_CHANNEL_IDS) ? cfg.COMMAND_CHANNEL_IDS : [];
  if (allowed.length === 0) return true;
  return allowed.includes(String(channelId || ''));
}

async function execute(interaction, { games = defaultGamesService, skipAnimations = false } = {}) {
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';
  const sub = interaction.options.getSubcommand();
  const userId = interaction.user.id;
  const acct = formatDiscordAcct(userId);

  // 1. Her yerde ephemeral çalışan bilgi ve doğrulama alt komutları
  if (sub === 'bilgi') {
    const gameOpt = interaction.options.getString('oyun');
    return interaction.reply({
      embeds: [buildGameInfoEmbed(gameOpt, lang)],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (sub === 'dogrula') {
    const roundId = interaction.options.getString('tur', true).trim();
    const proof = games.getRoundProof(roundId);
    return interaction.reply({
      embeds: [buildVerifyProofEmbed(proof, lang)],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 2. Oynanan tüm alt komutlar YALNIZCA bot komut kanalında (COMMAND_CHANNEL_IDS) çalışır!
  if (!isCommandChannel(interaction.channelId)) {
    const chId = economyConfig.COMMAND_CHANNEL_IDS?.[0];
    const chMention = chId ? `<#${chId}>` : isEn ? 'the bot commands channel' : 'bot komut kanalında';
    return interaction.reply({
      content:
        (isEn
          ? `📍 Chance game commands can only be played in ${chMention}. (\`/games info\` and \`/games verify\` work anywhere.)`
          : `📍 Şans oyunu komutları yalnızca ${chMention} kanalında oynanabilir. (\`/sans bilgi\` ve \`/sans dogrula\` her yerde çalışır.)`) +
        `\n*${getGameDisclaimer(lang)}*`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // 3. GÜNLÜK BEDAVA ÇARK
  if (sub === 'cark-bedava') {
    const res = await games.spinFreeWheel({
      acct,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    const nextUnix = Math.floor(res.nextDailyAt / 1000);
    const sliceText =
      Number.isInteger(res.sliceIndex) && res.sliceCount
        ? `• **${isEn ? 'Landed Slice' : 'Kazanılan Dilim'}:** \`#${res.sliceIndex + 1}/${res.sliceCount}\` (**+${formatPi(res.amount, lang)}**)\n`
        : '';
    const embed = new EmbedBuilder()
      .setTitle(isEn ? '🎡 Daily Free Crown Wheel!' : '🎡 Günlük Bedava Taç Çarkı!')
      .setColor(COLOR_GREEN)
      .setDescription(
        [
          `${sliceText}🟢 **+${formatPi(res.amount, lang)}**  •  🪙 **${isEn ? 'Balance' : 'Bakiye'}:** \`${formatPi(res.balance, lang)}\``,
          `• ${isEn ? 'Next free spin' : 'Sonraki bedava hak'}: <t:${nextUnix}:R>`,
          `🔍 \`/sans dogrula ${res.roundId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\``,
        ].join('\n')
      )
      .setFooter({ text: getGameDisclaimer(lang) });
    const msg = await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] }, fetchReply: true });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // 4. HAFTALIK PİYANGO
  if (sub === 'piyango') {
    const act = interaction.options.getString('islem') || 'durum';
    if (act === 'bilet-al') {
      const count = interaction.options.getInteger('adet') || 1;
      const res = await games.buyLotteryTickets({
        acct,
        count,
        member: interaction.member,
        guild: interaction.guild,
        idempotencyKey: `discord:${interaction.id}`,
      });
      if (!res.ok) {
        return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
      }
      const lot = res.lottery;
      const drawUnix = Math.floor(lot.nextDrawAt / 1000);
      const boughtNos = (res.tickets || []).map((t) => `\`${t.no}\``).join(', ');
      const embed = new EmbedBuilder()
        .setTitle(isEn ? `🎟️ Bought ${res.boughtCount} Lottery Ticket(s)!` : `🎟️ ${res.boughtCount} Piyango Bileti Alındı!`)
        .setColor(COLOR_GREEN)
        .setDescription(
          [
            `• **${isEn ? 'Ticket Numbers' : 'Bilet Numaraların'}:** ${boughtNos || '-'}`,
            `• **${isEn ? 'Spent' : 'Tutar'}:** \`-${formatPi(res.cost, lang)}\` | 🪙 **${isEn ? 'Balance' : 'Bakiye'}:** \`${formatPi(res.balance, lang)}\``,
            `• **${isEn ? 'Your Tickets' : 'Toplam Biletin'}:** \`${lot.userTickets}/${lot.maxTicketsPerUserWeek}\` (**%${lot.userChancePct}** ${isEn ? 'chance' : 'şans'})`,
            `• **${isEn ? 'Pool' : 'Havuz'}:** \`${formatPi(lot.totalPool, lang)}\` (\`${lot.totalTickets}\` ${isEn ? 'tickets' : 'bilet'}, \`${lot.participants}\` ${isEn ? 'participants' : 'katılımcı'}) • ${isEn ? 'Draw' : 'Çekiliş'}: <t:${drawUnix}:R>`,
            `• 💳 ${isEn ? 'Prizes are paid automatically to winners’ wallets.' : 'Ödüller çekiliş sonrası kazananların cüzdanına otomatik yatırılır.'}`,
            `🔐 \`${lot.drawId}\` • SHA-256: \`${lot.commitHash.slice(0, 14)}…\``,
          ].join('\n')
        )
        .setFooter({ text: getGameDisclaimer(lang) });
      const msg = await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] }, fetchReply: true });
      schedulePublicMessageCleanup(msg);
      return msg;
    }

    const lot = games.getLotteryState({ acct });
    const drawUnix = Math.floor(lot.nextDrawAt / 1000);
    const myTicketNos = Array.isArray(lot.userTicketNos) && lot.userTicketNos.length > 0
      ? lot.userTicketNos.slice(0, 10).map((n) => `\`${n}\``).join(', ') + (lot.userTicketNos.length > 10 ? ` (+${lot.userTicketNos.length - 10})` : '')
      : isEn ? '*None yet*' : '*Henüz biletin yok*';
    const lastWinLines =
      lot.lastWinners.length > 0
        ? lot.lastWinners[0].winners.map((w) => `  ${w.rank}. ${w.label} (\`${formatPi(w.prize, lang)}\`)`).join('\n')
        : isEn
          ? '  *No draw completed yet.*'
          : '  *Henüz çekiliş yapılmadı.*';

    const embed = new EmbedBuilder()
      .setTitle(isEn ? '🎟️ Weekly Pi_COİN Lottery' : '🎟️ Haftalık Pi_COİN Piyango')
      .setColor(COLOR_PURPLE)
      .setDescription(
        [
          `• **${isEn ? 'Current Pool' : 'Güncel Havuz'}:** \`${formatPi(lot.totalPool, lang)}\` (\`${lot.totalTickets}\` ${isEn ? 'tickets' : 'bilet'}, \`${lot.participants}\` ${isEn ? 'participants' : 'katılımcı'})`,
          `• **${isEn ? 'Prizes (85%, auto-payout)' : 'Ödül Dağılımı (%85, otomatik ödeme)'}:** 1. \`${formatPi(lot.prizesPreview.first, lang)}\` | 2. \`${formatPi(lot.prizesPreview.second, lang)}\` | 3. \`${formatPi(lot.prizesPreview.third, lang)}\``,
          `• **${isEn ? 'Your Tickets' : 'Senin Biletin'}:** \`${lot.userTickets}/${lot.maxTicketsPerUserWeek}\` (**%${lot.userChancePct}** ${isEn ? 'chance' : 'şans'}) — ${myTicketNos}`,
          `• **${isEn ? 'Next Draw' : 'Sonraki Çekiliş'}:** <t:${drawUnix}:F> (<t:${drawUnix}:R>) — ${lot.drawSchedule}`,
          `• **${isEn ? 'Last Draw' : 'Son Kazananlar'}:**\n${lastWinLines}`,
          `🔐 \`${lot.drawId}\` • SHA-256: \`${lot.commitHash.slice(0, 14)}…\``,
        ].join('\n')
      )
      .setFooter({ text: getGameDisclaimer(lang) });

    return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  // 5. DÜELLO
  if (sub === 'duello') {
    const targetUser = interaction.options.getUser('kisi', true);
    if (targetUser.bot) {
      return interaction.reply({
        content: (isEn ? '❌ You cannot duel a bot.' : '❌ Botlarla düello yapamazsın.') + `\n*${getGameDisclaimer(lang)}*`,
        flags: MessageFlags.Ephemeral,
      });
    }
    const rawBet = interaction.options.getString('bahis', true);
    const opponentAcct = formatDiscordAcct(targetUser.id);
    const res = await games.createDuel({
      challengerAcct: acct,
      opponentAcct,
      bet: rawBet,
      platform: 'discord',
      challengerMember: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    const payload = buildDuelOfferPayload({
      duel: res.duel,
      challengerName: interaction.member?.displayName || interaction.user.username,
      opponentDiscordId: targetUser.id,
      opponentName: targetUser.globalName || targetUser.username,
      payoutCapNotice: res.payoutCapNotice,
      lang,
    });
    const msg = await interaction.reply({ ...payload, fetchReply: true });
    if (msg?.id) {
      games.attachDuelDiscordMessage(res.duel.duelId, msg.channelId || interaction.channelId, msg.id);
    }
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // 5B. PİYADE KAZI KAZAN (bilet seçimi: 25, 50, 100, 250 Pi)
  if (sub === 'kazikazan') {
    const ticketPrice = interaction.options.getInteger('bilet', true);
    const res = await games.startGame({
      acct,
      gameId: 'kazikazan',
      bet: ticketPrice,
      options: {},
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `discord:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    const payload = buildScratchActivePayload({ userId, publicState: res.publicState, lang });
    const msg = await interaction.reply({ ...payload, fetchReply: true });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // 6. TEK OYUNCULU OYUNLAR (yazitura, slot, blackjack, roket, mayin, cark)
  const rawBet = interaction.options.getString('bahis', true);
  const opts = {};
  if (sub === 'yazitura') opts.choice = interaction.options.getString('taraf') || 'yazi';
  if (sub === 'roket') opts.autoCashout = interaction.options.getNumber('otomatik-cek');
  if (sub === 'mayin') opts.mines = interaction.options.getInteger('mayin-sayisi');

  const res = await games.startGame({
    acct,
    gameId: sub,
    bet: rawBet,
    options: opts,
    platform: 'discord',
    member: interaction.member,
    guild: interaction.guild,
    idempotencyKey: `discord:${interaction.id}`,
  });

  if (!res.ok) {
    return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
  }

  // Yazı-Tura (3 karelik dönen para animasyonu -> sonuç)
  if (sub === 'yazitura') {
    if (!skipAnimations) {
      const frames = ['🪙 ↻ …', '👑 ↺ …', '🪙 ✨ …'];
      const msg = await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle(isEn ? '🪙 Coin Flip — Spinning…' : '🪙 Yazı-Tura — Dönüyor…')
            .setColor(COLOR_BLUE)
            .setDescription(`${frames[0]}\n🔐 SHA-256: \`${res.commitHash.slice(0, 16)}…\``)
            .setFooter({ text: getGameDisclaimer(lang) }),
        ],
        allowedMentions: { parse: [] },
        fetchReply: true,
      });
      const delay = Math.min(800, Number(gamesConfig.GAMES.yazitura.ANIM_DELAY_MS || 650));
      for (let i = 1; i < frames.length; i += 1) {
        await sleep(delay);
        await safeEditMessage(interaction, {
          embeds: [
            new EmbedBuilder()
              .setTitle(isEn ? '🪙 Coin Flip — Spinning…' : '🪙 Yazı-Tura — Dönüyor…')
              .setColor(COLOR_BLUE)
              .setDescription(`${frames[i]}\n🔐 SHA-256: \`${res.commitHash.slice(0, 16)}…\``)
              .setFooter({ text: getGameDisclaimer(lang) }),
          ],
        });
      }
      await sleep(delay);
      await safeEditMessage(interaction, buildInstantGameResultPayload({ userId, gameId: 'yazitura', res, lang }));
      schedulePublicMessageCleanup(msg);
      return msg;
    }
    const msg = await interaction.reply({
      ...buildInstantGameResultPayload({ userId, gameId: 'yazitura', res, lang }),
      fetchReply: true,
    });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // Piyade Slot (3 makara 1.2 sn aralıkla sırayla durur -> sonuç)
  if (sub === 'slot') {
    if (!skipAnimations) {
      const r = res.outcome.reels;
      const stepDelay = Number(gamesConfig.GAMES.slot.STEP_DELAY_MS || 1200);
      const msg = await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle(isEn ? '🎰 Piyade Slots — Spinning…' : '🎰 Piyade Slot — Makaralar Dönüyor…')
            .setColor(COLOR_PURPLE)
            .setDescription(`> **[ ❔ │ ❔ │ ❔ ]**\n🔐 SHA-256: \`${res.commitHash.slice(0, 16)}…\``)
            .setFooter({ text: getGameDisclaimer(lang) }),
        ],
        allowedMentions: { parse: [] },
        fetchReply: true,
      });
      await sleep(stepDelay);
      await safeEditMessage(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle(isEn ? '🎰 Piyade Slots — Reel 1/3' : '🎰 Piyade Slot — 1. Makara Durdu')
            .setColor(COLOR_PURPLE)
            .setDescription(`> **[ ${r[0].emoji} │ ❔ │ ❔ ]**\n🔐 SHA-256: \`${res.commitHash.slice(0, 16)}…\``)
            .setFooter({ text: getGameDisclaimer(lang) }),
        ],
      });
      await sleep(stepDelay);
      await safeEditMessage(interaction, {
        embeds: [
          new EmbedBuilder()
            .setTitle(isEn ? '🎰 Piyade Slots — Reel 2/3' : '🎰 Piyade Slot — 2. Makara Durdu')
            .setColor(COLOR_PURPLE)
            .setDescription(`> **[ ${r[0].emoji} │ ${r[1].emoji} │ ❔ ]**\n🔐 SHA-256: \`${res.commitHash.slice(0, 16)}…\``)
            .setFooter({ text: getGameDisclaimer(lang) }),
        ],
      });
      await sleep(stepDelay);
      await safeEditMessage(interaction, buildInstantGameResultPayload({ userId, gameId: 'slot', res, lang }));
      schedulePublicMessageCleanup(msg);
      return msg;
    }
    const msg = await interaction.reply({
      ...buildInstantGameResultPayload({ userId, gameId: 'slot', res, lang }),
      fetchReply: true,
    });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // Taç Çarkı
  if (sub === 'cark') {
    const msg = await interaction.reply({
      ...buildInstantGameResultPayload({ userId, gameId: 'cark', res, lang }),
      fetchReply: true,
    });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // Blackjack
  if (sub === 'blackjack') {
    const payload =
      res.status === 'settled'
        ? buildBlackjackResultPayload({ userId, res, lang })
        : buildBlackjackActivePayload({ userId, publicState: res.publicState, lang });
    const msg = await interaction.reply({ ...payload, fetchReply: true });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // Mayın
  if (sub === 'mayin') {
    const payload = buildMinesActivePayload({ userId, publicState: res.publicState, lang });
    const msg = await interaction.reply({ ...payload, fetchReply: true });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  // Taç Roketi
  if (sub === 'roket') {
    const payload =
      res.status === 'settled'
        ? buildRocketResultPayload({ userId, res, lang })
        : buildRocketActivePayload({ userId, publicState: res.publicState, lang });
    const msg = await interaction.reply({ ...payload, fetchReply: true });
    schedulePublicMessageCleanup(msg);
    if (res.status === 'active' && !skipAnimations) {
      startRocketDiscordLoop({ sessionId: res.sessionId, acct, userId, target: interaction, games, lang });
    }
    return msg;
  }

  return null;
}

/**
 * /sans kazikazan <bilet> için otomatik tamamlama (25, 50, 100, 250 Pi).
 */
async function autocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  if (focused?.name !== 'bilet') {
    return interaction.respond([]).catch(() => {});
  }
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';
  const query = String(focused.value ?? '').trim();
  const prices = gamesConfig.GAMES.kazikazan?.PRICES || [25, 50, 100, 250];
  const maxPayout = gamesConfig.GAMES.kazikazan?.MAX_PAYOUT || 100_000;
  const choices = prices
    .filter((p) => !query || String(p).includes(query))
    .map((p) => {
      const topPrize = Math.min(maxPayout, p * 1000);
      return {
        name: isEn
          ? `🎫 ${p} Pi Ticket (Top Prize: ${formatPi(topPrize, 'en')})`
          : `🎫 ${p} Pi Bilet (Büyük Ödül: ${formatPi(topPrize, 'tr')})`,
        value: p,
      };
    });
  return interaction.respond(choices).catch(() => {});
}

module.exports = {
  data,
  execute,
  autocomplete,
};
