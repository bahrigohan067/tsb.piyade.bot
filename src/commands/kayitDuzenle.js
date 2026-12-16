/**
 * Yalnızca Developer Rolüne Özel /kayıt-düzenle (/edit-registration) Komutu
 *
 * - Seçilen kayıtlı üyenin mevcut kayıt bilgilerini (Ad/Takma ad + en fazla 4 oyun) ön dolu modal ile açar.
 * - Developer düzenlemeyi gönderdiğinde girdi doğrulaması, gerekirse Roblox doğrulaması/çakışma kontrolü,
 *   fark (diff) hesabı, atomik veritabanı güncellemesi, sunucu takma adı güncellemesi,
 *   rol kuyruğu üzerinden oyun rolü ekleme/alma ve önbellek temizliği yapılır.
 * - Komutun kullanıldığı kanala en çok 2 satırlık kısa mor bilgi kartı (ephemeral DEĞİL, etiketsiz) gider.
 * - Detaylı değişiklik raporu yönetim sunucusundaki STAFF_CHANNELS.AUDIT_LOG kanalına
 *   etiketsiz mor embed olarak gönderilir. Hedef üyeye DM ATILMAZ.
 */

const {
  SlashCommandBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  MessageFlags,
} = require('discord.js');

const config = require('../../config');
const gamesConfig = require('../../games.config');
const database = require('../utils/database');
const robloxService = require('../services/roblox');
const activityTracker = require('../utils/activityTracker');
const directoryRoutes = require('../api/routes/directory');
const statsRoutes = require('../api/routes/stats');
const {
  formatApprovedNickname,
  isMemberOperationLocked,
  acquireMemberOperationLock,
  releaseMemberOperationLock,
} = require('../services/registrationService');
const { resolveLang } = require('../utils/i18n');
const {
  sanitizeTextInput,
  validateDisplayName,
  validateGameUsername,
  sanitizeInlineCode,
  escapeEmbedText,
  neutralizeMentions,
} = require('../utils/inputSanitizer');
const { channelUrl, getMainGuild, userHasAnyMainRole } = require('../utils/crossGuild');
const { resolveAuditLogChannel, resolveManagementAlertMentions } = require('../api/utils/auditLogger');

/**
 * K1: Yönetim sunucusundan tetiklenen /kayıt-düzenle akışlarında ANA sunucuyu çözümler.
 */
function resolveMainGuildForEdit(interaction) {
  const cachedMain = interaction?.client?.guilds?.cache
    ? getMainGuild(interaction.client, config.GUILD_ID)
    : null;
  if (cachedMain) return cachedMain;
  if (interaction?.guild && String(interaction.guild.id) === String(config.GUILD_ID)) {
    return interaction.guild;
  }
  return null;
}

// Modal ve "Tekrar dene" önekleri / sınırları
const MODAL_ID_PREFIX = 'ke_form:';
const RETRY_BTN_PREFIX = 'ke_retry:';
const EDIT_RETRY_DRAFT_TTL_MS = 10 * 60 * 1000; // 10 dakika
const MAX_MODAL_GAMES = 4; // Discord Modal max 5 alan = 1 Ad + en çok 4 Oyun
const MAX_EMBED_FIELD_LEN = 1024;
const MAX_EMBED_TOTAL_LEN = 6000;

// Hata sonrası "Tekrar dene" için girilen modal verileri (anahtar: `${developerId}:${targetId}`)
const editRetryDraftCache = new Map();
const EDIT_LOG_WARN_INTERVAL_MS = 60 * 60 * 1000;
let lastMissingEditLogWarnAt = 0;

/**
 * Kullanıcının YALNIZCA Developer rolüne (config.ROLES.DEVELOPER) sahip olup olmadığını doğrular.
 * Kurucu, Yönetmenlik, Community Official, Yetkili veya Administrator izni tek başına yeterli değildir.
 */
function hasDeveloperRole(member) {
  const devRoleId = config.ROLES?.DEVELOPER;
  if (!devRoleId) return false;
  const roleCache = member?.roles?.cache;
  if (!roleCache || typeof roleCache.has !== 'function') return false;
  return Boolean(roleCache.has(devRoleId));
}

/**
 * K2: /kayıt-düzenle ve buton/modal akışlarında Developer rolünü ANA sunucudan doğrular.
 */
async function hasMainDeveloperRole(interaction) {
  const devRoleId = config.ROLES?.DEVELOPER;
  if (!devRoleId) return false;
  const clientObj = interaction?.client || interaction?.guild?.client || null;
  if (clientObj?.guilds?.cache) {
    const uid = interaction?.user?.id || interaction?.member?.id;
    if (!uid) return false;
    return userHasAnyMainRole(clientObj, config.GUILD_ID, uid, [devRoleId]);
  }
  if (interaction?.guild && String(interaction.guild.id) === String(config.MANAGEMENT_GUILD_ID)) {
    return false;
  }
  return hasDeveloperRole(interaction?.member);
}

/**
 * Tekrar dene taslak anahtarı üretir (geliştirici + hedef üye).
 */
function makeDraftKey(developerId, targetId) {
  return `${String(developerId)}:${String(targetId)}`;
}

/**
 * Hata sonrası "Tekrar dene" düğmesi için girilen alanları 10 dk bellekte saklar.
 */
function saveEditRetryDraft(developerId, targetId, draft, now = Date.now()) {
  if (!developerId || !targetId) return;
  editRetryDraftCache.set(makeDraftKey(developerId, targetId), {
    name: typeof draft?.name === 'string' ? draft.name : '',
    games: draft?.games && typeof draft.games === 'object' ? { ...draft.games } : {},
    expiresAt: now + EDIT_RETRY_DRAFT_TTL_MS,
  });
}

/**
 * Süresi dolmamışsa düzenleme tekrar dene taslağını döndürür; dolmuşsa silip null döner.
 */
function getEditRetryDraft(developerId, targetId, now = Date.now()) {
  if (!developerId || !targetId) return null;
  const key = makeDraftKey(developerId, targetId);
  const entry = editRetryDraftCache.get(key);
  if (!entry) return null;
  if (now > entry.expiresAt) {
    editRetryDraftCache.delete(key);
    return null;
  }
  return entry;
}

/**
 * Belirli geliştirici+hedef için düzenleme taslağını temizler.
 */
function clearEditRetryDraft(developerId, targetId) {
  if (!developerId || !targetId) return;
  editRetryDraftCache.delete(makeDraftKey(developerId, targetId));
}

/**
 * Testler için tüm düzenleme taslaklarını temizler.
 */
function clearAllEditRetryDrafts() {
  editRetryDraftCache.clear();
}

/**
 * Bir metni maksimum karakter sınırına göre güvenli kısaltır.
 */
function truncateText(text, maxLen) {
  const str = String(text || '');
  if (str.length <= maxLen) return str;
  if (maxLen <= 1) return str.slice(0, maxLen);
  return `${str.slice(0, maxLen - 1)}…`;
}

/**
 * Embed alan değerini 1024 karakter sınırına sığdırır.
 */
function clampFieldValue(text, max = MAX_EMBED_FIELD_LEN) {
  const str = String(text || '-');
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * Embed'in toplam karakter uzunluğunu hesaplar (başlık + açıklama + alt bilgi + tüm alanlar).
 */
function computeEmbedTotalLength(embed) {
  const json = typeof embed?.toJSON === 'function' ? embed.toJSON() : embed;
  let total =
    String(json?.title || '').length +
    String(json?.description || '').length +
    String(json?.footer?.text || '').length +
    String(json?.author?.name || '').length;
  for (const field of json?.fields || []) {
    total += String(field?.name || '').length + String(field?.value || '').length;
  }
  return total;
}

/**
 * Embed alanlarını <= 1024 ve toplam karakter sayısını <= 6000 sınırına zorlar.
 */
function enforceAuditEmbedLimits(embed) {
  const fields = embed?.data?.fields;
  if (!Array.isArray(fields)) return embed;

  // 1. Her alanı tek tek <= 1024 sınırına kısalt
  for (const field of fields) {
    if (typeof field.name === 'string' && field.name.length > 256) {
      field.name = truncateText(field.name, 256);
    }
    if (typeof field.value === 'string' && field.value.length > MAX_EMBED_FIELD_LEN) {
      field.value = clampFieldValue(field.value, MAX_EMBED_FIELD_LEN);
    }
  }

  // 2. Toplam uzunluk 6000'i aşıyorsa en uzun alanları kademeli olarak kısalt
  let guard = 0;
  while (computeEmbedTotalLength(embed) > MAX_EMBED_TOTAL_LEN && guard < 30) {
    guard += 1;
    const excess = computeEmbedTotalLength(embed) - MAX_EMBED_TOTAL_LEN;
    let longestField = null;
    for (const field of fields) {
      if (
        typeof field.value === 'string' &&
        field.value.length > 32 &&
        (!longestField || field.value.length > longestField.value.length)
      ) {
        longestField = field;
      }
    }
    if (!longestField) break;
    const targetLen = Math.max(32, longestField.value.length - excess - 8);
    longestField.value = clampFieldValue(longestField.value, targetLen);
  }

  return embed;
}

/**
 * Modal başlığını 45 karakter sınırında üretir ("Kayıt Düzenle • " + kısaltılmış görünen ad).
 */
function buildModalTitle(targetMember, targetUser, lang = 'tr') {
  const prefix = lang === 'en' ? 'Edit Reg • ' : 'Kayıt Düzenle • ';
  const rawDisplay =
    sanitizeTextInput(
      targetMember?.displayName ||
        targetUser?.globalName ||
        targetUser?.username ||
        targetMember?.user?.username ||
        ''
    ) || 'Üye';
  const safeDisplay = neutralizeMentions(rawDisplay);
  const maxNameLen = Math.max(1, 45 - prefix.length);
  return `${prefix}${truncateText(safeDisplay, maxNameLen)}`.slice(0, 45);
}

/**
 * Düzenleme modalı için ön dolu Ad / Takma ad değerini çözer.
 * Sıra: reg.displayName -> reg.realName -> sunucu takma adının " | " öncesi -> görünen ad / kullanıcı adı.
 */
function resolvePrefillName(registration, targetMember, targetUser = null) {
  const fromDisplay = sanitizeTextInput(registration?.displayName || '');
  if (fromDisplay) return fromDisplay.slice(0, 32);

  const fromReal = sanitizeTextInput(registration?.realName || '');
  if (fromReal) return fromReal.slice(0, 32);

  const rawNick = sanitizeTextInput(targetMember?.nickname || '');
  if (rawNick) {
    const beforePipe = rawNick.split(' | ')[0].trim();
    if (beforePipe) return beforePipe.slice(0, 32);
  }

  const fromDisplayFallback = sanitizeTextInput(
    targetMember?.displayName ||
      targetUser?.globalName ||
      targetUser?.username ||
      targetMember?.user?.username ||
      ''
  );
  return fromDisplayFallback.slice(0, 32);
}

/**
 * Eski/yeni formatlı kayıttan oyunlara göre mevcut kullanıcı adları haritasını çıkarır.
 * (Eski kayıtlarda games[] yoksa robloxUsername'den Roblox için okur.)
 */
function extractExistingGamesMap(registration) {
  const normalized = database.normalizeRegistrationForRead(registration);
  const map = new Map();
  if (!normalized || !Array.isArray(normalized.games)) return map;
  for (const g of normalized.games) {
    if (!g || !g.id || !g.username) continue;
    const gid = String(g.id).trim().toLowerCase();
    map.set(gid, g);
  }
  return map;
}

/**
 * Modalda gösterilecek ilk 4 etkin oyunu döndürür; 4'ten fazla etkin oyun varsa konsola uyarı yazar.
 */
function getModalGamesWithWarning(cfg = gamesConfig) {
  const allEnabled = typeof cfg.getAllEnabledGames === 'function' ? cfg.getAllEnabledGames() : cfg.getEnabledGames();
  if (allEnabled.length > MAX_MODAL_GAMES) {
    console.warn(
      `[KAYIT DÜZENLE UYARI] games.config.js içinde ${allEnabled.length} aktif oyun var; ` +
        `Discord modal sınırı (5 alan = 1 Ad + ${MAX_MODAL_GAMES} Oyun) nedeniyle yalnızca ilk ${MAX_MODAL_GAMES} oyun gösteriliyor.`
    );
  }
  return allEnabled.slice(0, MAX_MODAL_GAMES);
}

/**
 * Hedef üyenin mevcut kayıt bilgilerini (veya tekrar dene taslağını) ön dolu olarak modal halinde üretir.
 * Toplam en fazla 5 Short alan: 1 Ad/Takma ad + games.config.js sırasıyla en fazla 4 oyun.
 */
function buildEditRegistrationModal({
  targetId,
  targetMember = null,
  targetUser = null,
  registration = null,
  lang = 'tr',
  draft = null,
  cfg = gamesConfig,
}) {
  const isEn = lang === 'en';
  const modal = new ModalBuilder()
    .setCustomId(`${MODAL_ID_PREFIX}${String(targetId)}`)
    .setTitle(buildModalTitle(targetMember, targetUser, lang));

  // 1. Alan: Ad / Takma ad (zorunlu, 2-32)
  const nameLabel = truncateText(isEn ? 'Name / Nickname' : 'Ad / Takma ad', 45);
  const nameInput = new TextInputBuilder()
    .setCustomId('ke_name')
    .setLabel(nameLabel)
    .setPlaceholder(
      truncateText(
        isEn ? 'Member display name or nickname (2-32 chars)' : 'Üyenin adı veya takma adı (2-32 karakter)',
        100
      )
    )
    .setStyle(TextInputStyle.Short)
    .setMinLength(2)
    .setMaxLength(32)
    .setRequired(true);

  const initialNameRaw =
    draft && typeof draft.name === 'string'
      ? draft.name
      : resolvePrefillName(registration, targetMember, targetUser);
  const initialName = String(initialNameRaw || '').trim().slice(0, 32);
  if (initialName.length >= 2) {
    nameInput.setValue(initialName);
  }

  const rows = [new ActionRowBuilder().addComponents(nameInput)];

  // 2-5. Alanlar: games.config.js sırasıyla ilk 4 etkin oyun (zorunlu DEĞİL; boş = oyun kaldırılır)
  const modalGames = getModalGamesWithWarning(cfg);
  const existingGamesMap = extractExistingGamesMap(registration);

  for (const game of modalGames) {
    const isRoblox = game.verifier === 'roblox';
    const minLen = game.validate?.min ?? (isRoblox ? 3 : 2);
    const maxLen = game.validate?.max ?? (isRoblox ? 100 : 32);
    const gameName = gamesConfig.getGameLabel(game, lang);
    const label = truncateText(
      isEn ? `${gameName} username` : `${gameName} kullanıcı adı`,
      45
    );
    const placeholder = truncateText(
      game.usernamePlaceholder?.[lang] || game.usernamePlaceholder?.tr || '',
      100
    );

    const gameInput = new TextInputBuilder()
      .setCustomId(`ke_${game.id}`)
      .setLabel(label)
      .setStyle(TextInputStyle.Short)
      .setMinLength(minLen)
      .setMaxLength(maxLen)
      .setRequired(false);

    if (placeholder) {
      gameInput.setPlaceholder(placeholder);
    }

    const hasDraftVal =
      draft && draft.games && Object.prototype.hasOwnProperty.call(draft.games, game.id);
    const rawVal = hasDraftVal
      ? draft.games[game.id]
      : existingGamesMap.get(game.id)?.username || '';

    const trimmedVal = String(rawVal || '').trim().slice(0, maxLen);
    if (trimmedVal.length >= minLen) {
      gameInput.setValue(trimmedVal);
    }

    rows.push(new ActionRowBuilder().addComponents(gameInput));
  }

  modal.addComponents(rows);
  return modal;
}

/**
 * Hata sonrası "Tekrar dene" düğmesini içeren ephemeral yanıt yükünü oluşturur.
 */
function buildEditRetryErrorPayload({ targetId, message, lang = 'tr', includeRetry = true }) {
  const isEn = lang === 'en';
  const components = [];
  if (includeRetry && targetId) {
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${RETRY_BTN_PREFIX}${String(targetId)}`)
          .setLabel(isEn ? '🔁 Try Again' : '🔁 Tekrar dene')
          .setStyle(ButtonStyle.Primary)
      )
    );
  }
  return {
    content: message,
    components,
    allowedMentions: { parse: [] },
  };
}

/**
 * Girilen Roblox değerinin mevcut kayıtlı Roblox hesabıyla aynı olup olmadığını
 * normalize ederek (profil linki ID'si, saf ID veya @'sız küçük harfli kullanıcı adı) karşılaştırır.
 */
function isRobloxInputUnchanged(cleanedInput, oldRobloxEntry, existingReg) {
  const oldUsername = oldRobloxEntry?.username || existingReg?.robloxUsername || null;
  const oldId = oldRobloxEntry?.robloxId || existingReg?.robloxId || null;
  if (!oldUsername && !oldId) return false;

  const raw = String(cleanedInput || '').trim();
  if (!raw) return false;

  // 1. Profil linkinden ID çıkar
  const linkMatch = raw.match(/roblox\.com\/users\/(\d+)/i);
  if (linkMatch) {
    return Boolean(oldId && String(oldId) === String(linkMatch[1]));
  }

  // 2. Saf sayısal Roblox ID
  if (/^\d+$/.test(raw)) {
    return Boolean(oldId && String(oldId) === raw);
  }

  // 3. Kullanıcı adı (@ ve büyük/küçük harf duyarsız)
  const normInput = raw.replace(/^@/, '').trim().toLowerCase();
  const normOld = String(oldUsername || '').replace(/^@/, '').trim().toLowerCase();
  return Boolean(normOld && normInput === normOld);
}

/**
 * Eski kayıt ile yeni kayıt arasındaki farkı (diff) hesaplar.
 * - Ad değişikliği
 * - Her oyun için: added | changed | removed | unchanged
 * - Yeni sunucu takma adı (formatApprovedNickname, 32 karakter sınırı)
 * - Eklenecek / alınacak kayıt oyun rolleri (eklenen oyun -> rol ekle, kaldırılan oyun -> rol al)
 */
function computeRegistrationDiff({
  existingReg,
  newDisplayName,
  finalGames,
  modalGames,
  currentNickname = null,
}) {
  const normalizedOld = database.normalizeRegistrationForRead(existingReg) || {};
  const oldDisplayName = normalizedOld.displayName || normalizedOld.realName || '';
  const nameChanged = oldDisplayName !== newDisplayName;

  const oldMap = extractExistingGamesMap(normalizedOld);
  const newMap = new Map();
  for (const g of finalGames || []) {
    if (g && g.id) {
      newMap.set(String(g.id).trim().toLowerCase(), g);
    }
  }

  const gameChanges = [];
  const rolesToAdd = [];
  const rolesToRemove = [];

  for (const gameCfg of modalGames) {
    const gid = gameCfg.id;
    const oldEntry = oldMap.get(gid) || null;
    const newEntry = newMap.get(gid) || null;

    if (!oldEntry && !newEntry) continue;

    if (!oldEntry && newEntry) {
      gameChanges.push({
        id: gid,
        status: 'added',
        oldUsername: null,
        newUsername: newEntry.username,
        roleId: gameCfg.roleId || null,
        gameCfg,
      });
      rolesToAdd.push({
        gameId: gid,
        gameCfg,
        roleId: gameCfg.roleId || null,
      });
      continue;
    }

    if (oldEntry && !newEntry) {
      gameChanges.push({
        id: gid,
        status: 'removed',
        oldUsername: oldEntry.username,
        newUsername: null,
        roleId: gameCfg.roleId || null,
        gameCfg,
      });
      rolesToRemove.push({
        gameId: gid,
        gameCfg,
        roleId: gameCfg.roleId || null,
      });
      continue;
    }

    const usernameChanged = String(oldEntry.username || '') !== String(newEntry.username || '');
    const robloxIdChanged =
      gid === 'roblox' && String(oldEntry.robloxId || '') !== String(newEntry.robloxId || '');

    if (usernameChanged || robloxIdChanged) {
      gameChanges.push({
        id: gid,
        status: 'changed',
        oldUsername: oldEntry.username,
        newUsername: newEntry.username,
        roleId: gameCfg.roleId || null,
        gameCfg,
      });
    } else {
      gameChanges.push({
        id: gid,
        status: 'unchanged',
        oldUsername: oldEntry.username,
        newUsername: newEntry.username,
        roleId: gameCfg.roleId || null,
        gameCfg,
      });
    }
  }

  const hasAnyChange = nameChanged || gameChanges.some((c) => c.status !== 'unchanged');

  const newRobloxEntry = newMap.get('roblox') || null;
  const desiredNickname = formatApprovedNickname(
    newDisplayName,
    newRobloxEntry?.username || null
  );
  const nicknameNeedsUpdate = currentNickname !== desiredNickname;

  return {
    oldDisplayName,
    newDisplayName,
    nameChanged,
    gameChanges,
    hasAnyChange,
    desiredNickname,
    nicknameNeedsUpdate,
    rolesToAdd,
    rolesToRemove,
  };
}

/**
 * Bir rol işlemini mevcut rol kuyruğu (activityTracker.roleQueue) üzerinden güvenli çalıştırır.
 * Kuyruk hatayı yutmasın diye sonucu { ok, error } olarak döndürür.
 */
async function runViaRoleQueue(taskFn, roleQueue = activityTracker.roleQueue) {
  const wrapped = async () => {
    try {
      await taskFn();
      return { ok: true, error: null };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  if (roleQueue && typeof roleQueue.enqueue === 'function' && !roleQueue._closed) {
    const queuedResult = await roleQueue.enqueue(wrapped, { priority: true });
    if (queuedResult && typeof queuedResult === 'object' && 'ok' in queuedResult) {
      return queuedResult;
    }
  }

  return wrapped();
}

/**
 * Üyenin görünen düz adını (etiketsiz, güvenli) çıkarır.
 */
function getPlainActorName(member, user) {
  const raw =
    member?.displayName ||
    user?.globalName ||
    user?.tag ||
    user?.username ||
    member?.user?.tag ||
    member?.user?.username ||
    'Bilinmiyor';
  return neutralizeMentions(sanitizeTextInput(String(raw))) || 'Bilinmiyor';
}

/**
 * Komutun kullanıldığı kanala gönderilecek ÇOK KISA (en çok 2 satır) mor bilgi embed'ini üretir.
 * Etiket/ping içermez; sadece hedef adı + alt bilgide düzenleyen adı yer alır.
 */
function buildShortChannelEmbed({ targetPlainName, editorPlainName, lang = 'tr' }) {
  const isEn = lang === 'en';
  const safeTarget = escapeEmbedText(targetPlainName, 64) || (isEn ? 'Member' : 'Üye');
  const safeEditor = sanitizeTextInput(neutralizeMentions(editorPlainName)).slice(0, 64) || 'Developer';

  const description = isEn
    ? `✏️ Registration info updated for **${safeTarget}**.`
    : `✏️ **${safeTarget}** için kayıt bilgileri güncellendi.`;

  return new EmbedBuilder()
    .setColor(config.COLORS.EDIT || config.COLORS.PURPLE || 0x9B59B6)
    .setDescription(description)
    .setFooter({ text: safeEditor });
}

/**
 * Yönetim sunucusundaki AUDIT_LOG (Denetim logları) kanalına gönderilecek DETAYLI mor denetim embed'ini üretir.
 * - Asla kullanıcı/rol ping'i (<@...>, <@&...>) içermez.
 * - Tüm alanlar <= 1024 ve toplam karakter <= 6000 sınırında tutulur.
 */
function buildDetailedAuditLogEmbed({
  editorPlainName,
  editorId,
  targetPlainName,
  targetId,
  channelId,
  guildId = config.GUILD_ID,
  diff,
  nicknameResult,
  resolvedRobloxUser,
  roleResults,
  warnings,
  editedAt = Date.now(),
}) {
  const safeEditor = escapeEmbedText(editorPlainName, 64) || 'Developer';
  const safeTarget = escapeEmbedText(targetPlainName, 64) || 'Üye';

  // Ad / Takma ad satırı
  const nameFieldValue = diff.nameChanged
    ? `\`${sanitizeInlineCode(diff.oldDisplayName || '-', 48)}\` → \`${sanitizeInlineCode(diff.newDisplayName, 48)}\``
    : `\`${sanitizeInlineCode(diff.newDisplayName, 48)}\` *(değişmedi)*`;

  // Sunucu takma adı satırı
  let nickFieldValue;
  const beforeNick = sanitizeInlineCode(nicknameResult?.before || '-', 48);
  const afterNick = sanitizeInlineCode(nicknameResult?.after || '-', 48);
  if (nicknameResult?.unchanged) {
    nickFieldValue = `\`${afterNick}\` *(değişmedi)*`;
  } else if (nicknameResult?.ok) {
    nickFieldValue = `\`${beforeNick}\` → \`${afterNick}\` ✅`;
  } else {
    const errText = escapeEmbedText(nicknameResult?.error || 'Bilinmeyen hata', 200);
    nickFieldValue = `\`${beforeNick}\` → \`${afterNick}\` ⚠️ *(takma ad değiştirilemedi: ${errText})*`;
  }

  // Oyunlar alanı (YALNIZCA değişen, eklenen veya kaldırılan oyunlar)
  const changedGames = (diff.gameChanges || []).filter((c) => c.status !== 'unchanged');
  const gameLines = changedGames.map((change) => {
    const emoji = change.gameCfg?.emoji || '🎮';
    const label = gamesConfig.getGameLabel(change.gameCfg || change.id, 'tr');
    if (change.status === 'changed') {
      return `${emoji} **${label}:** \`${sanitizeInlineCode(change.oldUsername, 48)}\` → \`${sanitizeInlineCode(change.newUsername, 48)}\``;
    }
    if (change.status === 'added') {
      return `➕ **Eklendi** • ${emoji} **${label}:** \`${sanitizeInlineCode(change.newUsername, 48)}\``;
    }
    return `➖ **Kaldırıldı** • ${emoji} **${label}:** \`${sanitizeInlineCode(change.oldUsername, 48)}\``;
  });

  // Roller alanı (etiketsiz rol adlarıyla; eklenen ➕, alınan ➖, başarısız/eksik ⚠️)
  const roleLines = (roleResults || []).map((r) => {
    const safeRoleName = escapeEmbedText(r.roleName || r.gameLabel || r.roleId || 'Rol', 64);
    const idSuffix = r.roleId ? ` (\`${r.roleId}\`)` : '';
    if (r.ok) {
      return r.action === 'add'
        ? `➕ ${safeRoleName}${idSuffix}`
        : `➖ ${safeRoleName}${idSuffix}`;
    }
    const actionText = r.action === 'add' ? 'eklenemedi' : 'alınamadı';
    const reasonText = escapeEmbedText(r.error || 'Bilinmeyen hata', 160);
    return `⚠️ ${safeRoleName}${idSuffix} ${actionText}: ${reasonText}`;
  });

  const embed = new EmbedBuilder()
    .setTitle('📝 Kayıt Düzenlendi')
    .setColor(config.COLORS.EDIT || config.COLORS.PURPLE || 0x9B59B6)
    .addFields(
      {
        name: '🛠️ Düzenleyen',
        value: clampFieldValue(`${safeEditor} (\`${String(editorId)}\`)`),
        inline: true,
      },
      {
        name: '👤 Düzenlenen',
        value: clampFieldValue(`${safeTarget} (\`${String(targetId)}\`)`),
        inline: true,
      },
      {
        name: '📍 Komut Kanalı',
        // K3: Ana sunucu kanalı yönetim sunucusunda tıklanabilmesi için tam URL olarak yazılır
        value: channelId ? channelUrl(guildId || config.GUILD_ID, channelId) : '`Bilinmiyor`',
        inline: true,
      },
      {
        name: '🏷️ Ad / Takma Ad',
        value: clampFieldValue(nameFieldValue),
        inline: true,
      },
      {
        name: '🪪 Sunucu Takma Adı',
        value: clampFieldValue(nickFieldValue),
        inline: true,
      },
      {
        name: '🎮 Oyunlar',
        value: clampFieldValue(gameLines.length > 0 ? gameLines.join('\n') : 'Değişiklik yok'),
        inline: false,
      }
    );

  // Roblox değiştiyse veya yeni eklendiyse doğrulama detaylarını ekle
  if (resolvedRobloxUser && resolvedRobloxUser.id) {
    const rbId = String(resolvedRobloxUser.id);
    const rbName = sanitizeInlineCode(resolvedRobloxUser.name || '-', 48);
    const rbDisplay = sanitizeInlineCode(
      resolvedRobloxUser.displayName || resolvedRobloxUser.name || '-',
      48
    );
    const profileUrl = `https://www.roblox.com/users/${rbId}/profile`;
    embed.addFields({
      name: '🧱 Roblox Doğrulama',
      value: clampFieldValue(
        `• **Profil:** [${rbName}](${profileUrl})\n` +
          `• **Görünen Ad:** \`${rbDisplay}\`\n` +
          `• **Roblox ID:** \`${rbId}\``
      ),
      inline: false,
    });
  }

  embed.addFields({
    name: '🎭 Roller',
    value: clampFieldValue(roleLines.length > 0 ? roleLines.join('\n') : 'Değişiklik yok'),
    inline: false,
  });

  if (Array.isArray(warnings) && warnings.length > 0) {
    embed.addFields({
      name: '⚠️ Uyarılar',
      value: clampFieldValue(warnings.map((w) => `• ${w}`).join('\n')),
      inline: false,
    });
  }

  embed.setTimestamp(editedAt);

  return enforceAuditEmbedLimits(embed);
}

/**
 * Açılışta kayıt düzenleme denetim log kanalının (STAFF_CHANNELS.AUDIT_LOG)
 * varlığını ve botun Mesaj Gönder + Embed Bağlantıları izinlerini doğrular.
 * Sorun varsa tek satır uyarı loglar; botu asla çökertmez.
 */
async function checkRegistrationEditLogChannelOnStartup(guild) {
  const channelId = config.STAFF_CHANNELS?.AUDIT_LOG;
  if (!channelId) {
    console.warn('[KAYIT DÜZENLE LOG UYARI] config.STAFF_CHANNELS.AUDIT_LOG tanımlı değil.');
    return { ok: false, reason: 'MISSING_CHANNEL_ID' };
  }

  if (!guild) {
    console.warn(`[KAYIT DÜZENLE LOG UYARI] Sunucu önbellekte bulunamadı; log kanalı (${channelId}) doğrulanamadı.`);
    return { ok: false, reason: 'GUILD_NOT_FOUND' };
  }

  try {
    const channel = await resolveAuditLogChannel(guild.client, guild, { warnIfMissing: false });

    if (!channel || (typeof channel.isTextBased === 'function' && !channel.isTextBased())) {
      console.warn(`[KAYIT DÜZENLE LOG UYARI] Kayıt düzenleme log kanalı (${channelId}) bulunamadı veya metin kanalı değil.`);
      return { ok: false, reason: 'CHANNEL_NOT_FOUND' };
    }

    const permGuild = channel.guild || guild;
    const me =
      permGuild.members?.me ||
      (typeof permGuild.members?.fetchMe === 'function'
        ? await permGuild.members.fetchMe().catch(() => null)
        : null);

    if (me && typeof channel.permissionsFor === 'function') {
      const perms = channel.permissionsFor(me);
      const missing = [];
      if (!perms?.has?.(PermissionFlagsBits.SendMessages)) missing.push('SendMessages');
      if (!perms?.has?.(PermissionFlagsBits.EmbedLinks)) missing.push('EmbedLinks');
      if (missing.length > 0) {
        console.warn(
          `[KAYIT DÜZENLE LOG UYARI] Log kanalında (${channelId}) eksik bot izinleri: ${missing.join(', ')}.`
        );
        return { ok: false, reason: 'MISSING_PERMISSIONS', missing };
      }
    }

    return { ok: true, channelId };
  } catch (err) {
    console.warn(`[KAYIT DÜZENLE LOG UYARI] Log kanalı (${channelId}) kontrol edilirken hata: ${err.message}`);
    return { ok: false, reason: 'CHECK_ERROR', error: err.message };
  }
}

/**
 * Hata sonrası "🔁 Tekrar dene" düğmesine basıldığında (ke_retry:<hedefId>)
 * modalı girilen değerlerle yeniden açar.
 */
async function handleEditRetryButton(interaction) {
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  // Yetkiyi yeniden kontrol et (buton açıkken Developer rolü alınmış olabilir — K2: ana sunucudan)
  if (!(await hasMainDeveloperRole(interaction))) {
    return interaction.reply({
      content: isEn
        ? '❌ Only Developers on the main server can use this command.'
        : '❌ Bu komutu sadece Developer kullanabilir. (Ana sunucuda Developer rolüne sahip olmalısın.)',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const mainGuild = resolveMainGuildForEdit(interaction);
  if (!mainGuild) {
    return interaction.reply({
      content: isEn ? '❌ Main server is unavailable.' : '❌ Ana sunucuya ulaşılamadı.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const targetId = String(interaction.customId || '').slice(RETRY_BTN_PREFIX.length);
  if (!/^\d{15,25}$/.test(targetId)) {
    return interaction.reply({
      content: isEn ? '⚠️ Invalid edit session.' : '⚠️ Geçersiz düzenleme oturumu.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const targetMember = await mainGuild.members.fetch(targetId).catch(() => null);
  if (!targetMember) {
    return interaction.reply({
      content: isEn ? '❌ The selected user is no longer in the main server.' : '❌ Bu üye ana sunucuda bulunamadı.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const existingReg = database.getRegistrationByDiscordId(targetId);
  if (!config.isRegisteredMember(targetMember) || !existingReg) {
    return interaction.reply({
      content: isEn
        ? '❌ This member has no registration record; they must register first.'
        : '❌ Bu üyenin kayıt kaydı yok, önce kayıt olması gerekir.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (database.getActiveApplication(targetId)) {
    return interaction.reply({
      content: isEn
        ? '⚠️ This member has a pending application; it must be resolved first.'
        : '⚠️ Bekleyen başvurusu var, önce sonuçlandırılmalı.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  if (isMemberOperationLocked(targetId)) {
    return interaction.reply({
      content: isEn
        ? '⚠️ Another operation is currently in progress for this member.'
        : '⚠️ Bu üye üzerinde başka bir işlem sürüyor.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const draft = getEditRetryDraft(interaction.user.id, targetId);
  const modal = buildEditRegistrationModal({
    targetId,
    targetMember,
    targetUser: targetMember.user,
    registration: existingReg,
    lang,
    draft,
  });

  return interaction.showModal(modal);
}

/**
 * Düzenleme modalı gönderildiğinde (ke_form:<hedefId>) çalışır.
 */
async function handleEditModalSubmit(interaction) {
  const lang = resolveLang(interaction);
  const isEn = lang === 'en';

  // 1. Yetkiyi modal gönderiminde YENİDEN kontrol et (K2: ana sunucudan)
  if (!(await hasMainDeveloperRole(interaction))) {
    return interaction.reply({
      content: isEn
        ? '❌ Only Developers on the main server can use this command.'
        : '❌ Bu komutu sadece Developer kullanabilir. (Ana sunucuda Developer rolüne sahip olmalısın.)',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const mainGuild = resolveMainGuildForEdit(interaction);
  if (!mainGuild) {
    return interaction.reply({
      content: isEn ? '❌ Main server is unavailable.' : '❌ Ana sunucuya ulaşılamadı.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  const targetId = String(interaction.customId || '').slice(MODAL_ID_PREFIX.length);
  if (!/^\d{15,25}$/.test(targetId)) {
    return interaction.reply({
      content: isEn ? '⚠️ Invalid edit form.' : '⚠️ Geçersiz düzenleme formu.',
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  // Roblox doğrulaması veya rol kuyruğu 3 sn'yi aşabileceğinden önce ephemeral deferReply yap
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Modal alanlarını oku ve olası hata sonrası "Tekrar dene" için taslakta tut
  const modalGames = getModalGamesWithWarning();
  let rawName = '';
  try {
    rawName = interaction.fields.getTextInputValue('ke_name') || '';
  } catch {
    rawName = '';
  }

  const rawGamesDraft = {};
  for (const game of modalGames) {
    let val = '';
    try {
      val = interaction.fields.getTextInputValue(`ke_${game.id}`) || '';
    } catch {
      val = '';
    }
    rawGamesDraft[game.id] = val;
  }

  const draftSnapshot = { name: rawName, games: rawGamesDraft };
  saveEditRetryDraft(interaction.user.id, targetId, draftSnapshot);

  // Üye başına ortak işlem kilidi (onay akışı ve eşzamanlı düzenleme ile çakışmayı engeller)
  if (!acquireMemberOperationLock(targetId)) {
    return interaction.editReply({
      content: isEn
        ? '⚠️ Another operation is currently in progress for this member.'
        : '⚠️ Bu üye üzerinde başka bir işlem sürüyor.',
      components: [],
      allowedMentions: { parse: [] },
    });
  }

  try {
    // 2. Ön kontrolleri yeniden doğrula (ana sunucudaki üye)
    const targetMember = await mainGuild.members.fetch(targetId).catch(() => null);
    if (!targetMember) {
      return interaction.editReply({
        content: isEn ? '❌ This member was not found in the main server.' : '❌ Bu üye ana sunucuda bulunamadı.',
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    if (targetMember.user?.bot) {
      return interaction.editReply({
        content: isEn ? '❌ Bot accounts cannot be edited.' : '❌ Bot hesaplarının kayıt bilgileri düzenlenemez.',
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    const existingReg = database.getRegistrationByDiscordId(targetId);
    if (!config.isRegisteredMember(targetMember) || !existingReg) {
      return interaction.editReply({
        content: isEn
          ? '❌ This member has no registration record; they must register first.'
          : '❌ Bu üyenin kayıt kaydı yok, önce kayıt olması gerekir.',
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    if (database.getActiveApplication(targetId)) {
      return interaction.editReply({
        content: isEn
          ? '⚠️ This member has a pending application; it must be resolved first.'
          : '⚠️ Bekleyen başvurusu var, önce sonuçlandırılmalı.',
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    // 3. Temizlik ve doğrulama (kayıt akışıyla AYNI inputSanitizer yardımcıları)
    const nameCheck = validateDisplayName(rawName);
    if (!nameCheck.ok) {
      return interaction.editReply(
        buildEditRetryErrorPayload({
          targetId,
          lang,
          message: `❌ ${isEn ? nameCheck.error.en : nameCheck.error.tr}`,
        })
      );
    }
    const cleanDisplayName = nameCheck.value;

    const validatedGames = [];
    for (const game of modalGames) {
      const rawVal = rawGamesDraft[game.id];
      const cleaned = sanitizeTextInput(rawVal);

      // Boş bırakılan alan = oyun kaldırılır
      if (!cleaned) {
        continue;
      }

      const gameCheck = validateGameUsername(game, rawVal);
      if (!gameCheck.ok) {
        return interaction.editReply(
          buildEditRetryErrorPayload({
            targetId,
            lang,
            message: `❌ ${isEn ? gameCheck.error.en : gameCheck.error.tr}`,
          })
        );
      }

      validatedGames.push({
        id: game.id,
        username: gameCheck.value,
        verifier: game.verifier || null,
      });
    }

    // En az bir oyun dolu olmalı
    if (validatedGames.length === 0) {
      return interaction.editReply(
        buildEditRetryErrorPayload({
          targetId,
          lang,
          message: isEn
            ? '❌ At least one game username must be provided. You cannot leave all games empty.'
            : '❌ En az bir oyun kullanıcı adı dolu olmalıdır. Tüm oyunlar boş bırakılamaz.',
        })
      );
    }

    // 4. Roblox doğrulama ve çakışma kontrolü
    const oldGamesMap = extractExistingGamesMap(existingReg);
    const oldRobloxEntry = oldGamesMap.get('roblox') || null;
    let resolvedRobloxUser = null;
    const finalizedGames = [];

    for (const item of validatedGames) {
      if (item.verifier === 'roblox') {
        const unchanged = isRobloxInputUnchanged(item.username, oldRobloxEntry, existingReg);
        if (unchanged) {
          // Değişmediyse tekrar sorgulama yapma, eski robloxId ve doğrulama bilgisini koru
          const keptRobloxId = oldRobloxEntry?.robloxId || existingReg.robloxId || null;
          const keptUsername = oldRobloxEntry?.username || existingReg.robloxUsername || item.username;
          const keptUrl =
            oldRobloxEntry?.robloxProfileUrl ||
            (keptRobloxId ? `https://www.roblox.com/users/${keptRobloxId}/profile` : null);
          finalizedGames.push({
            id: 'roblox',
            username: keptUsername,
            verified: oldRobloxEntry ? oldRobloxEntry.verified !== false : Boolean(keptRobloxId),
            ...(keptRobloxId ? { robloxId: String(keptRobloxId) } : {}),
            ...(keptUrl ? { robloxProfileUrl: keptUrl } : {}),
          });
          continue;
        }

        // Roblox kullanıcı adı değişti veya yeni eklendi: robloxService.resolveUser ile doğrula
        const rbResult = await robloxService.resolveUser(item.username);
        if (!rbResult.success) {
          if (rbResult.error === 'NOT_FOUND') {
            return interaction.editReply(
              buildEditRetryErrorPayload({
                targetId,
                lang,
                message: isEn
                  ? '❌ **Roblox username**: No Roblox account was found with that username/ID. Please enter the actual @username (not Display Name) and try again.'
                  : '❌ **Roblox kullanıcı adı**: Bu kullanıcı adı/ID ile Roblox hesabı bulunamadı. Görünen ad yerine asıl @kullanıcı adını yazıp tekrar deneyin.',
              })
            );
          }

          if (rbResult.error === 'BANNED') {
            return interaction.editReply(
              buildEditRetryErrorPayload({
                targetId,
                lang,
                message: isEn
                  ? '❌ **Roblox username**: This Roblox account is permanently banned/terminated on Roblox.'
                  : '❌ **Roblox kullanıcı adı**: Bu Roblox hesabı Roblox platformunda kalıcı olarak yasaklı (Banned).',
              })
            );
          }

          // Geçici API / hız sınırı / bağlantı hatası: kalıcı reddetme, tekrar dene sun
          return interaction.editReply(
            buildEditRetryErrorPayload({
              targetId,
              lang,
              message: isEn
                ? '⚠️ **Roblox username**: Roblox could not be verified right now due to a temporary error. Please try again shortly.'
                : '⚠️ **Roblox kullanıcı adı**: Roblox şu an geçici bir hata nedeniyle doğrulanamadı. Lütfen kısa süre sonra tekrar deneyin.',
            })
          );
        }

        const rbUser = rbResult.user;

        // Çoklu hesap çakışma kontrolü (diğer Discord üyeleri + siteRobloxClaims; kimin olduğu ASLA sızdırılmaz)
        const takenCheck = database.isRobloxIdTaken(rbUser.id, { ignoreDiscordId: targetId });
        if (takenCheck.taken) {
          return interaction.editReply(
            buildEditRetryErrorPayload({
              targetId,
              lang,
              message: isEn
                ? '❌ **Roblox username**: This Roblox account is already registered to another member.'
                : '❌ **Roblox kullanıcı adı**: Bu Roblox hesabı başka bir üyede zaten kayıtlı.',
            })
          );
        }

        resolvedRobloxUser = rbUser;
        const cleanRbId = String(rbUser.id);
        finalizedGames.push({
          id: 'roblox',
          username: rbUser.name || item.username,
          verified: true,
          robloxId: cleanRbId,
          robloxProfileUrl: `https://www.roblox.com/users/${cleanRbId}/profile`,
        });
      } else {
        finalizedGames.push({
          id: item.id,
          username: item.username,
          verified: false,
        });
      }
    }

    // Modalda gösterilmeyen (ör. 4'ten fazla yapılandırılmış) mevcut oyunlar varsa sessizce koru
    const modalGameIds = new Set(modalGames.map((g) => g.id));
    for (const [oldGid, oldEntry] of oldGamesMap.entries()) {
      if (!modalGameIds.has(oldGid)) {
        finalizedGames.push(oldEntry);
      }
    }

    // 5. Fark (diff) hesabı; hiç değişiklik yoksa ephemeral "Değişiklik yok" dön ve hiçbir işlem yapma
    const diff = computeRegistrationDiff({
      existingReg,
      newDisplayName: cleanDisplayName,
      finalGames: finalizedGames,
      modalGames,
      currentNickname: targetMember.nickname ?? null,
    });

    if (!diff.hasAnyChange) {
      clearEditRetryDraft(interaction.user.id, targetId);
      return interaction.editReply({
        content: isEn ? 'ℹ️ No changes were made.' : 'ℹ️ Değişiklik yok.',
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    // 6. Uygulama (üye kilidi altında):
    const editedAt = Date.now();
    const warnings = [];
    const oldNicknameForLog =
      targetMember.nickname ||
      targetMember.displayName ||
      targetMember.user?.username ||
      diff.oldDisplayName ||
      '-';

    // (1) Veritabanı kaydını atomik güncelle (yalnızca lastEditedAt + lastEditedBy; geçmiş TUTULMAZ)
    const hasRobloxAfter = finalizedGames.some((g) => g.id === 'roblox');
    database.updateRegistrationRecord(targetId, {
      displayName: cleanDisplayName,
      games: finalizedGames,
      robloxDisplayName: resolvedRobloxUser
        ? resolvedRobloxUser.displayName || resolvedRobloxUser.name || null
        : hasRobloxAfter
          ? undefined
          : null,
      lastEditedAt: editedAt,
      lastEditedBy: interaction.user.id,
    });

    // (2) Sunucu takma adını ayarla (yetki/hiyerarşi hatasında işlemi DURDURMA)
    const nicknameResult = {
      before: oldNicknameForLog,
      after: diff.desiredNickname,
      unchanged: !diff.nicknameNeedsUpdate,
      ok: true,
      error: null,
    };

    if (diff.nicknameNeedsUpdate) {
      try {
        await targetMember.setNickname(
          diff.desiredNickname,
          `Kayıt düzenlendi (Developer: ${interaction.user.tag || interaction.user.id})`
        );
      } catch (nickErr) {
        nicknameResult.ok = false;
        nicknameResult.error = nickErr?.message || String(nickErr);
        console.warn(`[KAYIT DÜZENLE TAKMA AD HATASI] (${targetId}):`, nicknameResult.error);
        warnings.push(`Takma ad değiştirilemedi: ${nicknameResult.error}`);
      }
    }

    // (3) Kayıt oyun rollerini rol kuyruğu üzerinden ekle / al (aktiflik rollerine DOKUNULMAZ)
    const roleResults = [];
    const roleReason = `Kayıt düzenlendi (Developer: ${interaction.user.tag || interaction.user.id})`;

    for (const item of diff.rolesToAdd) {
      const gameLabel = gamesConfig.getGameLabel(item.gameCfg || item.gameId, 'tr');
      if (!item.roleId) {
        const msg = `${gameLabel} rol ID'si yapılandırmada eksik`;
        roleResults.push({ action: 'add', roleId: null, roleName: gameLabel, gameLabel, ok: false, error: msg });
        warnings.push(`${gameLabel} rolü eklenemedi: ${msg}`);
        continue;
      }

      const guildRole = mainGuild.roles?.cache?.get?.(item.roleId) || null;
      if (!guildRole) {
        const msg = 'Rol sunucuda bulunamadı';
        roleResults.push({ action: 'add', roleId: item.roleId, roleName: gameLabel, gameLabel, ok: false, error: msg });
        warnings.push(`${gameLabel} rolü (\`${item.roleId}\`) sunucuda bulunamadı`);
        continue;
      }

      if (targetMember.roles?.cache?.has?.(item.roleId)) {
        roleResults.push({ action: 'add', roleId: item.roleId, roleName: guildRole.name, gameLabel, ok: true, error: null });
        continue;
      }

      const res = await runViaRoleQueue(() => targetMember.roles.add(item.roleId, roleReason));
      if (res.ok) {
        roleResults.push({ action: 'add', roleId: item.roleId, roleName: guildRole.name, gameLabel, ok: true, error: null });
      } else {
        console.warn(`[KAYIT DÜZENLE ROL EKLEME HATASI] (${item.roleId}):`, res.error);
        roleResults.push({ action: 'add', roleId: item.roleId, roleName: guildRole.name, gameLabel, ok: false, error: res.error });
        warnings.push(`${escapeEmbedText(guildRole.name, 64)} rolü eklenemedi: ${res.error}`);
      }
    }

    for (const item of diff.rolesToRemove) {
      const gameLabel = gamesConfig.getGameLabel(item.gameCfg || item.gameId, 'tr');
      if (!item.roleId) {
        const msg = `${gameLabel} rol ID'si yapılandırmada eksik`;
        roleResults.push({ action: 'remove', roleId: null, roleName: gameLabel, gameLabel, ok: false, error: msg });
        warnings.push(`${gameLabel} rolü alınamadı: ${msg}`);
        continue;
      }

      const guildRole = mainGuild.roles?.cache?.get?.(item.roleId) || null;
      if (!guildRole) {
        const msg = 'Rol sunucuda bulunamadı';
        roleResults.push({ action: 'remove', roleId: item.roleId, roleName: gameLabel, gameLabel, ok: false, error: msg });
        warnings.push(`${gameLabel} rolü (\`${item.roleId}\`) sunucuda bulunamadı`);
        continue;
      }

      if (!targetMember.roles?.cache?.has?.(item.roleId)) {
        roleResults.push({ action: 'remove', roleId: item.roleId, roleName: guildRole.name, gameLabel, ok: true, error: null });
        continue;
      }

      const res = await runViaRoleQueue(() => targetMember.roles.remove(item.roleId, roleReason));
      if (res.ok) {
        roleResults.push({ action: 'remove', roleId: item.roleId, roleName: guildRole.name, gameLabel, ok: true, error: null });
      } else {
        console.warn(`[KAYIT DÜZENLE ROL ALMA HATASI] (${item.roleId}):`, res.error);
        roleResults.push({ action: 'remove', roleId: item.roleId, roleName: guildRole.name, gameLabel, ok: false, error: res.error });
        warnings.push(`${escapeEmbedText(guildRole.name, 64)} rolü alınamadı: ${res.error}`);
      }
    }

    // (4) Rehber (directory) ve ilgili istatistik önbelleklerini geçersiz kıl
    if (typeof directoryRoutes.clearDirectoryCache === 'function') {
      directoryRoutes.clearDirectoryCache(mainGuild.id);
    }
    if (typeof statsRoutes.clearSummaryCache === 'function') {
      statsRoutes.clearSummaryCache();
    }
    if (typeof statsRoutes.clearTopGamesCache === 'function') {
      statsRoutes.clearTopGamesCache();
    }
    if (typeof statsRoutes.clearMemberLookupCache === 'function') {
      statsRoutes.clearMemberLookupCache(targetId);
    }

    // Başarılı güncelleme sonrası taslağı temizle
    clearEditRetryDraft(interaction.user.id, targetId);

    const editorPlainName = getPlainActorName(interaction.member, interaction.user);
    const targetPlainName =
      neutralizeMentions(sanitizeTextInput(cleanDisplayName)) ||
      getPlainActorName(targetMember, targetMember.user);

    // 7. Detaylı denetim log embed'ini yönetim sunucusundaki AUDIT_LOG kanalına gönder
    let logFailed = false;
    const logChannelId = config.STAFF_CHANNELS?.AUDIT_LOG;
    const auditEmbed = buildDetailedAuditLogEmbed({
      editorPlainName,
      editorId: interaction.user.id,
      targetPlainName,
      targetId,
      channelId: interaction.channelId,
      guildId: interaction.guildId || config.GUILD_ID,
      diff,
      nicknameResult,
      resolvedRobloxUser,
      roleResults,
      warnings,
      editedAt,
    });

    try {
      const logChannel = await resolveAuditLogChannel(interaction.client, interaction.guild, { warnIfMissing: false });

      if (!logChannel || (typeof logChannel.isTextBased === 'function' && !logChannel.isTextBased()) || typeof logChannel.send !== 'function') {
        logFailed = true;
        if (Date.now() - lastMissingEditLogWarnAt >= EDIT_LOG_WARN_INTERVAL_MS) {
          lastMissingEditLogWarnAt = Date.now();
          console.warn(`[KAYIT DÜZENLE LOG UYARI] Yönetim denetim kanalı (${logChannelId}) bulunamadı veya erişilemiyor.`);
        }
      } else {
        const alertMentions = resolveManagementAlertMentions(config);
        await logChannel.send({
          content: alertMentions.prefix ? alertMentions.prefix.trim() : undefined,
          embeds: [auditEmbed],
          allowedMentions: alertMentions.allowedMentions,
        });
      }
    } catch (logErr) {
      logFailed = true;
      console.warn(`[KAYIT DÜZENLE LOG UYARI] Log kanalına (${logChannelId}) yazılamadı:`, logErr.message);
    }

    // 8. Komutun kullanıldığı kanala ÇOK KISA mor bilgi embed'i gönder (ephemeral DEĞİL, etiketsiz)
    const shortEmbed = buildShortChannelEmbed({
      targetPlainName,
      editorPlainName,
      lang,
    });

    let channelSent = false;
    if (interaction.channel && typeof interaction.channel.send === 'function') {
      try {
        await interaction.channel.send({
          embeds: [shortEmbed],
          allowedMentions: { parse: [] },
        });
        channelSent = true;
      } catch (chErr) {
        console.warn('[KAYIT DÜZENLE KANAL MESAJ UYARISI]:', chErr.message);
      }
    }

    // Ertelenmiş ephemeral yanıtı kapat veya log/kanal uyarısını yalnızca Developer'a bildir
    if (logFailed) {
      return interaction.editReply({
        content: isEn
          ? '⚠️ Registration was updated, but the detailed audit log could not be written to the log channel.'
          : '⚠️ Kayıt bilgileri güncellendi ancak detaylı kayıt log kanalına yazılamadı.',
        embeds: channelSent ? [] : [shortEmbed],
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    if (!channelSent) {
      return interaction.editReply({
        embeds: [shortEmbed],
        components: [],
        allowedMentions: { parse: [] },
      });
    }

    if (typeof interaction.deleteReply === 'function') {
      try {
        await interaction.deleteReply();
        return;
      } catch {
        // Bazı ortamlarda deleteReply desteklenmezse minimal onay mesajıyla kapat
      }
    }

    return interaction.editReply({
      content: isEn ? '✅ Updated.' : '✅ Güncellendi.',
      components: [],
      allowedMentions: { parse: [] },
    });
  } finally {
    releaseMemberOperationLock(targetId);
  }
}

module.exports = {
  MODAL_ID_PREFIX,
  RETRY_BTN_PREFIX,
  EDIT_RETRY_DRAFT_TTL_MS,
  hasDeveloperRole,
  saveEditRetryDraft,
  getEditRetryDraft,
  clearEditRetryDraft,
  clearAllEditRetryDrafts,
  buildModalTitle,
  resolvePrefillName,
  extractExistingGamesMap,
  getModalGamesWithWarning,
  buildEditRegistrationModal,
  isRobloxInputUnchanged,
  computeRegistrationDiff,
  buildShortChannelEmbed,
  buildDetailedAuditLogEmbed,
  enforceAuditEmbedLimits,
  computeEmbedTotalLength,
  checkRegistrationEditLogChannelOnStartup,
  handleEditRetryButton,
  handleEditModalSubmit,

  data: new SlashCommandBuilder()
    .setName('kayıt-düzenle')
    .setNameLocalizations({
      'en-US': 'edit-registration',
      'en-GB': 'edit-registration',
    })
    .setDescription('Bir üyenin kayıt bilgilerini düzenle (sadece Developer) ✏️')
    .setDescriptionLocalizations({
      'en-US': "Edit a member's registration info (Developer only) ✏️",
      'en-GB': "Edit a member's registration info (Developer only) ✏️",
    })
    .setDMPermission(false)
    .addUserOption((option) =>
      option
        .setName('kişi')
        .setNameLocalizations({
          'en-US': 'member',
          'en-GB': 'member',
        })
        .setDescription('Düzenlenecek üye')
        .setDescriptionLocalizations({
          'en-US': 'Member to edit',
          'en-GB': 'Member to edit',
        })
        .setRequired(true)
    ),

  async execute(interaction) {
    const lang = resolveLang(interaction);
    const isEn = lang === 'en';

    // 1. Ana sunucu mevcut olmalı (yönetim sunucusundan da tetiklenebilir)
    const mainGuild = resolveMainGuildForEdit(interaction);
    if (!mainGuild) {
      return interaction.reply({
        content: isEn
          ? '❌ Main server is unavailable.'
          : '❌ Ana sunucuya ulaşılamadı.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // 2. Yetki kontrolü: YALNIZCA ANA sunucudaki Developer rolü (K2)
    if (!(await hasMainDeveloperRole(interaction))) {
      return interaction.reply({
        content: isEn
          ? '❌ Only Developers on the main server can use this command.'
          : '❌ Bu komutu sadece Developer kullanabilir. (Ana sunucuda Developer rolüne sahip olmalısın.)',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // ASCII düşüş (kayit-duzenle / kisi) durumunda da seçeneği okuyabil
    const targetUser =
      interaction.options.getUser('kişi') || interaction.options.getUser('kisi');

    if (!targetUser) {
      return interaction.reply({
        content: isEn ? '❌ Please select a valid member.' : '❌ Lütfen geçerli bir üye seçin.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // 3. Ön kontroller (form açılmadan, ephemeral)
    if (targetUser.bot) {
      return interaction.reply({
        content: isEn
          ? '❌ Bot accounts cannot be edited.'
          : '❌ Bot hesaplarının kayıt bilgileri düzenlenemez.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const targetMember = await mainGuild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) {
      return interaction.reply({
        content: isEn
          ? '❌ This member was not found in the main server.'
          : '❌ Bu üye ana sunucuda bulunamadı.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    const existingReg = database.getRegistrationByDiscordId(targetUser.id);
    if (!config.isRegisteredMember(targetMember) || !existingReg) {
      return interaction.reply({
        content: isEn
          ? '❌ This member has no registration record; they must register first.'
          : '❌ Bu üyenin kayıt kaydı yok, önce kayıt olması gerekir.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (database.getActiveApplication(targetUser.id)) {
      return interaction.reply({
        content: isEn
          ? '⚠️ This member has a pending application; it must be resolved first.'
          : '⚠️ Bekleyen başvurusu var, önce sonuçlandırılmalı.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    if (isMemberOperationLocked(targetUser.id)) {
      return interaction.reply({
        content: isEn
          ? '⚠️ Another operation is currently in progress for this member.'
          : '⚠️ Bu üye üzerinde başka bir işlem sürüyor.',
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
    }

    // 4. Ön dolu düzenleme modalını aç
    const modal = buildEditRegistrationModal({
      targetId: targetUser.id,
      targetMember,
      targetUser,
      registration: existingReg,
      lang,
      draft: null,
    });

    return interaction.showModal(modal);
  },
};
