/**
 * Pi_COİN Ekonomi Çekirdek Servisi (src/economy/economyService.js)
 *
 * 4 parçalı ekonomi mimarisinin 1. parçası (Çekirdek):
 * - Tembel hesap açılışı (d:<discordId>, g:<memberId>; ID'ler daima DİZGİ)
 * - Uygunluk denetimi (kayıtlı, Askıda/Yasaklı değil, dondurulmamış, yeni üye 24 sa kuralı)
 * - Günlük ödül (Europe/Istanbul, 36 sa seri toleransı, 5M günlük faucet sınırı)
 * - Yardım paketi (net servet < 200 -> 500 Pi, 24 sa bekleme)
 * - Transfer (alt/üst/günlük/çift net sınırı, %5 / min 1 Pi aşağı yuvarlanan ücret, şüpheli izleme)
 * - Kâr/zarar muhasebesi (Bugün / 7 Gün / Toplam; transferler hariç)
 * - Oyun uygunluk ve iflas kapısı (canPlayGames, recordGameResult, getLossStatus, isteğe bağlı kendi limiti)
 * - Liderlik tablosu (yalnızca net servet, haftalık/aylık, gizlilik, yetkili ödül hariçliği)
 * - Yönetici (Developer) işlemleri (dondur/aç, ±1M düzeltme, yedek, durum, rapor)
 * - Hesap silme (bakiye yakımı + kişisel veri silimi + defter anonimleştirme)
 *
 * KONSOL GİZLİLİĞİ: Konsola hiçbir kullanıcı kimliği veya tutar yazılmaz; yalnızca kimliksiz sayaçlar.
 */

const crypto = require('crypto');

const rootConfig = require('../../config');
const economyConfig = require('../../config/economy.config');
const database = require('../utils/database');
const { getStaffChannel } = require('../utils/staffChannels');

// Yönetim sunucusundaki denetim log kanalı eksik uyarısı için saatlik sınır
const AUDIT_CH_WARN_INTERVAL_MS = 60 * 60 * 1000;
let lastMissingEcoLogWarnAt = 0;
const { EconomyFileStore, isUserAccountId } = require('./store/fileStore');
const {
  parseAmount,
  toBigIntStrict,
  toAmountString,
  calculateTransferFee,
  absBigInt,
  minBigInt,
  formatPi,
} = require('./money');
const {
  getIstanbulDay,
  getIstanbulMonth,
  getIstanbulWeekKey,
  getNextIstanbulMidnightMs,
} = require('./time');
const { getAccountPnlReport, serializePnlWindow } = require('./pnl');
const {
  formatBankruptMessage,
  getLossStatus,
  updateSelfLimit,
  evaluateCanPlayGames,
  serializeSelfLimitStatus,
} = require('./responsible');
const { getRandomFact, getFactsCount } = require('./facts');

const DISCORD_ID_REGEX = /^\d{1,21}$/;
const GOOGLE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Discord üyesi hesap kimliğini üretir (kimlik DİZGİ olarak korunur).
 */
function formatDiscordAcct(discordId) {
  const s = String(discordId ?? '').trim();
  if (!DISCORD_ID_REGEX.test(s)) return null;
  return `d:${s}`;
}

/**
 * Site (Google) üyesi hesap kimliğini üretir.
 */
function formatGoogleAcct(memberId) {
  const s = String(memberId ?? '').trim();
  if (!GOOGLE_ID_REGEX.test(s)) return null;
  return `g:${s}`;
}

/**
 * Hesap kimliğini ('d:<id>' veya 'g:<memberId>') ayrıştırır ve doğrular.
 */
function parseAcct(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s.startsWith('d:')) {
    const id = s.slice(2);
    if (!DISCORD_ID_REGEX.test(id)) return null;
    return { acct: s, kind: 'discord', id };
  }
  if (s.startsWith('g:')) {
    const id = s.slice(2);
    if (!GOOGLE_ID_REGEX.test(id)) return null;
    return { acct: s, kind: 'google', id };
  }
  return null;
}

/**
 * Üyenin yetkili/yönetim rolüne sahip olup olmadığını denetler (STAFF_ROLE_IDS).
 */
function isStaffMember(member, cfg = economyConfig) {
  if (!member?.roles?.cache) return false;
  return (cfg.STAFF_ROLE_IDS || []).some((roleId) => member.roles.cache.has(String(roleId)));
}

/**
 * Sıkı Developer rolü kontrolü (/ekonomi komutu için).
 * Yönetmenlik, Kurucu veya Yönetici izni tek başına YETMEZ.
 */
function isStrictEconomyDeveloper(member, cfg = economyConfig) {
  if (!member?.roles?.cache || !cfg.DEVELOPER_ROLE_ID) return false;
  return Boolean(member.roles.cache.has(String(cfg.DEVELOPER_ROLE_ID)));
}

class EconomyService {
  constructor({
    store = null,
    dataDir = null,
    config = economyConfig,
    rootCfg = rootConfig,
    db = database,
    nowFn = () => Date.now(),
  } = {}) {
    this.config = config;
    this.rootConfig = rootCfg;
    this.db = db;
    this.now = nowFn;
    this.store = store || new EconomyFileStore({ dataDir, nowFn, config });

    this._guild = null;
    this._client = null;
    this._maintenanceTimer = null;
    this._pendingConfirmations = new Map(); // token -> { kind, ownerId, payload, expiresAt }
    this._portfolioResolver = null; // 2. parça (borsa) portföy değeri ve gerçekleşmemiş K/Z kancası
    this._beforeAccountDeleteHook = null; // Geriye dönük tekli kanca
    this._accountLifecycleHooks = []; // Çoklu yaşam döngüsü kancaları (borsa + şans oyunları)
    this._sse = null; // Canlı SSE yayını (transfer.received / wallet)
    this._duelCounterpartyResolver = null; // Geçmişte düello rakip adı çözümü için kanca
    this._noticeTimers = new Set(); // 2 dk sonra silinen transfer bildirim zamanlayıcıları
  }

  /**
   * 2. parça (borsa) eklendiğinde portföy değerini ve gerçekleşmemiş K/Z'yi beslemek için kanca.
   */
  setPortfolioResolver(fn) {
    this._portfolioResolver = typeof fn === 'function' ? fn : null;
  }

  /**
   * Canlı SSE merkezini bağlar (transfer.received ve wallet olayları için).
   */
  setSseHub(sseHub) {
    this._sse = sseHub || null;
  }

  /**
   * Düello kimliğinden karşı taraf hesap kimliğini çözen kanca (hareket geçmişi ref alanı için).
   */
  setDuelCounterpartyResolver(fn) {
    this._duelCounterpartyResolver = typeof fn === 'function' ? fn : null;
  }

  _emitSse(eventName, data) {
    if (this._sse && typeof this._sse.publish === 'function') {
      try {
        this._sse.publish(eventName, data);
      } catch {}
    }
  }

  /**
   * Hesap silinmeden veya dondurulmadan önce alt modülleri bilgilendiren yaşam döngüsü kancası.
   */
  setAccountLifecycleHook(fn) {
    this._beforeAccountDeleteHook = typeof fn === 'function' ? fn : null;
  }

  /**
   * Mevcut kancaları ezmeden yeni bir yaşam döngüsü kancası ekler (borsa + şans oyunları birlikte çalışır).
   */
  addAccountLifecycleHook(fn) {
    if (typeof fn === 'function' && !this._accountLifecycleHooks.includes(fn)) {
      this._accountLifecycleHooks.push(fn);
    }
  }

  async _runAccountLifecycleHooks(payload) {
    const hooks = [];
    if (typeof this._beforeAccountDeleteHook === 'function') hooks.push(this._beforeAccountDeleteHook);
    for (const h of this._accountLifecycleHooks) {
      if (typeof h === 'function' && !hooks.includes(h)) hooks.push(h);
    }
    for (const hook of hooks) {
      try {
        await hook(payload);
      } catch {
        // Kanca hatası silme/dondurma işlemini engellemez
      }
    }
  }

  _getPortfolioMetrics(acct, now = this.now()) {
    if (typeof this._portfolioResolver === 'function') {
      try {
        const res = this._portfolioResolver(acct, now) || {};
        return {
          portfolioValue: toBigIntStrict(res.portfolioValue ?? 0n, { allowZero: true, allowNegative: false }),
          piggyBankValue: toBigIntStrict(res.piggyBankValue ?? 0n, { allowZero: true, allowNegative: false }),
          unrealizedPnl: toBigIntStrict(res.unrealizedPnl ?? 0n, { allowZero: true, allowNegative: true }),
          dayStartPortfolioValue: toBigIntStrict(res.dayStartPortfolioValue ?? 0n, { allowZero: true, allowNegative: false }),
          dayStartUnrealizedPnl: toBigIntStrict(res.dayStartUnrealizedPnl ?? 0n, { allowZero: true, allowNegative: true }),
          hasDayStartPortfolioSnapshot: Boolean(res.hasDayStartPortfolioSnapshot),
        };
      } catch {
        // Kanca hatasında güvenli varsayılan 0
      }
    }
    return {
      portfolioValue: 0n,
      piggyBankValue: 0n,
      unrealizedPnl: 0n,
      dayStartPortfolioValue: 0n,
      dayStartUnrealizedPnl: 0n,
      hasDayStartPortfolioSnapshot: false,
    };
  }

  /**
   * Bir hesap kimliğinin kamusal görünen adını (kişisel veri sızdırmadan) çözer.
   */
  resolveDisplayNameSync(acct, guild = this._guild) {
    const raw = String(acct || '').trim();
    if (!raw || raw === 'deleted') return 'Silinen Hesap';
    const parsed = parseAcct(raw);
    if (!parsed) return 'Üye';
    if (parsed.kind === 'discord') {
      const g = guild || this._guild;
      const mem = g?.members?.cache?.get?.(parsed.id) || null;
      if (mem?.displayName) return String(mem.displayName).trim();
      if (mem?.user?.globalName) return String(mem.user.globalName).trim();
      if (mem?.user?.username) return String(mem.user.username).trim();
      const reg =
        typeof this.db?.getRegistrationByDiscordId === 'function'
          ? this.db.getRegistrationByDiscordId(parsed.id)
          : null;
      if (reg?.displayName) return String(reg.displayName).trim();
      if (reg?.realName) return String(reg.realName).trim();
      return 'Discord Üyesi';
    }
    if (parsed.kind === 'google') {
      if (typeof this.db?.getAllSiteApplications === 'function') {
        const apps = this.db.getAllSiteApplications();
        const app = apps.find((a) => a && a.status === 'approved' && a.applicant?.ownerRef === parsed.id);
        if (app?.applicant?.nickname) return String(app.applicant.nickname).trim();
      }
      return 'Site Üyesi';
    }
    return 'Üye';
  }

  /**
   * Depolamayı başlatır (testlerde veya doğrudan çağrılarda idempotent).
   */
  init() {
    if (!this.store.initialized) {
      return this.store.init();
    }
    return {
      ok: !this.store.writeLocked,
      lastSeq: this.store.lastSeq,
      writeLocked: this.store.writeLocked,
      writeLockReason: this.store.writeLockReason,
    };
  }

  /**
   * Bot hazır olduğunda sunucu bağlantısı, periyodik 15 sn kayıt, günlük yedek ve sıkıştırmayı başlatır.
   */
  async initForGuild(guild, client = null) {
    this._guild = guild || null;
    this._client = client || null;

    const boot = this.init();
    this.store.startAutoFlush();

    console.log(
      `[EKONOMİ] Hazır: hesap=${this.store.accounts.size}, defterSıra=${this.store.lastSeq}, toparlanan=${boot.replayedCount || 0}, yazmaKilidi=${boot.writeLocked ? 'EVET' : 'HAYIR'}`
    );

    if (boot.writeLocked) {
      await this._sendStaffLog(
        guild,
        `⚠️ **Pi_COİN Ekonomi Yazma Kilidi Etkin:** Açılışta defter değişmez tutarsızlığı tespit edildi (\`${boot.writeLockReason || 'UNKNOWN'}\`). Okuma uçları çalışmaya devam ediyor; yazma işlemleri koruma için durduruldu.`
      );
    } else {
      if (boot.migration?.ran) {
        await this._sendStaffLog(
          guild,
          `🔄 **Pi_COİN Veri Geçişi (v3):** ${boot.migration.migratedAccounts} hesap temizlendi (açılan eski kilit: ${boot.migration.unlockedActiveCount}, silinen varsayılan limit: ${boot.migration.clearedDefaultLimits}, korunan kişisel limit: ${boot.migration.preservedCustomLimits}, yedek: \`${boot.migration.backupFile}\`).`
        );
      }
      // Açılışta günlük yedek ve 12 aylık sıkıştırma denetimi
      try {
        this.store.createDailyBackup({ force: false });
        this.store.compactOldLedgers();
      } catch {
        // Bakım hatası açılışı durdurmaz
      }
    }

    if (!this._maintenanceTimer) {
      this._maintenanceTimer = setInterval(() => {
        this.runHourlyMaintenance().catch(() => {});
      }, 60 * 60 * 1000);
      if (typeof this._maintenanceTimer.unref === 'function') {
        this._maintenanceTimer.unref();
      }
    }

    return boot;
  }

  async runHourlyMaintenance() {
    if (!this.store.initialized) return;
    this.store.pruneExpiredIdempotency();
    this._prunePendingConfirmations();
    if (!this.store.writeLocked) {
      this.store.createDailyBackup({ force: false });
      this.store.compactOldLedgers();
      this.refreshLeaderboardSnapshots({ guild: this._guild });
    }
  }

  /**
   * Zarif kapanış (SIGTERM/SIGINT): zamanlayıcıları durdurur, anlık görüntüyü diske boşaltır.
   */
  shutdown() {
    if (this._maintenanceTimer) {
      clearInterval(this._maintenanceTimer);
      this._maintenanceTimer = null;
    }
    for (const t of this._noticeTimers) {
      clearTimeout(t);
    }
    this._noticeTimers.clear();
    this._pendingConfirmations.clear();
    this.store.shutdown();
  }

  /**
   * Komut kanalına (NOTICE_CHANNEL_ID) yalnızca belirtilen kullanıcıyı etiketleyen kısa bildirim atar.
   * İsteğe bağlı autoDeleteMs (örn. 2 dk) sonra mesajı sessizce siler.
   */
  async _sendNoticeToChannel({ guild = null, content, mentionUserId = null, autoDeleteMs = 0 }) {
    const targetGuild = guild || this._guild;
    const chId = this.config.NOTICE_CHANNEL_ID || this.config.COMMAND_CHANNEL_IDS?.[0];
    if (!targetGuild || !chId || !content) return null;
    let ch = targetGuild.channels?.cache?.get?.(String(chId)) || null;
    if (!ch && typeof targetGuild.channels?.fetch === 'function') {
      ch = await targetGuild.channels.fetch(String(chId)).catch(() => null);
    }
    if (!ch || typeof ch.send !== 'function') return null;
    try {
      const msg = await ch.send({
        content: String(content).slice(0, 1950),
        allowedMentions: mentionUserId ? { users: [String(mentionUserId)] } : { parse: [] },
      });
      if (autoDeleteMs > 0 && msg && typeof msg.delete === 'function') {
        const timer = setTimeout(() => {
          this._noticeTimers.delete(timer);
          msg.delete().catch(() => {});
        }, autoDeleteMs);
        if (typeof timer.unref === 'function') timer.unref();
        this._noticeTimers.add(timer);
      }
      return msg;
    } catch {
      return null;
    }
  }

  async _sendStaffLog(guild, text) {
    const targetGuild = guild || this._guild;
    if (!text) return false;
    const chId = this.config.LOG_CHANNEL_ID;
    if (!chId) return false;

    const clientObj = this._client || targetGuild?.client || this._guild?.client || null;
    let ch = null;
    if (clientObj && String(chId) === String(rootConfig.STAFF_CHANNELS?.AUDIT_LOG || '')) {
      ch = await getStaffChannel(clientObj, rootConfig, 'AUDIT_LOG');
    }
    if (!ch && clientObj?.channels) {
      ch = clientObj.channels.cache?.get?.(String(chId)) || null;
      if (!ch && typeof clientObj.channels.fetch === 'function') {
        ch = await clientObj.channels.fetch(String(chId)).catch(() => null);
      }
    }
    if (!ch && targetGuild) {
      ch = targetGuild.channels?.cache?.get?.(String(chId)) || null;
      if (!ch && typeof targetGuild.channels?.fetch === 'function') {
        ch = await targetGuild.channels.fetch(String(chId)).catch(() => null);
      }
    }
    if (!ch || typeof ch.send !== 'function') {
      if (Date.now() - lastMissingEcoLogWarnAt >= AUDIT_CH_WARN_INTERVAL_MS) {
        lastMissingEcoLogWarnAt = Date.now();
        console.warn(`[EKONOMİ LOG UYARI] Yönetim denetim kanalı (${chId}) bulunamadı; bildirim atlandı.`);
      }
      return false;
    }

    const alertRoles = Array.isArray(rootConfig.MANAGEMENT_PING?.ALERT_ROLE_IDS)
      ? rootConfig.MANAGEMENT_PING.ALERT_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
      : [];
    const pingPrefix = alertRoles.length > 0 ? `${alertRoles.map((r) => `<@&${r}>`).join(' ')} ` : '';

    try {
      await ch.send({
        content: `${pingPrefix}${String(text)}`.slice(0, 1950),
        allowedMentions: { parse: [], roles: alertRoles },
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sunucu üyesini önbellekten (yoksa isteğe bağlı fetch ile) çözer.
   */
  async _resolveDiscordMember(discordId, { member = null, guild = null } = {}) {
    if (member) return member;
    const g = guild || this._guild;
    if (!g?.members) return null;
    const cached = g.members.cache?.get?.(String(discordId));
    if (cached) return cached;
    if (typeof g.members.fetch === 'function') {
      return g.members.fetch(String(discordId)).catch(() => null);
    }
    return null;
  }

  /**
   * Hesabın kayıt zamanını (NEW_MEMBER_HOURS hesabı için) belirler.
   */
  _resolveRegistrationTimestamp(parsedAcct, { member = null, account = null } = {}) {
    if (parsedAcct.kind === 'discord') {
      const reg =
        typeof this.db?.getRegistrationByDiscordId === 'function'
          ? this.db.getRegistrationByDiscordId(parsedAcct.id)
          : null;
      if (reg && Number.isFinite(Number(reg.approvedAt))) {
        return Number(reg.approvedAt);
      }
      if (reg && Number.isFinite(Number(reg.registeredAt))) {
        return Number(reg.registeredAt);
      }
      if (member && Number.isFinite(Number(member.joinedTimestamp))) {
        return Number(member.joinedTimestamp);
      }
    } else if (parsedAcct.kind === 'google') {
      // Onaylı site başvurusu varsa karar zamanını referans al
      if (typeof this.db?.getAllSiteApplications === 'function') {
        const apps = this.db.getAllSiteApplications();
        const approved = apps.find(
          (a) => a && a.status === 'approved' && a.applicant?.ownerRef === parsedAcct.id && a.decidedAt
        );
        if (approved) return Number(approved.decidedAt);
      }
    }
    if (account && Number.isFinite(Number(account.registeredAt))) {
      return Number(account.registeredAt);
    }
    if (account && Number.isFinite(Number(account.createdAt))) {
      return Number(account.createdAt);
    }
    return this.now();
  }

  /**
   * Üyenin NEW_MEMBER_HOURS (24 saat) içinde yeni üye olup olmadığını kontrol eder.
   */
  isNewMemberAccount(acct, { member = null, now = this.now() } = {}) {
    const parsed = parseAcct(acct);
    if (!parsed) return true;
    const account = this.store.getAccount(parsed.acct);
    const regTs = this._resolveRegistrationTimestamp(parsed, { member, account });
    const windowMs = Number(this.config.NEW_MEMBER_HOURS || 24) * 3600 * 1000;
    return now - regTs < windowMs;
  }

  /**
   * Hesabın yazan işlemler için uygunluğunu denetler:
   * - Discord: isRegisteredMember VE Askıda değil VE Yasaklı değil VE dondurulmamış/silinmemiş.
   * - Google: site-service üzerinden yönetilir; dondurulmamış/silinmemiş olmalı.
   */
  async checkEligibility(acct, { member = null, guild = null } = {}) {
    const parsed = parseAcct(acct);
    if (!parsed) {
      return { eligible: false, code: 'VALIDATION_ERROR', reason: 'INVALID_ACCOUNT_ID' };
    }

    const existing = this.store.getAccount(parsed.acct);
    if (existing?.status === 'deleted') {
      return { eligible: false, code: 'ACCOUNT_NOT_ELIGIBLE', reason: 'ACCOUNT_DELETED' };
    }
    if (existing?.status === 'frozen') {
      return { eligible: false, code: 'ACCOUNT_FROZEN', reason: 'ACCOUNT_FROZEN' };
    }

    if (parsed.kind === 'discord') {
      const resolvedMember = await this._resolveDiscordMember(parsed.id, { member, guild });
      if (!resolvedMember) {
        return { eligible: false, code: 'ACCOUNT_NOT_ELIGIBLE', reason: 'MEMBER_NOT_IN_GUILD' };
      }

      const registered =
        typeof this.rootConfig?.isRegisteredMember === 'function'
          ? this.rootConfig.isRegisteredMember(resolvedMember)
          : Boolean(resolvedMember.roles?.cache?.has?.(this.rootConfig?.ROLES?.REGISTERED_CHECK));

      if (!registered) {
        return { eligible: false, code: 'ACCOUNT_NOT_ELIGIBLE', reason: 'NOT_REGISTERED' };
      }

      const suspendedRole = this.rootConfig?.ROLES?.SUSPENDED;
      if (suspendedRole && resolvedMember.roles?.cache?.has?.(suspendedRole)) {
        return { eligible: false, code: 'ACCOUNT_NOT_ELIGIBLE', reason: 'MEMBER_SUSPENDED' };
      }

      const bannedRole = this.rootConfig?.ROLES?.BANNED;
      if (bannedRole && resolvedMember.roles?.cache?.has?.(bannedRole)) {
        return { eligible: false, code: 'ACCOUNT_NOT_ELIGIBLE', reason: 'MEMBER_BANNED' };
      }

      return { eligible: true, code: null, member: resolvedMember, parsed };
    }

    // Google (g:<memberId>) hesapları site-service tarafından yalnızca active üyeler için çağrılır
    return { eligible: true, code: null, member: null, parsed };
  }

  /**
   * Hesabı ilk kullanımda tembel açar ve START_BALANCE (5.000 Pi) başlangıç bakiyesini deftere işler.
   * Çağıran taraf hesap kilidi (withAccountLock) içinde olmalıdır.
   */
  async _ensureAccountLocked(parsedAcct, { member = null, now = this.now() } = {}) {
    let acc = this.store.getAccount(parsedAcct.acct);
    if (acc) return { account: acc, opened: false };

    const regTs = this._resolveRegistrationTimestamp(parsedAcct, { member, account: null });
    const startBal = BigInt(this.config.START_BALANCE);

    if (startBal > 0n) {
      await this.store.appendLedger({
        ts: now,
        type: 'faucet.start',
        from: this.config.SYSTEM_ACCOUNTS.MINT,
        to: parsedAcct.acct,
        amount: startBal,
        meta: { code: 'START_BALANCE' },
      });
    }

    acc = this.store.getAccount(parsedAcct.acct);
    if (!acc) {
      acc = this.store._ensureAccountObject(parsedAcct.acct, now, regTs);
    } else {
      acc.createdAt = now;
      acc.registeredAt = regTs;
    }
    this.store.markDirty();
    return { account: acc, opened: true };
  }

  /**
   * Günlük faucet üst sınırını (FAUCET_DAILY_CAP) denetler.
   */
  _checkFaucetDailyCap(addAmount, now = this.now()) {
    const cap = BigInt(this.config.FAUCET_DAILY_CAP || 5_000_000);
    const today = getIstanbulDay(now, this.config.TIMEZONE);
    const usedToday = this.store.faucetDaily.day === today ? this.store.faucetDaily.used : 0n;
    return {
      ok: usedToday + addAmount <= cap,
      usedToday,
      cap,
    };
  }

  /**
   * Günlük ödül alımı (/pi gunluk ve POST /api/economy/daily).
   */
  async claimDaily({ acct, member = null, guild = null, idempotencyKey = null, now = this.now() }) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const elig = await this.checkEligibility(acct, { member, guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap bu işlem için uygun değil.', reason: elig.reason };
    }

    return this.store.withAccountLock(elig.parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account } = await this._ensureAccountLocked(elig.parsed, { member: elig.member, now });
      if (account.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Hesabın dondurulmuş durumda.' };
      }

      const today = getIstanbulDay(now, this.config.TIMEZONE);
      const nextDailyAt = getNextIstanbulMidnightMs(now, this.config.TIMEZONE);

      if (account.daily.lastClaimDay === today) {
        return {
          ok: false,
          code: 'COOLDOWN',
          error: 'Bugünkü günlük ödülünü zaten aldın.',
          nextDailyAt,
          streak: account.daily.streak,
        };
      }

      // Seri hesabı: önceki alım STREAK_GRACE_HOURS (36 sa) içindeyse artar, aksi halde 1'e döner
      const graceMs = Number(this.config.STREAK_GRACE_HOURS || 36) * 3600 * 1000;
      const withinGrace =
        account.daily.lastClaimAt !== null &&
        now - Number(account.daily.lastClaimAt) <= graceMs &&
        now >= Number(account.daily.lastClaimAt);
      const newStreak = withinGrace ? account.daily.streak + 1 : 1;

      const base = BigInt(this.config.DAILY_BASE);
      const bonusRaw = BigInt(newStreak) * BigInt(this.config.DAILY_STREAK_BONUS);
      const bonusCap = BigInt(this.config.DAILY_STREAK_MAX_BONUS);
      const bonus = minBigInt(bonusRaw, bonusCap);
      const totalReward = base + bonus;

      const capCheck = this._checkFaucetDailyCap(totalReward, now);
      if (!capCheck.ok) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'FAUCET_DAILY_CAP',
          error: 'Günlük toplam ödül dağıtım sınırı doldu. Yarın tekrar dene.',
        };
      }

      const [entry] = await this.store.appendLedger({
        ts: now,
        type: 'faucet.daily',
        from: this.config.SYSTEM_ACCOUNTS.MINT,
        to: elig.parsed.acct,
        amount: totalReward,
        idempotencyKey,
        meta: { streak: newStreak, day: today },
      });

      account.daily.lastClaimDay = today;
      account.daily.lastClaimAt = now;
      account.daily.streak = newStreak;
      account.updatedAt = now;
      this.store.markDirty();

      const result = {
        ok: true,
        seq: entry.seq,
        amount: toAmountString(totalReward),
        baseAmount: toAmountString(base),
        streakBonus: toAmountString(bonus),
        streak: newStreak,
        balance: toAmountString(account.balance),
        nextDailyAt,
        day: today,
      };

      if (idempotencyKey) {
        this.store.saveIdempotentResult(idempotencyKey, result);
      }

      return result;
    });
  }

  /**
   * Yardım paketi (/pi yardim ve POST /api/economy/help).
   * Net servet THRESHOLD_NETWORTH (200) altındaysa 24 saatte bir 500 Pi verir.
   */
  async claimHelpPackage({ acct, member = null, guild = null, idempotencyKey = null, now = this.now() }) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const elig = await this.checkEligibility(acct, { member, guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap bu işlem için uygun değil.', reason: elig.reason };
    }

    return this.store.withAccountLock(elig.parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account } = await this._ensureAccountLocked(elig.parsed, { member: elig.member, now });
      if (account.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Hesabın dondurulmuş durumda.' };
      }

      const { portfolioValue, piggyBankValue } = this._getPortfolioMetrics(elig.parsed.acct);
      const netWorth = account.balance + portfolioValue + piggyBankValue;
      const threshold = BigInt(this.config.HELP_PACKAGE.THRESHOLD_NETWORTH);

      if (netWorth >= threshold) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'NETWORTH_ABOVE_THRESHOLD',
          error: 'Yardım paketi yalnızca net serveti eşiğin altında olan hesaplara verilir.',
          threshold: toAmountString(threshold),
          netWorth: toAmountString(netWorth),
        };
      }

      const cooldownMs = Number(this.config.HELP_PACKAGE.COOLDOWN_HOURS || 24) * 3600 * 1000;
      if (account.help.lastClaimAt !== null && now - account.help.lastClaimAt < cooldownMs) {
        return {
          ok: false,
          code: 'COOLDOWN',
          error: 'Yardım paketini henüz tekrar alamazsın.',
          nextAvailableAt: account.help.lastClaimAt + cooldownMs,
        };
      }

      const helpAmount = BigInt(this.config.HELP_PACKAGE.AMOUNT);
      const capCheck = this._checkFaucetDailyCap(helpAmount, now);
      if (!capCheck.ok) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'FAUCET_DAILY_CAP',
          error: 'Günlük toplam ödül dağıtım sınırı doldu.',
        };
      }

      const [entry] = await this.store.appendLedger({
        ts: now,
        type: 'faucet.help',
        from: this.config.SYSTEM_ACCOUNTS.MINT,
        to: elig.parsed.acct,
        amount: helpAmount,
        idempotencyKey,
        meta: { code: 'HELP_PACKAGE' },
      });

      account.help.lastClaimAt = now;
      account.updatedAt = now;
      this.store.markDirty();

      const result = {
        ok: true,
        seq: entry.seq,
        amount: toAmountString(helpAmount),
        balance: toAmountString(account.balance),
        nextAvailableAt: now + cooldownMs,
      };

      if (idempotencyKey) {
        this.store.saveIdempotentResult(idempotencyKey, result);
      }

      return result;
    });
  }

  /**
   * Üyeler arası transfer önizlemesi ve doğrulaması (Discord onay ekranı ve execute için ortak kurallar).
   */
  calculateTransferQuote(rawAmount) {
    const amount = parseAmount(rawAmount, { allowZero: false, allowNegative: false });
    if (amount === null) {
      return { ok: false, code: 'INVALID_AMOUNT', error: 'Tutar pozitif bir tam sayı olmalıdır.' };
    }
    const min = BigInt(this.config.TRANSFER.MIN);
    if (amount < min) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        error: `En az ${min} Pi gönderebilirsin.`,
        minAmount: toAmountString(min),
      };
    }
    const fee = calculateTransferFee(amount, this.config.TRANSFER.FEE_PCT, this.config.TRANSFER.MIN_FEE);
    return {
      ok: true,
      amount,
      fee,
      totalDeduction: amount + fee,
    };
  }

  /**
   * Hesaplar arası transfer (/pi gonder ve POST /api/economy/transfer).
   * - İki hesaplı sıralı kilit (deadlock imkânsız).
   * - Ücret gönderenden ek olarak kasaya kesilir; alıcı tam tutarı alır.
   */
  async transfer({
    fromAcct,
    toAcct,
    amount: rawAmount,
    fromMember = null,
    toMember = null,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const quote = this.calculateTransferQuote(rawAmount);
    if (!quote.ok) return quote;

    const fromParsed = parseAcct(fromAcct);
    const toParsed = parseAcct(toAcct);
    if (!fromParsed || !toParsed) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }
    if (fromParsed.acct === toParsed.acct) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Kendine transfer yapamazsın.' };
    }

    const fromElig = await this.checkEligibility(fromParsed.acct, { member: fromMember, guild });
    if (!fromElig.eligible) {
      return { ok: false, code: fromElig.code, error: 'Gönderen hesap transfer için uygun değil.', reason: fromElig.reason };
    }

    const toElig = await this.checkEligibility(toParsed.acct, { member: toMember, guild });
    if (!toElig.eligible) {
      return {
        ok: false,
        code: toElig.code === 'ACCOUNT_FROZEN' ? 'ACCOUNT_FROZEN' : 'ACCOUNT_NOT_ELIGIBLE',
        error: 'Alıcı hesap transfer için uygun değil.',
        reason: toElig.reason,
      };
    }

    return this.store.withAccountLock([fromParsed.acct, toParsed.acct], async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account: sender } = await this._ensureAccountLocked(fromParsed, { member: fromElig.member, now });
      const { account: recipient } = await this._ensureAccountLocked(toParsed, { member: toElig.member, now });

      if (sender.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Hesabın dondurulmuş durumda.' };
      }
      if (recipient.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Alıcı hesap dondurulmuş durumda.' };
      }

      // Yeni üye kontrolü (kayıttan NEW_MEMBER_HOURS saat geçmedikçe transfer kapalı)
      const senderIsNew = this.isNewMemberAccount(fromParsed.acct, { member: fromElig.member, now });
      const dailyCap = senderIsNew
        ? BigInt(this.config.TRANSFER.NEW_MEMBER_DAILY_CAP || 0)
        : BigInt(this.config.TRANSFER.DAILY_CAP);

      if (senderIsNew && dailyCap <= 0n) {
        return {
          ok: false,
          code: 'NEW_MEMBER',
          error: `Yeni üyeler ilk ${this.config.NEW_MEMBER_HOURS} saat boyunca transfer yapamaz.`,
        };
      }

      // Günlük sayaç sıfırlama (Europe/Istanbul takvim günü)
      const today = getIstanbulDay(now, this.config.TIMEZONE);
      if (sender.transferStats.day !== today) {
        sender.transferStats.day = today;
        sender.transferStats.sentToday = 0n;
        sender.transferStats.pairNetToday = {};
        sender.transferStats.pairCountToday = {};
        sender.transferStats.newRecipientStreak = 0;
      }
      if (recipient.transferStats.day !== today) {
        recipient.transferStats.day = today;
        recipient.transferStats.sentToday = 0n;
        recipient.transferStats.pairNetToday = {};
        recipient.transferStats.pairCountToday = {};
        recipient.transferStats.newRecipientStreak = 0;
      }

      // Bekleme süresi (COOLDOWN_SEC)
      const cooldownMs = Number(this.config.TRANSFER.COOLDOWN_SEC || 60) * 1000;
      if (sender.transferStats.lastTransferAt !== null && now - sender.transferStats.lastTransferAt < cooldownMs) {
        return {
          ok: false,
          code: 'COOLDOWN',
          error: 'Yeni bir transfer için kısa süre beklemelisin.',
          nextAvailableAt: sender.transferStats.lastTransferAt + cooldownMs,
        };
      }

      // Günlük toplam gönderim sınırı
      if (sender.transferStats.sentToday + quote.amount > dailyCap) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'TRANSFER_DAILY_CAP',
          error: 'Günlük transfer üst sınırına ulaştın.',
          remainingToday: toAmountString(
            dailyCap > sender.transferStats.sentToday ? dailyCap - sender.transferStats.sentToday : 0n
          ),
        };
      }

      // Çiftler arası günlük net sınır (anti-hesap-sızdırma)
      const pairNetCap = BigInt(this.config.TRANSFER.PAIR_DAILY_NET_CAP);
      const currentPairNet = sender.transferStats.pairNetToday[toParsed.acct] || 0n;
      const nextPairNet = currentPairNet + quote.amount;
      if (absBigInt(nextPairNet) > pairNetCap) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'PAIR_DAILY_NET_CAP',
          error: 'Bu hesapla bugünkü karşılıklı net transfer sınırına ulaştın.',
        };
      }

      // Bakiye yeterliliği: tutar + ücret
      if (sender.balance < quote.totalDeduction) {
        return {
          ok: false,
          code: 'INSUFFICIENT_FUNDS',
          error: 'Yetersiz bakiye (transfer tutarı + ücret).',
          required: toAmountString(quote.totalDeduction),
          balance: toAmountString(sender.balance),
        };
      }

      const txId = `tx_${crypto.randomBytes(8).toString('hex')}`;
      const ledgerBatch = [
        {
          ts: now,
          type: 'transfer',
          from: fromParsed.acct,
          to: toParsed.acct,
          amount: quote.amount,
          idempotencyKey,
          meta: { txId },
        },
      ];
      if (quote.fee > 0n) {
        ledgerBatch.push({
          ts: now,
          type: 'fee.transfer',
          from: fromParsed.acct,
          to: this.config.SYSTEM_ACCOUNTS.TREASURY,
          amount: quote.fee,
          meta: { txId },
        });
      }

      const entries = await this.store.appendLedger(ledgerBatch);

      // Günlük transfer istatistiklerini güncelle
      sender.transferStats.sentToday += quote.amount;
      sender.transferStats.lastTransferAt = now;
      sender.transferStats.pairNetToday[toParsed.acct] = nextPairNet;
      sender.transferStats.pairCountToday[toParsed.acct] =
        (sender.transferStats.pairCountToday[toParsed.acct] || 0) + 1;
      recipient.transferStats.pairNetToday[fromParsed.acct] =
        (recipient.transferStats.pairNetToday[fromParsed.acct] || 0n) - quote.amount;

      const recipientIsNew = this.isNewMemberAccount(toParsed.acct, { member: toElig.member, now });
      if (recipientIsNew) {
        sender.transferStats.newRecipientStreak += 1;
      } else {
        sender.transferStats.newRecipientStreak = 0;
      }

      sender.updatedAt = now;
      recipient.updatedAt = now;
      this.store.markDirty();

      // Şüpheli kalıp / yüksek tutar izleme (işlemi ENGELLEMEZ, yalnızca loglar)
      const flags = [];
      if (quote.amount > BigInt(this.config.TRANSFER.FLAG_ABOVE)) {
        flags.push('HIGH_AMOUNT');
      }
      if (sender.transferStats.pairCountToday[toParsed.acct] >= (this.config.TRANSFER.SUSPICIOUS_PAIR_REPEAT || 3)) {
        flags.push('REPEATED_PAIR');
      }
      if (sender.transferStats.newRecipientStreak >= (this.config.TRANSFER.SUSPICIOUS_NEW_RECIPIENT || 2)) {
        flags.push('CONSECUTIVE_NEW_ACCOUNT');
      }

      if (flags.length > 0) {
        const alertItem = {
          ts: now,
          txId,
          from: fromParsed.acct,
          to: toParsed.acct,
          amount: toAmountString(quote.amount),
          fee: toAmountString(quote.fee),
          flags,
        };
        this.store.suspiciousTransfers.push(alertItem);
        if (this.store.suspiciousTransfers.length > this.config.STORAGE.SUSPICIOUS_LOG_MAX) {
          this.store.suspiciousTransfers = this.store.suspiciousTransfers.slice(
            -this.config.STORAGE.SUSPICIOUS_LOG_MAX
          );
        }
        this.store.markDirty();

        // Yetkili log kanalına içeriksiz (yalnızca hesap kimlikleri, tutar ve kod) izleme bildirimi
        await this._sendStaffLog(
          guild,
          `🔎 **Pi_COİN Transfer İzleme Uyarısı** (\`${flags.join(', ')}\`)\n• Kimden: \`${fromParsed.acct}\` ➜ Kime: \`${toParsed.acct}\`\n• Tutar: \`${formatPi(quote.amount, 'tr')}\` (Ücret: \`${formatPi(quote.fee, 'tr')}\`) • İşlem: \`${txId}\``
        );
      }

      const fromDisplayName = this.resolveDisplayNameSync(fromParsed.acct, guild || this._guild);

      const result = {
        ok: true,
        txId,
        seq: entries[0].seq,
        from: fromParsed.acct,
        fromDisplayName,
        to: toParsed.acct,
        amount: toAmountString(quote.amount),
        fee: toAmountString(quote.fee),
        totalDeduction: toAmountString(quote.totalDeduction),
        senderBalance: toAmountString(sender.balance),
        recipientBalance: toAmountString(recipient.balance),
        flagged: flags.length > 0,
        flags,
      };

      // Site SSE bildirimleri: alıcıya hesap etiketli transfer.received + iki hesaba wallet güncellemesi
      this._emitSse('transfer.received', {
        acct: toParsed.acct,
        txId,
        from: fromParsed.acct,
        fromDisplayName,
        amount: result.amount,
        balance: result.recipientBalance,
        ts: now,
      });
      this._emitSse('wallet', { acct: fromParsed.acct, balance: result.senderBalance, ts: now });
      this._emitSse('wallet', { acct: toParsed.acct, balance: result.recipientBalance, ts: now });

      // Alıcı Discord üyesiyse ve TRANSFER_CHANNEL_NOTICE açıksa komut kanalına 2 dk'lık kısa bildirim (Google alıcıya ASLA Discord mesajı yok!)
      if (this.config.TRANSFER_CHANNEL_NOTICE && toParsed.kind === 'discord') {
        const cleanSender = String(fromDisplayName || 'Üye').replace(/[`*_~@<>]/g, '').slice(0, 48);
        await this._sendNoticeToChannel({
          guild: guild || this._guild,
          content: `💸 **${cleanSender}** -> <@${toParsed.id}>: \`${formatPi(quote.amount, 'tr')}\``,
          mentionUserId: toParsed.id,
          autoDeleteMs: 2 * 60 * 1000,
        });
      }

      if (idempotencyKey) {
        this.store.saveIdempotentResult(idempotencyKey, result);
      }

      return result;
    });
  }

  /**
   * Salt okunur bakiye, net servet, kâr/zarar, seri, iflas durumu, isteğe bağlı kendi limiti ve gizlilik özeti.
   * Uygun olmayan veya dondurulmuş hesaplar bile kendi bakiyesini okuyabilir.
   */
  async getBalanceSummary({ acct, member = null, guild = null, autoOpenIfEligible = true, now = this.now() }) {
    this.init();
    const parsed = parseAcct(acct);
    if (!parsed) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }

    let account = this.store.getAccount(parsed.acct);
    if (!account && autoOpenIfEligible && !this.store.writeLocked) {
      const elig = await this.checkEligibility(parsed.acct, { member, guild });
      if (elig.eligible) {
        await this.store.withAccountLock(parsed.acct, async () => {
          const opened = await this._ensureAccountLocked(parsed, { member: elig.member, now });
          account = opened.account;
        });
      }
    }

    const wallet = account ? account.balance : 0n;
    const {
      portfolioValue,
      piggyBankValue,
      unrealizedPnl,
      dayStartPortfolioValue,
      dayStartUnrealizedPnl,
      hasDayStartPortfolioSnapshot,
    } = this._getPortfolioMetrics(parsed.acct, now);
    const netWorth = wallet + portfolioValue + piggyBankValue;
    const today = getIstanbulDay(now, this.config.TIMEZONE);

    // Gün başı net servet (equityStartOfDay) ve gün başı gerçekleşmemiş borsa K/Z hesabı
    let equityStartOfDay = 0n;
    let unrealizedStartOfDay = 0n;

    if (account) {
      const createdDay = getIstanbulDay(account.createdAt || now, this.config.TIMEZONE);
      if (createdDay === today) {
        // Hesap bugün açıldıysa gün başı tabanı başlangıç sermayesidir (faucet.start)
        const startCap =
          (account.startBalance || 0n) > 0n
            ? account.startBalance
            : account.dailyPnl?.[today]?.startCapital || 0n;
        equityStartOfDay = startCap;
        unrealizedStartOfDay = 0n;
      } else {
        const todayBucket = account.dailyPnl?.[today] || null;
        const todayWalletDelta = todayBucket ? todayBucket.walletDelta || 0n : 0n;
        const walletStartOfDay = wallet - todayWalletDelta;

        if (hasDayStartPortfolioSnapshot) {
          equityStartOfDay = walletStartOfDay + dayStartPortfolioValue;
          unrealizedStartOfDay = dayStartUnrealizedPnl;
          account.dayBaseline = {
            day: today,
            equity: equityStartOfDay,
            unrealizedPnl: unrealizedStartOfDay,
          };
        } else if (account.dayBaseline?.day === today) {
          equityStartOfDay = account.dayBaseline.equity;
          unrealizedStartOfDay = account.dayBaseline.unrealizedPnl;
        } else {
          equityStartOfDay = walletStartOfDay + portfolioValue;
          unrealizedStartOfDay = unrealizedPnl;
          account.dayBaseline = {
            day: today,
            equity: equityStartOfDay,
            unrealizedPnl: unrealizedStartOfDay,
          };
        }
      }
      if (equityStartOfDay < 0n) equityStartOfDay = 0n;
    }

    const pnlReport = getAccountPnlReport(account, {
      now,
      timeZone: this.config.TIMEZONE,
      unrealizedMarket: unrealizedPnl,
      unrealizedStartOfDay,
      equityStartOfDay,
    });

    const claimedToday = account?.daily?.lastClaimDay === today;
    const nextDailyAt = claimedToday ? getNextIstanbulMidnightMs(now, this.config.TIMEZONE) : now;
    const generalMinBet = BigInt(this.config.GAME_LIMITS?.GENERAL_MIN_BET || 10);
    const bankrupt = wallet < generalMinBet;
    const selfLimit = serializeSelfLimitStatus(account, { now, config: this.config });
    const serializedWeek = serializePnlWindow(pnlReport.week7);

    return {
      ok: true,
      acct: parsed.acct,
      exists: Boolean(account),
      status: account ? account.status : 'unopened',
      wallet: toAmountString(wallet),
      portfolio: toAmountString(portfolioValue),
      piggyBank: toAmountString(piggyBankValue),
      netWorth: toAmountString(netWorth),
      equityStartOfDay: toAmountString(equityStartOfDay),
      equityNow: toAmountString(netWorth),
      bankrupt,
      minBet: toAmountString(generalMinBet),
      selfLimit,
      pnl: {
        day: pnlReport.day,
        today: serializePnlWindow(pnlReport.today),
        week: serializedWeek,
        week7: serializedWeek,
        total: serializePnlWindow(pnlReport.total),
        todayPct: pnlReport.todayPct,
      },
      pnlRaw: pnlReport,
      daily: {
        streak: account?.daily?.streak || 0,
        claimedToday,
        lastClaimDay: account?.daily?.lastClaimDay || null,
        nextDailyAt,
      },
      privacyHidden: account ? Boolean(account.privacyHidden) : Boolean(this.config.LEADERBOARD.OPT_OUT_DEFAULT),
    };
  }

  /**
   * Şans oyunlarının doğrudan çağıracağı uygunluk / iflas / isteğe bağlı kendi limiti kapısı.
   */
  async canPlayGames(
    acct,
    { member = null, guild = null, betAmount = null, minBet = null, now = this.now() } = {}
  ) {
    this.init();
    const elig = await this.checkEligibility(acct, { member, guild });
    if (!elig.eligible) {
      return { ok: false, reason: elig.code, detail: elig.reason };
    }

    let account = this.store.getAccount(elig.parsed.acct);
    if (!account && !this.store.writeLocked) {
      await this.store.withAccountLock(elig.parsed.acct, async () => {
        const opened = await this._ensureAccountLocked(elig.parsed, { member: elig.member, now });
        account = opened.account;
      });
    }

    return evaluateCanPlayGames({
      account,
      eligibility: elig,
      member: elig.member,
      betAmount,
      minBet,
      writeLocked: this.store.writeLocked,
      now,
      config: this.config,
    });
  }

  /**
   * Şans oyunlarının çağıracağı oyun sonucu kayıt fonksiyonu:
   * Bahsi düşer, varsa kazancı yazar (MAX_PAYOUT_PER_ROUND tavanıyla) ve günlük net kayıp sayacını günceller.
   */
  async recordGameResult(
    acct,
    {
      betAmount,
      winAmount = 0n,
      minBet = null,
      gameCode = 'GAME',
      member = null,
      guild = null,
      idempotencyKey = null,
      now = this.now(),
    } = {}
  ) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const parsedBet = parseAmount(betAmount, { allowZero: false, allowNegative: false });
    const parsedWinRaw = parseAmount(winAmount, { allowZero: true, allowNegative: false });
    if (parsedBet === null || parsedWinRaw === null) {
      return { ok: false, code: 'INVALID_AMOUNT', error: 'Geçersiz bahis veya kazanç tutarı.' };
    }

    const payoutCap = BigInt(this.config.MAX_PAYOUT_PER_ROUND || 5_000_000);
    const parsedWin = parsedWinRaw > payoutCap ? payoutCap : parsedWinRaw;

    const gate = await this.canPlayGames(acct, { member, guild, betAmount: parsedBet, minBet, now });
    if (!gate.ok) {
      const errMsg =
        gate.reason === 'BANKRUPT'
          ? formatBankruptMessage(gate.minBet || this.config.GAME_LIMITS?.GENERAL_MIN_BET || 10, 'tr')
          : gate.reason === 'SELF_LIMIT_REACHED'
            ? 'Kendi koyduğun günlük kayıp limitin doldu.'
            : 'Şans oyunu şu an oynanamıyor.';
      return { ok: false, code: gate.reason, error: errMsg, detail: gate };
    }

    const parsed = parseAcct(acct);
    return this.store.withAccountLock(parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const account = this.store.getAccount(parsed.acct);
      const effectiveMin =
        minBet !== null && minBet !== undefined
          ? BigInt(minBet)
          : BigInt(this.config.GAME_LIMITS?.GENERAL_MIN_BET || 10);
      if (!account || account.balance < effectiveMin) {
        return {
          ok: false,
          code: 'BANKRUPT',
          error: formatBankruptMessage(effectiveMin, 'tr'),
          minBet: toAmountString(effectiveMin),
          balance: toAmountString(account?.balance || 0n),
        };
      }
      if (account.balance < parsedBet) {
        return {
          ok: false,
          code: 'INSUFFICIENT_FUNDS',
          error: 'Yetersiz bakiye.',
          balance: toAmountString(account.balance),
        };
      }

      // Yeniden kendi limit kontrolü (kilit içinde yarışa karşı)
      const lossBefore = getLossStatus(account, { now, config: this.config });
      if (lossBefore.limitReached) {
        return {
          ok: false,
          code: 'SELF_LIMIT_REACHED',
          error: 'Kendi koyduğun günlük kayıp limitin doldu.',
        };
      }

      const txId = `gm_${crypto.randomBytes(8).toString('hex')}`;
      const batch = [
        {
          ts: now,
          type: 'game.bet',
          from: parsed.acct,
          to: this.config.SYSTEM_ACCOUNTS.TREASURY,
          amount: parsedBet,
          idempotencyKey,
          meta: { txId, game: String(gameCode).slice(0, 32) },
        },
      ];

      if (parsedWin > 0n) {
        // Kasa yetiyorsa kasadan, yetmiyorsa açık 'game.win' mint kaynağından ödeme (negatif kasa imkânsız)
        const payoutFrom =
          this.store.treasury + parsedBet >= parsedWin
            ? this.config.SYSTEM_ACCOUNTS.TREASURY
            : this.config.SYSTEM_ACCOUNTS.MINT;
        batch.push({
          ts: now,
          type: 'game.win',
          from: payoutFrom,
          to: parsed.acct,
          amount: parsedWin,
          meta: { txId, game: String(gameCode).slice(0, 32) },
        });
      }

      await this.store.appendLedger(batch);

      const lossAfter = getLossStatus(account, { now, config: this.config });
      this.store.markDirty();

      const result = {
        ok: true,
        txId,
        betAmount: toAmountString(parsedBet),
        winAmount: toAmountString(parsedWin),
        payoutCapApplied: parsedWinRaw > payoutCap,
        netDelta: toAmountString(parsedWin - parsedBet),
        balance: toAmountString(account.balance),
        lossStatus: {
          selfLimitAmount:
            lossAfter.selfLimitAmount !== null ? toAmountString(lossAfter.selfLimitAmount) : null,
          netLossToday: toAmountString(lossAfter.netLossToday),
          remainingLossBudget:
            lossAfter.remainingLossBudget !== null ? toAmountString(lossAfter.remainingLossBudget) : null,
          limitReached: lossAfter.limitReached,
        },
      };

      if (idempotencyKey) {
        this.store.saveIdempotentResult(idempotencyKey, result);
      }

      return result;
    });
  }

  /**
   * Hesap günlük kayıp durumunu dışarıya sunar.
   */
  getLossStatus(acct, { now = this.now() } = {}) {
    this.init();
    const account = this.store.getAccount(String(acct));
    return getLossStatus(account, { now, config: this.config });
  }

  /**
   * Ayar güncelleme (/pi limit, /pi gizlilik ve POST /api/economy/settings).
   * İsteğe bağlı kendi limiti koyma/kaldırma gecikmesiz (anında) çalışır.
   */
  async updateSettings({
    acct,
    limit = undefined,
    removeLimit = false,
    resetLimit = false,
    privacyHidden = undefined,
    member = null,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const elig = await this.checkEligibility(acct, { member, guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap ayarları güncellenemiyor.', reason: elig.reason };
    }

    return this.store.withAccountLock(elig.parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account } = await this._ensureAccountLocked(elig.parsed, { member: elig.member, now });
      let limitOutcome = null;
      const shouldRemove = Boolean(removeLimit || resetLimit || limit === null);

      if (shouldRemove || limit !== undefined) {
        limitOutcome = updateSelfLimit(account, {
          rawLimit: limit,
          removeLimit: shouldRemove,
          now,
          config: this.config,
        });
        if (!limitOutcome.ok) return limitOutcome;
      }

      if (typeof privacyHidden === 'boolean') {
        account.privacyHidden = privacyHidden;
        account.updatedAt = now;
      }

      this.store.markDirty();
      const result = {
        ok: true,
        acct: elig.parsed.acct,
        privacyHidden: Boolean(account.privacyHidden),
        limitMode: limitOutcome?.mode || null,
        selfLimit: serializeSelfLimitStatus(account, { now, config: this.config }),
      };

      if (idempotencyKey) {
        this.store.saveIdempotentResult(idempotencyKey, result);
      }

      return result;
    });
  }

  /**
   * Hesap geçmişini banka arayüzü biçiminde (kararlı tür kodları, işaretli amount, balanceAfter, ref, category) sayfalı döndürür.
   * Dahili ham tür adları (market.buy vb.) dışarıya SIZDIRILMAZ.
   */
  getHistory(acct, { limit = 15, cursor = null, type = null, category = null, guild = null } = {}) {
    this.init();
    const parsed = parseAcct(acct);
    if (!parsed) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }
    const page = this.store.getHistoryForAccount(parsed.acct, { limit, cursor, type, category });
    const targetGuild = guild || this._guild;

    const items = (page.items || []).map((row) => {
      let ref = null;
      if (row.refKind === 'asset' || row.refKind === 'round') {
        ref = row.refRaw || null;
      } else if (row.refKind === 'transfer') {
        ref = row.refRaw ? this.resolveDisplayNameSync(row.refRaw, targetGuild) : null;
      } else if (row.refKind === 'duel') {
        const oppAcct =
          typeof this._duelCounterpartyResolver === 'function' && row.refRaw
            ? this._duelCounterpartyResolver(row.refRaw, parsed.acct)
            : null;
        ref = oppAcct ? this.resolveDisplayNameSync(oppAcct, targetGuild) : row.refRaw || null;
      }

      return {
        id: row.id,
        ts: row.ts,
        type: row.type,
        amount: row.amount,
        balanceAfter: row.balanceAfter,
        ref,
        category: row.category,
      };
    });

    return {
      ok: true,
      acct: parsed.acct,
      items,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  /**
   * Net servet liderlik tablosunu hesaplar (kumar kazancına göre sıralama KESİNLİKLE YOK).
   * Haftalık ve aylık anlık kayıtları günceller.
   */
  getLeaderboard({ scope = 'networth', period = 'week', guild = null, lang = 'tr', now = this.now() } = {}) {
    this.init();
    if (scope !== 'networth') {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Yalnızca net servet (networth) sıralaması desteklenir.',
      };
    }

    const normPeriod = period === 'month' ? 'month' : 'week';
    const periodKey =
      normPeriod === 'month'
        ? getIstanbulMonth(now, this.config.TIMEZONE)
        : getIstanbulWeekKey(now, this.config.TIMEZONE);

    const g = guild || this._guild;
    const rows = [];

    for (const acc of this.store.accounts.values()) {
      if (acc.status === 'deleted') continue;
      const { portfolioValue, piggyBankValue } = this._getPortfolioMetrics(acc.acct);
      const netWorth = acc.balance + portfolioValue + piggyBankValue;

      const parsed = parseAcct(acc.acct);
      let isStaff = false;
      let displayLabel = acc.acct;

      if (parsed?.kind === 'discord') {
        const mem = g?.members?.cache?.get?.(parsed.id) || null;
        if (mem) {
          isStaff = isStaffMember(mem, this.config);
          displayLabel = mem.displayName || mem.user?.username || `Üye`;
        } else {
          const reg =
            typeof this.db?.getRegistrationByDiscordId === 'function'
              ? this.db.getRegistrationByDiscordId(parsed.id)
              : null;
          displayLabel = reg?.displayName || reg?.realName || `Discord Üyesi`;
        }
      } else if (parsed?.kind === 'google') {
        displayLabel = lang === 'en' ? 'Site Member' : 'Site Üyesi';
      }

      rows.push({
        acct: acc.acct,
        netWorth,
        wallet: acc.balance,
        portfolio: portfolioValue,
        privacyHidden: Boolean(acc.privacyHidden),
        isStaff,
        rewardEligible: !(isStaff && this.config.LEADERBOARD.EXCLUDE_STAFF_FROM_REWARDS),
        displayLabel,
      });
    }

    // Büyükten küçüğe sırala (eşitlikte hesap kimliğine göre kararlı sıra)
    rows.sort((a, b) => {
      if (b.netWorth !== a.netWorth) return b.netWorth > a.netWorth ? 1 : -1;
      return a.acct < b.acct ? -1 : a.acct > b.acct ? 1 : 0;
    });

    const topN = this.config.LEADERBOARD.TOP || 10;
    let anonCounter = 0;
    const items = rows.slice(0, topN).map((row, idx) => {
      let label = row.displayLabel;
      let acctOut = row.acct;
      if (row.privacyHidden) {
        anonCounter += 1;
        label = lang === 'en' ? `Anonymous #${anonCounter}` : `Anonim #${anonCounter}`;
        acctOut = null; // Gizli kullanıcıların kimliği listede dışarıya açılmaz
      }
      return {
        rank: idx + 1,
        acct: acctOut,
        label,
        netWorth: toAmountString(row.netWorth),
        privacyHidden: row.privacyHidden,
        isStaff: row.isStaff,
        rewardEligible: row.rewardEligible,
      };
    });

    const snapshotPayload = {
      scope: 'networth',
      period: normPeriod,
      periodKey,
      updatedAt: now,
      totalRankedAccounts: rows.length,
      items,
    };

    // Haftalık/aylık anlık görüntüyü sakla
    if (!this.store.leaderboardSnapshots) {
      this.store.leaderboardSnapshots = { week: null, month: null };
    }
    this.store.leaderboardSnapshots[normPeriod] = {
      periodKey,
      updatedAt: now,
      topCount: items.length,
    };
    this.store.markDirty();

    return { ok: true, ...snapshotPayload };
  }

  refreshLeaderboardSnapshots({ guild = null, now = this.now() } = {}) {
    this.getLeaderboard({ scope: 'networth', period: 'week', guild, now });
    this.getLeaderboard({ scope: 'networth', period: 'month', guild, now });
  }

  /**
   * Hesap durumunu değiştirir: 'active' | 'frozen' | 'deleted'.
   * - 'deleted' olduğunda kalan bakiye 'account.delete.burn' ile yakılır,
   *   hesap ve kişisel veriler silinir, defterde kimlik 'deleted' olarak anonimleştirilir.
   */
  async setAccountStatus({
    acct,
    status,
    actorId = 'system',
    reason = 'STATUS_CHANGE',
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    const parsed = parseAcct(acct);
    if (!parsed) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }
    if (!['active', 'frozen', 'deleted'].includes(status)) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap durumu (active, frozen veya deleted olmalıdır).' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    return this.store.withAccountLock(parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const existing = this.store.getAccount(parsed.acct);

      if (status === 'deleted') {
        await this._runAccountLifecycleHooks({ acct: parsed.acct, status: 'deleted', now });
        let burnedAmount = 0n;
        if (existing && existing.balance > 0n) {
          burnedAmount = existing.balance;
          await this.store.appendLedger({
            ts: now,
            type: 'account.delete.burn',
            from: parsed.acct,
            to: this.config.SYSTEM_ACCOUNTS.BURN,
            amount: burnedAmount,
            idempotencyKey,
            meta: { code: 'ACCOUNT_DELETE' },
          });
        }

        // Hesap ve tüm kişisel ayar/PnL verilerini sil
        const existed = this.store.accounts.delete(parsed.acct);
        if (existed) {
          this.store.deletedAccountCount += 1;
        }

        // Defterdeki kimlik izlerini 'deleted' ile anonimleştir (arz değişmezi korunur)
        const anonInfo = this.store.anonymizeAccountInLedgers(parsed.acct);
        this.store.markDirty();
        this.store.snapshot(true);

        this.store.appendAudit({
          actorId,
          action: 'account.delete',
          targetAcct: 'deleted',
          amount: burnedAmount,
          reasonCode: String(reason || 'ACCOUNT_DELETED').slice(0, 64),
          ts: now,
        });

        const res = {
          ok: true,
          acct: parsed.acct,
          status: 'deleted',
          burnedAmount: toAmountString(burnedAmount),
          anonymizedLines: anonInfo.linesUpdated,
        };
        if (idempotencyKey) this.store.saveIdempotentResult(idempotencyKey, res);
        return res;
      }

      // active veya frozen
      let target = existing;
      if (!target) {
        target = this.store._ensureAccountObject(parsed.acct, now);
      }

      target.status = status;
      target.updatedAt = now;
      this.store.markDirty();

      if (status === 'frozen') {
        await this._runAccountLifecycleHooks({ acct: parsed.acct, status: 'frozen', now });
      }

      this.store.appendAudit({
        actorId,
        action: status === 'frozen' ? 'account.freeze' : 'account.unfreeze',
        targetAcct: parsed.acct,
        amount: null,
        reasonCode: String(reason || 'ADMIN_STATUS').slice(0, 64),
        ts: now,
      });

      await this._sendStaffLog(
        guild,
        `🛡️ **Pi_COİN Hesap Durumu Güncellendi:** \`${parsed.acct}\` ➜ \`${status}\` (Yetkili: \`${actorId}\`)`
      );

      const res = {
        ok: true,
        acct: parsed.acct,
        status: target.status,
      };
      if (idempotencyKey) this.store.saveIdempotentResult(idempotencyKey, res);
      return res;
    });
  }

  /**
   * Üye sunucudan ayrıldığında Discord hesabını siler ve defterde anonimleştirir.
   */
  async handleMemberRemove(member) {
    const uid = member?.id || member?.user?.id;
    if (!uid) return null;
    const acct = formatDiscordAcct(uid);
    if (!acct || !this.store.getAccount(acct)) return null;
    return this.setAccountStatus({
      acct,
      status: 'deleted',
      actorId: 'system:member_remove',
      reason: 'GUILD_MEMBER_REMOVE',
    });
  }

  /**
   * Developer bakiye düzeltmesi (±1.000.000 üst sınırı, defter türü 'admin.adjust', audit + yetkili log).
   */
  async adminAdjustBalance({
    acct,
    delta: rawDelta,
    adminId,
    reason,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    if (this.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }

    const parsed = parseAcct(acct);
    if (!parsed) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }

    const delta = parseAmount(rawDelta, { allowZero: false, allowNegative: true });
    const maxAbs = BigInt(this.config.ADMIN.MAX_ADJUST_AMOUNT || 1_000_000);
    if (delta === null || absBigInt(delta) > maxAbs) {
      return {
        ok: false,
        code: 'INVALID_AMOUNT',
        error: `Düzeltme tutarı sıfır dışında ±${maxAbs} aralığında tam sayı olmalıdır.`,
      };
    }

    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Sebep en az 3 karakter olmalıdır.' };
    }

    if (idempotencyKey) {
      const cached = this.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    return this.store.withAccountLock(parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const account = this.store._ensureAccountObject(parsed.acct, now);
      if (delta < 0n && account.balance + delta < 0n) {
        return {
          ok: false,
          code: 'INSUFFICIENT_FUNDS',
          error: 'Negatif bakiyeye düşürülemez; hesabın mevcut bakiyesi yetersiz.',
          balance: toAmountString(account.balance),
        };
      }

      const isMint = delta > 0n;
      const magnitude = absBigInt(delta);

      const [entry] = await this.store.appendLedger({
        ts: now,
        type: 'admin.adjust',
        from: isMint ? this.config.SYSTEM_ACCOUNTS.MINT : parsed.acct,
        to: isMint ? parsed.acct : this.config.SYSTEM_ACCOUNTS.BURN,
        amount: magnitude,
        idempotencyKey,
        meta: { code: isMint ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT' },
      });

      this.store.appendAudit({
        actorId: adminId,
        action: 'admin.adjust',
        targetAcct: parsed.acct,
        amount: delta,
        reasonCode: cleanReason.replace(/[^A-Za-z0-9_ÇĞİÖŞÜçğıöşü-]/g, '_').slice(0, 64),
        ts: now,
      });

      this.store.snapshot(true);

      await this._sendStaffLog(
        guild,
        `⚖️ **Pi_COİN Bakiye Düzeltmesi (\`admin.adjust\`):** Hedef \`${parsed.acct}\` | Tutar: \`${isMint ? '+' : '−'}${formatPi(magnitude, 'tr')}\` | Yeni Bakiye: \`${formatPi(account.balance, 'tr')}\` | Developer: \`${adminId}\` | Defter #\`${entry.seq}\``
      );

      const res = {
        ok: true,
        seq: entry.seq,
        acct: parsed.acct,
        delta: toAmountString(delta),
        balance: toAmountString(account.balance),
      };
      if (idempotencyKey) this.store.saveIdempotentResult(idempotencyKey, res);
      return res;
    });
  }

  /**
   * /ekonomi durum için kimliksiz sistem sağlık ve arz özetini döndürür.
   */
  getAdminStatus({ now = this.now() } = {}) {
    this.init();
    const sys = this.store.getSystemBalances();
    const flow24h = this.store.get24hFlowSummary(now);
    const inv = this.store.verifyInvariants();
    const today = getIstanbulDay(now, this.config.TIMEZONE);
    const faucetUsedToday = this.store.faucetDaily.day === today ? this.store.faucetDaily.used : 0n;
    const faucetCap = BigInt(this.config.FAUCET_DAILY_CAP || 5_000_000);

    let activeCount = 0;
    let frozenCount = 0;
    for (const acc of this.store.accounts.values()) {
      if (acc.status === 'frozen') frozenCount += 1;
      else if (acc.status === 'active') activeCount += 1;
    }

    const warnings = [];
    if (this.store.writeLocked) {
      warnings.push(`WRITE_LOCKED:${this.store.writeLockReason || 'INVARIANT'}`);
    }
    if (!inv.ok) {
      warnings.push(`INVARIANT_FAILED:${inv.reason}`);
    }
    if (faucetUsedToday >= faucetCap) {
      warnings.push('FAUCET_DAILY_CAP_REACHED');
    }

    return {
      ok: true,
      writeLocked: this.store.writeLocked,
      writeLockReason: this.store.writeLockReason,
      invariantOk: inv.ok,
      totalSupply: toAmountString(sys.netSupply),
      totalMint: toAmountString(sys.totalMint),
      totalBurn: toAmountString(sys.totalBurn),
      treasury: toAmountString(sys.treasury),
      escrow: toAmountString(sys.escrow || 0n),
      lastSeq: sys.lastSeq,
      flow24h: {
        faucet: toAmountString(flow24h.faucet),
        fee: toAmountString(flow24h.fee),
        tax: toAmountString(flow24h.tax),
        burn: toAmountString(flow24h.burn),
        transferVolume: toAmountString(flow24h.transferVolume),
        txCount: flow24h.txCount,
      },
      faucetDailyUsed: toAmountString(faucetUsedToday),
      faucetDailyCap: toAmountString(faucetCap),
      accounts: {
        active: activeCount,
        frozen: frozenCount,
        deleted: this.store.deletedAccountCount,
        total: this.store.accounts.size,
      },
      warnings,
      lastVerifyResult: this.store.lastVerifyResult,
      factsCount: getFactsCount(),
      selfLimitEnabled: this.config.SELF_LIMIT_ENABLED !== false,
      maxPayoutPerRound: toAmountString(this.config.MAX_PAYOUT_PER_ROUND || 5_000_000),
    };
  }

  /**
   * /ekonomi rapor için üst 10 servet ve şüpheli transfer listesini döndürür.
   */
  getAdminReport({ guild = null, now = this.now() } = {}) {
    this.init();
    const lb = this.getLeaderboard({ scope: 'networth', period: 'month', guild, now });
    return {
      ok: true,
      topNetWorth: lb.items || [],
      suspiciousTransfers: [...(this.store.suspiciousTransfers || [])].reverse().slice(0, 15),
    };
  }

  /**
   * /ekonomi yedek-al için anlık görüntü yedeği oluşturur.
   */
  adminTakeBackup({ adminId, now = this.now() }) {
    this.init();
    const res = this.store.createDailyBackup({ force: true });
    this.store.appendAudit({
      actorId: adminId,
      action: 'admin.backup',
      targetAcct: null,
      amount: null,
      reasonCode: 'MANUAL_BACKUP',
      ts: now,
    });
    return { ok: true, ...res };
  }

  /**
   * Rastgele bilgi kartı döndürür.
   */
  getRandomFactCard(lang = 'tr', opts = {}) {
    return getRandomFact(lang, opts);
  }

  // =========================================================
  // İKİ ADIMLI ONAY JETONLARI (Transfer > 1000 & Admin Adjust)
  // =========================================================

  createConfirmationToken({ kind, ownerId, payload, ttlMs = this.config.ADMIN.CONFIRM_TTL_MS || 120_000 }) {
    this._prunePendingConfirmations();
    const token = crypto.randomBytes(6).toString('hex');
    this._pendingConfirmations.set(token, {
      kind,
      ownerId: String(ownerId),
      payload,
      expiresAt: this.now() + ttlMs,
    });
    return token;
  }

  consumeConfirmationToken(token, { kind, ownerId }) {
    this._prunePendingConfirmations();
    const entry = this._pendingConfirmations.get(String(token || ''));
    if (!entry) return { ok: false, reason: 'EXPIRED_OR_USED' };
    if (entry.kind !== kind) return { ok: false, reason: 'INVALID_KIND' };
    if (entry.ownerId !== String(ownerId)) return { ok: false, reason: 'NOT_OWNER' };
    this._pendingConfirmations.delete(String(token));
    return { ok: true, payload: entry.payload };
  }

  cancelConfirmationToken(token, { ownerId }) {
    const entry = this._pendingConfirmations.get(String(token || ''));
    if (!entry) return false;
    if (entry.ownerId !== String(ownerId)) return false;
    this._pendingConfirmations.delete(String(token));
    return true;
  }

  _prunePendingConfirmations() {
    const nowMs = this.now();
    for (const [k, v] of this._pendingConfirmations.entries()) {
      if (!v || v.expiresAt <= nowMs) {
        this._pendingConfirmations.delete(k);
      }
    }
  }
}

module.exports = {
  EconomyService,
  formatDiscordAcct,
  formatGoogleAcct,
  parseAcct,
  isStaffMember,
  isStrictEconomyDeveloper,
  isUserAccountId,
};
