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
  );

async function execute(interaction, { service = economyService } = {}) {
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

  const sub = interaction.options.getSubcommand();
  const cur = economyConfig.CURRENCY;

  // 1. /ekonomi durum
  if (sub === 'durum') {
    const st = service.getAdminStatus();
    const lastVerifyStr = st.lastVerifyResult
      ? `${st.lastVerifyResult.ok ? '✅ OK' : '⚠️ HATA'} (${st.lastVerifyResult.entriesChecked} satır, <t:${Math.floor(st.lastVerifyResult.checkedAt / 1000)}:R>)`
      : isEn
        ? 'Not run yet (`npm run eco:verify`)'
        : 'Henüz çalıştırılmadı (`npm run eco:verify`)';

    const warningsText =
      st.warnings.length > 0
        ? st.warnings.map((w) => `⚠️ \`${w}\``).join('\n')
        : isEn
          ? '✅ No active warnings'
          : '✅ Aktif uyarı yok';

    const embed = new EmbedBuilder()
      .setTitle(isEn ? `🏛️ ${cur.NAME} Economy Status` : `🏛️ ${cur.NAME} Ekonomi Durumu`)
      .setColor(st.warnings.length > 0 ? COLOR_RED : COLOR_GREEN)
      .setDescription(
        [
          `**${isEn ? 'Supply & Treasury' : 'Arz ve Merkez Kasası'}**`,
          `• ${isEn ? 'Net Supply' : 'Toplam Arz'}: \`${formatPi(st.totalSupply, lang)}\` (Mint: \`${formatPi(st.totalMint, lang)}\` | Burn: \`${formatPi(st.totalBurn, lang)}\`)`,
          `• ${isEn ? 'Central Treasury' : 'Merkez Kasası'}: \`${formatPi(st.treasury, lang)}\` | ${isEn ? 'Ledger Seq' : 'Defter Sıra'}: \`#${st.lastSeq}\``,
          '',
          `**${isEn ? 'Last 24h Flow' : 'Son 24 Saatlik Akış'}**`,
          `• Faucet: \`+${formatPi(st.flow24h.faucet, lang)}\` | ${isEn ? 'Fees' : 'Ücret'}: \`${formatPi(st.flow24h.fee, lang)}\` | ${isEn ? 'Tax' : 'Vergi'}: \`${formatPi(st.flow24h.tax, lang)}\` | ${isEn ? 'Burn' : 'Yakılan'}: \`${formatPi(st.flow24h.burn, lang)}\``,
          `• ${isEn ? 'Daily Faucet Pool' : 'Günlük Faucet Kotası'}: \`${formatPi(st.faucetDailyUsed, lang)}\` / \`${formatPi(st.faucetDailyCap, lang)}\``,
          '',
          `**${isEn ? 'Accounts & Data' : 'Hesaplar ve Bilgi'}**`,
          `• ${isEn ? 'Active' : 'Aktif'}: \`${st.accounts.active}\` | ${isEn ? 'Frozen' : 'Dondurulmuş'}: \`${st.accounts.frozen}\` | ${isEn ? 'Deleted' : 'Silinen'}: \`${st.accounts.deleted}\` | ${isEn ? 'Fact Cards' : 'Bilgi Kartı'}: \`${st.factsCount}\``,
          `• ${isEn ? 'Last eco:verify' : 'Son eco:verify'}: ${lastVerifyStr}`,
          '',
          `**${isEn ? 'Alerts' : 'Uyarılar'}**\n${warningsText}`,
        ].join('\n')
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
            return `\`#${item.seq}\` ${formatSignedPi(item.signedAmount, lang, { includeUnit: true })} — ${label} • <t:${unix}:R>`;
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
