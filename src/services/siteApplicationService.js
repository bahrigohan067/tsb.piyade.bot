/**
 * Site Google Üyeleri Başvuru ve Yetkili Onay-Red Servisi (src/services/siteApplicationService.js)
 *
 * - Discord hesabı olmayan, web sitesine Google ile üye olan kişilerin başvurularını yönetir.
 * - Yönetim sunucusundaki kayıt onay kanalına (STAFF_CHANNELS.REGISTRATION_APPLICATIONS) mavi tonlu, "Google ile Giriş"
 *   etiketli, Onayla/Reddet butonlu yetkili kartı atar (thread açmaz, rol vermez, DM atmaz, ping atmaz).
 * - Kişisel veri azaltma: Google e-postası, Google gerçek adı ve IP adresi ASLA saklanmaz veya karta konmaz.
 * - Saatlik temizlik + açılış temizliği: 30 günden eski 'pending' başvurular 'expired' yapılır ve
 *   Roblox sahiplenmesi (claim) bırakılır; karara bağlanmış kayıtlar 30 gün sonra kalıcı silinir.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

const config = require('../../config');
const gamesConfig = require('../../games.config');
const database = require('../utils/database');
const robloxService = require('./roblox');
const { formatApprovedNickname } = require('./registrationService');
const {
  sanitizeTextInput,
  validateDisplayName,
  validateGameUsername,
  validateTextField,
  sanitizeInlineCode,
  escapeEmbedText,
  neutralizeMentions,
  containsMention,
  containsDiscordInvite,
  containsUrl,
} = require('../utils/inputSanitizer');
const { getStaffChannel } = require('../utils/staffChannels');
const { getMainGuild, getMainMember, userHasAnyMainRole } = require('../utils/crossGuild');

// Sabitler
const APPLICATION_ID_REGEX = /^ga_[0-9a-fA-F]{24}$/;
const OWNER_REF_REGEX = /^m_[A-Za-z0-9_-]{1,64}$/;
const VALID_AGE_GROUPS = new Set(['13-17', '18+']);
const DECIDED_STATUSES = new Set(['approved', 'rejected', 'withdrawn', 'expired']);

const BTN_APPROVE_PREFIX = 'sapp_ok:';
const BTN_REJECT_PREFIX = 'sapp_no:';
const MODAL_REJECT_PREFIX = 'sapp_no_modal:';

const PENDING_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;      // 30 gün sonra pending -> expired
const DECIDED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;   // 30 gün sonra karara bağlanmış kayıt silinir
const HOURLY_MAINTENANCE_MS = 60 * 60 * 1000;            // Her 1 saatte bir bakım

// Google site başvuruları için mevcut Discord kartından (0x0099FF) ayrılan mavi tonu
const SITE_APP_CARD_COLOR = 0x1D9BF0;
const SITE_APP_NEUTRAL_COLOR = 0x95A5A6;

/**
 * Sayı değerini Türkçe binlik ayraçlı veya null ise "alınamadı" döndürür.
 */
function formatNullableMetric(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toLocaleString('tr-TR');
  }
  return 'alınamadı';
}

/**
 * Metni Discord embed alanı sınırına (1024 karakter) sığacak şekilde kısaltır.
 */
function clampFieldValue(text, max = 1024) {
  const str = String(text || '-');
  if (str.length <= max) return str;
  return `${str.slice(0, max - 3)}...`;
}

/**
 * Mevcut kayıt onay yetkilisi yetkisi kontrolü (interactionCreate.js ile birebir aynı kural).
 */
function hasSiteApplicationStaffPermission(member) {
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.Administrator)) return true;
  const staffRoleIds = [
    config.ROLES?.STAFF,
    config.ROLES?.STAFF_GENERAL,
    config.ROLES?.TRYOUT_STAFF,
    config.ROLES?.DEVELOPER,
    config.ROLES?.FOUNDER,
    config.ROLES?.COMMUNITY_OFFICIAL,
  ].filter(Boolean);
  return staffRoleIds.some((rId) => member.roles?.cache?.has?.(rId));
}

/**
 * K2: Site başvurusu buton/modal tıklamasında yetkilinin rollerini ANA sunucudan doğrular.
 */
async function hasMainSiteApplicationStaffPermission(interaction) {
  const clientObj = interaction?.client || interaction?.guild?.client || null;
  if (clientObj?.guilds?.cache) {
    const uid = interaction?.user?.id || interaction?.member?.id;
    if (!uid) return false;
    const mainMember = await getMainMember(clientObj, config.GUILD_ID, uid);
    if (!mainMember) return false;
    if (mainMember.permissions?.has?.(PermissionFlagsBits.Administrator)) return true;
    const staffRoleIds = [
      config.ROLES?.STAFF,
      config.ROLES?.STAFF_GENERAL,
      config.ROLES?.TRYOUT_STAFF,
      config.ROLES?.DEVELOPER,
      config.ROLES?.FOUNDER,
      config.ROLES?.COMMUNITY_OFFICIAL,
    ].filter(Boolean);
    return userHasAnyMainRole(clientObj, config.GUILD_ID, uid, staffRoleIds);
  }
  if (interaction?.guild && String(interaction.guild.id) === String(config.MANAGEMENT_GUILD_ID)) {
    return false;
  }
  return hasSiteApplicationStaffPermission(interaction?.member);
}

/**
 * CustomId'nin site başvurusu buton/modalına ait olup olmadığını kontrol eder.
 */
function isSiteApplicationCustomId(customId) {
  if (typeof customId !== 'string') return false;
  return (
    customId.startsWith(BTN_APPROVE_PREFIX) ||
    customId.startsWith(BTN_REJECT_PREFIX) ||
    customId.startsWith(MODAL_REJECT_PREFIX)
  );
}

/**
 * Yetkilinin adını etiketsiz (ping atmadan) ve güvenli düz metin olarak döndürür.
 */
async function getSafeStaffDisplayName(interaction, mainMember = null) {
  const uid = String(interaction?.user?.id || '');
  let resolvedMember = mainMember;
  if (!resolvedMember && uid && interaction?.client?.guilds?.cache) {
    resolvedMember = await getMainMember(interaction.client, config.GUILD_ID, uid);
  }
  const raw =
    resolvedMember?.displayName ||
    interaction?.member?.displayName ||
    interaction?.user?.globalName ||
    interaction?.user?.username ||
    'Yetkili';
  return escapeEmbedText(raw, 64) || 'Yetkili';
}

/**
 * Red sebebini API çıktısında güvenle dönmek üzere zararsızlaştırır (<= 300 karakter).
 */
function sanitizeReasonForApi(rawReason) {
  if (typeof rawReason !== 'string') return null;
  const cleaned = neutralizeMentions(sanitizeTextInput(rawReason)).slice(0, 300).trim();
  return cleaned || null;
}

/**
 * Başvurudan (varsa) doğrulanmış Roblox ID'sini okur.
 */
function extractApplicationRobloxId(app) {
  if (!app || typeof app !== 'object') return null;
  if (app.robloxSnapshot?.id && /^\d{1,20}$/.test(String(app.robloxSnapshot.id))) {
    return String(app.robloxSnapshot.id);
  }
  const rbGame = Array.isArray(app.games) ? app.games.find((g) => g && g.id === 'roblox' && g.robloxId) : null;
  if (rbGame && /^\d{1,20}$/.test(String(rbGame.robloxId))) {
    return String(rbGame.robloxId);
  }
  return null;
}

/**
 * Yetkili onay kanalına gönderilecek Google (Site Üyesi) başvuru kartını üretir.
 * - E-posta, Google gerçek adı ve IP ASLA içermez.
 * - Etiket (ping) içermez, tüm kullanıcı metinleri markdown enjeksiyonuna karşı zararsızlaştırılır.
 */
function buildSiteApplicationEmbed(app) {
  const createdAtMs = Number(app?.createdAt) || Date.now();
  const createdUnix = Math.floor(createdAtMs / 1000);
  const shortId = String(app?.id || '').slice(0, 11) || '-';
  const applicant = app?.applicant || {};
  const games = Array.isArray(app?.games) ? app.games : [];
  const rb = app?.robloxSnapshot || null;

  const safeNick = escapeEmbedText(applicant.nickname || '-', 64) || '-';
  const safeAccountName = sanitizeInlineCode(applicant.accountName || applicant.nickname || '-', 64);
  const ageGroupDisplay =
    applicant.ageGroup === '13-17'
      ? '13-17 (veli/vasi izni beyan etti ✔️)'
      : '18+';

  // Oyunları games.config.js sırasıyla formatla
  const gameLines = games.map((entry) => {
    const cfg = gamesConfig.getGameById(entry.id);
    const emoji = cfg?.emoji || '🎮';
    const gameName = cfg ? gamesConfig.getGameLabel(cfg, 'tr') : entry.id;
    return `${emoji} **${gameName}** ➜ \`${sanitizeInlineCode(entry.username, 64)}\``;
  });

  const embed = new EmbedBuilder()
    .setTitle('📋 Yeni Kayıt Başvurusu — 🌐 Google ile Giriş (Site Üyesi)')
    .setColor(SITE_APP_CARD_COLOR)
    .setDescription(
      '🌐 **Bu kişi Google hesabıyla giriş yaptı; Discord hesabı YOK** (rol verilmeyecek, site üyeliği aktif edilecek).'
    )
    .addFields(
      {
        name: '🏷️ Takma ad',
        value: clampFieldValue(safeNick),
        inline: true,
      },
      {
        name: '🪪 Hesap adı önizlemesi',
        value: clampFieldValue(`\`${safeAccountName}\``),
        inline: true,
      },
      {
        name: '🎂 Yaş grubu',
        value: clampFieldValue(ageGroupDisplay),
        inline: true,
      },
      {
        name: '🎮 Oyunlar ve kullanıcı adları',
        value: clampFieldValue(gameLines.join('\n') || 'Belirtilmedi'),
        inline: false,
      }
    );

  // Roblox seçilmişse Discord kartıyla aynı doğrulama bloğunu + avatar thumbnail ekle
  if (rb && rb.id) {
    if (typeof rb.avatarUrl === 'string' && /^https:\/\//i.test(rb.avatarUrl)) {
      embed.setThumbnail(rb.avatarUrl);
    }

    const robloxCreatedUnix = rb.createdAt ? Math.floor(Date.parse(rb.createdAt) / 1000) : null;
    const ageDays =
      typeof rb.accountAgeDays === 'number' && Number.isFinite(rb.accountAgeDays)
        ? rb.accountAgeDays
        : rb.createdAt
          ? Math.floor(Math.max(0, Date.now() - Date.parse(rb.createdAt)) / (24 * 60 * 60 * 1000))
          : null;
    const isNewAcc =
      typeof rb.isNewAccount === 'boolean'
        ? rb.isNewAccount
        : ageDays !== null && ageDays < 30;

    const ageStr =
      robloxCreatedUnix && Number.isFinite(robloxCreatedUnix) && ageDays !== null
        ? `<t:${robloxCreatedUnix}:D> (${ageDays} gün)`
        : 'alınamadı';

    const verifiedBadgeStr =
      rb.hasVerifiedBadge === true
        ? '✅ Var'
        : rb.hasVerifiedBadge === false
          ? 'Yok'
          : 'alınamadı';

    let aboutDisplay = 'alınamadı';
    if (rb.about !== undefined && rb.about !== null) {
      const cleanedAbout = escapeEmbedText(rb.about, 200);
      aboutDisplay = cleanedAbout || '*(Açıklama yok)*';
    }

    const flags = [];
    if (isNewAcc) flags.push('⚠️ Yeni hesap (<30 gün)');

    const robloxBlockLines = [
      `• **Kullanıcı Adı:** \`${sanitizeInlineCode(rb.name, 48)}\``,
      `• **Görünen Ad:** \`${sanitizeInlineCode(rb.displayName || rb.name, 48)}\``,
      `• **Kullanıcı ID:** \`${rb.id}\``,
      `• **Profil Linki:** [Roblox Profili](https://www.roblox.com/users/${rb.id}/profile)`,
      `• **Doğrulanmış Rozet:** ${verifiedBadgeStr}`,
      `• **Hesap Yaşı / Kuruluş:** ${ageStr}`,
      `• **Arkadaş / Takipçi / Takip:** ${formatNullableMetric(rb.friendsCount)} / ${formatNullableMetric(rb.followersCount)} / ${formatNullableMetric(rb.followingsCount)}`,
      `• **Açıklama (About):** ${aboutDisplay}`,
    ];

    if (flags.length > 0) {
      robloxBlockLines.push(`• **Bayraklar:** ${flags.join(' • ')}`);
    }

    embed.addFields({
      name: '🧱 Roblox Doğrulama: ✅ Hesap bulundu',
      value: clampFieldValue(robloxBlockLines.join('\n')),
      inline: false,
    });
  }

  embed.addFields(
    {
      name: '🕒 Başvuru zamanı',
      value: `<t:${createdUnix}:R>`,
      inline: true,
    },
    {
      name: '🆔 Başvuru kimliği',
      value: `\`${shortId}\``,
      inline: true,
    }
  );

  embed.setFooter({ text: `${config.BRAND_NAME} • Site Üyeliği Onay Sistemi` }).setTimestamp(createdAtMs);

  // Discord toplam 6000 karakter sınırı güvenlik koruması
  const json = embed.toJSON();
  let totalLen = (json.title || '').length + (json.description || '').length + (json.footer?.text || '').length;
  for (const f of json.fields || []) {
    totalLen += (f.name || '').length + (f.value || '').length;
  }
  if (totalLen > 5900 && Array.isArray(embed.data.fields)) {
    const rbField = embed.data.fields.find((f) => f.name.includes('Roblox Doğrulama'));
    if (rbField && rbField.value.length > 500) {
      rbField.value = clampFieldValue(rbField.value, 500);
    }
  }

  return embed;
}

/**
 * Yetkili kartı altındaki [✅ Onayla], [✖️ Reddet] ve (varsa) [🧱 Roblox Profili] butonlarını oluşturur.
 */
function buildSiteApplicationButtons(app) {
  const id = String(app?.id || '').trim();
  const buttons = [
    new ButtonBuilder()
      .setCustomId(`${BTN_APPROVE_PREFIX}${id}`)
      .setLabel('✅ Onayla')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`${BTN_REJECT_PREFIX}${id}`)
      .setLabel('✖️ Reddet')
      .setStyle(ButtonStyle.Danger),
  ];

  const rbId = extractApplicationRobloxId(app);
  if (rbId && /^\d+$/.test(rbId)) {
    buttons.push(
      new ButtonBuilder()
        .setLabel('🧱 Roblox Profili')
        .setStyle(ButtonStyle.Link)
        .setURL(`https://www.roblox.com/users/${rbId}/profile`)
    );
  }

  return new ActionRowBuilder().addComponents(buttons);
}

/**
 * Yetkili ✖️ Reddet butonuna bastığında açılan red sebebi modalını üretir (5-300 karakter).
 */
function buildSiteRejectModal(applicationId) {
  const modal = new ModalBuilder()
    .setCustomId(`${MODAL_REJECT_PREFIX}${String(applicationId).trim()}`)
    .setTitle('Site Başvurusunu Reddet');

  const reasonInput = new TextInputBuilder()
    .setCustomId('reject_reason')
    .setLabel('Red sebebi')
    .setPlaceholder('Örn: Hatalı oyun kullanıcı adı, kural ihlali veya uygunsuz takma ad.')
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(5)
    .setMaxLength(300)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
  return modal;
}

/**
 * Dışa dönen güvenli durum nesnesi (yetkili kimliği/adı ASLA dönülmez).
 */
function formatPublicApplicationStatus(app) {
  if (!app) return null;
  const createdAt = Number(app.createdAt) || 0;
  return {
    id: app.id,
    status: app.status,
    decidedAt: app.decidedAt || null,
    reason: app.status === 'rejected' ? sanitizeReasonForApi(app.reason) : null,
    expiresAt: createdAt + PENDING_EXPIRE_MS,
  };
}

class SiteApplicationService {
  constructor(options = {}) {
    this.db = options.db || database;
    this.roblox = options.robloxService || robloxService;
    this.cfg = options.config || config;
    this.now = options.nowFn || (() => Date.now());
    this._setInterval = options.setIntervalFn || setInterval;
    this._clearInterval = options.clearIntervalFn || clearInterval;
    this.logger = options.logger || console;

    this.guild = null;
    this.client = null;
    this._maintenanceInterval = null;

    // Başvuru bazlı eşzamanlılık kilidi (aynı anda 2 yetkili karar veremez)
    this._locks = new Set();

    // Kimliksiz bellek içi sayaçlar (konsola asla kullanıcı verisi yazılmaz)
    this.stats = {
      created: 0,
      idempotentHits: 0,
      approved: 0,
      rejected: 0,
      withdrawn: 0,
      expired: 0,
      purged: 0,
      staffCardFailures: 0,
    };
  }

  _acquireLock(applicationId) {
    const key = String(applicationId || '').trim();
    if (!key || this._locks.has(key)) return false;
    this._locks.add(key);
    return true;
  }

  _releaseLock(applicationId) {
    this._locks.delete(String(applicationId || '').trim());
  }

  clearLocks() {
    this._locks.clear();
  }

  isSiteApplicationCustomId(customId) {
    return isSiteApplicationCustomId(customId);
  }

  /**
   * Yetkili onay kanalını (STAFF_CHANNELS.REGISTRATION_APPLICATIONS) bulur ve gönderim iznini kontrol eder.
   */
  async _resolveStaffApprovalChannel(guild = this.guild) {
    const targetGuild = guild || this.guild;
    const channelId = this.cfg?.STAFF_CHANNELS?.REGISTRATION_APPLICATIONS
      ? String(this.cfg.STAFF_CHANNELS.REGISTRATION_APPLICATIONS).trim()
      : '';
    if (!channelId) return null;

    const clientObj = this.client || targetGuild?.client || null;
    let ch = clientObj ? await getStaffChannel(clientObj, this.cfg, 'REGISTRATION_APPLICATIONS') : null;
    if (!ch && targetGuild) {
      ch = targetGuild.channels?.cache?.get?.(channelId) || null;
      if (!ch && typeof targetGuild.channels?.fetch === 'function') {
        ch = await targetGuild.channels.fetch(channelId).catch(() => null);
      }
    }
    if (!ch || typeof ch.send !== 'function') return null;

    const permGuild = ch.guild || targetGuild;
    const botMember = permGuild?.members?.me || null;
    if (botMember && typeof ch.permissionsFor === 'function') {
      const perms = ch.permissionsFor(botMember);
      if (
        perms &&
        typeof perms.has === 'function' &&
        (!perms.has(PermissionFlagsBits.ViewChannel) ||
          !perms.has(PermissionFlagsBits.SendMessages) ||
          !perms.has(PermissionFlagsBits.EmbedLinks))
      ) {
        return null;
      }
    }
    return ch;
  }

  /**
   * Kart mesajını güvenli şekilde bulup günceller.
   * Kart veya kanal silinmişse HATA FIRLATMAZ ve yeni kart atmaya ÇALIŞMAZ.
   */
  async _editCardMessageIfPresent(guild, app, buildUpdatedEmbedFn, directMessage = null) {
    let msg = directMessage || null;

    if (!msg && app?.cardChannelId && app?.cardMessageId) {
      const targetGuild = guild || this.guild;
      const clientObj = this.client || targetGuild?.client || null;
      let ch = null;
      if (clientObj && typeof clientObj.channels?.fetch === 'function') {
        ch = await clientObj.channels.fetch(String(app.cardChannelId)).catch(() => null);
      }
      if (!ch && targetGuild) {
        ch = targetGuild.channels?.cache?.get?.(app.cardChannelId) || null;
        if (!ch && typeof targetGuild.channels?.fetch === 'function') {
          ch = await targetGuild.channels.fetch(app.cardChannelId).catch(() => null);
        }
      }
      if (ch?.messages && typeof ch.messages.fetch === 'function') {
        msg = await ch.messages.fetch(app.cardMessageId).catch(() => null);
      }
    }

    if (!msg || typeof msg.edit !== 'function') {
      return { updated: false, missing: true };
    }

    try {
      const baseEmbed =
        Array.isArray(msg.embeds) && msg.embeds.length > 0
          ? EmbedBuilder.from(msg.embeds[0])
          : buildSiteApplicationEmbed(app);
      const nextEmbed = buildUpdatedEmbedFn(baseEmbed);
      await msg.edit({
        embeds: [nextEmbed],
        components: [],
        allowedMentions: { parse: [] },
      });
      return { updated: true, missing: false };
    } catch {
      return { updated: false, missing: false };
    }
  }

  /**
   * Başvurunun (varsa) Roblox sahiplenmesini yalnızca aynı ownerRef için bırakır.
   */
  _releaseApplicationClaimIfAny(app) {
    const rbId = extractApplicationRobloxId(app);
    const ownerRef = app?.applicant?.ownerRef;
    if (!rbId || !ownerRef) return { released: false };
    const res = this.db.releaseSiteRobloxClaim(rbId, ownerRef);
    return { released: Boolean(res?.ok && res?.deleted), robloxId: rbId };
  }

  // =========================================================================
  // 1. BAŞVURU OLUŞTURMA (POST /api/site-applications)
  // =========================================================================

  async submitApplication({ guild, body }) {
    const now = this.now();
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

    // 1. applicationId doğrulaması ("ga_" + 24 hex)
    const applicationId = typeof payload.applicationId === 'string' ? payload.applicationId.trim() : '';
    if (!APPLICATION_ID_REGEX.test(applicationId)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'VALIDATION_ERROR',
        error: 'Geçersiz veya eksik applicationId ("ga_" + 24 hex biçiminde olmalıdır).',
      };
    }

    // 2. ownerRef doğrulaması ("m_...")
    const ownerRef = typeof payload.ownerRef === 'string' ? payload.ownerRef.trim() : '';
    if (!OWNER_REF_REGEX.test(ownerRef)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'VALIDATION_ERROR',
        error: 'Geçersiz veya eksik ownerRef ("m_" ile başlamalıdır).',
      };
    }

    // 3. İdempotent tekrar kontrolü: aynı applicationId zaten varsa mevcut kaydı 200 ile döndür, YENİ KART ATMA!
    const existingById = this.db.getSiteApplication(applicationId);
    if (existingById) {
      if (existingById.applicant?.ownerRef !== ownerRef) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'VALIDATION_ERROR',
          error: 'Bu başvuru kimliği başka bir üye kaydıyla çakışıyor.',
        };
      }
      this.stats.idempotentHits += 1;
      return {
        ok: true,
        httpStatus: 200,
        idempotent: true,
        data: {
          applicationId: existingById.id,
          status: existingById.status,
          createdAt: existingById.createdAt,
          decidedAt: existingById.decidedAt || null,
          reason: existingById.status === 'rejected' ? sanitizeReasonForApi(existingById.reason) : null,
          expiresAt: existingById.createdAt + PENDING_EXPIRE_MS,
        },
      };
    }

    // 4. Aynı ownerRef için zaten 'pending' başvuru varsa 409 PENDING_EXISTS
    const pendingForOwner = this.db.findPendingSiteApplicationByOwnerRef(ownerRef);
    if (pendingForOwner) {
      return {
        ok: false,
        httpStatus: 409,
        code: 'PENDING_EXISTS',
        error: 'Bu üye için halihazırda bekleyen bir başvuru bulunmaktadır.',
        applicationId: pendingForOwner.id,
      };
    }

    // 5. Yaş grubu ve veli/vasi izni doğrulaması
    const ageGroup = typeof payload.ageGroup === 'string' ? payload.ageGroup.trim() : '';
    const parentConsent = payload.parentConsent === true;
    if (ageGroup === '<13' || !VALID_AGE_GROUPS.has(ageGroup)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'AGE_INVALID',
        error: 'Geçersiz yaş grubu. 13 yaş altı başvurular kabul edilmez ("13-17" veya "18+" olmalıdır).',
      };
    }
    if (ageGroup === '13-17' && !parentConsent) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'AGE_INVALID',
        error: '13-17 yaş grubu için veli/vasi izni beyanı (parentConsent: true) zorunludur.',
      };
    }

    // 6. Takma ad (nickname) doğrulaması (Discord kayıt akışıyla AYNI yardımcı)
    const nickCheck = validateDisplayName(payload.nickname);
    if (!nickCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'NAME_INVALID',
        error: nickCheck.error.tr,
      };
    }
    const cleanNickname = nickCheck.value;

    // İsteğe bağlı accountName ön doğrulaması (gönderilmişse zararlı içerik reddedilir)
    let providedAccountName = null;
    if (payload.accountName !== undefined && payload.accountName !== null && String(payload.accountName).trim() !== '') {
      const accCheck = validateTextField({
        value: String(payload.accountName),
        labelTr: 'Hesap adı',
        labelEn: 'Account name',
        min: 2,
        max: 64,
        allowRobloxUrl: false,
        checkProfanity: true,
      });
      if (!accCheck.ok) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'NAME_INVALID',
          error: accCheck.error.tr,
        };
      }
      providedAccountName = accCheck.value;
    }

    // İsteğe bağlı notes alanı doğrulaması (varsa zararsızlaştır)
    let cleanNotes = null;
    if (typeof payload.notes === 'string' && payload.notes.trim() !== '') {
      const cleanedNote = sanitizeTextInput(payload.notes);
      if (cleanedNote.length > 300 || containsMention(cleanedNote) || containsDiscordInvite(cleanedNote) || containsUrl(cleanedNote)) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'VALIDATION_ERROR',
          error: 'Not alanı geçersiz içerik veya uzunluk sınırı aşımı içeriyor (en çok 300 karakter).',
        };
      }
      cleanNotes = cleanedNote;
    }

    const lang = payload.lang === 'en' ? 'en' : 'tr';

    // 7. Oyunlar doğrulaması (en az 1, en çok 4; games.config.js kuralları ve sırasıyla)
    if (!Array.isArray(payload.games) || payload.games.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'NO_GAME_SELECTED',
        error: 'Başvuru için en az bir oyun seçilmelidir.',
      };
    }
    if (payload.games.length > 4) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'VALIDATION_ERROR',
        error: 'En fazla 4 oyun seçilebilir.',
      };
    }

    const inputMap = new Map();
    for (const item of payload.games) {
      if (!item || typeof item !== 'object') {
        return {
          ok: false,
          httpStatus: 400,
          code: 'VALIDATION_ERROR',
          error: 'Oyun listesi geçersiz öğe içeriyor.',
        };
      }
      const gid = String(item.id || '').trim().toLowerCase();
      const gameCfg = gamesConfig.getGameById(gid);
      if (!gameCfg || gameCfg.enabled === false) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'GAME_USERNAME_INVALID',
          details: { game: gid || 'unknown' },
          error: `Desteklenmeyen veya kapalı oyun: ${gid || 'bilinmiyor'}.`,
        };
      }
      inputMap.set(gid, item);
    }

    const orderedGames = [];
    for (const cfg of gamesConfig.getEnabledGames()) {
      const provided = inputMap.get(cfg.id);
      if (!provided) continue;

      const userCheck = validateGameUsername(cfg, provided.username);
      if (!userCheck.ok) {
        return {
          ok: false,
          httpStatus: 400,
          code: 'GAME_USERNAME_INVALID',
          details: { game: cfg.id },
          error: userCheck.error.tr,
        };
      }

      orderedGames.push({
        id: cfg.id,
        username: userCheck.value,
        verifier: cfg.verifier || null,
      });
    }

    if (orderedGames.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'NO_GAME_SELECTED',
        error: 'En az bir desteklenen oyun seçilmelidir.',
      };
    }

    // 8. Roblox yeniden doğrulaması (siteye güvenilmez; bot kendi robloxService'iyle doğrular)
    let robloxSnapshot = null;
    let resolvedRobloxId = null;
    let resolvedRobloxName = null;
    const finalizedGames = [];

    for (const g of orderedGames) {
      if (g.verifier === 'roblox') {
        const rbRes = await this.roblox.resolveUser(g.username);
        if (!rbRes || !rbRes.success) {
          const errCode = rbRes?.error || 'API_ERROR';
          if (errCode === 'NOT_FOUND') {
            return {
              ok: false,
              httpStatus: 400,
              code: 'ROBLOX_NOT_FOUND',
              error: 'Belirtilen Roblox hesabı bulunamadı.',
            };
          }
          if (errCode === 'BANNED') {
            return {
              ok: false,
              httpStatus: 400,
              code: 'ROBLOX_BANNED',
              error: 'Bu Roblox hesabı Roblox platformunda yasaklıdır.',
            };
          }
          return {
            ok: false,
            httpStatus: 503,
            code: 'ROBLOX_LOOKUP_FAILED',
            error: 'Roblox şu an doğrulanamıyor, lütfen kısa süre sonra tekrar deneyin.',
          };
        }

        const rbUser = rbRes.user;
        const rbIdStr = String(rbUser.id);

        // Çoklu hesap kontrolü: Discord kaydı veya BAŞKA bir ownerRef'in claim'i varsa reddet (kim olduğunu SÖYLEME!)
        const takenInfo = this.db.isRobloxIdTaken(rbIdStr, { ignoreOwnerRef: ownerRef });
        if (takenInfo.taken) {
          return {
            ok: false,
            httpStatus: 409,
            code: 'ROBLOX_ALREADY_REGISTERED',
            error: 'Bu Roblox hesabı zaten başka bir üyeye kayıtlıdır.',
          };
        }

        resolvedRobloxId = rbIdStr;
        resolvedRobloxName = rbUser.name || g.username;
        robloxSnapshot = {
          id: rbIdStr,
          name: resolvedRobloxName,
          displayName: rbUser.displayName || resolvedRobloxName,
          profileUrl: rbUser.profileUrl || `https://www.roblox.com/users/${rbIdStr}/profile`,
          avatarUrl: rbUser.avatarUrl || null,
          createdAt: rbUser.createdAt || null,
          accountAgeDays: typeof rbUser.accountAgeDays === 'number' ? rbUser.accountAgeDays : null,
          isNewAccount: Boolean(rbUser.isNewAccount),
          hasVerifiedBadge: typeof rbUser.hasVerifiedBadge === 'boolean' ? rbUser.hasVerifiedBadge : null,
          about: rbUser.about !== undefined ? rbUser.about : null,
          friendsCount: typeof rbUser.friendsCount === 'number' ? rbUser.friendsCount : null,
          followersCount: typeof rbUser.followersCount === 'number' ? rbUser.followersCount : null,
          followingsCount: typeof rbUser.followingsCount === 'number' ? rbUser.followingsCount : null,
        };

        finalizedGames.push({
          id: g.id,
          username: resolvedRobloxName,
          verified: true,
          robloxId: rbIdStr,
          robloxProfileUrl: robloxSnapshot.profileUrl,
        });
      } else {
        finalizedGames.push({
          id: g.id,
          username: g.username,
          verified: false,
        });
      }
    }

    // 9. Yetkili onay kanalına yazılabilirlik kontrolü (yazılamıyorsa kayıt OLUŞTURULMAZ -> 503!)
    const staffChannel = await this._resolveStaffApprovalChannel(guild);
    if (!staffChannel) {
      this.stats.staffCardFailures += 1;
      return {
        ok: false,
        httpStatus: 503,
        code: 'STAFF_CHANNEL_UNAVAILABLE',
        error: 'Yetkili onay kanalına şu an ulaşılamıyor.',
      };
    }

    // 10. Claim kilidi: yoksa bot bu başvuru için claim'i kendisi koyar (PUT mantığıyla)
    let createdClaimByBot = false;
    if (resolvedRobloxId) {
      const claimRes = this.db.claimSiteRobloxId(resolvedRobloxId, ownerRef, now);
      if (!claimRes.ok) {
        return {
          ok: false,
          httpStatus: 409,
          code: 'ROBLOX_ALREADY_REGISTERED',
          error: 'Bu Roblox hesabı zaten başka bir üyeye kayıtlıdır.',
        };
      }
      createdClaimByBot = !claimRes.idempotent;
    }

    const accountName = providedAccountName || formatApprovedNickname(cleanNickname, resolvedRobloxName);
    const createdAt =
      typeof payload.submittedAt === 'number' &&
      Number.isFinite(payload.submittedAt) &&
      payload.submittedAt > 0 &&
      Math.abs(now - payload.submittedAt) < 24 * 60 * 60 * 1000
        ? Math.floor(payload.submittedAt)
        : now;

    // Kişisel veri azaltma: yalnızca gerekli başvuru alanları (e-posta, Google adı, IP ASLA yok)
    const draftRecord = {
      id: applicationId,
      source: 'google',
      status: 'pending',
      createdAt,
      decidedAt: null,
      decidedBy: null,
      reason: null,
      cardMessageId: null,
      cardChannelId: staffChannel.id,
      applicant: {
        ownerRef,
        nickname: cleanNickname,
        accountName,
        ageGroup,
        parentConsent,
        lang,
      },
      games: finalizedGames,
      robloxSnapshot,
      notes: cleanNotes,
    };

    // 11. Yetkili kartını gönder; gönderim başarısızsa kaydı ve yeni claim'i GERİ AL!
    let sentMsg;
    try {
      const embed = buildSiteApplicationEmbed(draftRecord);
      const row = buildSiteApplicationButtons(draftRecord);
      sentMsg = await staffChannel.send({
        embeds: [embed],
        components: [row],
        allowedMentions: { parse: [] },
      });
    } catch {
      if (createdClaimByBot && resolvedRobloxId) {
        this.db.releaseSiteRobloxClaim(resolvedRobloxId, ownerRef);
      }
      this.stats.staffCardFailures += 1;
      return {
        ok: false,
        httpStatus: 503,
        code: 'STAFF_CHANNEL_UNAVAILABLE',
        error: 'Yetkili onay kartı gönderilemedi; başvuru kaydedilmedi.',
      };
    }

    draftRecord.cardMessageId = sentMsg?.id ? String(sentMsg.id) : null;
    this.db.setSiteApplication(applicationId, draftRecord, { immediate: true });
    this.stats.created += 1;

    return {
      ok: true,
      httpStatus: 201,
      idempotent: false,
      data: {
        applicationId: draftRecord.id,
        status: 'pending',
        createdAt: draftRecord.createdAt,
        expiresAt: draftRecord.createdAt + PENDING_EXPIRE_MS,
      },
    };
  }

  // =========================================================================
  // 2. DURUM SORGULAMA VE GERİ ÇEKME (GET & POST /withdraw)
  // =========================================================================

  getApplicationStatus(applicationId) {
    const id = String(applicationId || '').trim();
    if (!APPLICATION_ID_REGEX.test(id)) {
      return { ok: false, httpStatus: 404, code: 'UNKNOWN_APPLICATION', error: 'Başvuru bulunamadı.' };
    }
    const app = this.db.getSiteApplication(id);
    if (!app) {
      return { ok: false, httpStatus: 404, code: 'UNKNOWN_APPLICATION', error: 'Başvuru bulunamadı.' };
    }
    return { ok: true, httpStatus: 200, data: formatPublicApplicationStatus(app) };
  }

  getBatchApplicationStatuses(rawIds) {
    const list = Array.isArray(rawIds) ? rawIds : [];
    const applications = [];
    const missing = [];
    const seen = new Set();

    for (const raw of list) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const app = APPLICATION_ID_REGEX.test(id) ? this.db.getSiteApplication(id) : null;
      if (app) {
        applications.push(formatPublicApplicationStatus(app));
      } else {
        missing.push(id);
      }
    }

    return { applications, missing };
  }

  async withdrawApplication({ guild, applicationId, ownerRef = null }) {
    const id = String(applicationId || '').trim();
    if (!APPLICATION_ID_REGEX.test(id)) {
      return { ok: false, httpStatus: 404, code: 'UNKNOWN_APPLICATION', error: 'Başvuru bulunamadı.' };
    }

    const existing = this.db.getSiteApplication(id);
    if (!existing) {
      return { ok: false, httpStatus: 404, code: 'UNKNOWN_APPLICATION', error: 'Başvuru bulunamadı.' };
    }

    if (ownerRef && existing.applicant?.ownerRef !== String(ownerRef).trim()) {
      return { ok: false, httpStatus: 403, code: 'OWNER_MISMATCH', error: 'Bu başvuruyu geri çekme yetkiniz yok.' };
    }

    if (!this._acquireLock(id)) {
      return { ok: false, httpStatus: 409, code: 'LOCKED', error: 'Bu başvuru üzerinde şu an işlem yapılıyor.' };
    }

    try {
      const app = this.db.getSiteApplication(id);
      if (!app) {
        return { ok: false, httpStatus: 404, code: 'UNKNOWN_APPLICATION', error: 'Başvuru bulunamadı.' };
      }
      if (app.status !== 'pending') {
        return {
          ok: false,
          httpStatus: 409,
          code: 'ALREADY_DECIDED',
          error: 'Bu başvuru zaten karara bağlanmış.',
          status: app.status,
        };
      }

      const now = this.now();
      const updated = this.db.updateSiteApplication(
        id,
        {
          status: 'withdrawn',
          decidedAt: now,
          decidedBy: null,
          reason: null,
        },
        { immediate: true }
      );

      this._releaseApplicationClaimIfAny(updated);
      this.stats.withdrawn += 1;

      const decidedUnix = Math.floor(now / 1000);
      await this._editCardMessageIfPresent(guild, updated, (embed) =>
        embed
          .setColor(SITE_APP_NEUTRAL_COLOR)
          .setTitle('↩️ Başvuru Geri Çekildi — 🌐 Google ile Giriş (Site Üyesi)')
          .addFields({
            name: 'ℹ️ Durum',
            value: `Başvuru sahibi tarafından geri çekildi (<t:${decidedUnix}:R>).`,
            inline: false,
          })
      );

      return {
        ok: true,
        httpStatus: 200,
        data: formatPublicApplicationStatus(updated),
      };
    } finally {
      this._releaseLock(id);
    }
  }

  // =========================================================================
  // 3. DİSCORD YETKİLİ ONAY / RED ETKİLEŞİMLERİ (BUTONLAR + MODAL)
  // =========================================================================

  async _replyEphemeral(interaction, content) {
    const payload = {
      content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    };
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply({ content, allowedMentions: { parse: [] } }).catch(() => {});
    }
    return interaction.reply(payload).catch(() => {});
  }

  async handleButton(interaction) {
    const cid = String(interaction?.customId || '');
    if (cid.startsWith(BTN_APPROVE_PREFIX)) {
      const appId = cid.slice(BTN_APPROVE_PREFIX.length);
      return this.handleApproveButton(interaction, appId);
    }
    if (cid.startsWith(BTN_REJECT_PREFIX)) {
      const appId = cid.slice(BTN_REJECT_PREFIX.length);
      return this.handleRejectButton(interaction, appId);
    }
  }

  async handleApproveButton(interaction, applicationId) {
    if (!(await hasMainSiteApplicationStaffPermission(interaction))) {
      return this._replyEphemeral(
        interaction,
        '❌ Bu işlemi sadece Kayıt Yetkilileri yapabilir! Ana sunucuda yetkili rolüne sahip olmalısın.'
      );
    }

    const id = String(applicationId || '').trim();
    if (!this._acquireLock(id)) {
      return this._replyEphemeral(
        interaction,
        '⚠️ Bu başvuru üzerinde başka bir yetkili şu an işlem yapıyor, lütfen bekleyin.'
      );
    }

    try {
      if (!interaction.deferred && !interaction.replied && typeof interaction.deferReply === 'function') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }

      const app = this.db.getSiteApplication(id);
      if (!app) {
        return this._replyEphemeral(interaction, '⚠️ Bu başvuru bulunamadı.');
      }

      if (app.status !== 'pending') {
        return this._replyEphemeral(interaction, '⚠️ Bu başvuru zaten sonuçlanmış.');
      }

      const now = this.now();
      const decidedUnix = Math.floor(now / 1000);
      const staffName = await getSafeStaffDisplayName(interaction);

      const updated = this.db.updateSiteApplication(
        id,
        {
          status: 'approved',
          decidedAt: now,
          decidedBy: String(interaction.user.id),
          reason: null,
        },
        { immediate: true }
      );
      this.stats.approved += 1;

      // Roblox claim KORUNUR; Discord rolü VERİLMEZ, DM ATILMAZ!
      await this._editCardMessageIfPresent(
        interaction.guild,
        updated,
        (embed) =>
          embed
            .setColor(this.cfg.COLORS?.SUCCESS ?? 0x2ECC71)
            .setTitle('✅ Onaylandı — 🌐 Google ile Giriş (Site Üyesi)')
            .addFields({
              name: '👮 Onaylayan Yetkili',
              value: `${staffName} • <t:${decidedUnix}:F> (<t:${decidedUnix}:R>)`,
              inline: false,
            }),
        interaction.message
      );

      return this._replyEphemeral(
        interaction,
        `✅ Site başvurusu (\`${id.slice(0, 11)}\`) onaylandı! Site üyeliği aktif edilebilir (Discord rolü verilmedi).`
      );
    } finally {
      this._releaseLock(id);
    }
  }

  async handleRejectButton(interaction, applicationId) {
    if (!(await hasMainSiteApplicationStaffPermission(interaction))) {
      return this._replyEphemeral(
        interaction,
        '❌ Bu işlemi sadece Kayıt Yetkilileri yapabilir! Ana sunucuda yetkili rolüne sahip olmalısın.'
      );
    }

    const id = String(applicationId || '').trim();
    const app = this.db.getSiteApplication(id);
    if (!app) {
      return this._replyEphemeral(interaction, '⚠️ Bu başvuru bulunamadı.');
    }
    if (app.status !== 'pending') {
      return this._replyEphemeral(interaction, '⚠️ Bu başvuru zaten sonuçlanmış.');
    }

    const modal = buildSiteRejectModal(id);
    return interaction.showModal(modal);
  }

  async handleModalSubmit(interaction) {
    const cid = String(interaction?.customId || '');
    if (!cid.startsWith(MODAL_REJECT_PREFIX)) return;

    if (!(await hasMainSiteApplicationStaffPermission(interaction))) {
      return this._replyEphemeral(
        interaction,
        '❌ Bu işlemi sadece Kayıt Yetkilileri yapabilir! Ana sunucuda yetkili rolüne sahip olmalısın.'
      );
    }

    const id = cid.slice(MODAL_REJECT_PREFIX.length).trim();

    if (!interaction.deferred && !interaction.replied && typeof interaction.deferReply === 'function') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }

    // Red sebebi doğrulaması: zorunlu, 5-300 karakter, temizlik + küfür filtresi + mention/link/davet reddi
    let rawReason = '';
    try {
      rawReason = interaction.fields.getTextInputValue('reject_reason') || '';
    } catch {
      rawReason = '';
    }

    const reasonCheck = validateTextField({
      value: rawReason,
      labelTr: 'Red sebebi',
      labelEn: 'Rejection reason',
      min: 5,
      max: 300,
      allowRobloxUrl: false,
      checkProfanity: true,
    });

    if (!reasonCheck.ok) {
      return this._replyEphemeral(interaction, `❌ ${reasonCheck.error.tr}`);
    }

    const cleanReason = reasonCheck.value;

    if (!this._acquireLock(id)) {
      return this._replyEphemeral(
        interaction,
        '⚠️ Bu başvuru üzerinde başka bir yetkili şu an işlem yapıyor, lütfen bekleyin.'
      );
    }

    try {
      const app = this.db.getSiteApplication(id);
      if (!app) {
        return this._replyEphemeral(interaction, '⚠️ Bu başvuru bulunamadı.');
      }
      if (app.status !== 'pending') {
        return this._replyEphemeral(interaction, '⚠️ Bu başvuru zaten sonuçlanmış.');
      }

      const now = this.now();
      const decidedUnix = Math.floor(now / 1000);
      const staffName = await getSafeStaffDisplayName(interaction);
      const safeEmbedReason = escapeEmbedText(cleanReason, 300);

      const updated = this.db.updateSiteApplication(
        id,
        {
          status: 'rejected',
          decidedAt: now,
          decidedBy: String(interaction.user.id),
          reason: cleanReason,
        },
        { immediate: true }
      );

      // Reddedilince siteRobloxClaims içindeki sahiplenmeyi ownerRef için bırak!
      this._releaseApplicationClaimIfAny(updated);
      this.stats.rejected += 1;

      await this._editCardMessageIfPresent(interaction.guild, updated, (embed) =>
        embed
          .setColor(this.cfg.COLORS?.DANGER ?? 0xE74C3C)
          .setTitle('✖️ Reddedildi — 🌐 Google ile Giriş (Site Üyesi)')
          .addFields(
            {
              name: '👮 Reddeden Yetkili',
              value: `${staffName} • <t:${decidedUnix}:F> (<t:${decidedUnix}:R>)`,
              inline: false,
            },
            {
              name: '📄 Red Sebebi',
              value: clampFieldValue(`>>> ${safeEmbedReason}`, 350),
              inline: false,
            }
          )
      );

      return this._replyEphemeral(
        interaction,
        `✖️ Site başvurusu (\`${id.slice(0, 11)}\`) reddedildi ve Roblox sahiplenmesi serbest bırakıldı.`
      );
    } finally {
      this._releaseLock(id);
    }
  }

  // =========================================================================
  // 4. SAATLİK SÜRE DOLUMU VE 30 GÜNLÜK VERİ TEMİZLİĞİ
  // =========================================================================

  async runMaintenance(guild = this.guild) {
    const now = this.now();
    const allApps = this.db.getAllSiteApplications();
    let expiredCount = 0;
    let purgedCount = 0;
    let mutated = false;

    for (const app of allApps) {
      if (!app || !app.id) continue;

      // 1. 30 günden uzun 'pending' başvuruları 'expired' yap, kartı güncelle ve claim'i bırak
      if (app.status === 'pending' && now - (Number(app.createdAt) || 0) >= PENDING_EXPIRE_MS) {
        if (!this._acquireLock(app.id)) continue;
        try {
          const fresh = this.db.getSiteApplication(app.id);
          if (!fresh || fresh.status !== 'pending') continue;

          const updated = this.db.updateSiteApplication(
            fresh.id,
            {
              status: 'expired',
              decidedAt: now,
              decidedBy: null,
              reason: null,
            },
            { immediate: false }
          );
          this._releaseApplicationClaimIfAny(updated);
          expiredCount += 1;
          mutated = true;

          const expUnix = Math.floor(now / 1000);
          await this._editCardMessageIfPresent(guild, updated, (embed) =>
            embed
              .setColor(SITE_APP_NEUTRAL_COLOR)
              .setTitle('⌛ Süresi Doldu — 🌐 Google ile Giriş (Site Üyesi)')
              .addFields({
                name: 'ℹ️ Durum',
                value: `30 gün boyunca sonuçlanmadığı için süresi doldu (<t:${expUnix}:R>).`,
                inline: false,
              })
          );
        } finally {
          this._releaseLock(app.id);
        }
        continue;
      }

      // 2. Karara bağlanmış (approved/rejected/withdrawn/expired) kayıtları 30 gün sonra sil (kişisel veri azaltma)
      if (DECIDED_STATUSES.has(app.status)) {
        const refTs = Number(app.decidedAt) || Number(app.createdAt) || 0;
        if (refTs > 0 && now - refTs >= DECIDED_RETENTION_MS) {
          if (!this._acquireLock(app.id)) continue;
          try {
            const deleted = this.db.deleteSiteApplication(app.id, { immediate: false });
            if (deleted) {
              purgedCount += 1;
              mutated = true;
            }
          } finally {
            this._releaseLock(app.id);
          }
        }
      }
    }

    if (mutated) {
      this.db.save();
    }

    this.stats.expired += expiredCount;
    this.stats.purged += purgedCount;

    if (expiredCount > 0 || purgedCount > 0) {
      // Konsola yalnızca kimliksiz sayaç yaz (kullanıcı verisi ASLA yazılmaz)
      this.logger.log(`[SİTE BAŞVURU BAKIM] süresiDolan=${expiredCount} silinen=${purgedCount}`);
    }

    return { expiredCount, purgedCount };
  }

  async initForGuild(guild, client = null) {
    this.guild = guild || null;
    this.client = client || guild?.client || null;

    // Açılışta eksik temizliği hemen çalıştır
    await this.runMaintenance(this.guild).catch(() => {});

    // Saatlik bakım zamanlayıcısını kur
    if (this._maintenanceInterval) {
      this._clearInterval(this._maintenanceInterval);
      this._maintenanceInterval = null;
    }
    this._maintenanceInterval = this._setInterval(() => {
      this.runMaintenance(this.guild).catch(() => {});
    }, HOURLY_MAINTENANCE_MS);
    this._maintenanceInterval?.unref?.();
  }

  shutdown() {
    if (this._maintenanceInterval) {
      this._clearInterval(this._maintenanceInterval);
      this._maintenanceInterval = null;
    }
    this._locks.clear();
  }
}

const siteApplicationService = new SiteApplicationService();

module.exports = siteApplicationService;
module.exports.SiteApplicationService = SiteApplicationService;
module.exports.APPLICATION_ID_REGEX = APPLICATION_ID_REGEX;
module.exports.OWNER_REF_REGEX = OWNER_REF_REGEX;
module.exports.PENDING_EXPIRE_MS = PENDING_EXPIRE_MS;
module.exports.DECIDED_RETENTION_MS = DECIDED_RETENTION_MS;
module.exports.SITE_APP_CARD_COLOR = SITE_APP_CARD_COLOR;
module.exports.BTN_APPROVE_PREFIX = BTN_APPROVE_PREFIX;
module.exports.BTN_REJECT_PREFIX = BTN_REJECT_PREFIX;
module.exports.MODAL_REJECT_PREFIX = MODAL_REJECT_PREFIX;
module.exports.hasSiteApplicationStaffPermission = hasSiteApplicationStaffPermission;
module.exports.isSiteApplicationCustomId = isSiteApplicationCustomId;
module.exports.buildSiteApplicationEmbed = buildSiteApplicationEmbed;
module.exports.buildSiteApplicationButtons = buildSiteApplicationButtons;
module.exports.buildSiteRejectModal = buildSiteRejectModal;
module.exports.formatPublicApplicationStatus = formatPublicApplicationStatus;
