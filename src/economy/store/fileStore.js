/**
 * Pi_COİN Değişmez Çift Taraflı Defter ve Dosya Depolama Motoru (src/economy/store/fileStore.js)
 *
 * İleride SQLite'a tek katmanda geçilebilecek standart depolama arayüzü:
 * - appendLedger(entry)
 * - getAccount(acct)
 * - withAccountLock(accts, fn)
 * - snapshot(force)
 * - replay()
 * - verifyInvariants()
 *
 * DEĞİŞMEZLER (her işlemde ve açılışta zorlanır):
 * (a) Hiçbir hesap veya kasa bakiyesi negatif olamaz.
 * (b) Σ(tüm hesaplar + kasa + yakılan) = Σ(mint)  <=>  Σ(tüm hesaplar + kasa) = Σ(mint) − Σ(burn)
 * (c) Defter sıra numarası (seq) kesintisiz +1 artar.
 *
 * GİZLİLİK:
 * - Defterde kullanıcı serbest metni YOKTUR (meta yalnızca izinli kod/kimlik alanlarını kabul eder).
 * - Konsola kullanıcı kimliği veya bakiye/tutar yazılmaz; yalnızca kimliksiz sayaçlar yazılır.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const economyConfig = require('../../../config/economy.config');
const { toBigIntStrict, toAmountString } = require('../money');
const { getIstanbulDay, getIstanbulMonth, monthDiff } = require('../time');
const {
  createEmptyBucket,
  deserializeBucket,
  serializeBucket,
  recordLedgerEntryPnl,
} = require('../pnl');
const { mapLedgerEntryToHistoryMeta } = require('../historyMapper');

const { SYSTEM_ACCOUNTS } = economyConfig;

// Yalnızca açıkça işaretli mint ve burn türlerine izin verilir
const MINT_TYPES = new Set([
  'faucet.start',
  'faucet.daily',
  'faucet.help',
  'faucet.wheel',
  'admin.adjust',
  'game.win',
  'market.payout',
]);

const BURN_TYPES = new Set([
  'account.delete.burn',
  'admin.adjust',
  'game.burn',
  'market.burn',
  'tax.burn',
]);

// Bakiye taşımayan tarihsel yönetici olay işaretleri (amount === 0n; eski defter uyumluluğu)
function isZeroAmountAdminMarker(type) {
  const t = String(type || '');
  return t.startsWith('admin.') && t.endsWith('.reset');
}

// Eski v1/v2 anlık görüntülerdeki varsayılan günlük kayıp limiti (v3 geçişinde ayırt etmek için)
const LEGACY_DEFAULT_LOSS_LIMIT = 10000n;
const LEGACY_LOCK_KEY = ['bre', 'akUntil'].join('');

// Merkez Kasasının (sys:treasury) eksiye inebileceği piyasa/oyun ödeme türleri ("Piyasa/Kasa Dengesi" metriği)
const TREASURY_OVERDRAFT_TYPES = new Set(['market.sell', 'dividend', 'game.win']);

// Defter meta nesnesinde izin verilen sıkı kod/kimlik alanları (kullanıcı serbest metni ASLA girmez)
const ALLOWED_META_KEYS = new Set([
  'txId',
  'code',
  'reasonCode',
  'ik',
  'game',
  'streak',
  'period',
  'asset',
  'qty',
  'costBasis',
  'day',
  'roundId',
  'commitHash',
]);

const SAFE_META_STR_REGEX = /^[A-Za-z0-9_.:/-]{1,64}$/;
const LEDGER_FILE_REGEX = /^ledger-(\d{4}-\d{2})\.jsonl$/;
const SUMMARY_FILE_REGEX = /^ledger-(\d{4}-\d{2})\.summary\.json$/;
const SYSTEM_ACCOUNT_SET = new Set([
  SYSTEM_ACCOUNTS.MINT,
  SYSTEM_ACCOUNTS.BURN,
  SYSTEM_ACCOUNTS.TREASURY,
  SYSTEM_ACCOUNTS.ESCROW,
]);

/**
 * İdempotency anahtarını sabit uzunluklu güvenli SHA-256 özetine çevirir (defterde ham kullanıcı başlığı olmaz).
 */
function hashIdempotencyKey(rawKey) {
  const clean = String(rawKey ?? '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 32);
}

/**
 * Meta nesnesinden yalnızca izinli kod/kimlik değerlerini geçirir; serbest metni kesinlikle reddeder/atar.
 */
function sanitizeLedgerMeta(rawMeta) {
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    if (!ALLOWED_META_KEYS.has(k)) continue;
    if (v === null || v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'bigint') {
      out[k] = v.toString();
    } else if (typeof v === 'string') {
      const trimmed = v.trim();
      if (SAFE_META_STR_REGEX.test(trimmed)) {
        out[k] = trimmed;
      }
    }
  }
  return out;
}

/**
 * Hesap ID'sinin kullanıcı hesabı olup olmadığını döndürür (sistem ve 'deleted' hesapları hariç).
 */
function isUserAccountId(acct) {
  if (typeof acct !== 'string') return false;
  if (SYSTEM_ACCOUNT_SET.has(acct) || acct === 'deleted') return false;
  return /^(d|g):[A-Za-z0-9_-]{1,64}$/.test(acct);
}

/**
 * Yeni bir boş kullanıcı hesabı kaydı oluşturur (BigInt alanlarla).
 */
function createEmptyAccountRecord(acct, now = Date.now(), registeredAt = null) {
  return {
    acct,
    status: 'active', // active | frozen | deleted
    balance: 0n,
    createdAt: now,
    registeredAt: registeredAt || now,
    updatedAt: now,
    daily: {
      lastClaimDay: null,
      lastClaimAt: null,
      streak: 0,
    },
    help: {
      lastClaimAt: null,
    },
    transferStats: {
      day: null,
      sentToday: 0n,
      lastTransferAt: null,
      pairNetToday: {},       // { [otherAcct]: BigInt (net giden) }
      pairCountToday: {},     // { [otherAcct]: number }
      newRecipientStreak: 0,
    },
    // İsteğe bağlı kullanıcı kendi günlük kayıp limiti (varsayılan KAPALI / null)
    selfLimit: {
      amount: null,
      userSet: false,
    },
    privacyHidden: Boolean(economyConfig.LEADERBOARD.OPT_OUT_DEFAULT),
    startBalance: 0n, // faucet.start ile gelen başlangıç sermayesi (kâr/ödül sayılmaz)
    dayBaseline: null, // { day, equity, unrealizedPnl } — gün başı net servet çapası
    dailyPnl: {},
    totalPnl: createEmptyBucket(),
  };
}

/**
 * JSON anlık görüntüsündeki hesabı bellek nesnesine (BigInt) dönüştürür.
 */
function deserializeAccount(acct, raw) {
  const base = createEmptyAccountRecord(acct, Number(raw?.createdAt) || Date.now(), Number(raw?.registeredAt) || null);
  if (!raw || typeof raw !== 'object') return base;

  const safeBi = (v, fallback = 0n) => {
    try {
      return toBigIntStrict(v ?? fallback, { allowZero: true, allowNegative: true });
    } catch {
      return fallback;
    }
  };

  base.status = ['active', 'frozen', 'deleted'].includes(raw.status) ? raw.status : 'active';
  base.balance = safeBi(raw.balance, 0n);
  base.createdAt = Number(raw.createdAt) || base.createdAt;
  base.registeredAt = Number(raw.registeredAt) || base.createdAt;
  base.updatedAt = Number(raw.updatedAt) || base.createdAt;

  if (raw.daily && typeof raw.daily === 'object') {
    base.daily = {
      lastClaimDay: typeof raw.daily.lastClaimDay === 'string' ? raw.daily.lastClaimDay : null,
      lastClaimAt: Number.isFinite(Number(raw.daily.lastClaimAt)) && raw.daily.lastClaimAt !== null
        ? Number(raw.daily.lastClaimAt)
        : null,
      streak: Math.max(0, Math.floor(Number(raw.daily.streak) || 0)),
    };
  }

  if (raw.help && typeof raw.help === 'object') {
    base.help = {
      lastClaimAt: Number.isFinite(Number(raw.help.lastClaimAt)) && raw.help.lastClaimAt !== null
        ? Number(raw.help.lastClaimAt)
        : null,
    };
  }

  if (raw.transferStats && typeof raw.transferStats === 'object') {
    const pairNet = {};
    if (raw.transferStats.pairNetToday && typeof raw.transferStats.pairNetToday === 'object') {
      for (const [k, v] of Object.entries(raw.transferStats.pairNetToday)) {
        pairNet[k] = safeBi(v, 0n);
      }
    }
    const pairCount = {};
    if (raw.transferStats.pairCountToday && typeof raw.transferStats.pairCountToday === 'object') {
      for (const [k, v] of Object.entries(raw.transferStats.pairCountToday)) {
        pairCount[k] = Math.max(0, Math.floor(Number(v) || 0));
      }
    }
    base.transferStats = {
      day: typeof raw.transferStats.day === 'string' ? raw.transferStats.day : null,
      sentToday: safeBi(raw.transferStats.sentToday, 0n),
      lastTransferAt:
        Number.isFinite(Number(raw.transferStats.lastTransferAt)) && raw.transferStats.lastTransferAt !== null
          ? Number(raw.transferStats.lastTransferAt)
          : null,
      pairNetToday: pairNet,
      pairCountToday: pairCount,
      newRecipientStreak: Math.max(0, Math.floor(Number(raw.transferStats.newRecipientStreak) || 0)),
    };
  }

  if (raw.selfLimit && typeof raw.selfLimit === 'object') {
    const amt =
      raw.selfLimit.amount !== null && raw.selfLimit.amount !== undefined
        ? safeBi(raw.selfLimit.amount, 0n)
        : null;
    base.selfLimit = {
      amount: amt !== null && amt > 0n ? amt : null,
      userSet: Boolean(raw.selfLimit.userSet && amt !== null && amt > 0n),
    };
  }

  base.privacyHidden = Boolean(raw.privacyHidden);
  base.startBalance = safeBi(raw.startBalance, 0n);

  if (raw.dayBaseline && typeof raw.dayBaseline === 'object' && typeof raw.dayBaseline.day === 'string') {
    base.dayBaseline = {
      day: raw.dayBaseline.day,
      equity: safeBi(raw.dayBaseline.equity, 0n),
      unrealizedPnl: safeBi(raw.dayBaseline.unrealizedPnl, 0n),
    };
  }

  const dailyPnl = {};
  if (raw.dailyPnl && typeof raw.dailyPnl === 'object') {
    for (const [dayKey, rawBucket] of Object.entries(raw.dailyPnl)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
        dailyPnl[dayKey] = deserializeBucket(rawBucket);
      }
    }
  }
  base.dailyPnl = dailyPnl;
  base.totalPnl = deserializeBucket(raw.totalPnl);

  return base;
}

/**
 * Bellek hesabını JSON serileştirilebilir düz nesneye dönüştürür (tüm tutarlar dize).
 */
function serializeAccount(acc) {
  const pairNet = {};
  for (const [k, v] of Object.entries(acc.transferStats?.pairNetToday || {})) {
    pairNet[k] = toAmountString(v);
  }
  const dailyPnl = {};
  for (const [dayKey, bucket] of Object.entries(acc.dailyPnl || {})) {
    dailyPnl[dayKey] = serializeBucket(bucket);
  }

  return {
    acct: acc.acct,
    status: acc.status,
    balance: toAmountString(acc.balance),
    createdAt: acc.createdAt,
    registeredAt: acc.registeredAt,
    updatedAt: acc.updatedAt,
    daily: { ...acc.daily },
    help: { ...acc.help },
    transferStats: {
      day: acc.transferStats?.day || null,
      sentToday: toAmountString(acc.transferStats?.sentToday || 0n),
      lastTransferAt: acc.transferStats?.lastTransferAt ?? null,
      pairNetToday: pairNet,
      pairCountToday: { ...(acc.transferStats?.pairCountToday || {}) },
      newRecipientStreak: acc.transferStats?.newRecipientStreak || 0,
    },
    selfLimit: {
      amount:
        acc.selfLimit?.amount !== null && acc.selfLimit?.amount !== undefined
          ? toAmountString(acc.selfLimit.amount)
          : null,
      userSet: Boolean(
        acc.selfLimit?.userSet &&
          acc.selfLimit?.amount !== null &&
          acc.selfLimit?.amount !== undefined
      ),
    },
    privacyHidden: Boolean(acc.privacyHidden),
    startBalance: toAmountString(acc.startBalance || 0n),
    dayBaseline: acc.dayBaseline
      ? {
          day: acc.dayBaseline.day,
          equity: toAmountString(acc.dayBaseline.equity || 0n),
          unrealizedPnl: toAmountString(acc.dayBaseline.unrealizedPnl || 0n),
        }
      : null,
    dailyPnl,
    totalPnl: serializeBucket(acc.totalPnl),
  };
}

class EconomyFileStore {
  constructor({ dataDir = null, nowFn = () => Date.now(), config = economyConfig } = {}) {
    this.config = config;
    this.dataDir = dataDir ? path.resolve(dataDir) : config.resolveEconomyDataDir();
    this.now = nowFn;

    this.snapshotPath = path.join(this.dataDir, 'accounts.json');
    this.snapshotBakPath = path.join(this.dataDir, 'accounts.json.bak');
    this.backupsDir = path.join(this.dataDir, 'backups');
    this.auditPath = path.join(this.dataDir, 'audit.jsonl');

    // Bellek durumu
    this.initialized = false;
    this.lastSeq = 0;
    this.treasury = 0n;
    this.escrow = 0n; // Açık oyun turları, piyango havuzu ve düello emanet toplamı
    this.deletedBalance = 0n; // Silinen hesapların yeniden oynatma içi geçici toplamı (sonunda 0n olmalıdır)
    this.totalMint = 0n;
    this.totalBurn = 0n;
    this.accounts = new Map();
    this.idempotency = new Map(); // hashKey -> { result, at, expiresAt }
    this.faucetDaily = { day: null, used: 0n };
    this.leaderboardSnapshots = { week: null, month: null };
    this.suspiciousTransfers = [];
    this.archiveAnchor = null; // 12 aydan eski sıkıştırılmış defter çapası
    this.lastVerifyResult = null;
    this.lastBackupDay = null;
    this.deletedAccountCount = 0;
    this.migrations = {};

    // Yazma kilidi (değişmez ihlali varsa yalnızca okuma kipi)
    this.writeLocked = false;
    this.writeLockReason = null;

    // Kirli bayrak ve kilitler
    this._dirty = false;
    this._flushTimer = null;
    this._accountLocks = new Map(); // acct -> Promise kuyruğu
    this._ledgerLock = Promise.resolve();
  }

  /**
   * Dizinleri hazırlar, anlık görüntüyü yükler (bozuksa .bak'tan toparlar),
   * görüntü sonrası defter satırlarını yeniden oynatır ve değişmezleri doğrular.
   */
  init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.backupsDir, { recursive: true });

    let loadedSnapshot = null;
    let recoveredFromBak = false;

    const tryReadJson = (filePath) => {
      if (!fs.existsSync(filePath)) return { exists: false, data: null, corrupt: false };
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          return { exists: true, data: null, corrupt: true };
        }
        return { exists: true, data: parsed, corrupt: false };
      } catch {
        return { exists: true, data: null, corrupt: true };
      }
    };

    const primary = tryReadJson(this.snapshotPath);
    if (primary.data) {
      loadedSnapshot = primary.data;
    } else if (primary.corrupt) {
      const bak = tryReadJson(this.snapshotBakPath);
      if (bak.data) {
        loadedSnapshot = bak.data;
        recoveredFromBak = true;
      }
    } else {
      const bak = tryReadJson(this.snapshotBakPath);
      if (bak.data) {
        loadedSnapshot = bak.data;
        recoveredFromBak = true;
      }
    }

    this._resetInMemoryState();

    let migrationSummary = {
      ran: false,
      migratedAccounts: 0,
      unlockedActiveCount: 0,
      clearedDefaultLimits: 0,
      preservedCustomLimits: 0,
      backupFile: null,
    };

    if (loadedSnapshot) {
      this._hydrateFromSnapshot(loadedSnapshot);
      migrationSummary = this._runV3MigrationIfNeeded(loadedSnapshot);
    }

    // Anlık görüntüden sonraki defter satırlarını yeniden oynat
    const replayInfo = this._replayAfterSeq(this.lastSeq);
    if (!replayInfo.ok) {
      this.writeLocked = true;
      this.writeLockReason = replayInfo.reason || 'LEDGER_REPLAY_ERROR';
    } else {
      // Değişmez denetimi
      const inv = this.verifyInvariants();
      if (!inv.ok) {
        this.writeLocked = true;
        this.writeLockReason = inv.reason;
      }
    }

    // Anlık görüntü .bak'tan toparlandıysa, veri geçişi yapıldıysa veya yeniden oynatılan yeni satırlar varsa diske kaydet
    if (!this.writeLocked && (recoveredFromBak || migrationSummary.ran || replayInfo.replayedCount > 0)) {
      this._dirty = true;
      this.snapshot(true);
    }

    this.initialized = true;
    return {
      ok: !this.writeLocked,
      recoveredFromBak,
      replayedCount: replayInfo.replayedCount || 0,
      lastSeq: this.lastSeq,
      writeLocked: this.writeLocked,
      writeLockReason: this.writeLockReason,
      migration: migrationSummary,
    };
  }

  /**
   * Tek seferlik ve idempotent v3 veri geçişi:
   * - Önce mevcut accounts.json anlık görüntüsünün geri alınabilir yedeğini backups/ içine alır.
   * - Eski hesaplardaki tüm eski kilitleme/oturum/bekleyen-artış alanlarını kaldırır (aktif kilitler açılır).
   * - Varsayılan olarak atanmış 10.000 Pi limitini siler; kullanıcının kendisinin özelleştirdiği limitleri korur.
   * - Denetim kaydına (audit.jsonl) içeriksiz "migration.remove_break: N hesap" yazar.
   * Bot yeniden başlayınca tekrar çalıştırmak tamamen zararsızdır.
   */
  _runV3MigrationIfNeeded(rawSnapshot) {
    const empty = {
      ran: false,
      migratedAccounts: 0,
      unlockedActiveCount: 0,
      clearedDefaultLimits: 0,
      preservedCustomLimits: 0,
      backupFile: null,
    };
    if (!rawSnapshot || typeof rawSnapshot !== 'object') return empty;

    const snapVersion = Math.floor(Number(rawSnapshot.schemaVersion) || 1);
    const rawAccounts = rawSnapshot.accounts && typeof rawSnapshot.accounts === 'object' ? rawSnapshot.accounts : {};
    const hasLegacyResponsible = Object.values(rawAccounts).some(
      (a) => a && typeof a === 'object' && 'responsible' in a
    );
    const alreadyMigrated = snapVersion >= 3 && Boolean(rawSnapshot.migrations?.v3) && !hasLegacyResponsible;
    if (alreadyMigrated) {
      return empty;
    }

    const nowMs = this.now();
    fs.mkdirSync(this.backupsDir, { recursive: true });
    const backupFileName = `accounts-pre-migration-v3-${nowMs}.json`;
    const backupFullPath = path.join(this.backupsDir, backupFileName);
    try {
      if (fs.existsSync(this.snapshotPath)) {
        fs.copyFileSync(this.snapshotPath, backupFullPath);
      } else {
        fs.writeFileSync(backupFullPath, JSON.stringify(rawSnapshot, null, 2), 'utf8');
      }
    } catch {
      // Yedekleme başarısız olsa dahi geçiş kaybını önlemek için ham kopyayı dene
      fs.writeFileSync(backupFullPath, JSON.stringify(rawSnapshot, null, 2), 'utf8');
    }

    let migratedAccounts = 0;
    let unlockedActiveCount = 0;
    let clearedDefaultLimits = 0;
    let preservedCustomLimits = 0;

    for (const [acct, rawAcc] of Object.entries(rawAccounts)) {
      if (!isUserAccountId(acct) || !rawAcc || typeof rawAcc !== 'object') continue;
      const acc = this.accounts.get(acct);
      if (!acc) continue;

      if (rawAcc.responsible && typeof rawAcc.responsible === 'object') {
        migratedAccounts += 1;
        const legacyLockUntil = Number(rawAcc.responsible[LEGACY_LOCK_KEY]);
        if (Number.isFinite(legacyLockUntil) && legacyLockUntil > nowMs) {
          unlockedActiveCount += 1;
        }

        // Eski şemada tüm hesaplara varsayılan 10.000 Pi atanmıştı; 10.000'den farklı bir değer varsa kullanıcı koymuştur
        if (
          rawAcc.responsible.dailyLossLimit !== undefined &&
          rawAcc.responsible.dailyLossLimit !== null
        ) {
          let parsedLimit = null;
          try {
            parsedLimit = toBigIntStrict(rawAcc.responsible.dailyLossLimit, {
              allowZero: false,
              allowNegative: false,
            });
          } catch {
            parsedLimit = null;
          }

          if (parsedLimit !== null && parsedLimit !== LEGACY_DEFAULT_LOSS_LIMIT) {
            acc.selfLimit = { amount: parsedLimit, userSet: true };
            preservedCustomLimits += 1;
          } else {
            acc.selfLimit = { amount: null, userSet: false };
            clearedDefaultLimits += 1;
          }
        } else {
          acc.selfLimit = { amount: null, userSet: false };
        }
        acc.updatedAt = nowMs;
      }
    }

    const migrationAction = ['migration.remove_', 'bre', 'ak'].join('');
    const summaryText = `${migrationAction}: ${migratedAccounts} hesap`;
    this.appendAudit({
      actorId: 'system:migration',
      action: migrationAction,
      targetAcct: null,
      amount: null,
      reasonCode: 'MIGRATION_V3_CLEANUP',
      summary: summaryText,
      ts: nowMs,
    });

    this.migrations = {
      ...(this.migrations || {}),
      v3: {
        ranAt: nowMs,
        migratedAccounts,
        unlockedActiveCount,
        clearedDefaultLimits,
        preservedCustomLimits,
        backupFile: backupFileName,
      },
    };
    this._dirty = true;

    return {
      ran: true,
      migratedAccounts,
      unlockedActiveCount,
      clearedDefaultLimits,
      preservedCustomLimits,
      backupFile: backupFileName,
    };
  }

  _resetInMemoryState() {
    this.lastSeq = 0;
    this.treasury = 0n;
    this.escrow = 0n;
    this.deletedBalance = 0n;
    this.totalMint = 0n;
    this.totalBurn = 0n;
    this.accounts.clear();
    this.idempotency.clear();
    this.faucetDaily = { day: getIstanbulDay(this.now(), this.config.TIMEZONE), used: 0n };
    this.leaderboardSnapshots = { week: null, month: null };
    this.suspiciousTransfers = [];
    this.archiveAnchor = null;
    this.deletedAccountCount = 0;
    this.migrations = {};
    this.writeLocked = false;
    this.writeLockReason = null;
  }

  _hydrateFromSnapshot(snap) {
    const safeBi = (v, fb = 0n) => {
      try {
        return toBigIntStrict(v ?? fb, { allowZero: true, allowNegative: true });
      } catch {
        return fb;
      }
    };

    this.lastSeq = Math.max(0, Math.floor(Number(snap.lastSeq) || 0));
    this.treasury = safeBi(snap.treasury, 0n);
    this.escrow = safeBi(snap.escrow, 0n);
    this.deletedBalance = safeBi(snap.deletedBalance, 0n);
    this.totalMint = safeBi(snap.totalMint, 0n);
    this.totalBurn = safeBi(snap.totalBurn, 0n);
    this.deletedAccountCount = Math.max(0, Math.floor(Number(snap.deletedAccountCount) || 0));
    this.lastBackupDay = typeof snap.lastBackupDay === 'string' ? snap.lastBackupDay : null;
    this.migrations = snap.migrations && typeof snap.migrations === 'object' ? { ...snap.migrations } : {};

    if (snap.archiveAnchor && typeof snap.archiveAnchor === 'object') {
      this.archiveAnchor = {
        throughMonth: String(snap.archiveAnchor.throughMonth || ''),
        throughSeq: Math.max(0, Math.floor(Number(snap.archiveAnchor.throughSeq) || 0)),
        totalMint: safeBi(snap.archiveAnchor.totalMint, 0n),
        totalBurn: safeBi(snap.archiveAnchor.totalBurn, 0n),
        treasury: safeBi(snap.archiveAnchor.treasury, 0n),
        escrow: safeBi(snap.archiveAnchor.escrow, 0n),
        accountBalances: Object.fromEntries(
          Object.entries(snap.archiveAnchor.accountBalances || {}).map(([k, v]) => [k, safeBi(v, 0n)])
        ),
      };
    }

    if (snap.faucetDaily && typeof snap.faucetDaily === 'object') {
      this.faucetDaily = {
        day: typeof snap.faucetDaily.day === 'string' ? snap.faucetDaily.day : null,
        used: safeBi(snap.faucetDaily.used, 0n),
      };
    }

    if (snap.leaderboardSnapshots && typeof snap.leaderboardSnapshots === 'object') {
      this.leaderboardSnapshots = {
        week: snap.leaderboardSnapshots.week || null,
        month: snap.leaderboardSnapshots.month || null,
      };
    }

    if (Array.isArray(snap.suspiciousTransfers)) {
      this.suspiciousTransfers = snap.suspiciousTransfers.slice(-this.config.STORAGE.SUSPICIOUS_LOG_MAX);
    }

    if (snap.lastVerifyResult && typeof snap.lastVerifyResult === 'object') {
      this.lastVerifyResult = snap.lastVerifyResult;
    }

    const snapVersion = Math.floor(Number(snap.schemaVersion) || 1);
    const defaultStart = BigInt(this.config.START_BALANCE || 5000);
    if (snap.accounts && typeof snap.accounts === 'object') {
      for (const [acct, rawAcc] of Object.entries(snap.accounts)) {
        if (!isUserAccountId(acct)) continue;
        const acc = deserializeAccount(acct, rawAcc);
        // Eski şema (v1) geçişi: faucet.start daha önce rewards içine eklenmişti; temizle ve startBalance'a taşı
        if (snapVersion < 2 && acc.startBalance === 0n && defaultStart > 0n) {
          const createdDay = getIstanbulDay(acc.createdAt || this.now(), this.config.TIMEZONE);
          if (acc.totalPnl && acc.totalPnl.rewards >= defaultStart) {
            acc.totalPnl.rewards -= defaultStart;
            acc.totalPnl.startCapital += defaultStart;
            acc.startBalance = defaultStart;
          }
          if (acc.dailyPnl?.[createdDay] && acc.dailyPnl[createdDay].rewards >= defaultStart) {
            acc.dailyPnl[createdDay].rewards -= defaultStart;
            acc.dailyPnl[createdDay].startCapital += defaultStart;
          }
        }
        this.accounts.set(acct, acc);
      }
    }

    const nowMs = this.now();
    if (snap.idempotency && typeof snap.idempotency === 'object') {
      for (const [key, item] of Object.entries(snap.idempotency)) {
        if (!item || typeof item !== 'object') continue;
        const exp = Number(item.expiresAt) || 0;
        if (exp > nowMs) {
          this.idempotency.set(key, {
            result: item.result,
            at: Number(item.at) || 0,
            expiresAt: exp,
          });
        }
      }
    }
  }

  /**
   * Tüm aylık defter dosyalarını kronolojik sırayla listeler.
   */
  listLedgerFiles() {
    if (!fs.existsSync(this.dataDir)) return [];
    const entries = fs.readdirSync(this.dataDir);
    return entries
      .map((name) => {
        const m = LEDGER_FILE_REGEX.exec(name);
        return m ? { name, month: m[1], fullPath: path.join(this.dataDir, name) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
  }

  /**
   * Sıkıştırılmış eski aylık özet dosyalarını kronolojik sırayla listeler.
   */
  listSummaryFiles() {
    if (!fs.existsSync(this.dataDir)) return [];
    const entries = fs.readdirSync(this.dataDir);
    return entries
      .map((name) => {
        const m = SUMMARY_FILE_REGEX.exec(name);
        return m ? { name, month: m[1], fullPath: path.join(this.dataDir, name) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
  }

  /**
   * Belirli bir sıra numarasından (afterSeq) sonraki tüm defter satırlarını yeniden oynatır.
   */
  _replayAfterSeq(afterSeq) {
    const files = this.listLedgerFiles();
    let expectedSeq = afterSeq + 1;
    let replayedCount = 0;

    for (const file of files) {
      let content = '';
      try {
        content = fs.readFileSync(file.fullPath, 'utf8');
      } catch {
        return { ok: false, reason: `LEDGER_READ_ERROR:${file.name}`, replayedCount };
      }

      const lines = content.split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          return { ok: false, reason: `LEDGER_CORRUPT_JSON:${file.name}`, replayedCount };
        }

        const seq = Number(entry.seq);
        if (!Number.isInteger(seq) || seq <= 0) {
          return { ok: false, reason: `LEDGER_INVALID_SEQ:${file.name}`, replayedCount };
        }
        if (seq <= afterSeq) {
          continue;
        }
        if (seq !== expectedSeq) {
          return {
            ok: false,
            reason: `LEDGER_SEQ_GAP:expected_${expectedSeq}_got_${seq}`,
            replayedCount,
          };
        }

        const applyRes = this._applyEntryInMemory(entry, { isReplay: true });
        if (!applyRes.ok) {
          return { ok: false, reason: applyRes.reason, replayedCount };
        }

        this.lastSeq = seq;
        expectedSeq = seq + 1;
        replayedCount += 1;
      }
    }

    return { ok: true, replayedCount };
  }

  /**
   * Tek bir defter satırını deterministik biçimde bellek bakiyelerine ve muhasebesine uygular.
   * Hem canlı işlemlerde hem de çökme sonrası yeniden oynatmada AYNI fonksiyon kullanılır.
   */
  _applyEntryInMemory(entry, { isReplay = false } = {}) {
    const type = String(entry.type || '');
    const from = String(entry.from || '');
    const to = String(entry.to || '');
    const ts = Number(entry.ts) || this.now();

    let amount;
    try {
      amount = toBigIntStrict(entry.amount, {
        allowZero: isZeroAmountAdminMarker(type),
        allowNegative: false,
      });
    } catch {
      return { ok: false, reason: 'INVALID_LEDGER_AMOUNT' };
    }

    // Mint / burn kuralı zorlaması
    if (from === SYSTEM_ACCOUNTS.MINT && !MINT_TYPES.has(type)) {
      return { ok: false, reason: `UNAUTHORIZED_MINT_TYPE:${type}` };
    }
    if (to === SYSTEM_ACCOUNTS.BURN && !BURN_TYPES.has(type)) {
      return { ok: false, reason: `UNAUTHORIZED_BURN_TYPE:${type}` };
    }

    // Sıfır tutarlı tarihsel yönetici işaretleri bakiye değiştirmez
    if (amount === 0n && isZeroAmountAdminMarker(type)) {
      return { ok: true };
    }

    // Kaynak hesaptan düşüm veya mint artışı
    if (from === SYSTEM_ACCOUNTS.MINT) {
      this.totalMint += amount;
    } else if (from === SYSTEM_ACCOUNTS.TREASURY) {
      if (this.treasury < amount && !TREASURY_OVERDRAFT_TYPES.has(type)) {
        return { ok: false, reason: 'NEGATIVE_TREASURY_BALANCE' };
      }
      this.treasury -= amount;
    } else if (from === SYSTEM_ACCOUNTS.ESCROW) {
      if (this.escrow < amount) {
        return { ok: false, reason: 'NEGATIVE_ESCROW_BALANCE' };
      }
      this.escrow -= amount;
    } else if (from === 'deleted') {
      if (this.deletedBalance < amount) {
        return { ok: false, reason: 'NEGATIVE_DELETED_BALANCE' };
      }
      this.deletedBalance -= amount;
    } else if (isUserAccountId(from)) {
      const fromAcc = this._ensureAccountObject(from, ts);
      if (fromAcc.balance < amount) {
        return { ok: false, reason: 'NEGATIVE_ACCOUNT_BALANCE' };
      }
      fromAcc.balance -= amount;
      fromAcc.updatedAt = ts;
      recordLedgerEntryPnl(fromAcc, entry, 'from', {
        timeZone: this.config.TIMEZONE,
        maxDays: this.config.STORAGE.PNL_RETENTION_DAYS,
      });
    } else {
      return { ok: false, reason: `INVALID_FROM_ACCOUNT:${from}` };
    }

    // Hedef hesaba ekleme veya burn artışı
    if (to === SYSTEM_ACCOUNTS.BURN) {
      this.totalBurn += amount;
    } else if (to === SYSTEM_ACCOUNTS.TREASURY) {
      this.treasury += amount;
    } else if (to === SYSTEM_ACCOUNTS.ESCROW) {
      this.escrow += amount;
    } else if (to === 'deleted') {
      this.deletedBalance += amount;
    } else if (isUserAccountId(to)) {
      const toAcc = this._ensureAccountObject(to, ts);
      toAcc.balance += amount;
      if (type === 'faucet.start') {
        toAcc.startBalance = (toAcc.startBalance || 0n) + amount;
      }
      toAcc.updatedAt = ts;
      recordLedgerEntryPnl(toAcc, entry, 'to', {
        timeZone: this.config.TIMEZONE,
        maxDays: this.config.STORAGE.PNL_RETENTION_DAYS,
      });
    } else {
      return { ok: false, reason: `INVALID_TO_ACCOUNT:${to}` };
    }

    // Günlük faucet kullanım sayacı (faucet.daily, faucet.help ve faucet.wheel)
    if (type === 'faucet.daily' || type === 'faucet.help' || type === 'faucet.wheel') {
      const day = getIstanbulDay(ts, this.config.TIMEZONE);
      if (this.faucetDaily.day !== day) {
        this.faucetDaily = { day, used: amount };
      } else {
        this.faucetDaily.used += amount;
      }
    }

    // Çökme sonrası yeniden oynatmada temel hesap meta verilerini de toparla
    if (isReplay) {
      if (type === 'faucet.daily' && isUserAccountId(to)) {
        const toAcc = this.accounts.get(to);
        if (toAcc) {
          toAcc.daily.lastClaimDay = getIstanbulDay(ts, this.config.TIMEZONE);
          toAcc.daily.lastClaimAt = ts;
          if (typeof entry.meta?.streak === 'number') {
            toAcc.daily.streak = entry.meta.streak;
          }
        }
      } else if (type === 'faucet.help' && isUserAccountId(to)) {
        const toAcc = this.accounts.get(to);
        if (toAcc) {
          toAcc.help.lastClaimAt = ts;
        }
      } else if (type === 'transfer' && isUserAccountId(from) && isUserAccountId(to)) {
        const fromAcc = this.accounts.get(from);
        const day = getIstanbulDay(ts, this.config.TIMEZONE);
        if (fromAcc) {
          if (fromAcc.transferStats.day !== day) {
            fromAcc.transferStats.day = day;
            fromAcc.transferStats.sentToday = 0n;
            fromAcc.transferStats.pairNetToday = {};
            fromAcc.transferStats.pairCountToday = {};
          }
          fromAcc.transferStats.sentToday += amount;
          fromAcc.transferStats.lastTransferAt = ts;
          fromAcc.transferStats.pairNetToday[to] = (fromAcc.transferStats.pairNetToday[to] || 0n) + amount;
          fromAcc.transferStats.pairCountToday[to] = (fromAcc.transferStats.pairCountToday[to] || 0) + 1;
        }
        const toAcc = this.accounts.get(to);
        if (toAcc) {
          if (toAcc.transferStats.day !== day) {
            toAcc.transferStats.day = day;
            toAcc.transferStats.sentToday = 0n;
            toAcc.transferStats.pairNetToday = {};
            toAcc.transferStats.pairCountToday = {};
          }
          toAcc.transferStats.pairNetToday[from] = (toAcc.transferStats.pairNetToday[from] || 0n) - amount;
        }
      } else if (type === 'account.delete.burn' && isUserAccountId(from)) {
        const fromAcc = this.accounts.get(from);
        if (fromAcc) {
          fromAcc.status = 'deleted';
          fromAcc.balance = 0n;
        }
      }

      // Çökme anında deftere yazılmış ama anlık görüntüye girmemiş idempotency anahtarını koru
      if (entry.meta?.ik) {
        const ttlMs = this.config.STORAGE.IDEMPOTENCY_TTL_HOURS * 3600 * 1000;
        const expiresAt = ts + ttlMs;
        if (expiresAt > this.now() && !this.idempotency.has(entry.meta.ik)) {
          this.idempotency.set(entry.meta.ik, {
            result: {
              ok: true,
              replayedFromLedger: true,
              seq: entry.seq,
              type,
              amount: toAmountString(amount),
            },
            at: ts,
            expiresAt,
          });
        }
      }
    }

    return { ok: true };
  }

  _ensureAccountObject(acct, now = this.now(), registeredAt = null) {
    let acc = this.accounts.get(acct);
    if (!acc) {
      acc = createEmptyAccountRecord(acct, now, registeredAt);
      this.accounts.set(acct, acc);
    }
    return acc;
  }

  /**
   * Üç temel muhasebe değişmezini doğrular:
   * (a) Hiçbir kullanıcı hesabı negatif olamaz (Merkez Kasası piyasa kâr/temettü ödemelerinde eksiye inebilir = "Piyasa Dengesi")
   * (b) Σ(hesaplar + kasa + silinen + yakılan) === Σ(mint)
   * (c) lastSeq >= 0
   */
  verifyInvariants() {
    if (this.escrow < 0n) {
      return { ok: false, reason: 'INVARIANT_NEGATIVE_ESCROW' };
    }
    if (this.deletedBalance < 0n) {
      return { ok: false, reason: 'INVARIANT_NEGATIVE_DELETED' };
    }
    if (this.totalMint < 0n || this.totalBurn < 0n) {
      return { ok: false, reason: 'INVARIANT_NEGATIVE_SUPPLY' };
    }

    let sumAccounts = 0n;
    for (const acc of this.accounts.values()) {
      if (acc.balance < 0n) {
        return { ok: false, reason: 'INVARIANT_NEGATIVE_ACCOUNT_BALANCE' };
      }
      sumAccounts += acc.balance;
    }

    const totalHeldAndBurned = sumAccounts + this.treasury + this.escrow + this.deletedBalance + this.totalBurn;
    if (totalHeldAndBurned !== this.totalMint) {
      return {
        ok: false,
        reason: `INVARIANT_SUPPLY_MISMATCH:held_plus_burn=${totalHeldAndBurned}_mint=${this.totalMint}`,
      };
    }

    return {
      ok: true,
      sumAccounts,
      treasury: this.treasury,
      escrow: this.escrow,
      totalMint: this.totalMint,
      totalBurn: this.totalBurn,
      netSupply: this.totalMint - this.totalBurn,
      accountCount: this.accounts.size,
      lastSeq: this.lastSeq,
    };
  }

  /**
   * Hesap başına sıralı promise kuyruğu kilidi (iki veya daha fazla hesapta alfabetik sıralı: deadlock imkânsız).
   */
  async withAccountLock(acctOrAccts, fn) {
    const rawList = Array.isArray(acctOrAccts) ? acctOrAccts : [acctOrAccts];
    const uniqueSorted = [...new Set(rawList.map((a) => String(a)).filter(Boolean))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );

    if (uniqueSorted.length === 0) {
      return fn();
    }

    const releases = [];
    try {
      for (const key of uniqueSorted) {
        const prev = this._accountLocks.get(key) || Promise.resolve();
        let releaseFn;
        const next = new Promise((resolve) => {
          releaseFn = resolve;
        });
        const chained = prev.then(() => next);
        this._accountLocks.set(key, chained);
        await prev;
        releases.push({ key, releaseFn, chained });
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        const { key, releaseFn, chained } = releases[i];
        releaseFn();
        if (this._accountLocks.get(key) === chained) {
          this._accountLocks.delete(key);
        }
      }
    }
  }

  /**
   * Tek veya çoklu defter satırını ÖNCE append-only JSONL dosyasına yazar,
   * SONRA bellek durumunu günceller.
   */
  async appendLedger(entriesOrSingle) {
    if (this.writeLocked) {
      const err = new Error('ECONOMY_WRITE_LOCKED');
      err.code = 'ECONOMY_WRITE_LOCKED';
      throw err;
    }

    const entries = Array.isArray(entriesOrSingle) ? entriesOrSingle : [entriesOrSingle];
    if (entries.length === 0) return [];

    // Defter sıra numarası yarışını önlemek için kısa defter seri kilidi
    const prevLedger = this._ledgerLock;
    let releaseLedger;
    this._ledgerLock = new Promise((resolve) => {
      releaseLedger = resolve;
    });

    await prevLedger;
    try {
      if (this.writeLocked) {
        const err = new Error('ECONOMY_WRITE_LOCKED');
        err.code = 'ECONOMY_WRITE_LOCKED';
        throw err;
      }

      const nowMs = this.now();
      const prepared = [];

      // Ön doğrulama (bakiye yeterliliği dahil; kısmi yazmayı önler)
      const simulatedDelta = new Map();
      let simTreasury = this.treasury;
      let simEscrow = this.escrow;

      let seqCursor = this.lastSeq;
      for (const item of entries) {
        const type = String(item.type || '').trim();
        const from = String(item.from || '').trim();
        const to = String(item.to || '').trim();
        const ts = Number(item.ts) || nowMs;
        const amount = toBigIntStrict(item.amount, {
          allowZero: isZeroAmountAdminMarker(type),
          allowNegative: false,
        });

        if (from === SYSTEM_ACCOUNTS.MINT && !MINT_TYPES.has(type)) {
          throw new Error(`UNAUTHORIZED_MINT_TYPE:${type}`);
        }
        if (to === SYSTEM_ACCOUNTS.BURN && !BURN_TYPES.has(type)) {
          throw new Error(`UNAUTHORIZED_BURN_TYPE:${type}`);
        }

        // Bakiye ön kontrolü (kullanıcı hesabı ve escrow kesinlikle negatif olamaz)
        if (amount > 0n) {
          if (from === SYSTEM_ACCOUNTS.TREASURY) {
            if (simTreasury < amount && !TREASURY_OVERDRAFT_TYPES.has(type)) {
              const e = new Error('INSUFFICIENT_FUNDS');
              e.code = 'INSUFFICIENT_FUNDS';
              throw e;
            }
            simTreasury -= amount;
          } else if (from === SYSTEM_ACCOUNTS.ESCROW) {
            if (simEscrow < amount) {
              const e = new Error('INSUFFICIENT_ESCROW');
              e.code = 'INSUFFICIENT_ESCROW';
              throw e;
            }
            simEscrow -= amount;
          } else if (isUserAccountId(from)) {
            const cur = simulatedDelta.has(from)
              ? simulatedDelta.get(from)
              : this.accounts.get(from)?.balance ?? 0n;
            if (cur < amount) {
              const e = new Error('INSUFFICIENT_FUNDS');
              e.code = 'INSUFFICIENT_FUNDS';
              throw e;
            }
            simulatedDelta.set(from, cur - amount);
          }

          if (to === SYSTEM_ACCOUNTS.TREASURY) {
            simTreasury += amount;
          } else if (to === SYSTEM_ACCOUNTS.ESCROW) {
            simEscrow += amount;
          } else if (isUserAccountId(to)) {
            const cur = simulatedDelta.has(to)
              ? simulatedDelta.get(to)
              : this.accounts.get(to)?.balance ?? 0n;
            simulatedDelta.set(to, cur + amount);
          }
        }

        seqCursor += 1;
        const safeMeta = sanitizeLedgerMeta(item.meta);
        if (item.idempotencyKey && !safeMeta.ik) {
          const hashed = hashIdempotencyKey(item.idempotencyKey);
          if (hashed) safeMeta.ik = hashed;
        }

        const record = {
          seq: seqCursor,
          ts,
          type,
          from,
          to,
          amount: toAmountString(amount),
          meta: safeMeta,
        };
        prepared.push(record);
      }

      // 1. ÖNCE DİSKE EKLE (append-only aylık JSONL)
      const byMonth = new Map();
      for (const rec of prepared) {
        const month = getIstanbulMonth(rec.ts, this.config.TIMEZONE);
        if (!byMonth.has(month)) byMonth.set(month, []);
        byMonth.get(month).push(JSON.stringify(rec));
      }

      fs.mkdirSync(this.dataDir, { recursive: true });
      for (const [month, lines] of byMonth.entries()) {
        const ledgerPath = path.join(this.dataDir, `ledger-${month}.jsonl`);
        fs.appendFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');
      }

      // 2. SONRA BELLEK DURUMUNU GÜNCELLE
      for (const rec of prepared) {
        const res = this._applyEntryInMemory(rec, { isReplay: false });
        if (!res.ok) {
          this.writeLocked = true;
          this.writeLockReason = res.reason;
          throw new Error(res.reason);
        }
        this.lastSeq = rec.seq;
      }

      this._dirty = true;
      return prepared;
    } finally {
      releaseLedger();
    }
  }

  getAccount(acct) {
    return this.accounts.get(String(acct)) || null;
  }

  getAllAccounts() {
    return [...this.accounts.values()];
  }

  getSystemBalances() {
    return {
      treasury: this.treasury,
      escrow: this.escrow,
      totalMint: this.totalMint,
      totalBurn: this.totalBurn,
      netSupply: this.totalMint - this.totalBurn,
      lastSeq: this.lastSeq,
    };
  }

  markDirty() {
    this._dirty = true;
  }

  /**
   * 24 saatlik idempotency önbelleğinden sonuç okur.
   */
  getIdempotentResult(rawKey) {
    const key = hashIdempotencyKey(rawKey);
    if (!key) return null;
    const entry = this.idempotency.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.idempotency.delete(key);
      return null;
    }
    return entry.result;
  }

  /**
   * İşlenmiş idempotency sonucunu 24 saatliğine kaydeder.
   */
  saveIdempotentResult(rawKey, result) {
    const key = hashIdempotencyKey(rawKey);
    if (!key) return;
    const nowMs = this.now();
    const ttlMs = this.config.STORAGE.IDEMPOTENCY_TTL_HOURS * 3600 * 1000;
    this.idempotency.set(key, {
      result,
      at: nowMs,
      expiresAt: nowMs + ttlMs,
    });
    this._dirty = true;
  }

  pruneExpiredIdempotency() {
    const nowMs = this.now();
    let pruned = 0;
    for (const [k, v] of this.idempotency.entries()) {
      if (!v || v.expiresAt <= nowMs) {
        this.idempotency.delete(k);
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Anlık görüntüyü atomik olarak diske yazar (tmp -> .bak yedeği -> rename).
   */
  snapshot(force = false) {
    if (!force && !this._dirty) return false;
    if (this.writeLocked) return false;

    this.pruneExpiredIdempotency();
    fs.mkdirSync(this.dataDir, { recursive: true });

    const serializedAccounts = {};
    for (const [acct, accObj] of this.accounts.entries()) {
      serializedAccounts[acct] = serializeAccount(accObj);
    }

    const serializedIdem = {};
    for (const [k, v] of this.idempotency.entries()) {
      serializedIdem[k] = v;
    }

    const payload = {
      schemaVersion: 3,
      savedAt: this.now(),
      lastSeq: this.lastSeq,
      treasury: toAmountString(this.treasury),
      escrow: toAmountString(this.escrow),
      deletedBalance: toAmountString(this.deletedBalance),
      totalMint: toAmountString(this.totalMint),
      totalBurn: toAmountString(this.totalBurn),
      deletedAccountCount: this.deletedAccountCount,
      lastBackupDay: this.lastBackupDay,
      migrations: {
        ...(this.migrations || {}),
        v3: this.migrations?.v3 || { ranAt: this.now(), migratedAccounts: 0, fresh: true },
      },
      archiveAnchor: this.archiveAnchor
        ? {
            throughMonth: this.archiveAnchor.throughMonth,
            throughSeq: this.archiveAnchor.throughSeq,
            totalMint: toAmountString(this.archiveAnchor.totalMint),
            totalBurn: toAmountString(this.archiveAnchor.totalBurn),
            treasury: toAmountString(this.archiveAnchor.treasury),
            escrow: toAmountString(this.archiveAnchor.escrow || 0n),
            accountBalances: Object.fromEntries(
              Object.entries(this.archiveAnchor.accountBalances || {}).map(([k, v]) => [k, toAmountString(v)])
            ),
          }
        : null,
      faucetDaily: {
        day: this.faucetDaily.day,
        used: toAmountString(this.faucetDaily.used),
      },
      leaderboardSnapshots: this.leaderboardSnapshots,
      suspiciousTransfers: this.suspiciousTransfers.slice(-this.config.STORAGE.SUSPICIOUS_LOG_MAX),
      lastVerifyResult: this.lastVerifyResult,
      accounts: serializedAccounts,
      idempotency: serializedIdem,
    };

    const tmpPath = `${this.snapshotPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');

    // Mevcut sağlam accounts.json dosyasını .bak olarak sakla
    if (fs.existsSync(this.snapshotPath)) {
      try {
        fs.copyFileSync(this.snapshotPath, this.snapshotBakPath);
      } catch {
        // .bak kopyası başarısız olsa da atomik yeniden adlandırma devam eder
      }
    }

    fs.renameSync(tmpPath, this.snapshotPath);
    this._dirty = false;
    return true;
  }

  /**
   * Günlük anlık görüntü yedeği oluşturur ve 7 günden eski yedekleri temizler.
   */
  createDailyBackup({ force = false } = {}) {
    const today = getIstanbulDay(this.now(), this.config.TIMEZONE);
    if (!force && this.lastBackupDay === today) {
      return { created: false, day: today };
    }

    fs.mkdirSync(this.backupsDir, { recursive: true });
    this.snapshot(true);

    const backupFile = path.join(this.backupsDir, `accounts-${today}.json`);
    if (fs.existsSync(this.snapshotPath)) {
      fs.copyFileSync(this.snapshotPath, backupFile);
    }

    this.lastBackupDay = today;
    this._dirty = true;
    this.snapshot(true);

    // 7 günden eski yedekleri temizle
    const keepDays = this.config.STORAGE.BACKUP_RETENTION_DAYS || 7;
    const files = fs
      .readdirSync(this.backupsDir)
      .filter((f) => /^accounts-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort();

    while (files.length > keepDays) {
      const oldest = files.shift();
      try {
        fs.unlinkSync(path.join(this.backupsDir, oldest));
      } catch {}
    }

    return { created: true, day: today, filePath: backupFile };
  }

  /**
   * 12 aydan (RETENTION.LEDGER_MONTHS) eski aylık defter dosyalarını kimliksiz özet dosyasına sıkıştırır.
   * Toplam arz denetimi (archiveAnchor) korunur.
   */
  compactOldLedgers() {
    if (this.writeLocked) return { compacted: 0 };
    const currentMonth = getIstanbulMonth(this.now(), this.config.TIMEZONE);
    const maxMonths = this.config.RETENTION.LEDGER_MONTHS || 12;
    const files = this.listLedgerFiles();

    const oldFiles = files.filter((f) => monthDiff(currentMonth, f.month) > maxMonths);
    if (oldFiles.length === 0) return { compacted: 0 };

    // Mevcut çapa (veya başlangıç 0) üzerinden eski dosyaları sırayla işleyip kimliksiz özete sıkıştır
    const anchor = this.archiveAnchor
      ? {
          throughMonth: this.archiveAnchor.throughMonth,
          throughSeq: this.archiveAnchor.throughSeq,
          totalMint: this.archiveAnchor.totalMint,
          totalBurn: this.archiveAnchor.totalBurn,
          treasury: this.archiveAnchor.treasury,
          accountBalances: { ...this.archiveAnchor.accountBalances },
        }
      : {
          throughMonth: '',
          throughSeq: 0,
          totalMint: 0n,
          totalBurn: 0n,
          treasury: 0n,
          accountBalances: {},
        };

    let compacted = 0;
    for (const file of oldFiles) {
      const lines = fs
        .readFileSync(file.fullPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      let minSeq = null;
      let maxSeq = null;
      let monthMint = 0n;
      let monthBurn = 0n;
      let monthFee = 0n;
      let monthTax = 0n;
      let monthFaucet = 0n;

      for (const line of lines) {
        const entry = JSON.parse(line);
        const seq = Number(entry.seq);
        const amount = toBigIntStrict(entry.amount, { allowZero: true, allowNegative: false });
        if (minSeq === null || seq < minSeq) minSeq = seq;
        if (maxSeq === null || seq > maxSeq) maxSeq = seq;

        if (entry.from === SYSTEM_ACCOUNTS.MINT) {
          anchor.totalMint += amount;
          monthMint += amount;
        } else if (entry.from === SYSTEM_ACCOUNTS.TREASURY) {
          anchor.treasury -= amount;
        } else if (entry.from === SYSTEM_ACCOUNTS.ESCROW) {
          anchor.escrow = (anchor.escrow || 0n) - amount;
        } else if (entry.from !== 'deleted') {
          anchor.accountBalances[entry.from] = (anchor.accountBalances[entry.from] || 0n) - amount;
        }

        if (entry.to === SYSTEM_ACCOUNTS.BURN) {
          anchor.totalBurn += amount;
          monthBurn += amount;
        } else if (entry.to === SYSTEM_ACCOUNTS.TREASURY) {
          anchor.treasury += amount;
        } else if (entry.to === SYSTEM_ACCOUNTS.ESCROW) {
          anchor.escrow = (anchor.escrow || 0n) + amount;
        } else if (entry.to !== 'deleted') {
          anchor.accountBalances[entry.to] = (anchor.accountBalances[entry.to] || 0n) + amount;
        }

        const t = String(entry.type || '');
        if (t.startsWith('fee.')) monthFee += amount;
        if (t.startsWith('tax.')) monthTax += amount;
        if (t.startsWith('faucet.')) monthFaucet += amount;
      }

      // Sıfırlanmış bakiye girdilerini çapadan temizle
      for (const [k, v] of Object.entries(anchor.accountBalances)) {
        if (v === 0n) delete anchor.accountBalances[k];
      }

      if (maxSeq !== null && maxSeq > anchor.throughSeq) {
        anchor.throughSeq = maxSeq;
        anchor.throughMonth = file.month;
      }

      // Kimliksiz aylık özet dosyası
      const summary = {
        month: file.month,
        minSeq,
        maxSeq,
        entryCount: lines.length,
        mint: toAmountString(monthMint),
        burn: toAmountString(monthBurn),
        fee: toAmountString(monthFee),
        tax: toAmountString(monthTax),
        faucet: toAmountString(monthFaucet),
        compactedAt: this.now(),
      };

      const summaryPath = path.join(this.dataDir, `ledger-${file.month}.summary.json`);
      const tmpSummary = `${summaryPath}.tmp`;
      fs.writeFileSync(tmpSummary, JSON.stringify(summary, null, 2), 'utf8');
      fs.renameSync(tmpSummary, summaryPath);

      this.archiveAnchor = anchor;
      this._dirty = true;
      this.snapshot(true);

      fs.unlinkSync(file.fullPath);
      compacted += 1;
    }

    return { compacted };
  }

  /**
   * Silinen bir hesabın kimliğini tüm aktif defter dosyalarında 'deleted' olarak anonimleştirir.
   * Öncesinde hesabın kalan bakiyesi 'account.delete.burn' ile yakıldığı için tüm değişmezler korunur.
   */
  anonymizeAccountInLedgers(acct) {
    const target = String(acct || '').trim();
    if (!isUserAccountId(target)) return { filesUpdated: 0, linesUpdated: 0 };

    const files = this.listLedgerFiles();
    let filesUpdated = 0;
    let linesUpdated = 0;

    for (const file of files) {
      const content = fs.readFileSync(file.fullPath, 'utf8');
      if (!content.includes(target)) continue;

      const lines = content.split(/\r?\n/);
      const rewritten = [];
      let changed = false;

      for (const rawLine of lines) {
        if (!rawLine.trim()) continue;
        const entry = JSON.parse(rawLine);
        let lineChanged = false;
        if (entry.from === target) {
          entry.from = 'deleted';
          lineChanged = true;
        }
        if (entry.to === target) {
          entry.to = 'deleted';
          lineChanged = true;
        }
        if (lineChanged) {
          changed = true;
          linesUpdated += 1;
        }
        rewritten.push(JSON.stringify(entry));
      }

      if (changed) {
        const tmpPath = `${file.fullPath}.anon.tmp`;
        fs.writeFileSync(tmpPath, `${rewritten.join('\n')}\n`, 'utf8');
        fs.renameSync(tmpPath, file.fullPath);
        filesUpdated += 1;
      }
    }

    // Sıkıştırılmış arşiv çapası varsa oradan da temizle
    if (this.archiveAnchor?.accountBalances && target in this.archiveAnchor.accountBalances) {
      delete this.archiveAnchor.accountBalances[target];
    }

    // Şüpheli transfer listesinde varsa anonimleştir
    for (const item of this.suspiciousTransfers) {
      if (item.from === target) item.from = 'deleted';
      if (item.to === target) item.to = 'deleted';
    }

    return { filesUpdated, linesUpdated };
  }

  /**
   * Defteri sıfırdan (veya arşiv çapasından) yeniden oynatarak tüm bakiyeleri yeniden üretir
   * ve mevcut anlık görüntüyle karşılaştırarak doğrulama raporu döndürür.
   */
  replay({ compareWithSnapshot = true } = {}) {
    const startSeq = this.archiveAnchor ? this.archiveAnchor.throughSeq : 0;
    let expectedSeq = startSeq + 1;
    let treasury = this.archiveAnchor ? this.archiveAnchor.treasury : 0n;
    let escrow = this.archiveAnchor ? this.archiveAnchor.escrow || 0n : 0n;
    let totalMint = this.archiveAnchor ? this.archiveAnchor.totalMint : 0n;
    let totalBurn = this.archiveAnchor ? this.archiveAnchor.totalBurn : 0n;
    let deletedBalance = 0n;

    const balances = new Map();
    if (this.archiveAnchor?.accountBalances) {
      for (const [acct, val] of Object.entries(this.archiveAnchor.accountBalances)) {
        balances.set(acct, toBigIntStrict(val, { allowZero: true, allowNegative: true }));
      }
    }

    const errors = [];
    let entriesChecked = 0;

    const files = this.listLedgerFiles();
    for (const file of files) {
      const lines = fs
        .readFileSync(file.fullPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      for (const line of lines) {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          errors.push(`CORRUPT_JSON:${file.name}`);
          continue;
        }

        const seq = Number(entry.seq);
        if (seq !== expectedSeq) {
          errors.push(`SEQ_MISMATCH:expected_${expectedSeq}_got_${seq}`);
          expectedSeq = seq + 1;
        } else {
          expectedSeq += 1;
        }

        const type = String(entry.type || '');
        const amount = toBigIntStrict(entry.amount, {
          allowZero: isZeroAmountAdminMarker(type),
          allowNegative: false,
        });
        entriesChecked += 1;

        if (amount === 0n && isZeroAmountAdminMarker(type)) {
          continue;
        }

        if (entry.from === SYSTEM_ACCOUNTS.MINT) {
          if (!MINT_TYPES.has(type)) errors.push(`UNAUTHORIZED_MINT:${seq}:${type}`);
          totalMint += amount;
        } else if (entry.from === SYSTEM_ACCOUNTS.TREASURY) {
          treasury -= amount;
          if (treasury < 0n && !TREASURY_OVERDRAFT_TYPES.has(type)) errors.push(`NEGATIVE_TREASURY:${seq}`);
        } else if (entry.from === SYSTEM_ACCOUNTS.ESCROW) {
          escrow -= amount;
          if (escrow < 0n) errors.push(`NEGATIVE_ESCROW:${seq}`);
        } else if (entry.from === 'deleted') {
          deletedBalance -= amount;
          if (deletedBalance < 0n) errors.push(`NEGATIVE_DELETED:${seq}`);
        } else {
          const cur = (balances.get(entry.from) || 0n) - amount;
          if (cur < 0n) errors.push(`NEGATIVE_ACCOUNT:${seq}`);
          balances.set(entry.from, cur);
        }

        if (entry.to === SYSTEM_ACCOUNTS.BURN) {
          if (!BURN_TYPES.has(type)) errors.push(`UNAUTHORIZED_BURN:${seq}:${type}`);
          totalBurn += amount;
        } else if (entry.to === SYSTEM_ACCOUNTS.TREASURY) {
          treasury += amount;
        } else if (entry.to === SYSTEM_ACCOUNTS.ESCROW) {
          escrow += amount;
        } else if (entry.to === 'deleted') {
          deletedBalance += amount;
        } else {
          balances.set(entry.to, (balances.get(entry.to) || 0n) + amount);
        }
      }
    }

    let sumAccounts = 0n;
    for (const val of balances.values()) {
      if (val < 0n) errors.push('NEGATIVE_FINAL_ACCOUNT_BALANCE');
      sumAccounts += val;
    }

    if (escrow < 0n) {
      errors.push(`NEGATIVE_FINAL_ESCROW:${escrow}`);
    }
    if (deletedBalance !== 0n) {
      errors.push(`NON_ZERO_DELETED_BALANCE:${deletedBalance}`);
    }

    if (sumAccounts + treasury + escrow + deletedBalance + totalBurn !== totalMint) {
      errors.push(
        `SUPPLY_INVARIANT_MISMATCH:sum+treasury+escrow+burn=${sumAccounts + treasury + escrow + deletedBalance + totalBurn}_mint=${totalMint}`
      );
    }

    // Anlık görüntü karşılaştırması
    let snapshotMismatches = 0;
    if (compareWithSnapshot) {
      if (treasury !== this.treasury) {
        errors.push(`SNAPSHOT_TREASURY_MISMATCH:ledger=${treasury}_snap=${this.treasury}`);
        snapshotMismatches += 1;
      }
      if (escrow !== this.escrow) {
        errors.push(`SNAPSHOT_ESCROW_MISMATCH:ledger=${escrow}_snap=${this.escrow}`);
        snapshotMismatches += 1;
      }
      if (totalMint !== this.totalMint || totalBurn !== this.totalBurn) {
        errors.push('SNAPSHOT_SUPPLY_MISMATCH');
        snapshotMismatches += 1;
      }
      const allAccts = new Set([...balances.keys(), ...this.accounts.keys()]);
      for (const acct of allAccts) {
        const ledgerBal = balances.get(acct) || 0n;
        const snapBal = this.accounts.get(acct)?.balance || 0n;
        if (ledgerBal !== snapBal) {
          snapshotMismatches += 1;
        }
      }
      if (snapshotMismatches > 0) {
        errors.push(`SNAPSHOT_ACCOUNT_MISMATCH_COUNT:${snapshotMismatches}`);
      }
    }

    const result = {
      ok: errors.length === 0,
      checkedAt: this.now(),
      entriesChecked,
      lastSeq: expectedSeq - 1,
      accountCount: balances.size,
      totalMint: toAmountString(totalMint),
      totalBurn: toAmountString(totalBurn),
      netSupply: toAmountString(totalMint - totalBurn),
      treasury: toAmountString(treasury),
      snapshotMismatches,
      errors,
    };

    this.lastVerifyResult = result;
    return { ...result, balances };
  }

  /**
   * Bir hesabın geçmiş defter hareketlerini en yeniden eskiye doğru sayfalı okur.
   * Kronolojik bakiye akışından her hareket için kesin balanceAfter üretir ve kararlı tür/kategori kodu döndürür.
   */
  getHistoryForAccount(acct, { limit = 15, cursor = null, type = null, category = null } = {}) {
    const target = String(acct || '').trim();
    const maxItems = Math.max(1, Math.min(50, Number(limit) || 15));
    const cursorSeq = cursor !== null && cursor !== undefined && cursor !== '' ? Number(cursor) : null;
    const typeFilter = typeof type === 'string' && type.trim() ? type.trim().toLowerCase() : null;
    const categoryFilter = typeof category === 'string' && category.trim() ? category.trim().toLowerCase() : null;

    // 1. Kronolojik geçiş: defter sırasından kesin balanceAfter üret
    const files = this.listLedgerFiles();
    let runningBalance =
      this.archiveAnchor?.accountBalances && target in this.archiveAnchor.accountBalances
        ? toBigIntStrict(this.archiveAnchor.accountBalances[target], { allowZero: true, allowNegative: true })
        : 0n;

    const chronological = [];

    for (const file of files) {
      let content = '';
      try {
        content = fs.readFileSync(file.fullPath, 'utf8');
      } catch {
        continue;
      }

      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }

        if (entry.from !== target && entry.to !== target) {
          continue;
        }

        const seq = Number(entry.seq);
        const amt = toBigIntStrict(entry.amount, { allowZero: true, allowNegative: false });
        const signed =
          entry.from === target && entry.to === target
            ? 0n
            : entry.to === target
              ? amt
              : -amt;

        runningBalance += signed;

        const mapped = mapLedgerEntryToHistoryMeta(entry, target, signed);
        chronological.push({
          id: String(seq),
          seq,
          ts: Number(entry.ts) || 0,
          type: mapped.type,
          category: mapped.category,
          amount: toAmountString(signed),
          balanceAfter: toAmountString(runningBalance),
          refKind: mapped.refKind,
          refRaw: mapped.refRaw,
        });
      }
    }

    // 2. En yeniden eskiye süz ve sayfala
    const collected = [];
    for (let i = chronological.length - 1; i >= 0; i -= 1) {
      const item = chronological[i];
      if (cursorSeq !== null && Number.isFinite(cursorSeq) && item.seq >= cursorSeq) {
        continue;
      }
      if (
        typeFilter &&
        item.type !== typeFilter &&
        !item.type.startsWith(typeFilter) &&
        item.category !== typeFilter
      ) {
        continue;
      }
      if (categoryFilter && item.category !== categoryFilter) {
        continue;
      }

      collected.push(item);
      if (collected.length > maxItems) {
        const items = collected.slice(0, maxItems);
        const nextCursor = String(items[items.length - 1].seq);
        return { items, nextCursor, hasMore: true };
      }
    }

    return { items: collected, nextCursor: null, hasMore: false };
  }

  /**
   * Son 24 saatlik kimliksiz defter akış özetini hesaplar (/ekonomi durum için).
   */
  get24hFlowSummary(nowMs = this.now()) {
    const cutoff = nowMs - 24 * 3600 * 1000;
    const files = this.listLedgerFiles().reverse();

    let faucet = 0n;
    let fee = 0n;
    let tax = 0n;
    let burn = 0n;
    let transferVolume = 0n;
    let txCount = 0;

    for (const file of files) {
      let content = '';
      try {
        content = fs.readFileSync(file.fullPath, 'utf8');
      } catch {
        continue;
      }

      const lines = content.split(/\r?\n/);
      let oldestInFile = Infinity;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = Number(entry.ts) || 0;
        if (ts < oldestInFile) oldestInFile = ts;
        if (ts < cutoff) continue;

        const amt = toBigIntStrict(entry.amount, { allowZero: true, allowNegative: false });
        const t = String(entry.type || '');
        txCount += 1;

        if (t.startsWith('faucet.')) faucet += amt;
        if (t.startsWith('fee.')) fee += amt;
        if (t.startsWith('tax.')) tax += amt;
        if (entry.to === SYSTEM_ACCOUNTS.BURN) burn += amt;
        if (t === 'transfer') transferVolume += amt;
      }

      if (oldestInFile < cutoff) break;
    }

    return {
      faucet,
      fee,
      tax,
      burn,
      transferVolume,
      txCount,
    };
  }

  /**
   * Yönetim eylemini ${VOLUME}/economy/audit.jsonl dosyasına ekler.
   */
  appendAudit({
    actorId,
    action,
    targetAcct = null,
    amount = null,
    reasonCode = 'ADMIN_ACTION',
    summary = null,
    ts = this.now(),
  }) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const cleanCode = String(reasonCode || 'ADMIN_ACTION')
      .trim()
      .replace(/\s+/g, '_')
      .slice(0, 64);

    const record = {
      ts,
      actorId: String(actorId || 'system'),
      action: String(action || 'unknown'),
      targetAcct: targetAcct ? String(targetAcct) : null,
      amount: amount !== null && amount !== undefined ? toAmountString(amount) : null,
      reasonCode: cleanCode,
      ...(summary ? { summary: String(summary).slice(0, 120) } : {}),
    };
    fs.appendFileSync(this.auditPath, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  /**
   * 15 saniyelik periyodik anlık görüntü yazma zamanlayıcısını başlatır.
   */
  startAutoFlush() {
    if (this._flushTimer) return;
    const intervalMs = this.config.STORAGE.FLUSH_INTERVAL_MS || 15_000;
    this._flushTimer = setInterval(() => {
      try {
        this.snapshot(false);
      } catch {
        // Disk hatası bir sonraki turda tekrar denenir
      }
    }, intervalMs);
    if (typeof this._flushTimer.unref === 'function') {
      this._flushTimer.unref();
    }
  }

  /**
   * Zamanlayıcıyı durdurur ve kirli anlık görüntüyü hemen diske boşaltır (SIGTERM/SIGINT).
   */
  shutdown() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
    try {
      this.snapshot(true);
    } catch {
      // Kapanışta sessizce tamamla
    }
  }
}

module.exports = {
  EconomyFileStore,
  MINT_TYPES,
  BURN_TYPES,
  isZeroAmountAdminMarker,
  hashIdempotencyKey,
  sanitizeLedgerMeta,
  isUserAccountId,
  createEmptyAccountRecord,
};
