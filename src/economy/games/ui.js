/**
 * Pi_COİN 8 Şans Oyunu Discord Arayüz ve Buton Yöneticisi (src/economy/games/ui.js)
 *
 * - Her oyun mesajının altbilgisi ZORUNLU olarak kapalı devre sanal para + sorumlu oyun uyarısı taşır:
 *   TR: "Sanal oyun parası; gerçek değeri yoktur. 🔞 Sorumlu oyna."
 *   EN: "Virtual game currency; no real-world value. 🔞 Play responsibly."
 * - "Kayıp telafi", "son şans", "hepsini yatır" gibi teşvik dili KESİNLİKLE YOKTUR.
 * - "Tekrar Oyna" düğmesi aynı oyunda en fazla 3 ardışık turda gösterilir; sonrasında kalkar ve nazik hatırlatma çıkar.
 * - Herkese açık oyun mesajları 15 dk sonra otomatik temizlenir; varsayılan allowedMentions: { parse: [] }.
 * - Tüm customId'ler <= 100 karakter ve 'gam_' önekli (gam_bj:, gam_mn:, gam_rk:, gam_du:, gam_re:, gam_brk:, gam_rslv:).
 */

const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');

const economyConfig = require('../../../config/economy.config');
const gamesConfig = require('../../../config/games.economy.config');
const { resolveLang } = require('../../utils/i18n');
const { escapeEmbedText } = require('../../utils/inputSanitizer');
const { formatPi, formatSignedPi, toBigIntStrict } = require('../money');
const { formatDiscordAcct } = require('../index');
const { COLOR_GREEN, COLOR_RED, COLOR_BLUE, COLOR_AMBER, COLOR_PURPLE } = require('../ui');
const { gamesService: defaultGamesService } = require('./gamesService');
const { formatHand, computeSlotTheoreticalStats, computeWheelTheoreticalStats } = require('./rules');

const GAM_BTN_PREFIX = 'gam_';

// 15 dakikalık genel mesaj temizleme ve aktif roket düzenleme zamanlayıcıları
const pendingMessageCleanups = new Set();
const activeRocketLoops = new Map(); // sessionId -> { timer, stopped }

function isGamesCustomId(customId) {
  return typeof customId === 'string' && customId.startsWith(GAM_BTN_PREFIX);
}

function getGameDisclaimer(lang = 'tr') {
  return lang === 'en' ? gamesConfig.DISCLAIMERS.EN : gamesConfig.DISCLAIMERS.TR;
}

/**
 * Herkese açık Discord oyun mesajını 15 dakika sonra sessizce silmek üzere zamanlar.
 */
function schedulePublicMessageCleanup(message, ttlMs = gamesConfig.GENERAL.PUBLIC_MESSAGE_TTL_MS) {
  if (!message || typeof message.delete !== 'function') return null;
  const delay = Math.max(1000, Number(ttlMs) || 15 * 60 * 1000);
  const timer = setTimeout(() => {
    pendingMessageCleanups.delete(timer);
    message.delete().catch(() => {});
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
  pendingMessageCleanups.add(timer);
  return timer;
}

/**
 * Discord hız sınırına ve silinmiş mesajlara karşı güvenli mesaj düzenleme yardımcısı.
 */
async function safeEditMessage(target, payload) {
  if (!target) return false;
  try {
    if (typeof target.editReply === 'function' && (target.deferred || target.replied)) {
      await target.editReply({ ...payload, allowedMentions: payload.allowedMentions || { parse: [] } });
      return true;
    }
    if (typeof target.edit === 'function') {
      await target.edit({ ...payload, allowedMentions: payload.allowedMentions || { parse: [] } });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function stopRocketLoop(sessionId) {
  const entry = activeRocketLoops.get(sessionId);
  if (entry) {
    entry.stopped = true;
    if (entry.timer) clearTimeout(entry.timer);
    activeRocketLoops.delete(sessionId);
  }
}

function shutdownGamesUiTimers() {
  for (const t of pendingMessageCleanups) clearTimeout(t);
  pendingMessageCleanups.clear();
  for (const sid of [...activeRocketLoops.keys()]) stopRocketLoop(sid);
}

/**
 * Şans oyunu hata kodlarını sade, sorumlu oyun odaklı TR/EN metne çevirir.
 */
function formatGameErrorMessage(res, lang = 'tr') {
  const isEn = lang === 'en';
  const code = res?.code || 'VALIDATION_ERROR';
  const footer = `\n*${getGameDisclaimer(lang)}*`;

  switch (code) {
    case 'LOSS_LIMIT_REACHED':
      return (
        (isEn
          ? '🛡️ You have reached your daily loss limit. Please try again tomorrow (or review settings via `/pi limit`).'
          : '🛡️ Bugünlük limitine ulaştın. Yarın tekrar (veya `/pi limit` ile ayarla).') + footer
      );
    case 'ON_BREAK': {
      const until = Number(res?.detail?.breakUntil || res?.breakUntil || 0);
      const tsPart = until > 0 ? ` (<t:${Math.floor(until / 1000)}:R>)` : '';
      return (
        (isEn
          ? `⏸️ Your responsible gaming break is active${tsPart}. Chance games are locked until it ends.`
          : `⏸️ Sorumlu oyun molan aktif${tsPart}. Süre dolana kadar şans oyunları kapalıdır.`) + footer
      );
    }
    case 'ROLE_REQUIRED':
    case 'GAMES_ROLE_REQUIRED':
      return (
        (isEn
          ? '🔒 Chance games currently require a specific server role.'
          : '🔒 Şans oyunları şu an belirli bir sunucu rolü gerektiriyor.') + footer
      );
    case 'NEW_MEMBER_MAX_BET':
      return (
        (isEn
          ? `🕒 New members can bet up to \`${res?.maxBet || economyConfig.RESPONSIBLE.NEW_MEMBER_MAX_BET} Pi\` during their first ${economyConfig.NEW_MEMBER_HOURS} hours.`
          : `🕒 Yeni üyeler ilk ${economyConfig.NEW_MEMBER_HOURS} saat boyunca en fazla \`${res?.maxBet || economyConfig.RESPONSIBLE.NEW_MEMBER_MAX_BET} Pi\` bahis yapabilir.`) +
        footer
      );
    case 'BET_TOO_HIGH':
      return (
        (isEn
          ? `⚠️ Bet exceeds the allowed cap (\`${res?.maxBet || '?'} Pi\` — min of game cap and 25% of your wallet).`
          : `⚠️ Bahis üst sınırını aşıyor (\`${res?.maxBet || '?'} Pi\` — oyun sınırı ile cüzdanının %25'inden küçük olanı).`) +
        footer
      );
    case 'BET_TOO_LOW':
      return (
        (isEn
          ? `⚠️ Bet is below the minimum (\`${res?.minBet || 10} Pi\`) or your 25% wallet cap is below 10 Pi.`
          : `⚠️ Bahis alt sınırın (\`${res?.minBet || 10} Pi\`) altında veya cüzdanının %25'i 10 Pi'den küçük.`) +
        footer
      );
    case 'INSUFFICIENT_FUNDS':
      return (
        (isEn ? '❌ Insufficient Pi_COİN wallet balance for this bet.' : '❌ Bu bahis için cüzdan bakiyen yetersiz.') +
        footer
      );
    case 'COOLDOWN': {
      const nextUnix = res?.nextAvailableAt
        ? Math.floor(res.nextAvailableAt / 1000)
        : res?.nextDailyAt
          ? Math.floor(res.nextDailyAt / 1000)
          : null;
      const hint = nextUnix ? ` (<t:${nextUnix}:R>)` : '';
      return (
        (isEn
          ? `⏳ Please wait a moment before playing again${hint}.`
          : `⏳ Yeni bir oyun için kısa süre beklemelisin${hint}.`) + footer
      );
    }
    case 'WRONG_PLATFORM':
      return (
        (isEn
          ? `🔄 You already have an active round on **${res?.activePlatform === 'site' ? 'Website' : 'Discord'}**. Finish it there or auto-resolve it first.`
          : `🔄 **${res?.activePlatform === 'site' ? 'Web sitesinde' : "Discord'da"}** devam eden bir oyunun var; önce orada bitir veya otomatik çöz.`) +
        footer
      );
    case 'GAME_ACTIVE':
      return (
        (isEn
          ? '🎮 You already have an active round open. Finish it before starting a new one.'
          : '🎮 Zaten devam eden bir oyun turun var. Yeni tur açmadan önce mevcut turu tamamla.') + footer
      );
    case 'SESSION_EXPIRED':
      return (isEn ? '⌛ This game session has already ended or expired.' : '⌛ Bu oyun turu sona erdi veya zaman aşımına uğradı.') + footer;
    case 'OFFER_EXPIRED':
      return (isEn ? '⌛ This duel offer has expired or was already answered.' : '⌛ Bu düello teklifi sonuçlandı veya süresi doldu.') + footer;
    case 'NOT_YOUR_TURN':
      return (isEn ? '🔒 Only the owner of this round can use these buttons.' : '🔒 Bu oyun düğmelerini yalnızca tur sahibi kullanabilir.') + footer;
    default:
      return `❌ ${res?.error || (isEn ? 'Could not process the game request.' : 'Oyun işlemi tamamlanamadı.')}${footer}`;
  }
}

/**
 * Sonuç kartında renkli net kazanç/kayıp satırı + bakiye + kanıt bilgisi + isteğe bağlı tekrar/mola satırı üretir.
 */
function buildNetResultHeader(netDeltaStr, balanceStr, lang = 'tr') {
  const isEn = lang === 'en';
  const net = toBigIntStrict(netDeltaStr || '0', { allowZero: true, allowNegative: true });
  const icon = net > 0n ? '🟢' : net < 0n ? '🔴' : '⚪';
  const netFmt = formatSignedPi(net, lang, { includeUnit: true });
  const balFmt = formatPi(balanceStr, lang);
  return `${icon} **${isEn ? 'Result' : 'Sonuç'}:** ${netFmt}  •  🪙 **${isEn ? 'Balance' : 'Bakiye'}:** \`${balFmt}\``;
}

/**
 * Tekrar Oyna (en çok 3 ardışık tur!) + 45 dk oturum hatırlatması (Mola Al düğmeli) kontrol satırı üretir.
 */
function buildPostRoundActionRows({
  userId,
  gameId,
  betAmount,
  extraTag = '',
  replay = null,
  sessionReminder = false,
  lang = 'tr',
}) {
  const isEn = lang === 'en';
  const rows = [];
  const row = new ActionRowBuilder();

  if (replay && replay.replayAllowed && ['yazitura', 'slot', 'cark', 'blackjack', 'roket', 'mayin', 'kazikazan'].includes(gameId)) {
    const cid = `gam_re:${userId}:${gameId}:${betAmount}:${extraTag}`.slice(0, 100);
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(cid)
        .setLabel(isEn ? `Play Again (${betAmount} Pi)` : `Tekrar Oyna (${betAmount} Pi)`)
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (sessionReminder) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`gam_brk:${userId}:1`)
        .setLabel(isEn ? '⏸️ Take a 1h Break' : '⏸️ 1 Saat Mola Al')
        .setStyle(ButtonStyle.Primary)
    );
  }

  if (row.components.length > 0) rows.push(row);
  return rows;
}

function buildReminderNoticeText({ replay, sessionReminder, sessionMinutes, lang = 'tr' }) {
  const isEn = lang === 'en';
  const notes = [];
  if (replay && !replay.replayAllowed) {
    notes.push(
      isEn
        ? 'ℹ️ *You played 3 consecutive rounds in a row. Take a short pause before starting a new command.*'
        : 'ℹ️ *Art arda 3 tur oynadın. Kısa bir ara verip istersen yeni komutla devam edebilirsin.*'
    );
  }
  if (sessionReminder) {
    notes.push(
      isEn
        ? `⏰ *Session reminder: You have been playing for ${sessionMinutes || 45} minutes. You can take a break anytime with \`/pi break\`.*`
        : `⏰ *Oturum hatırlatması: Yaklaşık ${sessionMinutes || 45} dakikadır oynuyorsun. İstersen aşağıdaki düğmeyle veya \`/pi mola\` ile ara verebilirsin.*`
    );
  }
  return notes.length > 0 ? `\n${notes.join('\n')}` : '';
}

// =========================================================================
// AKTİF OYUN KARTLARI (BLACKJACK, ROKET, MAYIN, DÜELLO)
// =========================================================================

function buildBlackjackActivePayload({ userId, publicState, lang = 'tr' }) {
  const isEn = lang === 'en';
  const embed = new EmbedBuilder()
    .setTitle(isEn ? '🃏 Blackjack — Your Turn' : '🃏 Blackjack — Sıra Sende')
    .setColor(COLOR_BLUE)
    .setDescription(
      [
        `• **${isEn ? 'Your Hand' : 'Elin'}:** ${formatHand(publicState.playerHand)} (**${publicState.playerTotal}**${publicState.playerIsSoft ? (isEn ? ' soft' : ' yumuşak') : ''})`,
        `• **${isEn ? 'Dealer Shows' : 'Kasa Açık Kartı'}:** \`${publicState.dealerUpCard.r}${publicState.dealerUpCard.s}\` \`🂠\``,
        `• **${isEn ? 'Bet' : 'Bahis'}:** \`${formatPi(publicState.betAmount, lang)}\``,
        `🔐 \`${publicState.roundId}\` • SHA-256: \`${publicState.commitHash.slice(0, 16)}…\``,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`gam_bj:${userId}:${publicState.sessionId}:hit`)
      .setLabel(isEn ? 'Hit' : 'Çek')
      .setEmoji('🃏')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`gam_bj:${userId}:${publicState.sessionId}:stand`)
      .setLabel(isEn ? 'Stand' : 'Dur')
      .setEmoji('✋')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`gam_bj:${userId}:${publicState.sessionId}:double`)
      .setLabel(isEn ? 'Double Down' : 'İkiye Katla')
      .setEmoji('✖️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!publicState.canDouble)
  );

  return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

function buildBlackjackResultPayload({ userId, res, lang = 'tr' }) {
  const isEn = lang === 'en';
  const net = toBigIntStrict(res.netDelta, { allowZero: true, allowNegative: true });
  const color = net > 0n ? COLOR_GREEN : net < 0n ? COLOR_RED : COLOR_AMBER;

  const outcomeLabels = {
    blackjack: isEn ? '👑 Blackjack! (6:5)' : '👑 Blackjack! (6:5)',
    win: isEn ? '🏆 You Won!' : '🏆 Kazandın!',
    push: isEn ? '🤝 Push (Tie — Bet Returned)' : '🤝 Berabere (Bahis İade)',
    bust: isEn ? '💥 Bust (> 21)' : '💥 21 Aşıldı (Bust)',
    dealer_blackjack: isEn ? '🃏 Dealer Blackjack' : '🃏 Kasa Blackjack',
    tie_house: isEn ? '🏛️ Tie below 19 (House Rule)' : '🏛️ 17–18 Berabere (Kasa Kuralı)',
    lose: isEn ? '📉 Dealer Won' : '📉 Kasa Kazandı',
  };

  const o = res.outcome;
  const autoNote = o.autoReason ? `\n*(${isEn ? 'Auto-settled' : 'Otomatik çözüm'}: \`${o.autoReason}\`)*` : '';
  const extraNote = buildReminderNoticeText({
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    sessionMinutes: res.sessionMinutes,
    lang,
  });

  const embed = new EmbedBuilder()
    .setTitle(`🃏 Blackjack — ${outcomeLabels[o.result] || o.result}`)
    .setColor(color)
    .setDescription(
      [
        buildNetResultHeader(res.netDelta, res.balance, lang),
        `• **${isEn ? 'Your Hand' : 'Elin'}:** ${formatHand(o.playerHand)} (**${o.playerTotal}**)`,
        `• **${isEn ? 'Dealer' : 'Kasa'}:** ${formatHand(o.dealerHand)} (**${o.dealerTotal}**)`,
        `🔍 \`/sans dogrula ${res.roundId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\`` + autoNote + extraNote,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const origBet = o.doubled ? (toBigIntStrict(res.betAmount) / 2n).toString() : res.betAmount;
  const rows = buildPostRoundActionRows({
    userId,
    gameId: 'blackjack',
    betAmount: origBet,
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    lang,
  });

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

function buildMinesActivePayload({ userId, publicState, lang = 'tr' }) {
  const isEn = lang === 'en';
  const revealedSet = new Set(publicState.revealed || []);

  const embed = new EmbedBuilder()
    .setTitle(isEn ? `💎 Mines (${publicState.mineCount} mines)` : `💎 Mayın (${publicState.mineCount} mayın)`)
    .setColor(COLOR_PURPLE)
    .setDescription(
      [
        `• **${isEn ? 'Bet' : 'Bahis'}:** \`${formatPi(publicState.betAmount, lang)}\` | **${isEn ? 'Safe Opened' : 'Açılan Güvenli'}:** \`${revealedSet.size}\``,
        `• **${isEn ? 'Current Multiplier' : 'Mevcut Çarpan'}:** \`${publicState.currentMultiplier.toFixed(2)}x\` (${isEn ? 'Next' : 'Sonraki'}: \`${publicState.nextMultiplier.toFixed(2)}x\`)`,
        `🔐 \`${publicState.roundId}\` • SHA-256: \`${publicState.commitHash.slice(0, 16)}…\``,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  // 4x4 ızgara = 4 ActionRow x 4 buton + 5. satır kontrol (Discord tam 5 satır sınırına uyar!)
  const rows = [];
  for (let r = 0; r < 4; r += 1) {
    const row = new ActionRowBuilder();
    for (let c = 0; c < 4; c += 1) {
      const idx = r * 4 + c;
      const isOpened = revealedSet.has(idx);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`gam_mn:${userId}:${publicState.sessionId}:r:${idx}`)
          .setLabel(isOpened ? '💎' : `${idx + 1}`)
          .setStyle(isOpened ? ButtonStyle.Success : ButtonStyle.Secondary)
          .setDisabled(isOpened)
      );
    }
    rows.push(row);
  }

  const ctrlRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`gam_mn:${userId}:${publicState.sessionId}:c:0`)
      .setLabel(
        publicState.canCashout
          ? isEn
            ? `💰 Cashout (${publicState.currentMultiplier.toFixed(2)}x • ${publicState.currentPayout} Pi)`
            : `💰 Çek (${publicState.currentMultiplier.toFixed(2)}x • ${publicState.currentPayout} Pi)`
          : isEn
            ? '💰 Open 1 safe tile first'
            : '💰 Önce 1 kare aç'
      )
      .setStyle(ButtonStyle.Success)
      .setDisabled(!publicState.canCashout)
  );
  rows.push(ctrlRow);

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

function buildMinesResultPayload({ userId, res, lang = 'tr' }) {
  const isEn = lang === 'en';
  const o = res.outcome;
  const mineSet = new Set(o.mines || []);
  const revSet = new Set(o.revealed || []);

  // Tüm 4x4 ızgarayı metin haritasıyla göster
  const gridLines = [];
  for (let r = 0; r < 4; r += 1) {
    const cells = [];
    for (let c = 0; c < 4; c += 1) {
      const idx = r * 4 + c;
      if (idx === o.explodedIndex) cells.push('💥');
      else if (mineSet.has(idx)) cells.push('💣');
      else if (revSet.has(idx)) cells.push('💎');
      else cells.push('⬜');
    }
    gridLines.push(cells.join(' '));
  }

  const extraNote = buildReminderNoticeText({
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    sessionMinutes: res.sessionMinutes,
    lang,
  });

  const embed = new EmbedBuilder()
    .setTitle(
      o.hitMine
        ? isEn
          ? '💥 Mines — Hit a Mine!'
          : '💥 Mayın — Mayına Bastın!'
        : isEn
          ? `💎 Mines — Cashed Out at ${o.multiplier.toFixed(2)}x!`
          : `💎 Mayın — ${o.multiplier.toFixed(2)}x ile Çekildi!`
    )
    .setColor(o.hitMine ? COLOR_RED : COLOR_GREEN)
    .setDescription(
      [
        buildNetResultHeader(res.netDelta, res.balance, lang),
        '',
        gridLines.join('\n'),
        '',
        `🔍 \`/sans dogrula ${res.roundId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\`` + extraNote,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const rows = buildPostRoundActionRows({
    userId,
    gameId: 'mayin',
    betAmount: res.betAmount,
    extraTag: String(o.mineCount || 3),
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    lang,
  });

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

function buildRocketActivePayload({ userId, publicState, lang = 'tr' }) {
  const isEn = lang === 'en';
  const multStr = `${Number(publicState.currentMultiplier || 1).toFixed(2)}x`;
  const autoLine = publicState.autoCashout
    ? ` • ${isEn ? 'Auto-Cashout' : 'Oto-Çek'}: \`${publicState.autoCashout}x\``
    : '';

  const embed = new EmbedBuilder()
    .setTitle(isEn ? `🚀 Crown Rocket — Flying! (${multStr})` : `🚀 Taç Roketi — Uçuşta! (${multStr})`)
    .setColor(COLOR_AMBER)
    .setDescription(
      [
        `**${isEn ? 'Multiplier' : 'Çarpan'}:** \`${multStr}\`${autoLine}`,
        `• **${isEn ? 'Bet' : 'Bahis'}:** \`${formatPi(publicState.betAmount, lang)}\``,
        `🔐 \`${publicState.roundId}\` • SHA-256: \`${publicState.commitHash.slice(0, 16)}…\``,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`gam_rk:${userId}:${publicState.sessionId}:cashout`)
      .setLabel(isEn ? `💰 Cashout (${multStr})` : `💰 Çek (${multStr})`)
      .setStyle(ButtonStyle.Success)
  );

  return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

function buildRocketResultPayload({ userId, res, lang = 'tr' }) {
  const isEn = lang === 'en';
  const o = res.outcome;
  const extraNote = buildReminderNoticeText({
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    sessionMinutes: res.sessionMinutes,
    lang,
  });

  const embed = new EmbedBuilder()
    .setTitle(
      o.crashed
        ? isEn
          ? `💥 Crown Rocket — Crashed at ${o.crashPoint.toFixed(2)}x!`
          : `💥 Taç Roketi — ${o.crashPoint.toFixed(2)}x Noktasında Patladı!`
        : isEn
          ? `🚀 Crown Rocket — Cashed Out at ${o.cashedOutAt.toFixed(2)}x!`
          : `🚀 Taç Roketi — ${o.cashedOutAt.toFixed(2)}x ile Çekildi!`
    )
    .setColor(o.crashed ? COLOR_RED : COLOR_GREEN)
    .setDescription(
      [
        buildNetResultHeader(res.netDelta, res.balance, lang),
        `• **${isEn ? 'Crash Point' : 'Patlama Noktası'}:** \`${o.crashPoint.toFixed(2)}x\`${o.autoTriggered ? (isEn ? ' *(Auto-Cashout)*' : ' *(Oto-Çek)*') : ''}`,
        `🔍 \`/sans dogrula ${res.roundId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\`` + extraNote,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const rows = buildPostRoundActionRows({
    userId,
    gameId: 'roket',
    betAmount: res.betAmount,
    extraTag: o.autoCashout ? String(o.autoCashout) : '',
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    lang,
  });

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

/**
 * Taç Roketi için STEP_MS (1500 ms) aralıklı hız sınırlı Discord güncelleme döngüsü başlatır.
 */
function startRocketDiscordLoop({ sessionId, acct, userId, target, games = defaultGamesService, lang = 'tr' }) {
  stopRocketLoop(sessionId);
  const stepMs = Math.max(1200, Number(gamesConfig.GAMES.roket.STEP_MS || 1500));
  const loopState = { timer: null, stopped: false };
  activeRocketLoops.set(sessionId, loopState);

  const tickFn = async () => {
    if (loopState.stopped) return;
    const res = await games.performSessionAction({
      acct,
      sessionId,
      type: 'tick',
      platform: 'discord',
    });
    if (loopState.stopped) return;

    if (!res.ok) {
      stopRocketLoop(sessionId);
      return;
    }

    if (res.status === 'settled') {
      stopRocketLoop(sessionId);
      await safeEditMessage(target, buildRocketResultPayload({ userId, res, lang }));
      return;
    }

    const okEdit = await safeEditMessage(
      target,
      buildRocketActivePayload({ userId, publicState: res.publicState, lang })
    );
    // Düzenleme hız sınırına takıldıysa bir sonraki adımı biraz seyrelt
    const nextDelay = okEdit ? stepMs : stepMs * 2;
    loopState.timer = setTimeout(tickFn, nextDelay);
    if (typeof loopState.timer.unref === 'function') loopState.timer.unref();
  };

  loopState.timer = setTimeout(tickFn, stepMs);
  if (typeof loopState.timer.unref === 'function') loopState.timer.unref();
}

function buildDuelOfferPayload({ duel, challengerName, opponentDiscordId, opponentName, lang = 'tr' }) {
  const isEn = lang === 'en';
  const expUnix = Math.floor(duel.expiresAt / 1000);
  const safeChallenger = escapeEmbedText(challengerName, 40);
  const safeOpponent = escapeEmbedText(opponentName, 40);
  const betFmt = formatPi(duel.betAmount, lang);

  const headline = isEn
    ? `⚔️ **${safeChallenger}** challenged you to a \`${betFmt}\` duel. Expires: <t:${expUnix}:R>`
    : `⚔️ **${safeChallenger}** sana \`${betFmt}\` düello teklif etti. Süre: <t:${expUnix}:R>`;

  const embed = new EmbedBuilder()
    .setTitle(isEn ? '⚔️ Pi_COİN Duel Challenge!' : '⚔️ Pi_COİN Düello Teklifi!')
    .setColor(COLOR_AMBER)
    .setDescription(
      [
        isEn
          ? `**${safeChallenger}** challenged **${safeOpponent}**!`
          : `⚔️ **${safeChallenger}** sana \`${betFmt}\` düello teklif etti. Süre: <t:${expUnix}:R>`,
        `• **${isEn ? 'Bet' : 'Bahis'}:** \`${betFmt}\` (${isEn ? '50/50 fair draw' : '%50/%50 güvenli rastgele'}, %${duel.feePct} ${isEn ? 'pool fee' : 'havuz komisyonu'})`,
        `🔐 \`${duel.duelId}\` • SHA-256: \`${duel.commitHash.slice(0, 16)}…\``,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`gam_du:${duel.duelId}:accept`)
      .setLabel(isEn ? '✅ Accept' : '✅ Kabul Et')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`gam_du:${duel.duelId}:decline`)
      .setLabel(isEn ? '✖️ Decline' : '✖️ Reddet')
      .setStyle(ButtonStyle.Danger)
  );

  return {
    content: opponentDiscordId ? `<@${opponentDiscordId}> ${headline}` : undefined,
    embeds: [embed],
    components: [row],
    // Yalnızca davet edilen B kullanıcısını etiketle (diğer pingler kapalı)
    allowedMentions: opponentDiscordId ? { users: [String(opponentDiscordId)] } : { parse: [] },
  };
}

/**
 * Piyade Kazı Kazan aktif bilet kartı:
 * 3×3 düğme ("❓" -> açılınca sembol emojisi) + 4. satırda "ÇARPAN" ve "Hepsini Aç" (toplam 4 satır, 11 düğme <= 25).
 */
function buildScratchActivePayload({ userId, publicState, lang = 'tr' }) {
  const isEn = lang === 'en';
  const cfg = gamesConfig.GAMES.kazikazan;
  const cells = publicState.cells || Array(9).fill(null);
  const revealedCount = (publicState.revealedCells || []).length;
  const multLabel = publicState.multRevealed
    ? `✖️ ${publicState.multiplier}x`
    : isEn
      ? '✖️ MULTIPLIER'
      : '✖️ ÇARPAN';

  const paySummary = cfg.TIERS.map((t) => `${t.emoji}${t.mult}x`).join(' • ');
  const expUnix = Math.floor(Number(publicState.expiresAt || Date.now()) / 1000);

  const embed = new EmbedBuilder()
    .setTitle(
      isEn
        ? `🎫 Piyade Scratch — ${formatPi(publicState.price, 'en')} Ticket`
        : `🎫 Piyade Kazı Kazan — ${formatPi(publicState.price, 'tr')} Bileti`
    )
    .setColor(COLOR_PURPLE)
    .setDescription(
      [
        `• **${isEn ? 'Scratched' : 'Kazınan'}:** \`${revealedCount}/9\` • **${isEn ? 'Multiplier' : 'Çarpan'}:** \`${publicState.multRevealed ? `${publicState.multiplier}x` : '❓'}\` • ${isEn ? 'Expires' : 'Süre'}: <t:${expUnix}:R>`,
        `• **${isEn ? 'Match 3' : '3 Eşleşme Ödülleri'}:** ${paySummary} *(👑 ${isEn ? 'exempt from mult' : 'çarpandan muaf'})*`,
        `🔐 \`${publicState.roundId}\` • SHA-256: \`${publicState.commitHash.slice(0, 16)}…\``,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const rows = [];
  for (let r = 0; r < 3; r += 1) {
    const row = new ActionRowBuilder();
    for (let c = 0; c < 3; c += 1) {
      const idx = r * 3 + c;
      const cell = cells[idx];
      const opened = Boolean(cell);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`gam_kk:${userId}:${publicState.sessionId}:c:${idx}`)
          .setLabel(opened ? cell.emoji : '❓')
          .setStyle(opened ? ButtonStyle.Success : ButtonStyle.Secondary)
          .setDisabled(opened)
      );
    }
    rows.push(row);
  }

  const ctrlRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`gam_kk:${userId}:${publicState.sessionId}:m:0`)
      .setLabel(multLabel)
      .setStyle(publicState.multRevealed ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(Boolean(publicState.multRevealed)),
    new ButtonBuilder()
      .setCustomId(`gam_kk:${userId}:${publicState.sessionId}:a:0`)
      .setLabel(isEn ? '✨ Reveal All' : '✨ Hepsini Aç')
      .setStyle(ButtonStyle.Primary)
  );
  rows.push(ctrlRow);

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

/**
 * Piyade Kazı Kazan sonuç kartı (3×3 açık sembol ızgarası + çarpan + net 🟢/🔴 + 3 tekrar sınırı).
 */
function buildScratchResultPayload({ userId, res, lang = 'tr' }) {
  const isEn = lang === 'en';
  const o = res.outcome;
  const net = toBigIntStrict(res.netDelta, { allowZero: true, allowNegative: true });
  const color = net > 0n ? COLOR_GREEN : net < 0n ? COLOR_RED : COLOR_AMBER;

  const gridLines = [];
  for (let r = 0; r < 3; r += 1) {
    const slice = (o.cells || []).slice(r * 3, r * 3 + 3);
    gridLines.push(`> ${slice.map((c) => c.emoji).join(' │ ')}`);
  }

  const payoutVal = res.payout ?? res.winAmount ?? o.payout ?? '0';
  const winText = o.winTierId
    ? isEn
      ? `🎉 **3× Match:** \`${o.winTierMult}x\` × **Multiplier:** \`${o.multiplier}x\`${o.multiplierExempt ? ' *(👑 1000x exempt)*' : ''} ➜ **Payout:** \`${formatPi(payoutVal, 'en')}\``
      : `🎉 **3'lü Eşleşme:** \`${o.winTierMult}x\` × **Çarpan:** \`${o.multiplier}x\`${o.multiplierExempt ? ' *(👑 1000x muaf)*' : ''} ➜ **Ödeme:** \`${formatPi(payoutVal, 'tr')}\``
    : isEn
      ? `• **No 3× match** • **Multiplier:** \`${o.multiplier}x\` • **Payout:** \`0 Pi\``
      : `• **3'lü eşleşme yok** • **Çarpan:** \`${o.multiplier}x\` • **Ödeme:** \`0 Pi\``;

  const autoNote = o.autoReason ? `\n*(${isEn ? 'Auto-revealed' : 'Otomatik tamamlandı'}: \`${o.autoReason}\`)*` : '';
  const extraNote = buildReminderNoticeText({
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    sessionMinutes: res.sessionMinutes,
    lang,
  });

  const embed = new EmbedBuilder()
    .setTitle(
      o.winTierId
        ? isEn
          ? `🎫 Piyade Scratch — Won ${formatPi(payoutVal, 'en')}!`
          : `🎫 Piyade Kazı Kazan — ${formatPi(payoutVal, 'tr')} Kazandın!`
        : isEn
          ? '🎫 Piyade Scratch — Result'
          : '🎫 Piyade Kazı Kazan — Sonuç'
    )
    .setColor(color)
    .setDescription(
      [
        buildNetResultHeader(res.netDelta, res.balance, lang),
        '',
        ...gridLines,
        '',
        winText,
        `🔍 \`/sans dogrula ${res.roundId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\`` + autoNote + extraNote,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const rows = buildPostRoundActionRows({
    userId,
    gameId: 'kazikazan',
    betAmount: res.price || res.betAmount,
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    lang,
  });

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

// =========================================================================
// /sans bilgi [oyun] & /sans dogrula <tur> KARTLARI
// =========================================================================

function buildGameInfoEmbed(gameId = null, lang = 'tr') {
  const isEn = lang === 'en';
  const clean = gameId ? String(gameId).toLowerCase() : null;
  const gCfg = clean ? gamesConfig.GAMES[clean] : null;
  const slotTheo = computeSlotTheoreticalStats();
  const wheelTheo = computeWheelTheoreticalStats();

  if (!gCfg) {
    const lines = [
      isEn
        ? '**General Rules:** Min bet `10 Pi`, max bet `min(game cap, 25% of wallet)`, `6s` cooldown between games, max `1` active round per game (`2` total), provably fair HMAC-SHA256 (`/games verify <round>`).'
        : '**Genel Kurallar:** Alt sınır `10 Pi`, üst sınır `min(oyun sınırı, cüzdanın %25\'i)`, oyunlar arası `6 sn` bekleme, oyun başı `1` (toplam `2`) aktif tur, kanıtlanabilir adil HMAC-SHA256 (`/sans dogrula <tur>`).',
      '',
      `• 🪙 **${isEn ? 'Coin Flip' : 'Yazı-Tura'}** — Max \`25.000 Pi\` • %47.5 / 2.0x • RTP \`%95\``,
      `• 🎰 **${isEn ? 'Piyade Slots' : 'Piyade Slot'}** — Max \`10.000 Pi\` • 3 makara, 250x max • RTP \`%${slotTheo.rtpPct}\``,
      `• 🃏 **Blackjack** — Max \`25.000 Pi\` • 6 deste, H17, 6:5, 17–18 berabere kasa • RTP \`%94–96\``,
      `• 🚀 **${isEn ? 'Crown Rocket' : 'Taç Roketi'}** — Max \`25.000 Pi\` • 1000x max, sunucu saati • RTP \`%95\``,
      `• 💎 **${isEn ? 'Mines' : 'Mayın'}** — Max \`15.000 Pi\` • 4×4, 2–8 mayın • RTP \`%95\``,
      `• 🎡 **${isEn ? 'Crown Wheel' : 'Taç Çarkı'}** — Max \`10.000 Pi\` • 25x max + günlük bedava • RTP \`%${wheelTheo.rtpPct}\``,
      `• 🎟️ **${isEn ? 'Weekly Lottery' : 'Haftalık Piyango'}** — \`100 Pi\`/bilet, Pazar 21:00 TR • Havuz \`%85\` (%60/%20/%5)`,
      `• ⚔️ **${isEn ? 'Duel' : 'Düello'}** — Max \`5.000 Pi\` • %50/%50, %5 komisyon • RTP \`%95\``,
      `• 🎫 **${isEn ? 'Piyade Scratch' : 'Piyade Kazı Kazan'}** — \`25/50/100/250 Pi\` • 3×3 + Çarpan, 1000x max • RTP \`%91\``,
      '',
      isEn
        ? '🛡️ **Responsible Gaming:** Set daily loss limits with `/pi limit` (lower instantly, raise after 24h) or take an irreversible break with `/pi break`. Expected long-term return is below 100% by design (virtual game sink).'
        : '🛡️ **Sorumlu Oyun:** `/pi limit` ile günlük kayıp limiti koyabilir (azaltma anında, artırma 24 sa sonra), `/pi mola` ile geri alınamaz mola başlatabilirsin. İstatistiksel olarak uzun vadede ortalama dönüş %100 altındadır.',
    ];
    return new EmbedBuilder()
      .setTitle(isEn ? '🎲 Pi_COİN Chance Games Guide' : '🎲 Pi_COİN Şans Oyunları Rehberi')
      .setColor(COLOR_PURPLE)
      .setDescription(lines.join('\n'))
      .setFooter({ text: getGameDisclaimer(lang) });
  }

  let body = '';
  if (clean === 'slot') {
    const payRows = gCfg.SYMBOLS.map(
      (s) => `${s.emoji} **${isEn ? s.name.en : s.name.tr}** — 3×: \`${s.tripleMult}x\` | 2×: \`${s.pairMult}x\` (${isEn ? 'weight' : 'ağırlık'}: ${s.weight}/64)`
    );
    body = [
      `**${isEn ? 'Target RTP' : 'Hedef RTP'}:** \`%${gCfg.TARGET_RTP}\` (${isEn ? 'Theoretical' : 'Teorik'}: \`%${slotTheo.rtpPct}\`) • **${isEn ? 'Hit Freq' : 'İsabet'}:** \`%${slotTheo.hitFreqPct}\` (\`>=1x\`: \`%${slotTheo.winGte1FreqPct}\`)`,
      `**${isEn ? 'Bet' : 'Bahis'}:** \`${gCfg.MIN_BET} – ${gCfg.MAX_BET} Pi\``,
      '',
      ...payRows,
    ].join('\n');
  } else if (clean === 'blackjack') {
    body = isEn
      ? [
          `• **Decks:** \`${gCfg.DECKS}\` (reshuffled provably fair per hand)`,
          `• **Dealer:** Hits on soft 17 (H17)`,
          `• **Blackjack Pays:** \`6:5\` (1.2x net / 2.2x gross); 21 vs 21 is always a Push`,
          `• **Tie Rule:** Ties at \`19, 20, 21\` push (refund); ties at \`17, 18\` go to dealer (keeps basic-strategy RTP strictly within 94–96%)`,
          `• **Double Down:** Allowed on any first two cards (2nd bet subject to limits); No Split, No Insurance`,
          `• **Timeout:** Auto-Stand after \`${gamesConfig.GENERAL.SESSION_TIMEOUT_SEC.blackjack}s\``,
        ].join('\n')
      : [
          `• **Deste:** \`${gCfg.DECKS}\` deste (her elde HMAC-SHA256 ile karılır)`,
          `• **Kasa Kuralı:** Yumuşak 17'de çeker (H17)`,
          `• **Blackjack Ödemesi:** \`6:5\` (1.2x net / 2.2x brüt); 21'e 21 her zaman berabere (iade)`,
          `• **Eşitlik Kuralı:** \`19, 20, 21\` berabere iade (push); \`17–18\` berabere kasa kazanır (temel strateji RTP %94–96 bandında)`,
          `• **İkiye Katla:** Yalnızca ilk iki kartta (2. bahis de limitlere tabi); Bölme ve Sigorta YOK`,
          `• **Zaman Aşımı:** \`${gamesConfig.GENERAL.SESSION_TIMEOUT_SEC.blackjack} sn\` sonra otomatik **Dur**`,
        ].join('\n');
  } else if (clean === 'cark') {
    const sliceStr = gCfg.SLICES.map((s) => `${s.emoji} \`${s.label}\` (${(s.weight / 10).toFixed(1)}%)`).join(' • ');
    body = [
      `**RTP:** \`%${wheelTheo.rtpPct}\` • **>=1x ${isEn ? 'Win Rate' : 'Kazanç Sıklığı'}:** \`%${wheelTheo.winFreqPct}\` • **Max:** \`${gCfg.MAX_BET} Pi\``,
      `**${isEn ? 'Wheel Layout' : 'Çark Yerleşimi'}:** \`${gCfg.SLICE_COUNT}\` ${isEn ? 'fixed slices' : 'sabit dilim'} (\`${gCfg.LAYOUT_VERSION}\`, ${isEn ? 'no adjacent identical multipliers' : 'aynı çarpanlar komşu değil'})`,
      sliceStr,
      '',
      isEn
        ? `🎁 **Daily Free Spin (\`/games free-wheel\`):** 1 free spin/day (50–500 Pi, 48-slice layout), no bet, not counted in loss limit, works even during a break.`
        : `🎁 **Günlük Bedava Çark (\`/sans cark-bedava\`):** Günde 1 kez bahissiz (50–500 Pi, 48 dilim), kayıp limitine sayılmaz, molada bile çevrilebilir.`,
    ].join('\n');
  } else if (clean === 'kazikazan') {
    const scale = gCfg.PPM_SCALE || 1_000_000;
    const tierLines = gCfg.TIERS.map(
      (t) =>
        `${t.emoji} **${isEn ? t.name.en : t.name.tr}** — \`${t.mult}x\` (${((t.ppm / scale) * 100).toFixed(4)}%)${t.multiplierExempt ? (isEn ? ' *(Mult exempt)*' : ' *(Çarpan muaf)*') : ''}`
    );
    const multStr = gCfg.MULTIPLIERS.map((m) => `\`${m.mult}x\` (%${m.weight})`).join(' • ');
    body = [
      `**${isEn ? 'Ticket Prices' : 'Bilet Fiyatları'}:** \`${gCfg.PRICES.join(' / ')} Pi\` • **${isEn ? 'Target RTP' : 'Hedef RTP'}:** \`%${gCfg.TARGET_RTP}\` • **${isEn ? 'Max Payout' : 'Üst Ödeme'}:** \`${formatPi(gCfg.MAX_PAYOUT, lang)}\``,
      `**${isEn ? 'Rule' : 'Kural'}:** ${isEn ? '3×3 grid + Multiplier. Match EXACTLY 3 identical symbols to win; losing tickets have no 3-of-a-kind.' : '3×3 ızgara + Çarpan. TAM 3 aynı sembol kazanır; kaybeden bilette 3\'lü yoktur.'}`,
      `**${isEn ? 'Multiplier' : 'Çarpan Alanı'}:** ${multStr} *(${isEn ? '250 Pi uses cap-compensated small tiers to keep 91% RTP' : '250 Pi biletinde 100.000 tavan telafisi ile RTP %91 korunur'})*`,
      '',
      ...tierLines,
    ].join('\n');
  } else if (clean === 'roket') {
    body = isEn
      ? `• **Formula:** \`crash = min(1000, max(1.00, floor(100 × 0.95 / (1 − r)) / 100))\` (RTP \`%95\`)\n• **Growth:** \`m(t) = e^(0.065·t)\` (~1.07x at 1s). Server clock is authoritative — NO lag compensation!\n• **Auto-Cashout:** Optional target multiplier executed cleanly on server.`
      : `• **Formül:** \`crash = min(1000, max(1.00, floor(100 × 0.95 / (1 − r)) / 100))\` (RTP \`%95\`)\n• **Yükseliş:** \`m(t) = e^(0.065·t)\` (1 sn ≈ 1.07x). **Sunucu saati kesindir; gecikme telafisi YOKTUR!**\n• **Otomatik Çekme:** İsteğe bağlı hedef çarpan sunucuda zamanında çalışır.`;
  } else if (clean === 'mayin') {
    body = isEn
      ? `• **Grid:** 4×4 (16 tiles), \`2–8\` mines chosen before start.\n• **Multiplier:** \`0.95 × Π ((16 − i) / (16 − M − i))\` (exact 95% RTP at every step).\n• **Timeout/Restart:** Auto-cashout if ≥1 tile opened; full refund if 0 tiles opened.`
      : `• **Izgara:** 4×4 (16 kare), başlangıçta \`2–8\` mayın seçilir.\n• **Çarpan:** \`0.95 × Π ((16 − i) / (16 − M − i))\` (her adımda RTP \`%95\`).\n• **Kurtarma:** En az 1 kare açıldıysa mevcut çarpanla otomatik çekilir; hiç açılmadıysa bahis iade edilir.`;
  } else if (clean === 'piyango') {
    body = isEn
      ? `• **Ticket:** \`${gCfg.TICKET} Pi\` (max \`${gCfg.MAX_TICKETS_PER_USER_WEEK}\`/week; counts toward daily loss limit).\n• **Draw:** ${gCfg.DRAW_LABEL} (min \`${gCfg.MIN_TICKETS_FOR_DRAW}\` tickets, otherwise rolls over).\n• **Prizes:** 1st \`60%\`, 2nd \`20%\`, 3rd \`5%\` (85% total, 15% + rounding dust to Treasury).`
      : `• **Bilet:** \`${gCfg.TICKET} Pi\` (haftada en çok \`${gCfg.MAX_TICKETS_PER_USER_WEEK}\`; günlük kayıp limitine sayılır).\n• **Çekiliş:** ${gCfg.DRAW_LABEL} (en az \`${gCfg.MIN_TICKETS_FOR_DRAW}\` bilet, azsa havuz ve biletler devreder).\n• **Ödüller:** 1. \`%60\`, 2. \`%20\`, 3. \`%5\` (toplam \`%85\`, kalan \`%15\` + küsurat Kasaya).`;
  } else if (clean === 'duello') {
    body = isEn
      ? `• **Bet:** \`${gCfg.MIN_BET}–${gCfg.MAX_BET} Pi\`, 50/50 provably fair draw.\n• **Fee:** \`${gCfg.FEE_PCT}%\` of total pool goes to Treasury.\n• **Limits:** Offer expires in \`${gCfg.OFFER_TTL_MIN}m\` (auto-refund), max \`${gCfg.DAILY_CAP_PER_USER}\`/day, pair daily net cap \`${gCfg.PAIR_DAILY_NET_CAP} Pi\`.`
      : `• **Bahis:** \`${gCfg.MIN_BET}–${gCfg.MAX_BET} Pi\`, %50/%50 kanıtlanabilir rastgele çekiliş.\n• **Komisyon:** Toplam havuzun \`%${gCfg.FEE_PCT}\`'i Kasaya aktarılır.\n• **Sınırlar:** Teklif \`${gCfg.OFFER_TTL_MIN} dk\` geçerli (dolunca iade), günde en çok \`${gCfg.DAILY_CAP_PER_USER}\`, çift net sınırı \`${gCfg.PAIR_DAILY_NET_CAP} Pi\`.`;
  } else {
    body = isEn
      ? `• **Win Probability:** \`${gCfg.WIN_PCT}%\` • **Gross Payout:** \`${gCfg.PAYOUT}x\` • **RTP:** \`%${gCfg.TARGET_RTP}\` • **Bet:** \`${gCfg.MIN_BET}–${gCfg.MAX_BET} Pi\`.`
      : `• **Kazanma Olasılığı:** \`%${gCfg.WIN_PCT}\` • **Brüt Ödeme:** \`${gCfg.PAYOUT}x\` • **RTP:** \`%${gCfg.TARGET_RTP}\` • **Bahis:** \`${gCfg.MIN_BET}–${gCfg.MAX_BET} Pi\`.`;
  }

  return new EmbedBuilder()
    .setTitle(`${gCfg.emoji} ${isEn ? gCfg.name.en : gCfg.name.tr} — ${isEn ? 'Rules & RTP' : 'Kurallar ve RTP'}`)
    .setColor(COLOR_BLUE)
    .setDescription(body)
    .setFooter({ text: getGameDisclaimer(lang) });
}

function buildVerifyProofEmbed(proofRes, lang = 'tr') {
  const isEn = lang === 'en';
  if (!proofRes.ok) {
    return new EmbedBuilder()
      .setTitle(isEn ? '❌ Round Not Found' : '❌ Tur Bulunamadı')
      .setColor(COLOR_RED)
      .setDescription(proofRes.error || 'Tur bulunamadı.')
      .setFooter({ text: getGameDisclaimer(lang) });
  }

  if (proofRes.status !== 'settled') {
    return new EmbedBuilder()
      .setTitle(isEn ? `🔐 Active Round: ${proofRes.roundId}` : `🔐 Devam Eden Tur: ${proofRes.roundId}`)
      .setColor(COLOR_AMBER)
      .setDescription(
        [
          `• **${isEn ? 'Game' : 'Oyun'}:** \`${proofRes.game}\``,
          `• **SHA-256 Commit:** \`${proofRes.commitHash}\``,
          `• **${isEn ? 'Server Seed' : 'Sunucu Tohumu'}:** *${isEn ? 'Hidden until round finishes' : 'Tur bitene kadar gizli'}*`,
        ].join('\n')
      )
      .setFooter({ text: getGameDisclaimer(lang) });
  }

  const r = proofRes.round;
  const v = proofRes.verification;
  return new EmbedBuilder()
    .setTitle(
      v.valid
        ? isEn
          ? `✅ Provably Fair Proof Verified — ${r.roundId}`
          : `✅ Kanıtlanabilir Adil Sonuç Doğrulandı — ${r.roundId}`
        : isEn
          ? `❌ Proof Mismatch — ${r.roundId}`
          : `❌ Doğrulama Uyuşmazlığı — ${r.roundId}`
    )
    .setColor(v.valid ? COLOR_GREEN : COLOR_RED)
    .setDescription(
      [
        `• **${isEn ? 'Game' : 'Oyun'}:** \`${r.game}\` | **Nonce:** \`${r.nonce}\``,
        `• **HMAC Input:** \`${v.hmacInput}\``,
        `• **SHA-256 Commit:** \`${r.commitHash}\``,
        `• **${isEn ? 'Revealed Server Seed' : 'Açıklanan Sunucu Tohumu'}:** \`${r.serverSeed}\``,
        `• **${isEn ? 'Bet / Return' : 'Bahis / Dönüş'}:** \`${formatPi(r.betAmount, lang)}\` ➜ \`${formatPi(r.winAmount, lang)}\``,
        `• **${isEn ? 'Hash & Recompute Check' : 'Özet ve Yeniden Hesaplama'}:** ${v.valid ? '✅ **EŞLEŞTİ**' : `❌ \`${v.reason}\``}`,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });
}

// =========================================================================
// gam_* BUTON ETKİLEŞİM YÖNLENDİRİCİSİ
// =========================================================================

async function handleGamesButton(interaction, { games = defaultGamesService } = {}) {
  const cid = String(interaction.customId || '');
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';
  const userId = interaction.user.id;
  const acct = formatDiscordAcct(userId);

  // 1. Mola Al düğmesi (45 dk oturum hatırlatmasından): gam_brk:<userId>:<hours>
  if (cid.startsWith('gam_brk:')) {
    const [, ownerId, rawHours] = cid.split(':');
    if (ownerId !== userId) {
      return interaction.reply({ content: formatGameErrorMessage({ code: 'NOT_YOUR_TURN' }, lang), flags: MessageFlags.Ephemeral });
    }
    const res = await games.economy.takeBreak({
      acct,
      hours: Number(rawHours) || 1,
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_brk:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({
      content: isEn
        ? `⏸️ Your **${res.hours}h** break is now active until <t:${Math.floor(res.breakUntil / 1000)}:F>.\n*${getGameDisclaimer(lang)}*`
        : `⏸️ **${res.hours} saatlik** molan başladı (<t:${Math.floor(res.breakUntil / 1000)}:F> tarihine kadar).\n*${getGameDisclaimer(lang)}*`,
      flags: MessageFlags.Ephemeral,
    });
  }

  // 2. Blackjack: gam_bj:<userId>:<sessionId>:<hit|stand|double>
  if (cid.startsWith('gam_bj:')) {
    const [, ownerId, sessionId, act] = cid.split(':');
    if (ownerId !== userId) {
      return interaction.reply({ content: formatGameErrorMessage({ code: 'NOT_YOUR_TURN' }, lang), flags: MessageFlags.Ephemeral });
    }
    const res = await games.performSessionAction({
      acct,
      sessionId,
      type: act,
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_bj:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    if (res.status === 'settled') {
      return interaction.update(buildBlackjackResultPayload({ userId, res, lang }));
    }
    return interaction.update(buildBlackjackActivePayload({ userId, publicState: res.publicState, lang }));
  }

  // 3. Mayın: gam_mn:<userId>:<sessionId>:<r|c>:<index>
  if (cid.startsWith('gam_mn:')) {
    const [, ownerId, sessionId, subAct, idxStr] = cid.split(':');
    if (ownerId !== userId) {
      return interaction.reply({ content: formatGameErrorMessage({ code: 'NOT_YOUR_TURN' }, lang), flags: MessageFlags.Ephemeral });
    }
    const res = await games.performSessionAction({
      acct,
      sessionId,
      type: subAct === 'c' ? 'cashout' : 'reveal',
      index: subAct === 'r' ? Number(idxStr) : null,
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_mn:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    if (res.status === 'settled') {
      return interaction.update(buildMinesResultPayload({ userId, res, lang }));
    }
    return interaction.update(buildMinesActivePayload({ userId, publicState: res.publicState, lang }));
  }

  // 4. Taç Roketi: gam_rk:<userId>:<sessionId>:cashout
  if (cid.startsWith('gam_rk:')) {
    const [, ownerId, sessionId] = cid.split(':');
    if (ownerId !== userId) {
      return interaction.reply({ content: formatGameErrorMessage({ code: 'NOT_YOUR_TURN' }, lang), flags: MessageFlags.Ephemeral });
    }
    stopRocketLoop(sessionId);
    const res = await games.performSessionAction({
      acct,
      sessionId,
      type: 'cashout',
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_rk:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    return interaction.update(buildRocketResultPayload({ userId, res, lang }));
  }

  // 4.5. Piyade Kazı Kazan: gam_kk:<userId>:<sessionId>:<c|m|a>:<idx>
  if (cid.startsWith('gam_kk:')) {
    const [, ownerId, sessionId, subAct, idxStr] = cid.split(':');
    if (ownerId !== userId) {
      return interaction.reply({ content: formatGameErrorMessage({ code: 'NOT_YOUR_TURN' }, lang), flags: MessageFlags.Ephemeral });
    }
    const cellVal = subAct === 'a' ? 'all' : subAct === 'm' ? 'mult' : Number(idxStr);
    const res = await games.performSessionAction({
      acct,
      sessionId,
      type: 'reveal',
      cell: cellVal,
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_kk:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }
    if (res.status === 'settled') {
      return interaction.update(buildScratchResultPayload({ userId, res, lang }));
    }
    return interaction.update(buildScratchActivePayload({ userId, publicState: res.publicState, lang }));
  }

  // 5. Düello: gam_du:<duelId>:<accept|decline|cancel>
  if (cid.startsWith('gam_du:')) {
    const [, duelId, act] = cid.split(':');
    const res = await games.respondDuel({
      acct,
      duelId,
      action: act,
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_du:${interaction.id}`,
      skipDiscordEdit: true,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }

    if (res.status === 'settled') {
      const winnerIsChallenger = res.winnerAcct === res.challengerAcct;
      const winnerLabel = res.winnerAcct.startsWith('d:') ? `<@${res.winnerAcct.slice(2)}>` : res.winnerAcct;
      const embed = new EmbedBuilder()
        .setTitle(isEn ? '⚔️ Duel Completed!' : '⚔️ Düello Sonuçlandı!')
        .setColor(COLOR_GREEN)
        .setDescription(
          [
            `🏆 **${isEn ? 'Winner' : 'Kazanan'}:** ${winnerLabel} (${winnerIsChallenger ? (isEn ? 'Challenger' : 'Meydan Okuyan') : isEn ? 'Opponent' : 'Rakip'})`,
            `• **${isEn ? 'Payout' : 'Ödeme'}:** \`+${formatPi(res.payoutAmount, lang)}\` (${isEn ? 'Fee' : 'Komisyon'}: \`${formatPi(res.feeAmount, lang)}\`)`,
            `🔍 \`/sans dogrula ${res.duelId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\``,
          ].join('\n')
        )
        .setFooter({ text: getGameDisclaimer(lang) });
      return interaction.update({ content: '', embeds: [embed], components: [], allowedMentions: { parse: [] } });
    }

    const statusLabel =
      res.status === 'declined'
        ? isEn
          ? '❌ Duel Declined (Bet Refunded)'
          : '❌ Düello Reddedildi (Bahis İade Edildi)'
        : isEn
          ? '🚫 Duel Cancelled (Bet Refunded)'
          : '🚫 Düello İptal Edildi (Bahis İade Edildi)';
    const embed = new EmbedBuilder()
      .setTitle(`⚔️ ${statusLabel}`)
      .setColor(COLOR_AMBER)
      .setDescription(`• \`${formatPi(res.refundAmount, lang)}\` ${isEn ? 'returned to challenger.' : 'meydan okuyana iade edildi.'}`)
      .setFooter({ text: getGameDisclaimer(lang) });
    return interaction.update({ content: '', embeds: [embed], components: [], allowedMentions: { parse: [] } });
  }

  // 6. Tekrar Oyna düğmesi (ardışık 3 tur sınırı sunucuda da zorlanır!): gam_re:<userId>:<gameId>:<bet>:<extra>
  if (cid.startsWith('gam_re:')) {
    const [, ownerId, gameId, betStr, extraTag] = cid.split(':');
    if (ownerId !== userId) {
      return interaction.reply({ content: formatGameErrorMessage({ code: 'NOT_YOUR_TURN' }, lang), flags: MessageFlags.Ephemeral });
    }

    const opts = {};
    if (gameId === 'yazitura' && extraTag) opts.choice = extraTag;
    if (gameId === 'mayin' && extraTag) opts.mines = Number(extraTag);
    if (gameId === 'roket' && extraTag) opts.autoCashout = Number(extraTag);

    const res = await games.startGame({
      acct,
      gameId,
      bet: betStr,
      options: opts,
      platform: 'discord',
      member: interaction.member,
      guild: interaction.guild,
      idempotencyKey: `gam_re:${interaction.id}`,
    });
    if (!res.ok) {
      return interaction.reply({ content: formatGameErrorMessage(res, lang), flags: MessageFlags.Ephemeral });
    }

    if (gameId === 'blackjack') {
      const payload =
        res.status === 'settled'
          ? buildBlackjackResultPayload({ userId, res, lang })
          : buildBlackjackActivePayload({ userId, publicState: res.publicState, lang });
      const msg = await interaction.reply({ ...payload, fetchReply: true });
      schedulePublicMessageCleanup(msg);
      return msg;
    }
    if (gameId === 'mayin') {
      const payload = buildMinesActivePayload({ userId, publicState: res.publicState, lang });
      const msg = await interaction.reply({ ...payload, fetchReply: true });
      schedulePublicMessageCleanup(msg);
      return msg;
    }
    if (gameId === 'roket') {
      const payload =
        res.status === 'settled'
          ? buildRocketResultPayload({ userId, res, lang })
          : buildRocketActivePayload({ userId, publicState: res.publicState, lang });
      const msg = await interaction.reply({ ...payload, fetchReply: true });
      schedulePublicMessageCleanup(msg);
      if (res.status === 'active') {
        startRocketDiscordLoop({ sessionId: res.sessionId, acct, userId, target: msg, games, lang });
      }
      return msg;
    }

    if (gameId === 'kazikazan') {
      const payload = buildScratchActivePayload({ userId, publicState: res.publicState, lang });
      const msg = await interaction.reply({ ...payload, fetchReply: true });
      schedulePublicMessageCleanup(msg);
      return msg;
    }

    // Anlık oyunlar (yazitura, slot, cark)
    const payload = buildInstantGameResultPayload({ userId, gameId, res, lang, extraTag });
    const msg = await interaction.reply({ ...payload, fetchReply: true });
    schedulePublicMessageCleanup(msg);
    return msg;
  }

  return null;
}

function buildInstantGameResultPayload({ userId, gameId, res, lang = 'tr', extraTag = '' }) {
  const isEn = lang === 'en';
  const net = toBigIntStrict(res.netDelta, { allowZero: true, allowNegative: true });
  const color = net > 0n ? COLOR_GREEN : net < 0n ? COLOR_RED : COLOR_AMBER;
  const extraNote = buildReminderNoticeText({
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    sessionMinutes: res.sessionMinutes,
    lang,
  });

  let title = '';
  let detailLine = '';
  if (gameId === 'yazitura') {
    const o = res.outcome;
    const face = o.face || o.landing;
    const pick = o.pick || o.choice;
    const win = o.win !== undefined ? Boolean(o.win) : Boolean(o.won);
    const faceBadge = face === 'tura' ? (isEn ? '👑 TAILS' : '👑 TURA') : isEn ? '🪙 HEADS' : '🪙 YAZI';
    const pickBadge = pick === 'tura' ? (isEn ? '👑 TAILS' : '👑 TURA') : isEn ? '🪙 HEADS' : '🪙 YAZI';
    const verdict = win ? (isEn ? '✅ Correct!' : '✅ Bildin') : isEn ? '❌ Missed' : '❌ Bilemedin';
    title = isEn ? `🪙 Coin Flip — ${faceBadge}` : `🪙 Yazı-Tura — ${faceBadge}`;
    detailLine = [
      `• **${isEn ? 'Result Face' : 'Gelen Yüz'}:** ${faceBadge}`,
      `• **${isEn ? 'Your Pick' : 'Seçimin'}:** ${pickBadge} — **${verdict}**`,
    ].join('\n');
  } else if (gameId === 'slot') {
    const o = res.outcome;
    const strip = o.reels.map((r) => r.emoji).join(' │ ');
    title =
      o.multiplier > 0
        ? isEn
          ? `🎰 Piyade Slots — ${o.multiplier}x!`
          : `🎰 Piyade Slot — ${o.multiplier}x!`
        : isEn
          ? '🎰 Piyade Slots'
          : '🎰 Piyade Slot';
    detailLine = `> **[ ${strip} ]**  ${o.matchType === 'triple' ? '👑 3×' : o.matchType === 'pair' ? '✨ 2×' : '—'}`;
  } else {
    const o = res.outcome;
    const sliceNo = Number.isInteger(o.sliceIndex) ? o.sliceIndex + 1 : 1;
    const sliceTot = Number(o.sliceCount || gamesConfig.GAMES.cark.SLICE_COUNT || 48);
    title = isEn ? `🎡 Crown Wheel — ${o.emoji} ${o.label}` : `🎡 Taç Çarkı — ${o.emoji} ${o.label}`;
    detailLine = `• **${isEn ? 'Landed Slice' : 'Kazanılan Dilim'}:** \`#${sliceNo}/${sliceTot}\` • **${isEn ? 'Multiplier' : 'Çarpan'}:** ${o.emoji} \`${o.label}\``;
  }

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setDescription(
      [
        buildNetResultHeader(res.netDelta, res.balance, lang),
        detailLine,
        `🔍 \`/sans dogrula ${res.roundId}\` • SHA-256: \`${res.commitHash.slice(0, 14)}…\`` + extraNote,
      ].join('\n')
    )
    .setFooter({ text: getGameDisclaimer(lang) });

  const rows = buildPostRoundActionRows({
    userId,
    gameId,
    betAmount: res.betAmount,
    extraTag: extraTag || (gameId === 'yazitura' ? res.outcome?.choice || 'yazi' : ''),
    replay: res.replay,
    sessionReminder: res.sessionReminder,
    lang,
  });

  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

module.exports = {
  isGamesCustomId,
  getGameDisclaimer,
  schedulePublicMessageCleanup,
  safeEditMessage,
  stopRocketLoop,
  shutdownGamesUiTimers,
  formatGameErrorMessage,
  buildNetResultHeader,
  buildBlackjackActivePayload,
  buildBlackjackResultPayload,
  buildMinesActivePayload,
  buildMinesResultPayload,
  buildRocketActivePayload,
  buildRocketResultPayload,
  startRocketDiscordLoop,
  buildDuelOfferPayload,
  buildScratchActivePayload,
  buildScratchResultPayload,
  buildInstantGameResultPayload,
  buildGameInfoEmbed,
  buildVerifyProofEmbed,
  handleGamesButton,
};
