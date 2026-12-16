const fs = require('fs');
const path = require('path');

// Railway Kalıcı Disk (Volume) veya Yerel data klasörü desteği
const DATA_DIR =
  process.env.DATA_DIR ||
  (fs.existsSync('/app/data') ? '/app/data' : path.join(__dirname, '..', '..', 'data'));
const DB_PATH = path.join(DATA_DIR, 'database.json');

/**
 * Europe/Istanbul saat dilimine göre geçerli yılı ve ayı 'YYYY-MM' biçiminde döndürür.
 */
function getCurrentIstanbulMonth(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Istanbul',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(d);
  const year = parts.find((p) => p.type === 'year')?.value || String(d.getUTCFullYear());
  const month = parts.find((p) => p.type === 'month')?.value || String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Belirtilen IANA saat dilimine göre takvim gününü 'YYYY-MM-DD' biçiminde döndürür (sabit +3 varsaymaz).
 */
function getCurrentIstanbulDay(date = new Date(), timeZone = 'Europe/Istanbul') {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const year = parts.find((p) => p.type === 'year')?.value || String(d.getUTCFullYear());
  const month = parts.find((p) => p.type === 'month')?.value || String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = parts.find((p) => p.type === 'day')?.value || String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

class DatabaseManager {
  constructor() {
    const initialMonth = getCurrentIstanbulMonth();
    const initialDay = getCurrentIstanbulDay();
    this._dirty = false;
    this.lastSaveOk = true;
    this.lastSaveAt = null;
    this.lastSaveError = null;
    this._saveListeners = new Set();
    this.data = {
      registrations: [],
      activeApplications: {},
      rejectedApplications: {},
      helpPanelMessageId: null,       // Acil yardım paneli mesaj ID'si
      tryoutStats: {},                // { [userId]: { userId, roleId, level, formCount, lastUpdated } }
      tryoutForms: {},                // { [formCode]: { formCode, userId, staffId, previousRoleId, previousLevel, newRoleId, newLevel, description, improvements, resultMessageId, resultChannelId, createdAt, cancelled } }
      tryoutLeaderboardMessageId: null, // Tryout sıralama tablosu mesaj ID'si
      profanityStats: {},             // { [userId]: { userId, count, lastAt } }
      warningRoles: {},               // Otomatik oluşturulan Uyarı / Yetkili Uyarı rol ID'leri
      warningStats: {},               // { [userId]: { userId, points, tier, staffWarnings, totalWarnings, lastWarnedAt, suspendedUntil } }
      warnings: {},                   // { [warnId]: { id, type, userId, staffId, ruleCode, reason, ... } }
      languagePrefs: {},              // { [userId]: { lang: 'tr'|'en', source: 'manual'|'legacy', updatedAt } }
      localeHints: {},                // { [userId]: 'tr' | 'en' } (Discord istemci dilinden türetilen son ipucu)
      englishRoleId: null,            // Otomatik veya tanımlı 🇬🇧 English rolü ID'si
      lockedChannels: {},             // { [channelId]: { channelId, lockedBy, lockedAt, overwrites: [...] } }
      feedback: [],                   // [{ id, userId, usernameSnapshot, message, page, lang, createdAt, status, channelId, messageId }]
      clanRoles: [],                  // [{ id, roleId, name, normalized, compact, aliases: [], source: 'bot'|'adopted'|'manual', createdBy, createdAt }]
      knownClans: [],                 // [{ id, name, normalized, compact, type: 'ally'|'enemy', createdBy, createdAt, updatedAt }]
      clanPanelMessageId: null,       // Dost/Düşman klan paneli mesaj ID'si
      clanPanelChannelId: null,       // Dost/Düşman klan paneli kanal ID'si
      activityPrefs: {},              // { [userId]: { tracking: boolean, autoMove: boolean, returnToLobby: boolean } } (yalnızca varsayılandan farklı olanlar)
      activityStats: {                // Yalnızca bu ayın oyun başına toplam saniyesi (geçmiş/zaman çizelgesi YOK)
        month: initialMonth,
        users: {},
      },
      activityVoice: {                // Yalnızca bu ayın ses kanalı toplam saniyesi (oturum geçmişi YOK)
        month: initialMonth,
        users: {},
      },
      activityMeta: {                 // İlk duyurular, genel aktarma anahtarı ve son sıfırlanan ay bilgisi
        announcedAt: null,
        returnAnnouncedAt: null,
        manualAnnouncedAt: null,
        voiceRoleAnnouncedAt: null,
        voiceAnnouncedAt: null,
        lastResetMonth: initialMonth,
        globalTransfer: {
          enabled: true,
          updatedAt: null,
          updatedBy: null,
        },
      },
      activityManual: {               // Mobil /oyun komutuyla bugün alınmış manuel aktiflik rolleri (00:00'da silinir; geçmiş DEĞİLDİR)
        day: initialDay,
        users: {},
      },
      activityAllTime: {              // Anonim sunucu geneli tüm zamanlar oyun toplamları (kullanıcı ID'si tutulmaz)
        since: Date.now(),
        games: {},
      },
      siteRobloxClaims: {},           // Site Google üyelerinin Roblox hesabı sahiplenmeleri: { [robloxId]: { ownerRef, at } }
      siteApplications: {},           // Site Google üyelerinin yetkili onay-red başvuruları: { [applicationId]: { ... } }
      privateRooms: {                 // Özel Oda (Private Rooms) kalıcı kayıtları (rooms, requests, prompts)
        rooms: {},
        requests: {},
        prompts: {},
      },
      ai: {                           // Piyade AI kalıcı kayıtları (SOHBET İÇERİĞİ ASLA SAKLANMAZ)
        settings: {
          enabled: null,              // null = config.AI.ENABLED varsayılanı
          imageEnabled: null,         // null = config.AI.IMAGE_ENABLED (false)
          updatedAt: null,
          updatedBy: null,
        },
        threads: {},                  // { [threadId]: { threadId, ownerId, createdAt, lastActiveAt, messageCount } }
        consents: {},                 // { [userId]: { version, at } }
        bans: {},                     // { [userId]: { until: number|null, strikes, updatedAt } }
        dailyCounters: {              // Kimliksiz günlük sayaçlar (Europe/Istanbul 00:00'da sıfırlanır)
          day: initialDay,
          requests: 0,
          tokens: 0,
          images: 0,
          errors: 0,
          refusals: 0,
          rateLimited: 0,
          violations: 0,
          secretSanitized: 0,
        },
        knowledgeMeta: {
          version: null,
          chunkCount: 0,
          updatedAt: null,
        },
        modelChainCache: {            // Kimliksiz son bilinen keşfedilmiş model listesi
          models: [],
          updatedAt: null,
        },
      },
      shopierState: {                 // Shopier sipariş bildirimi kalıcı durumu (KİŞİSEL VERİ TUTULMAZ)
        initializedAt: null,
        lastPollAt: null,
        lastPollOk: null,
        lastError: null,
        webhook: {
          id: null,
          url: null,
          secret: null,
          createdAt: null,
          lastEventAt: null,
          subscriptions: {},
          seenWebhookIds: {},
        },
        orders: {},
        queue: [],
      },
      youtubeState: this._normalizeYoutubeState(null), // YouTube video duyurusu kalıcı durumu (herkese açık veri)
    };
    this.init();
  }

  init() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }

      if (fs.existsSync(DB_PATH)) {
        const fileContent = fs.readFileSync(DB_PATH, 'utf-8');
        const parsed = JSON.parse(fileContent);

        // Eski klan ve tryout verileri için ilk seferlik legacy yedekleme
        const legacyKeys = [
          'tryoutStats',
          'tryoutForms',
          'tryoutLeaderboardMessageId',
          'helpPanelMessageId',
          'clanRoles',
          'knownClans',
          'clanPanelMessageId',
          'clanPanelChannelId',
        ];
        const hasLegacyData = legacyKeys.some((k) => {
          const val = parsed[k];
          if (!val) return false;
          if (Array.isArray(val)) return val.length > 0;
          if (typeof val === 'object') return Object.keys(val).length > 0;
          return true;
        });

        if (hasLegacyData) {
          try {
            const files = fs.readdirSync(DATA_DIR);
            const hasLegacyBackup = files.some((f) => f.startsWith('database.legacy-') && f.endsWith('.json'));
            if (!hasLegacyBackup) {
              const nowStr = new Date().toISOString().replace(/[:.]/g, '-');
              const legacyPath = path.join(DATA_DIR, `database.legacy-${nowStr}.json`);
              fs.copyFileSync(DB_PATH, legacyPath);
              console.log(`[DATABASE] Eski klan/tryout verilerinin ilk seferlik yedeği alındı: ${legacyPath}`);
            }
          } catch (legacyErr) {
            console.warn('[DATABASE] Legacy yedeği oluşturulurken hata:', legacyErr.message);
          }
        }

        // Eski dil verilerini (languagePrefs ve varsa userLang) veri kaybı olmadan normalize ederek yükle
        const mergedRawLangs = {
          ...(parsed.userLang && typeof parsed.userLang === 'object' ? parsed.userLang : {}),
          ...(parsed.languagePrefs && typeof parsed.languagePrefs === 'object' ? parsed.languagePrefs : {}),
        };
        const normalizedLanguagePrefs = {};
        for (const [uid, rawVal] of Object.entries(mergedRawLangs)) {
          const norm = this.normalizeUserLangEntry(rawVal);
          if (norm) normalizedLanguagePrefs[String(uid)] = norm;
        }

        const normalizedLocaleHints = {};
        if (parsed.localeHints && typeof parsed.localeHints === 'object') {
          for (const [uid, hint] of Object.entries(parsed.localeHints)) {
            if (hint === 'tr' || hint === 'en') {
              normalizedLocaleHints[String(uid)] = hint;
            }
          }
        }

        // Oyun etkinliği tercihlerini normalize et (yalnızca varsayılandan farklı olanlar saklanır)
        const normalizedActivityPrefs = {};
        if (parsed.activityPrefs && typeof parsed.activityPrefs === 'object') {
          for (const [uid, pref] of Object.entries(parsed.activityPrefs)) {
            if (!pref || typeof pref !== 'object') continue;
            const tracking = pref.tracking !== false;
            const autoMove = pref.autoMove !== false;
            const returnToLobby = pref.returnToLobby !== false;
            if (!tracking || !autoMove || !returnToLobby) {
              normalizedActivityPrefs[String(uid)] = { tracking, autoMove, returnToLobby };
            }
          }
        }

        // Oyun etkinliği aylık toplam saniye istatistiklerini yükle (geçmiş/oturum kaydı olmadan)
        const fallbackMonth = getCurrentIstanbulMonth();
        const rawStats =
          parsed.activityStats && typeof parsed.activityStats === 'object'
            ? parsed.activityStats
            : {};
        const statsMonth =
          typeof rawStats.month === 'string' && /^\d{4}-\d{2}$/.test(rawStats.month)
            ? rawStats.month
            : fallbackMonth;
        const normalizedActivityUsers = {};
        if (rawStats.users && typeof rawStats.users === 'object') {
          for (const [uid, userObj] of Object.entries(rawStats.users)) {
            if (!userObj || typeof userObj !== 'object' || !userObj.games || typeof userObj.games !== 'object') {
              continue;
            }
            const cleanGames = {};
            for (const [gid, rawSec] of Object.entries(userObj.games)) {
              const sec = Math.floor(Number(rawSec));
              if (gid && Number.isFinite(sec) && sec > 0) {
                cleanGames[String(gid)] = sec;
              }
            }
            if (Object.keys(cleanGames).length > 0) {
              normalizedActivityUsers[String(uid)] = { games: cleanGames };
            }
          }
        }

        // Ses kanalı aylık toplam saniye istatistiklerini yükle (oturum geçmişi olmadan)
        const rawVoice =
          parsed.activityVoice && typeof parsed.activityVoice === 'object'
            ? parsed.activityVoice
            : {};
        const voiceMonth =
          typeof rawVoice.month === 'string' && /^\d{4}-\d{2}$/.test(rawVoice.month)
            ? rawVoice.month
            : statsMonth;
        const normalizedVoiceUsers = {};
        if (rawVoice.users && typeof rawVoice.users === 'object') {
          for (const [uid, rawSec] of Object.entries(rawVoice.users)) {
            const sec = Math.floor(Number(rawSec));
            if (uid && Number.isFinite(sec) && sec > 0) {
              normalizedVoiceUsers[String(uid)] = sec;
            }
          }
        }
        const normalizedActivityVoice = {
          month: voiceMonth,
          users: normalizedVoiceUsers,
        };

        const rawMeta =
          parsed.activityMeta && typeof parsed.activityMeta === 'object'
            ? parsed.activityMeta
            : {};
        const rawGlobalTransfer =
          rawMeta.globalTransfer && typeof rawMeta.globalTransfer === 'object'
            ? rawMeta.globalTransfer
            : {};
        const normalizedActivityMeta = {
          announcedAt:
            typeof rawMeta.announcedAt === 'number' && Number.isFinite(rawMeta.announcedAt)
              ? rawMeta.announcedAt
              : null,
          returnAnnouncedAt:
            typeof rawMeta.returnAnnouncedAt === 'number' && Number.isFinite(rawMeta.returnAnnouncedAt)
              ? rawMeta.returnAnnouncedAt
              : null,
          manualAnnouncedAt:
            typeof rawMeta.manualAnnouncedAt === 'number' && Number.isFinite(rawMeta.manualAnnouncedAt)
              ? rawMeta.manualAnnouncedAt
              : null,
          voiceRoleAnnouncedAt:
            typeof rawMeta.voiceRoleAnnouncedAt === 'number' && Number.isFinite(rawMeta.voiceRoleAnnouncedAt)
              ? rawMeta.voiceRoleAnnouncedAt
              : null,
          voiceAnnouncedAt:
            typeof rawMeta.voiceAnnouncedAt === 'number' && Number.isFinite(rawMeta.voiceAnnouncedAt)
              ? rawMeta.voiceAnnouncedAt
              : null,
          lastResetMonth:
            typeof rawMeta.lastResetMonth === 'string' && /^\d{4}-\d{2}$/.test(rawMeta.lastResetMonth)
              ? rawMeta.lastResetMonth
              : statsMonth,
          globalTransfer: {
            enabled: rawGlobalTransfer.enabled !== false,
            updatedAt:
              typeof rawGlobalTransfer.updatedAt === 'number' &&
              Number.isFinite(rawGlobalTransfer.updatedAt)
                ? rawGlobalTransfer.updatedAt
                : null,
            updatedBy: rawGlobalTransfer.updatedBy ? String(rawGlobalTransfer.updatedBy) : null,
          },
        };

        // Mobil /oyun komutuyla bugün alınmış manuel aktiflik rolleri (yalnızca geçerli aile işaretleri; boş kullanıcılar silinir)
        const fallbackDay = getCurrentIstanbulDay();
        const rawManual =
          parsed.activityManual && typeof parsed.activityManual === 'object'
            ? parsed.activityManual
            : {};
        const manualDay =
          typeof rawManual.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawManual.day)
            ? rawManual.day
            : fallbackDay;
        const normalizedManualUsers = {};
        if (rawManual.users && typeof rawManual.users === 'object') {
          for (const [uid, famMap] of Object.entries(rawManual.users)) {
            if (!famMap || typeof famMap !== 'object') continue;
            const cleanFams = {};
            for (const [famKey, flag] of Object.entries(famMap)) {
              if (flag === true && famKey) {
                cleanFams[String(famKey)] = true;
              }
            }
            if (Object.keys(cleanFams).length > 0) {
              normalizedManualUsers[String(uid)] = cleanFams;
            }
          }
        }
        const normalizedActivityManual = {
          day: manualDay,
          users: normalizedManualUsers,
        };

        const rawAllTime =
          parsed.activityAllTime && typeof parsed.activityAllTime === 'object'
            ? parsed.activityAllTime
            : {};
        const normalizedAllTimeGames = {};
        if (rawAllTime.games && typeof rawAllTime.games === 'object') {
          for (const [gid, rawSec] of Object.entries(rawAllTime.games)) {
            const sec = Math.floor(Number(rawSec));
            if (gid && Number.isFinite(sec) && sec > 0) {
              normalizedAllTimeGames[String(gid)] = sec;
            }
          }
        }
        const fallbackSince =
          typeof normalizedActivityMeta.announcedAt === 'number' && Number.isFinite(normalizedActivityMeta.announcedAt)
            ? normalizedActivityMeta.announcedAt
            : Date.now();
        const normalizedActivityAllTime = {
          since:
            typeof rawAllTime.since === 'number' && Number.isFinite(rawAllTime.since) && rawAllTime.since > 0
              ? rawAllTime.since
              : fallbackSince,
          games: normalizedAllTimeGames,
        };

        // Site Roblox sahiplenmeleri (siteRobloxClaims) doğrulama ve yükleme
        const normalizedSiteRobloxClaims = {};
        if (parsed.siteRobloxClaims && typeof parsed.siteRobloxClaims === 'object' && !Array.isArray(parsed.siteRobloxClaims)) {
          for (const [rawRbId, claimVal] of Object.entries(parsed.siteRobloxClaims)) {
            const cleanRbId = String(rawRbId || '').trim();
            if (!/^\d{1,20}$/.test(cleanRbId)) continue;
            if (!claimVal || typeof claimVal !== 'object') continue;
            const ownerRef = typeof claimVal.ownerRef === 'string' ? claimVal.ownerRef.trim() : '';
            if (!/^m_[A-Za-z0-9_-]{1,64}$/.test(ownerRef)) continue;
            const at =
              typeof claimVal.at === 'number' && Number.isFinite(claimVal.at) && claimVal.at > 0
                ? Math.floor(claimVal.at)
                : Date.now();
            normalizedSiteRobloxClaims[cleanRbId] = { ownerRef, at };
          }
        }

        // Site Google başvuruları (siteApplications) doğrulama ve yükleme (kişisel veri azaltma korunur)
        const normalizedSiteApplications = {};
        const validSiteAppStatuses = new Set(['pending', 'approved', 'rejected', 'withdrawn', 'expired']);
        if (
          parsed.siteApplications &&
          typeof parsed.siteApplications === 'object' &&
          !Array.isArray(parsed.siteApplications)
        ) {
          for (const [rawAppId, app] of Object.entries(parsed.siteApplications)) {
            if (!app || typeof app !== 'object') continue;
            const appId = String(app.id || rawAppId || '').trim();
            if (!/^ga_[0-9a-fA-F]{24}$/.test(appId)) continue;
            const rawApplicant = app.applicant && typeof app.applicant === 'object' ? app.applicant : null;
            const ownerRef = typeof rawApplicant?.ownerRef === 'string' ? rawApplicant.ownerRef.trim() : '';
            if (!/^m_[A-Za-z0-9_-]{1,64}$/.test(ownerRef)) continue;
            const status = validSiteAppStatuses.has(app.status) ? app.status : 'pending';
            const createdAt =
              typeof app.createdAt === 'number' && Number.isFinite(app.createdAt) && app.createdAt > 0
                ? Math.floor(app.createdAt)
                : Date.now();
            const decidedAt =
              typeof app.decidedAt === 'number' && Number.isFinite(app.decidedAt) && app.decidedAt > 0
                ? Math.floor(app.decidedAt)
                : null;
            const cleanGames = Array.isArray(app.games)
              ? app.games
                  .filter((g) => g && g.id && g.username)
                  .slice(0, 4)
                  .map((g) => ({
                    id: String(g.id).trim().toLowerCase(),
                    username: String(g.username).slice(0, 100),
                    verified: Boolean(g.verified),
                    ...(g.robloxId ? { robloxId: String(g.robloxId) } : {}),
                    ...(g.robloxProfileUrl ? { robloxProfileUrl: String(g.robloxProfileUrl) } : {}),
                  }))
              : [];

            normalizedSiteApplications[appId] = {
              id: appId,
              source: 'google',
              status,
              createdAt,
              decidedAt,
              decidedBy: app.decidedBy ? String(app.decidedBy) : null,
              reason: typeof app.reason === 'string' ? app.reason.slice(0, 300) : null,
              cardMessageId: app.cardMessageId ? String(app.cardMessageId) : null,
              cardChannelId: app.cardChannelId ? String(app.cardChannelId) : null,
              applicant: {
                ownerRef,
                nickname: typeof rawApplicant.nickname === 'string' ? rawApplicant.nickname.slice(0, 64) : '',
                accountName: typeof rawApplicant.accountName === 'string' ? rawApplicant.accountName.slice(0, 64) : '',
                ageGroup: rawApplicant.ageGroup === '13-17' ? '13-17' : '18+',
                parentConsent: Boolean(rawApplicant.parentConsent),
                lang: rawApplicant.lang === 'en' ? 'en' : 'tr',
              },
              games: cleanGames,
              robloxSnapshot:
                app.robloxSnapshot && typeof app.robloxSnapshot === 'object' && !Array.isArray(app.robloxSnapshot)
                  ? { ...app.robloxSnapshot }
                  : null,
              notes: typeof app.notes === 'string' ? app.notes.slice(0, 300) : null,
            };
          }
        }

        // Özel Oda (privateRooms) kalıcı kayıtlarını doğrula ve yükle
        const rawPrivateRooms =
          parsed.privateRooms && typeof parsed.privateRooms === 'object' && !Array.isArray(parsed.privateRooms)
            ? parsed.privateRooms
            : {};
        const normalizedPrRooms = {};
        if (rawPrivateRooms.rooms && typeof rawPrivateRooms.rooms === 'object') {
          for (const [chId, r] of Object.entries(rawPrivateRooms.rooms)) {
            if (!r || typeof r !== 'object' || !r.ownerId) continue;
            const cid = String(r.channelId || chId);
            normalizedPrRooms[cid] = {
              channelId: cid,
              ownerId: String(r.ownerId),
              name: typeof r.name === 'string' ? r.name : '',
              createdAt:
                typeof r.createdAt === 'number' && Number.isFinite(r.createdAt)
                  ? r.createdAt
                  : Date.now(),
              approved: Array.isArray(r.approved)
                ? [...new Set(r.approved.map(String).filter(Boolean))]
                : [],
            };
          }
        }
        const normalizedPrRequests = {};
        if (rawPrivateRooms.requests && typeof rawPrivateRooms.requests === 'object') {
          for (const [reqId, rq] of Object.entries(rawPrivateRooms.requests)) {
            if (!rq || typeof rq !== 'object' || !rq.channelId || !rq.requesterId || !rq.ownerId) continue;
            const id = String(rq.id || reqId);
            const allowedStatuses = ['pending', 'approved', 'rejected', 'expired'];
            normalizedPrRequests[id] = {
              id,
              channelId: String(rq.channelId),
              requesterId: String(rq.requesterId),
              ownerId: String(rq.ownerId),
              createdAt:
                typeof rq.createdAt === 'number' && Number.isFinite(rq.createdAt)
                  ? rq.createdAt
                  : Date.now(),
              messageId: rq.messageId ? String(rq.messageId) : null,
              status: allowedStatuses.includes(rq.status) ? rq.status : 'pending',
            };
          }
        }
        const normalizedPrPrompts = {};
        if (rawPrivateRooms.prompts && typeof rawPrivateRooms.prompts === 'object') {
          for (const [uid, pr] of Object.entries(rawPrivateRooms.prompts)) {
            if (!pr || typeof pr !== 'object' || !pr.messageId) continue;
            normalizedPrPrompts[String(uid)] = {
              messageId: String(pr.messageId),
              createdAt:
                typeof pr.createdAt === 'number' && Number.isFinite(pr.createdAt)
                  ? pr.createdAt
                  : Date.now(),
            };
          }
        }
        const normalizedPrivateRooms = {
          rooms: normalizedPrRooms,
          requests: normalizedPrRequests,
          prompts: normalizedPrPrompts,
        };

        // Piyade AI (ai) kalıcı kayıtlarını doğrula ve yükle (sohbet içeriği kesinlikle saklanmaz)
        const rawAi =
          parsed.ai && typeof parsed.ai === 'object' && !Array.isArray(parsed.ai)
            ? parsed.ai
            : {};
        const rawAiSettings =
          rawAi.settings && typeof rawAi.settings === 'object' ? rawAi.settings : {};
        const normalizedAiThreads = {};
        if (rawAi.threads && typeof rawAi.threads === 'object') {
          for (const [tid, t] of Object.entries(rawAi.threads)) {
            if (!t || typeof t !== 'object' || !t.ownerId) continue;
            const threadId = String(t.threadId || tid);
            normalizedAiThreads[threadId] = {
              threadId,
              ownerId: String(t.ownerId),
              createdAt:
                typeof t.createdAt === 'number' && Number.isFinite(t.createdAt)
                  ? t.createdAt
                  : Date.now(),
              lastActiveAt:
                typeof t.lastActiveAt === 'number' && Number.isFinite(t.lastActiveAt)
                  ? t.lastActiveAt
                  : Date.now(),
              messageCount:
                typeof t.messageCount === 'number' && Number.isFinite(t.messageCount) && t.messageCount >= 0
                  ? Math.floor(t.messageCount)
                  : 0,
            };
          }
        }
        const normalizedAiConsents = {};
        if (rawAi.consents && typeof rawAi.consents === 'object') {
          for (const [uid, c] of Object.entries(rawAi.consents)) {
            if (!c || typeof c !== 'object' || !c.version) continue;
            normalizedAiConsents[String(uid)] = {
              version: String(c.version),
              at: typeof c.at === 'number' && Number.isFinite(c.at) ? c.at : Date.now(),
            };
          }
        }
        const normalizedAiBans = {};
        if (rawAi.bans && typeof rawAi.bans === 'object') {
          for (const [uid, b] of Object.entries(rawAi.bans)) {
            if (!b || typeof b !== 'object') continue;
            const until =
              b.until === null
                ? null
                : typeof b.until === 'number' && Number.isFinite(b.until)
                  ? b.until
                  : null;
            normalizedAiBans[String(uid)] = {
              until,
              strikes:
                typeof b.strikes === 'number' && Number.isFinite(b.strikes) && b.strikes >= 0
                  ? Math.floor(b.strikes)
                  : 1,
              updatedAt:
                typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt)
                  ? b.updatedAt
                  : Date.now(),
            };
          }
        }
        const rawCounters =
          rawAi.dailyCounters && typeof rawAi.dailyCounters === 'object' ? rawAi.dailyCounters : {};
        const counterDay =
          typeof rawCounters.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawCounters.day)
            ? rawCounters.day
            : getCurrentIstanbulDay();
        const nonNegInt = (v) =>
          typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
        const rawKbMeta =
          rawAi.knowledgeMeta && typeof rawAi.knowledgeMeta === 'object' ? rawAi.knowledgeMeta : {};
        const rawChainCache =
          rawAi.modelChainCache && typeof rawAi.modelChainCache === 'object' ? rawAi.modelChainCache : {};
        const normalizedCachedModels = Array.isArray(rawChainCache.models)
          ? [...new Set(rawChainCache.models.map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 20)
          : [];
        const normalizedAi = {
          settings: {
            enabled: typeof rawAiSettings.enabled === 'boolean' ? rawAiSettings.enabled : null,
            imageEnabled:
              typeof rawAiSettings.imageEnabled === 'boolean' ? rawAiSettings.imageEnabled : null,
            updatedAt:
              typeof rawAiSettings.updatedAt === 'number' && Number.isFinite(rawAiSettings.updatedAt)
                ? rawAiSettings.updatedAt
                : null,
            updatedBy: rawAiSettings.updatedBy ? String(rawAiSettings.updatedBy) : null,
          },
          threads: normalizedAiThreads,
          consents: normalizedAiConsents,
          bans: normalizedAiBans,
          dailyCounters: {
            day: counterDay,
            requests: nonNegInt(rawCounters.requests),
            tokens: nonNegInt(rawCounters.tokens),
            images: nonNegInt(rawCounters.images),
            errors: nonNegInt(rawCounters.errors),
            refusals: nonNegInt(rawCounters.refusals),
            rateLimited: nonNegInt(rawCounters.rateLimited),
            violations: nonNegInt(rawCounters.violations),
            secretSanitized: nonNegInt(rawCounters.secretSanitized),
          },
          knowledgeMeta: {
            version: rawKbMeta.version ? String(rawKbMeta.version) : null,
            chunkCount: nonNegInt(rawKbMeta.chunkCount),
            updatedAt:
              typeof rawKbMeta.updatedAt === 'number' && Number.isFinite(rawKbMeta.updatedAt)
                ? rawKbMeta.updatedAt
                : null,
          },
          modelChainCache: {
            models: normalizedCachedModels,
            updatedAt:
              typeof rawChainCache.updatedAt === 'number' && Number.isFinite(rawChainCache.updatedAt)
                ? rawChainCache.updatedAt
                : null,
          },
        };

        // Shopier sipariş bildirimi kalıcı durumunu doğrula ve yükle (KİŞİSEL VERİ TUTULMAZ)
        const normalizedShopierState = this._normalizeShopierState(parsed.shopierState);
        // YouTube duyuru durumunu doğrula ve yükle
        const normalizedYoutubeState = this._normalizeYoutubeState(parsed.youtubeState);

        // Yalnızca bilinen temel veri yapılarını koruyarak yükle (registrations/activeApplications içindeki tüm yeni alanlar dahil)
        this.data = {
          ...parsed,
          registrations: Array.isArray(parsed.registrations) ? parsed.registrations : [],
          activeApplications:
            parsed.activeApplications && typeof parsed.activeApplications === 'object'
              ? parsed.activeApplications
              : {},
          rejectedApplications:
            parsed.rejectedApplications && typeof parsed.rejectedApplications === 'object'
              ? parsed.rejectedApplications
              : {},
          profanityStats: parsed.profanityStats || {},
          warningRoles: parsed.warningRoles || {},
          warningStats: parsed.warningStats || {},
          warnings: parsed.warnings || {},
          languagePrefs: normalizedLanguagePrefs,
          localeHints: normalizedLocaleHints,
          englishRoleId: parsed.englishRoleId || null,
          lockedChannels: parsed.lockedChannels || {},
          feedback: Array.isArray(parsed.feedback) ? parsed.feedback : [],
          activityPrefs: normalizedActivityPrefs,
          activityStats: {
            month: statsMonth,
            users: normalizedActivityUsers,
          },
          activityVoice: normalizedActivityVoice,
          activityMeta: normalizedActivityMeta,
          activityManual: normalizedActivityManual,
          activityAllTime: normalizedActivityAllTime,
          siteRobloxClaims: normalizedSiteRobloxClaims,
          siteApplications: normalizedSiteApplications,
          privateRooms: normalizedPrivateRooms,
          ai: normalizedAi,
          shopierState: normalizedShopierState,
          youtubeState: normalizedYoutubeState,
        };
        if ('userLang' in this.data) {
          delete this.data.userLang;
        }
        this._dirty = false;
      } else {
        this.save();
      }
    } catch (err) {
      console.error('[DATABASE] Veritabanı başlatılırken hata oluştu:', err);
      try {
        if (fs.existsSync(DB_PATH)) {
          const backupPath = path.join(DATA_DIR, `database.corrupted.${Date.now()}.json`);
          fs.copyFileSync(DB_PATH, backupPath);
          console.warn(`[DATABASE] Bozuk veritabanı yedeği alındı: ${backupPath}`);
        }
      } catch (backupErr) {
        console.error('[DATABASE] Bozuk dosya yedeği alınamadı:', backupErr);
      }
    }
  }

  save() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const tmpPath = `${DB_PATH}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf-8');
      fs.renameSync(tmpPath, DB_PATH);
      this._dirty = false;
      this.lastSaveOk = true;
      this.lastSaveAt = Date.now();
      this.lastSaveError = null;
      if (this._saveListeners) {
        for (const fn of this._saveListeners) {
          try {
            fn(true, null);
          } catch (e) {}
        }
      }
      return true;
    } catch (err) {
      this.lastSaveOk = false;
      this.lastSaveError = err?.message || String(err);
      console.error('[DATABASE] Veritabanı kaydedilirken hata oluştu:', err);
      if (this._saveListeners) {
        for (const fn of this._saveListeners) {
          try {
            fn(false, err);
          } catch (e) {}
        }
      }
      return false;
    }
  }

  onSaveResult(listenerFn) {
    if (typeof listenerFn === 'function') {
      this._saveListeners.add(listenerFn);
    }
    return () => this._saveListeners.delete(listenerFn);
  }

  /**
   * Veriyi kirli olarak işaretler; toplu kayıt (checkpoint) sırasında diske yazılır.
   */
  markDirty() {
    this._dirty = true;
  }

  isDirty() {
    return Boolean(this._dirty);
  }

  /**
   * Kirli veri varsa tek seferde atomik olarak diske kaydeder.
   */
  flushDirty() {
    if (!this._dirty) return false;
    this.save();
    return true;
  }

  getCurrentIstanbulMonth(date = new Date()) {
    return getCurrentIstanbulMonth(date);
  }

  getCurrentIstanbulDay(date = new Date(), timeZone = 'Europe/Istanbul') {
    return getCurrentIstanbulDay(date, timeZone);
  }

  // ==========================================
  // KAYIT SİSTEMİ BÖLÜMÜ
  // ==========================================

  /**
   * Okuma sırasında eski kayıtları (games alanı yok, robloxUsername var)
   * bellekte çoklu oyun formatına dönüştürür (dosyayı yeniden yazmaz).
   */
  normalizeGamesForRead(record) {
    if (!record || typeof record !== 'object') return [];

    if (Array.isArray(record.games)) {
      return record.games
        .filter((g) => g && g.id && g.username)
        .map((g) => {
          const id = String(g.id).trim().toLowerCase();
          const username = String(g.username);
          const robloxId = g.robloxId ? String(g.robloxId) : null;
          const profileUrl =
            g.robloxProfileUrl ||
            (id === 'roblox' && robloxId ? `https://www.roblox.com/users/${robloxId}/profile` : null);
          return {
            id,
            username,
            verified: id === 'roblox' ? g.verified !== false : Boolean(g.verified),
            ...(robloxId ? { robloxId } : {}),
            ...(profileUrl ? { robloxProfileUrl: profileUrl } : {}),
          };
        });
    }

    // Geriye dönük uyumluluk: Eski kayıtta games yoksa robloxUsername üzerinden üret
    if (record.robloxUsername) {
      const rId = record.robloxId ? String(record.robloxId) : null;
      return [
        {
          id: 'roblox',
          username: String(record.robloxUsername),
          verified: Boolean(rId),
          ...(rId
            ? {
                robloxId: rId,
                robloxProfileUrl: `https://www.roblox.com/users/${rId}/profile`,
              }
            : {}),
        },
      ];
    }

    return [];
  }

  /**
   * Kayıt nesnesini okuma için normalize eder (displayName + games dahil), ham veriyi bozmaz.
   */
  normalizeRegistrationForRead(raw) {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    const displayName = raw.displayName || raw.realName || null;
    return {
      ...raw,
      displayName,
      realName: raw.realName || displayName,
      games: this.normalizeGamesForRead(raw),
    };
  }

  // Multi-Hesap Kontrolü: Bu Roblox ID'si başka bir Discord kullanıcısına kayıtlı mı?
  getRegistrationByRobloxId(robloxId) {
    if (!robloxId) return null;
    const targetId = String(robloxId);
    const found = (this.data.registrations || []).find((reg) => {
      if (reg.robloxId && String(reg.robloxId) === targetId) return true;
      if (Array.isArray(reg.games)) {
        return reg.games.some((g) => g && g.id === 'roblox' && g.robloxId && String(g.robloxId) === targetId);
      }
      return false;
    });
    return this.normalizeRegistrationForRead(found);
  }

  // ==========================================
  // SİTE ROBLOX SAHİPLENMELERİ (siteRobloxClaims)
  // (Discord ve Google üyeleri arasında "1 Roblox = 1 üye" kuralı)
  // ==========================================

  _ensureSiteRobloxClaims() {
    if (!this.data.siteRobloxClaims || typeof this.data.siteRobloxClaims !== 'object' || Array.isArray(this.data.siteRobloxClaims)) {
      this.data.siteRobloxClaims = {};
    }
    return this.data.siteRobloxClaims;
  }

  /**
   * Belirtilen Roblox ID için site sahiplenmesi kaydını döndürür (yoksa null).
   */
  getSiteRobloxClaim(robloxId) {
    if (robloxId === null || robloxId === undefined) return null;
    const cleanId = String(robloxId).trim();
    if (!/^\d{1,20}$/.test(cleanId)) return null;
    const claims = this._ensureSiteRobloxClaims();
    const entry = claims[cleanId];
    if (!entry || typeof entry !== 'object' || !entry.ownerRef) return null;
    return {
      robloxId: cleanId,
      ownerRef: String(entry.ownerRef),
      at: Number(entry.at) || 0,
    };
  }

  /**
   * Bir Roblox ID'sinin Discord kayıtlarında VEYA site sahiplenmelerinde dolu olup olmadığını kontrol eder.
   * İsteğe bağlı olarak belirtilen discordId veya ownerRef çakışma kontrolünden hariç tutulabilir.
   */
  isRobloxIdTaken(robloxId, { ignoreDiscordId = null, ignoreOwnerRef = null } = {}) {
    const cleanId = String(robloxId ?? '').trim();
    if (!/^\d{1,20}$/.test(cleanId)) {
      return { taken: false, source: null };
    }

    const discordReg = this.getRegistrationByRobloxId(cleanId);
    if (discordReg && (!ignoreDiscordId || String(discordReg.discordId) !== String(ignoreDiscordId))) {
      return { taken: true, source: 'discord', discordId: String(discordReg.discordId) };
    }

    const claim = this.getSiteRobloxClaim(cleanId);
    if (claim && (!ignoreOwnerRef || claim.ownerRef !== String(ignoreOwnerRef))) {
      return { taken: true, source: 'site_claim', ownerRef: claim.ownerRef };
    }

    return { taken: false, source: null };
  }

  /**
   * Site üyesi (ownerRef: "m_...") için Roblox ID sahiplenmesi oluşturur.
   * - Discord kaydında veya başka bir ownerRef'te varsa 409 uyumlu ROBLOX_ALREADY_REGISTERED döner (kimlik sızdırmaz).
   * - Aynı ownerRef zaten sahiplenmişse idempotent başarılı döner.
   * - Yeni sahiplenmede atomik save() ile diske yazar.
   */
  claimSiteRobloxId(robloxId, ownerRef, now = Date.now()) {
    const cleanId = String(robloxId ?? '').trim();
    const cleanOwner = String(ownerRef ?? '').trim();

    // 1. Discord kayıtlarında çakışma var mı?
    const existingDiscord = this.getRegistrationByRobloxId(cleanId);
    if (existingDiscord) {
      return { ok: false, code: 'ROBLOX_ALREADY_REGISTERED' };
    }

    // 2. Site sahiplenmelerinde mevcut kayıt var mı?
    const claims = this._ensureSiteRobloxClaims();
    const existingClaim = claims[cleanId];
    if (existingClaim && existingClaim.ownerRef) {
      if (existingClaim.ownerRef === cleanOwner) {
        return {
          ok: true,
          idempotent: true,
          claim: {
            robloxId: cleanId,
            ownerRef: existingClaim.ownerRef,
            at: Number(existingClaim.at) || 0,
          },
        };
      }
      return { ok: false, code: 'ROBLOX_ALREADY_REGISTERED' };
    }

    const at = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
    claims[cleanId] = { ownerRef: cleanOwner, at };
    this.save();

    return {
      ok: true,
      idempotent: false,
      claim: { robloxId: cleanId, ownerRef: cleanOwner, at },
    };
  }

  /**
   * Site üyesinin Roblox ID sahiplenmesini yalnızca ownerRef eşleşiyorsa siler.
   * Başka bir ownerRef'e aitse 403 uyumlu CLAIM_OWNER_MISMATCH döner (kimlik sızdırmaz).
   */
  releaseSiteRobloxClaim(robloxId, ownerRef) {
    const cleanId = String(robloxId ?? '').trim();
    const cleanOwner = String(ownerRef ?? '').trim();
    const claims = this._ensureSiteRobloxClaims();
    const existingClaim = claims[cleanId];

    if (!existingClaim) {
      return { ok: true, deleted: false };
    }
    if (existingClaim.ownerRef !== cleanOwner) {
      return { ok: false, code: 'CLAIM_OWNER_MISMATCH' };
    }

    delete claims[cleanId];
    this.save();
    return { ok: true, deleted: true };
  }

  // Discord ID ile kayıt sorgulama
  getRegistrationByDiscordId(discordId) {
    if (!discordId) return null;
    const found = (this.data.registrations || []).find(
      (reg) => String(reg.discordId) === String(discordId)
    );
    return this.normalizeRegistrationForRead(found);
  }

  /**
   * Belirli bir oyuna kayıtlı tüm üyeleri döndürür (opsiyonel olarak bir Discord ID hariç tutulur).
   */
  findRegistrationsByGame(gameId, { excludeDiscordId = null } = {}) {
    const cleanGame = String(gameId || '').trim().toLowerCase();
    if (!cleanGame) return [];
    const exId = excludeDiscordId ? String(excludeDiscordId) : null;

    return (this.data.registrations || [])
      .map((r) => this.normalizeRegistrationForRead(r))
      .filter((reg) => {
        if (!reg) return false;
        if (exId && String(reg.discordId) === exId) return false;
        return reg.games.some((g) => g.id === cleanGame);
      });
  }

  /**
   * Belirli bir oyunda aynı kullanıcı adına sahip başka kayıtları arar (büyük/küçük harf duyarsız).
   */
  findRegistrationsByGameUsername(gameId, username, { excludeDiscordId = null } = {}) {
    const cleanGame = String(gameId || '').trim().toLowerCase();
    const targetName = String(username || '').trim().toLowerCase();
    if (!cleanGame || !targetName) return [];
    const exId = excludeDiscordId ? String(excludeDiscordId) : null;

    return (this.data.registrations || [])
      .map((r) => this.normalizeRegistrationForRead(r))
      .filter((reg) => {
        if (!reg) return false;
        if (exId && String(reg.discordId) === exId) return false;
        return reg.games.some(
          (g) => g.id === cleanGame && String(g.username || '').trim().toLowerCase() === targetName
        );
      });
  }

  // Yeni başarılı kaydı ekleme
  addRegistration(record) {
    const displayName = record.displayName || record.realName || null;
    const realName = record.realName || displayName;

    let gamesToStore;
    if (Array.isArray(record.games)) {
      gamesToStore = record.games
        .filter((g) => g && g.id && g.username)
        .map((g) => {
          const id = String(g.id).trim().toLowerCase();
          const rId = g.robloxId ? String(g.robloxId) : (id === 'roblox' && record.robloxId ? String(record.robloxId) : null);
          const profileUrl =
            g.robloxProfileUrl ||
            (id === 'roblox' && rId ? `https://www.roblox.com/users/${rId}/profile` : null);
          return {
            id,
            username: String(g.username),
            verified: id === 'roblox' ? g.verified !== false : Boolean(g.verified),
            ...(rId ? { robloxId: rId } : {}),
            ...(profileUrl ? { robloxProfileUrl: profileUrl } : {}),
          };
        });
    } else if (record.robloxUsername) {
      const rId = record.robloxId ? String(record.robloxId) : null;
      gamesToStore = [
        {
          id: 'roblox',
          username: String(record.robloxUsername),
          verified: Boolean(rId),
          ...(rId ? { robloxId: rId, robloxProfileUrl: `https://www.roblox.com/users/${rId}/profile` } : {}),
        },
      ];
    } else {
      gamesToStore = [];
    }

    const robloxEntry = gamesToStore.find((g) => g.id === 'roblox');
    const robloxId = robloxEntry?.robloxId || record.robloxId || null;
    const robloxUsername = robloxEntry?.username || record.robloxUsername || null;

    const cleanRecord = {
      ...record,
      displayName,
      realName,
      gender: record.gender || null,
      lang: record.lang === 'en' ? 'en' : 'tr',
      games: gamesToStore,
      robloxId,
      robloxUsername,
      approvedAt: record.approvedAt || Date.now(),
      approvedBy: record.approvedBy || null,
    };

    if (!Array.isArray(this.data.registrations)) {
      this.data.registrations = [];
    }

    const index = this.data.registrations.findIndex(
      (r) => String(r.discordId) === String(cleanRecord.discordId)
    );

    if (index !== -1) {
      this.data.registrations[index] = {
        ...this.data.registrations[index],
        ...cleanRecord,
        updatedAt: Date.now(),
      };
    } else {
      this.data.registrations.push({
        ...cleanRecord,
        registeredAt: record.registeredAt || Date.now(),
      });
    }

    this.save();
  }

  /**
   * Mevcut kayıtlı üyenin bilgilerini (/kayıt-düzenle) atomik olarak günceller.
   * - displayName ve geriye dönük realName alanlarını birlikte günceller.
   * - games[] ve geriye dönük robloxUsername/robloxId/robloxProfileUrl aynalarını temiz şekilde işler
   *   (Roblox kaldırıldıysa eski Roblox alanlarını null olarak temizler).
   * - Yalnızca son düzenleme bilgilerini (lastEditedAt, lastEditedBy) saklar; düzenleme geçmişi tutmaz.
   * - Cinsiyet, dil, onay tarihi gibi diğer mevcut alanlara dokunmaz.
   */
  updateRegistrationRecord(
    discordId,
    {
      displayName,
      games,
      robloxDisplayName = undefined,
      lastEditedAt = Date.now(),
      lastEditedBy = null,
    } = {}
  ) {
    if (!discordId) return null;
    if (!Array.isArray(this.data.registrations)) {
      this.data.registrations = [];
    }

    const strId = String(discordId);
    const index = this.data.registrations.findIndex((r) => String(r.discordId) === strId);
    if (index === -1) return null;

    const existing = this.data.registrations[index];
    const cleanDisplayName = displayName || existing.displayName || existing.realName || null;

    const gamesToStore = Array.isArray(games)
      ? games
          .filter((g) => g && g.id && g.username)
          .map((g) => {
            const id = String(g.id).trim().toLowerCase();
            const rId = g.robloxId ? String(g.robloxId) : null;
            const profileUrl =
              g.robloxProfileUrl ||
              (id === 'roblox' && rId ? `https://www.roblox.com/users/${rId}/profile` : null);
            return {
              id,
              username: String(g.username),
              verified: id === 'roblox' ? Boolean(g.verified) : Boolean(g.verified),
              ...(rId ? { robloxId: rId } : {}),
              ...(profileUrl ? { robloxProfileUrl: profileUrl } : {}),
            };
          })
      : this.normalizeGamesForRead(existing);

    const robloxEntry = gamesToStore.find((g) => g.id === 'roblox') || null;
    const robloxId = robloxEntry?.robloxId || null;
    const robloxUsername = robloxEntry?.username || null;
    const robloxProfileUrl =
      robloxEntry?.robloxProfileUrl ||
      (robloxId ? `https://www.roblox.com/users/${robloxId}/profile` : null);

    const resolvedRobloxDisplayName = robloxEntry
      ? robloxDisplayName !== undefined
        ? robloxDisplayName
        : existing.robloxDisplayName || null
      : null;

    const editedTs =
      typeof lastEditedAt === 'number' && Number.isFinite(lastEditedAt) && lastEditedAt > 0
        ? Math.floor(lastEditedAt)
        : Date.now();

    const updatedRecord = {
      ...existing,
      displayName: cleanDisplayName,
      realName: cleanDisplayName,
      games: gamesToStore,
      robloxId,
      robloxUsername,
      robloxProfileUrl,
      robloxDisplayName: resolvedRobloxDisplayName,
      lastEditedAt: editedTs,
      lastEditedBy: lastEditedBy ? String(lastEditedBy) : null,
      updatedAt: editedTs,
    };

    this.data.registrations[index] = updatedRecord;
    this.save();

    return this.normalizeRegistrationForRead(updatedRecord);
  }

  // Kayıt silme / sıfırlama (Roblox hesabı, tüm oyun bilgileri ve kayıt geçmişini bellekten kaldırır)
  removeRegistration(discordId) {
    if (!discordId) return { success: false, removedRecord: null };
    const strId = String(discordId);
    const existingIndex = (this.data.registrations || []).findIndex(
      (r) => String(r.discordId) === strId
    );

    let removedRecord = null;
    if (existingIndex !== -1) {
      removedRecord = this.normalizeRegistrationForRead({ ...this.data.registrations[existingIndex] });
      this.data.registrations.splice(existingIndex, 1);
    }

    if (this.data.activeApplications && this.data.activeApplications[strId]) {
      delete this.data.activeApplications[strId];
    }

    if (this.data.rejectedApplications && this.data.rejectedApplications[strId]) {
      delete this.data.rejectedApplications[strId];
    }

    this.save();
    return { success: Boolean(removedRecord), removedRecord };
  }

  getDbPath() {
    return DB_PATH;
  }

  // Aktif kayıt başvuru kontrolleri
  getActiveApplication(discordId) {
    if (!discordId) return null;
    const app = this.data.activeApplications?.[String(discordId)];
    if (!app) return null;
    const displayName = app.displayName || app.realName || null;
    return {
      ...app,
      displayName,
      realName: app.realName || displayName,
      games: this.normalizeGamesForRead(app),
    };
  }

  getAllActiveApplications() {
    const raw = this.data.activeApplications || {};
    const out = [];
    for (const discordId of Object.keys(raw)) {
      const normalized = this.getActiveApplication(discordId);
      if (normalized) out.push({ discordId, ...normalized });
    }
    return out;
  }

  setActiveApplication(discordId, appData) {
    if (!this.data.activeApplications) this.data.activeApplications = {};
    const existing = this.data.activeApplications[String(discordId)] || {};
    const displayName = appData.displayName || appData.realName || existing.displayName || existing.realName || null;
    this.data.activeApplications[String(discordId)] = {
      ...existing,
      ...appData,
      displayName,
      realName: appData.realName || displayName,
      games: Array.isArray(appData.games) ? appData.games : (existing.games || []),
      lang: appData.lang || existing.lang || 'tr',
      createdAt: existing.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    this.save();
  }

  removeActiveApplication(discordId) {
    if (this.data.activeApplications && this.data.activeApplications[String(discordId)]) {
      delete this.data.activeApplications[String(discordId)];
      this.save();
    }
  }

  getRejectedApplication(discordId) {
    if (!discordId) return null;
    return (this.data.rejectedApplications && this.data.rejectedApplications[String(discordId)]) || null;
  }

  setRejectedApplication(discordId, data) {
    if (!this.data.rejectedApplications) this.data.rejectedApplications = {};
    this.data.rejectedApplications[String(discordId)] = {
      ...data,
      rejectedAt: Date.now(),
    };
    this.save();
  }

  clearRejectedApplication(discordId) {
    if (this.data.rejectedApplications && this.data.rejectedApplications[String(discordId)]) {
      delete this.data.rejectedApplications[String(discordId)];
      this.save();
    }
  }

  getAllRegistrations() {
    return (this.data.registrations || []).map((r) => this.normalizeRegistrationForRead(r));
  }

  /**
   * /veri-sifirla öncesi veritabanının yedeğini alır. En son 5 yedeği saklar.
   */
  backupDatabaseForReset() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const nowStr = new Date().toISOString().replace(/[:.]/g, '-');
      const backupFileName = `database.backup-reset-${nowStr}.json`;
      const backupPath = path.join(DATA_DIR, backupFileName);

      fs.copyFileSync(DB_PATH, backupPath);

      // En fazla 5 adet backup-reset dosyasını sakla, eskileri temizle
      const files = fs.readdirSync(DATA_DIR)
        .filter((f) => f.startsWith('database.backup-reset-') && f.endsWith('.json'))
        .map((f) => ({
          name: f,
          path: path.join(DATA_DIR, f),
          time: fs.statSync(path.join(DATA_DIR, f)).mtimeMs,
        }))
        .sort((a, b) => b.time - a.time);

      if (files.length > 5) {
        for (let i = 5; i < files.length; i++) {
          try {
            fs.unlinkSync(files[i].path);
          } catch (e) {}
        }
      }

      return { success: true, fileName: backupFileName, path: backupPath };
    } catch (err) {
      console.error('[DATABASE] Reset yedeği alınamadı:', err);
      return { success: false, error: err.message };
    }
  }

  /**
   * /veri-sifirla için önizleme sayılarını hesaplar
   */
  getResetPreviewCounts() {
    const warningStats = this.data.warningStats || {};
    const warnings = this.data.warnings || {};
    const registrations = this.data.registrations || [];
    const activeApplications = this.data.activeApplications || {};

    const warnedUsersCount = Object.keys(warningStats).length;
    const totalWarningsCount = Object.keys(warnings).length;
    const activeTimeoutCount = Object.values(warningStats).filter(
      (s) => s.suspendedUntil && s.suspendedUntil > Date.now()
    ).length;

    return {
      warnedUsersCount,
      totalWarningsCount,
      activeTimeoutCount,
      registrationsCount: registrations.length,
      activeApplicationsCount: Object.keys(activeApplications).length,
    };
  }

  /**
   * Kullanıcı bazlı tüm uyarı verilerini sıfırlar (yapılandırma rolleri korunur)
   */
  resetWarningData() {
    this.data.warningStats = {};
    this.data.warnings = {};
    this.data.profanityStats = {};
    this.save();
    return true;
  }

  /**
   * Tüm kayıt ve başvuru verilerini sıfırlar
   */
  resetRegistrationData() {
    this.data.registrations = [];
    this.data.activeApplications = {};
    this.data.rejectedApplications = {};
    this.save();
    return true;
  }

  // Acil Yardım Paneli mesaj ID'si
  getHelpPanelMessageId() {
    return this.data.helpPanelMessageId || null;
  }

  setHelpPanelMessageId(msgId) {
    this.data.helpPanelMessageId = msgId;
    this.save();
  }

  // ==========================================
  // TRYOUT / SEVİYE DEĞERLENDİRME SİSTEMİ BÖLÜMÜ
  // ==========================================

  /**
   * Benzersiz bir Form Kodu üretir (Örn: TRY-4821)
   */
  generateFormCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    do {
      let randomPart = '';
      for (let i = 0; i < 5; i++) {
        randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
      }
      code = `TRY-${randomPart}`;
    } while (this.data.tryoutForms && this.data.tryoutForms[code]);
    return code;
  }

  /**
   * Kullanıcının mevcut Tryout istatistiklerini getirir
   */
  getTryoutStats(userId) {
    if (!userId) return null;
    return this.data.tryoutStats[String(userId)] || null;
  }

  /**
   * Yeni bir Tryout değerlendirme formunu kaydeder ve kullanıcının istatistiklerini günceller
   */
  addTryoutEvaluation(formRecord) {
    const uid = String(formRecord.userId);
    const currentStats = this.data.tryoutStats[uid] || {
      userId: uid,
      roleId: null,
      level: 0,
      formCount: 0,
      lastUpdated: 0,
    };

    const newFormCount = (currentStats.formCount || 0) + 1;

    this.data.tryoutStats[uid] = {
      userId: uid,
      roleId: formRecord.newRoleId,
      level: formRecord.newLevel,
      formCount: newFormCount,
      lastUpdated: Date.now(),
    };

    const code = String(formRecord.formCode).toUpperCase();
    this.data.tryoutForms[code] = {
      ...formRecord,
      formCode: code,
      formNumberForUser: newFormCount,
      createdAt: formRecord.createdAt || Date.now(),
      cancelled: false,
    };

    this.save();
    return {
      stats: this.data.tryoutStats[uid],
      form: this.data.tryoutForms[code],
    };
  }

  /**
   * Form koduna göre değerlendirme kaydını getirir
   */
  getTryoutForm(rawCode) {
    if (!rawCode) return null;
    let clean = String(rawCode).trim().toUpperCase();
    if (this.data.tryoutForms[clean]) {
      return this.data.tryoutForms[clean];
    }
    if (!clean.startsWith('TRY-')) {
      const withPrefix = `TRY-${clean}`;
      if (this.data.tryoutForms[withPrefix]) {
        return this.data.tryoutForms[withPrefix];
      }
    }
    return null;
  }

  /**
   * Formu iptal eder ve kullanıcının veritabanındaki seviye/form sayısını önceki haline döndürür
   */
  cancelTryoutForm(formCode, cancelledByUserId) {
    const form = this.getTryoutForm(formCode);
    if (!form || form.cancelled) return null;

    form.cancelled = true;
    form.cancelledBy = String(cancelledByUserId);
    form.cancelledAt = Date.now();

    const uid = String(form.userId);
    const currentStats = this.data.tryoutStats[uid];

    if (currentStats) {
      const updatedCount = Math.max(0, (currentStats.formCount || 1) - 1);

      if (form.previousRoleId && form.previousLevel > 0) {
        this.data.tryoutStats[uid] = {
          ...currentStats,
          roleId: form.previousRoleId,
          level: form.previousLevel,
          formCount: updatedCount,
          lastUpdated: Date.now(),
        };
      } else if (updatedCount === 0) {
        delete this.data.tryoutStats[uid];
      } else {
        // Kullanıcının daha eski aktif bir formu varsa onu bul
        const activeUserForms = Object.values(this.data.tryoutForms)
          .filter((f) => String(f.userId) === uid && !f.cancelled)
          .sort((a, b) => b.createdAt - a.createdAt);

        if (activeUserForms.length > 0) {
          const latest = activeUserForms[0];
          this.data.tryoutStats[uid] = {
            ...currentStats,
            roleId: latest.newRoleId,
            level: latest.newLevel,
            formCount: updatedCount,
            lastUpdated: Date.now(),
          };
        } else {
          delete this.data.tryoutStats[uid];
        }
      }
    }

    this.save();
    return form;
  }

  /**
   * Tryout Sıralama Tablosu için tüm değerlendirilmiş üyeleri seviyeye göre (büyükten küçüğe) sıralar
   */
  getTryoutLeaderboard() {
    const entries = Object.values(this.data.tryoutStats || {})
      .filter((entry) => entry && entry.roleId && entry.level > 0 && entry.formCount > 0);

    entries.sort((a, b) => {
      if (b.level !== a.level) {
        return b.level - a.level; // Yüksek seviye üstte
      }
      if (b.formCount !== a.formCount) {
        return b.formCount - a.formCount; // Aynı seviyede form sayısı fazla olan üstte
      }
      return (a.lastUpdated || 0) - (b.lastUpdated || 0);
    });

    return entries;
  }

  getTryoutLeaderboardMessageId() {
    return this.data.tryoutLeaderboardMessageId || null;
  }

  setTryoutLeaderboardMessageId(msgId) {
    this.data.tryoutLeaderboardMessageId = msgId;
    this.save();
  }

  // ==========================================
  // KÜFÜR / UYGUNSUZ İÇERİK İHLAL KAYITLARI
  // ==========================================

  /**
   * Kullanıcının ihlal sayacını 1 artırır ve toplam ihlal sayısını döndürür
   */
  addProfanityViolation(userId) {
    const id = String(userId);
    const current = this.data.profanityStats[id] || { userId: id, count: 0, lastAt: 0 };
    current.count += 1;
    current.lastAt = Date.now();
    this.data.profanityStats[id] = current;
    this.save();
    return current.count;
  }

  getProfanityCount(userId) {
    const entry = this.data.profanityStats[String(userId)];
    return entry ? entry.count : 0;
  }

  // ==========================================
  // UYARI SİSTEMİ BÖLÜMÜ
  // ==========================================

  getWarningRoles() {
    return this.data.warningRoles || {};
  }

  setWarningRoles(rolesMap) {
    this.data.warningRoles = {
      ...(this.data.warningRoles || {}),
      ...rolesMap,
    };
    this.save();
    return this.data.warningRoles;
  }

  /**
   * 4 Haneli Benzersiz Uyarı ID'si Üretir (Örn: A8F2)
   */
  generateWarningId() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let id = '';
    do {
      id = '';
      for (let i = 0; i < 4; i++) {
        id += chars.charAt(Math.floor(Math.random() * chars.length));
      }
    } while (this.data.warnings && this.data.warnings[id]);
    return id;
  }

  getUserWarningStats(userId) {
    const uid = String(userId);
    if (!this.data.warningStats[uid]) {
      return {
        userId: uid,
        points: 0,
        tier: 0,
        staffWarnings: 0,
        totalWarnings: 0,
        lastWarnedAt: 0,
        suspendedUntil: null,
      };
    }
    return this.data.warningStats[uid];
  }

  setUserWarningStats(userId, stats) {
    const uid = String(userId);
    this.data.warningStats[uid] = {
      ...this.getUserWarningStats(uid),
      ...stats,
      userId: uid,
    };
    this.save();
    return this.data.warningStats[uid];
  }

  getAllWarningStats() {
    return Object.values(this.data.warningStats || {});
  }

  saveWarningRecord(record) {
    const id = String(record.id).toUpperCase().replace(/^#/, '');
    this.data.warnings[id] = {
      ...record,
      id,
      createdAt: record.createdAt || Date.now(),
      cancelled: false,
    };
    this.save();
    return this.data.warnings[id];
  }

  getWarningRecord(rawId) {
    if (!rawId) return null;
    const clean = String(rawId).trim().toUpperCase().replace(/^#/, '');
    return this.data.warnings[clean] || null;
  }

  updateWarningRecord(rawId, patch) {
    const record = this.getWarningRecord(rawId);
    if (!record) return null;
    Object.assign(record, patch);
    this.save();
    return record;
  }

  // ==========================================
  // DİL TERCİHİ (TR / EN) BÖLÜMÜ
  // ==========================================

  /**
   * Eski string ('tr'|'en') veya yeni nesne yapısındaki dil kaydını okunur forma normalize eder.
   */
  normalizeUserLangEntry(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
      const clean = raw.trim().toLowerCase();
      if (clean !== 'tr' && clean !== 'en') return null;
      return {
        lang: clean,
        source: 'legacy',
        updatedAt: null,
      };
    }
    if (typeof raw === 'object') {
      const clean = raw.lang === 'en' ? 'en' : raw.lang === 'tr' ? 'tr' : null;
      if (!clean) return null;
      return {
        lang: clean,
        source: raw.source === 'manual' ? 'manual' : 'legacy',
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : null,
      };
    }
    return null;
  }

  /**
   * Kullanıcının detaylı dil tercihi nesnesini ({ lang, source, updatedAt }) döndürür.
   */
  getUserLangInfo(userId) {
    if (!userId || !this.data.languagePrefs) return null;
    return this.normalizeUserLangEntry(this.data.languagePrefs[String(userId)]);
  }

  /**
   * Geriye dönük imza: kullanıcının kayıtlı dil kodunu ('tr'|'en'|null) döndürür.
   */
  getUserLang(userId) {
    const info = this.getUserLangInfo(userId);
    return info ? info.lang : null;
  }

  /**
   * Kullanıcının dil tercihini kaynağını ('manual' | 'legacy') belirterek kaydeder.
   */
  setUserLang(userId, lang, source = 'manual') {
    if (!userId) return null;
    if (!this.data.languagePrefs) this.data.languagePrefs = {};
    const cleanLang = lang === 'en' ? 'en' : 'tr';
    const cleanSource = source === 'legacy' ? 'legacy' : 'manual';
    this.data.languagePrefs[String(userId)] = {
      lang: cleanLang,
      source: cleanSource,
      updatedAt: Date.now(),
    };
    this.save();
    return cleanLang;
  }

  /**
   * Kullanıcının kayıtlı dil tercihini tamamen temizler (otomatik / sıfırlama için).
   */
  clearUserLang(userId) {
    if (!userId || !this.data.languagePrefs) return false;
    const uid = String(userId);
    if (Object.prototype.hasOwnProperty.call(this.data.languagePrefs, uid)) {
      delete this.data.languagePrefs[uid];
      this.save();
      return true;
    }
    return false;
  }

  /**
   * Kullanıcının Discord istemci dilinden türetilen son dil ipucunu döndürür.
   */
  getLocaleHint(userId) {
    if (!userId || !this.data.localeHints) return null;
    const val = this.data.localeHints[String(userId)];
    return val === 'tr' || val === 'en' ? val : null;
  }

  /**
   * Discord istemci dilinden türetilen ipucunu yalnızca değer değiştiyse diske yazar.
   */
  setLocaleHint(userId, lang) {
    if (!userId) return false;
    if (!this.data.localeHints) this.data.localeHints = {};
    const uid = String(userId);
    const cleanLang = lang === 'en' ? 'en' : 'tr';
    if (this.data.localeHints[uid] === cleanLang) {
      return false;
    }
    this.data.localeHints[uid] = cleanLang;
    this.save();
    return true;
  }

  /**
   * Veritabanındaki eski (source === 'legacy') dil kaydı sayısını döndürür.
   */
  getLegacyLangCount() {
    if (!this.data.languagePrefs) return 0;
    let count = 0;
    for (const rawVal of Object.values(this.data.languagePrefs)) {
      const info = this.normalizeUserLangEntry(rawVal);
      if (info && info.source === 'legacy') count++;
    }
    return count;
  }

  getEnglishRoleId() {
    return this.data.englishRoleId || null;
  }

  setEnglishRoleId(roleId) {
    this.data.englishRoleId = roleId;
    this.save();
    return roleId;
  }

  // ==========================================
  // KANAL KİLİTLEME (!lock / !unlock) BÖLÜMÜ
  // ==========================================

  getLockedChannel(channelId) {
    if (!channelId) return null;
    return (this.data.lockedChannels && this.data.lockedChannels[String(channelId)]) || null;
  }

  setLockedChannel(channelId, data) {
    if (!channelId) return null;
    if (!this.data.lockedChannels) this.data.lockedChannels = {};
    this.data.lockedChannels[String(channelId)] = {
      ...data,
      channelId: String(channelId),
      lockedAt: data.lockedAt || Date.now(),
    };
    this.save();
    return this.data.lockedChannels[String(channelId)];
  }

  removeLockedChannel(channelId) {
    if (!channelId || !this.data.lockedChannels) return;
    if (this.data.lockedChannels[String(channelId)]) {
      delete this.data.lockedChannels[String(channelId)];
      this.save();
    }
  }

  // ==========================================
  // GERİ BİLDİRİM (FEEDBACK) BÖLÜMÜ
  // ==========================================

  /**
   * 6 karakterli benzersiz harf-rakam geri bildirim ID'si üretir
   */
  generateFeedbackId() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    if (!Array.isArray(this.data.feedback)) {
      this.data.feedback = [];
    }
    const existingIds = new Set(this.data.feedback.map((item) => item.id));
    let id = '';
    do {
      id = '';
      for (let i = 0; i < 6; i++) {
        id += chars.charAt(Math.floor(Math.random() * chars.length));
      }
    } while (existingIds.has(id));
    return id;
  }

  getFeedbackList() {
    return Array.isArray(this.data.feedback) ? this.data.feedback : [];
  }

  addFeedback(record) {
    if (!Array.isArray(this.data.feedback)) {
      this.data.feedback = [];
    }

    const entry = {
      id: record.id || this.generateFeedbackId(),
      userId: String(record.userId),
      usernameSnapshot: String(record.usernameSnapshot || ''),
      message: String(record.message),
      page: String(record.page || '/'),
      lang: record.lang === 'en' ? 'en' : 'tr',
      createdAt: record.createdAt || Date.now(),
      status: record.status || 'new',
      channelId: record.channelId || null,
      messageId: record.messageId || null,
    };

    this.data.feedback.push(entry);

    // En fazla 2000 kayıt sakla, en eskileri sil
    if (this.data.feedback.length > 2000) {
      this.data.feedback = this.data.feedback.slice(this.data.feedback.length - 2000);
    }

    this.save();
    return entry;
  }

  updateFeedback(id, patch) {
    if (!Array.isArray(this.data.feedback)) return null;
    const entry = this.data.feedback.find((item) => item.id === id);
    if (!entry) return null;
    Object.assign(entry, patch);
    this.save();
    return entry;
  }

  // ==========================================
  // KLAN SİSTEMİ BÖLÜMÜ (CLAN ROLES & KNOWN CLANS)
  // ==========================================

  getClanRoles() {
    return Array.isArray(this.data.clanRoles) ? this.data.clanRoles : [];
  }

  getClanRoleByRoleId(roleId) {
    if (!roleId) return null;
    return this.getClanRoles().find((cr) => String(cr.roleId) === String(roleId)) || null;
  }

  addClanRole(roleData) {
    if (!Array.isArray(this.data.clanRoles)) this.data.clanRoles = [];
    const roleId = String(roleData.roleId);
    const existingIndex = this.data.clanRoles.findIndex((cr) => String(cr.roleId) === roleId);

    const entry = {
      id: roleData.id || `cr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      roleId,
      name: String(roleData.name || ''),
      normalized: String(roleData.normalized || ''),
      compact: String(roleData.compact || ''),
      aliases: Array.isArray(roleData.aliases) ? [...new Set(roleData.aliases.map(String).filter(Boolean))] : [],
      source: roleData.source || 'bot', // 'bot' | 'adopted' | 'manual'
      createdBy: roleData.createdBy ? String(roleData.createdBy) : null,
      createdAt: roleData.createdAt || Date.now(),
    };

    if (existingIndex !== -1) {
      this.data.clanRoles[existingIndex] = {
        ...this.data.clanRoles[existingIndex],
        ...entry,
        aliases: [
          ...new Set([
            ...(this.data.clanRoles[existingIndex].aliases || []),
            ...entry.aliases,
          ]),
        ],
      };
    } else {
      this.data.clanRoles.push(entry);
    }

    this.save();
    return entry;
  }

  updateClanRole(roleId, patch) {
    const list = this.getClanRoles();
    const entry = list.find((cr) => String(cr.roleId) === String(roleId));
    if (!entry) return null;
    Object.assign(entry, patch);
    this.save();
    return entry;
  }

  removeClanRoleByRoleId(roleId) {
    if (!roleId || !Array.isArray(this.data.clanRoles)) return false;
    const initialLen = this.data.clanRoles.length;
    this.data.clanRoles = this.data.clanRoles.filter((cr) => String(cr.roleId) !== String(roleId));
    if (this.data.clanRoles.length !== initialLen) {
      this.save();
      return true;
    }
    return false;
  }

  addClanAlias(roleId, alias) {
    if (!roleId || !alias) return false;
    const entry = this.getClanRoleByRoleId(roleId);
    if (!entry) return false;
    if (!Array.isArray(entry.aliases)) entry.aliases = [];
    const cleanAlias = String(alias).trim();
    if (cleanAlias && !entry.aliases.includes(cleanAlias)) {
      entry.aliases.push(cleanAlias);
      this.save();
      return true;
    }
    return false;
  }

  getKnownClans() {
    return Array.isArray(this.data.knownClans) ? this.data.knownClans : [];
  }

  findKnownClanById(id) {
    if (!id) return null;
    return this.getKnownClans().find((kc) => String(kc.id) === String(id)) || null;
  }

  addKnownClan(clanData) {
    if (!Array.isArray(this.data.knownClans)) this.data.knownClans = [];
    const entry = {
      id: clanData.id || `kc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: String(clanData.name || '').trim(),
      normalized: String(clanData.normalized || ''),
      compact: String(clanData.compact || ''),
      type: clanData.type === 'enemy' ? 'enemy' : 'ally',
      createdBy: clanData.createdBy ? String(clanData.createdBy) : null,
      createdAt: clanData.createdAt || Date.now(),
      updatedAt: Date.now(),
    };
    this.data.knownClans.push(entry);
    this.save();
    return entry;
  }

  updateKnownClan(id, patch) {
    const list = this.getKnownClans();
    const entry = list.find((kc) => String(kc.id) === String(id));
    if (!entry) return null;
    Object.assign(entry, patch, { updatedAt: Date.now() });
    this.save();
    return entry;
  }

  removeKnownClan(id) {
    if (!id || !Array.isArray(this.data.knownClans)) return false;
    const initialLen = this.data.knownClans.length;
    this.data.knownClans = this.data.knownClans.filter((kc) => String(kc.id) !== String(id));
    if (this.data.knownClans.length !== initialLen) {
      this.save();
      return true;
    }
    return false;
  }

  setClanPanelMessage(channelId, messageId) {
    this.data.clanPanelChannelId = channelId ? String(channelId) : null;
    this.data.clanPanelMessageId = messageId ? String(messageId) : null;
    this.save();
  }

  getClanPanelMessage() {
    return {
      channelId: this.data.clanPanelChannelId || null,
      messageId: this.data.clanPanelMessageId || null,
    };
  }

  // ==========================================
  // OYUN ETKİNLİĞİ VE AYLIK SÜRE BÖLÜMÜ
  // (Yalnızca aylık toplam saniye + kullanıcı tercihleri; geçmiş/zaman çizelgesi tutulmaz)
  // ==========================================

  getActivityPrefs(userId) {
    if (!userId) return { tracking: true, autoMove: true, returnToLobby: true };
    const stored = this.data.activityPrefs?.[String(userId)];
    if (!stored || typeof stored !== 'object') {
      return { tracking: true, autoMove: true, returnToLobby: true };
    }
    return {
      tracking: stored.tracking !== false,
      autoMove: stored.autoMove !== false,
      returnToLobby: stored.returnToLobby !== false,
    };
  }

  /**
   * Tek merkezi kullanıcı etkinlik tercihi okuyucusu (kaydı olmayan üyeye tracking:true, autoMove:true, returnToLobby:true döner).
   */
  getPrefs(userId) {
    return this.getActivityPrefs(userId);
  }

  isActivityTrackingEnabled(userId) {
    return this.getActivityPrefs(userId).tracking;
  }

  isActivityAutoMoveEnabled(userId) {
    const prefs = this.getActivityPrefs(userId);
    return prefs.tracking && prefs.autoMove;
  }

  /**
   * Kullanıcı etkinlik tercihlerini günceller.
   * Varsayılan duruma (tracking:true, autoMove:true, returnToLobby:true) dönen kayıtlar yer tutmaması için silinir.
   */
  setActivityPrefs(userId, patch = {}) {
    if (!userId) return { tracking: true, autoMove: true, returnToLobby: true };
    if (!this.data.activityPrefs || typeof this.data.activityPrefs !== 'object') {
      this.data.activityPrefs = {};
    }
    const uid = String(userId);
    const current = this.getActivityPrefs(uid);
    const next = {
      tracking: patch.tracking !== undefined ? Boolean(patch.tracking) : current.tracking,
      autoMove: patch.autoMove !== undefined ? Boolean(patch.autoMove) : current.autoMove,
      returnToLobby:
        patch.returnToLobby !== undefined ? Boolean(patch.returnToLobby) : current.returnToLobby,
    };

    if (next.tracking && next.autoMove && next.returnToLobby) {
      if (Object.prototype.hasOwnProperty.call(this.data.activityPrefs, uid)) {
        delete this.data.activityPrefs[uid];
        this.save();
      }
    } else {
      this.data.activityPrefs[uid] = next;
      this.save();
    }
    return next;
  }

  /**
   * Kullanıcının bu ayki ilgili oyun süresine saniye ekler.
   * Varsayılan olarak kirli işaretler (checkpoint ile toplu yazılır); immediate:true ile hemen kaydeder.
   */
  addActivitySeconds(userId, gameId, seconds, { immediate = false } = {}) {
    if (!userId || !gameId) return 0;
    const sec = Math.floor(Number(seconds));
    if (!Number.isFinite(sec) || sec <= 0) return 0;

    if (!this.data.activityStats || typeof this.data.activityStats !== 'object') {
      this.data.activityStats = { month: getCurrentIstanbulMonth(), users: {} };
    }
    if (!this.data.activityStats.users || typeof this.data.activityStats.users !== 'object') {
      this.data.activityStats.users = {};
    }

    const uid = String(userId);
    const gid = String(gameId);
    if (!this.data.activityStats.users[uid]) {
      this.data.activityStats.users[uid] = { games: {} };
    }
    if (!this.data.activityStats.users[uid].games) {
      this.data.activityStats.users[uid].games = {};
    }

    const prev = Number(this.data.activityStats.users[uid].games[gid]) || 0;
    const nextTotal = prev + sec;
    this.data.activityStats.users[uid].games[gid] = nextTotal;

    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return nextTotal;
  }

  getUserActivityStats(userId) {
    const month = this.data.activityStats?.month || getCurrentIstanbulMonth();
    if (!userId) return { month, games: {} };
    const rawGames = this.data.activityStats?.users?.[String(userId)]?.games;
    const games = {};
    if (rawGames && typeof rawGames === 'object') {
      for (const [gid, sec] of Object.entries(rawGames)) {
        const cleanSec = Math.floor(Number(sec));
        if (Number.isFinite(cleanSec) && cleanSec > 0) {
          games[gid] = cleanSec;
        }
      }
    }
    return { month, games };
  }

  /**
   * Bir üyenin bu ay kaydettiği tüm oyunların toplam saniyesini döndürür (salt okunur).
   */
  getUserMonthlyTotalSeconds(userId) {
    if (!userId) return 0;
    const rawGames = this.data.activityStats?.users?.[String(userId)]?.games;
    if (!rawGames || typeof rawGames !== 'object') return 0;
    let total = 0;
    for (const rawSec of Object.values(rawGames)) {
      const sec = Math.floor(Number(rawSec));
      if (Number.isFinite(sec) && sec > 0) {
        total += sec;
      }
    }
    return total;
  }

  /**
   * Salt okunur B3 değişmez kuralı denetimi: bu ayki toplam süresi ayın başından beri
   * geçen gerçek süreyi (maxElapsedSec) aşan üyeleri KİMLİKSİZ olarak sayar.
   * Veritabanını ASLA değiştirmez.
   */
  inspectOversizedActivityUsers(maxElapsedSec) {
    const cap = Math.max(0, Math.floor(Number(maxElapsedSec) || 0));
    const users = this.data.activityStats?.users;
    if (!users || typeof users !== 'object') {
      return { oversizedUserCount: 0, totalExcessSeconds: 0, checkedUsers: 0 };
    }

    let oversizedUserCount = 0;
    let totalExcessSeconds = 0;
    let checkedUsers = 0;

    for (const userObj of Object.values(users)) {
      const games = userObj?.games;
      if (!games || typeof games !== 'object') continue;
      checkedUsers += 1;
      let sum = 0;
      for (const rawSec of Object.values(games)) {
        const sec = Math.floor(Number(rawSec));
        if (Number.isFinite(sec) && sec > 0) sum += sec;
      }
      if (sum > cap) {
        oversizedUserCount += 1;
        totalExcessSeconds += sum - cap;
      }
    }

    return { oversizedUserCount, totalExcessSeconds, checkedUsers };
  }

  /**
   * Yalnızca REPAIR_OVERSIZED_TOTALS_ON_START açık (true) ve dryRun: false olduğunda
   * ay süresini aşan üyelerin toplamlarını geçen ay süresine orantılı olarak kırpar.
   * Varsayılan (dryRun: true) mevcut veriye ASLA dokunmaz. Kimliksiz özet döner.
   */
  repairOversizedActivityTotals(maxElapsedSec, { dryRun = true } = {}) {
    const cap = Math.max(0, Math.floor(Number(maxElapsedSec) || 0));
    const users = this.data.activityStats?.users;
    if (!users || typeof users !== 'object') {
      return { repairedUsers: 0, totalSecondsTrimmed: 0, dryRun: Boolean(dryRun) };
    }

    let repairedUsers = 0;
    let totalSecondsTrimmed = 0;

    for (const [uid, userObj] of Object.entries(users)) {
      const games = userObj?.games;
      if (!games || typeof games !== 'object') continue;

      let sum = 0;
      const entries = [];
      for (const [gid, rawSec] of Object.entries(games)) {
        const sec = Math.floor(Number(rawSec));
        if (gid && Number.isFinite(sec) && sec > 0) {
          sum += sec;
          entries.push([gid, sec]);
        }
      }
      if (sum <= cap) continue;

      repairedUsers += 1;
      totalSecondsTrimmed += sum - cap;

      if (!dryRun) {
        if (cap === 0) {
          delete this.data.activityStats.users[uid];
        } else {
          const scale = cap / sum;
          const nextGames = {};
          let allocated = 0;
          for (let i = 0; i < entries.length; i++) {
            const [gid, sec] = entries[i];
            const scaled = Math.floor(sec * scale);
            if (scaled > 0) {
              nextGames[gid] = scaled;
              allocated += scaled;
            }
          }
          // Yuvarlama artığını en yüksek süreli oyuna ekleyerek tam cap'e ulaş (cap'i aşmadan)
          const remainder = cap - allocated;
          if (remainder > 0 && entries.length > 0) {
            entries.sort((a, b) => b[1] - a[1]);
            const topGid = entries[0][0];
            nextGames[topGid] = (nextGames[topGid] || 0) + remainder;
          }
          this.data.activityStats.users[uid].games = nextGames;
        }
      }
    }

    if (!dryRun && repairedUsers > 0) {
      this.save();
    }

    return { repairedUsers, totalSecondsTrimmed, dryRun: Boolean(dryRun) };
  }

  clearUserActivityStats(userId, { immediate = true } = {}) {
    if (!userId || !this.data.activityStats?.users) return false;
    const uid = String(userId);
    if (!Object.prototype.hasOwnProperty.call(this.data.activityStats.users, uid)) {
      return false;
    }
    delete this.data.activityStats.users[uid];
    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return true;
  }

  /**
   * Sunucudan ayrılan üyenin aylık sürelerini, etkinlik tercihlerini ve manuel oyun rol işaretlerini siler.
   */
  removeUserActivityData(userId) {
    if (!userId) return false;
    const uid = String(userId);
    let changed = false;

    if (this.data.activityStats?.users && Object.prototype.hasOwnProperty.call(this.data.activityStats.users, uid)) {
      delete this.data.activityStats.users[uid];
      changed = true;
    }
    if (this.data.activityVoice?.users && Object.prototype.hasOwnProperty.call(this.data.activityVoice.users, uid)) {
      delete this.data.activityVoice.users[uid];
      changed = true;
    }
    if (this.data.activityPrefs && Object.prototype.hasOwnProperty.call(this.data.activityPrefs, uid)) {
      delete this.data.activityPrefs[uid];
      changed = true;
    }
    if (this.data.activityManual?.users && Object.prototype.hasOwnProperty.call(this.data.activityManual.users, uid)) {
      delete this.data.activityManual.users[uid];
      changed = true;
    }
    if (changed) {
      this.save();
    }
    return changed;
  }

  /**
   * Aylık sıfırlama: önceki aya ait HİÇBİR kullanıcı süresi tutulmaz, tümü temizlenir.
   * Silmeden önce biten ayın sunucu geneli anonim oyun toplamları activityAllTime.games içine eklenir.
   */
  resetActivityStatsForMonth(newMonth) {
    const targetMonth =
      typeof newMonth === 'string' && /^\d{4}-\d{2}$/.test(newMonth)
        ? newMonth
        : getCurrentIstanbulMonth();

    if (!this.data.activityAllTime || typeof this.data.activityAllTime !== 'object') {
      const defaultSince =
        typeof this.data.activityMeta?.announcedAt === 'number' && Number.isFinite(this.data.activityMeta.announcedAt)
          ? this.data.activityMeta.announcedAt
          : Date.now();
      this.data.activityAllTime = { since: defaultSince, games: {} };
    }
    if (
      typeof this.data.activityAllTime.since !== 'number' ||
      !Number.isFinite(this.data.activityAllTime.since) ||
      this.data.activityAllTime.since <= 0
    ) {
      this.data.activityAllTime.since =
        typeof this.data.activityMeta?.announcedAt === 'number' && Number.isFinite(this.data.activityMeta.announcedAt)
          ? this.data.activityMeta.announcedAt
          : Date.now();
    }
    if (!this.data.activityAllTime.games || typeof this.data.activityAllTime.games !== 'object') {
      this.data.activityAllTime.games = {};
    }

    const oldUsers = this.data.activityStats?.users;
    if (oldUsers && typeof oldUsers === 'object') {
      for (const [uid, userObj] of Object.entries(oldUsers)) {
        if (!this.isActivityTrackingEnabled(uid)) continue;
        const userGames = userObj?.games;
        if (!userGames || typeof userGames !== 'object') continue;
        for (const [gid, rawSec] of Object.entries(userGames)) {
          const sec = Math.floor(Number(rawSec));
          if (gid && Number.isFinite(sec) && sec > 0) {
            const key = String(gid);
            const prev = Math.floor(Number(this.data.activityAllTime.games[key])) || 0;
            this.data.activityAllTime.games[key] = prev + sec;
          }
        }
      }
    }

    this.data.activityStats = {
      month: targetMonth,
      users: {},
    };
    this.data.activityVoice = {
      month: targetMonth,
      users: {},
    };
    const meta = this._ensureActivityMeta(targetMonth);
    meta.lastResetMonth = targetMonth;
    this.save();
    return targetMonth;
  }

  /**
   * activityVoice nesnesini garanti altına alır (aylık ses kanalı toplam saniyeleri).
   */
  _ensureActivityVoice(defaultMonth = null) {
    const fallbackMonth =
      typeof defaultMonth === 'string' && /^\d{4}-\d{2}$/.test(defaultMonth)
        ? defaultMonth
        : this.data.activityStats?.month || getCurrentIstanbulMonth();
    if (!this.data.activityVoice || typeof this.data.activityVoice !== 'object') {
      this.data.activityVoice = { month: fallbackMonth, users: {} };
    }
    if (typeof this.data.activityVoice.month !== 'string' || !/^\d{4}-\d{2}$/.test(this.data.activityVoice.month)) {
      this.data.activityVoice.month = fallbackMonth;
    }
    if (!this.data.activityVoice.users || typeof this.data.activityVoice.users !== 'object') {
      this.data.activityVoice.users = {};
    }
    return this.data.activityVoice;
  }

  /**
   * Kullanıcının bu ayki ses kanalı süresine saniye ekler (yalnızca toplam, oturum geçmişi yok).
   */
  addVoiceSeconds(userId, seconds, { immediate = false } = {}) {
    if (!userId) return 0;
    const sec = Math.floor(Number(seconds));
    if (!Number.isFinite(sec) || sec <= 0) return 0;

    const voiceData = this._ensureActivityVoice();
    const uid = String(userId);
    const prev = Math.floor(Number(voiceData.users[uid])) || 0;
    const nextTotal = prev + sec;
    voiceData.users[uid] = nextTotal;

    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return nextTotal;
  }

  /**
   * Kullanıcının bu ayki kayıtlı ses kanalı toplam saniyesini döndürür.
   */
  getUserVoiceStats(userId) {
    const voiceData = this._ensureActivityVoice();
    const month = voiceData.month || getCurrentIstanbulMonth();
    if (!userId) return { month, seconds: 0 };
    const raw = Math.floor(Number(voiceData.users[String(userId)]));
    return {
      month,
      seconds: Number.isFinite(raw) && raw > 0 ? raw : 0,
    };
  }

  getUserVoiceSeconds(userId) {
    return this.getUserVoiceStats(userId).seconds;
  }

  /**
   * Kullanıcının bu ayki ses kanalı süresini siler (ör. takip kapatıldığında).
   */
  clearUserVoiceStats(userId, { immediate = true } = {}) {
    if (!userId || !this.data.activityVoice?.users) return false;
    const uid = String(userId);
    if (!Object.prototype.hasOwnProperty.call(this.data.activityVoice.users, uid)) {
      return false;
    }
    delete this.data.activityVoice.users[uid];
    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return true;
  }

  /**
   * activityMeta nesnesini ve içindeki tüm alt alanları (globalTransfer dahil) garanti altına alır.
   */
  _ensureActivityMeta(fallbackMonth = null) {
    const month =
      typeof fallbackMonth === 'string' && /^\d{4}-\d{2}$/.test(fallbackMonth)
        ? fallbackMonth
        : this.data.activityStats?.month || getCurrentIstanbulMonth();
    if (!this.data.activityMeta || typeof this.data.activityMeta !== 'object') {
      this.data.activityMeta = {
        announcedAt: null,
        returnAnnouncedAt: null,
        manualAnnouncedAt: null,
        voiceRoleAnnouncedAt: null,
        voiceAnnouncedAt: null,
        lastResetMonth: month,
        globalTransfer: {
          enabled: true,
          updatedAt: null,
          updatedBy: null,
        },
      };
    }
    const meta = this.data.activityMeta;
    if (!meta.globalTransfer || typeof meta.globalTransfer !== 'object') {
      meta.globalTransfer = { enabled: true, updatedAt: null, updatedBy: null };
    } else {
      meta.globalTransfer = {
        enabled: meta.globalTransfer.enabled !== false,
        updatedAt:
          typeof meta.globalTransfer.updatedAt === 'number' && Number.isFinite(meta.globalTransfer.updatedAt)
            ? meta.globalTransfer.updatedAt
            : null,
        updatedBy: meta.globalTransfer.updatedBy ? String(meta.globalTransfer.updatedBy) : null,
      };
    }
    if (meta.voiceAnnouncedAt === undefined) {
      meta.voiceAnnouncedAt = null;
    }
    if (!meta.lastResetMonth) {
      meta.lastResetMonth = month;
    }
    return meta;
  }

  /**
   * Genel otomatik ses aktarma anahtarının kalıcı durumunu döndürür (varsayılan açık).
   */
  getGlobalTransferState() {
    const meta = this._ensureActivityMeta();
    return {
      enabled: meta.globalTransfer.enabled !== false,
      updatedAt: meta.globalTransfer.updatedAt,
      updatedBy: meta.globalTransfer.updatedBy,
    };
  }

  /**
   * Genel otomatik ses aktarma anahtarını kalıcı olarak günceller ve atomik diske yazar.
   */
  setGlobalTransferState({ enabled, updatedBy = null, updatedAt = Date.now() } = {}) {
    const meta = this._ensureActivityMeta();
    const ts =
      typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0
        ? Math.floor(updatedAt)
        : Date.now();
    meta.globalTransfer = {
      enabled: Boolean(enabled),
      updatedAt: ts,
      updatedBy: updatedBy ? String(updatedBy) : null,
    };
    this.save();
    return { ...meta.globalTransfer };
  }

  /**
   * Anonim tüm zamanlar oyun toplamlarını döndürür (hiçbir kullanıcı ID'si içermez).
   */
  getActivityAllTimeStats() {
    const raw =
      this.data.activityAllTime && typeof this.data.activityAllTime === 'object'
        ? this.data.activityAllTime
        : {};
    const since =
      typeof raw.since === 'number' && Number.isFinite(raw.since) && raw.since > 0
        ? raw.since
        : typeof this.data.activityMeta?.announcedAt === 'number' &&
            Number.isFinite(this.data.activityMeta.announcedAt)
          ? this.data.activityMeta.announcedAt
          : Date.now();
    const games = {};
    if (raw.games && typeof raw.games === 'object') {
      for (const [gid, rawSec] of Object.entries(raw.games)) {
        const sec = Math.floor(Number(rawSec));
        if (gid && Number.isFinite(sec) && sec > 0) {
          games[String(gid)] = sec;
        }
      }
    }
    return { since, games };
  }

  getActivityMeta() {
    const meta = this.data.activityMeta && typeof this.data.activityMeta === 'object'
      ? this.data.activityMeta
      : {};
    const gt =
      meta.globalTransfer && typeof meta.globalTransfer === 'object'
        ? meta.globalTransfer
        : {};
    return {
      announcedAt: typeof meta.announcedAt === 'number' ? meta.announcedAt : null,
      returnAnnouncedAt: typeof meta.returnAnnouncedAt === 'number' ? meta.returnAnnouncedAt : null,
      manualAnnouncedAt: typeof meta.manualAnnouncedAt === 'number' ? meta.manualAnnouncedAt : null,
      voiceRoleAnnouncedAt: typeof meta.voiceRoleAnnouncedAt === 'number' ? meta.voiceRoleAnnouncedAt : null,
      voiceAnnouncedAt: typeof meta.voiceAnnouncedAt === 'number' ? meta.voiceAnnouncedAt : null,
      lastResetMonth: meta.lastResetMonth || this.data.activityStats?.month || getCurrentIstanbulMonth(),
      globalTransfer: {
        enabled: gt.enabled !== false,
        updatedAt: typeof gt.updatedAt === 'number' && Number.isFinite(gt.updatedAt) ? gt.updatedAt : null,
        updatedBy: gt.updatedBy ? String(gt.updatedBy) : null,
      },
    };
  }

  setActivityAnnounced(timestamp = Date.now()) {
    const meta = this._ensureActivityMeta();
    meta.announcedAt = timestamp;
    this.save();
  }

  setActivityReturnAnnounced(timestamp = Date.now()) {
    const meta = this._ensureActivityMeta();
    meta.returnAnnouncedAt = timestamp;
    this.save();
  }

  setActivityManualAnnounced(timestamp = Date.now()) {
    const meta = this._ensureActivityMeta();
    meta.manualAnnouncedAt = timestamp;
    this.save();
  }

  setActivityVoiceRoleAnnounced(timestamp = Date.now()) {
    const meta = this._ensureActivityMeta();
    meta.voiceRoleAnnouncedAt = timestamp;
    this.save();
  }

  setActivityVoiceAnnounced(timestamp = Date.now()) {
    const meta = this._ensureActivityMeta();
    meta.voiceAnnouncedAt = timestamp;
    this.save();
  }

  // ==========================================
  // MOBİL /OYUN MANUEL AKTİFLİK ROLLERİ BÖLÜMÜ
  // (Yalnızca bugün butonla alınmış işaretler; gece 00:00'da silinir, geçmiş tutulmaz)
  // ==========================================

  _ensureActivityManual(defaultDay = getCurrentIstanbulDay()) {
    if (!this.data.activityManual || typeof this.data.activityManual !== 'object') {
      this.data.activityManual = { day: defaultDay, users: {} };
    }
    if (typeof this.data.activityManual.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(this.data.activityManual.day)) {
      this.data.activityManual.day = defaultDay;
    }
    if (!this.data.activityManual.users || typeof this.data.activityManual.users !== 'object') {
      this.data.activityManual.users = {};
    }
    return this.data.activityManual;
  }

  getManualActivityData(defaultDay = getCurrentIstanbulDay()) {
    return this._ensureActivityManual(defaultDay);
  }

  hasManualActivityRole(userId, familyKey) {
    if (!userId || !familyKey) return false;
    return Boolean(this.data.activityManual?.users?.[String(userId)]?.[String(familyKey)] === true);
  }

  getUserManualActivityRoles(userId) {
    if (!userId) return {};
    const entry = this.data.activityManual?.users?.[String(userId)];
    if (!entry || typeof entry !== 'object') return {};
    return { ...entry };
  }

  setManualActivityRole(userId, familyKey, { day = null, immediate = false } = {}) {
    if (!userId || !familyKey) return false;
    const manual = this._ensureActivityManual(day || getCurrentIstanbulDay());
    const uid = String(userId);
    const fam = String(familyKey);

    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && Object.keys(manual.users).length === 0) {
      manual.day = day;
    }
    if (!manual.users[uid] || typeof manual.users[uid] !== 'object') {
      manual.users[uid] = {};
    }
    if (manual.users[uid][fam] === true) {
      return false;
    }
    manual.users[uid][fam] = true;
    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return true;
  }

  removeManualActivityRole(userId, familyKey, { immediate = false } = {}) {
    if (!userId || !familyKey) return false;
    const manual = this._ensureActivityManual();
    const uid = String(userId);
    const fam = String(familyKey);
    if (!manual.users[uid] || manual.users[uid][fam] !== true) {
      return false;
    }
    delete manual.users[uid][fam];
    // Boş kullanıcı kaydını temizle
    if (Object.keys(manual.users[uid]).length === 0) {
      delete manual.users[uid];
    }
    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return true;
  }

  setManualActivityDay(dayStr, { immediate = false } = {}) {
    if (!dayStr || !/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) return false;
    const manual = this._ensureActivityManual(dayStr);
    if (manual.day === dayStr) return false;
    manual.day = dayStr;
    if (immediate) {
      this.save();
    } else {
      this.markDirty();
    }
    return true;
  }

  /**
   * Kimliksiz olarak aktif manuel işaret ve üye sayısını döndürür (Sistem Durumu için).
   */
  countManualActivityMarks() {
    const users = this.data.activityManual?.users;
    if (!users || typeof users !== 'object') {
      return { totalMarks: 0, totalUsers: 0 };
    }
    let totalMarks = 0;
    let totalUsers = 0;
    for (const famMap of Object.values(users)) {
      if (!famMap || typeof famMap !== 'object') continue;
      const count = Object.values(famMap).filter((v) => v === true).length;
      if (count > 0) {
        totalUsers += 1;
        totalMarks += count;
      }
    }
    return { totalMarks, totalUsers };
  }

  // ==========================================
  // ÖZEL ODA (PRIVATE ROOMS) BÖLÜMÜ
  // ==========================================

  _ensurePrivateRooms() {
    if (
      !this.data.privateRooms ||
      typeof this.data.privateRooms !== 'object' ||
      Array.isArray(this.data.privateRooms)
    ) {
      this.data.privateRooms = { rooms: {}, requests: {}, prompts: {} };
    }
    if (!this.data.privateRooms.rooms || typeof this.data.privateRooms.rooms !== 'object') {
      this.data.privateRooms.rooms = {};
    }
    if (!this.data.privateRooms.requests || typeof this.data.privateRooms.requests !== 'object') {
      this.data.privateRooms.requests = {};
    }
    if (!this.data.privateRooms.prompts || typeof this.data.privateRooms.prompts !== 'object') {
      this.data.privateRooms.prompts = {};
    }
    return this.data.privateRooms;
  }

  getPrivateRoomsData() {
    return this._ensurePrivateRooms();
  }

  isPrivateRoomChannel(channelId) {
    if (!channelId) return false;
    const pr = this._ensurePrivateRooms();
    return Boolean(pr.rooms[String(channelId)]);
  }

  getPrivateRoom(channelId) {
    if (!channelId) return null;
    const pr = this._ensurePrivateRooms();
    return pr.rooms[String(channelId)] || null;
  }

  getAllPrivateRooms() {
    const pr = this._ensurePrivateRooms();
    return Object.values(pr.rooms);
  }

  getPrivateRoomsByOwner(ownerId) {
    if (!ownerId) return [];
    const oid = String(ownerId);
    return this.getAllPrivateRooms().filter((r) => String(r.ownerId) === oid);
  }

  setPrivateRoom(channelId, record, { immediate = true } = {}) {
    if (!channelId || !record) return null;
    const pr = this._ensurePrivateRooms();
    const cid = String(channelId);
    const entry = {
      channelId: cid,
      ownerId: String(record.ownerId),
      name: String(record.name || ''),
      createdAt:
        typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
          ? record.createdAt
          : Date.now(),
      approved: Array.isArray(record.approved)
        ? [...new Set(record.approved.map(String).filter(Boolean))]
        : [],
    };
    pr.rooms[cid] = entry;
    if (immediate) this.save();
    else this.markDirty();
    return entry;
  }

  addPrivateRoomApproved(channelId, userId, { immediate = true } = {}) {
    const room = this.getPrivateRoom(channelId);
    if (!room || !userId) return false;
    const uid = String(userId);
    if (!Array.isArray(room.approved)) room.approved = [];
    if (!room.approved.includes(uid)) {
      room.approved.push(uid);
      if (immediate) this.save();
      else this.markDirty();
      return true;
    }
    return false;
  }

  removePrivateRoom(channelId, { immediate = true } = {}) {
    if (!channelId) return false;
    const pr = this._ensurePrivateRooms();
    const cid = String(channelId);
    if (!Object.prototype.hasOwnProperty.call(pr.rooms, cid)) return false;
    delete pr.rooms[cid];
    if (immediate) this.save();
    else this.markDirty();
    return true;
  }

  getPrivateRoomRequest(requestId) {
    if (!requestId) return null;
    const pr = this._ensurePrivateRooms();
    return pr.requests[String(requestId)] || null;
  }

  getAllPrivateRoomRequests() {
    const pr = this._ensurePrivateRooms();
    return Object.values(pr.requests);
  }

  setPrivateRoomRequest(requestId, record, { immediate = true } = {}) {
    if (!requestId || !record) return null;
    const pr = this._ensurePrivateRooms();
    const id = String(requestId);
    const entry = {
      id,
      channelId: String(record.channelId),
      requesterId: String(record.requesterId),
      ownerId: String(record.ownerId),
      createdAt:
        typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
          ? record.createdAt
          : Date.now(),
      messageId: record.messageId ? String(record.messageId) : null,
      status: record.status || 'pending',
    };
    pr.requests[id] = entry;
    if (immediate) this.save();
    else this.markDirty();
    return entry;
  }

  updatePrivateRoomRequestStatus(requestId, status, { immediate = true } = {}) {
    const req = this.getPrivateRoomRequest(requestId);
    if (!req) return null;
    req.status = status;
    if (immediate) this.save();
    else this.markDirty();
    return req;
  }

  removePrivateRoomRequest(requestId, { immediate = true } = {}) {
    if (!requestId) return false;
    const pr = this._ensurePrivateRooms();
    const id = String(requestId);
    if (!Object.prototype.hasOwnProperty.call(pr.requests, id)) return false;
    delete pr.requests[id];
    if (immediate) this.save();
    else this.markDirty();
    return true;
  }

  getPrivateRoomPrompt(userId) {
    if (!userId) return null;
    const pr = this._ensurePrivateRooms();
    return pr.prompts[String(userId)] || null;
  }

  setPrivateRoomPrompt(userId, { messageId, createdAt = Date.now() }, { immediate = true } = {}) {
    if (!userId || !messageId) return null;
    const pr = this._ensurePrivateRooms();
    const uid = String(userId);
    const entry = {
      messageId: String(messageId),
      createdAt:
        typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : Date.now(),
    };
    pr.prompts[uid] = entry;
    if (immediate) this.save();
    else this.markDirty();
    return entry;
  }

  removePrivateRoomPrompt(userId, { immediate = true } = {}) {
    if (!userId) return false;
    const pr = this._ensurePrivateRooms();
    const uid = String(userId);
    if (!Object.prototype.hasOwnProperty.call(pr.prompts, uid)) return false;
    delete pr.prompts[uid];
    if (immediate) this.save();
    else this.markDirty();
    return true;
  }

  clearPrivateRoomsBatch({ roomIds = [], requestIds = [], promptUserIds = [] } = {}) {
    const pr = this._ensurePrivateRooms();
    let changed = false;
    for (const cid of roomIds) {
      if (Object.prototype.hasOwnProperty.call(pr.rooms, String(cid))) {
        delete pr.rooms[String(cid)];
        changed = true;
      }
    }
    for (const rid of requestIds) {
      if (Object.prototype.hasOwnProperty.call(pr.requests, String(rid))) {
        delete pr.requests[String(rid)];
        changed = true;
      }
    }
    for (const uid of promptUserIds) {
      if (Object.prototype.hasOwnProperty.call(pr.prompts, String(uid))) {
        delete pr.prompts[String(uid)];
        changed = true;
      }
    }
    if (changed) {
      this.save();
    }
    return changed;
  }

  // ==========================================
  // PİYADE AI BÖLÜMÜ (SOHBET İÇERİĞİ ASLA SAKLANMAZ)
  // ==========================================

  _ensureAi(nowMs = Date.now(), timeZone = 'Europe/Istanbul') {
    const today = getCurrentIstanbulDay(nowMs, timeZone);
    if (!this.data.ai || typeof this.data.ai !== 'object' || Array.isArray(this.data.ai)) {
      this.data.ai = {
        settings: { enabled: null, imageEnabled: null, updatedAt: null, updatedBy: null },
        threads: {},
        consents: {},
        bans: {},
        dailyCounters: {
          day: today,
          requests: 0,
          tokens: 0,
          images: 0,
          errors: 0,
          refusals: 0,
          rateLimited: 0,
          violations: 0,
          secretSanitized: 0,
        },
        knowledgeMeta: { version: null, chunkCount: 0, updatedAt: null },
      };
    }
    if (!this.data.ai.settings || typeof this.data.ai.settings !== 'object') {
      this.data.ai.settings = { enabled: null, imageEnabled: null, updatedAt: null, updatedBy: null };
    }
    if (!this.data.ai.threads || typeof this.data.ai.threads !== 'object') {
      this.data.ai.threads = {};
    }
    if (!this.data.ai.consents || typeof this.data.ai.consents !== 'object') {
      this.data.ai.consents = {};
    }
    if (!this.data.ai.bans || typeof this.data.ai.bans !== 'object') {
      this.data.ai.bans = {};
    }
    if (!this.data.ai.dailyCounters || typeof this.data.ai.dailyCounters !== 'object') {
      this.data.ai.dailyCounters = {
        day: today,
        requests: 0,
        tokens: 0,
        images: 0,
        errors: 0,
        refusals: 0,
        rateLimited: 0,
        violations: 0,
        secretSanitized: 0,
      };
    }
    if (!this.data.ai.knowledgeMeta || typeof this.data.ai.knowledgeMeta !== 'object') {
      this.data.ai.knowledgeMeta = { version: null, chunkCount: 0, updatedAt: null };
    }
    if (!this.data.ai.modelChainCache || typeof this.data.ai.modelChainCache !== 'object') {
      this.data.ai.modelChainCache = { models: [], updatedAt: null };
    }
    return this.data.ai;
  }

  getAiSettings() {
    return this._ensureAi().settings;
  }

  setAiSetting(patch, { updatedBy = null, nowMs = Date.now(), immediate = true } = {}) {
    const ai = this._ensureAi(nowMs);
    if (typeof patch?.enabled === 'boolean' || patch?.enabled === null) {
      ai.settings.enabled = patch.enabled;
    }
    if (typeof patch?.imageEnabled === 'boolean' || patch?.imageEnabled === null) {
      ai.settings.imageEnabled = patch.imageEnabled;
    }
    ai.settings.updatedAt = nowMs;
    if (updatedBy !== undefined) {
      ai.settings.updatedBy = updatedBy ? String(updatedBy) : null;
    }
    if (immediate) this.save();
    else this.markDirty();
    return ai.settings;
  }

  isAiThread(channelId) {
    if (!channelId) return false;
    const ai = this._ensureAi();
    return Boolean(ai.threads[String(channelId)]);
  }

  getAiThread(threadId) {
    if (!threadId) return null;
    const ai = this._ensureAi();
    return ai.threads[String(threadId)] || null;
  }

  getAllAiThreads() {
    const ai = this._ensureAi();
    return Object.values(ai.threads);
  }

  getAiThreadByOwner(ownerId) {
    if (!ownerId) return null;
    const oid = String(ownerId);
    return this.getAllAiThreads().find((t) => String(t.ownerId) === oid) || null;
  }

  setAiThread(threadId, record, { immediate = true } = {}) {
    if (!threadId || !record || !record.ownerId) return null;
    const ai = this._ensureAi();
    const tid = String(threadId);
    const now = Date.now();
    const entry = {
      threadId: tid,
      ownerId: String(record.ownerId),
      createdAt:
        typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
          ? record.createdAt
          : now,
      lastActiveAt:
        typeof record.lastActiveAt === 'number' && Number.isFinite(record.lastActiveAt)
          ? record.lastActiveAt
          : now,
      messageCount:
        typeof record.messageCount === 'number' && Number.isFinite(record.messageCount) && record.messageCount >= 0
          ? Math.floor(record.messageCount)
          : 0,
    };
    ai.threads[tid] = entry;
    if (immediate) this.save();
    else this.markDirty();
    return entry;
  }

  touchAiThread(threadId, { nowMs = Date.now(), incrementMessages = false, immediate = false } = {}) {
    const rec = this.getAiThread(threadId);
    if (!rec) return null;
    rec.lastActiveAt = nowMs;
    if (incrementMessages) {
      rec.messageCount = (Number(rec.messageCount) || 0) + 1;
    }
    if (immediate) this.save();
    else this.markDirty();
    return rec;
  }

  removeAiThread(threadId, { immediate = true } = {}) {
    if (!threadId) return false;
    const ai = this._ensureAi();
    const tid = String(threadId);
    if (!Object.prototype.hasOwnProperty.call(ai.threads, tid)) return false;
    delete ai.threads[tid];
    if (immediate) this.save();
    else this.markDirty();
    return true;
  }

  getAiConsent(userId) {
    if (!userId) return null;
    const ai = this._ensureAi();
    return ai.consents[String(userId)] || null;
  }

  setAiConsent(userId, version, { nowMs = Date.now(), immediate = true } = {}) {
    if (!userId || !version) return null;
    const ai = this._ensureAi(nowMs);
    const entry = {
      version: String(version),
      at: nowMs,
    };
    ai.consents[String(userId)] = entry;
    if (immediate) this.save();
    else this.markDirty();
    return entry;
  }

  getAiBan(userId, nowMs = Date.now()) {
    if (!userId) return null;
    const ai = this._ensureAi(nowMs);
    const uid = String(userId);
    const rec = ai.bans[uid];
    if (!rec) return null;
    if (rec.until !== null && typeof rec.until === 'number' && rec.until <= nowMs) {
      return null; // Süresi dolmuş geçici yasak aktif sayılmaz (strikes geçmişi yeni yasakta kullanılır)
    }
    return rec;
  }

  getAiBanRecordRaw(userId) {
    if (!userId) return null;
    return this._ensureAi().bans[String(userId)] || null;
  }

  setAiBan(userId, { until = null, strikes = 1, nowMs = Date.now(), immediate = true } = {}) {
    if (!userId) return null;
    const ai = this._ensureAi(nowMs);
    const uid = String(userId);
    const entry = {
      until: until === null ? null : Number(until),
      strikes: Math.max(1, Math.floor(Number(strikes) || 1)),
      updatedAt: nowMs,
    };
    ai.bans[uid] = entry;
    if (immediate) this.save();
    else this.markDirty();
    return entry;
  }

  removeAiBan(userId, { immediate = true } = {}) {
    if (!userId) return false;
    const ai = this._ensureAi();
    const uid = String(userId);
    if (!Object.prototype.hasOwnProperty.call(ai.bans, uid)) return false;
    delete ai.bans[uid];
    if (immediate) this.save();
    else this.markDirty();
    return true;
  }

  getAiDailyCounters(nowMs = Date.now(), timeZone = 'Europe/Istanbul') {
    const ai = this._ensureAi(nowMs, timeZone);
    const today = getCurrentIstanbulDay(nowMs, timeZone);
    if (ai.dailyCounters.day !== today) {
      ai.dailyCounters = {
        day: today,
        requests: 0,
        tokens: 0,
        images: 0,
        errors: 0,
        refusals: 0,
        rateLimited: 0,
        violations: 0,
        secretSanitized: 0,
      };
      this.markDirty();
    }
    return ai.dailyCounters;
  }

  incrementAiCounter(field, amount = 1, { nowMs = Date.now(), timeZone = 'Europe/Istanbul', immediate = false } = {}) {
    const allowed = new Set([
      'requests',
      'tokens',
      'images',
      'errors',
      'refusals',
      'rateLimited',
      'violations',
      'secretSanitized',
    ]);
    if (!allowed.has(field)) return 0;
    const counters = this.getAiDailyCounters(nowMs, timeZone);
    const inc = Math.max(0, Math.floor(Number(amount) || 0));
    counters[field] = (Number(counters[field]) || 0) + inc;
    if (immediate) this.save();
    else this.markDirty();
    return counters[field];
  }

  setAiKnowledgeMeta({ version, chunkCount, updatedAt = Date.now() }, { immediate = true } = {}) {
    const ai = this._ensureAi(updatedAt);
    ai.knowledgeMeta = {
      version: version ? String(version) : null,
      chunkCount: Math.max(0, Math.floor(Number(chunkCount) || 0)),
      updatedAt,
    };
    if (immediate) this.save();
    else this.markDirty();
    return ai.knowledgeMeta;
  }

  getAiKnowledgeMeta() {
    return this._ensureAi().knowledgeMeta;
  }

  getAiModelChainCache() {
    return this._ensureAi().modelChainCache;
  }

  setAiModelChainCache(models = [], { updatedAt = Date.now(), immediate = false } = {}) {
    const ai = this._ensureAi(updatedAt);
    const clean = Array.isArray(models)
      ? [...new Set(models.map((m) => String(m || '').trim()).filter((m) => m && m.length <= 80))].slice(0, 20)
      : [];
    ai.modelChainCache = {
      models: clean,
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now(),
    };
    if (immediate) this.save();
    else this.markDirty();
    return ai.modelChainCache;
  }

  // ==========================================
  // SİTE BAŞVURULARI (Google ile Giriş — siteApplications)
  // ==========================================

  _ensureSiteApplications() {
    if (
      !this.data.siteApplications ||
      typeof this.data.siteApplications !== 'object' ||
      Array.isArray(this.data.siteApplications)
    ) {
      this.data.siteApplications = {};
    }
    return this.data.siteApplications;
  }

  getSiteApplication(applicationId) {
    if (!applicationId) return null;
    const apps = this._ensureSiteApplications();
    const rec = apps[String(applicationId).trim()];
    return rec && typeof rec === 'object' ? rec : null;
  }

  getAllSiteApplications() {
    const apps = this._ensureSiteApplications();
    return Object.values(apps).filter((r) => r && typeof r === 'object' && r.id);
  }

  findPendingSiteApplicationByOwnerRef(ownerRef) {
    const target = String(ownerRef || '').trim();
    if (!target) return null;
    for (const rec of this.getAllSiteApplications()) {
      if (rec.status === 'pending' && rec.applicant?.ownerRef === target) {
        return rec;
      }
    }
    return null;
  }

  setSiteApplication(applicationId, record, { immediate = true } = {}) {
    const id = String(applicationId || record?.id || '').trim();
    if (!id) return null;
    const apps = this._ensureSiteApplications();
    apps[id] = { ...record, id };
    if (immediate) this.save();
    else this.markDirty();
    return apps[id];
  }

  updateSiteApplication(applicationId, patch, { immediate = true } = {}) {
    const id = String(applicationId || '').trim();
    const apps = this._ensureSiteApplications();
    const existing = apps[id];
    if (!existing) return null;
    apps[id] = {
      ...existing,
      ...patch,
      id,
    };
    if (immediate) this.save();
    else this.markDirty();
    return apps[id];
  }

  deleteSiteApplication(applicationId, { immediate = true } = {}) {
    const id = String(applicationId || '').trim();
    const apps = this._ensureSiteApplications();
    if (!Object.prototype.hasOwnProperty.call(apps, id)) return false;
    delete apps[id];
    if (immediate) this.save();
    else this.markDirty();
    return true;
  }

  // =========================================================================
  // SHOPIER SİPARİŞ BİLDİRİMİ KALICI DURUMU (KİŞİSEL VERİ SAKLANMAZ)
  // =========================================================================

  /**
   * shopierState nesnesini yalnızca izin verilen kişisel-verisiz alanlarla normalize eder.
   */
  _normalizeShopierState(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const toTs = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null);
    const toShortStr = (v, max = 120) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

    const rawWh = src.webhook && typeof src.webhook === 'object' && !Array.isArray(src.webhook) ? src.webhook : {};
    const normalizedSubs = {};
    if (rawWh.subscriptions && typeof rawWh.subscriptions === 'object' && !Array.isArray(rawWh.subscriptions)) {
      for (const [evKey, sub] of Object.entries(rawWh.subscriptions)) {
        if (!evKey || !sub || typeof sub !== 'object') continue;
        const cleanEv = String(evKey).trim().slice(0, 64);
        const subId = toShortStr(sub.id, 128);
        if (!subId) continue;
        normalizedSubs[cleanEv] = {
          id: subId,
          url: toShortStr(sub.url, 512),
          secret: typeof sub.secret === 'string' && sub.secret.trim() ? sub.secret.trim().slice(0, 256) : null,
          createdAt: toTs(sub.createdAt),
        };
      }
    }

    const normalizedSeenIds = {};
    if (rawWh.seenWebhookIds && typeof rawWh.seenWebhookIds === 'object' && !Array.isArray(rawWh.seenWebhookIds)) {
      for (const [whId, ts] of Object.entries(rawWh.seenWebhookIds)) {
        const cleanId = String(whId || '').trim().slice(0, 128);
        const cleanTs = toTs(ts);
        if (cleanId && cleanTs) {
          normalizedSeenIds[cleanId] = cleanTs;
        }
      }
    }

    // Sipariş kayıtlarında YALNIZCA kimlik/durum/tutar/mesaj bilgisi tutulur (ad/e-posta/telefon/adres/not YOK)
    const normalizedOrders = {};
    if (src.orders && typeof src.orders === 'object' && !Array.isArray(src.orders)) {
      for (const [rawOrderId, ord] of Object.entries(src.orders)) {
        const orderId = String(rawOrderId || '').trim().slice(0, 64);
        if (!orderId || !ord || typeof ord !== 'object') continue;
        normalizedOrders[orderId] = {
          firstSeenAt: toTs(ord.firstSeenAt) || Date.now(),
          notifiedAt: toTs(ord.notifiedAt),
          notifiedKind: ord.notifiedKind === 'baseline' ? 'baseline' : ord.notifiedKind === 'notified' ? 'notified' : null,
          messageId: toShortStr(ord.messageId, 64),
          channelId: toShortStr(ord.channelId, 64),
          status: toShortStr(ord.status, 40),
          paymentStatus: toShortStr(ord.paymentStatus, 40),
          total: ord.total !== undefined && ord.total !== null ? String(ord.total).slice(0, 32) : null,
          currency: toShortStr(ord.currency, 12),
          claimedBy: toShortStr(ord.claimedBy, 32),
          claimedAt: toTs(ord.claimedAt),
          completedAt: toTs(ord.completedAt),
          completedBy: toShortStr(ord.completedBy, 32),
          refundNotified: Boolean(ord.refundNotified),
          refundIds: Array.isArray(ord.refundIds)
            ? [...new Set(ord.refundIds.map((x) => String(x || '').trim().slice(0, 64)).filter(Boolean))].slice(0, 20)
            : [],
          paidReplySent: Boolean(ord.paidReplySent),
          fromPayload: Boolean(ord.fromPayload),
          orderCreatedAt: toTs(ord.orderCreatedAt),
        };
      }
    }

    // Gönderim kuyruğu (kişisel veri YOK)
    const validKinds = new Set(['order', 'update', 'refund']);
    const normalizedQueue = [];
    if (Array.isArray(src.queue)) {
      for (const item of src.queue) {
        if (!item || typeof item !== 'object') continue;
        const orderId = toShortStr(item.orderId, 64);
        const kind = validKinds.has(item.kind) ? item.kind : null;
        if (!orderId || !kind) continue;
        normalizedQueue.push({
          orderId,
          kind,
          attempts: typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 0
            ? Math.floor(item.attempts)
            : 0,
          nextAt: toTs(item.nextAt) || Date.now(),
          firstEnqueuedAt: toTs(item.firstEnqueuedAt) || Date.now(),
          lastErrorCode: toShortStr(item.lastErrorCode, 64),
          permanentAlertSent: Boolean(item.permanentAlertSent),
          refundId: toShortStr(item.refundId, 64),
          refundTotal: item.refundTotal !== undefined && item.refundTotal !== null ? String(item.refundTotal).slice(0, 32) : null,
          refundCurrency: toShortStr(item.refundCurrency, 12),
          refundStatus: toShortStr(item.refundStatus, 40),
        });
      }
    }

    return {
      initializedAt: toTs(src.initializedAt),
      lastPollAt: toTs(src.lastPollAt),
      lastPollOk: typeof src.lastPollOk === 'boolean' ? src.lastPollOk : null,
      lastError: toShortStr(src.lastError, 120),
      webhook: {
        id: toShortStr(rawWh.id, 128),
        url: toShortStr(rawWh.url, 512),
        secret: typeof rawWh.secret === 'string' && rawWh.secret.trim() ? rawWh.secret.trim().slice(0, 256) : null,
        createdAt: toTs(rawWh.createdAt),
        lastEventAt: toTs(rawWh.lastEventAt),
        subscriptions: normalizedSubs,
        seenWebhookIds: normalizedSeenIds,
      },
      orders: normalizedOrders,
      queue: normalizedQueue,
    };
  }

  getShopierState() {
    if (!this.data.shopierState || typeof this.data.shopierState !== 'object') {
      this.data.shopierState = this._normalizeShopierState(null);
    }
    return this.data.shopierState;
  }

  setShopierState(nextState, { immediate = true } = {}) {
    this.data.shopierState = this._normalizeShopierState(nextState);
    if (immediate) this.save();
    else this.markDirty();
    return this.data.shopierState;
  }

  /**
   * youtubeState nesnesini yalnızca bilinen alanlarla normalize eder (kişisel veri içermez; videolar herkese açıktır).
   * seen: { [videoId]: { at, announced, messageId, kind } }, queue: bekleyen duyurular.
   */
  _normalizeYoutubeState(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const numOrNull = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    const strOrNull = (v, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : null);

    const seen = {};
    if (r.seen && typeof r.seen === 'object') {
      for (const [vid, rec] of Object.entries(r.seen)) {
        if (!/^[A-Za-z0-9_-]{6,20}$/.test(vid) || !rec || typeof rec !== 'object') continue;
        seen[vid] = {
          at: numOrNull(rec.at) || Date.now(),
          announced: Boolean(rec.announced),
          messageId: strOrNull(rec.messageId, 30),
          kind: ['video', 'short', 'live', 'premiere'].includes(rec.kind) ? rec.kind : 'video',
          title: strOrNull(rec.title, 150),
          tpl: Number.isInteger(rec.tpl) && rec.tpl >= 0 && rec.tpl < 50 ? rec.tpl : null,
        };
      }
    }

    const queue = [];
    if (Array.isArray(r.queue)) {
      for (const q of r.queue.slice(0, 50)) {
        if (!q || typeof q !== 'object' || !/^[A-Za-z0-9_-]{6,20}$/.test(String(q.videoId || ''))) continue;
        queue.push({
          videoId: String(q.videoId),
          title: strOrNull(q.title, 300) || '',
          description: strOrNull(q.description, 600) || '',
          publishedAt: numOrNull(q.publishedAt),
          kind: ['video', 'short', 'live', 'premiere'].includes(q.kind) ? q.kind : 'video',
          attempts: Math.max(0, Math.floor(Number(q.attempts) || 0)),
          durationSec: numOrNull(q.durationSec),
          lastErrorCode: strOrNull(q.lastErrorCode, 60),
          nextAt: numOrNull(q.nextAt) || 0,
          firstEnqueuedAt: numOrNull(q.firstEnqueuedAt) || Date.now(),
        });
      }
    }

    return {
      initializedAt: numOrNull(r.initializedAt),
      lastPollAt: numOrNull(r.lastPollAt),
      lastPollOk: typeof r.lastPollOk === 'boolean' ? r.lastPollOk : null,
      lastError: strOrNull(r.lastError, 240),
      lastSource: ['api', 'channel-rss', 'playlist-rss'].includes(r.lastSource) ? r.lastSource : null,
      channelId: strOrNull(r.channelId, 40),
      channelName: strOrNull(r.channelName, 100),
      lastFailAlertAt: numOrNull(r.lastFailAlertAt),
      // Art arda aynı şablon çıkmasın diye tür başına son kullanılan şablon sırası
      lastTpl: ['video', 'short', 'live', 'premiere'].reduce((acc, kd) => {
        const v = r.lastTpl && r.lastTpl[kd];
        if (Number.isInteger(v) && v >= 0 && v < 50) acc[kd] = v;
        return acc;
      }, {}),
      lastAnnounced: r.lastAnnounced && typeof r.lastAnnounced === 'object'
        ? {
            videoId: strOrNull(r.lastAnnounced.videoId, 20),
            title: strOrNull(r.lastAnnounced.title, 150),
            at: numOrNull(r.lastAnnounced.at),
          }
        : null,
      seen,
      queue,
    };
  }

  getYoutubeState() {
    if (!this.data.youtubeState || typeof this.data.youtubeState !== 'object') {
      this.data.youtubeState = this._normalizeYoutubeState(null);
    }
    return this.data.youtubeState;
  }

  setYoutubeState(nextState, { immediate = true } = {}) {
    this.data.youtubeState = this._normalizeYoutubeState(nextState);
    if (immediate) this.save();
    else this.markDirty();
    return this.data.youtubeState;
  }
}

const dbInstance = new DatabaseManager();
module.exports = dbInstance;
module.exports.DatabaseManager = DatabaseManager;
