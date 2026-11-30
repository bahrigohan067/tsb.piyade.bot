/**
 * Özel Oda (Private Rooms) Sistemi Yöneticisi
 *
 * - Yalnızca Yetkililer (STAFF_ROLE_ID) günlük özel ses odası kurabilir.
 * - Herkes (başka Yetkililer dahil) oda sahibinden erişim isteyebilir; rol önceliği yoktur.
 * - Odalar boşalsa bile silinmez; her gün 03:00'te (Europe/Istanbul) otomatik silinir
 *   (02:50'de oda sohbetine uyarı gönderilir; silinmeden önce içerdekiler lobiye taşınır).
 * - Tüm odalar, bekleyen istekler ve lobi komut mesajları database.js içinde atomik saklanır;
 *   bot yeniden başlatıldığında düğmeler customId'deki kimlikle veritabanından çözülerek çalışmaya devam eder.
 * - Yeni slash komutu EKLEMEZ; tamamen voiceStateUpdate ve bileşen etkileşimleriyle çalışır.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');

const config = require('../../config');
const activityConfig = require('../../activity.config');
const database = require('./database');
const profanityFilter = require('./profanityFilter');
const { resolveLang } = require('./i18n');
const {
  sanitizeTextInput,
  containsMention,
  containsDiscordInvite,
  containsUrl,
  isMeaninglessInput,
  escapeEmbedText,
  neutralizeMentions,
} = require('./inputSanitizer');

// customId önekleri (tümü <= 100 karakter sınırında)
const BTN_MAKE_PREFIX = 'pr_make:';
const BTN_JOIN_PREFIX = 'pr_join:';
const MODAL_NAME_PREFIX = 'pr_name:';
const SELECT_PICK_PREFIX = 'pr_pick:';
const BTN_OK_PREFIX = 'pr_ok:';
const BTN_NO_PREFIX = 'pr_no:';

// Geçici bilgi mesajları ve lobiden ayrılma toleransı sabitleri
const LOBBY_LEAVE_GRACE_MS = 60 * 1000;      // Lobiden ayrıldıktan 60 sn sonra işlem yapılmadıysa prompt silinir
const INFO_MESSAGE_TTL_MS = 2 * 60 * 1000;   // Onay/ret bilgi mesajları 2 dk sonra silinir
const SAFETY_CHECK_INTERVAL_MS = 60 * 1000;  // 03:00 temizliği + süre aşımı için 60 sn güvenlik ağı
const CREATE_QUEUE_GAP_MS = 500;             // Kanal oluşturma hız sınırı kuyruğu aralığı

// Oda sahibine verilecek tüm kanal izinleri (MentionEveryone ve ManageWebhooks KESİNLİKLE HARİÇ)
const OWNER_CHANNEL_PERMISSIONS = Object.freeze([
  { key: 'ViewChannel', bit: PermissionFlagsBits.ViewChannel },
  { key: 'Connect', bit: PermissionFlagsBits.Connect },
  { key: 'Speak', bit: PermissionFlagsBits.Speak },
  { key: 'Stream', bit: PermissionFlagsBits.Stream },
  { key: 'UseVAD', bit: PermissionFlagsBits.UseVAD },
  { key: 'PrioritySpeaker', bit: PermissionFlagsBits.PrioritySpeaker },
  { key: 'MuteMembers', bit: PermissionFlagsBits.MuteMembers },
  { key: 'DeafenMembers', bit: PermissionFlagsBits.DeafenMembers },
  { key: 'MoveMembers', bit: PermissionFlagsBits.MoveMembers },
  { key: 'ManageChannels', bit: PermissionFlagsBits.ManageChannels },
  { key: 'ManageRoles', bit: PermissionFlagsBits.ManageRoles },
  { key: 'SendMessages', bit: PermissionFlagsBits.SendMessages },
  { key: 'EmbedLinks', bit: PermissionFlagsBits.EmbedLinks },
  { key: 'AttachFiles', bit: PermissionFlagsBits.AttachFiles },
  { key: 'ReadMessageHistory', bit: PermissionFlagsBits.ReadMessageHistory },
  { key: 'AddReactions', bit: PermissionFlagsBits.AddReactions },
  { key: 'UseExternalEmojis', bit: PermissionFlagsBits.UseExternalEmojis },
  { key: 'UseSoundboard', bit: PermissionFlagsBits.UseSoundboard },
  { key: 'ManageMessages', bit: PermissionFlagsBits.ManageMessages },
]);

// Eksik bot izni (50013) durumunda temel ses+metin alt kümesi
const OWNER_FALLBACK_PERMISSIONS = Object.freeze([
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
  PermissionFlagsBits.Stream,
  PermissionFlagsBits.UseVAD,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
]);

// Botun oda üzerindeki temel yönetim izinleri
const BOT_CHANNEL_PERMISSIONS = Object.freeze([
  { key: 'ViewChannel', bit: PermissionFlagsBits.ViewChannel },
  { key: 'Connect', bit: PermissionFlagsBits.Connect },
  { key: 'ManageChannels', bit: PermissionFlagsBits.ManageChannels },
  { key: 'ManageRoles', bit: PermissionFlagsBits.ManageRoles },
  { key: 'MoveMembers', bit: PermissionFlagsBits.MoveMembers },
]);

// Onaylanan üyelere verilecek gün boyu kanal izinleri
const APPROVED_MEMBER_PERMISSIONS = Object.freeze({
  ViewChannel: true,
  Connect: true,
  Speak: true,
  Stream: true,
  UseVAD: true,
});

// =========================================================================
// 1. ZAMAN DİLİMİ (Europe/Istanbul 03:00) VE METİN YARDIMCILARI
// =========================================================================

/**
 * Verilen zaman damgasının belirtilen IANA saat dilimindeki yıl/ay/gün/saat/dakika/saniye parçalarını döndürür.
 */
function getZonedDateParts(dateOrMs = Date.now(), timeZone = 'Europe/Istanbul') {
  const date = dateOrMs instanceof Date ? dateOrMs : new Date(Number(dateOrMs));
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') {
      parts[part.type] = Number(part.value);
    }
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/**
 * Belirtilen IANA saat diliminde (YYYY, M, D, H, Min) anının UTC ms zaman damgasını hesaplar.
 */
function getZonedBoundaryMs(year, month, day, hour, minute = 0, timeZone = 'Europe/Istanbul') {
  const targetLocalAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetLocalAsUtc;
  for (let i = 0; i < 3; i++) {
    const p = getZonedDateParts(guess, timeZone);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetLocalAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/**
 * nowMs anından önceki (veya eşit) en son günlük DELETE_HOUR:00 sınırını (UTC ms) döndürür.
 * Bot 03:00'te kapalı kaldıysa açılışta bu sınırdan eski odalar temizlenir.
 */
function getLastDailyDeleteBoundaryMs(nowMs = Date.now(), deleteHour = 3, timeZone = 'Europe/Istanbul') {
  const cur = getZonedDateParts(nowMs, timeZone);
  const todayBoundary = getZonedBoundaryMs(cur.year, cur.month, cur.day, deleteHour, 0, timeZone);
  if (nowMs >= todayBoundary) {
    return todayBoundary;
  }
  return getZonedBoundaryMs(cur.year, cur.month, cur.day - 1, deleteHour, 0, timeZone);
}

/**
 * nowMs anından sonraki ilk günlük DELETE_HOUR:00 sınırını (UTC ms) döndürür.
 */
function getNextDailyDeleteBoundaryMs(nowMs = Date.now(), deleteHour = 3, timeZone = 'Europe/Istanbul') {
  const cur = getZonedDateParts(nowMs, timeZone);
  const todayBoundary = getZonedBoundaryMs(cur.year, cur.month, cur.day, deleteHour, 0, timeZone);
  if (todayBoundary > nowMs) {
    return todayBoundary;
  }
  return getZonedBoundaryMs(cur.year, cur.month, cur.day + 1, deleteHour, 0, timeZone);
}

/**
 * Oda adını temizler, doğrular ve NAME_FORMAT ("🔒 {name}") ile biçimlendirir.
 * - Kontrol/sıfır genişlikli karakterleri temizler; @ ve # işaretlerini kaldırır.
 * - Mention, URL, Discord daveti, anlamsız metin ve küfür filtresine takılan adları reddeder.
 * - Kullanıcı kendisi 🔒 yazdıysa çift 🔒 simgesi oluşturmaz.
 */
function sanitizeAndValidateRoomName(rawName, prCfg = config.PRIVATE_ROOMS) {
  const min = Number(prCfg?.NAME_MIN ?? 2);
  const max = Number(prCfg?.NAME_MAX ?? 40);
  const format = typeof prCfg?.NAME_FORMAT === 'string' && prCfg.NAME_FORMAT ? prCfg.NAME_FORMAT : '🔒 {name}';

  const rawText = typeof rawName === 'string' ? rawName : '';
  const initialClean = sanitizeTextInput(rawText);

  if (!initialClean) {
    return {
      ok: false,
      code: 'EMPTY',
      error: {
        tr: 'Oda adı boş bırakılamaz.',
        en: 'Room name cannot be empty.',
      },
    };
  }

  if (containsMention(initialClean)) {
    return {
      ok: false,
      code: 'MENTION_FORBIDDEN',
      error: {
        tr: 'Oda adında etiket (@everyone, @here veya kullanıcı/kanal etiketi) kullanılamaz.',
        en: 'Mentions are not allowed in the room name.',
      },
    };
  }

  if (containsDiscordInvite(initialClean)) {
    return {
      ok: false,
      code: 'INVITE_FORBIDDEN',
      error: {
        tr: 'Oda adında Discord davet bağlantısı kullanılamaz.',
        en: 'Discord invite links are not allowed in the room name.',
      },
    };
  }

  if (containsUrl(initialClean)) {
    return {
      ok: false,
      code: 'URL_FORBIDDEN',
      error: {
        tr: 'Oda adında web bağlantısı (URL) kullanılamaz.',
        en: 'Links (URLs) are not allowed in the room name.',
      },
    };
  }

  // @, # karakterlerini ve baştaki olası 🔒 simgelerini temizle (çift simge oluşmasın)
  const stripped = initialClean
    .replace(/[@#]+/g, '')
    .replace(/^(?:🔒\s*)+/u, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped || isMeaninglessInput(stripped)) {
    return {
      ok: false,
      code: 'MEANINGLESS',
      error: {
        tr: 'Lütfen geçerli ve anlamlı bir oda adı yazın.',
        en: 'Please enter a valid, meaningful room name.',
      },
    };
  }

  if (stripped.length < min || stripped.length > max) {
    return {
      ok: false,
      code: stripped.length < min ? 'TOO_SHORT' : 'TOO_LONG',
      error: {
        tr: `Oda adı ${min}-${max} karakter arasında olmalıdır (girilen: ${stripped.length}).`,
        en: `Room name must be between ${min} and ${max} characters (entered: ${stripped.length}).`,
      },
    };
  }

  if (profanityFilter.detectLocal(stripped)) {
    return {
      ok: false,
      code: 'PROFANITY',
      error: {
        tr: 'Oda adında uygunsuz ifade tespit edildi.',
        en: 'Inappropriate language was detected in the room name.',
      },
    };
  }

  const formattedChannelName = format.replace('{name}', stripped).slice(0, 100);
  return {
    ok: true,
    cleanName: stripped,
    channelName: formattedChannelName,
  };
}

/**
 * Bir üyenin Yetkili (STAFF_ROLE_ID) rolüne sahip olup olmadığını doğrular.
 */
function hasPrivateRoomStaffRole(member, prCfg = config.PRIVATE_ROOMS) {
  const roleId = prCfg?.STAFF_ROLE_ID;
  if (!roleId) return false;
  const cache = member?.roles?.cache;
  if (!cache || typeof cache.has !== 'function') return false;
  return Boolean(cache.has(String(roleId)));
}

/**
 * Üye veya kullanıcıdan etiketsiz düz ad çıkarır.
 */
function getPlainDisplayName(member, user, fallback = 'Üye') {
  const raw =
    member?.displayName ||
    user?.globalName ||
    user?.username ||
    member?.user?.username ||
    fallback;
  return neutralizeMentions(sanitizeTextInput(String(raw))) || fallback;
}

/**
 * Lobiye giren üye için komut kanalında gönderilecek iki dilli (TR + EN) açıklama metni ve butonları üretir.
 */
function buildLobbyPromptPayload({ userId, isStaff, prCfg = config.PRIVATE_ROOMS }) {
  const uid = String(userId);
  const deleteHourStr = `${String(Number(prCfg?.DELETE_HOUR ?? 3)).padStart(2, '0')}:00`;
  const ttlMin = Number(prCfg?.PROMPT_TTL_MIN ?? 10);

  const trText =
    `🔒 **Özel Oda Sistemi** — <@${uid}>, bekleme odasına katıldın!\n\n` +
    `**Nasıl çalışır?**\n` +
    `• 🛠️ **Oda Kur** *(yalnızca Yetkililer)*: Odanın adını yaz; bot bu kategoride 🔒 simgeli yeni bir ses odası açar ve sana o odanın tüm yetkilerini verir. Oda boşalsa bile silinmez; her gün **${deleteHourStr}**'te (Türkiye saati) otomatik silinir. Herkes odayı görür ama yalnızca senin onay verdiğin kişiler girebilir.\n` +
    `• 🚪 **Odaya Katıl**: Açık özel odalardan birini seç; oda sahibine onay isteği gider. Onaylanırsan o gün boyunca odaya girip çıkabilirsin. Reddedilirsen sana kısa bir bilgi mesajı gelir.\n\n` +
    `⚠️ Bir Yetkili, başka bir Yetkilinin odasına da istek göndermeden giremez.\n` +
    `⏳ Bu mesaj ${ttlMin} dakika sonra silinir. Butonları yalnızca mesajda etiketlenen kişi kullanabilir.`;

  const enText =
    `🔒 **Private Room System** — Welcome to the waiting room!\n` +
    `• 🛠️ **Create Room** *(Staff only)*: Enter a room name to create a locked 🔒 voice room in this category with full owner controls. Rooms stay open until auto-deleted daily at **${deleteHourStr}** (Turkey time).\n` +
    `• 🚪 **Join Room**: Pick an open private room to request access from its owner. Once approved, you can join freely all day. Even Staff members must request access to another Staff member's room.\n` +
    `⏳ Deletes in ${ttlMin} min • Only the mentioned member can use these buttons.`;

  const content = `${trText}\n\n${enText}`.slice(0, 2000);

  const buttons = [];
  if (isStaff) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`${BTN_MAKE_PREFIX}${uid}`)
        .setLabel('🛠️ Oda Kur / Create Room')
        .setStyle(ButtonStyle.Primary)
    );
  }
  buttons.push(
    new ButtonBuilder()
      .setCustomId(`${BTN_JOIN_PREFIX}${uid}`)
      .setLabel('🚪 Odaya Katıl / Join Room')
      .setStyle(isStaff ? ButtonStyle.Success : ButtonStyle.Primary)
  );

  return {
    content,
    components: [new ActionRowBuilder().addComponents(buttons)],
    allowedMentions: { parse: [], users: [uid] },
  };
}

/**
 * Oda kurma modalını (pr_name:<userId>) üretir (başlık <= 45 karakter).
 */
function buildCreateRoomModal(userId, lang = 'tr', prCfg = config.PRIVATE_ROOMS) {
  const isEn = lang === 'en';
  const min = Number(prCfg?.NAME_MIN ?? 2);
  const max = Number(prCfg?.NAME_MAX ?? 40);

  const modal = new ModalBuilder()
    .setCustomId(`${MODAL_NAME_PREFIX}${String(userId)}`)
    .setTitle((isEn ? 'Create Private Room' : 'Özel Oda Kur').slice(0, 45));

  const nameInput = new TextInputBuilder()
    .setCustomId('pr_room_name')
    .setLabel((isEn ? 'Room Name' : 'Oda adı').slice(0, 45))
    .setPlaceholder(
      (isEn ? 'e.g. Squad Chat, VIP Room (2-40 chars)' : 'Örn: Sohbet, Takım Odası (2-40 karakter)').slice(0, 100)
    )
    .setStyle(TextInputStyle.Short)
    .setMinLength(min)
    .setMaxLength(max)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder().addComponents(nameInput));
  return modal;
}

/**
 * Yeni özel oda için permissionOverwrites dizisini oluşturur.
 * Botun kendisinde olmayan sahip izinlerini ayırıp missingOwnerPerms listesinde döndürür.
 */
function buildRoomPermissionOverwrites({
  guild,
  ownerId,
  prCfg = config.PRIVATE_ROOMS,
  useFallbackOwnerPerms = false,
}) {
  const botMember = guild?.members?.me || null;
  const botId = botMember?.id || guild?.client?.user?.id || null;
  const staffRoleId = prCfg?.STAFF_ROLE_ID ? String(prCfg.STAFF_ROLE_ID) : null;
  const staffRoleExists = Boolean(staffRoleId && guild?.roles?.cache?.has?.(staffRoleId));

  // Botun sahip olduğu izinlere göre oda sahibine verebileceği izin alt kümesini belirle
  const botPerms = botMember?.permissions || null;
  const botHasAdmin = Boolean(botPerms?.has?.(PermissionFlagsBits.Administrator));
  const grantableOwnerBits = [];
  const missingOwnerPerms = [];

  if (useFallbackOwnerPerms) {
    grantableOwnerBits.push(...OWNER_FALLBACK_PERMISSIONS);
  } else {
    for (const perm of OWNER_CHANNEL_PERMISSIONS) {
      if (!botPerms || typeof botPerms.has !== 'function' || botHasAdmin || botPerms.has(perm.bit)) {
        grantableOwnerBits.push(perm.bit);
      } else {
        missingOwnerPerms.push(perm.key);
      }
    }
    if (grantableOwnerBits.length === 0) {
      grantableOwnerBits.push(...OWNER_FALLBACK_PERMISSIONS);
    }
  }

  const overwrites = [
    // @everyone: odayı görür ama bağlanamaz/konuşamaz/yayın açamaz
    {
      id: guild.id,
      type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: [
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.Speak,
        PermissionFlagsBits.Stream,
      ],
    },
  ];

  // Yetkili rolü: odayı görür ama istek göndermeden bağlanamaz
  if (staffRoleExists) {
    overwrites.push({
      id: staffRoleId,
      type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: [PermissionFlagsBits.Connect],
    });
  }

  // Botun kendi yönetim izinleri
  if (botId) {
    const botAllowBits = BOT_CHANNEL_PERMISSIONS.filter(
      (p) => !botPerms || typeof botPerms.has !== 'function' || botHasAdmin || botPerms.has(p.bit)
    ).map((p) => p.bit);
    if (botAllowBits.length > 0) {
      overwrites.push({
        id: botId,
        type: OverwriteType.Member,
        allow: botAllowBits,
      });
    }
  }

  // Oda sahibi (üye bazlı, MentionEveryone ve ManageWebhooks HARİÇ)
  overwrites.push({
    id: String(ownerId),
    type: OverwriteType.Member,
    allow: grantableOwnerBits,
  });

  return {
    overwrites,
    missingOwnerPerms,
  };
}

// =========================================================================
// 2. ÖZEL ODA ANA YÖNETİCİ SINIFI
// =========================================================================

class PrivateRoomManager {
  constructor(options = {}) {
    this.db = options.db || database;
    this.customConfig = options.config || null;
    this.now = options.nowFn || (() => Date.now());
    this._setTimeout = options.setTimeoutFn || setTimeout;
    this._clearTimeout = options.clearTimeoutFn || clearTimeout;
    this._setInterval = options.setIntervalFn || setInterval;
    this._clearInterval = options.clearIntervalFn || clearInterval;
    this.logger = options.logger || console;

    this.guild = null;
    this.client = null;

    // Açılış doğrulama yetenekleri
    this.capabilities = {
      lobbyOk: true,
      commandChannelOk: true,
      staffRoleOk: true,
      canCreateRooms: true,
      canManagePerms: true,
      canMoveMembers: true,
    };

    // Eşzamanlılık kilitleri ve hız sınırı haritaları (bellekte)
    this.creatingRoomUsers = new Set();     // Üye başına tek oda kurma kilidi
    this.processingRequests = new Set();    // İstek başına çift tıklama kilidi
    this.cleanupRunning = false;            // 03:00 temizliği tek-sefer kilidi
    this.lastPromptSentAt = new Map();      // Map<userId, number>
    this.requestCooldowns = new Map();      // Map<`${requesterId}:${channelId}`, number>
    this.warnedRoomsForCycle = new Set();   // Set<`${cycleDate}:${channelId}`>

    // Kanal oluşturma hız sınırı kuyruğu
    this._createQueue = [];
    this._createActive = false;
    this._lastCreateAt = 0;
    this._createDrainTimer = null;

    // Zamanlayıcılar
    this.promptTtlTimers = new Map();       // Map<userId, Timer>
    this.lobbyLeaveTimers = new Map();      // Map<userId, Timer>
    this.requestTtlTimers = new Map();      // Map<requestId, Timer>
    this.tempDeleteTimers = new Set();      // Set<Timer>
    this.dailyWarningTimer = null;
    this.dailyCleanupTimer = null;
    this.safetyInterval = null;
  }

  /**
   * Aktif PRIVATE_ROOMS yapılandırmasını döndürür (testlerde dinamik config değişimini destekler).
   */
  getConfig() {
    return this.customConfig || config.PRIVATE_ROOMS || {};
  }

  /**
   * Kanal oluşturma isteklerini sıraya koyan hafif hız sınırı kuyruğu.
   */
  _enqueueChannelCreate(taskFn) {
    return new Promise((resolve, reject) => {
      this._createQueue.push({ taskFn, resolve, reject });
      this._drainCreateQueue();
    });
  }

  _drainCreateQueue() {
    if (this._createActive || this._createQueue.length === 0) return;

    const gapMs = this.customConfig?.CREATE_QUEUE_GAP_MS ?? CREATE_QUEUE_GAP_MS;
    const now = this.now();
    const waitMs = gapMs > 0 ? Math.max(0, this._lastCreateAt + gapMs - now) : 0;

    if (waitMs > 0) {
      if (!this._createDrainTimer) {
        this._createDrainTimer = this._setTimeout(() => {
          this._createDrainTimer = null;
          this._drainCreateQueue();
        }, waitMs);
        this._createDrainTimer?.unref?.();
      }
      return;
    }

    const item = this._createQueue.shift();
    if (!item) return;

    this._createActive = true;
    this._lastCreateAt = this.now();

    Promise.resolve()
      .then(() => item.taskFn())
      .then((res) => item.resolve(res))
      .catch((err) => item.reject(err))
      .finally(() => {
        this._createActive = false;
        this._drainCreateQueue();
      });
  }

  /**
   * Açılışta lobi kanalı, komut kanalı, Yetkili rolü ve bot izinlerini doğrular.
   * Eksik kaynak veya izin varsa tek satır net uyarıyla loglar ve ilgili alt özelliği güvenle kapatır (bot çökmez).
   */
  validateConfigWithGuild(guild, { silent = false } = {}) {
    const prCfg = this.getConfig();
    const warnings = [];
    const caps = {
      lobbyOk: true,
      commandChannelOk: true,
      staffRoleOk: true,
      canCreateRooms: true,
      canManagePerms: true,
      canMoveMembers: true,
    };

    const warn = (msg) => {
      warnings.push(msg);
      if (!silent) this.logger.warn(msg);
    };

    if (!guild) {
      warn('[ÖZEL ODA UYARI] Sunucu önbellekte bulunamadı; Özel Oda sistemi pasif.');
      caps.lobbyOk = false;
      caps.commandChannelOk = false;
      caps.staffRoleOk = false;
      caps.canCreateRooms = false;
      this.capabilities = caps;
      return { ok: false, warnings, capabilities: caps };
    }

    const botMember = guild.members?.me || null;
    const botPerms = botMember?.permissions || null;

    // 1. Genel bot izinleri (Kanalları Yönet, Rolleri Yönet, Üyeleri Taşı)
    if (botPerms && typeof botPerms.has === 'function') {
      if (!botPerms.has(PermissionFlagsBits.ManageChannels)) {
        caps.canCreateRooms = false;
        warn('[ÖZEL ODA İZİN UYARI] Botun "Kanalları Yönet" (ManageChannels) izni eksik; özel oda kurma devre dışı bırakıldı.');
      }
      if (!botPerms.has(PermissionFlagsBits.ManageRoles)) {
        caps.canManagePerms = false;
        warn('[ÖZEL ODA İZİN UYARI] Botun "Rolleri Yönet" (ManageRoles) izni eksik; kanal izinleri tam uygulanamayabilir.');
      }
      if (!botPerms.has(PermissionFlagsBits.MoveMembers)) {
        caps.canMoveMembers = false;
        warn('[ÖZEL ODA İZİN UYARI] Botun "Üyeleri Taşı" (MoveMembers) izni eksik; otomatik odaya/lobiye taşıma devre dışı bırakıldı.');
      }
    }

    // 2. Lobi ses kanalı ve izinleri (Görüntüle + Bağlan)
    const lobbyId = prCfg.LOBBY_CHANNEL_ID ? String(prCfg.LOBBY_CHANNEL_ID) : null;
    const lobbyCh = lobbyId ? guild.channels?.cache?.get?.(lobbyId) || null : null;
    if (!lobbyCh || lobbyCh.type !== ChannelType.GuildVoice) {
      caps.lobbyOk = false;
      warn(`[ÖZEL ODA UYARI] Lobi ses kanalı (${lobbyId || 'tanımsız'}) sunucuda bulunamadı veya ses kanalı değil; lobi tetikleyicisi devre dışı.`);
    } else if (botMember && typeof lobbyCh.permissionsFor === 'function') {
      const p = lobbyCh.permissionsFor(botMember);
      if (p && typeof p.has === 'function') {
        const missing = [];
        if (!p.has(PermissionFlagsBits.ViewChannel)) missing.push('ViewChannel');
        if (!p.has(PermissionFlagsBits.Connect)) missing.push('Connect');
        if (missing.length > 0) {
          caps.lobbyOk = false;
          warn(`[ÖZEL ODA İZİN UYARI] Lobi ses kanalında (${lobbyId}) eksik bot izni: ${missing.join(', ')}.`);
        }
      }
    }

    // 3. Komut kanalı ve izinleri (Mesaj Gönder + Üyeleri Etiketle/Görüntüle + Embed Bağlantıları)
    const cmdId = prCfg.COMMAND_CHANNEL_ID ? String(prCfg.COMMAND_CHANNEL_ID) : null;
    const cmdCh = cmdId ? guild.channels?.cache?.get?.(cmdId) || null : null;
    if (!cmdCh || (typeof cmdCh.isTextBased === 'function' && !cmdCh.isTextBased())) {
      caps.commandChannelOk = false;
      warn(`[ÖZEL ODA UYARI] Komut kanalı (${cmdId || 'tanımsız'}) sunucuda bulunamadı; özel oda bildirimleri devre dışı.`);
    } else if (botMember && typeof cmdCh.permissionsFor === 'function') {
      const p = cmdCh.permissionsFor(botMember);
      if (p && typeof p.has === 'function') {
        const missing = [];
        if (!p.has(PermissionFlagsBits.ViewChannel)) missing.push('ViewChannel');
        if (!p.has(PermissionFlagsBits.SendMessages)) missing.push('SendMessages');
        if (!p.has(PermissionFlagsBits.EmbedLinks)) missing.push('EmbedLinks');
        if (missing.length > 0) {
          caps.commandChannelOk = false;
          warn(`[ÖZEL ODA İZİN UYARI] Komut kanalında (${cmdId}) eksik bot izni: ${missing.join(', ')}.`);
        }
      }
    }

    // 4. Yetkili rolü varlığı
    const staffRoleId = prCfg.STAFF_ROLE_ID ? String(prCfg.STAFF_ROLE_ID) : null;
    if (!staffRoleId || !guild.roles?.cache?.has?.(staffRoleId)) {
      caps.staffRoleOk = false;
      warn(`[ÖZEL ODA UYARI] Yetkili rolü (${staffRoleId || 'tanımsız'}) sunucuda bulunamadı; oda kurma yetki kontrolü çalışmayacak.`);
    }

    this.capabilities = caps;
    return { ok: warnings.length === 0, warnings, capabilities: caps };
  }

  /**
   * Bot açılışında Özel Oda sistemini başlatır:
   * - İzin/kanal/rol doğrulaması
   * - Sunucuda artık olmayan oda kayıtlarının temizlenmesi
   * - Bot 03:00'te kapalı kaldıysa eski odaların temizlenmesi
   * - Kalan istek/prompt zamanlayıcılarının ve günlük 02:50 / 03:00 zamanlayıcılarının kurulması
   */
  async initForGuild(guild, client = null) {
    this.guild = guild;
    this.client = client || guild?.client || null;

    const validation = this.validateConfigWithGuild(guild);
    if (!guild) {
      return { ok: false, validation };
    }

    const prCfg = this.getConfig();
    const now = this.now();

    // 1. Sunucuda artık bulunmayan (elle silinmiş) odaların kayıtlarını temizle ve isteklerini kapat
    const staleRoomIds = [];
    for (const room of this.db.getAllPrivateRooms()) {
      const ch = guild.channels?.cache?.get?.(room.channelId) || null;
      if (!ch) {
        staleRoomIds.push(room.channelId);
        await this._expirePendingRequestsForRoom(room.channelId, guild);
      }
    }
    if (staleRoomIds.length > 0) {
      this.db.clearPrivateRoomsBatch({ roomIds: staleRoomIds });
    }

    // 2. Bot 03:00'te kapalı kaldıysa: createdAt'i en son 03:00 sınırından ESKİ olan odaları temizle
    const deleteHour = Number(prCfg.DELETE_HOUR ?? 3);
    const tz = prCfg.TIMEZONE || 'Europe/Istanbul';
    const last0300Ms = getLastDailyDeleteBoundaryMs(now, deleteHour, tz);
    await this.runDailyCleanup(guild, { onlyBeforeMs: last0300Ms });

    // 3. Kalan bekleyen isteklerin TTL kontrolünü yap (dolanları kapat, kalanlara timer kur)
    const reqTtlMs = Math.max(1000, Number(prCfg.REQUEST_TTL_MIN ?? 15) * 60 * 1000);
    for (const req of this.db.getAllPrivateRoomRequests()) {
      if (req.status !== 'pending') continue;
      const roomExists = Boolean(this.db.getPrivateRoom(req.channelId) && guild.channels?.cache?.get?.(req.channelId));
      const elapsed = now - (Number(req.createdAt) || 0);
      if (!roomExists || elapsed >= reqTtlMs) {
        await this.expireRequest(req.id, guild);
      } else {
        this._scheduleRequestExpiry(req.id, reqTtlMs - elapsed, guild);
      }
    }

    // 4. Kalan lobi prompt mesajlarının TTL kontrolünü yap
    const promptTtlMs = Math.max(1000, Number(prCfg.PROMPT_TTL_MIN ?? 10) * 60 * 1000);
    const promptsMap = this.db.getPrivateRoomsData().prompts || {};
    for (const [uid, pr] of Object.entries(promptsMap)) {
      const elapsed = now - (Number(pr?.createdAt) || 0);
      if (elapsed >= promptTtlMs) {
        await this._deleteUserPrompt(uid, guild);
      } else {
        this._schedulePromptExpiry(uid, promptTtlMs - elapsed, guild);
      }
    }

    // 5. Günlük 02:50 uyarısı, 03:00 temizliği ve 60 sn güvenlik ağı zamanlayıcılarını kur
    this._scheduleDailyTimers(guild);

    return { ok: true, validation };
  }

  _scheduleDailyTimers(guild = this.guild) {
    this._clearDailyTimers();
    if (!guild) return;

    const prCfg = this.getConfig();
    const deleteHour = Number(prCfg.DELETE_HOUR ?? 3);
    const warnMin = Math.max(1, Number(prCfg.DELETE_WARNING_MIN ?? 10));
    const tz = prCfg.TIMEZONE || 'Europe/Istanbul';
    const now = this.now();

    const nextCleanupMs = getNextDailyDeleteBoundaryMs(now, deleteHour, tz);
    const nextWarnMs = nextCleanupMs - warnMin * 60 * 1000;

    // 02:50 uyarısı
    if (nextWarnMs > now) {
      this.dailyWarningTimer = this._setTimeout(() => {
        this.dailyWarningTimer = null;
        this.sendDailyCleanupWarnings(guild).catch(() => {});
      }, nextWarnMs - now);
      this.dailyWarningTimer?.unref?.();
    } else if (now >= nextWarnMs && now < nextCleanupMs) {
      // Zaten 02:50-03:00 aralığındaysak açık odalara uyarıyı şimdi gönder
      this.sendDailyCleanupWarnings(guild).catch(() => {});
    }

    // 03:00 temizliği
    this.dailyCleanupTimer = this._setTimeout(() => {
      this.dailyCleanupTimer = null;
      this.runDailyCleanup(guild)
        .catch(() => {})
        .finally(() => {
          if (this.guild === guild) {
            this._scheduleDailyTimers(guild);
          }
        });
    }, Math.max(1, nextCleanupMs - now));
    this.dailyCleanupTimer?.unref?.();

    // 60 sn güvenlik ağı kontrolü
    this.safetyInterval = this._setInterval(() => {
      this.runSafetyCheck(guild).catch(() => {});
    }, SAFETY_CHECK_INTERVAL_MS);
    this.safetyInterval?.unref?.();
  }

  _clearDailyTimers() {
    if (this.dailyWarningTimer) {
      this._clearTimeout(this.dailyWarningTimer);
      this.dailyWarningTimer = null;
    }
    if (this.dailyCleanupTimer) {
      this._clearTimeout(this.dailyCleanupTimer);
      this.dailyCleanupTimer = null;
    }
    if (this.safetyInterval) {
      this._clearInterval(this.safetyInterval);
      this.safetyInterval = null;
    }
  }

  /**
   * 60 saniyede bir çalışan güvenlik ağı: kaçırılan 02:50 uyarısını, 03:00 temizliğini
   * veya süresi dolmuş istek/prompt kayıtlarını yakalar.
   */
  async runSafetyCheck(guild = this.guild) {
    if (!guild) return;
    const prCfg = this.getConfig();
    const now = this.now();
    const deleteHour = Number(prCfg.DELETE_HOUR ?? 3);
    const warnMin = Math.max(1, Number(prCfg.DELETE_WARNING_MIN ?? 10));
    const tz = prCfg.TIMEZONE || 'Europe/Istanbul';

    // 1. Kaçırılmış 03:00 temizliği varsa çalıştır
    const last0300Ms = getLastDailyDeleteBoundaryMs(now, deleteHour, tz);
    const hasStaleRoom = this.db.getAllPrivateRooms().some((r) => (Number(r.createdAt) || 0) < last0300Ms);
    if (hasStaleRoom) {
      await this.runDailyCleanup(guild, { onlyBeforeMs: last0300Ms });
    }

    // 2. 02:50 - 03:00 penceresindeyse uyarı gönderilmemiş odaları uyar
    const next0300Ms = getNextDailyDeleteBoundaryMs(now, deleteHour, tz);
    const warnStartMs = next0300Ms - warnMin * 60 * 1000;
    if (now >= warnStartMs && now < next0300Ms) {
      await this.sendDailyCleanupWarnings(guild);
    }

    // 3. Süresi dolmuş bekleyen istekleri kapat
    const reqTtlMs = Math.max(1000, Number(prCfg.REQUEST_TTL_MIN ?? 15) * 60 * 1000);
    for (const req of this.db.getAllPrivateRoomRequests()) {
      if (req.status === 'pending' && now - (Number(req.createdAt) || 0) >= reqTtlMs) {
        await this.expireRequest(req.id, guild);
      }
    }

    // 4. Süresi dolmuş promptları sil
    const promptTtlMs = Math.max(1000, Number(prCfg.PROMPT_TTL_MIN ?? 10) * 60 * 1000);
    const promptsMap = this.db.getPrivateRoomsData().prompts || {};
    for (const [uid, pr] of Object.entries(promptsMap)) {
      if (now - (Number(pr?.createdAt) || 0) >= promptTtlMs) {
        await this._deleteUserPrompt(uid, guild);
      }
    }
  }

  // =========================================================================
  // 3. LOBİYE GİRİŞ / ÇIKIŞ VE KOMUT KANALI MESAJI (voiceStateUpdate)
  // =========================================================================

  handleVoiceStateUpdate(oldState, newState) {
    const member = newState?.member || oldState?.member;
    const userId = newState?.id || oldState?.id || member?.id;
    if (!userId || member?.user?.bot) return;

    const oldChannelId = oldState?.channelId ? String(oldState.channelId) : null;
    const newChannelId = newState?.channelId ? String(newState.channelId) : null;

    // Aynı kanaldaki mute/deafen/yayın/kamera değişimlerini KESİNLİKLE yoksay
    if (oldChannelId === newChannelId) return;

    const prCfg = this.getConfig();
    const lobbyId = prCfg.LOBBY_CHANNEL_ID ? String(prCfg.LOBBY_CHANNEL_ID) : null;
    if (!lobbyId) return;

    const uid = String(userId);
    const guild = newState?.guild || oldState?.guild || member?.guild || this.guild;

    // 1. Üye LOBİYE GİRDİ (başka kanaldan veya hiçbir kanaldan)
    if (newChannelId === lobbyId && oldChannelId !== lobbyId) {
      this._clearLobbyLeaveTimer(uid);
      this._onMemberJoinedLobby(guild, member || { id: uid }, uid).catch(() => {});
      return;
    }

    // 2. Üye LOBİDEN AYRILDI -> 60 sn tolerans; başka işlem yapmadıysa prompt mesajı silinir
    if (oldChannelId === lobbyId && newChannelId !== lobbyId) {
      if (this.db.getPrivateRoomPrompt(uid)) {
        this._clearLobbyLeaveTimer(uid);
        const timer = this._setTimeout(() => {
          this.lobbyLeaveTimers.delete(uid);
          // 60 sn sonra hâlâ lobide değilse ve aktif prompt hâlâ duruyorsa sil
          const liveCh =
            guild?.members?.cache?.get?.(uid)?.voice?.channelId ||
            guild?.voiceStates?.cache?.get?.(uid)?.channelId ||
            null;
          if (String(liveCh || '') !== lobbyId && this.db.getPrivateRoomPrompt(uid)) {
            this._deleteUserPrompt(uid, guild).catch(() => {});
          }
        }, LOBBY_LEAVE_GRACE_MS);
        timer?.unref?.();
        this.lobbyLeaveTimers.set(uid, timer);
      }
    }
  }

  async _onMemberJoinedLobby(guild, member, uid) {
    if (!guild || !this.capabilities.lobbyOk || !this.capabilities.commandChannelOk) return;
    const prCfg = this.getConfig();
    const cmdChannelId = prCfg.COMMAND_CHANNEL_ID ? String(prCfg.COMMAND_CHANNEL_ID) : null;
    const cmdChannel = cmdChannelId ? guild.channels?.cache?.get?.(cmdChannelId) || null : null;
    if (!cmdChannel || typeof cmdChannel.send !== 'function') return;

    const now = this.now();
    const cooldownMs = Math.max(0, Number(prCfg.PROMPT_COOLDOWN_SEC ?? 30) * 1000);
    const existingPrompt = this.db.getPrivateRoomPrompt(uid);
    const lastSentAt = Math.max(this.lastPromptSentAt.get(uid) || 0, existingPrompt?.createdAt || 0);

    // PROMPT_COOLDOWN_SEC içinde tekrar girişte yeni mesaj atma, mevcut mesajı koru
    if (existingPrompt && cooldownMs > 0 && now - lastSentAt < cooldownMs) {
      return;
    }

    // Zaten eski bir prompt duruyorsa (cooldown geçmiş) tek mesaj kuralı gereği önce eskisini sil
    if (existingPrompt) {
      await this._deleteUserPrompt(uid, guild);
    }

    const isStaff = hasPrivateRoomStaffRole(member, prCfg);
    const payload = buildLobbyPromptPayload({ userId: uid, isStaff, prCfg });

    let sentMsg;
    try {
      sentMsg = await cmdChannel.send(payload);
    } catch {
      return;
    }

    this.lastPromptSentAt.set(uid, now);
    this.db.setPrivateRoomPrompt(uid, { messageId: sentMsg.id, createdAt: now });

    const ttlMs = Math.max(1000, Number(prCfg.PROMPT_TTL_MIN ?? 10) * 60 * 1000);
    this._schedulePromptExpiry(uid, ttlMs, guild);
  }

  _schedulePromptExpiry(userId, delayMs, guild = this.guild) {
    const uid = String(userId);
    this._clearPromptTtlTimer(uid);
    const timer = this._setTimeout(() => {
      this.promptTtlTimers.delete(uid);
      this._deleteUserPrompt(uid, guild).catch(() => {});
    }, Math.max(10, delayMs));
    timer?.unref?.();
    this.promptTtlTimers.set(uid, timer);
  }

  _clearPromptTtlTimer(userId) {
    const uid = String(userId);
    const t = this.promptTtlTimers.get(uid);
    if (t) {
      this._clearTimeout(t);
      this.promptTtlTimers.delete(uid);
    }
  }

  _clearLobbyLeaveTimer(userId) {
    const uid = String(userId);
    const t = this.lobbyLeaveTimers.get(uid);
    if (t) {
      this._clearTimeout(t);
      this.lobbyLeaveTimers.delete(uid);
    }
  }

  async _fetchCommandChannelMessage(guild, messageId) {
    if (!guild || !messageId) return null;
    const prCfg = this.getConfig();
    const cmdId = prCfg.COMMAND_CHANNEL_ID ? String(prCfg.COMMAND_CHANNEL_ID) : null;
    const cmdCh = cmdId ? guild.channels?.cache?.get?.(cmdId) || null : null;
    if (!cmdCh || !cmdCh.messages) return null;
    const cached = cmdCh.messages.cache?.get?.(String(messageId)) || null;
    if (cached) return cached;
    if (typeof cmdCh.messages.fetch === 'function') {
      return cmdCh.messages.fetch(String(messageId)).catch(() => null);
    }
    return null;
  }

  async _deleteUserPrompt(userId, guild = this.guild) {
    const uid = String(userId);
    this._clearPromptTtlTimer(uid);
    this._clearLobbyLeaveTimer(uid);
    const prompt = this.db.getPrivateRoomPrompt(uid);
    if (!prompt) return;
    this.db.removePrivateRoomPrompt(uid);
    const msg = await this._fetchCommandChannelMessage(guild, prompt.messageId);
    if (msg && typeof msg.delete === 'function') {
      await msg.delete().catch(() => {});
    }
  }

  _scheduleTempMessageDelete(message, delayMs = INFO_MESSAGE_TTL_MS) {
    if (!message || typeof message.delete !== 'function') return;
    const timer = this._setTimeout(() => {
      this.tempDeleteTimers.delete(timer);
      message.delete().catch(() => {});
    }, Math.max(10, delayMs));
    timer?.unref?.();
    this.tempDeleteTimers.add(timer);
  }

  // =========================================================================
  // 4. ETKİLEŞİM YÖNLENDİRME (BUTTON, SELECT MENU, MODAL SUBMIT)
  // =========================================================================

  /**
   * Bir interaction customId'sinin Özel Oda sistemine ait olup olmadığını kontrol eder.
   */
  isPrivateRoomCustomId(customId) {
    const cid = String(customId || '');
    return (
      cid.startsWith(BTN_MAKE_PREFIX) ||
      cid.startsWith(BTN_JOIN_PREFIX) ||
      cid.startsWith(MODAL_NAME_PREFIX) ||
      cid.startsWith(SELECT_PICK_PREFIX) ||
      cid.startsWith(BTN_OK_PREFIX) ||
      cid.startsWith(BTN_NO_PREFIX)
    );
  }

  async handleButton(interaction) {
    const cid = String(interaction.customId || '');
    if (cid.startsWith(BTN_MAKE_PREFIX)) {
      return this._handleMakeRoomButton(interaction, cid.slice(BTN_MAKE_PREFIX.length));
    }
    if (cid.startsWith(BTN_JOIN_PREFIX)) {
      return this._handleJoinRoomButton(interaction, cid.slice(BTN_JOIN_PREFIX.length));
    }
    if (cid.startsWith(BTN_OK_PREFIX)) {
      return this._handleRequestDecisionButton(interaction, cid.slice(BTN_OK_PREFIX.length), true);
    }
    if (cid.startsWith(BTN_NO_PREFIX)) {
      return this._handleRequestDecisionButton(interaction, cid.slice(BTN_NO_PREFIX.length), false);
    }
    return null;
  }

  async handleModalSubmit(interaction) {
    const cid = String(interaction.customId || '');
    if (cid.startsWith(MODAL_NAME_PREFIX)) {
      return this._handleCreateRoomModalSubmit(interaction, cid.slice(MODAL_NAME_PREFIX.length));
    }
    return null;
  }

  async handleSelectMenu(interaction) {
    const cid = String(interaction.customId || '');
    if (cid.startsWith(SELECT_PICK_PREFIX)) {
      return this._handleJoinRoomSelect(interaction, cid.slice(SELECT_PICK_PREFIX.length));
    }
    return null;
  }

  /**
   * Sunucuda hâlâ var olan geçerli özel odaları döndürür; silinmiş kanalların kayıtlarını temizler.
   */
  _getLiveRoomsAndPruneStale(guild) {
    const all = this.db.getAllPrivateRooms();
    const live = [];
    const staleIds = [];
    for (const room of all) {
      if (guild?.channels?.cache?.get?.(room.channelId)) {
        live.push(room);
      } else {
        staleIds.push(room.channelId);
      }
    }
    if (staleIds.length > 0) {
      this.db.clearPrivateRoomsBatch({ roomIds: staleIds });
    }
    return live;
  }

  /**
   * Komut mesajı (prompt) düğmesinin veritabanında hâlâ geçerli bir prompt kaydına ait olup olmadığını kontrol eder.
   */
  _isPromptMessageValid(userId, interaction) {
    const prompt = this.db.getPrivateRoomPrompt(userId);
    if (!prompt) return false;
    if (interaction?.message?.id && String(prompt.messageId) !== String(interaction.message.id)) {
      return false;
    }
    const prCfg = this.getConfig();
    const ttlMs = Math.max(1000, Number(prCfg.PROMPT_TTL_MIN ?? 10) * 60 * 1000);
    if (this.now() - (Number(prompt.createdAt) || 0) >= ttlMs) {
      return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // 4A. ODA KUR (pr_make:<userId> -> pr_name:<userId>)
  // -------------------------------------------------------------------------

  async _handleMakeRoomButton(interaction, targetUserId) {
    const lang = resolveLang(interaction);
    const isEn = lang === 'en';
    const actorId = String(interaction.user.id);

    if (actorId !== String(targetUserId)) {
      return interaction.reply({
        content: isEn ? '❌ This button is not for you.' : '❌ Bu buton sana ait değil.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (!this._isPromptMessageValid(actorId, interaction)) {
      return interaction.reply({
        content: isEn ? '⚠️ This message has expired.' : '⚠️ Bu mesaj eskidi.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const prCfg = this.getConfig();
    if (!hasPrivateRoomStaffRole(interaction.member, prCfg)) {
      return interaction.reply({
        content: isEn
          ? '❌ Only Staff members can create private rooms.'
          : '❌ Özel oda yalnızca Yetkililer tarafından kurulabilir.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (!this.capabilities.canCreateRooms) {
      return interaction.reply({
        content: isEn
          ? '⚠️ Private room creation is currently unavailable because the bot lacks Manage Channels permission.'
          : '⚠️ Botun "Kanalları Yönet" izni eksik olduğu için şu an özel oda kurulamıyor.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (this.creatingRoomUsers.has(actorId)) {
      return interaction.reply({
        content: isEn
          ? '⏳ Your private room is already being created, please wait.'
          : '⏳ Özel odan şu an oluşturuluyor, lütfen bekle.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const liveRooms = this._getLiveRoomsAndPruneStale(interaction.guild);
    const maxPerOwner = Math.max(1, Number(prCfg.MAX_ROOMS_PER_OWNER ?? 1));
    const ownedRooms = liveRooms.filter((r) => String(r.ownerId) === actorId);
    if (ownedRooms.length >= maxPerOwner) {
      return interaction.reply({
        content: isEn
          ? `⚠️ You already have a private room: <#${ownedRooms[0].channelId}>`
          : `⚠️ Zaten bir odan var: <#${ownedRooms[0].channelId}>`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const maxRooms = Math.max(1, Number(prCfg.MAX_ROOMS ?? 15));
    if (liveRooms.length >= maxRooms) {
      return interaction.reply({
        content: isEn
          ? `⚠️ Maximum open private rooms limit (${maxRooms}) has been reached.`
          : `⚠️ Şu an maksimum açık özel oda sınırına (${maxRooms}) ulaşıldı.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const modal = buildCreateRoomModal(actorId, lang, prCfg);
    return interaction.showModal(modal);
  }

  async _handleCreateRoomModalSubmit(interaction, targetUserId) {
    const lang = resolveLang(interaction);
    const isEn = lang === 'en';
    const actorId = String(interaction.user.id);
    const prCfg = this.getConfig();

    if (actorId !== String(targetUserId)) {
      return interaction.reply({
        content: isEn ? '❌ This form is not for you.' : '❌ Bu form sana ait değil.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // Yetkili rolünü modal gönderiminde TEKRAR doğrula (modal açıkken rol alınmış olabilir)
    if (!hasPrivateRoomStaffRole(interaction.member, prCfg)) {
      return interaction.reply({
        content: isEn
          ? '❌ Only Staff members can create private rooms.'
          : '❌ Özel oda yalnızca Yetkililer tarafından kurulabilir.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // Üye başına tek oda kurma kilidi (çift tıklama koruması; deferReply'den ÖNCE eşzamanlı kilit al)
    if (this.creatingRoomUsers.has(actorId)) {
      return interaction.reply({
        content: isEn
          ? '⏳ Your private room is already being created, please wait.'
          : '⏳ Özel odan şu an oluşturuluyor, lütfen bekle.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    this.creatingRoomUsers.add(actorId);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const guild = interaction.guild;
      const liveRooms = this._getLiveRoomsAndPruneStale(guild);
      const maxPerOwner = Math.max(1, Number(prCfg.MAX_ROOMS_PER_OWNER ?? 1));
      const ownedRooms = liveRooms.filter((r) => String(r.ownerId) === actorId);
      if (ownedRooms.length >= maxPerOwner) {
        return interaction.editReply({
          content: isEn
            ? `⚠️ You already have a private room: <#${ownedRooms[0].channelId}>`
            : `⚠️ Zaten bir odan var: <#${ownedRooms[0].channelId}>`,
          allowedMentions: { parse: [] },
        });
      }

      const maxRooms = Math.max(1, Number(prCfg.MAX_ROOMS ?? 15));
      if (liveRooms.length >= maxRooms) {
        return interaction.editReply({
          content: isEn
            ? `⚠️ Maximum open private rooms limit (${maxRooms}) has been reached.`
            : `⚠️ Şu an maksimum açık özel oda sınırına (${maxRooms}) ulaşıldı.`,
          allowedMentions: { parse: [] },
        });
      }

      let rawRoomName = '';
      try {
        rawRoomName = interaction.fields.getTextInputValue('pr_room_name') || '';
      } catch {
        rawRoomName = '';
      }

      const nameCheck = sanitizeAndValidateRoomName(rawRoomName, prCfg);
      if (!nameCheck.ok) {
        return interaction.editReply({
          content: `❌ ${isEn ? nameCheck.error.en : nameCheck.error.tr}`,
          allowedMentions: { parse: [] },
        });
      }

      // Lobi kanalının kategorisini bul (kategoriye senkronize ETME, permissionOverwrites açıkça verilir)
      const lobbyId = prCfg.LOBBY_CHANNEL_ID ? String(prCfg.LOBBY_CHANNEL_ID) : null;
      const lobbyChannel = lobbyId ? guild.channels?.cache?.get?.(lobbyId) || null : null;
      const parentId = lobbyChannel?.parentId || null;

      let { overwrites, missingOwnerPerms } = buildRoomPermissionOverwrites({
        guild,
        ownerId: actorId,
        prCfg,
        useFallbackOwnerPerms: false,
      });

      let createdChannel = null;
      let usedFallbackPerms = false;

      try {
        createdChannel = await this._enqueueChannelCreate(async () => {
          try {
            return await guild.channels.create({
              name: nameCheck.channelName,
              type: ChannelType.GuildVoice,
              parent: parentId,
              permissionOverwrites: overwrites,
              reason: `Özel Oda oluşturuldu (Sahip: ${interaction.user.tag || actorId})`,
            });
          } catch (createErr) {
            const code = createErr?.code || createErr?.status;
            // Botun kendisinde olmayan bir izin nedeniyle 50013 aldıysa güvenli alt küme ile bir kez daha dene
            if (code === 50013) {
              usedFallbackPerms = true;
              const fallback = buildRoomPermissionOverwrites({
                guild,
                ownerId: actorId,
                prCfg,
                useFallbackOwnerPerms: true,
              });
              missingOwnerPerms = OWNER_CHANNEL_PERMISSIONS.filter(
                (p) => !OWNER_FALLBACK_PERMISSIONS.includes(p.bit)
              ).map((p) => p.key);
              return await guild.channels.create({
                name: nameCheck.channelName,
                type: ChannelType.GuildVoice,
                parent: parentId,
                permissionOverwrites: fallback.overwrites,
                reason: `Özel Oda oluşturuldu - temel izin alt kümesi (Sahip: ${interaction.user.tag || actorId})`,
              });
            }
            throw createErr;
          }
        });
      } catch (err) {
        const msg = String(err?.message || '');
        const code = err?.code || err?.status;
        const isCategoryFull =
          code === 30013 ||
          (code === 50035 && /maximum number of channels|category|50/i.test(msg)) ||
          /maximum number of channels|category.*full|50 channels/i.test(msg);

        if (isCategoryFull) {
          return interaction.editReply({
            content: isEn
              ? '❌ This category (or server) has reached Discord\'s maximum channel limit (50 per category). Please free up space and try again.'
              : '❌ Bu kategori (veya sunucu) Discord\'un maksimum kanal sınırına (kategori başına 50) ulaştı. Lütfen yer açıp tekrar deneyin.',
            allowedMentions: { parse: [] },
          });
        }

        this.logger.warn(`[ÖZEL ODA KURMA HATASI] (${code || 'ERR'}): ${msg}`);
        return interaction.editReply({
          content: isEn
            ? `❌ Could not create the private room (${msg || 'unknown error'}).`
            : `❌ Özel oda oluşturulamadı (${msg || 'bilinmeyen hata'}).`,
          allowedMentions: { parse: [] },
        });
      }

      if (missingOwnerPerms.length > 0) {
        this.logger.warn(
          `[ÖZEL ODA İZİN NOTU] Bot kendisinde bulunmayan şu sahip izinlerini veremedi (${usedFallbackPerms ? '50013 yedeği' : 'ön denetim'}): ${missingOwnerPerms.join(', ')}`
        );
      }

      // 1. Veritabanına atomik kaydet
      const now = this.now();
      this.db.setPrivateRoom(createdChannel.id, {
        channelId: createdChannel.id,
        ownerId: actorId,
        name: nameCheck.cleanName,
        createdAt: now,
        approved: [],
      });

      // 2. Komut kanalındaki prompt mesajını "✅ Oda kuruldu: <#kanal>" yap ve butonları kaldır
      const prompt = this.db.getPrivateRoomPrompt(actorId);
      this._clearPromptTtlTimer(actorId);
      this._clearLobbyLeaveTimer(actorId);
      if (prompt) {
        this.db.removePrivateRoomPrompt(actorId);
        const promptMsg = await this._fetchCommandChannelMessage(guild, prompt.messageId);
        if (promptMsg && typeof promptMsg.edit === 'function') {
          await promptMsg
            .edit({
              content: isEn
                ? `✅ Room created: <#${createdChannel.id}>`
                : `✅ Oda kuruldu: <#${createdChannel.id}>`,
              components: [],
              allowedMentions: { parse: [] },
            })
            .catch(() => {});
          this._scheduleTempMessageDelete(promptMsg, INFO_MESSAGE_TTL_MS);
        }
      }

      // 3. Sahip lobideyse MOVE_OWNER_ON_CREATE ile yeni odaya taşı (hata olursa sessizce atla)
      if (prCfg.MOVE_OWNER_ON_CREATE !== false && this.capabilities.canMoveMembers) {
        const ownerMember = interaction.member || guild.members?.cache?.get?.(actorId) || null;
        const ownerVoiceCh =
          ownerMember?.voice?.channelId || guild.voiceStates?.cache?.get?.(actorId)?.channelId || null;
        if (lobbyId && String(ownerVoiceCh || '') === lobbyId && typeof ownerMember?.voice?.setChannel === 'function') {
          await ownerMember.voice
            .setChannel(createdChannel.id, 'Özel oda kuruldu: sahip yeni odaya taşındı')
            .catch(() => {});
        }
      }

      // 4. Yetkiliye ephemeral onay (eksik bot izni varsa net not düş)
      const missingNote =
        missingOwnerPerms.length > 0
          ? isEn
            ? `\n⚠️ *Some owner permissions could not be granted because the bot lacks them: \`${missingOwnerPerms.join(', ')}\`*`
            : `\n⚠️ *Botun kendisinde bulunmadığı için şu sahip izinleri verilemedi: \`${missingOwnerPerms.join(', ')}\`*`
          : '';

      return interaction.editReply({
        content: isEn
          ? `✅ Private room created: <#${createdChannel.id}>${missingNote}`
          : `✅ Özel odan kuruldu: <#${createdChannel.id}>${missingNote}`,
        allowedMentions: { parse: [] },
      });
    } finally {
      this.creatingRoomUsers.delete(actorId);
    }
  }

  // -------------------------------------------------------------------------
  // 4B. ODAYA KATIL (pr_join:<userId> -> pr_pick:<userId> -> pr_ok / pr_no)
  // -------------------------------------------------------------------------

  async _handleJoinRoomButton(interaction, targetUserId) {
    const lang = resolveLang(interaction);
    const isEn = lang === 'en';
    const actorId = String(interaction.user.id);

    if (actorId !== String(targetUserId)) {
      return interaction.reply({
        content: isEn ? '❌ This button is not for you.' : '❌ Bu buton sana ait değil.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (!this._isPromptMessageValid(actorId, interaction)) {
      return interaction.reply({
        content: isEn ? '⚠️ This message has expired.' : '⚠️ Bu mesaj eskidi.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const guild = interaction.guild;
    const liveRooms = this._getLiveRoomsAndPruneStale(guild);

    // Sahibi olduğu veya zaten onaylı erişimi olduğu odaları listeden çıkar (en çok 25)
    const joinableRooms = liveRooms
      .filter((room) => {
        if (String(room.ownerId) === actorId) return false;
        if (Array.isArray(room.approved) && room.approved.includes(actorId)) return false;
        return true;
      })
      .slice(0, 25);

    if (joinableRooms.length === 0) {
      return interaction.reply({
        content: isEn
          ? 'ℹ️ There are currently no open private rooms.'
          : 'ℹ️ Şu an açık özel oda yok.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const options = joinableRooms.map((room) => {
      const ch = guild.channels?.cache?.get?.(room.channelId);
      const ownerMember = guild.members?.cache?.get?.(room.ownerId) || null;
      const ownerName = getPlainDisplayName(ownerMember, ownerMember?.user || null, room.ownerId);
      const label = (ch?.name || room.name || room.channelId).slice(0, 100);
      const desc = (isEn ? `Owner: ${ownerName}` : `Sahibi: ${ownerName}`).slice(0, 100);
      return new StringSelectMenuOptionBuilder()
        .setLabel(label)
        .setDescription(desc)
        .setValue(String(room.channelId));
    });

    const selectMenu = new StringSelectMenuBuilder()
      .setCustomId(`${SELECT_PICK_PREFIX}${actorId}`)
      .setPlaceholder(isEn ? 'Select a private room to request access...' : 'Erişim istemek için özel oda seç...')
      .addOptions(options);

    return interaction.reply({
      content: isEn
        ? '🚪 Select the private room you want to join:'
        : '🚪 Katılmak istediğin özel odayı seç:',
      components: [new ActionRowBuilder().addComponents(selectMenu)],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  async _handleJoinRoomSelect(interaction, targetUserId) {
    const lang = resolveLang(interaction);
    const isEn = lang === 'en';
    const actorId = String(interaction.user.id);
    const prCfg = this.getConfig();

    if (actorId !== String(targetUserId)) {
      return interaction.reply({
        content: isEn ? '❌ This menu is not for you.' : '❌ Bu menü sana ait değil.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const channelId = String(interaction.values?.[0] || '');
    const guild = interaction.guild;
    const room = this.db.getPrivateRoom(channelId);
    const roomChannel = channelId ? guild.channels?.cache?.get?.(channelId) || null : null;

    if (!room || !roomChannel) {
      if (room) this.db.removePrivateRoom(channelId);
      return interaction.reply({
        content: isEn ? '⚠️ This private room no longer exists.' : '⚠️ Bu özel oda artık mevcut değil.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (String(room.ownerId) === actorId) {
      return interaction.reply({
        content: isEn ? 'ℹ️ You are already the owner of this room.' : 'ℹ️ Bu odanın sahibi zaten sensin.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (Array.isArray(room.approved) && room.approved.includes(actorId)) {
      return interaction.reply({
        content: isEn
          ? `ℹ️ You already have access to <#${channelId}>.`
          : `ℹ️ <#${channelId}> odasına zaten erişimin var.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // Sahip sunucuda ve odada mı kontrol et (sunucuda/odada yoksa istek oluşturulmaz)
    let ownerMember = guild.members?.cache?.get?.(room.ownerId) || null;
    if (!ownerMember && typeof guild.members?.fetch === 'function') {
      ownerMember = await guild.members.fetch(room.ownerId).catch(() => null);
    }
    const ownerVoiceChannelId =
      ownerMember?.voice?.channelId || guild.voiceStates?.cache?.get?.(room.ownerId)?.channelId || null;

    if (!ownerMember || String(ownerVoiceChannelId || '') !== channelId) {
      return interaction.reply({
        content: isEn
          ? '⚠️ The room owner is not currently in this room, so a request cannot be sent.'
          : '⚠️ Oda sahibi şu an sunucuda/odada olmadığı için erişim isteği gönderilemedi.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // Aynı kişi + aynı oda için bekleyen istek kontrolü
    const now = this.now();
    const reqTtlMs = Math.max(1000, Number(prCfg.REQUEST_TTL_MIN ?? 15) * 60 * 1000);
    const existingPending = this.db.getAllPrivateRoomRequests().find(
      (r) =>
        r.status === 'pending' &&
        String(r.requesterId) === actorId &&
        String(r.channelId) === channelId &&
        now - (Number(r.createdAt) || 0) < reqTtlMs
    );
    if (existingPending) {
      return interaction.reply({
        content: isEn
          ? `⏳ You already have a pending access request for <#${channelId}>.`
          : `⏳ <#${channelId}> odası için zaten bekleyen bir erişim isteğin var.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // İstek bekleme süresi (REQUEST_COOLDOWN_SEC) kontrolü
    const cooldownKey = `${actorId}:${channelId}`;
    const cooldownMs = Math.max(0, Number(prCfg.REQUEST_COOLDOWN_SEC ?? 60) * 1000);
    const lastReqAt = this.requestCooldowns.get(cooldownKey) || 0;
    if (cooldownMs > 0 && lastReqAt > 0 && now - lastReqAt < cooldownMs) {
      const remSec = Math.max(1, Math.ceil((cooldownMs - (now - lastReqAt)) / 1000));
      return interaction.reply({
        content: isEn
          ? `⏳ Please wait ${remSec}s before sending another request to this room.`
          : `⏳ Bu odaya tekrar istek göndermek için ${remSec} sn bekle.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const cmdId = prCfg.COMMAND_CHANNEL_ID ? String(prCfg.COMMAND_CHANNEL_ID) : null;
    const cmdChannel = cmdId ? guild.channels?.cache?.get?.(cmdId) || null : null;
    if (!cmdChannel || typeof cmdChannel.send !== 'function') {
      return interaction.reply({
        content: isEn
          ? '⚠️ Command channel is currently unavailable.'
          : '⚠️ Komut kanalı şu an kullanılamıyor.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const requestId = `r${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const requesterName = escapeEmbedText(
      getPlainDisplayName(interaction.member, interaction.user, actorId),
      64
    );

    const requestContent =
      `🔔 <@${room.ownerId}> — **${requesterName}** katılımcı <#${channelId}> özel odana erişim istiyor.\n` +
      `🔔 **${requesterName}** is requesting access to your private room <#${channelId}>.`;

    const decisionRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`${BTN_OK_PREFIX}${requestId}`)
        .setLabel('✅ Onayla / Approve')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`${BTN_NO_PREFIX}${requestId}`)
        .setLabel('❌ Reddet / Reject')
        .setStyle(ButtonStyle.Danger)
    );

    let sentReqMsg;
    try {
      sentReqMsg = await cmdChannel.send({
        content: requestContent,
        components: [decisionRow],
        allowedMentions: { parse: [], users: [String(room.ownerId)] },
      });
    } catch {
      return interaction.reply({
        content: isEn
          ? '❌ Could not send your request to the command channel.'
          : '❌ İsteğin komut kanalına gönderilemedi.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    this.requestCooldowns.set(cooldownKey, now);
    this.db.setPrivateRoomRequest(requestId, {
      id: requestId,
      channelId,
      requesterId: actorId,
      ownerId: room.ownerId,
      createdAt: now,
      messageId: sentReqMsg.id,
      status: 'pending',
    });

    this._scheduleRequestExpiry(requestId, reqTtlMs, guild);

    // Kullanıcı lobi prompt'u üzerinden işlemini tamamladı -> lobi prompt mesajını temizle
    await this._deleteUserPrompt(actorId, guild);

    return interaction.reply({
      content: isEn
        ? `✅ Your access request for <#${channelId}> has been sent to the room owner.`
        : `✅ <#${channelId}> odası için erişim isteğin oda sahibine gönderildi.`,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  async _handleRequestDecisionButton(interaction, requestId, approve) {
    const lang = resolveLang(interaction);
    const isEn = lang === 'en';
    const actorId = String(interaction.user.id);
    const prCfg = this.getConfig();

    const req = this.db.getPrivateRoomRequest(requestId);
    if (!req) {
      return interaction.reply({
        content: isEn ? '⚠️ This message has expired.' : '⚠️ Bu mesaj eskidi.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // Yalnızca oda sahibi onaylayabilir veya reddedebilir
    if (actorId !== String(req.ownerId)) {
      return interaction.reply({
        content: isEn
          ? '❌ Only the room owner can respond to this request.'
          : '❌ Bu isteği yalnızca oda sahibi yanıtlayabilir.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (req.status !== 'pending') {
      return interaction.reply({
        content: isEn
          ? '⚠️ This request has already been handled or expired.'
          : '⚠️ Bu istek zaten yanıtlanmış veya süresi dolmuş.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const reqTtlMs = Math.max(1000, Number(prCfg.REQUEST_TTL_MIN ?? 15) * 60 * 1000);
    if (this.now() - (Number(req.createdAt) || 0) >= reqTtlMs) {
      await this.expireRequest(requestId, interaction.guild);
      return interaction.reply({
        content: isEn ? '⌛ This request has expired.' : '⌛ Bu isteğin süresi doldu.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (this.processingRequests.has(requestId)) {
      return interaction.reply({
        content: isEn ? '⏳ Processing this request...' : '⏳ Bu istek işleniyor...',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    this.processingRequests.add(requestId);
    try {
      const guild = interaction.guild;
      const room = this.db.getPrivateRoom(req.channelId);
      const roomChannel = guild.channels?.cache?.get?.(req.channelId) || null;

      if (!room || !roomChannel) {
        await this.expireRequest(requestId, guild);
        return interaction.reply({
          content: isEn ? '⚠️ This private room no longer exists.' : '⚠️ Bu özel oda artık mevcut değil.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      }

      this._clearRequestTtlTimer(requestId);
      const cmdId = prCfg.COMMAND_CHANNEL_ID ? String(prCfg.COMMAND_CHANNEL_ID) : null;
      const cmdChannel = cmdId ? guild.channels?.cache?.get?.(cmdId) || null : null;

      if (approve) {
        // 1. İstek gönderene kanalda üye bazlı gün boyu izin ver
        try {
          if (roomChannel.permissionOverwrites && typeof roomChannel.permissionOverwrites.edit === 'function') {
            await roomChannel.permissionOverwrites.edit(
              String(req.requesterId),
              APPROVED_MEMBER_PERMISSIONS,
              { reason: `Özel oda erişimi onaylandı (Sahip: ${actorId})` }
            );
          }
        } catch (permErr) {
          this.logger.warn(`[ÖZEL ODA ONAY İZİN HATASI] (${req.channelId}): ${permErr?.message}`);
          return interaction.reply({
            content: isEn
              ? '❌ Could not grant channel permissions to the requester (check bot permissions).'
              : '❌ İstek gönderene kanal izni verilemedi (bot izinlerini kontrol edin).',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
        }

        // 2. DB'ye approved olarak ekle ve isteği approved işaretle
        this.db.addPrivateRoomApproved(req.channelId, req.requesterId, { immediate: false });
        this.db.updatePrivateRoomRequestStatus(requestId, 'approved', { immediate: true });

        // 3. İstek mesajını "✅ Onaylandı" olarak güncelle ve 2 dk sonra sil
        await interaction.update({
          content: `✅ Onaylandı / Approved — <#${req.channelId}>`,
          components: [],
          allowedMentions: { parse: [] },
        });
        this._scheduleTempMessageDelete(interaction.message, INFO_MESSAGE_TTL_MS);

        // 4. İstek gönderene komut kanalında kısa etiketli bilgi mesajı (2 dk sonra silinir)
        if (cmdChannel && typeof cmdChannel.send === 'function') {
          const infoMsg = await cmdChannel
            .send({
              content:
                `✅ <@${req.requesterId}>, <#${req.channelId}> odasına erişimin onaylandı.\n` +
                `✅ Your access to <#${req.channelId}> has been approved.`,
              allowedMentions: { parse: [], users: [String(req.requesterId)] },
            })
            .catch(() => null);
          this._scheduleTempMessageDelete(infoMsg, INFO_MESSAGE_TTL_MS);
        }

        // 5. İstek gönderen lobideyse MOVE_ON_APPROVE ile odaya taşı
        if (prCfg.MOVE_ON_APPROVE !== false && this.capabilities.canMoveMembers) {
          const lobbyId = prCfg.LOBBY_CHANNEL_ID ? String(prCfg.LOBBY_CHANNEL_ID) : null;
          const requesterMember =
            guild.members?.cache?.get?.(req.requesterId) ||
            (typeof guild.members?.fetch === 'function'
              ? await guild.members.fetch(req.requesterId).catch(() => null)
              : null);
          const reqVoiceCh =
            requesterMember?.voice?.channelId ||
            guild.voiceStates?.cache?.get?.(req.requesterId)?.channelId ||
            null;
          if (
            lobbyId &&
            String(reqVoiceCh || '') === lobbyId &&
            typeof requesterMember?.voice?.setChannel === 'function'
          ) {
            await requesterMember.voice
              .setChannel(req.channelId, 'Özel oda erişimi onaylandı: üye odaya taşındı')
              .catch(() => {});
          }
        }
        return;
      }

      // RET akışı
      this.db.updatePrivateRoomRequestStatus(requestId, 'rejected', { immediate: true });
      await interaction.update({
        content: `❌ Reddedildi / Rejected — <#${req.channelId}>`,
        components: [],
        allowedMentions: { parse: [] },
      });
      this._scheduleTempMessageDelete(interaction.message, INFO_MESSAGE_TTL_MS);

      if (cmdChannel && typeof cmdChannel.send === 'function') {
        const rejectInfoMsg = await cmdChannel
          .send({
            content:
              `❌ <@${req.requesterId}>, <#${req.channelId}> odasına isteğin reddedildi.\n` +
              `❌ Your request to join <#${req.channelId}> was rejected.`,
            allowedMentions: { parse: [], users: [String(req.requesterId)] },
          })
          .catch(() => null);
        this._scheduleTempMessageDelete(rejectInfoMsg, INFO_MESSAGE_TTL_MS);
      }
    } finally {
      this.processingRequests.delete(requestId);
    }
  }

  _scheduleRequestExpiry(requestId, delayMs, guild = this.guild) {
    const rid = String(requestId);
    this._clearRequestTtlTimer(rid);
    const timer = this._setTimeout(() => {
      this.requestTtlTimers.delete(rid);
      this.expireRequest(rid, guild).catch(() => {});
    }, Math.max(10, delayMs));
    timer?.unref?.();
    this.requestTtlTimers.set(rid, timer);
  }

  _clearRequestTtlTimer(requestId) {
    const rid = String(requestId);
    const t = this.requestTtlTimers.get(rid);
    if (t) {
      this._clearTimeout(t);
      this.requestTtlTimers.delete(rid);
    }
  }

  async expireRequest(requestId, guild = this.guild) {
    const rid = String(requestId);
    this._clearRequestTtlTimer(rid);
    const req = this.db.getPrivateRoomRequest(rid);
    if (!req || req.status !== 'pending') return false;

    this.db.updatePrivateRoomRequestStatus(rid, 'expired', { immediate: true });

    if (req.messageId && guild) {
      const msg = await this._fetchCommandChannelMessage(guild, req.messageId);
      if (msg && typeof msg.edit === 'function') {
        await msg
          .edit({
            content: '⌛ Süresi doldu / Expired',
            components: [],
            allowedMentions: { parse: [] },
          })
          .catch(() => {});
        this._scheduleTempMessageDelete(msg, INFO_MESSAGE_TTL_MS);
      }
    }
    return true;
  }

  async _expirePendingRequestsForRoom(channelId, guild = this.guild) {
    const cid = String(channelId);
    const pending = this.db
      .getAllPrivateRoomRequests()
      .filter((r) => r.status === 'pending' && String(r.channelId) === cid);
    for (const req of pending) {
      await this.expireRequest(req.id, guild);
    }
  }

  // =========================================================================
  // 5. GÜNLÜK 03:00 TEMİZLİĞİ, 02:50 UYARISI, SAHİP AYRILMA VE ELLE SİLME
  // =========================================================================

  /**
   * 03:00'ten DELETE_WARNING_MIN (10 dk) önce her açık özel odanın kendi metin sohbetine kısa uyarı gönderir.
   * Komut kanalına mesaj ATMAZ.
   */
  async sendDailyCleanupWarnings(guild = this.guild) {
    if (!guild) return { warnedCount: 0 };
    const prCfg = this.getConfig();
    const deleteHour = Number(prCfg.DELETE_HOUR ?? 3);
    const tz = prCfg.TIMEZONE || 'Europe/Istanbul';
    const hourStr = `${String(deleteHour).padStart(2, '0')}:00`;
    const cycleDay = activityConfig.getDateStringInTimeZone(
      getNextDailyDeleteBoundaryMs(this.now(), deleteHour, tz),
      tz
    );

    let warnedCount = 0;
    for (const room of this.db.getAllPrivateRooms()) {
      const warnKey = `${cycleDay}:${room.channelId}`;
      if (this.warnedRoomsForCycle.has(warnKey)) continue;

      const channel = guild.channels?.cache?.get?.(room.channelId) || null;
      if (!channel || typeof channel.send !== 'function') continue;

      this.warnedRoomsForCycle.add(warnKey);
      try {
        await channel.send({
          content:
            `⏳ Bu oda ${hourStr}'te silinecek.\n` +
            `⏳ This room will be deleted at ${hourStr} (Turkey time).`,
          allowedMentions: { parse: [] },
        });
        warnedCount += 1;
      } catch {
        // Ses kanalı sohbetine yazma izni yoksa sessizce geç
      }
    }
    return { warnedCount };
  }

  /**
   * Günlük 03:00 (veya açılıştaki eksik temizlik) rutini:
   * - İdempotent ve kilitlidir.
   * - Odadaki üyeleri silmeden önce lobiye taşımayı dener.
   * - Oda kanalını siler, bekleyen istekleri "⌛ Süresi doldu" yapar, DB kayıtlarını temizler.
   */
  async runDailyCleanup(guild = this.guild, { onlyBeforeMs = null } = {}) {
    if (!guild) return { ran: false, deletedRooms: 0 };
    if (this.cleanupRunning) return { ran: false, alreadyRunning: true, deletedRooms: 0 };

    this.cleanupRunning = true;
    let deletedRooms = 0;

    try {
      const prCfg = this.getConfig();
      const lobbyId = prCfg.LOBBY_CHANNEL_ID ? String(prCfg.LOBBY_CHANNEL_ID) : null;
      const lobbyExists = Boolean(lobbyId && guild.channels?.cache?.has?.(lobbyId));

      const allRooms = this.db.getAllPrivateRooms();
      const targetRooms =
        typeof onlyBeforeMs === 'number'
          ? allRooms.filter((r) => (Number(r.createdAt) || 0) < onlyBeforeMs)
          : allRooms;

      const roomIdsToClear = [];

      for (const room of targetRooms) {
        const channel = guild.channels?.cache?.get?.(room.channelId) || null;

        // Silmeden önce odadaki üyeleri lobiye taşı (hata olursa kanalla birlikte bağlantıları kopar)
        if (channel && channel.members && lobbyExists && this.capabilities.canMoveMembers) {
          for (const member of Array.from(channel.members.values())) {
            if (member && typeof member.voice?.setChannel === 'function') {
              await member.voice
                .setChannel(lobbyId, 'Günlük 03:00 özel oda temizliği: lobiye taşındı')
                .catch(() => {});
            }
          }
        }

        if (channel && typeof channel.delete === 'function') {
          await channel.delete('Günlük 03:00 özel oda temizliği').catch(() => {});
        }

        await this._expirePendingRequestsForRoom(room.channelId, guild);
        roomIdsToClear.push(room.channelId);
        deletedRooms += 1;
      }

      // Silinen odalara ait tüm istekleri ve kapanmış eski istekleri temizle
      const targetRoomSet = new Set(roomIdsToClear);
      const requestIdsToClear = this.db
        .getAllPrivateRoomRequests()
        .filter((r) => targetRoomSet.has(String(r.channelId)) || (onlyBeforeMs === null && r.status !== 'pending'))
        .map((r) => r.id);

      for (const rid of requestIdsToClear) {
        this._clearRequestTtlTimer(rid);
      }

      this.db.clearPrivateRoomsBatch({
        roomIds: roomIdsToClear,
        requestIds: requestIdsToClear,
      });

      return { ran: true, deletedRooms };
    } finally {
      this.cleanupRunning = false;
    }
  }

  /**
   * Oda sahibi sunucudan ayrıldığında sahip olduğu özel odaları hemen siler;
   * ayrılan üyenin bekleyen prompt ve isteklerini de temizler.
   */
  async handleMemberRemove(member) {
    const uid = String(member?.id || member?.user?.id || '');
    if (!uid) return { deletedRooms: 0 };
    const guild = member?.guild || this.guild;
    const prCfg = this.getConfig();
    const lobbyId = prCfg.LOBBY_CHANNEL_ID ? String(prCfg.LOBBY_CHANNEL_ID) : null;
    const lobbyExists = Boolean(lobbyId && guild?.channels?.cache?.has?.(lobbyId));

    // 1. Ayrılan üyenin prompt mesajını temizle
    await this._deleteUserPrompt(uid, guild);

    // 2. Ayrılan üyenin kendi gönderdiği bekleyen istekleri kapat
    for (const req of this.db.getAllPrivateRoomRequests()) {
      if (req.status === 'pending' && String(req.requesterId) === uid) {
        await this.expireRequest(req.id, guild);
      }
    }

    // 3. Sahip olduğu özel odaları hemen sil
    const owned = this.db.getPrivateRoomsByOwner(uid);
    let deletedRooms = 0;
    const roomIds = [];

    for (const room of owned) {
      const channel = guild?.channels?.cache?.get?.(room.channelId) || null;
      if (channel && channel.members && lobbyExists && this.capabilities.canMoveMembers) {
        for (const m of Array.from(channel.members.values())) {
          if (m && String(m.id) !== uid && typeof m.voice?.setChannel === 'function') {
            await m.voice.setChannel(lobbyId, 'Özel oda sahibi sunucudan ayrıldı').catch(() => {});
          }
        }
      }
      if (channel && typeof channel.delete === 'function') {
        await channel.delete('Özel oda sahibi sunucudan ayrıldı').catch(() => {});
      }
      await this._expirePendingRequestsForRoom(room.channelId, guild);
      roomIds.push(room.channelId);
      deletedRooms += 1;
    }

    if (roomIds.length > 0) {
      const rmSet = new Set(roomIds);
      const reqIds = this.db
        .getAllPrivateRoomRequests()
        .filter((r) => rmSet.has(String(r.channelId)))
        .map((r) => r.id);
      this.db.clearPrivateRoomsBatch({ roomIds, requestIds: reqIds });
    }

    return { deletedRooms };
  }

  /**
   * Bir özel oda kanalı elle silindiğinde (channelDelete) kaydı ve bekleyen isteklerini hemen temizler.
   */
  async handleChannelDelete(channel) {
    const channelId = channel?.id ? String(channel.id) : null;
    if (!channelId || !this.db.isPrivateRoomChannel(channelId)) return false;

    const guild = channel?.guild || this.guild;
    await this._expirePendingRequestsForRoom(channelId, guild);

    const reqIds = this.db
      .getAllPrivateRoomRequests()
      .filter((r) => String(r.channelId) === channelId)
      .map((r) => r.id);

    this.db.clearPrivateRoomsBatch({ roomIds: [channelId], requestIds: reqIds });
    return true;
  }

  /**
   * Zarif kapanışta (SIGTERM / SIGINT) tüm zamanlayıcıları temizler ve kirli veriyi kaydeder.
   */
  shutdown() {
    this._clearDailyTimers();
    if (this._createDrainTimer) {
      this._clearTimeout(this._createDrainTimer);
      this._createDrainTimer = null;
    }
    for (const t of this.promptTtlTimers.values()) this._clearTimeout(t);
    this.promptTtlTimers.clear();
    for (const t of this.lobbyLeaveTimers.values()) this._clearTimeout(t);
    this.lobbyLeaveTimers.clear();
    for (const t of this.requestTtlTimers.values()) this._clearTimeout(t);
    this.requestTtlTimers.clear();
    for (const t of this.tempDeleteTimers) this._clearTimeout(t);
    this.tempDeleteTimers.clear();
    this.creatingRoomUsers.clear();
    this.processingRequests.clear();
    this.db.flushDirty();
  }
}

const defaultManager = new PrivateRoomManager();
defaultManager.PrivateRoomManager = PrivateRoomManager;
defaultManager.OWNER_CHANNEL_PERMISSIONS = OWNER_CHANNEL_PERMISSIONS;
defaultManager.OWNER_FALLBACK_PERMISSIONS = OWNER_FALLBACK_PERMISSIONS;
defaultManager.APPROVED_MEMBER_PERMISSIONS = APPROVED_MEMBER_PERMISSIONS;
defaultManager.BTN_MAKE_PREFIX = BTN_MAKE_PREFIX;
defaultManager.BTN_JOIN_PREFIX = BTN_JOIN_PREFIX;
defaultManager.MODAL_NAME_PREFIX = MODAL_NAME_PREFIX;
defaultManager.SELECT_PICK_PREFIX = SELECT_PICK_PREFIX;
defaultManager.BTN_OK_PREFIX = BTN_OK_PREFIX;
defaultManager.BTN_NO_PREFIX = BTN_NO_PREFIX;
defaultManager.getLastDailyDeleteBoundaryMs = getLastDailyDeleteBoundaryMs;
defaultManager.getNextDailyDeleteBoundaryMs = getNextDailyDeleteBoundaryMs;
defaultManager.sanitizeAndValidateRoomName = sanitizeAndValidateRoomName;
defaultManager.hasPrivateRoomStaffRole = hasPrivateRoomStaffRole;
defaultManager.buildLobbyPromptPayload = buildLobbyPromptPayload;
defaultManager.buildCreateRoomModal = buildCreateRoomModal;
defaultManager.buildRoomPermissionOverwrites = buildRoomPermissionOverwrites;

module.exports = defaultManager;
