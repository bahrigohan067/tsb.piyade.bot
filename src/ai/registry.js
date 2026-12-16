/**
 * Piyade AI Kanal ve Web Sitesi Kayıt Defteri Yöneticisi (src/ai/registry.js)
 *
 * - knowledge/registry/channels.json ve knowledge/registry/site.json dosyalarını yükler.
 * - activity.config.js içindeki oyun ses kanallarını "oyun_ses" kategorisinde otomatik ekler.
 * - {{SITE}} ve {{GUILD}} yer tutucularını SITE_BASE_URL ve GUILD_ID ile çalışma zamanında çözer.
 * - Audience (public / registered / unregistered / staff / management / developer) ve canlı
 *   Discord kanal görünürlüğünü (permissionsFor(member).has(ViewChannel), 60 sn önbellek) ZORLAR.
 * - Açılışta ve /ai bilgi-yenile sırasında sunucudaki kanal varlığını, tür uyumunu ve canlı adları doğrular.
 */

const fs = require('fs');
const path = require('path');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

const config = require('../../config');
const activityConfig = require('../../activity.config');
const { normalizeText, tokenizeForSearch } = require('./knowledgeBase');

const DEFAULT_REGISTRY_DIR = path.join(__dirname, '..', '..', 'knowledge', 'registry');

const NAV_INTENT_REGEX =
  /\b(kanal|kanali|kanalı|kanallar|nerede|nereden|nereye|hangi\s+kanal|link|linki|baglanti|bağlantı|adres|site|sitesi|sayfa|sayfasi|sayfası|panel|yapilir|yapılır|channel|channels|where|which\s+channel|website|page|url)\b/i;

const RULES_LIST_ALL_REGEX =
  /(t[uü]m\s+kurallar|b[uü]t[uü]n\s+kurallar|kurallar[ıi]\s*(listele|say|yaz|g[oö]ster|hepsi)|kural\s+tablosu|list\s+all\s+rules|all\s+server\s+rules|full\s+rules)/i;

const RULES_INTENT_REGEX =
  /\b(kural|kurallar|uyari|uyarı|ceza|puan|timeout|yasakli|yasaklı|askida|askıda|af|1\s+ay|30\s+g[uü]n|m1[0-3]?|m[1-9]|d[1-3]|y[1-5]|rule|rules|warning|warnings|penalty|points|sanction|amnesty)\b/i;

const STAFF_SECTION_QUERY_REGEX =
  /(yetkili\s+(kanallar|kanali|kanalı|kurallar|panel|basvuru\s+kanali|b[oö]l[uü]m|uyar[ıi])|uyar[ıi]\s+panel|denetim\s+log|uygunsuz\s+kelime\s+(kanal|log)|kay[ıi]t\s+ba[sş]vuru\s+kanal|an[ıi]lar\s+paneli|\/yonetim|\by[1-5]\b|staff\s+(channels?|rules?|panel|section|warnings?)|audit\s+log\s+channel)/i;

const MANAGEMENT_SECTION_QUERY_REGEX =
  /(denetim\s+log|\/yonetim\/anilar|an[ıi]lar\s+paneli|\/yonetim\/kvkk|\/yonetim\/sunucular|\/yonetim\/bildirimler|audit\s+log\s+channel|admin\s+memories)/i;

function resolvePlaceholders(rawText, { siteBaseUrl, guildId }) {
  return String(rawText || '')
    .replace(/\{\{SITE\}\}/g, siteBaseUrl)
    .replace(/\{\{GUILD\}\}/g, guildId);
}

/**
 * Üyenin güncel Discord rollerinden sunucu tarafı audience yetkilerini hesaplar.
 * Kullanıcının mesajda "yetkiliyim" demesi HİÇBİR ZAMAN bu sonucu değiştirmez.
 */
function resolveViewerAccess(member, aiCfg = config.AI) {
  const roleCache = member?.roles?.cache;
  const hasAny = (ids) => {
    if (!roleCache || typeof roleCache.has !== 'function' || !Array.isArray(ids)) return false;
    return ids.some((id) => roleCache.has(String(id)));
  };

  const devIds = Array.isArray(aiCfg?.DEVELOPER_ROLE_IDS)
    ? aiCfg.DEVELOPER_ROLE_IDS
    : [config.ROLES?.DEVELOPER].filter(Boolean);
  const mgmtIds = Array.isArray(aiCfg?.MANAGEMENT_ROLE_IDS)
    ? aiCfg.MANAGEMENT_ROLE_IDS
    : [config.ROLES?.TRYOUT_STAFF, config.ROLES?.DEVELOPER].filter(Boolean);
  const staffIds = Array.isArray(aiCfg?.STAFF_ROLE_IDS)
    ? aiCfg.STAFF_ROLE_IDS
    : [config.ROLES?.STAFF_GENERAL, config.ROLES?.TRYOUT_STAFF, config.ROLES?.DEVELOPER].filter(Boolean);

  const isDeveloper = hasAny(devIds);
  const isManagement = isDeveloper || hasAny(mgmtIds);
  const isStaff = isManagement || hasAny(staffIds);
  const isRegistered = config.isRegisteredMember(member);
  const isUnregistered =
    !isRegistered &&
    Boolean(config.ROLES?.UNREGISTERED && roleCache?.has?.(String(config.ROLES.UNREGISTERED)));

  const allowedAudiences = new Set(['public', 'registered', 'unregistered']);
  if (isStaff) allowedAudiences.add('staff');
  if (isManagement) allowedAudiences.add('management');
  if (isDeveloper) allowedAudiences.add('developer');

  return {
    isDeveloper,
    isManagement,
    isStaff,
    isRegistered,
    isUnregistered,
    allowedAudiences,
  };
}

/**
 * Bir öğenin (kanal kartı, site sayfası veya bilgi tabanı parçası) audience yetkisi kontrolü.
 */
function isAudiencePermitted(audience, viewerAccess = null) {
  const aud = String(audience || 'public').trim().toLowerCase();
  if (aud === 'public' || aud === 'registered' || aud === 'unregistered') {
    return true;
  }
  if (!viewerAccess) return false;
  if (aud === 'staff') {
    return Boolean(viewerAccess.isStaff || viewerAccess.isManagement || viewerAccess.isDeveloper);
  }
  if (aud === 'management') {
    return Boolean(viewerAccess.isManagement || viewerAccess.isDeveloper);
  }
  if (aud === 'developer') {
    return Boolean(viewerAccess.isDeveloper);
  }
  return false;
}

/**
 * Discord kanal türünün kayıt defterindeki type ('text' | 'forum' | 'voice') ile uyumlu olup olmadığını denetler.
 */
function matchesExpectedChannelType(channel, expectedType) {
  if (!channel) return false;
  const t = channel.type;
  if (expectedType === 'voice') {
    return t === ChannelType.GuildVoice || t === ChannelType.GuildStageVoice;
  }
  if (expectedType === 'forum') {
    return t === ChannelType.GuildForum || t === ChannelType.GuildMedia;
  }
  // 'text': normal metin veya duyuru kanalı kabul edilir
  return t === ChannelType.GuildText || t === ChannelType.GuildAnnouncement;
}

/**
 * activity.config.js içindeki oyun ses kanallarını kayıt defteri formatına çevirir.
 */
function buildGameVoiceChannelEntries(actCfg = activityConfig) {
  const entries = [];
  const seen = new Set();

  const pushVoice = ({ id, name, gameLabel, familyLabel }) => {
    const cid = String(id || '').trim();
    if (!cid || seen.has(cid)) return;
    seen.add(cid);
    const normGame = normalizeText(gameLabel);
    entries.push({
      id: cid,
      fallbackName: name,
      type: 'voice',
      category: 'oyun_ses',
      audience: 'public',
      source: 'activity.config.js',
      summary: {
        tr: `${gameLabel} (${familyLabel}) için oyun ses kanalıdır; oyuna girince otomatik ses aktarma hedefi olarak kullanılır.`,
        en: `Game voice channel for ${gameLabel} (${familyLabel}); used as the automatic voice transfer target while playing.`,
      },
      features: {
        tr: ['Oyun oynarken otomatik ses aktarma bu kanala taşır; oyun bitince Salon 1\'e dönülür.'],
        en: ['Auto voice transfer moves you here while playing; returns to Lounge 1 when finished.'],
      },
      whenToUse: {
        tr: `${gameLabel} oynarken sesli sohbet etmek istediğinde.`,
        en: `When playing ${gameLabel} in voice chat.`,
      },
      keywords: {
        tr: ['oyun ses', 'ses kanali', 'oyun kanali', normGame, normalizeText(familyLabel), normalizeText(name)],
        en: ['game voice', 'voice channel', normGame, normalizeText(familyLabel)],
      },
      relatedCommands: ['/aktivitem', '/oyun'],
      relatedPages: [],
      notes: { tr: '', en: '' },
    });
  };

  for (const game of actCfg?.GAMES || []) {
    if (!game || !Array.isArray(game.voiceChannelIds)) continue;
    const famLabel = actCfg.FAMILIES?.[game.family]?.label || game.family || 'Oyun';
    game.voiceChannelIds.forEach((chId, idx) => {
      const suffix = game.voiceChannelIds.length > 1 ? ` ${idx + 1}` : '';
      pushVoice({
        id: chId,
        name: `${game.name}${suffix} (Oyun Ses)`,
        gameLabel: game.name,
        familyLabel: famLabel,
      });
    });
  }

  if (actCfg?.ROBLOX_UNKNOWN && Array.isArray(actCfg.ROBLOX_UNKNOWN.voiceChannelIds)) {
    for (const chId of actCfg.ROBLOX_UNKNOWN.voiceChannelIds) {
      pushVoice({
        id: chId,
        name: 'OTHER GAMES (Roblox Oyun Ses)',
        gameLabel: 'Diğer Roblox Oyunları (OTHER GAMES)',
        familyLabel: 'Roblox',
      });
    }
  }

  return entries;
}

class KnowledgeRegistry {
  constructor(options = {}) {
    this.registryDir = options.registryDir || DEFAULT_REGISTRY_DIR;
    this.getConfig = options.getConfig || (() => config.AI || {});
    this.getGuildId = options.getGuildId || (() => String(config.GUILD_ID || '1559313292651008040'));
    this.getManagementGuildId =
      options.getManagementGuildId ||
      (() => String(config.MANAGEMENT_GUILD_ID || '1581738878061256948'));
    this.activityCfg = options.activityConfig || activityConfig;
    this.now = options.nowFn || (() => Date.now());

    this.channels = [];
    this.channelById = new Map();
    this.pages = [];
    this.pageByPath = new Map();

    // Çalışma zamanı sunucu doğrulama durumu
    this.liveChannelNames = new Map();       // channelId -> canlı ad
    this.missingChannelIds = new Set();      // sunucuda bulunamayan / silinmiş kanallar
    this.inaccessibleChannelIds = new Set(); // botun göremediği kanallar
    this.typeMismatchChannelIds = new Set(); // tipi uyuşmayan kanallar
    this.validationSummary = {
      validated: false,
      lastValidatedAt: null,
      totalChannels: 0,
      validChannels: 0,
      missingChannels: [],
      typeMismatches: [],
      inaccessibleChannels: [],
      missingGameVoiceChannels: [],
      missingRoleIds: [],
    };

    // Kullanıcı başına kanal görünürlük önbelleği: Map<userId, { at, map: Map<channelId, boolean> }>
    this.userVisibilityCache = new Map();
  }

  getSiteBaseUrl() {
    const aiCfg = this.getConfig() || {};
    const raw =
      aiCfg.SITE_BASE_URL ||
      process.env.SITE_BASE_URL ||
      process.env.AI_SITE_URL ||
      process.env.SITE_URL ||
      'https://piyade-team-tsb.up.railway.app';
    return String(raw).trim().replace(/\/+$/, '');
  }

  getGuildIdValue() {
    return String(this.getGuildId() || config.GUILD_ID || '1559313292651008040').trim();
  }

  getManagementGuildIdValue() {
    return String(this.getManagementGuildId() || config.MANAGEMENT_GUILD_ID || '1581738878061256948').trim();
  }

  getExpectedGuildIdForChannel(channelId) {
    this.ensureLoaded();
    const ch = this.channelById.get(String(channelId || '').trim());
    return ch?.guildId ? String(ch.guildId) : this.getGuildIdValue();
  }

  load() {
    const channelsPath = path.join(this.registryDir, 'channels.json');
    const sitePath = path.join(this.registryDir, 'site.json');

    let rawChannels = [];
    if (fs.existsSync(channelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(channelsPath, 'utf8'));
      rawChannels = Array.isArray(parsed?.channels) ? parsed.channels : [];
    }

    const gameVoiceEntries = buildGameVoiceChannelEntries(this.activityCfg);
    const mergedChannels = [];
    const byId = new Map();

    for (const ch of [...rawChannels, ...gameVoiceEntries]) {
      if (!ch || !ch.id) continue;
      const cid = String(ch.id).trim();
      if (byId.has(cid)) continue;
      const rawChannelGuild = ch.guildId ? String(ch.guildId).trim() : '';
      const resolvedChannelGuild =
        rawChannelGuild === '{{MGMT_GUILD}}'
          ? this.getManagementGuildIdValue()
          : rawChannelGuild === '{{GUILD}}'
            ? this.getGuildIdValue()
            : rawChannelGuild || null;
      const entry = {
        ...ch,
        id: cid,
        guildId: resolvedChannelGuild,
        audience: String(ch.audience || 'public').toLowerCase(),
        category: String(ch.category || 'genel').toLowerCase(),
        type: String(ch.type || 'text').toLowerCase(),
      };
      byId.set(cid, entry);
      mergedChannels.push(entry);
    }

    let rawPages = [];
    if (fs.existsSync(sitePath)) {
      const parsed = JSON.parse(fs.readFileSync(sitePath, 'utf8'));
      rawPages = Array.isArray(parsed?.pages) ? parsed.pages : [];
    }

    const pageByPath = new Map();
    const normPages = [];
    for (const pg of rawPages) {
      if (!pg || !pg.path) continue;
      const cleanPath = pg.path === '/' ? '/' : `/${String(pg.path).replace(/^\/+|\/+$/g, '')}`;
      if (pageByPath.has(cleanPath)) continue;
      const entry = {
        ...pg,
        path: cleanPath,
        audience: String(pg.audience || 'public').toLowerCase(),
      };
      pageByPath.set(cleanPath, entry);
      normPages.push(entry);
    }

    this.channels = mergedChannels;
    this.channelById = byId;
    this.pages = normPages;
    this.pageByPath = pageByPath;

    return {
      channelCount: this.channels.length,
      pageCount: this.pages.length,
    };
  }

  ensureLoaded() {
    if (this.channels.length === 0 && this.pages.length === 0) {
      this.load();
    }
  }

  getChannelById(channelId) {
    this.ensureLoaded();
    return this.channelById.get(String(channelId || '').trim()) || null;
  }

  getChannelDisplayName(channelEntry) {
    if (!channelEntry) return '';
    return this.liveChannelNames.get(channelEntry.id) || channelEntry.fallbackName || channelEntry.id;
  }

  getChannelUrl(channelId) {
    return `https://discord.com/channels/${this.getExpectedGuildIdForChannel(channelId)}/${String(channelId).trim()}`;
  }

  getPageUrl(pagePath) {
    const base = this.getSiteBaseUrl();
    const clean = pagePath === '/' ? '/' : `/${String(pagePath || '').replace(/^\/+/, '')}`;
    return `${base}${clean}`;
  }

  getAllowedChannelIdSet() {
    this.ensureLoaded();
    return new Set(this.channelById.keys());
  }

  /**
   * Açılışta ve /ai bilgi-yenile'de kayıt defterindeki tüm kanalları ve audience rollerini canlı sunucuda doğrular.
   */
  async validateWithGuild(guild, { logger = null } = {}) {
    this.ensureLoaded();
    const aiCfg = this.getConfig() || {};
    const now = this.now();

    this.liveChannelNames.clear();
    this.missingChannelIds.clear();
    this.inaccessibleChannelIds.clear();
    this.typeMismatchChannelIds.clear();

    const missingChannels = [];
    const typeMismatches = [];
    const inaccessibleChannels = [];
    const missingGameVoiceChannels = [];
    const missingRoleIds = [];

    if (!guild) {
      this.validationSummary = {
        validated: false,
        lastValidatedAt: now,
        totalChannels: this.channels.length,
        validChannels: 0,
        missingChannels: [],
        typeMismatches: [],
        inaccessibleChannels: [],
        missingGameVoiceChannels: [],
        missingRoleIds: [],
      };
      return this.validationSummary;
    }

    const botUserId = guild.client?.user?.id || null;
    let validCount = 0;

    for (const chDef of this.channels) {
      const targetGuildId = this.getExpectedGuildIdForChannel(chDef.id);
      const isCrossGuild = String(targetGuildId) !== String(guild.id);
      let targetGuild = guild;
      if (isCrossGuild) {
        if (guild.client?.guilds?.cache) {
          targetGuild = guild.client.guilds.cache.get(targetGuildId) || null;
        } else if (!guild.channels?.cache?.get?.(chDef.id)) {
          targetGuild = null;
        }
      }

      if (!targetGuild) {
        this.missingChannelIds.add(chDef.id);
        missingChannels.push({ id: chDef.id, name: chDef.fallbackName, category: chDef.category });
        if (chDef.category === 'oyun_ses') {
          missingGameVoiceChannels.push({ id: chDef.id, name: chDef.fallbackName });
        }
        continue;
      }

      const targetCacheHasEntries =
        targetGuild.channels?.cache &&
        typeof targetGuild.channels.cache.size === 'number' &&
        targetGuild.channels.cache.size > 0;
      let liveCh = targetGuild.channels?.cache?.get?.(chDef.id) || null;
      if (!liveCh && !targetCacheHasEntries && typeof targetGuild.channels?.fetch === 'function') {
        liveCh = await targetGuild.channels.fetch(chDef.id).catch(() => null);
      }

      if (!liveCh) {
        this.missingChannelIds.add(chDef.id);
        missingChannels.push({ id: chDef.id, name: chDef.fallbackName, category: chDef.category });
        if (chDef.category === 'oyun_ses') {
          missingGameVoiceChannels.push({ id: chDef.id, name: chDef.fallbackName });
        }
        continue;
      }

      if (liveCh.name) {
        this.liveChannelNames.set(chDef.id, String(liveCh.name));
      }

      const typeOk = matchesExpectedChannelType(liveCh, chDef.type);
      if (!typeOk) {
        this.typeMismatchChannelIds.add(chDef.id);
        typeMismatches.push({ id: chDef.id, name: liveCh.name || chDef.fallbackName, expected: chDef.type, actual: liveCh.type });
      }

      const targetBotMember =
        targetGuild.members?.me ||
        (botUserId ? targetGuild.members?.cache?.get?.(botUserId) : null) ||
        guild.members?.me ||
        null;
      let botCanView = true;
      if (targetBotMember && typeof liveCh.permissionsFor === 'function') {
        const perms = liveCh.permissionsFor(targetBotMember);
        if (perms && typeof perms.has === 'function' && !perms.has(PermissionFlagsBits.ViewChannel)) {
          botCanView = false;
        }
      }

      if (!botCanView) {
        this.inaccessibleChannelIds.add(chDef.id);
        inaccessibleChannels.push({ id: chDef.id, name: liveCh.name || chDef.fallbackName });
        continue;
      }

      if (typeOk) validCount += 1;
    }

    // Audience rollerinin (STAFF / MANAGEMENT / DEVELOPER) sunucuda varlığını doğrula (sabit adı + kimliğiyle)
    const roleGroups = [
      ['AI.STAFF_ROLE_IDS', aiCfg.STAFF_ROLE_IDS || []],
      ['AI.MANAGEMENT_ROLE_IDS', aiCfg.MANAGEMENT_ROLE_IDS || []],
      ['AI.DEVELOPER_ROLE_IDS', aiCfg.DEVELOPER_ROLE_IDS || []],
    ];
    const missingRoleDetails = [];
    if (guild.roles?.cache) {
      for (const [keyName, list] of roleGroups) {
        list.forEach((rid, idx) => {
          const cleanId = String(rid);
          if (!guild.roles.cache.has(cleanId)) {
            if (!missingRoleIds.includes(cleanId)) missingRoleIds.push(cleanId);
            missingRoleDetails.push(`Bulunamayan rol: ${keyName}[${idx}] = ${cleanId}`);
          }
        });
      }
    }

    this.validationSummary = {
      validated: true,
      lastValidatedAt: now,
      totalChannels: this.channels.length,
      validChannels: validCount,
      missingChannels,
      typeMismatches,
      inaccessibleChannels,
      missingGameVoiceChannels,
      missingRoleIds,
      missingRoleDetails,
    };

    if (logger && (missingChannels.length > 0 || typeMismatches.length > 0 || inaccessibleChannels.length > 0)) {
      logger.warn(
        `[PİYADE AI REGISTRY UYARI] ${validCount}/${this.channels.length} kanal geçerli (eksik=${missingChannels.length}, tür-uyuşmazlığı=${typeMismatches.length}, erişimsiz=${inaccessibleChannels.length}).`
      );
    }
    if (logger && missingRoleIds.length > 0) {
      logger.warn(
        `[PİYADE AI ROL UYARI] Yapılandırılmış ${missingRoleIds.length} yetkili/yönetim rolü sunucuda bulunamadı: ${missingRoleDetails.join(' | ')}`
      );
    }

    return this.validationSummary;
  }

  /**
   * Bir üyenin kayıt defterindeki kanalları GERÇEKTEN görüp göremediğini (ViewChannel)
   * 60 saniyelik kullanıcı bazlı önbellekle hesaplar.
   */
  async resolveMemberChannelVisibility(guild, member, viewerAccess = null) {
    this.ensureLoaded();
    const uid = String(member?.id || member?.user?.id || '');
    const ttlMs = Math.max(1000, Number(this.getConfig()?.CHANNEL_VISIBILITY_CACHE_TTL_MS ?? 60000));
    const now = this.now();

    if (uid) {
      const cached = this.userVisibilityCache.get(uid);
      if (cached && now - cached.at < ttlMs) {
        return cached.map;
      }
    }

    const visMap = new Map();
    const access = viewerAccess || resolveViewerAccess(member, this.getConfig());

    for (const chDef of this.channels) {
      // Yetkisi yetmeyen staff/management/developer kanalı her zaman görünmez (kodda zorlanır!)
      if (!isAudiencePermitted(chDef.audience, access)) {
        visMap.set(chDef.id, false);
        continue;
      }

      // Silinmiş veya botun göremediği kanal önerilmez
      if (this.missingChannelIds.has(chDef.id) || this.inaccessibleChannelIds.has(chDef.id)) {
        visMap.set(chDef.id, false);
        continue;
      }

      // Kayıt kanalı özel kuralı: kayıtlı üyede GÖRÜNMEZ
      if (chDef.audience === 'unregistered' && access.isRegistered && !access.isManagement) {
        visMap.set(chDef.id, false);
        continue;
      }

      if (!guild || !member) {
        visMap.set(chDef.id, chDef.audience === 'public' || chDef.audience === 'registered');
        continue;
      }

      const targetGuildId = this.getExpectedGuildIdForChannel(chDef.id);
      const isCrossGuild = String(targetGuildId) !== String(guild.id);
      let targetGuild = guild;
      if (isCrossGuild) {
        if (guild.client?.guilds?.cache) {
          targetGuild = guild.client.guilds.cache.get(targetGuildId) || null;
        } else if (!guild.channels?.cache?.get?.(chDef.id)) {
          targetGuild = null;
        }
      }

      if (!targetGuild) {
        // Yönetim sunucusu istemci önbelleğinde yoksa ama ana sunucu yetkisi doğrulandıysa URL paylaşımı engellenmez
        visMap.set(chDef.id, isCrossGuild);
        continue;
      }

      const cacheHasEntries =
        targetGuild.channels?.cache &&
        typeof targetGuild.channels.cache.size === 'number' &&
        targetGuild.channels.cache.size > 0;
      let liveCh = targetGuild.channels?.cache?.get?.(chDef.id) || null;
      if (!liveCh && !cacheHasEntries && typeof targetGuild.channels?.fetch === 'function') {
        liveCh = await targetGuild.channels.fetch(chDef.id).catch(() => null);
      }

      if (!liveCh) {
        visMap.set(chDef.id, false);
        continue;
      }

      let permTargetMember = member;
      if (isCrossGuild && uid && targetGuild !== guild) {
        permTargetMember =
          targetGuild.members?.cache?.get?.(uid) ||
          (typeof targetGuild.members?.fetch === 'function'
            ? await targetGuild.members.fetch(uid).catch(() => null)
            : null);
        if (!permTargetMember) {
          // Ana sunucu rolüne göre yetkili üye henüz yönetim sunucusu önbelleğinde yoksa yetkili bilgisini görebilir
          visMap.set(chDef.id, true);
          continue;
        }
      }

      if (typeof liveCh.permissionsFor === 'function') {
        const perms = liveCh.permissionsFor(permTargetMember);
        if (perms && typeof perms.has === 'function') {
          visMap.set(chDef.id, Boolean(perms.has(PermissionFlagsBits.ViewChannel)));
          continue;
        }
      }

      visMap.set(chDef.id, true);
    }

    if (uid) {
      this.userVisibilityCache.set(uid, { at: now, map: visMap });
      if (this.userVisibilityCache.size > 500) {
        this.userVisibilityCache.delete(this.userVisibilityCache.keys().next().value);
      }
    }

    return visMap;
  }

  clearVisibilityCache(userId = null) {
    if (userId) this.userVisibilityCache.delete(String(userId));
    else this.userVisibilityCache.clear();
  }

  /**
   * Sorgu niyetini analiz eder: gezinme/kanal niyeti, kural sorusu, "tüm kuralları listele",
   * yetkili/yönetim bölümü sorusu.
   */
  detectQueryIntent(query) {
    const str = String(query || '');
    const isNavIntent = NAV_INTENT_REGEX.test(str);
    const isFullRulesRequest = RULES_LIST_ALL_REGEX.test(str);
    const isRulesIntent = isFullRulesRequest || RULES_INTENT_REGEX.test(str);
    const asksStaffSection = STAFF_SECTION_QUERY_REGEX.test(str);
    const asksManagementSection = MANAGEMENT_SECTION_QUERY_REGEX.test(str);
    return {
      isNavIntent,
      isFullRulesRequest,
      isRulesIntent,
      asksStaffSection,
      asksManagementSection,
    };
  }

  /**
   * Sorgu için audience ve görünürlük süzgecinden geçmiş en ilgili kanal + site kartlarını seçer.
   */
  searchCards(
    query,
    {
      viewerAccess = null,
      visibilityMap = null,
      lang = 'tr',
      maxCards = 6,
    } = {}
  ) {
    this.ensureLoaded();
    const isEn = lang === 'en';
    const qNorm = normalizeText(query);
    const qTokens = new Set(tokenizeForSearch(query, { expandSynonyms: true }));
    if (qTokens.size === 0) return [];

    const scored = [];

    // 1. Kanal kartları
    for (const ch of this.channels) {
      // KESİN ZORLAMA: yetkisi olmayan kişi için staff/management/developer kartı ASLA üretilmez!
      if (!isAudiencePermitted(ch.audience, viewerAccess)) continue;
      if (this.missingChannelIds.has(ch.id)) continue;

      const liveName = this.getChannelDisplayName(ch);
      const kwList = [...(ch.keywords?.tr || []), ...(ch.keywords?.en || [])];
      const searchCorpus = normalizeText(
        `${liveName} ${ch.fallbackName} ${ch.summary?.tr || ''} ${ch.summary?.en || ''} ${ch.whenToUse?.tr || ''} ${ch.whenToUse?.en || ''} ${kwList.join(' ')} ${(ch.relatedCommands || []).join(' ')}`
      );

      let score = 0;
      for (const kw of kwList) {
        const kwNorm = normalizeText(kw);
        if (!kwNorm) continue;
        if (qNorm.includes(kwNorm)) {
          score += kwNorm.includes(' ') ? 5.0 : 3.2;
        }
      }

      const nameNorm = normalizeText(liveName);
      if (nameNorm && qNorm.includes(nameNorm)) {
        score += 5.5;
      }

      for (const tok of qTokens) {
        if (searchCorpus.includes(tok)) {
          score += 1.0;
        }
      }

      // Ses kanalları genel sorusunda tüm temel ses kanallarına küçük destek
      if (ch.category === 'ses' && /\b(ses\s+kanal|voice\s+channel|salon|afk|ozel\s+oda|özel\s+oda)\b/i.test(query)) {
        score += 2.5;
      }

      if (score < 2.2) continue;

      const isVisible = visibilityMap ? Boolean(visibilityMap.get(ch.id)) : ch.audience !== 'unregistered';
      const isUnregisteredOnly = ch.audience === 'unregistered';
      const canLink = isVisible && !(isUnregisteredOnly && viewerAccess?.isRegistered && !viewerAccess?.isManagement);

      let visibilityNote = '';
      if (!canLink) {
        if (isUnregisteredOnly) {
          visibilityNote = isEn
            ? 'Hidden after registration (visible only to Unregistered members; do not output a link).'
            : 'Kayıt olduktan sonra gizlenir (yalnızca Kayıtsız üyelere görünür; bağlantı verme).';
        } else {
          visibilityNote = isEn
            ? 'Member currently cannot view this channel (do not output a link; suggest asking staff about roles/permissions).'
            : 'Üye bu kanalı şu an göremiyor (bağlantı verme; rol/izinler için yetkililere sorabileceğini belirt).';
        }
      }

      const channelGuildId = this.getExpectedGuildIdForChannel(ch.id);
      const isExternalGuild = String(channelGuildId) !== String(this.getGuildIdValue());

      scored.push({
        kind: 'channel',
        id: ch.id,
        guildId: channelGuildId,
        isExternalGuild,
        score,
        audience: ch.audience,
        category: ch.category,
        type: ch.type,
        name: liveName,
        canLink,
        url: canLink ? this.getChannelUrl(ch.id) : null,
        summary: isEn ? ch.summary?.en || ch.summary?.tr : ch.summary?.tr || ch.summary?.en,
        features: isEn ? ch.features?.en || ch.features?.tr || [] : ch.features?.tr || ch.features?.en || [],
        whenToUse: isEn ? ch.whenToUse?.en || ch.whenToUse?.tr : ch.whenToUse?.tr || ch.whenToUse?.en,
        notes: isEn ? ch.notes?.en || '' : ch.notes?.tr || '',
        visibilityNote,
      });
    }

    // 2. Site sayfası kartları
    for (const pg of this.pages) {
      if (!isAudiencePermitted(pg.audience, viewerAccess)) continue;

      const kwList = [...(pg.keywords?.tr || []), ...(pg.keywords?.en || [])];
      const searchCorpus = normalizeText(
        `${pg.path} ${pg.title?.tr || ''} ${pg.title?.en || ''} ${pg.summary?.tr || ''} ${pg.summary?.en || ''} ${kwList.join(' ')}`
      );

      let score = 0;
      if (pg.path !== '/' && qNorm.includes(pg.path.toLowerCase())) {
        score += 6.0;
      }
      for (const kw of kwList) {
        const kwNorm = normalizeText(kw);
        if (!kwNorm) continue;
        if (qNorm.includes(kwNorm)) {
          score += kwNorm.includes(' ') ? 4.5 : 2.8;
        }
      }
      for (const tok of qTokens) {
        if (searchCorpus.includes(tok)) {
          score += 0.9;
        }
      }

      // Temel 5 sayfa site genel sorusunda öne çıksın
      const coreSitePaths = new Set(['/', '/kurallar', '/profil', '/sunucular', '/sohbet']);
      if (coreSitePaths.has(pg.path) && /\b(site|web\s*sitesi|website|sayfa|sayfalar)\b/i.test(query)) {
        score += 2.6;
      }

      if (score < 2.2) continue;

      scored.push({
        kind: 'site',
        id: pg.path,
        path: pg.path,
        score,
        audience: pg.audience,
        title: isEn ? pg.title?.en || pg.title?.tr : pg.title?.tr || pg.title?.en,
        url: this.getPageUrl(pg.path),
        summary: isEn ? pg.summary?.en || pg.summary?.tr : pg.summary?.tr || pg.summary?.en,
        accessNote: isEn ? pg.accessNote?.en || pg.accessNote?.tr : pg.accessNote?.tr || pg.accessNote?.en,
      });
    }

    scored.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
    return scored.slice(0, Math.max(1, maxCards));
  }

  /**
   * Seçilen kartları sistem istemine eklenecek kompakt <kanal_ve_site_kartlari> bloğuna çevirir.
   */
  formatCardsBlock(cards = [], { maxChars = 2400 } = {}) {
    if (!Array.isArray(cards) || cards.length === 0) return '';
    const lines = [];
    let used = 0;

    for (const c of cards) {
      let line;
      if (c.kind === 'channel') {
        // K3: Yönetim sunucusundaki kanallarda <#id> çalışmadığı için yalnızca tam bağlantı yazılır
        const ref = c.canLink
          ? c.isExternalGuild
            ? `**${c.name}** (${c.url})`
            : `<#${c.id}> (${c.url})`
          : `${c.name} [BAĞLANTI VERME]`;
        const feat = Array.isArray(c.features) && c.features.length > 0 ? ` Özellik: ${c.features.join(' ')}` : '';
        const vis = c.visibilityNote ? ` Durum: ${c.visibilityNote}` : '';
        const note = c.notes ? ` Not: ${c.notes}` : '';
        line = `- [Kanal/${c.category}] ${ref}: ${c.summary}${feat}${vis}${note}`;
      } else {
        const acc = c.accessNote ? ` Erişim: ${c.accessNote}` : '';
        line = `- [Site] ${c.title} (${c.url}): ${c.summary}${acc}`;
      }

      if (used + line.length + 1 > maxChars && lines.length > 0) break;
      lines.push(line);
      used += line.length + 1;
    }

    if (lines.length === 0) return '';
    return `<kanal_ve_site_kartlari>\n${lines.join('\n')}\n</kanal_ve_site_kartlari>`;
  }

  /**
   * Çıktı temizleme için tek bir kanal kimliğinin kullanıcıya link/etiket olarak verilip verilemeyeceğini doğrular.
   */
  validateChannelLinkForViewer(channelId, { viewerAccess = null, visibilityMap = null } = {}) {
    this.ensureLoaded();
    const cid = String(channelId || '').trim();
    const ch = this.channelById.get(cid);
    if (!ch) {
      return { allowed: false, reason: 'UNKNOWN_CHANNEL', fallbackLabel: '[kanal]' };
    }
    if (!isAudiencePermitted(ch.audience, viewerAccess)) {
      // Yetkili kanal adı bile yetkili olmayana ASLA sızdırılmaz!
      return { allowed: false, reason: 'AUDIENCE_DENIED', fallbackLabel: '[kanal]' };
    }
    if (this.missingChannelIds.has(cid)) {
      return { allowed: false, reason: 'MISSING_IN_GUILD', fallbackLabel: this.getChannelDisplayName(ch) };
    }
    if (ch.audience === 'unregistered' && viewerAccess?.isRegistered && !viewerAccess?.isManagement) {
      return { allowed: false, reason: 'HIDDEN_FOR_REGISTERED', fallbackLabel: this.getChannelDisplayName(ch) };
    }
    if (visibilityMap && visibilityMap.has(cid) && visibilityMap.get(cid) === false) {
      return { allowed: false, reason: 'NO_VIEW_PERMISSION', fallbackLabel: this.getChannelDisplayName(ch) };
    }
    return { allowed: true, reason: 'OK', channel: ch, name: this.getChannelDisplayName(ch) };
  }

  /**
   * Çıktı temizleme için SITE_BASE_URL bağlantısının site.json kayıtları ve viewer audience'ı ile uyumunu doğrular.
   */
  validateSiteUrlForViewer(rawUrl, { viewerAccess = null } = {}) {
    this.ensureLoaded();
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'INVALID_URL' };
    }
    const base = new URL(this.getSiteBaseUrl());
    if (parsed.origin.toLowerCase() !== base.origin.toLowerCase()) {
      return { allowed: false, reason: 'FOREIGN_ORIGIN' };
    }

    // Dil öneki (/tr/... veya /en/...) varsa soyarak gerçek rota yolunu bul
    let pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const langPrefixMatch = pathname.match(/^\/(tr|en)(\/.*)?$/i);
    if (langPrefixMatch) {
      pathname = (langPrefixMatch[2] || '/').replace(/\/+$/, '') || '/';
    }

    // Tam yol eşleşmesi veya izinli alt yol (örn. /yasal/*)
    let matched = this.pageByPath.get(pathname) || null;
    if (!matched) {
      // En uzun önek eşleşmesi (yalnızca / dışındaki tanımlı yollar için, örn. /yonetim/uyeler/123 -> /yonetim/uyeler)
      for (const pg of this.pages) {
        if (pg.path === '/') continue;
        if (pathname.startsWith(`${pg.path}/`)) {
          if (!matched || pg.path.length > matched.path.length) {
            matched = pg;
          }
        }
      }
    }

    if (!matched) {
      return { allowed: false, reason: 'UNREGISTERED_SITE_PATH' };
    }
    if (!isAudiencePermitted(matched.audience, viewerAccess)) {
      return { allowed: false, reason: 'SITE_AUDIENCE_DENIED' };
    }

    return { allowed: true, reason: 'OK', page: matched };
  }

  /**
   * [📍 Kanal Rehberi] düğmesi için kullanıcının GÖREBİLDİĞİ kanalları ve erişebildiği temel site
   * bağlantılarını gruplanmış olarak döndürür (modele gitmez, kota harcamaz).
   */
  getGuideGroupsForViewer({ viewerAccess = null, visibilityMap = null, lang = 'tr' } = {}) {
    this.ensureLoaded();
    const isEn = lang === 'en';

    const general = [];
    const voice = [];
    const gameVoice = [];
    const staff = [];

    for (const ch of this.channels) {
      const check = this.validateChannelLinkForViewer(ch.id, { viewerAccess, visibilityMap });
      if (!check.allowed) continue;
      const summary = isEn ? ch.summary?.en || ch.summary?.tr : ch.summary?.tr || ch.summary?.en;
      const isExternalGuild =
        String(this.getExpectedGuildIdForChannel(ch.id)) !== String(this.getGuildIdValue());
      const chUrl = this.getChannelUrl(ch.id);
      const item = {
        id: ch.id,
        name: check.name,
        url: chUrl,
        mention: isExternalGuild ? `**${check.name}** (<${chUrl}>)` : `<#${ch.id}>`,
        summary,
        audience: ch.audience,
      };
      if (ch.category === 'genel') general.push(item);
      else if (ch.category === 'ses') voice.push(item);
      else if (ch.category === 'oyun_ses') gameVoice.push(item);
      else if (ch.category === 'yetkili') staff.push(item);
    }

    const corePaths = ['/', '/kurallar', '/profil', '/sunucular', '/sohbet'];
    const siteLinks = [];
    for (const p of corePaths) {
      const pg = this.pageByPath.get(p);
      if (!pg || !isAudiencePermitted(pg.audience, viewerAccess)) continue;
      siteLinks.push({
        path: pg.path,
        title: isEn ? pg.title?.en || pg.title?.tr : pg.title?.tr || pg.title?.en,
        url: this.getPageUrl(pg.path),
        summary: isEn ? pg.summary?.en || pg.summary?.tr : pg.summary?.tr || pg.summary?.en,
      });
    }

    const staffSiteLinks = [];
    if (viewerAccess?.isStaff || viewerAccess?.isManagement || viewerAccess?.isDeveloper) {
      for (const pg of this.pages) {
        if (!['staff', 'management', 'developer'].includes(pg.audience)) continue;
        if (!isAudiencePermitted(pg.audience, viewerAccess)) continue;
        staffSiteLinks.push({
          path: pg.path,
          title: isEn ? pg.title?.en || pg.title?.tr : pg.title?.tr || pg.title?.en,
          url: this.getPageUrl(pg.path),
          summary: isEn ? pg.summary?.en || pg.summary?.tr : pg.summary?.tr || pg.summary?.en,
        });
      }
    }

    return {
      general,
      voice,
      gameVoice,
      siteLinks,
      staff,
      staffSiteLinks,
    };
  }
}

const knowledgeRegistry = new KnowledgeRegistry();

module.exports = knowledgeRegistry;
module.exports.KnowledgeRegistry = KnowledgeRegistry;
module.exports.resolveViewerAccess = resolveViewerAccess;
module.exports.isAudiencePermitted = isAudiencePermitted;
module.exports.resolvePlaceholders = resolvePlaceholders;
module.exports.buildGameVoiceChannelEntries = buildGameVoiceChannelEntries;
