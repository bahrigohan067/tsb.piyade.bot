/**
 * Pi_COİN 9 Şans Oyunu Ortak Motor ve Kalıcılık Servisi (src/economy/games/gamesService.js)
 *
 * Discord (/sans) ve Web Sitesi (/api/economy/games/*) bu tek ortak motoru kullanır:
 * - 9 oyun: yazitura, slot, blackjack, roket, mayin, cark (+ günlük bedava çark), piyango, duello, kazikazan
 * - Kanıtlanabilir adil sonuçlar (HMAC-SHA256; Math.random KESİNLİKLE YOK)
 * - Escrow muhasebesi (tur başı game.bet -> sys:escrow; sonuç -> game.win / game.settle / game.refund)
 * - İflas kuralı ve cüzdan bahis tavanı (cüzdan < minBet -> BANKRUPT; bahis cüzdan kadar; ödeme tavanı 5.000.000 Pi)
 * - Zaman aşımı ve bot yeniden başlatma kurtarması (hiçbir tur askıda kalmaz)
 * - Platform bütünlüğü (bir tur başladığı platformda devam eder; diğer platformda uyarı/otomatik çözüm)
 * - Kimliksiz 7 günlük/toplam oyun istatistikleri ve RTP sapma uyarısı
 */

const fs = require('fs');
const path = require('path');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');

const economyConfig = require('../../../config/economy.config');
const gamesConfig = require('../../../config/games.economy.config');
const { escapeEmbedText } = require('../../utils/inputSanitizer');
const { economyService: defaultEconomyService, parseAcct } = require('../index');
const { marketService: defaultMarketService } = require('../market');
const { toBigIntStrict, toAmountString, absBigInt, formatPi } = require('../money');
const { getIstanbulDay, getZonedDateParts, getNextIstanbulMidnightMs, getIstanbulWeekKey } = require('../time');
const {
  formatBankruptMessage,
  getLossStatus,
  evaluateCanPlayGames,
  serializeSelfLimitStatus,
} = require('../responsible');
const {
  generateServerSeedCommit,
  generateRoundId,
  deriveCoinFlip,
  deriveSlotSpin,
  deriveBlackjackShoe,
  deriveRocketCrash,
  deriveMinesLayout,
  deriveWheelSpin,
  deriveFreeWheelSpin,
  deriveScratchTicket,
  deriveLotteryWinners,
  deriveDuelWinner,
  verifyRoundProof,
} = require('./provablyFair');
const {
  multiplyBetDown,
  computePayoutCapInfo,
  parseBetInput,
  evaluateBlackjackHand,
  playDealerHand,
  settleBlackjackHands,
  computeRocketMultiplierAt,
  computeRocketElapsedMsForMultiplier,
  computeMinesMultiplier,
  computeSlotTheoreticalStats,
  computeWheelTheoreticalStats,
} = require('./rules');

/**
 * Bir sonraki Pazar 21:00 (Europe/Istanbul) zaman damgasını (UTC ms) hesaplar.
 */
function computeNextLotteryDrawMs(nowMs, cfg = gamesConfig.GAMES.piyango, timeZone = economyConfig.TIMEZONE) {
  const targetDow = Number(cfg.DRAW_DAY_OF_WEEK ?? 0); // 0 = Pazar
  const targetHour = Number(cfg.DRAW_HOUR ?? 21);
  const targetMin = Number(cfg.DRAW_MINUTE ?? 0);

  // Europe/Istanbul sabit UTC+3 (2016'dan beri DST yok); yine de Intl ile doğrula
  let cursor = Math.floor(nowMs / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 8 * 24 * 60; i += 15) {
    const t = cursor + i * 60_000;
    const p = getZonedDateParts(t, timeZone);
    const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    if (dow === targetDow && p.hour === targetHour) {
      // Tam dakika hizası (targetMin)
      const exact = t - (p.minute - targetMin) * 60_000 - p.second * 1000;
      if (exact > nowMs) return exact;
    }
  }
  return nowMs + 7 * 24 * 3600 * 1000;
}

function makePairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function formatLotteryTicketNo(n) {
  return `#${String(Math.max(1, Math.floor(Number(n) || 1))).padStart(4, '0')}`;
}

class GamesService {
  constructor({
    economy = defaultEconomyService,
    market = defaultMarketService,
    config = gamesConfig,
    nowFn = () => Date.now(),
    dataDir = null,
    sseHub = null,
  } = {}) {
    this.economy = economy;
    this.market = market;
    this.config = config;
    this.now = nowFn;
    this.sse = sseHub || market?.sse || null;

    this.gamesDir = dataDir ? path.resolve(dataDir) : path.join(this.economy.store.dataDir, 'games');
    this.statePath = path.join(this.gamesDir, 'state.json');
    this.roundsPath = path.join(this.gamesDir, 'rounds.json');

    this.initialized = false;
    this._guild = null;
    this._client = null;
    this._sweepTimer = null;

    // Kalıcı oyun durumları
    this.nonces = new Map();             // acct -> number
    this.sessions = new Map();           // sessionId -> SessionRecord
    this.duels = new Map();              // duelId -> DuelRecord
    this.freeWheelDays = new Map();      // acct -> 'YYYY-MM-DD'
    this.lastPlayAt = new Map();         // acct -> ms
    this.duelDaily = {
      day: null,
      userCounts: {},
      pairNet: {},    // pairKey -> BigInt (lexicographically smaller -> larger net flow)
      pairCounts: {},
    };
    this.stats = {};  // gameId -> { totalRounds, totalBet, totalWin, daily: { [day]: { rounds, bet, win } } }
    this.rounds = []; // Tamamlanmış tur kanıtları (en yeni başta)
    this.roundsById = new Map();
    this.lottery = null;
  }

  /**
   * Depolamayı yükler, piyango haftasını hazırlar ve açık turları toparlar.
   */
  init({ recoverOnBoot = true } = {}) {
    if (this.initialized) return { ok: true };
    this.economy.init();
    fs.mkdirSync(this.gamesDir, { recursive: true });

    this._initEmptyStats();
    this._loadStateFromDisk();
    this._loadRoundsFromDisk();

    if (!this.lottery) {
      this._startNewLotteryCycle(this.now(), 0n, []);
    }

    // Hesap silinme / dondurulma yaşam döngüsü kancasını kaydet
    if (typeof this.economy.addAccountLifecycleHook === 'function') {
      this.economy.addAccountLifecycleHook((ev) => this.handleAccountLifecycle(ev));
    }
    // Geçmiş ref alanı için düello rakip çözücüsünü bağla
    if (typeof this.economy.setDuelCounterpartyResolver === 'function') {
      this.economy.setDuelCounterpartyResolver((roundId, viewerAcct) => this.getDuelCounterparty(roundId, viewerAcct));
    }

    this.initialized = true;

    if (recoverOnBoot) {
      // Açılışta açık kalmış tüm turları ve süresi dolmuş düelloları güvenle çöz
      this.recoverOpenRounds({ now: this.now(), isBoot: true }).catch(() => {});
    }

    return { ok: true, openSessions: this.sessions.size, pendingDuels: this._countPendingDuels() };
  }

  async initForGuild(guild, client = null) {
    this._guild = guild || null;
    this._client = client || null;
    this.init({ recoverOnBoot: false });

    const rec = await this.recoverOpenRounds({ now: this.now(), isBoot: true, guild });
    await this.checkScheduledLotteryDraw({ now: this.now(), guild }).catch(() => {});

    console.log(
      `[ŞANS OYUNLARI] Hazır: toparlananTur=${rec.resolvedSessions}, iadeDüello=${rec.expiredDuels}, piyangoBilet=${this.lottery?.tickets?.length || 0}`
    );

    if (!this._sweepTimer) {
      this._sweepTimer = setInterval(() => {
        const now = this.now();
        this.recoverOpenRounds({ now, isBoot: false, guild: this._guild }).catch(() => {});
        this.checkScheduledLotteryDraw({ now, guild: this._guild }).catch(() => {});
      }, 10_000);
      if (typeof this._sweepTimer.unref === 'function') {
        this._sweepTimer.unref();
      }
    }

    return { ok: true, recovered: rec };
  }

  shutdown() {
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    try {
      this.persistAll();
    } catch {}
  }

  _initEmptyStats() {
    const ids = Object.keys(this.config.GAMES || {});
    for (const id of ids) {
      if (!this.stats[id]) {
        this.stats[id] = { totalRounds: 0, totalBet: 0n, totalWin: 0n, daily: {} };
      }
    }
  }

  _loadStateFromDisk() {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (!raw || typeof raw !== 'object') return;

      if (raw.nonces && typeof raw.nonces === 'object') {
        for (const [k, v] of Object.entries(raw.nonces)) {
          this.nonces.set(k, Math.max(0, Math.floor(Number(v) || 0)));
        }
      }
      if (raw.sessions && typeof raw.sessions === 'object') {
        for (const [sid, s] of Object.entries(raw.sessions)) {
          if (s && s.status === 'active') this.sessions.set(sid, s);
        }
      }
      if (raw.duels && typeof raw.duels === 'object') {
        for (const [did, d] of Object.entries(raw.duels)) {
          if (d && did) this.duels.set(did, d);
        }
      }
      if (raw.freeWheelDays && typeof raw.freeWheelDays === 'object') {
        for (const [k, v] of Object.entries(raw.freeWheelDays)) {
          if (typeof v === 'string') this.freeWheelDays.set(k, v);
        }
      }
      if (raw.lastPlayAt && typeof raw.lastPlayAt === 'object') {
        for (const [k, v] of Object.entries(raw.lastPlayAt)) {
          if (Number.isFinite(Number(v))) this.lastPlayAt.set(k, Number(v));
        }
      }
      if (raw.duelDaily && typeof raw.duelDaily === 'object') {
        const pairNet = {};
        for (const [k, v] of Object.entries(raw.duelDaily.pairNet || {})) {
          pairNet[k] = toBigIntStrict(v || '0', { allowZero: true, allowNegative: true });
        }
        this.duelDaily = {
          day: typeof raw.duelDaily.day === 'string' ? raw.duelDaily.day : null,
          userCounts: { ...(raw.duelDaily.userCounts || {}) },
          pairNet,
          pairCounts: { ...(raw.duelDaily.pairCounts || {}) },
        };
      }
      if (raw.stats && typeof raw.stats === 'object') {
        for (const [gid, st] of Object.entries(raw.stats)) {
          const daily = {};
          for (const [dk, dv] of Object.entries(st?.daily || {})) {
            daily[dk] = {
              rounds: Math.max(0, Math.floor(Number(dv?.rounds) || 0)),
              bet: toBigIntStrict(dv?.bet || '0', { allowZero: true, allowNegative: false }),
              win: toBigIntStrict(dv?.win || '0', { allowZero: true, allowNegative: false }),
            };
          }
          this.stats[gid] = {
            totalRounds: Math.max(0, Math.floor(Number(st?.totalRounds) || 0)),
            totalBet: toBigIntStrict(st?.totalBet || '0', { allowZero: true, allowNegative: false }),
            totalWin: toBigIntStrict(st?.totalWin || '0', { allowZero: true, allowNegative: false }),
            daily,
          };
        }
      }
      if (raw.lottery && typeof raw.lottery === 'object') {
        const loadedTickets = Array.isArray(raw.lottery.tickets)
          ? raw.lottery.tickets.map((t, i) => ({
              no: t?.no || formatLotteryTicketNo(t?.seqNo || i + 1),
              seqNo: Number(t?.seqNo) || i + 1,
              acct: String(t?.acct || ''),
              ts: Number(t?.ts) || this.now(),
            }))
          : [];
        const maxSeqNo = loadedTickets.reduce((m, t) => Math.max(m, t.seqNo || 0), 0);
        this.lottery = {
          drawId: String(raw.lottery.drawId || generateRoundId('lot')),
          weekKey: String(raw.lottery.weekKey || getIstanbulWeekKey(this.now())),
          serverSeed: String(raw.lottery.serverSeed || generateServerSeedCommit().serverSeed),
          commitHash: String(raw.lottery.commitHash || ''),
          tickets: loadedTickets,
          nextTicketNo: Math.max(maxSeqNo + 1, Number(raw.lottery.nextTicketNo) || loadedTickets.length + 1),
          rolloverPoolPi: toAmountString(
            toBigIntStrict(raw.lottery.rolloverPoolPi || '0', { allowZero: true, allowNegative: false })
          ),
          nextDrawAt: Number(raw.lottery.nextDrawAt) || computeNextLotteryDrawMs(this.now(), this.config.GAMES.piyango),
          history: Array.isArray(raw.lottery.history) ? raw.lottery.history.slice(0, 12) : [],
          drawRecords: Array.isArray(raw.lottery.drawRecords) ? raw.lottery.drawRecords.slice(0, 16) : [],
        };
      }
    } catch {
      // Bozuk durum dosyasında temiz başla (defter daima otoritedir)
    }
  }

  _loadRoundsFromDisk() {
    if (!fs.existsSync(this.roundsPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.roundsPath, 'utf8'));
      if (Array.isArray(raw)) {
        this.rounds = raw.slice(0, this.config.GENERAL.ROUND_PROOF_KEEP || 5000);
        this.roundsById.clear();
        for (const r of this.rounds) {
          if (r?.roundId) this.roundsById.set(r.roundId, r);
        }
      }
    } catch {}
  }

  persistState() {
    if (this.economy.store.writeLocked) return;
    fs.mkdirSync(this.gamesDir, { recursive: true });
    const serStats = {};
    for (const [gid, st] of Object.entries(this.stats)) {
      const daily = {};
      for (const [dk, dv] of Object.entries(st.daily || {})) {
        daily[dk] = {
          rounds: dv.rounds,
          bet: toAmountString(dv.bet),
          win: toAmountString(dv.win),
        };
      }
      serStats[gid] = {
        totalRounds: st.totalRounds,
        totalBet: toAmountString(st.totalBet),
        totalWin: toAmountString(st.totalWin),
        daily,
      };
    }

    const pairNetSer = {};
    for (const [k, v] of Object.entries(this.duelDaily.pairNet || {})) {
      pairNetSer[k] = toAmountString(v);
    }

    const payload = {
      schemaVersion: 1,
      savedAt: this.now(),
      nonces: Object.fromEntries(this.nonces.entries()),
      sessions: Object.fromEntries(this.sessions.entries()),
      duels: Object.fromEntries([...this.duels.entries()].slice(-100)),
      freeWheelDays: Object.fromEntries(this.freeWheelDays.entries()),
      lastPlayAt: Object.fromEntries(this.lastPlayAt.entries()),
      duelDaily: {
        day: this.duelDaily.day,
        userCounts: this.duelDaily.userCounts,
        pairNet: pairNetSer,
        pairCounts: this.duelDaily.pairCounts,
      },
      stats: serStats,
      lottery: this.lottery,
    };

    const tmp = `${this.statePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  persistRounds() {
    if (this.economy.store.writeLocked) return;
    fs.mkdirSync(this.gamesDir, { recursive: true });
    const tmp = `${this.roundsPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(this.rounds, null, 2), 'utf8');
    fs.renameSync(tmp, this.roundsPath);
  }

  persistAll() {
    this.persistState();
    this.persistRounds();
  }

  _nextNonce(acct) {
    const next = (this.nonces.get(acct) || 0) + 1;
    this.nonces.set(acct, next);
    return next;
  }

  _saveCompletedRound(record) {
    this.rounds.unshift(record);
    this.roundsById.set(record.roundId, record);
    const keep = this.config.GENERAL.ROUND_PROOF_KEEP || 5000;
    while (this.rounds.length > keep) {
      const removed = this.rounds.pop();
      if (removed?.roundId) this.roundsById.delete(removed.roundId);
    }
    this.persistRounds();
  }

  _recordGameStats(gameId, betBi, winBi, now = this.now()) {
    if (!this.stats[gameId]) {
      this.stats[gameId] = { totalRounds: 0, totalBet: 0n, totalWin: 0n, daily: {} };
    }
    const st = this.stats[gameId];
    st.totalRounds += 1;
    st.totalBet += betBi;
    st.totalWin += winBi;

    const day = getIstanbulDay(now, this.economy.config.TIMEZONE);
    if (!st.daily[day]) {
      st.daily[day] = { rounds: 0, bet: 0n, win: 0n };
    }
    st.daily[day].rounds += 1;
    st.daily[day].bet += betBi;
    st.daily[day].win += winBi;

    // En fazla 14 günlük pencere sakla
    const keys = Object.keys(st.daily).sort();
    while (keys.length > 14) {
      delete st.daily[keys.shift()];
    }
  }

  _emitSse(eventName, data) {
    if (this.sse && typeof this.sse.publish === 'function') {
      try {
        this.sse.publish(eventName, data);
      } catch {}
    }
  }

  _emitWallet(acct, now = this.now()) {
    const acc = this.economy.store.getAccount(acct);
    if (!acc) return;
    this._emitSse('wallet', {
      acct,
      balance: toAmountString(acc.balance),
      ts: now,
    });
  }

  _countPendingDuels() {
    let n = 0;
    for (const d of this.duels.values()) {
      if (d.status === 'pending') n += 1;
    }
    return n;
  }

  /**
   * Geçmiş ref alanı için bir düello kimliğinden karşı taraf hesap kimliğini döndürür.
   */
  getDuelCounterparty(duelId, viewerAcct) {
    const did = String(duelId || '').trim();
    if (!did) return null;
    const duel = this.duels.get(did);
    if (duel) {
      if (duel.challengerAcct === viewerAcct) return duel.opponentAcct;
      if (duel.opponentAcct === viewerAcct) return duel.challengerAcct;
    }
    const round = this.roundsById.get(did);
    if (round?.game === 'duello' && round.params) {
      if (round.params.challengerAcct === viewerAcct) return round.params.opponentAcct;
      if (round.params.opponentAcct === viewerAcct) return round.params.challengerAcct;
    }
    return null;
  }

  /**
   * Hesap silindiğinde veya dondurulduğunda açık turları ve bekleyen düelloları güvenle kapatır.
   */
  async handleAccountLifecycle({ acct, status, now = this.now() }) {
    if (!acct || (status !== 'deleted' && status !== 'frozen')) return;
    for (const [sid, sess] of [...this.sessions.entries()]) {
      if (sess.acct === acct && sess.status === 'active') {
        await this._autoResolveSession(sid, { now, reason: `account_${status}`, alreadyLocked: true }).catch(() => {});
      }
    }
    for (const [did, duel] of [...this.duels.entries()]) {
      if (duel.status === 'pending' && (duel.challengerAcct === acct || duel.opponentAcct === acct)) {
        await this._cancelOrExpireDuelLocked(did, {
          nextStatus: 'cancelled',
          now,
          alreadyLocked: true,
        }).catch(() => {});
      }
    }
    if (status === 'deleted') {
      this.freeWheelDays.delete(acct);
      this.lastPlayAt.delete(acct);
      this.persistState();
    }
  }

  // =========================================================================
  // ESCROW DEFTER YARDIMCILARI (DEĞİŞMEZLER %100 KORUNUR)
  // =========================================================================

  /**
   * Tur başına en yüksek ödeme tavanını döndürür (genel: ECONOMY.MAX_PAYOUT_PER_ROUND = 5.000.000 Pi;
   * Kazı Kazan kendi sabit 100.000 Pi tavanıyla sınırlandırılır).
   */
  _getPayoutCap(gameId = null) {
    const globalCap = BigInt(
      this.economy.config.MAX_PAYOUT_PER_ROUND || this.config.GENERAL.MAX_PAYOUT_PER_ROUND || 5_000_000
    );
    if (gameId === 'kazikazan') {
      const scCap = BigInt(this.config.GAMES.kazikazan?.MAX_PAYOUT || 100_000);
      return scCap < globalCap ? scCap : globalCap;
    }
    return globalCap;
  }

  async _escrowBet({ acct, amount, game, roundId, commitHash, idempotencyKey = null, now = this.now() }) {
    const sys = this.economy.config.SYSTEM_ACCOUNTS;
    await this.economy.store.appendLedger({
      ts: now,
      type: 'game.bet',
      from: acct,
      to: sys.ESCROW,
      amount,
      idempotencyKey,
      meta: { game, roundId, commitHash },
    });
  }

  async _settleEscrow({ acct, staked, payout, game, roundId, commitHash, now = this.now() }) {
    const sys = this.economy.config.SYSTEM_ACCOUNTS;
    const batch = [];
    if (payout === 0n) {
      batch.push({
        ts: now,
        type: 'game.settle',
        from: sys.ESCROW,
        to: sys.TREASURY,
        amount: staked,
        meta: { game, roundId, commitHash },
      });
    } else if (payout <= staked) {
      batch.push({
        ts: now,
        type: 'game.win',
        from: sys.ESCROW,
        to: acct,
        amount: payout,
        meta: { game, roundId, commitHash },
      });
      const houseKeep = staked - payout;
      if (houseKeep > 0n) {
        batch.push({
          ts: now,
          type: 'game.settle',
          from: sys.ESCROW,
          to: sys.TREASURY,
          amount: houseKeep,
          meta: { game, roundId },
        });
      }
    } else {
      // Brüt kazanç > yatırılan bahis: önce escrow -> kasa, sonra kasa -> oyuncu (fark kasaya akar)
      batch.push({
        ts: now,
        type: 'game.settle',
        from: sys.ESCROW,
        to: sys.TREASURY,
        amount: staked,
        meta: { game, roundId },
      });
      batch.push({
        ts: now,
        type: 'game.win',
        from: sys.TREASURY,
        to: acct,
        amount: payout,
        meta: { game, roundId, commitHash },
      });
    }

    await this.economy.store.appendLedger(batch);
    const acc = this.economy.store.getAccount(acct);
    const lossAfter = acc ? getLossStatus(acc, { now, config: this.economy.config }) : null;

    this._recordGameStats(game, staked, payout, now);
    this.economy.store.markDirty();
    this._emitWallet(acct, now);

    return {
      balance: acc ? acc.balance : 0n,
      lossStatus: lossAfter,
    };
  }

  async _refundEscrow({ acct, amount, game, roundId, now = this.now() }) {
    const sys = this.economy.config.SYSTEM_ACCOUNTS;
    if (amount > 0n) {
      await this.economy.store.appendLedger({
        ts: now,
        type: 'game.refund',
        from: sys.ESCROW,
        to: acct,
        amount,
        meta: { game, roundId },
      });
    }
    this.economy.store.markDirty();
    this._emitWallet(acct, now);
    const acc = this.economy.store.getAccount(acct);
    return acc ? acc.balance : 0n;
  }

  // =========================================================================
  // ORTAK ÖN KONTROL (İFLAS KURALI, CÜZDAN BAHSİ, EŞZAMANLILIK, TEKNİK BEKLEME)
  // =========================================================================

  _getActiveSessionsForAccount(acct) {
    const list = [];
    for (const s of this.sessions.values()) {
      if (s.acct === acct && s.status === 'active') list.push(s);
    }
    return list;
  }

  /**
   * Zaten hesap kilidi (withAccountLock) içindeyken re-entrant kilit almadan
   * hesabı tembel açar ve canPlayGames kurallarını doğrudan uygular (deadlock imkânsız).
   */
  async _canPlayGamesLocked(
    acct,
    { member = null, guild = null, betAmount = null, minBet = null, now = this.now() } = {}
  ) {
    const elig = await this.economy.checkEligibility(acct, { member, guild });
    if (!elig.eligible) {
      return { ok: false, reason: elig.code, detail: elig.reason };
    }
    const { account } = await this.economy._ensureAccountLocked(elig.parsed, { member: elig.member, now });
    return evaluateCanPlayGames({
      account,
      eligibility: elig,
      member: elig.member,
      betAmount,
      minBet,
      writeLocked: this.economy.store.writeLocked,
      now,
      config: this.economy.config,
    });
  }

  async _preflightBet({
    acct,
    gameId,
    rawBet,
    platform = 'discord',
    member = null,
    guild = null,
    now = this.now(),
    bypassCooldown = false,
  }) {
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }
    const gameCfg = this.config.GAMES[gameId];
    if (!gameCfg || !gameCfg.enabled) {
      return { ok: false, code: 'GAME_DISABLED', error: 'Bu şans oyunu şu an kapalıdır.' };
    }

    const parsedAcct = parseAcct(acct);
    if (!parsedAcct) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }

    // Seçilen oyun için en düşük bahis (Kazı Kazan'da seçili bilet fiyatı; genelde 10 Pi)
    const minBet =
      gameId === 'kazikazan'
        ? BigInt(Math.max(1, Math.floor(Number(rawBet) || gameCfg.MIN_BET || 25)))
        : BigInt(gameCfg.MIN_BET ?? this.config.GENERAL.MIN_BET ?? 10);

    // 1. Çekirdek oyun uygunluk / iflas / isteğe bağlı kendi limiti kapısı
    const gate = await this._canPlayGamesLocked(parsedAcct.acct, {
      member,
      guild,
      betAmount: null,
      minBet,
      now,
    });
    if (!gate.ok) {
      if (gate.reason === 'BANKRUPT') {
        return {
          ok: false,
          code: 'BANKRUPT',
          minBet: toAmountString(minBet),
          balance: toAmountString(gate.balance ?? 0n),
          error: formatBankruptMessage(minBet, 'tr'),
          errorEn: formatBankruptMessage(minBet, 'en'),
          detail: gate,
        };
      }
      if (gate.reason === 'SELF_LIMIT_REACHED') {
        return {
          ok: false,
          code: 'SELF_LIMIT_REACHED',
          error: 'Kendi koyduğun günlük kayıp limitin doldu.',
          detail: gate,
        };
      }
      return {
        ok: false,
        code: gate.reason,
        error: 'Şans oyunu şu an oynanamıyor.',
        detail: gate,
      };
    }

    // 2. Eşzamanlı tur ve platform kontrolü
    const activeList = this._getActiveSessionsForAccount(parsedAcct.acct);
    const sameGame = activeList.find((s) => s.game === gameId);
    if (sameGame) {
      if (sameGame.platform !== platform) {
        return {
          ok: false,
          code: 'WRONG_PLATFORM',
          activePlatform: sameGame.platform,
          sessionId: sameGame.sessionId,
          game: sameGame.game,
          error:
            sameGame.platform === 'discord'
              ? "Discord'da devam eden bir oyunun var; önce orada bitir veya otomatik çöz."
              : 'Web sitesinde devam eden bir oyunun var; önce orada bitir veya otomatik çöz.',
        };
      }
      return {
        ok: false,
        code: 'GAME_ACTIVE',
        sessionId: sameGame.sessionId,
        game: sameGame.game,
        error: 'Bu oyunda zaten devam eden bir turun var.',
      };
    }
    if (activeList.length >= (this.config.GENERAL.MAX_CONCURRENT_TOTAL || 2)) {
      return {
        ok: false,
        code: 'GAME_ACTIVE',
        activeSessions: activeList.map((s) => ({ sessionId: s.sessionId, game: s.game, platform: s.platform })),
        error: `Aynı anda en fazla ${this.config.GENERAL.MAX_CONCURRENT_TOTAL || 2} aktif oyun turu açabilirsin.`,
      };
    }

    // 3. Teknik bekleme süresi (aynı hesapta turlar arası 2 sn)
    const cdSec = Number(this.config.GENERAL.COOLDOWN_SEC ?? 2);
    const lastAt = this.lastPlayAt.get(parsedAcct.acct) || 0;
    if (!bypassCooldown && cdSec > 0 && now - lastAt < cdSec * 1000) {
      return {
        ok: false,
        code: 'COOLDOWN',
        nextAvailableAt: lastAt + cdSec * 1000,
        error: `Yeni bir tur için ${Math.ceil((lastAt + cdSec * 1000 - now) / 1000)} saniye beklemelisin.`,
      };
    }

    const account = this.economy.store.getAccount(parsedAcct.acct);
    if (!account) {
      return { ok: false, code: 'ACCOUNT_NOT_ELIGIBLE', error: 'Hesap bulunamadı.' };
    }

    // Bahis tavanı cüzdanın kendisidir ("parası kadar oynasın")
    const betParsed = parseBetInput(rawBet, {
      walletBalance: account.balance,
      minBet,
    });
    if (!betParsed.ok) {
      if (betParsed.code === 'BANKRUPT') {
        return {
          ok: false,
          code: 'BANKRUPT',
          minBet: toAmountString(minBet),
          balance: toAmountString(account.balance),
          error: formatBankruptMessage(minBet, 'tr'),
          errorEn: formatBankruptMessage(minBet, 'en'),
        };
      }
      return {
        ok: false,
        code: betParsed.code || 'INVALID_AMOUNT',
        minBet: toAmountString(minBet),
        error:
          betParsed.code === 'BET_TOO_LOW'
            ? `En düşük bahis ${minBet} Pi'dir.`
            : 'Geçersiz bahis tutarı.',
      };
    }

    const bet = betParsed.amount;
    if (bet < minBet) {
      return {
        ok: false,
        code: 'BET_TOO_LOW',
        minBet: toAmountString(minBet),
        error: `En düşük bahis ${minBet} Pi'dir.`,
      };
    }
    if (account.balance < bet) {
      return {
        ok: false,
        code: 'INSUFFICIENT_FUNDS',
        balance: toAmountString(account.balance),
        required: toAmountString(bet),
        error: 'Bahis için cüzdan bakiyen yetersiz.',
      };
    }

    return {
      ok: true,
      acct: parsedAcct.acct,
      bet,
      minBet,
      gameCfg,
      gate,
      clampedFromKeyword: betParsed.clampedFromKeyword,
      maxAllowed: account.balance,
    };
  }

  // =========================================================================
  // 1-6. TEK OYUNCULU OYUNLARI BAŞLAT (YAZI-TURA, SLOT, BLACKJACK, ROKET, MAYIN, ÇARK)
  // =========================================================================

  async startGame({
    acct,
    gameId,
    bet: rawBet,
    options = {},
    platform = 'discord',
    member = null,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
    bypassCooldown = false,
  }) {
    this.init();
    const cleanGame = String(gameId || '').trim().toLowerCase();
    if (!['yazitura', 'slot', 'blackjack', 'roket', 'mayin', 'cark', 'kazikazan'].includes(cleanGame)) {
      return { ok: false, code: 'UNKNOWN_GAME', error: 'Bilinmeyen şans oyunu.' };
    }

    // Kazı Kazan için yalnızca tanımlı bilet fiyatları (25, 50, 100, 250 Pi) kabul edilir
    let effectiveRawBet = rawBet;
    if (cleanGame === 'kazikazan') {
      const priceCandidate = rawBet !== undefined && rawBet !== null ? rawBet : options?.price;
      const numPrice = Number(priceCandidate);
      const allowedPrices = this.config.GAMES.kazikazan?.PRICES || [25, 50, 100, 250];
      if (!Number.isInteger(numPrice) || !allowedPrices.includes(numPrice)) {
        return {
          ok: false,
          code: 'INVALID_AMOUNT',
          error: `Geçersiz Kazı Kazan bilet fiyatı (izinli fiyatlar: ${allowedPrices.join(', ')} Pi).`,
          allowedPrices,
        };
      }
      effectiveRawBet = numPrice;
    }

    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const parsedAcct = parseAcct(acct);
    if (!parsedAcct) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }

    return this.economy.store.withAccountLock(parsedAcct.acct, async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const pre = await this._preflightBet({
        acct: parsedAcct.acct,
        gameId: cleanGame,
        rawBet: effectiveRawBet,
        platform,
        member,
        guild,
        now,
        bypassCooldown,
      });
      if (!pre.ok) return pre;

      const { bet, gameCfg } = pre;
      const roundId = generateRoundId(cleanGame.slice(0, 3));
      const nonce = this._nextNonce(parsedAcct.acct);
      const { serverSeed, commitHash } = generateServerSeedCommit();

      // ---- 1. YAZI-TURA (anlık) ----
      if (cleanGame === 'yazitura') {
        const choice = String(options?.choice || options?.pick || 'yazi').toLowerCase() === 'tura' ? 'tura' : 'yazi';
        const capInfo = computePayoutCapInfo({
          bet,
          maxGameMult: gameCfg.PAYOUT,
          payoutCap: this._getPayoutCap(cleanGame),
        });
        await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
        this.lastPlayAt.set(parsedAcct.acct, now);

        const outcome = deriveCoinFlip({ serverSeed, acct: parsedAcct.acct, nonce, choice, winPct: gameCfg.WIN_PCT });
        const rawPayout = outcome.won ? multiplyBetDown(bet, gameCfg.PAYOUT) : 0n;
        const payout = rawPayout > capInfo.payoutCap ? capInfo.payoutCap : rawPayout;
        const payoutCapApplied = rawPayout > capInfo.payoutCap;
        const settled = await this._settleEscrow({
          acct: parsedAcct.acct,
          staked: bet,
          payout,
          game: cleanGame,
          roundId,
          commitHash,
          now,
        });

        const proofRecord = {
          roundId,
          game: cleanGame,
          acct: parsedAcct.acct,
          nonce,
          commitHash,
          serverSeed,
          params: { choice, pick: choice },
          outcome,
          betAmount: toAmountString(bet),
          winAmount: toAmountString(payout),
          settledAt: now,
        };
        this._saveCompletedRound(proofRecord);
        this.persistState();

        const payoutStr = toAmountString(payout);
        const result = {
          ok: true,
          status: 'settled',
          game: cleanGame,
          roundId,
          nonce,
          commitHash,
          serverSeed,
          pick: outcome.pick,
          face: outcome.face,
          win: outcome.win,
          payout: payoutStr,
          payoutCap: capInfo.payoutCapStr,
          payoutCapApplied,
          payoutCapNotice: capInfo.notice,
          proof: { roundId, nonce, commitHash, serverSeed },
          betAmount: toAmountString(bet),
          winAmount: payoutStr,
          netDelta: toAmountString(payout - bet),
          balance: toAmountString(settled.balance),
          outcome,
        };
        this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, roundId, status: 'settled', netDelta: result.netDelta, ts: now });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
        return result;
      }

      // ---- 2. PİYADE SLOT (anlık, sunucuda kesinleşir, animasyon kozmetik) ----
      if (cleanGame === 'slot') {
        const slotMaxMult = Math.max(...(gameCfg.SYMBOLS || []).map((s) => Number(s.tripleMult) || 0), 1);
        const capInfo = computePayoutCapInfo({
          bet,
          maxGameMult: slotMaxMult,
          payoutCap: this._getPayoutCap(cleanGame),
        });
        await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
        this.lastPlayAt.set(parsedAcct.acct, now);

        const outcome = deriveSlotSpin({ serverSeed, acct: parsedAcct.acct, nonce, symbols: gameCfg.SYMBOLS });
        const rawPayout = outcome.multiplier > 0 ? multiplyBetDown(bet, outcome.multiplier) : 0n;
        const payout = rawPayout > capInfo.payoutCap ? capInfo.payoutCap : rawPayout;
        const payoutCapApplied = rawPayout > capInfo.payoutCap;
        const settled = await this._settleEscrow({
          acct: parsedAcct.acct,
          staked: bet,
          payout,
          game: cleanGame,
          roundId,
          commitHash,
          now,
        });

        this._saveCompletedRound({
          roundId,
          game: cleanGame,
          acct: parsedAcct.acct,
          nonce,
          commitHash,
          serverSeed,
          params: {},
          outcome,
          betAmount: toAmountString(bet),
          winAmount: toAmountString(payout),
          settledAt: now,
        });
        this.persistState();

        const result = {
          ok: true,
          status: 'settled',
          game: cleanGame,
          roundId,
          nonce,
          commitHash,
          serverSeed,
          betAmount: toAmountString(bet),
          winAmount: toAmountString(payout),
          payoutCap: capInfo.payoutCapStr,
          payoutCapApplied,
          payoutCapNotice: capInfo.notice,
          netDelta: toAmountString(payout - bet),
          balance: toAmountString(settled.balance),
          outcome,
        };
        this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, roundId, status: 'settled', netDelta: result.netDelta, ts: now });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
        return result;
      }

      // ---- 6. TAÇ ÇARKI (bahisli anlık — 48 dilimli sabit yerleşim) ----
      if (cleanGame === 'cark') {
        const wheelMaxMult = Math.max(...(gameCfg.SLICES || []).map((s) => Number(s.mult) || 0), 1);
        const capInfo = computePayoutCapInfo({
          bet,
          maxGameMult: wheelMaxMult,
          payoutCap: this._getPayoutCap(cleanGame),
        });
        await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
        this.lastPlayAt.set(parsedAcct.acct, now);

        const outcome = deriveWheelSpin({
          serverSeed,
          acct: parsedAcct.acct,
          nonce,
          slices: gameCfg.SLICES,
          layout: gameCfg.LAYOUT,
          layoutVersion: gameCfg.LAYOUT_VERSION,
        });
        const rawPayout = outcome.mult > 0 ? multiplyBetDown(bet, outcome.mult) : 0n;
        const payout = rawPayout > capInfo.payoutCap ? capInfo.payoutCap : rawPayout;
        const payoutCapApplied = rawPayout > capInfo.payoutCap;
        const settled = await this._settleEscrow({
          acct: parsedAcct.acct,
          staked: bet,
          payout,
          game: cleanGame,
          roundId,
          commitHash,
          now,
        });

        this._saveCompletedRound({
          roundId,
          game: cleanGame,
          acct: parsedAcct.acct,
          nonce,
          commitHash,
          serverSeed,
          params: { layoutVersion: outcome.layoutVersion },
          outcome,
          betAmount: toAmountString(bet),
          winAmount: toAmountString(payout),
          settledAt: now,
        });
        this.persistState();

        const payoutStr = toAmountString(payout);
        const result = {
          ok: true,
          status: 'settled',
          game: cleanGame,
          roundId,
          nonce,
          commitHash,
          serverSeed,
          multiplier: outcome.multiplier,
          sliceIndex: outcome.sliceIndex,
          sliceCount: outcome.sliceCount,
          layoutVersion: outcome.layoutVersion,
          payout: payoutStr,
          payoutCap: capInfo.payoutCapStr,
          payoutCapApplied,
          payoutCapNotice: capInfo.notice,
          proof: { roundId, nonce, commitHash, serverSeed, sliceIndex: outcome.sliceIndex },
          betAmount: toAmountString(bet),
          winAmount: payoutStr,
          netDelta: toAmountString(payout - bet),
          balance: toAmountString(settled.balance),
          outcome,
        };
        this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, roundId, status: 'settled', netDelta: result.netDelta, ts: now });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
        return result;
      }

      // ---- 9. PİYADE KAZI KAZAN (sunucu tarafı gizli 3×3 bilet + 1 çarpan) ----
      if (cleanGame === 'kazikazan') {
        const ticketPrice = Number(bet);
        const capInfo = computePayoutCapInfo({
          bet,
          maxGameMult: 1000,
          payoutCap: this._getPayoutCap(cleanGame),
        });
        await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
        this.lastPlayAt.set(parsedAcct.acct, now);

        const ticket = deriveScratchTicket({
          serverSeed,
          acct: parsedAcct.acct,
          nonce,
          price: ticketPrice,
          cfg: gameCfg,
        });

        const ttlMs = Number(gameCfg.SESSION_TTL_MIN || 10) * 60 * 1000;
        const sessionId = roundId;
        const session = {
          sessionId,
          roundId,
          game: cleanGame,
          acct: parsedAcct.acct,
          platform,
          status: 'active',
          nonce,
          commitHash,
          serverSeed,
          betAmount: toAmountString(bet),
          stakedAmount: toAmountString(bet),
          startedAt: now,
          updatedAt: now,
          expiresAt: now + ttlMs,
          state: {
            // GİZLİ ALANLAR: açılmayan hücreler, kademe ve ödeme istemciye ASLA gönderilmez!
            price: ticketPrice,
            cells: ticket.cells,
            multiplier: ticket.multiplier,
            effectiveMult: ticket.effectiveMult,
            winTierId: ticket.winTierId,
            winTierMult: ticket.winTierMult,
            multiplierExempt: ticket.multiplierExempt,
            payout: ticket.payout,
            payoutCap: capInfo.payoutCapStr,
            payoutCapNotice: capInfo.notice,
            revealedCells: [],
            multRevealed: false,
          },
        };
        this.sessions.set(sessionId, session);
        this.persistState();

        const accAfter = this.economy.store.getAccount(parsedAcct.acct);
        const result = {
          ok: true,
          status: 'active',
          sessionId,
          roundId,
          game: cleanGame,
          platform,
          nonce,
          commitHash,
          price: toAmountString(bet),
          betAmount: toAmountString(bet),
          payoutCap: capInfo.payoutCapStr,
          payoutCapNotice: capInfo.notice,
          balance: toAmountString(accAfter ? accAfter.balance : 0n),
          expiresAt: session.expiresAt,
          publicState: this._buildPublicSessionState(session, now),
        };
        this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, sessionId, status: 'active', ts: now });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
        return result;
      }

      // ---- 3. BLACKJACK (çok adımlı oturum) ----
      if (cleanGame === 'blackjack') {
        const bjMaxMult = Math.max(1 + Number(gameCfg.BLACKJACK_PAYS ?? 1.2), 2.0);
        const capInfo = computePayoutCapInfo({
          bet,
          maxGameMult: bjMaxMult,
          payoutCap: this._getPayoutCap(cleanGame),
        });
        await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
        this.lastPlayAt.set(parsedAcct.acct, now);

        const shoe = deriveBlackjackShoe({ serverSeed, acct: parsedAcct.acct, nonce, decks: gameCfg.DECKS });
        const playerHand = [shoe[0], shoe[2]];
        const dealerHand = [shoe[1], shoe[3]];
        const cursor = 4;

        const pEval = evaluateBlackjackHand(playerHand);
        const dEval = evaluateBlackjackHand(dealerHand);

        // Doğal Blackjack anında çözülür
        if (pEval.isBlackjack || dEval.isBlackjack) {
          const bjRes = settleBlackjackHands(playerHand, dealerHand, gameCfg);
          const rawPayout = multiplyBetDown(bet, bjRes.multiplier);
          const payout = rawPayout > capInfo.payoutCap ? capInfo.payoutCap : rawPayout;
          const payoutCapApplied = rawPayout > capInfo.payoutCap;
          const settled = await this._settleEscrow({
            acct: parsedAcct.acct,
            staked: bet,
            payout,
            game: cleanGame,
            roundId,
            commitHash,
            now,
          });
          const drawnPrefix = shoe.slice(0, cursor).map((c) => `${c.r}${c.s}`);
          const outcome = {
            result: bjRes.outcome,
            multiplier: bjRes.multiplier,
            playerHand,
            dealerHand,
            playerTotal: bjRes.playerEval.total,
            dealerTotal: bjRes.dealerEval.total,
            cardsDrawnCount: cursor,
            drawnPrefix,
          };
          this._saveCompletedRound({
            roundId,
            game: cleanGame,
            acct: parsedAcct.acct,
            nonce,
            commitHash,
            serverSeed,
            params: { decks: gameCfg.DECKS },
            outcome,
            betAmount: toAmountString(bet),
            winAmount: toAmountString(payout),
            settledAt: now,
          });
          this.persistState();

          const result = {
            ok: true,
            status: 'settled',
            game: cleanGame,
            roundId,
            nonce,
            commitHash,
            serverSeed,
            betAmount: toAmountString(bet),
            winAmount: toAmountString(payout),
            payoutCap: capInfo.payoutCapStr,
            payoutCapApplied,
            payoutCapNotice: capInfo.notice,
            netDelta: toAmountString(payout - bet),
            balance: toAmountString(settled.balance),
            outcome,
          };
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
          return result;
        }

        // Aktif Blackjack oturumu oluştur (kalan deste sunucuda saklanır, istemciye ASLA gitmez)
        const timeoutMs = Number(this.config.GENERAL.SESSION_TIMEOUT_SEC.blackjack || 180) * 1000;
        const sessionId = roundId;
        const session = {
          sessionId,
          roundId,
          game: cleanGame,
          acct: parsedAcct.acct,
          platform,
          status: 'active',
          nonce,
          commitHash,
          serverSeed,
          betAmount: toAmountString(bet),
          stakedAmount: toAmountString(bet),
          doubled: false,
          startedAt: now,
          updatedAt: now,
          expiresAt: now + timeoutMs,
          state: {
            playerHand,
            dealerHand,
            cursor,
            shoePrefix: shoe.slice(0, 24), // Bir el en fazla ~20 kart çeker
            payoutCap: capInfo.payoutCapStr,
            payoutCapNotice: capInfo.notice,
          },
        };
        this.sessions.set(sessionId, session);
        this.persistState();

        const accAfter = this.economy.store.getAccount(parsedAcct.acct);
        const result = {
          ok: true,
          status: 'active',
          sessionId,
          roundId,
          game: cleanGame,
          platform,
          nonce,
          commitHash,
          betAmount: toAmountString(bet),
          payoutCap: capInfo.payoutCapStr,
          payoutCapNotice: capInfo.notice,
          balance: toAmountString(accAfter ? accAfter.balance : 0n),
          expiresAt: session.expiresAt,
          publicState: this._buildPublicSessionState(session, now),
        };
        this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, sessionId, status: 'active', ts: now });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
        return result;
      }

      // ---- 4. TAÇ ROKETİ (sunucu saatli uçuş oturumu) ----
      if (cleanGame === 'roket') {
        const capInfo = computePayoutCapInfo({
          bet,
          maxGameMult: gameCfg.MAX_MULT,
          payoutCap: this._getPayoutCap(cleanGame),
          decimals: 2,
        });
        // Ödeme tavanına göre etkin en yüksek çarpan (en az 1.00x)
        const effectiveMaxMult = Math.max(1.0, Math.min(Number(gameCfg.MAX_MULT || 1000), capInfo.effectiveMaxMult));

        let autoCashout = null;
        let autoCashoutClamped = false;
        if (options?.autoCashout !== undefined && options?.autoCashout !== null && options?.autoCashout !== '') {
          const parsedAuto = Number(String(options.autoCashout).replace(',', '.').replace(/x$/i, ''));
          if (
            !Number.isFinite(parsedAuto) ||
            parsedAuto < Number(gameCfg.AUTO_CASHOUT_MIN || 1.05) ||
            parsedAuto > Number(gameCfg.MAX_MULT || 1000)
          ) {
            return {
              ok: false,
              code: 'VALIDATION_ERROR',
              error: `Otomatik çekme çarpanı ${gameCfg.AUTO_CASHOUT_MIN}x ile ${gameCfg.MAX_MULT}x arasında olmalıdır.`,
            };
          }
          autoCashout = Math.floor(parsedAuto * 100 + 1e-9) / 100;
          if (capInfo.canHitCap && effectiveMaxMult >= Number(gameCfg.AUTO_CASHOUT_MIN || 1.05) && autoCashout > effectiveMaxMult) {
            autoCashout = effectiveMaxMult;
            autoCashoutClamped = true;
          }
        }

        await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
        this.lastPlayAt.set(parsedAcct.acct, now);

        const derived = deriveRocketCrash({
          serverSeed,
          acct: parsedAcct.acct,
          nonce,
          houseEdgePct: gameCfg.HOUSE_EDGE_PCT,
          maxMult: gameCfg.MAX_MULT,
        });

        // 1.00x anlık patlama (HOUSE_EDGE %5) -> hemen kayıp olarak çöz
        if (derived.crashPoint <= 1.0) {
          const settled = await this._settleEscrow({
            acct: parsedAcct.acct,
            staked: bet,
            payout: 0n,
            game: cleanGame,
            roundId,
            commitHash,
            now,
          });
          const outcome = {
            crashed: true,
            crashPoint: 1.0,
            cashedOutAt: null,
            autoCashout,
          };
          this._saveCompletedRound({
            roundId,
            game: cleanGame,
            acct: parsedAcct.acct,
            nonce,
            commitHash,
            serverSeed,
            params: { autoCashout },
            outcome,
            betAmount: toAmountString(bet),
            winAmount: '0',
            settledAt: now,
          });
          this.persistState();

          const result = {
            ok: true,
            status: 'settled',
            game: cleanGame,
            roundId,
            nonce,
            commitHash,
            serverSeed,
            betAmount: toAmountString(bet),
            winAmount: '0',
            payoutCap: capInfo.payoutCapStr,
            payoutCapApplied: false,
            payoutCapNotice: capInfo.notice,
            netDelta: toAmountString(-bet),
            balance: toAmountString(settled.balance),
            outcome,
          };
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
          return result;
        }

        const crashElapsedMs = computeRocketElapsedMsForMultiplier(derived.crashPoint, gameCfg);
        const crashAt = now + crashElapsedMs;
        // Kullanıcının otomatik çekme hedefi veya ödeme tavanı çarpanı (hangisi erken gelirse)
        const userAutoAt =
          autoCashout && autoCashout < derived.crashPoint
            ? now + computeRocketElapsedMsForMultiplier(autoCashout, gameCfg)
            : null;
        const capAutoAt =
          capInfo.canHitCap && effectiveMaxMult > 1.0 && effectiveMaxMult < derived.crashPoint
            ? now + computeRocketElapsedMsForMultiplier(effectiveMaxMult, gameCfg)
            : null;
        let autoCashoutAt = userAutoAt;
        let effectiveAutoTarget = autoCashout;
        let capAutoTriggered = false;
        if (capAutoAt !== null && (autoCashoutAt === null || capAutoAt < autoCashoutAt)) {
          autoCashoutAt = capAutoAt;
          effectiveAutoTarget = effectiveMaxMult;
          capAutoTriggered = true;
        }
        const timeoutMs = Number(this.config.GENERAL.SESSION_TIMEOUT_SEC.roket || 120) * 1000;

        const sessionId = roundId;
        const session = {
          sessionId,
          roundId,
          game: cleanGame,
          acct: parsedAcct.acct,
          platform,
          status: 'active',
          nonce,
          commitHash,
          serverSeed,
          betAmount: toAmountString(bet),
          stakedAmount: toAmountString(bet),
          startedAt: now,
          updatedAt: now,
          expiresAt: Math.min(now + timeoutMs, crashAt + 1000),
          state: {
            // GİZLİ ALANLAR: tur bitmeden ASLA istemciye dönmez!
            crashPoint: derived.crashPoint,
            crashAt,
            autoCashout,
            autoCashoutClamped,
            effectiveAutoTarget,
            autoCashoutAt,
            capAutoTriggered,
            growthRate: gameCfg.GROWTH_RATE,
            stepMs: gameCfg.STEP_MS,
            maxMult: effectiveMaxMult,
            payoutCap: capInfo.payoutCapStr,
            payoutCapNotice: capInfo.notice,
          },
        };
        this.sessions.set(sessionId, session);
        this.persistState();

        const accAfter = this.economy.store.getAccount(parsedAcct.acct);
        const result = {
          ok: true,
          status: 'active',
          sessionId,
          roundId,
          game: cleanGame,
          platform,
          nonce,
          commitHash,
          betAmount: toAmountString(bet),
          effectiveMaxMult,
          autoCashout,
          autoCashoutClamped,
          payoutCap: capInfo.payoutCapStr,
          payoutCapNotice: capInfo.notice,
          balance: toAmountString(accAfter ? accAfter.balance : 0n),
          expiresAt: session.expiresAt,
          publicState: this._buildPublicSessionState(session, now),
        };
        this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, sessionId, status: 'active', ts: now });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
        return result;
      }

      // ---- 5. MAYIN (4x4, 2..8 mayın oturumu) ----
      const mineCount =
        options?.mines !== undefined && options?.mines !== null
          ? Math.floor(Number(options.mines))
          : gameCfg.DEFAULT_MINES;
      if (!Number.isInteger(mineCount) || mineCount < gameCfg.MIN_MINES || mineCount > gameCfg.MAX_MINES) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          error: `Mayın sayısı ${gameCfg.MIN_MINES} ile ${gameCfg.MAX_MINES} arasında olmalıdır.`,
        };
      }

      const maxMinesMult = computeMinesMultiplier(gameCfg.GRID_SIZE - mineCount, mineCount, gameCfg);
      const minesCapInfo = computePayoutCapInfo({
        bet,
        maxGameMult: maxMinesMult,
        payoutCap: this._getPayoutCap(cleanGame),
        decimals: 4,
      });

      await this._escrowBet({ acct: parsedAcct.acct, amount: bet, game: cleanGame, roundId, commitHash, idempotencyKey, now });
      this.lastPlayAt.set(parsedAcct.acct, now);

      const layout = deriveMinesLayout({
        serverSeed,
        acct: parsedAcct.acct,
        nonce,
        gridSize: gameCfg.GRID_SIZE,
        mineCount,
      });

      const timeoutMs = Number(this.config.GENERAL.SESSION_TIMEOUT_SEC.mayin || 300) * 1000;
      const sessionId = roundId;
      const session = {
        sessionId,
        roundId,
        game: cleanGame,
        acct: parsedAcct.acct,
        platform,
        status: 'active',
        nonce,
        commitHash,
        serverSeed,
        betAmount: toAmountString(bet),
        stakedAmount: toAmountString(bet),
        startedAt: now,
        updatedAt: now,
        expiresAt: now + timeoutMs,
        state: {
          gridSize: gameCfg.GRID_SIZE,
          mineCount,
          mines: layout.mines, // GİZLİ: tur bitmeden ASLA istemciye gönderilmez!
          revealed: [],
          effectiveMaxMult: minesCapInfo.effectiveMaxMult,
          payoutCap: minesCapInfo.payoutCapStr,
          payoutCapNotice: minesCapInfo.notice,
        },
      };
      this.sessions.set(sessionId, session);
      this.persistState();

      const accAfter = this.economy.store.getAccount(parsedAcct.acct);
      const result = {
        ok: true,
        status: 'active',
        sessionId,
        roundId,
        game: cleanGame,
        platform,
        nonce,
        commitHash,
        betAmount: toAmountString(bet),
        effectiveMaxMult: minesCapInfo.effectiveMaxMult,
        payoutCap: minesCapInfo.payoutCapStr,
        payoutCapNotice: minesCapInfo.notice,
        balance: toAmountString(accAfter ? accAfter.balance : 0n),
        expiresAt: session.expiresAt,
        publicState: this._buildPublicSessionState(session, now),
      };
      this._emitSse('game', { acct: parsedAcct.acct, platform, game: cleanGame, sessionId, status: 'active', ts: now });
      if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
      return result;
    });
  }

  /**
   * Aktif bir oturumun GİZLİ ALANLARDAN ARINDIRILMIŞ (serverSeed, crashPoint, mines, holeCard YOK) durumunu üretir.
   */
  _buildPublicSessionState(session, now = this.now()) {
    if (!session) return null;
    if (session.game === 'blackjack') {
      const pEval = evaluateBlackjackHand(session.state.playerHand);
      const dUp = session.state.dealerHand[0];
      // Çift katlama yalnızca ilk iki kartta VE cüzdanda ikinci bahis varsa etkindir (yoksa düğme devre dışı)
      const acc = this.economy.store.getAccount(session.acct);
      const origBet = toBigIntStrict(session.betAmount, { allowZero: false, allowNegative: false });
      const hasBalanceForDouble = Boolean(acc && acc.balance >= origBet);
      return {
        game: 'blackjack',
        sessionId: session.sessionId,
        roundId: session.roundId,
        platform: session.platform,
        status: session.status,
        commitHash: session.commitHash,
        betAmount: session.stakedAmount,
        playerHand: session.state.playerHand,
        playerTotal: pEval.total,
        playerIsSoft: pEval.isSoft,
        dealerUpCard: dUp,
        canDouble: !session.doubled && session.state.playerHand.length === 2 && hasBalanceForDouble,
        payoutCap: session.state.payoutCap || toAmountString(this._getPayoutCap('blackjack')),
        payoutCapNotice: session.state.payoutCapNotice || null,
        expiresAt: session.expiresAt,
      };
    }
    if (session.game === 'roket') {
      // GÜVENLİK: crashPoint ve serverSeed KESİNLİKLE dönmez!
      const elapsedSec = Math.max(0, (now - session.startedAt) / 1000);
      const maxM = Number(session.state.maxMult || this.config.GAMES.roket.MAX_MULT || 1000);
      const rawMult = computeRocketMultiplierAt(elapsedSec, this.config.GAMES.roket);
      return {
        game: 'roket',
        sessionId: session.sessionId,
        roundId: session.roundId,
        platform: session.platform,
        status: session.status,
        commitHash: session.commitHash,
        betAmount: session.stakedAmount,
        startedAt: session.startedAt,
        serverNow: now,
        growthRate: session.state.growthRate,
        stepMs: session.state.stepMs,
        maxMult: maxM,
        effectiveMaxMult: maxM,
        autoCashout: session.state.autoCashout,
        autoCashoutClamped: Boolean(session.state.autoCashoutClamped),
        currentMultiplier: Math.min(maxM, rawMult),
        payoutCap: session.state.payoutCap || toAmountString(this._getPayoutCap('roket')),
        payoutCapNotice: session.state.payoutCapNotice || null,
        expiresAt: session.expiresAt,
      };
    }
    if (session.game === 'mayin') {
      const k = session.state.revealed.length;
      const curMult = computeMinesMultiplier(k, session.state.mineCount, this.config.GAMES.mayin);
      const nextMult = computeMinesMultiplier(k + 1, session.state.mineCount, this.config.GAMES.mayin);
      const staked = toBigIntStrict(session.stakedAmount, { allowZero: false, allowNegative: false });
      const capBi = this._getPayoutCap('mayin');
      const rawPay = k >= 1 ? multiplyBetDown(staked, curMult) : 0n;
      const cappedPay = rawPay > capBi ? capBi : rawPay;
      const effMaxMult = session.state.effectiveMaxMult ?? computeMinesMultiplier(session.state.gridSize - session.state.mineCount, session.state.mineCount, this.config.GAMES.mayin);
      return {
        game: 'mayin',
        sessionId: session.sessionId,
        roundId: session.roundId,
        platform: session.platform,
        status: session.status,
        commitHash: session.commitHash,
        betAmount: session.stakedAmount,
        gridSize: session.state.gridSize,
        mineCount: session.state.mineCount,
        revealed: [...session.state.revealed],
        canCashout: k >= 1,
        currentMultiplier: curMult,
        nextMultiplier: nextMult,
        maxMultiplier: effMaxMult,
        currentPayout: toAmountString(cappedPay),
        payoutCap: session.state.payoutCap || toAmountString(capBi),
        payoutCapNotice: session.state.payoutCapNotice || null,
        expiresAt: session.expiresAt,
      };
    }
    if (session.game === 'kazikazan') {
      // GÜVENLİK: Açılmamış hücreler, winTier, payout ve serverSeed ASLA istemciye gönderilmez!
      const revSet = new Set(session.state.revealedCells || []);
      const maskedCells = Array.from({ length: 9 }, (_, i) =>
        revSet.has(i) ? session.state.cells[i] : null
      );
      return {
        game: 'kazikazan',
        sessionId: session.sessionId,
        roundId: session.roundId,
        platform: session.platform,
        status: session.status,
        commitHash: session.commitHash,
        price: toAmountString(session.state.price),
        betAmount: session.stakedAmount,
        cells: maskedCells,
        revealedCells: [...(session.state.revealedCells || [])],
        multRevealed: Boolean(session.state.multRevealed),
        multiplier: session.state.multRevealed ? session.state.multiplier : null,
        payoutCap: session.state.payoutCap || toAmountString(this._getPayoutCap('kazikazan')),
        payoutCapNotice: session.state.payoutCapNotice || null,
        expiresAt: session.expiresAt,
      };
    }
    return null;
  }

  /**
   * Aktif oturumları listeler (roket/mayın gizli verileri ASLA sızmaz).
   */
  getActiveSessions(acct, { now = this.now() } = {}) {
    this.init();
    const list = this._getActiveSessionsForAccount(acct);
    return list.map((s) => this._buildPublicSessionState(s, now));
  }

  /**
   * Tek oturumun kamusal durumunu döndürür (GET /games/sessions/:sid/state — Roket için yalnız hız/başlangıç!).
   */
  getSessionPublicState({ acct, sessionId, now = this.now() }) {
    this.init();
    const session = this.sessions.get(String(sessionId || ''));
    if (!session || session.status !== 'active') {
      const finished = this.roundsById.get(String(sessionId || ''));
      if (finished && finished.acct === acct) {
        return { ok: true, status: 'settled', round: finished };
      }
      return { ok: false, code: 'SESSION_EXPIRED', error: 'Oyun oturumu bulunamadı veya tamamlandı.' };
    }
    if (session.acct !== acct) {
      return { ok: false, code: 'NOT_YOUR_TURN', error: 'Bu oturum sana ait değil.' };
    }
    return { ok: true, status: 'active', state: this._buildPublicSessionState(session, now) };
  }

  // =========================================================================
  // AKTİF OTURUM HAMLELERİ (HIT / STAND / DOUBLE / CASHOUT / REVEAL / TICK)
  // =========================================================================

  async performSessionAction({
    acct,
    sessionId,
    type,
    index = null,
    cell = undefined,
    platform = 'discord',
    forceResolveCrossPlatform = false,
    member = null,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const sid = String(sessionId || '').trim();
    const session = this.sessions.get(sid);
    if (!session || session.status !== 'active') {
      return { ok: false, code: 'SESSION_EXPIRED', error: 'Bu oyun oturumu artık aktif değil.' };
    }
    if (session.acct !== acct) {
      return { ok: false, code: 'NOT_YOUR_TURN', error: 'Bu oyun oturumu sana ait değil.' };
    }

    // Platform bütünlüğü kontrolü (İlke 6)
    if (session.platform !== platform) {
      if (forceResolveCrossPlatform || type === 'auto_resolve') {
        return this._autoResolveSession(sid, { now, reason: 'cross_platform_resolve' });
      }
      return {
        ok: false,
        code: 'WRONG_PLATFORM',
        activePlatform: session.platform,
        sessionId: sid,
        error:
          session.platform === 'discord'
            ? "Discord'da devam eden bir oyunun var; bitir/otomatik çöz."
            : 'Web sitesinde devam eden bir oyunun var; bitir/otomatik çöz.',
      };
    }

    return this.economy.store.withAccountLock(acct, async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const cur = this.sessions.get(sid);
      if (!cur || cur.status !== 'active') {
        return { ok: false, code: 'SESSION_EXPIRED', error: 'Bu oyun oturumu artık aktif değil.' };
      }

      const actionType = String(type || '').trim().toLowerCase();

      // ---- BLACKJACK HAMLELERİ ----
      if (cur.game === 'blackjack') {
        const bjCfg = this.config.GAMES.blackjack;
        if (actionType === 'hit') {
          cur.state.playerHand.push(cur.state.shoePrefix[cur.state.cursor]);
          cur.state.cursor += 1;
          cur.updatedAt = now;
          const ev = evaluateBlackjackHand(cur.state.playerHand);
          if (ev.isBust || ev.total === 21) {
            const res = await this._finishBlackjackLocked(cur, { now });
            if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
            return res;
          }
          this.persistState();
          const res = {
            ok: true,
            status: 'active',
            sessionId: cur.sessionId,
            game: 'blackjack',
            publicState: this._buildPublicSessionState(cur, now),
          };
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        if (actionType === 'stand') {
          const res = await this._finishBlackjackLocked(cur, { now });
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        if (actionType === 'double') {
          if (cur.doubled || cur.state.playerHand.length !== 2) {
            return { ok: false, code: 'INVALID_ACTION', error: 'İkiye katlama yalnızca ilk iki kartta yapılabilir.' };
          }
          const origBet = toBigIntStrict(cur.betAmount, { allowZero: false, allowNegative: false });
          const acc = this.economy.store.getAccount(acct);
          if (!acc || acc.balance < origBet) {
            return { ok: false, code: 'INSUFFICIENT_FUNDS', error: 'İkiye katlama için cüzdan bakiyen yetersiz.' };
          }
          const gate = await this._canPlayGamesLocked(acct, { member, guild, betAmount: origBet, minBet: 0n, now });
          if (!gate.ok) {
            return {
              ok: false,
              code: gate.reason,
              error:
                gate.reason === 'SELF_LIMIT_REACHED'
                  ? 'Kendi koyduğun günlük kayıp limitin doldu.'
                  : 'İkiye katlama şu an yapılamıyor.',
              detail: gate,
            };
          }

          await this._escrowBet({
            acct,
            amount: origBet,
            game: 'blackjack',
            roundId: cur.roundId,
            commitHash: cur.commitHash,
            now,
          });
          cur.doubled = true;
          const doubledStake = origBet * 2n;
          cur.stakedAmount = toAmountString(doubledStake);
          const doubleCapInfo = computePayoutCapInfo({
            bet: doubledStake,
            maxGameMult: 2.0,
            payoutCap: this._getPayoutCap('blackjack'),
          });
          cur.state.payoutCap = doubleCapInfo.payoutCapStr;
          cur.state.payoutCapNotice = doubleCapInfo.notice;
          cur.state.playerHand.push(cur.state.shoePrefix[cur.state.cursor]);
          cur.state.cursor += 1;
          cur.updatedAt = now;

          const res = await this._finishBlackjackLocked(cur, { now });
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        return { ok: false, code: 'INVALID_ACTION', error: 'Geçersiz Blackjack hamlesi (hit, stand veya double).' };
      }

      // ---- TAÇ ROKETİ HAMLELERİ (SUNUCU SAATİ KESİN — GECİKME TELAFİSİ YOK) ----
      if (cur.game === 'roket') {
        if (actionType !== 'cashout' && actionType !== 'tick') {
          return { ok: false, code: 'INVALID_ACTION', error: 'Geçersiz Roket hamlesi (cashout veya tick).' };
        }

        // 1. Önce otomatik çekme hedefi veya ödeme tavanı çarpanı patlamadan önce tuttu mu kontrol et (ağ gecikmesinden bağımsız!)
        const effectiveAutoTarget = cur.state.effectiveAutoTarget ?? cur.state.autoCashout;
        if (effectiveAutoTarget && cur.state.autoCashoutAt && now >= cur.state.autoCashoutAt) {
          const res = await this._finishRocketLocked(cur, {
            crashed: false,
            cashedOutMult: effectiveAutoTarget,
            autoTriggered: true,
            autoReason: cur.state.capAutoTriggered ? 'payout_cap_reached' : null,
            now,
          });
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        // 2. Sunucu saatine göre patlamış mı? (GECİKME TELAFİSİ YOK!)
        const elapsedSec = Math.max(0, (now - cur.startedAt) / 1000);
        const curMult = computeRocketMultiplierAt(elapsedSec, this.config.GAMES.roket);
        if (now >= cur.state.crashAt || curMult >= cur.state.crashPoint) {
          const res = await this._finishRocketLocked(cur, {
            crashed: true,
            cashedOutMult: null,
            autoTriggered: false,
            now,
          });
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        // 3. Yalnızca tick kontrolüyse uçuş sürer (gizli crashPoint sızdırılmaz!)
        if (actionType === 'tick') {
          return {
            ok: true,
            status: 'active',
            sessionId: cur.sessionId,
            game: 'roket',
            publicState: this._buildPublicSessionState(cur, now),
          };
        }

        // 4. Patlamadan önce geçerli "Çek" isteği -> sunucuya ulaştığı andaki çarpanla (tavan kırpmalı) öde!
        const cappedMult = Math.min(Number(cur.state.maxMult || this.config.GAMES.roket.MAX_MULT || 1000), curMult);
        const res = await this._finishRocketLocked(cur, {
          crashed: false,
          cashedOutMult: cappedMult,
          autoTriggered: false,
          now,
        });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
        return res;
      }

      // ---- MAYIN HAMLELERİ ----
      if (cur.game === 'mayin') {
        if (actionType === 'cashout') {
          if (cur.state.revealed.length < 1) {
            return {
              ok: false,
              code: 'NO_TILES_REVEALED',
              error: 'Çekmeden önce en az 1 güvenli kare açmalısın.',
            };
          }
          const mult = computeMinesMultiplier(cur.state.revealed.length, cur.state.mineCount, this.config.GAMES.mayin);
          const res = await this._finishMinesLocked(cur, { hitMine: false, multiplier: mult, now });
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        if (actionType === 'reveal') {
          const tileIdx = Math.floor(Number(index));
          if (!Number.isInteger(tileIdx) || tileIdx < 0 || tileIdx >= cur.state.gridSize) {
            return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz kare numarası (0-15).' };
          }
          if (cur.state.revealed.includes(tileIdx)) {
            return { ok: false, code: 'TILE_ALREADY_REVEALED', error: 'Bu kare zaten açıldı.' };
          }

          cur.updatedAt = now;
          const isMine = cur.state.mines.includes(tileIdx);
          if (isMine) {
            const res = await this._finishMinesLocked(cur, { hitMine: true, explodedIndex: tileIdx, multiplier: 0, now });
            if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
            return res;
          }

          cur.state.revealed.push(tileIdx);
          const safeTotal = cur.state.gridSize - cur.state.mineCount;
          const multNow = computeMinesMultiplier(cur.state.revealed.length, cur.state.mineCount, this.config.GAMES.mayin);
          const stakedBi = toBigIntStrict(cur.stakedAmount, { allowZero: false, allowNegative: false });
          const capBi = this._getPayoutCap('mayin');
          const hitPayoutCap = multiplyBetDown(stakedBi, multNow) >= capBi;

          if (cur.state.revealed.length >= safeTotal || hitPayoutCap) {
            const res = await this._finishMinesLocked(cur, {
              hitMine: false,
              multiplier: multNow,
              clearedAll: cur.state.revealed.length >= safeTotal,
              autoReason: hitPayoutCap && cur.state.revealed.length < safeTotal ? 'payout_cap_reached' : null,
              now,
            });
            if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
            return res;
          }

          this.persistState();
          const res = {
            ok: true,
            status: 'active',
            sessionId: cur.sessionId,
            game: 'mayin',
            revealedIndex: tileIdx,
            publicState: this._buildPublicSessionState(cur, now),
          };
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        return { ok: false, code: 'INVALID_ACTION', error: 'Geçersiz Mayın hamlesi (reveal veya cashout).' };
      }

      // ---- PİYADE KAZI KAZAN HAMLELERİ (reveal: 0-8 | 'mult' | 'all') ----
      if (cur.game === 'kazikazan') {
        if (actionType !== 'reveal') {
          return { ok: false, code: 'INVALID_ACTION', error: "Geçersiz Kazı Kazan hamlesi ('reveal' olmalıdır)." };
        }
        const targetRaw = cell !== undefined && cell !== null ? cell : index;
        if (targetRaw === 'all') {
          cur.state.revealedCells = [0, 1, 2, 3, 4, 5, 6, 7, 8];
          cur.state.multRevealed = true;
          cur.updatedAt = now;
          const res = await this._finishScratchLocked(cur, { now });
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        if (targetRaw === 'mult') {
          if (cur.state.multRevealed) {
            return { ok: false, code: 'TILE_ALREADY_REVEALED', error: 'Çarpan alanı zaten açıldı.' };
          }
          cur.state.multRevealed = true;
          cur.updatedAt = now;
          if (cur.state.revealedCells.length >= 9) {
            const res = await this._finishScratchLocked(cur, { now });
            res.revealed = { cell: 'mult', multiplier: cur.state.multiplier };
            if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
            return res;
          }
          this.persistState();
          const res = {
            ok: true,
            status: 'active',
            sessionId: cur.sessionId,
            game: 'kazikazan',
            revealed: { cell: 'mult', multiplier: cur.state.multiplier },
            publicState: this._buildPublicSessionState(cur, now),
          };
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        const cellIdx = Number(targetRaw);
        if (!Number.isInteger(cellIdx) || cellIdx < 0 || cellIdx > 8) {
          return { ok: false, code: 'VALIDATION_ERROR', error: "Geçersiz Kazı Kazan hücresi (0-8, 'mult' veya 'all')." };
        }
        if (cur.state.revealedCells.includes(cellIdx)) {
          return { ok: false, code: 'TILE_ALREADY_REVEALED', error: 'Bu hücre zaten kazındı.' };
        }

        cur.state.revealedCells.push(cellIdx);
        cur.updatedAt = now;
        const symbol = cur.state.cells[cellIdx];

        if (cur.state.revealedCells.length >= 9 && cur.state.multRevealed) {
          const res = await this._finishScratchLocked(cur, { now });
          res.revealed = { cell: cellIdx, symbol };
          if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
          return res;
        }

        this.persistState();
        const res = {
          ok: true,
          status: 'active',
          sessionId: cur.sessionId,
          game: 'kazikazan',
          revealed: { cell: cellIdx, symbol },
          publicState: this._buildPublicSessionState(cur, now),
        };
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
        return res;
      }

      return { ok: false, code: 'INVALID_ACTION', error: 'Bilinmeyen oyun hamlesi.' };
    });
  }

  async _finishBlackjackLocked(cur, { now = this.now(), autoReason = null } = {}) {
    const bjCfg = this.config.GAMES.blackjack;
    const pEval = evaluateBlackjackHand(cur.state.playerHand);
    let finalDealerHand = [...cur.state.dealerHand];
    let finalCursor = cur.state.cursor;

    if (!pEval.isBust) {
      const dp = playDealerHand(finalDealerHand, cur.state.shoePrefix, finalCursor, bjCfg);
      finalDealerHand = dp.dealerHand;
      finalCursor = dp.nextCursor;
    }

    const bjRes = settleBlackjackHands(cur.state.playerHand, finalDealerHand, bjCfg);
    const staked = toBigIntStrict(cur.stakedAmount, { allowZero: false, allowNegative: false });
    const capBi = this._getPayoutCap('blackjack');
    const rawPayout = multiplyBetDown(staked, bjRes.multiplier);
    const payout = rawPayout > capBi ? capBi : rawPayout;
    const payoutCapApplied = rawPayout > capBi;

    cur.status = 'settled';
    this.sessions.delete(cur.sessionId);

    const settled = await this._settleEscrow({
      acct: cur.acct,
      staked,
      payout,
      game: 'blackjack',
      roundId: cur.roundId,
      commitHash: cur.commitHash,
      now,
    });
    const drawnPrefix = cur.state.shoePrefix.slice(0, finalCursor).map((c) => `${c.r}${c.s}`);
    const outcome = {
      result: bjRes.outcome,
      multiplier: bjRes.multiplier,
      playerHand: cur.state.playerHand,
      dealerHand: finalDealerHand,
      playerTotal: bjRes.playerEval.total,
      dealerTotal: bjRes.dealerEval.total,
      doubled: Boolean(cur.doubled),
      autoReason,
      cardsDrawnCount: finalCursor,
      drawnPrefix,
    };

    this._saveCompletedRound({
      roundId: cur.roundId,
      game: 'blackjack',
      acct: cur.acct,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      params: { decks: bjCfg.DECKS },
      outcome,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      settledAt: now,
    });
    this.persistState();

    const result = {
      ok: true,
      status: 'settled',
      game: 'blackjack',
      sessionId: cur.sessionId,
      roundId: cur.roundId,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      payoutCap: toAmountString(capBi),
      payoutCapApplied,
      payoutCapNotice: cur.state.payoutCapNotice || null,
      netDelta: toAmountString(payout - staked),
      balance: toAmountString(settled.balance),
      outcome,
    };
    this._emitSse('game', { acct: cur.acct, platform: cur.platform, game: 'blackjack', sessionId: cur.sessionId, status: 'settled', netDelta: result.netDelta, ts: now });
    return result;
  }

  async _finishRocketLocked(cur, { crashed, cashedOutMult, autoTriggered = false, autoReason = null, now = this.now() }) {
    const staked = toBigIntStrict(cur.stakedAmount, { allowZero: false, allowNegative: false });
    const capBi = this._getPayoutCap('roket');
    const rawPayout = crashed ? 0n : multiplyBetDown(staked, cashedOutMult);
    const payout = rawPayout > capBi ? capBi : rawPayout;
    const payoutCapApplied = rawPayout > capBi;

    cur.status = 'settled';
    this.sessions.delete(cur.sessionId);

    const settled = await this._settleEscrow({
      acct: cur.acct,
      staked,
      payout,
      game: 'roket',
      roundId: cur.roundId,
      commitHash: cur.commitHash,
      now,
    });
    const outcome = {
      crashed: Boolean(crashed),
      crashPoint: cur.state.crashPoint,
      cashedOutAt: crashed ? null : Number(cashedOutMult),
      autoCashout: cur.state.autoCashout,
      autoTriggered: Boolean(autoTriggered),
      autoReason,
    };

    this._saveCompletedRound({
      roundId: cur.roundId,
      game: 'roket',
      acct: cur.acct,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      params: { autoCashout: cur.state.autoCashout },
      outcome,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      settledAt: now,
    });
    this.persistState();

    const result = {
      ok: true,
      status: 'settled',
      game: 'roket',
      sessionId: cur.sessionId,
      roundId: cur.roundId,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      payoutCap: toAmountString(capBi),
      payoutCapApplied,
      payoutCapNotice: cur.state.payoutCapNotice || null,
      netDelta: toAmountString(payout - staked),
      balance: toAmountString(settled.balance),
      outcome,
    };
    this._emitSse('game', { acct: cur.acct, platform: cur.platform, game: 'roket', sessionId: cur.sessionId, status: 'settled', netDelta: result.netDelta, ts: now });
    return result;
  }

  async _finishMinesLocked(cur, { hitMine, explodedIndex = null, multiplier = 0, clearedAll = false, autoReason = null, now = this.now() }) {
    const staked = toBigIntStrict(cur.stakedAmount, { allowZero: false, allowNegative: false });
    const capBi = this._getPayoutCap('mayin');
    const rawPayout = hitMine ? 0n : multiplyBetDown(staked, multiplier);
    const payout = rawPayout > capBi ? capBi : rawPayout;
    const payoutCapApplied = rawPayout > capBi;

    cur.status = 'settled';
    this.sessions.delete(cur.sessionId);

    const settled = await this._settleEscrow({
      acct: cur.acct,
      staked,
      payout,
      game: 'mayin',
      roundId: cur.roundId,
      commitHash: cur.commitHash,
      now,
    });
    const outcome = {
      hitMine: Boolean(hitMine),
      explodedIndex,
      clearedAll: Boolean(clearedAll),
      multiplier: hitMine ? 0 : Number(multiplier),
      revealed: [...cur.state.revealed],
      mines: [...cur.state.mines], // Tur bittiğinde tüm ızgara açıklanır
      mineCount: cur.state.mineCount,
      autoReason,
    };

    this._saveCompletedRound({
      roundId: cur.roundId,
      game: 'mayin',
      acct: cur.acct,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      params: { mineCount: cur.state.mineCount },
      outcome,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      settledAt: now,
    });
    this.persistState();

    const result = {
      ok: true,
      status: 'settled',
      game: 'mayin',
      sessionId: cur.sessionId,
      roundId: cur.roundId,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      payoutCap: toAmountString(capBi),
      payoutCapApplied,
      payoutCapNotice: cur.state.payoutCapNotice || null,
      netDelta: toAmountString(payout - staked),
      balance: toAmountString(settled.balance),
      outcome,
    };
    this._emitSse('game', { acct: cur.acct, platform: cur.platform, game: 'mayin', sessionId: cur.sessionId, status: 'settled', netDelta: result.netDelta, ts: now });
    return result;
  }

  async _finishScratchLocked(cur, { now = this.now(), autoReason = null } = {}) {
    const staked = toBigIntStrict(cur.stakedAmount, { allowZero: false, allowNegative: false });
    const capBi = this._getPayoutCap('kazikazan');
    const rawPayout = BigInt(Math.max(0, Math.floor(Number(cur.state.payout || 0))));
    const payout = rawPayout > capBi ? capBi : rawPayout;
    const payoutCapApplied = rawPayout > capBi;

    cur.state.revealedCells = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    cur.state.multRevealed = true;
    cur.status = 'settled';
    this.sessions.delete(cur.sessionId);

    const settled = await this._settleEscrow({
      acct: cur.acct,
      staked,
      payout,
      game: 'kazikazan',
      roundId: cur.roundId,
      commitHash: cur.commitHash,
      now,
    });
    const outcome = {
      price: cur.state.price,
      cells: cur.state.cells,
      winTierId: cur.state.winTierId,
      winTierMult: cur.state.winTierMult,
      multiplierExempt: Boolean(cur.state.multiplierExempt),
      multiplier: cur.state.multiplier,
      effectiveMult: cur.state.effectiveMult,
      payout: Number(payout),
      autoReason,
    };

    this._saveCompletedRound({
      roundId: cur.roundId,
      game: 'kazikazan',
      acct: cur.acct,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      params: { price: cur.state.price },
      outcome,
      betAmount: toAmountString(staked),
      winAmount: toAmountString(payout),
      settledAt: now,
    });
    this.persistState();

    const payoutStr = toAmountString(payout);
    const result = {
      ok: true,
      status: 'settled',
      game: 'kazikazan',
      sessionId: cur.sessionId,
      roundId: cur.roundId,
      nonce: cur.nonce,
      commitHash: cur.commitHash,
      serverSeed: cur.serverSeed,
      price: toAmountString(staked),
      payout: payoutStr,
      payoutCap: toAmountString(capBi),
      payoutCapApplied,
      payoutCapNotice: cur.state.payoutCapNotice || null,
      proof: { roundId: cur.roundId, nonce: cur.nonce, commitHash: cur.commitHash, serverSeed: cur.serverSeed },
      betAmount: toAmountString(staked),
      winAmount: payoutStr,
      netDelta: toAmountString(payout - staked),
      balance: toAmountString(settled.balance),
      outcome,
    };
    this._emitSse('game', { acct: cur.acct, platform: cur.platform, game: 'kazikazan', sessionId: cur.sessionId, status: 'settled', netDelta: result.netDelta, ts: now });
    return result;
  }

  // =========================================================================
  // ZAMAN AŞIMI VE YENİDEN BAŞLATMA KURTARMASI (İLKE 5)
  // =========================================================================

  async _autoResolveSession(sessionId, { now = this.now(), reason = 'timeout', alreadyLocked = false } = {}) {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.status !== 'active') return null;

    const run = async () => {
      const cur = this.sessions.get(sessionId);
      if (!cur || cur.status !== 'active') return null;

      if (cur.game === 'blackjack') {
        // Otomatik "Dur"
        return this._finishBlackjackLocked(cur, { now, autoReason: reason });
      }

      if (cur.game === 'roket') {
        // Otomatik çekme hedefi veya ödeme tavanı çarpanı patlamadan önce dolduysa onu öde
        const effAutoTarget = cur.state.effectiveAutoTarget ?? cur.state.autoCashout;
        if (effAutoTarget && cur.state.autoCashoutAt && now >= cur.state.autoCashoutAt) {
          return this._finishRocketLocked(cur, {
            crashed: false,
            cashedOutMult: effAutoTarget,
            autoTriggered: true,
            autoReason: cur.state.capAutoTriggered ? 'payout_cap_reached' : reason,
            now,
          });
        }
        const elapsedSec = Math.max(0, (now - cur.startedAt) / 1000);
        const curMult = computeRocketMultiplierAt(elapsedSec, this.config.GAMES.roket);
        if (now >= cur.state.crashAt || curMult >= cur.state.crashPoint) {
          return this._finishRocketLocked(cur, { crashed: true, cashedOutMult: null, autoReason: reason, now });
        }
        const cappedMult = Math.min(Number(cur.state.maxMult || this.config.GAMES.roket.MAX_MULT || 1000), curMult);
        return this._finishRocketLocked(cur, { crashed: false, cashedOutMult: cappedMult, autoReason: reason, now });
      }

      if (cur.game === 'mayin') {
        if (cur.state.revealed.length >= 1) {
          const mult = computeMinesMultiplier(cur.state.revealed.length, cur.state.mineCount, this.config.GAMES.mayin);
          return this._finishMinesLocked(cur, { hitMine: false, multiplier: mult, autoReason: reason, now });
        }
        // Hiç hamle yoksa bahis tam iade!
        const staked = toBigIntStrict(cur.stakedAmount, { allowZero: false, allowNegative: false });
        cur.status = 'refunded';
        this.sessions.delete(cur.sessionId);
        const bal = await this._refundEscrow({ acct: cur.acct, amount: staked, game: 'mayin', roundId: cur.roundId, now });
        this.persistState();
        this._emitSse('game', { acct: cur.acct, platform: cur.platform, game: 'mayin', sessionId: cur.sessionId, status: 'refunded', ts: now });
        return {
          ok: true,
          status: 'refunded',
          game: 'mayin',
          sessionId: cur.sessionId,
          roundId: cur.roundId,
          refundAmount: toAmountString(staked),
          balance: toAmountString(bal),
          autoReason: reason,
        };
      }

      if (cur.game === 'kazikazan') {
        // Süre dolumu veya yeniden başlatmada hepsi açılır ve ödeme yapılır (kayıp fırsatçılığı iadesi YOK!)
        return this._finishScratchLocked(cur, { now, autoReason: reason });
      }

      return null;
    };

    if (alreadyLocked) return run();
    return this.economy.store.withAccountLock(sess.acct, run);
  }

  /**
   * Süresi dolan veya bot açılışında açık kalmış tüm turları ve süresi dolmuş düelloları güvenle çözer.
   */
  async recoverOpenRounds({ now = this.now(), isBoot = false, guild = null } = {}) {
    if (this.economy.store.writeLocked) return { resolvedSessions: 0, expiredDuels: 0 };
    let resolvedSessions = 0;
    let expiredDuels = 0;

    for (const [sid, sess] of [...this.sessions.entries()]) {
      if (sess.status !== 'active') continue;
      const shouldResolve =
        isBoot ||
        now >= Number(sess.expiresAt) ||
        (sess.game === 'roket' &&
          ((sess.state.autoCashoutAt && now >= sess.state.autoCashoutAt) || now >= sess.state.crashAt));
      if (shouldResolve) {
        const res = await this._autoResolveSession(sid, { now, reason: isBoot ? 'restart_recovery' : 'timeout' });
        if (res) resolvedSessions += 1;
      }
    }

    for (const [did, duel] of [...this.duels.entries()]) {
      if (duel.status === 'pending' && now >= Number(duel.expiresAt)) {
        const expRes = await this._cancelOrExpireDuelLocked(did, {
          nextStatus: 'expired',
          now,
          guild: guild || this._guild,
        });
        if (expRes?.ok) expiredDuels += 1;
      }
    }

    return { resolvedSessions, expiredDuels };
  }

  // =========================================================================
  // 6B. GÜNLÜK BEDAVA TAÇ ÇARKI (faucet.wheel — bahissiz, iflasta bile çalışır!)
  // =========================================================================

  async spinFreeWheel({ acct, member = null, guild = null, idempotencyKey = null, now = this.now() }) {
    this.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }
    if (!this.config.GAMES.cark?.FREE_DAILY_SPIN) {
      return { ok: false, code: 'GAME_DISABLED', error: 'Günlük bedava çark şu an kapalıdır.' };
    }
    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const elig = await this.economy.checkEligibility(acct, { member, guild });
    if (!elig.eligible) {
      return { ok: false, code: elig.code, error: 'Hesap uygun değil.', reason: elig.reason };
    }

    return this.economy.store.withAccountLock(elig.parsed.acct, async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const { account } = await this.economy._ensureAccountLocked(elig.parsed, { member: elig.member, now });
      if (account.status === 'frozen') {
        return { ok: false, code: 'ACCOUNT_FROZEN', error: 'Hesabın dondurulmuş durumda.' };
      }

      const today = getIstanbulDay(now, this.economy.config.TIMEZONE);
      const nextDailyAt = getNextIstanbulMidnightMs(now, this.economy.config.TIMEZONE);
      if (this.freeWheelDays.get(elig.parsed.acct) === today) {
        return {
          ok: false,
          code: 'COOLDOWN',
          error: 'Bugünkü bedava çark hakkını zaten kullandın.',
          nextDailyAt,
        };
      }

      const roundId = generateRoundId('fwl');
      const nonce = this._nextNonce(elig.parsed.acct);
      const { serverSeed, commitHash } = generateServerSeedCommit();
      const outcome = deriveFreeWheelSpin({
        serverSeed,
        acct: elig.parsed.acct,
        nonce,
        segments: this.config.GAMES.cark.FREE_SEGMENTS,
        layout: this.config.GAMES.cark.FREE_LAYOUT,
        layoutVersion: this.config.GAMES.cark.FREE_LAYOUT_VERSION,
      });
      const reward = BigInt(outcome.amount);

      const capCheck = this.economy._checkFaucetDailyCap(reward, now);
      if (!capCheck.ok) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'FAUCET_DAILY_CAP',
          error: 'Günlük toplam ödül dağıtım sınırı doldu. Yarın tekrar dene.',
        };
      }

      await this.economy.store.appendLedger({
        ts: now,
        type: 'faucet.wheel',
        from: this.economy.config.SYSTEM_ACCOUNTS.MINT,
        to: elig.parsed.acct,
        amount: reward,
        idempotencyKey,
        meta: { game: 'cark_bedava', roundId, commitHash, day: today },
      });

      this.freeWheelDays.set(elig.parsed.acct, today);
      this.economy.store.markDirty();
      this._emitWallet(elig.parsed.acct, now);

      this._saveCompletedRound({
        roundId,
        game: 'cark_bedava',
        acct: elig.parsed.acct,
        nonce,
        commitHash,
        serverSeed,
        params: { day: today, layoutVersion: outcome.layoutVersion },
        outcome,
        betAmount: '0',
        winAmount: toAmountString(reward),
        settledAt: now,
      });
      this.persistState();

      const payoutStr = toAmountString(reward);
      const result = {
        ok: true,
        status: 'settled',
        game: 'cark_bedava',
        roundId,
        nonce,
        commitHash,
        serverSeed,
        amount: payoutStr,
        payout: payoutStr,
        sliceIndex: outcome.sliceIndex,
        sliceCount: outcome.sliceCount,
        layoutVersion: outcome.layoutVersion,
        proof: { roundId, nonce, commitHash, serverSeed, sliceIndex: outcome.sliceIndex },
        outcome,
        balance: toAmountString(account.balance),
        nextDailyAt,
        day: today,
      };
      if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
      return result;
    });
  }

  // =========================================================================
  // 7. HAFTALIK PİYANGO (PAZAR 21:00 TR, ROLLOVER, %60/%20/%5 + %15 KASA)
  // =========================================================================

  _startNewLotteryCycle(now, rolloverPoolPi = 0n, carryTickets = []) {
    const cfg = this.config.GAMES.piyango;
    const { serverSeed, commitHash } = generateServerSeedCommit();
    const prevHistory = this.lottery?.history || [];
    const prevRecords = this.lottery?.drawRecords || [];
    const maxCarryNo = carryTickets.reduce((m, t) => Math.max(m, Number(t?.seqNo) || 0), 0);
    this.lottery = {
      drawId: generateRoundId('lot'),
      weekKey: getIstanbulWeekKey(now, this.economy.config.TIMEZONE),
      serverSeed,
      commitHash,
      tickets: [...carryTickets],
      nextTicketNo: maxCarryNo + 1,
      rolloverPoolPi: toAmountString(rolloverPoolPi),
      nextDrawAt: computeNextLotteryDrawMs(now, cfg, this.economy.config.TIMEZONE),
      history: prevHistory.slice(0, 12),
      drawRecords: prevRecords.slice(0, 16),
    };
  }

  getLotteryState({ acct = null, now = this.now() } = {}) {
    this.init();
    const cfg = this.config.GAMES.piyango;
    const ticketPrice = BigInt(cfg.TICKET);
    const totalTickets = this.lottery.tickets.length;
    const participants = new Set(this.lottery.tickets.map((t) => t.acct)).size;
    const ticketPool = BigInt(totalTickets) * ticketPrice;
    const rollover = toBigIntStrict(this.lottery.rolloverPoolPi || '0', { allowZero: true, allowNegative: false });
    const totalPool = ticketPool + rollover;
    const myTicketsList = acct ? this.lottery.tickets.filter((t) => t.acct === acct) : [];
    const userTickets = myTicketsList.length;
    const chancePct = totalTickets > 0 ? Number(((userTickets / totalTickets) * 100).toFixed(2)) : 0;

    return {
      ok: true,
      drawId: this.lottery.drawId,
      week: this.lottery.weekKey,
      commitHash: this.lottery.commitHash,
      ticketPrice: toAmountString(ticketPrice),
      maxTicketsPerUserWeek: cfg.MAX_TICKETS_PER_USER_WEEK,
      minTicketsForDraw: cfg.MIN_TICKETS_FOR_DRAW,
      participants,
      totalTickets,
      totalPool: toAmountString(totalPool),
      payoutMode: 'auto',
      prizesPreview: {
        first: toAmountString((totalPool * BigInt(cfg.PRIZE_SHARES_PCT[0])) / 100n),
        second: toAmountString((totalPool * BigInt(cfg.PRIZE_SHARES_PCT[1])) / 100n),
        third: toAmountString((totalPool * BigInt(cfg.PRIZE_SHARES_PCT[2])) / 100n),
      },
      userTickets,
      myTickets: myTicketsList.map((t) => ({ no: t.no })),
      remainingUserQuota: Math.max(0, cfg.MAX_TICKETS_PER_USER_WEEK - userTickets),
      userChancePct: chancePct,
      nextDrawAt: this.lottery.nextDrawAt,
      drawSchedule: cfg.DRAW_LABEL,
      lastWinners: this.lottery.history.slice(0, 5),
      now,
    };
  }

  /**
   * Kişisel piyango durumu ve son 8 haftanın çekiliş sonuçları (GET /api/economy/lottery/me).
   */
  getLotteryMe({ acct, now = this.now() } = {}) {
    this.init();
    const parsed = parseAcct(acct);
    if (!parsed) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    }
    const weekTickets = this.lottery.tickets
      .filter((t) => t.acct === parsed.acct)
      .map((t) => ({ no: t.no, ts: t.ts }));

    const pastDraws = [];
    for (const rec of this.lottery.drawRecords || []) {
      const mine = rec?.participantsByAcct?.[parsed.acct];
      if (!mine) continue;
      pastDraws.push({
        weekId: rec.weekId,
        drawId: rec.drawId,
        drawnAt: rec.drawnAt,
        result: mine.result, // 'won' | 'lost' | 'rollover'
        prize: mine.prize || '0',
        place: mine.place ?? null,
        myTicketNos: Array.isArray(mine.ticketNos) ? [...mine.ticketNos] : [],
      });
      if (pastDraws.length >= 8) break;
    }

    return {
      ok: true,
      week: this.lottery.weekKey,
      drawId: this.lottery.drawId,
      drawAt: this.lottery.nextDrawAt,
      payoutMode: 'auto',
      weekTickets,
      pastDraws,
      now,
    };
  }

  async buyLotteryTickets({ acct, count, member = null, guild = null, idempotencyKey = null, now = this.now() }) {
    this.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }
    const cfg = this.config.GAMES.piyango;
    if (!cfg.enabled) return { ok: false, code: 'GAME_DISABLED', error: 'Piyango şu an kapalıdır.' };

    const qty = Math.floor(Number(count));
    if (!Number.isInteger(qty) || qty < 1 || qty > cfg.MAX_TICKETS_PER_USER_WEEK) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        error: `Tek seferde 1 ile ${cfg.MAX_TICKETS_PER_USER_WEEK} arası bilet alabilirsin.`,
      };
    }

    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const parsedAcct = parseAcct(acct);
    if (!parsedAcct) return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };

    return this.economy.store.withAccountLock(parsedAcct.acct, async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const ticketPrice = BigInt(cfg.TICKET);
      const cost = BigInt(qty) * ticketPrice;
      const gate = await this._canPlayGamesLocked(parsedAcct.acct, {
        member,
        guild,
        betAmount: cost,
        minBet: ticketPrice,
        now,
      });
      if (!gate.ok) {
        if (gate.reason === 'BANKRUPT') {
          return {
            ok: false,
            code: 'BANKRUPT',
            minBet: toAmountString(ticketPrice),
            balance: toAmountString(gate.balance ?? 0n),
            error: formatBankruptMessage(ticketPrice, 'tr'),
            errorEn: formatBankruptMessage(ticketPrice, 'en'),
            detail: gate,
          };
        }
        if (gate.reason === 'SELF_LIMIT_REACHED') {
          return {
            ok: false,
            code: 'SELF_LIMIT_REACHED',
            error: 'Kendi koyduğun günlük kayıp limitin doldu.',
            detail: gate,
          };
        }
        if (gate.reason === 'INSUFFICIENT_FUNDS') {
          return {
            ok: false,
            code: 'INSUFFICIENT_FUNDS',
            error: 'Bilet almak için cüzdan bakiyen yetersiz.',
            balance: toAmountString(gate.balance ?? 0n),
            required: toAmountString(cost),
          };
        }
        return {
          ok: false,
          code: gate.reason,
          error: 'Piyango bileti şu an alınamıyor.',
          detail: gate,
        };
      }

      const acc = this.economy.store.getAccount(parsedAcct.acct);
      if (!acc || acc.balance < cost) {
        return { ok: false, code: 'INSUFFICIENT_FUNDS', error: 'Bilet almak için cüzdan bakiyen yetersiz.' };
      }

      const existingUserTickets = this.lottery.tickets.filter((t) => t.acct === parsedAcct.acct).length;
      if (existingUserTickets + qty > cfg.MAX_TICKETS_PER_USER_WEEK) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          error: `Haftada en fazla ${cfg.MAX_TICKETS_PER_USER_WEEK} piyango bileti alabilirsin (mevcut: ${existingUserTickets}).`,
          userTickets: existingUserTickets,
        };
      }

      // Bilet tutarı escrow'a gider (game.bet -> günlük kayıp limitine otomatik sayılır!)
      await this._escrowBet({
        acct: parsedAcct.acct,
        amount: cost,
        game: 'piyango',
        roundId: this.lottery.drawId,
        commitHash: this.lottery.commitHash,
        idempotencyKey,
        now,
      });

      const boughtTickets = [];
      let nextNo = Math.max(this.lottery.tickets.length + 1, Number(this.lottery.nextTicketNo) || 1);
      for (let i = 0; i < qty; i += 1) {
        const ticket = {
          no: formatLotteryTicketNo(nextNo),
          seqNo: nextNo,
          acct: parsedAcct.acct,
          ts: now,
        };
        nextNo += 1;
        this.lottery.tickets.push(ticket);
        boughtTickets.push({ no: ticket.no });
      }
      this.lottery.nextTicketNo = nextNo;

      this.economy.store.markDirty();
      this.persistState();
      this._emitWallet(parsedAcct.acct, now);

      const stateAfter = this.getLotteryState({ acct: parsedAcct.acct, now });
      this._emitSse('lottery', {
        kind: 'ticket_purchase',
        drawId: stateAfter.drawId,
        participants: stateAfter.participants,
        totalTickets: stateAfter.totalTickets,
        totalPool: stateAfter.totalPool,
        ts: now,
      });

      const result = {
        ok: true,
        drawId: this.lottery.drawId,
        tickets: boughtTickets,
        totalMine: stateAfter.userTickets,
        week: this.lottery.weekKey,
        drawAt: stateAfter.nextDrawAt,
        poolNow: stateAfter.totalPool,
        participants: stateAfter.participants,
        totalTickets: stateAfter.totalTickets,
        minTicketsForDraw: cfg.MIN_TICKETS_FOR_DRAW,
        payoutMode: 'auto',
        boughtCount: qty,
        cost: toAmountString(cost),
        balance: toAmountString(acc.balance),
        lottery: stateAfter,
      };
      if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
      return result;
    });
  }

  async checkScheduledLotteryDraw({ now = this.now(), guild = this._guild } = {}) {
    if (!this.lottery || now < Number(this.lottery.nextDrawAt)) return null;
    return this.runLotteryDraw({ now, guild, force: false });
  }

  /**
   * Haftalık Piyango çekilişini gerçekleştirir (bilet < MIN_TICKETS_FOR_DRAW ise rollover yapar).
   */
  async runLotteryDraw({ now = this.now(), guild = this._guild, force = false } = {}) {
    this.init();
    if (this.economy.store.writeLocked) return { ok: false, code: 'ECONOMY_WRITE_LOCKED' };
    if (!force && now < Number(this.lottery.nextDrawAt)) {
      return { ok: false, code: 'NOT_DUE', nextDrawAt: this.lottery.nextDrawAt };
    }

    const cfg = this.config.GAMES.piyango;
    const totalTickets = this.lottery.tickets.length;

    // Bilet sayısı MIN_TICKETS_FOR_DRAW (3) altındaysa devret (rollover; biletler ve numaralar korunur)
    if (totalTickets < cfg.MIN_TICKETS_FOR_DRAW) {
      const prevDrawId = this.lottery.drawId;
      const prevWeek = this.lottery.weekKey;
      const participantsMap = {};
      for (const t of this.lottery.tickets) {
        if (!participantsMap[t.acct]) {
          participantsMap[t.acct] = { ticketNos: [], result: 'rollover', prize: '0', place: null };
        }
        participantsMap[t.acct].ticketNos.push(t.no);
      }

      if (!Array.isArray(this.lottery.drawRecords)) this.lottery.drawRecords = [];
      if (Object.keys(participantsMap).length > 0) {
        this.lottery.drawRecords.unshift({
          weekId: prevWeek,
          drawId: prevDrawId,
          drawnAt: now,
          rollover: true,
          participantsByAcct: participantsMap,
        });
        this.lottery.drawRecords = this.lottery.drawRecords.slice(0, 16);
      }

      this.lottery.nextDrawAt = computeNextLotteryDrawMs(now + 60_000, cfg, this.economy.config.TIMEZONE);
      this.persistState();

      this._emitSse('lottery', {
        kind: 'rollover',
        drawId: prevDrawId,
        week: prevWeek,
        totalTickets,
        nextDrawAt: this.lottery.nextDrawAt,
        payoutMode: 'auto',
        ts: now,
      });
      for (const [pAcct, info] of Object.entries(participantsMap)) {
        this._emitSse('lottery.result', {
          acct: pAcct,
          weekId: prevWeek,
          drawId: prevDrawId,
          result: 'rollover',
          prize: '0',
          place: null,
          tickets: info.ticketNos,
          nextDrawAt: this.lottery.nextDrawAt,
          payoutMode: 'auto',
          ts: now,
        });
      }
      await this._announceInCommandChannel(
        guild,
        `🎟️ **Haftalık Piyango Devretti (Rollover):** Yeterli bilet (${totalTickets}/${cfg.MIN_TICKETS_FOR_DRAW}) toplanmadığı için tüm biletler ve havuz gelecek haftaya devretti.\n*${this.config.DISCLAIMERS.TR}*`
      );
      return { ok: true, rollover: true, totalTickets, nextDrawAt: this.lottery.nextDrawAt, payoutMode: 'auto' };
    }

    // Çekiliş: 3 benzersiz bilet HMAC akışından seçilir
    const drawId = this.lottery.drawId;
    const weekId = this.lottery.weekKey;
    const serverSeed = this.lottery.serverSeed;
    const commitHash = this.lottery.commitHash;
    const tickets = [...this.lottery.tickets];
    const pool = BigInt(tickets.length) * BigInt(cfg.TICKET) + toBigIntStrict(this.lottery.rolloverPoolPi || '0', { allowZero: true, allowNegative: false });

    const winningIndices = deriveLotteryWinners({ serverSeed, drawId, totalTickets: tickets.length });
    const shares = cfg.PRIZE_SHARES_PCT || [60, 20, 5];
    const sys = this.economy.config.SYSTEM_ACCOUNTS;

    const prizeAmounts = shares.map((pct) => (pool * BigInt(pct)) / 100n);
    const totalPaid = prizeAmounts.reduce((a, b) => a + b, 0n);
    const houseSink = pool - totalPaid;

    const uniqueWinnerAccts = [...new Set(winningIndices.map((idx) => tickets[idx].acct))];
    const winnersSummary = [];
    const winnerAggByAcct = new Map(); // acct -> { prize: BigInt, bestPlace: number, winningNos: [] }

    await this.economy.store.withAccountLock(uniqueWinnerAccts, async () => {
      const batch = [];
      for (let rank = 0; rank < winningIndices.length; rank += 1) {
        const ticket = tickets[winningIndices[rank]];
        const prize = prizeAmounts[rank];
        const acc = this.economy.store.getAccount(ticket.acct);
        const hidden = Boolean(acc?.privacyHidden);
        const displayLabel = hidden ? 'Anonim' : await this._resolvePublicDisplayName(ticket.acct, guild);

        winnersSummary.push({
          rank: rank + 1,
          acct: hidden ? 'anonymous' : ticket.acct,
          label: displayLabel,
          ticketNo: ticket.no,
          ticketIndex: winningIndices[rank],
          prize: toAmountString(prize),
        });

        const agg = winnerAggByAcct.get(ticket.acct) || { prize: 0n, bestPlace: rank + 1, winningNos: [] };
        agg.prize += prize;
        agg.bestPlace = Math.min(agg.bestPlace, rank + 1);
        agg.winningNos.push(ticket.no);
        winnerAggByAcct.set(ticket.acct, agg);

        if (prize > 0n) {
          batch.push({
            ts: now,
            type: 'game.win',
            from: sys.ESCROW,
            to: ticket.acct,
            amount: prize,
            meta: { game: 'piyango', roundId: drawId, commitHash },
          });
        }
      }

      if (houseSink > 0n) {
        batch.push({
          ts: now,
          type: 'fee.lottery',
          from: sys.ESCROW,
          to: sys.TREASURY,
          amount: houseSink,
          meta: { game: 'piyango', roundId: drawId },
        });
      }

      await this.economy.store.appendLedger(batch);
      this._recordGameStats('piyango', pool, totalPaid, now);
      this.economy.store.markDirty();
      for (const wAcct of uniqueWinnerAccts) {
        this._emitWallet(wAcct, now);
      }
    });

    // Tüm katılımcılar için kişisel çekiliş kaydı oluştur (son 8 hafta /lottery/me için)
    const ticketsByAcct = new Map();
    for (const t of tickets) {
      if (!ticketsByAcct.has(t.acct)) ticketsByAcct.set(t.acct, []);
      ticketsByAcct.get(t.acct).push(t.no);
    }
    const participantsByAcct = {};
    for (const [pAcct, myNos] of ticketsByAcct.entries()) {
      const winInfo = winnerAggByAcct.get(pAcct);
      if (winInfo) {
        participantsByAcct[pAcct] = {
          ticketNos: myNos,
          result: 'won',
          prize: toAmountString(winInfo.prize),
          place: winInfo.bestPlace,
          winningNos: winInfo.winningNos,
        };
      } else {
        participantsByAcct[pAcct] = {
          ticketNos: myNos,
          result: 'lost',
          prize: '0',
          place: null,
          winningNos: [],
        };
      }
    }

    // Kanıt kaydı + geçmişe ekle + yeni hafta başlat
    const drawSummary = {
      drawId,
      weekId,
      drawnAt: now,
      participants: ticketsByAcct.size,
      totalTickets: tickets.length,
      pool: toAmountString(pool),
      houseSink: toAmountString(houseSink),
      payoutMode: 'auto',
      commitHash,
      winners: winnersSummary,
    };

    this._saveCompletedRound({
      roundId: drawId,
      game: 'piyango',
      acct: 'lottery',
      nonce: drawId,
      commitHash,
      serverSeed,
      params: { totalTickets: tickets.length },
      outcome: { winningIndices, winners: winnersSummary },
      betAmount: toAmountString(pool),
      winAmount: toAmountString(totalPaid),
      settledAt: now,
    });

    if (!Array.isArray(this.lottery.drawRecords)) this.lottery.drawRecords = [];
    this.lottery.drawRecords.unshift({
      weekId,
      drawId,
      drawnAt: now,
      rollover: false,
      participantsByAcct,
    });
    this.lottery.history.unshift(drawSummary);
    this._startNewLotteryCycle(now + 60_000, 0n, []);
    this.persistState();

    this._emitSse('lottery', {
      kind: 'draw_completed',
      ...drawSummary,
      nextDrawAt: this.lottery.nextDrawAt,
      ts: now,
    });

    // Her katılımcıya hesap etiketli kişisel SSE olayı ("lottery.result")
    for (const [pAcct, info] of Object.entries(participantsByAcct)) {
      this._emitSse('lottery.result', {
        acct: pAcct,
        weekId,
        drawId,
        result: info.result, // 'won' | 'lost'
        prize: info.prize,
        place: info.place,
        tickets: info.result === 'won' ? info.winningNos : info.ticketNos,
        myTicketNos: info.ticketNos,
        payoutMode: 'auto',
        ts: now,
      });
    }

    const winnerLines = winnersSummary.map(
      (w) => `• **${w.rank}.** ${w.label} (${w.ticketNo}) — \`${formatPi(w.prize, 'tr')}\``
    );
    await this._announceInCommandChannel(
      guild,
      [
        `🎟️ **Haftalık Piyango Sonuçları!** (Havuz: \`${formatPi(pool, 'tr')}\`, Bilet: \`${tickets.length}\`, Katılımcı: \`${ticketsByAcct.size}\`)`,
        ...winnerLines,
        `💳 Ödüller kazananların cüzdanına otomatik yatırıldı.`,
        `🔍 Doğrulama: \`/sans dogrula ${drawId}\``,
        `*${this.config.DISCLAIMERS.TR}*`,
      ].join('\n')
    );

    return { ok: true, rollover: false, ...drawSummary };
  }

  // =========================================================================
  // 8. DÜELLO (İKİ PLATFORMDAN KABUL, TEK SEFER KİLİT, %5 KOMİSYON, ANTİ-SUİSTİMAL)
  // =========================================================================

  _ensureDuelDaily(now) {
    const today = getIstanbulDay(now, this.economy.config.TIMEZONE);
    if (this.duelDaily.day !== today) {
      this.duelDaily = { day: today, userCounts: {}, pairNet: {}, pairCounts: {} };
    }
  }

  listDuels({ acct = null, scope = null, guild = null, now = this.now() } = {}) {
    this.init();
    const targetGuild = guild || this._guild;
    const onlyPending = String(scope || '').trim().toLowerCase() === 'pending';
    const out = [];
    for (const d of this.duels.values()) {
      if (acct && d.challengerAcct !== acct && d.opponentAcct !== acct) continue;
      const expired = d.status === 'pending' && now >= Number(d.expiresAt);
      const effectiveStatus = expired ? 'expired' : d.status;
      if (onlyPending && effectiveStatus !== 'pending') continue;
      out.push({
        duelId: d.duelId,
        challengerAcct: d.challengerAcct,
        challengerName: d.challengerName || this.economy.resolveDisplayNameSync(d.challengerAcct, targetGuild),
        opponentAcct: d.opponentAcct,
        opponentName: d.opponentName || this.economy.resolveDisplayNameSync(d.opponentAcct, targetGuild),
        role: acct ? (d.opponentAcct === acct ? 'incoming' : 'outgoing') : null,
        betAmount: d.betAmount,
        feePct: d.feePct,
        status: effectiveStatus,
        commitHash: d.commitHash,
        createdAt: d.createdAt,
        expiresAt: d.expiresAt,
        winnerAcct: d.winnerAcct || null,
        payoutAmount: d.payoutAmount || null,
        feeAmount: d.feeAmount || null,
        resolvedAt: d.resolvedAt || null,
      });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
  }

  /**
   * /sans duello ile gönderilen Discord teklif mesajını düelloya bağlar (siteden kabul/ret/süre dolumunda güncellenir).
   */
  attachDuelDiscordMessage(duelId, channelId, messageId) {
    const duel = this.duels.get(String(duelId || '').trim());
    if (!duel || !channelId || !messageId) return false;
    duel.noticeMessage = { channelId: String(channelId), messageId: String(messageId) };
    this.persistState();
    return true;
  }

  /**
   * Alıcı Discord üyesiyse bot komut kanalına (NOTICE_CHANNEL_ID) yalnızca alıcıyı etiketleyen
   * düğmeli düello teklif kartı gönderir. Alıcı Google üyesiyse Discord'a HİÇBİR ŞEY yazılmaz!
   */
  async _postDuelNoticeToDiscord(duel, guild = this._guild) {
    const oppParsed = parseAcct(duel.opponentAcct);
    if (!oppParsed || oppParsed.kind !== 'discord') return null;

    const targetGuild = guild || this._guild;
    const chId = this.economy.config.NOTICE_CHANNEL_ID || this.economy.config.COMMAND_CHANNEL_IDS?.[0];
    if (!targetGuild || !chId) return null;

    let ch = targetGuild.channels?.cache?.get?.(String(chId)) || null;
    if (!ch && typeof targetGuild.channels?.fetch === 'function') {
      ch = await targetGuild.channels.fetch(String(chId)).catch(() => null);
    }
    if (!ch || typeof ch.send !== 'function') return null;

    const expUnix = Math.floor(Number(duel.expiresAt) / 1000);
    const safeChallenger = escapeEmbedText(duel.challengerName || 'Üye', 40);
    const betStr = formatPi(duel.betAmount, 'tr');

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`gam_du:${duel.duelId}:accept`)
        .setLabel('✅ Kabul Et')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`gam_du:${duel.duelId}:decline`)
        .setLabel('✖️ Reddet')
        .setStyle(ButtonStyle.Danger)
    );

    const embed = new EmbedBuilder()
      .setTitle('⚔️ Pi_COİN Düello Teklifi!')
      .setColor(0xf59e0b)
      .setDescription(
        [
          `⚔️ **${safeChallenger}** sana \`${betStr}\` düello teklif etti. Süre: <t:${expUnix}:R>`,
          `• %50/%50 güvenli rastgele çekiliş • Havuz komisyonu: \`%${duel.feePct}\``,
          `🔐 \`${duel.duelId}\` • SHA-256: \`${duel.commitHash.slice(0, 16)}…\``,
        ].join('\n')
      )
      .setFooter({ text: this.config.DISCLAIMERS.TR });

    try {
      const msg = await ch.send({
        content: `<@${oppParsed.id}> ⚔️ **${safeChallenger}** sana \`${betStr}\` düello teklif etti. Süre: <t:${expUnix}:R>`,
        embeds: [embed],
        components: [row],
        // YALNIZCA alıcıyı etiketle
        allowedMentions: { users: [oppParsed.id] },
      });
      if (msg?.id) {
        duel.noticeMessage = { channelId: String(msg.channelId || chId), messageId: String(msg.id) };
        this.persistState();
      }
      return msg;
    } catch {
      return null;
    }
  }

  /**
   * Düello sonuçlandığında, reddedildiğinde, iptal edildiğinde veya süresi dolduğunda
   * bağlı Discord teklif mesajını günceller ve butonları kaldırır (components: []).
   */
  async _updateDuelDiscordNotice(duel, guild = this._guild) {
    if (!duel?.noticeMessage?.channelId || !duel?.noticeMessage?.messageId) return false;
    const targetGuild = guild || this._guild;
    if (!targetGuild) return false;

    const chId = duel.noticeMessage.channelId;
    const msgId = duel.noticeMessage.messageId;
    let ch = targetGuild.channels?.cache?.get?.(String(chId)) || null;
    if (!ch && typeof targetGuild.channels?.fetch === 'function') {
      ch = await targetGuild.channels.fetch(String(chId)).catch(() => null);
    }
    if (!ch?.messages) return false;

    let msg = ch.messages.cache?.get?.(String(msgId)) || null;
    if (!msg && typeof ch.messages.fetch === 'function') {
      msg = await ch.messages.fetch(String(msgId)).catch(() => null);
    }
    if (!msg || typeof msg.edit !== 'function') return false;

    let embed;
    if (duel.status === 'settled') {
      const winnerLabel = duel.winnerAcct?.startsWith('d:')
        ? `<@${duel.winnerAcct.slice(2)}>`
        : escapeEmbedText(
            duel.winnerAcct === duel.challengerAcct ? duel.challengerName : duel.opponentName,
            40
          );
      embed = new EmbedBuilder()
        .setTitle('⚔️ Düello Sonuçlandı!')
        .setColor(0x22c55e)
        .setDescription(
          [
            `🏆 **Kazanan:** ${winnerLabel}`,
            `• **Ödeme:** \`+${formatPi(duel.payoutAmount || '0', 'tr')}\` (Komisyon: \`${formatPi(duel.feeAmount || '0', 'tr')}\`)`,
            `🔍 \`/sans dogrula ${duel.duelId}\` • SHA-256: \`${duel.commitHash.slice(0, 14)}…\``,
          ].join('\n')
        )
        .setFooter({ text: this.config.DISCLAIMERS.TR });
    } else {
      const statusText =
        duel.status === 'declined'
          ? '❌ Düello Reddedildi (Bahis İade Edildi)'
          : duel.status === 'cancelled'
            ? '🚫 Düello İptal Edildi (Bahis İade Edildi)'
            : '⌛ Düello Süresi Doldu (Bahis İade Edildi)';
      embed = new EmbedBuilder()
        .setTitle(`⚔️ ${statusText}`)
        .setColor(0xf59e0b)
        .setDescription(`• \`${formatPi(duel.betAmount, 'tr')}\` meydan okuyana iade edildi.`)
        .setFooter({ text: this.config.DISCLAIMERS.TR });
    }

    try {
      await msg.edit({ content: '', embeds: [embed], components: [], allowedMentions: { parse: [] } });
      return true;
    } catch {
      return false;
    }
  }

  async createDuel({
    challengerAcct,
    opponentAcct,
    bet: rawBet,
    platform = 'discord',
    challengerMember = null,
    opponentMember = null,
    guild = null,
    idempotencyKey = null,
    now = this.now(),
  }) {
    this.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }
    const cfg = this.config.GAMES.duello;
    if (!cfg.enabled) return { ok: false, code: 'GAME_DISABLED', error: 'Düello şu an kapalıdır.' };

    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const pA = parseAcct(challengerAcct);
    const pB = parseAcct(opponentAcct);
    if (!pA || !pB) return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz hesap kimliği.' };
    if (pA.acct === pB.acct) return { ok: false, code: 'VALIDATION_ERROR', error: 'Kendine düello teklif edemezsin.' };

    return this.economy.store.withAccountLock([pA.acct, pB.acct], async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      this._ensureDuelDaily(now);

      // Meydan okuyan (A) ön kontrolü
      const preA = await this._preflightBet({
        acct: pA.acct,
        gameId: 'duello',
        rawBet,
        platform,
        member: challengerMember,
        guild,
        now,
      });
      if (!preA.ok) return preA;
      const bet = preA.bet;

      // Rakip (B) uygunluk ve bakiye ön kontrolü
      const duelMinBet = BigInt(cfg.MIN_BET ?? this.config.GENERAL.MIN_BET ?? 10);
      const gateB = await this._canPlayGamesLocked(pB.acct, {
        member: opponentMember,
        guild,
        betAmount: bet,
        minBet: duelMinBet,
        now,
      });
      if (!gateB.ok) {
        if (gateB.reason === 'INSUFFICIENT_FUNDS' || gateB.reason === 'BANKRUPT') {
          return {
            ok: false,
            code: 'OPPONENT_INSUFFICIENT_FUNDS',
            error: 'Rakibin cüzdan bakiyesi bu düello bahsi için yetersiz.',
          };
        }
        return {
          ok: false,
          code: gateB.reason,
          error: 'Rakip hesap şu an düello için uygun değil.',
          detail: gateB,
        };
      }
      const accB = this.economy.store.getAccount(pB.acct);
      if (!accB || accB.balance < bet) {
        return { ok: false, code: 'OPPONENT_INSUFFICIENT_FUNDS', error: 'Rakibin cüzdan bakiyesi bu düello bahsi için yetersiz.' };
      }

      // Günlük düello ve çift net sınırı kontrolü (hesap sızdırma / hile koruması)
      const cntA = this.duelDaily.userCounts[pA.acct] || 0;
      const cntB = this.duelDaily.userCounts[pB.acct] || 0;
      if (cntA >= cfg.DAILY_CAP_PER_USER) {
        return { ok: false, code: 'LIMIT_REACHED', error: `Günde en fazla ${cfg.DAILY_CAP_PER_USER} düello yapabilirsin.` };
      }
      if (cntB >= cfg.DAILY_CAP_PER_USER) {
        return { ok: false, code: 'LIMIT_REACHED', error: 'Rakibin günlük düello sınırına ulaşmış.' };
      }

      const pk = makePairKey(pA.acct, pB.acct);
      const curPairNet = this.duelDaily.pairNet[pk] || 0n;
      const pairCap = BigInt(cfg.PAIR_DAILY_NET_CAP || 100_000);
      if (absBigInt(curPairNet) + bet > pairCap) {
        return {
          ok: false,
          code: 'LIMIT_REACHED',
          reason: 'PAIR_DAILY_NET_CAP',
          error: `Bu kişiyle günlük net düello sınırı (${pairCap} Pi) doldu.`,
        };
      }

      const duelCapInfo = computePayoutCapInfo({
        bet,
        maxGameMult: (2 * (100 - Number(cfg.FEE_PCT || 5))) / 100,
        payoutCap: this._getPayoutCap('duello'),
      });

      const duelId = generateRoundId('dul');
      const { serverSeed, commitHash } = generateServerSeedCommit();

      // A'nın bahsi teklif anında escrow'a çekilir (10 dk içinde kabul edilmezse iade edilir)
      await this._escrowBet({
        acct: pA.acct,
        amount: bet,
        game: 'duello',
        roundId: duelId,
        commitHash,
        idempotencyKey,
        now,
      });
      this.lastPlayAt.set(pA.acct, now);

      const ttlMs = Number(cfg.OFFER_TTL_MIN || 10) * 60 * 1000;
      const challengerName = await this._resolvePublicDisplayName(pA.acct, guild || this._guild);
      const opponentName = await this._resolvePublicDisplayName(pB.acct, guild || this._guild);
      const duel = {
        duelId,
        challengerAcct: pA.acct,
        challengerName,
        opponentAcct: pB.acct,
        opponentName,
        betAmount: toAmountString(bet),
        feePct: cfg.FEE_PCT,
        platform,
        status: 'pending',
        serverSeed,
        commitHash,
        createdAt: now,
        expiresAt: now + ttlMs,
        noticeMessage: null,
        winnerAcct: null,
        payoutAmount: null,
        feeAmount: null,
        resolvedAt: null,
      };
      this.duels.set(duelId, duel);
      this.persistState();
      this._emitWallet(pA.acct, now);

      const publicDuel = {
        duelId,
        challengerAcct: pA.acct,
        challengerName,
        opponentAcct: pB.acct,
        opponentName,
        betAmount: duel.betAmount,
        feePct: duel.feePct,
        status: 'pending',
        commitHash,
        createdAt: duel.createdAt,
        expiresAt: duel.expiresAt,
      };
      this._emitSse('duel', { kind: 'offer', acct: pB.acct, challengerAcct: pA.acct, opponentAcct: pB.acct, duel: publicDuel, ts: now });
      this._emitSse('duel.offer', {
        acct: pB.acct,
        duelId,
        challengerAcct: pA.acct,
        challengerName,
        opponentAcct: pB.acct,
        opponentName,
        betAmount: duel.betAmount,
        feePct: duel.feePct,
        expiresAt: duel.expiresAt,
        commitHash,
        platform,
        ts: now,
      });

      // Siteden gelen teklifte alıcı Discord üyesiyse komut kanalına etiketli + düğmeli mesaj at!
      // Alıcı Google üyesiyse Discord'a HİÇBİR ŞEY yazılmaz!
      if (platform !== 'discord' && pB.kind === 'discord') {
        await this._postDuelNoticeToDiscord(duel, guild || this._guild);
      }

      const accA = this.economy.store.getAccount(pA.acct);
      const result = {
        ok: true,
        duel: publicDuel,
        payoutCap: duelCapInfo.payoutCapStr,
        payoutCapNotice: duelCapInfo.notice,
        balance: toAmountString(accA ? accA.balance : 0n),
      };
      if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
      return result;
    });
  }

  async respondDuel({
    acct,
    duelId,
    action, // 'accept' | 'decline' | 'cancel'
    platform = 'discord',
    member = null,
    guild = null,
    idempotencyKey = null,
    skipDiscordEdit = false,
    now = this.now(),
  }) {
    this.init();
    if (this.economy.store.writeLocked) {
      return { ok: false, code: 'ECONOMY_WRITE_LOCKED', error: 'Ekonomi geçici olarak yalnızca okuma kipindedir.' };
    }
    if (idempotencyKey) {
      const cached = this.economy.store.getIdempotentResult(idempotencyKey);
      if (cached) return { ...cached, idempotent: true };
    }

    const did = String(duelId || '').trim();
    const initialDuel = this.duels.get(did);
    if (!initialDuel) {
      return { ok: false, code: 'NOT_FOUND', error: 'Düello teklifi bulunamadı.' };
    }

    const act = String(action || '').trim().toLowerCase();
    if (!['accept', 'decline', 'cancel'].includes(act)) {
      return { ok: false, code: 'VALIDATION_ERROR', error: 'Geçersiz düello yanıtı (accept, decline veya cancel).' };
    }

    return this.economy.store.withAccountLock([initialDuel.challengerAcct, initialDuel.opponentAcct], async () => {
      if (idempotencyKey) {
        const cached = this.economy.store.getIdempotentResult(idempotencyKey);
        if (cached) return { ...cached, idempotent: true };
      }

      const duel = this.duels.get(did);
      if (!duel || duel.status !== 'pending') {
        return { ok: false, code: 'OFFER_EXPIRED', error: 'Bu düello teklifi zaten sonuçlandı veya süresi doldu.' };
      }

      if (now >= Number(duel.expiresAt)) {
        await this._cancelOrExpireDuelLocked(did, { nextStatus: 'expired', now, guild: guild || this._guild, alreadyLocked: true });
        return { ok: false, code: 'OFFER_EXPIRED', error: 'Düello teklifinin süresi (10 dk) doldu; bahis iade edildi.' };
      }

      if (act === 'cancel') {
        if (acct !== duel.challengerAcct) {
          return { ok: false, code: 'NOT_YOUR_TURN', error: 'Teklifi yalnızca meydan okuyan kişi iptal edebilir.' };
        }
        const res = await this._cancelOrExpireDuelLocked(did, {
          nextStatus: 'cancelled',
          now,
          guild: guild || this._guild,
          skipDiscordEdit,
          alreadyLocked: true,
        });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
        return res;
      }

      if (acct !== duel.opponentAcct) {
        return { ok: false, code: 'NOT_YOUR_TURN', error: 'Bu düello teklifine yalnızca davet edilen kişi yanıt verebilir.' };
      }

      if (act === 'decline') {
        const res = await this._cancelOrExpireDuelLocked(did, {
          nextStatus: 'declined',
          now,
          guild: guild || this._guild,
          skipDiscordEdit,
          alreadyLocked: true,
        });
        if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, res);
        return res;
      }

      // ---- KABUL (TEK SEFERLİK KİLİT İÇİNDE) ----
      const cfg = this.config.GAMES.duello;
      const bet = toBigIntStrict(duel.betAmount, { allowZero: false, allowNegative: false });
      const duelMinBet = BigInt(cfg.MIN_BET ?? this.config.GENERAL.MIN_BET ?? 10);
      this._ensureDuelDaily(now);

      const gateB = await this._canPlayGamesLocked(duel.opponentAcct, {
        member,
        guild,
        betAmount: bet,
        minBet: duelMinBet,
        now,
      });
      if (!gateB.ok) {
        if (gateB.reason === 'BANKRUPT') {
          return {
            ok: false,
            code: 'BANKRUPT',
            minBet: toAmountString(duelMinBet),
            balance: toAmountString(gateB.balance ?? 0n),
            error: formatBankruptMessage(duelMinBet, 'tr'),
            errorEn: formatBankruptMessage(duelMinBet, 'en'),
            detail: gateB,
          };
        }
        if (gateB.reason === 'INSUFFICIENT_FUNDS') {
          return { ok: false, code: 'INSUFFICIENT_FUNDS', error: 'Düelloyu kabul etmek için bakiyen yetersiz.' };
        }
        if (gateB.reason === 'SELF_LIMIT_REACHED') {
          return { ok: false, code: 'SELF_LIMIT_REACHED', error: 'Kendi koyduğun günlük kayıp limitin doldu.' };
        }
        return {
          ok: false,
          code: gateB.reason,
          error: 'Düello şu an kabul edilemiyor.',
          detail: gateB,
        };
      }
      const accB = this.economy.store.getAccount(duel.opponentAcct);
      if (!accB || accB.balance < bet) {
        return { ok: false, code: 'INSUFFICIENT_FUNDS', error: 'Düelloyu kabul etmek için bakiyen yetersiz.' };
      }

      const cntA = this.duelDaily.userCounts[duel.challengerAcct] || 0;
      const cntB = this.duelDaily.userCounts[duel.opponentAcct] || 0;
      if (cntA >= cfg.DAILY_CAP_PER_USER || cntB >= cfg.DAILY_CAP_PER_USER) {
        return { ok: false, code: 'LIMIT_REACHED', error: 'Günlük düello sayısına ulaşıldı.' };
      }

      const pk = makePairKey(duel.challengerAcct, duel.opponentAcct);
      const curPairNet = this.duelDaily.pairNet[pk] || 0n;
      const pairCap = BigInt(cfg.PAIR_DAILY_NET_CAP || 100_000);
      if (absBigInt(curPairNet) + bet > pairCap) {
        return { ok: false, code: 'LIMIT_REACHED', reason: 'PAIR_DAILY_NET_CAP', error: 'Bu çiftin günlük net düello sınırı doldu.' };
      }

      // B'nin bahsi escrow'a alınır ve %50/%50 güvenli rastgele sonuç üretilir (ödeme tavanı dahil)
      const pool = bet * 2n;
      const fee = (pool * BigInt(cfg.FEE_PCT)) / 100n;
      const rawPayout = pool - fee;
      const capBi = this._getPayoutCap('duello');
      const payout = rawPayout > capBi ? capBi : rawPayout;
      const capExcess = rawPayout - payout;
      const payoutCapApplied = capExcess > 0n;

      const outcome = deriveDuelWinner({
        serverSeed: duel.serverSeed,
        duelId: duel.duelId,
        challengerAcct: duel.challengerAcct,
        opponentAcct: duel.opponentAcct,
      });

      const sys = this.economy.config.SYSTEM_ACCOUNTS;
      const batch = [
        {
          ts: now,
          type: 'game.bet',
          from: duel.opponentAcct,
          to: sys.ESCROW,
          amount: bet,
          idempotencyKey,
          meta: { game: 'duello', roundId: duel.duelId, commitHash: duel.commitHash },
        },
        {
          ts: now,
          type: 'game.win',
          from: sys.ESCROW,
          to: outcome.winnerAcct,
          amount: payout,
          meta: { game: 'duello', roundId: duel.duelId, commitHash: duel.commitHash },
        },
      ];
      if (fee > 0n) {
        batch.push({
          ts: now,
          type: 'fee.duel',
          from: sys.ESCROW,
          to: sys.TREASURY,
          amount: fee,
          meta: { game: 'duello', roundId: duel.duelId },
        });
      }
      if (capExcess > 0n) {
        batch.push({
          ts: now,
          type: 'game.settle',
          from: sys.ESCROW,
          to: sys.TREASURY,
          amount: capExcess,
          meta: { game: 'duello', roundId: duel.duelId, code: 'PAYOUT_CAP' },
        });
      }

      await this.economy.store.appendLedger(batch);

      // Günlük sayaç ve çift net akış güncellemesi
      this.duelDaily.userCounts[duel.challengerAcct] = cntA + 1;
      this.duelDaily.userCounts[duel.opponentAcct] = cntB + 1;
      this.duelDaily.pairCounts[pk] = (this.duelDaily.pairCounts[pk] || 0) + 1;

      const loserAcct = outcome.winnerAcct === duel.challengerAcct ? duel.opponentAcct : duel.challengerAcct;
      const dirSign = outcome.winnerAcct < loserAcct ? 1n : -1n;
      this.duelDaily.pairNet[pk] = curPairNet + dirSign * bet;

      // Aşırı tekrar izleme uyarısı (suistimal / hesap sızdırma önleme)
      if (this.duelDaily.pairCounts[pk] >= (cfg.REPEAT_ALERT_THRESHOLD || 4)) {
        await this.economy._sendStaffLog(
          guild,
          `⚔️ **Pi_COİN Düello Tekrar İzleme Uyarısı:** \`${duel.challengerAcct}\` ⇄ \`${duel.opponentAcct}\` bugün \`${this.duelDaily.pairCounts[pk]}\` kez düello yaptı (son bahis: \`${formatPi(bet, 'tr')}\`).`
        );
      }

      duel.status = 'settled';
      duel.winnerAcct = outcome.winnerAcct;
      duel.loserAcct = loserAcct;
      duel.payoutAmount = toAmountString(payout);
      duel.feeAmount = toAmountString(fee);
      duel.resolvedAt = now;
      duel.acceptedPlatform = platform;

      const accA = this.economy.store.getAccount(duel.challengerAcct);
      const accBAfter = this.economy.store.getAccount(duel.opponentAcct);

      this._recordGameStats('duello', pool, payout, now);
      this.economy.store.markDirty();
      this._emitWallet(duel.challengerAcct, now);
      this._emitWallet(duel.opponentAcct, now);

      this._saveCompletedRound({
        roundId: duel.duelId,
        game: 'duello',
        acct: `${duel.challengerAcct}_vs_${duel.opponentAcct}`,
        nonce: duel.duelId,
        commitHash: duel.commitHash,
        serverSeed: duel.serverSeed,
        params: { challengerAcct: duel.challengerAcct, opponentAcct: duel.opponentAcct },
        outcome,
        betAmount: toAmountString(pool),
        winAmount: toAmountString(payout),
        settledAt: now,
      });
      this.persistState();

      const result = {
        ok: true,
        status: 'settled',
        duelId: duel.duelId,
        challengerAcct: duel.challengerAcct,
        opponentAcct: duel.opponentAcct,
        winnerAcct: outcome.winnerAcct,
        loserAcct,
        betAmount: duel.betAmount,
        poolAmount: toAmountString(pool),
        feeAmount: toAmountString(fee),
        payoutAmount: toAmountString(payout),
        payoutCap: toAmountString(capBi),
        payoutCapApplied,
        commitHash: duel.commitHash,
        serverSeed: duel.serverSeed,
        winnerBalance: toAmountString(
          (outcome.winnerAcct === duel.challengerAcct ? accA : accBAfter)?.balance || 0n
        ),
        loserBalance: toAmountString(
          (loserAcct === duel.challengerAcct ? accA : accBAfter)?.balance || 0n
        ),
      };

      this._emitSse('duel', {
        kind: 'settled',
        acct: duel.challengerAcct,
        challengerAcct: duel.challengerAcct,
        opponentAcct: duel.opponentAcct,
        result,
        ts: now,
      });
      // İki tarafa ayrı hesap etiketli duel.result SSE olayı
      for (const targetAcct of [duel.challengerAcct, duel.opponentAcct]) {
        this._emitSse('duel.result', {
          acct: targetAcct,
          duelId: duel.duelId,
          status: 'settled',
          challengerAcct: duel.challengerAcct,
          challengerName: duel.challengerName || null,
          opponentAcct: duel.opponentAcct,
          opponentName: duel.opponentName || null,
          winnerAcct: outcome.winnerAcct,
          loserAcct,
          won: targetAcct === outcome.winnerAcct,
          betAmount: duel.betAmount,
          poolAmount: result.poolAmount,
          feeAmount: result.feeAmount,
          payoutAmount: result.payoutAmount,
          commitHash: duel.commitHash,
          serverSeed: duel.serverSeed,
          ts: now,
        });
      }

      // Bağlı Discord mesajı varsa (ör. siteden kabul edildi) mesajı güncelle ve butonları kaldır
      if (!skipDiscordEdit) {
        await this._updateDuelDiscordNotice(duel, guild || this._guild);
      }

      if (idempotencyKey) this.economy.store.saveIdempotentResult(idempotencyKey, result);
      return result;
    });
  }

  async _cancelOrExpireDuelLocked(
    duelId,
    { nextStatus = 'expired', now = this.now(), guild = this._guild, skipDiscordEdit = false, alreadyLocked = false } = {}
  ) {
    const duel = this.duels.get(duelId);
    if (!duel || duel.status !== 'pending') return { ok: false, code: 'OFFER_EXPIRED' };

    const exec = async () => {
      const cur = this.duels.get(duelId);
      if (!cur || cur.status !== 'pending') return { ok: false, code: 'OFFER_EXPIRED' };
      const bet = toBigIntStrict(cur.betAmount, { allowZero: false, allowNegative: false });
      cur.status = nextStatus;
      cur.resolvedAt = now;
      const bal = await this._refundEscrow({
        acct: cur.challengerAcct,
        amount: bet,
        game: 'duello',
        roundId: cur.duelId,
        now,
      });
      this.persistState();
      this._emitSse('duel', {
        kind: nextStatus,
        acct: cur.challengerAcct,
        challengerAcct: cur.challengerAcct,
        opponentAcct: cur.opponentAcct,
        duelId: cur.duelId,
        ts: now,
      });
      for (const targetAcct of [cur.challengerAcct, cur.opponentAcct]) {
        this._emitSse('duel.update', {
          acct: targetAcct,
          duelId: cur.duelId,
          status: nextStatus,
          challengerAcct: cur.challengerAcct,
          opponentAcct: cur.opponentAcct,
          betAmount: cur.betAmount,
          refundAmount: toAmountString(bet),
          ts: now,
        });
      }
      if (!skipDiscordEdit) {
        await this._updateDuelDiscordNotice(cur, guild || this._guild);
      }
      return {
        ok: true,
        status: nextStatus,
        duelId: cur.duelId,
        refundedAcct: cur.challengerAcct,
        refundAmount: toAmountString(bet),
        balance: toAmountString(bal),
      };
    };

    if (alreadyLocked) return exec();
    return this.economy.store.withAccountLock([duel.challengerAcct, duel.opponentAcct], exec);
  }

  // =========================================================================
  // KANIT DOĞRULAMA, KATALOG VE KİMLİKSİZ İSTATİSTİKLER
  // =========================================================================

  /**
   * Tur kanıtını döndürür. Aktif turda serverSeed ASLA açıklanmaz!
   */
  getRoundProof(roundId) {
    this.init();
    const id = String(roundId || '').trim();
    if (!id) return { ok: false, code: 'NOT_FOUND', error: 'Tur kimliği belirtilmelidir.' };

    // Aktif oturumda veya bekleyen düelloda tohum GİZLİ kalır!
    const active = this.sessions.get(id);
    if (active && active.status === 'active') {
      return {
        ok: true,
        status: 'active',
        roundId: active.roundId,
        game: active.game,
        nonce: active.nonce,
        commitHash: active.commitHash,
        serverSeed: null,
        note: 'Tur devam ettiği için sunucu tohumu henüz açıklanmadı.',
      };
    }
    const pendingDuel = this.duels.get(id);
    if (pendingDuel && pendingDuel.status === 'pending') {
      return {
        ok: true,
        status: 'pending',
        roundId: pendingDuel.duelId,
        game: 'duello',
        commitHash: pendingDuel.commitHash,
        serverSeed: null,
      };
    }
    if (this.lottery && this.lottery.drawId === id) {
      return {
        ok: true,
        status: 'active',
        roundId: this.lottery.drawId,
        game: 'piyango',
        commitHash: this.lottery.commitHash,
        serverSeed: null,
      };
    }

    const round = this.roundsById.get(id);
    if (!round) {
      return { ok: false, code: 'NOT_FOUND', error: 'Bu tur kimliği bulunamadı.' };
    }

    const verification = verifyRoundProof(round);
    return {
      ok: true,
      status: 'settled',
      round,
      verification,
    };
  }

  /**
   * GET /api/economy/games ve /api/economy/games/catalog kataloğunu üretir:
   * - Her oyun için maxBet YOKTUR; yerine betRule:'balance', minBet ve payoutCap yer alır.
   * - Hesap verilirse bankrupt, minBet, selfLimit ve canPlay durumu eklenir.
   */
  async getGamesCatalog({ acct = null, member = null, guild = null, now = this.now() } = {}) {
    this.init();
    const slotTheo = computeSlotTheoreticalStats(this.config.GAMES.slot.SYMBOLS);
    const wheelTheo = computeWheelTheoreticalStats(this.config.GAMES.cark.SLICES);
    const generalMinBet = Number(this.config.GENERAL.MIN_BET ?? 10);
    const globalPayoutCap = toAmountString(this._getPayoutCap());

    let bankrupt = false;
    let selfLimit = null;
    let canPlay = null;
    let freeWheelAvailableToday = true;
    let activeSessions = [];

    if (acct) {
      const acc = this.economy.store.getAccount(acct);
      const wallet = acc ? acc.balance : 0n;
      bankrupt = wallet < BigInt(generalMinBet);
      selfLimit = serializeSelfLimitStatus(acc, { now, config: this.economy.config });
      canPlay = await this.economy.canPlayGames(acct, { member, guild, now });
      const today = getIstanbulDay(now, this.economy.config.TIMEZONE);
      freeWheelAvailableToday = this.freeWheelDays.get(acct) !== today;
      activeSessions = this.getActiveSessions(acct, { now });
    }

    const games = Object.values(this.config.GAMES).map((g) => ({
      id: g.id,
      enabled: Boolean(g.enabled),
      emoji: g.emoji,
      name: g.name,
      betRule: 'balance',
      minBet: g.MIN_BET ?? g.TICKET ?? generalMinBet,
      payoutCap: toAmountString(this._getPayoutCap(g.id)),
      targetRtpPct: g.TARGET_RTP,
      ...(g.id === 'yazitura' ? { winPct: g.WIN_PCT, payout: g.PAYOUT } : {}),
      ...(g.id === 'slot'
        ? { symbols: g.SYMBOLS, theoreticalRtpPct: slotTheo.rtpPct, hitFreqPct: slotTheo.hitFreqPct }
        : {}),
      ...(g.id === 'blackjack'
        ? {
            decks: g.DECKS,
            dealerHitsSoft17: g.DEALER_HITS_SOFT_17,
            blackjackPays: g.BLACKJACK_PAYS,
            doubleAnyTwo: g.DOUBLE_ANY_TWO,
            noSplit: g.NO_SPLIT,
            noInsurance: g.NO_INSURANCE,
            dealerWinsTieBelow: g.DEALER_WINS_TIE_BELOW,
          }
        : {}),
      ...(g.id === 'roket'
        ? {
            houseEdgePct: g.HOUSE_EDGE_PCT,
            maxMult: g.MAX_MULT,
            growthRate: g.GROWTH_RATE,
            stepMs: g.STEP_MS,
            autoCashoutSupported: g.AUTO_CASHOUT_SUPPORTED,
          }
        : {}),
      ...(g.id === 'mayin'
        ? {
            gridRows: g.GRID_ROWS,
            gridCols: g.GRID_COLS,
            minMines: g.MIN_MINES,
            maxMines: g.MAX_MINES,
            houseEdgePct: g.HOUSE_EDGE_PCT,
          }
        : {}),
      ...(g.id === 'cark'
        ? {
            slices: g.SLICES,
            sliceCount: g.SLICE_COUNT,
            layout: g.LAYOUT,
            version: g.LAYOUT_VERSION,
            wheel: {
              sliceCount: g.SLICE_COUNT,
              layout: g.LAYOUT,
              version: g.LAYOUT_VERSION,
            },
            freeWheel: {
              sliceCount: g.FREE_SLICE_COUNT,
              layout: g.FREE_LAYOUT,
              version: g.FREE_LAYOUT_VERSION,
            },
            theoreticalRtpPct: wheelTheo.rtpPct,
            winFreqPct: wheelTheo.winFreqPct,
            freeDailySpin: g.FREE_DAILY_SPIN,
            freeMin: g.FREE_MIN,
            freeMax: g.FREE_MAX,
            freeWheelAvailableToday,
          }
        : {}),
      ...(g.id === 'piyango'
        ? {
            ticketPrice: g.TICKET,
            maxTicketsPerUserWeek: g.MAX_TICKETS_PER_USER_WEEK,
            payoutPct: g.PAYOUT_PCT,
            prizeSharesPct: g.PRIZE_SHARES_PCT,
            drawSchedule: g.DRAW_LABEL,
            minTicketsForDraw: g.MIN_TICKETS_FOR_DRAW,
            payoutMode: 'auto',
          }
        : {}),
      ...(g.id === 'duello'
        ? {
            feePct: g.FEE_PCT,
            offerTtlMin: g.OFFER_TTL_MIN,
            dailyCapPerUser: g.DAILY_CAP_PER_USER,
            pairDailyNetCap: g.PAIR_DAILY_NET_CAP,
          }
        : {}),
      ...(g.id === 'kazikazan'
        ? {
            prices: [...g.PRICES],
            maxPayout: g.MAX_PAYOUT,
            sessionTtlMin: g.SESSION_TTL_MIN,
            gridRows: g.GRID_ROWS,
            gridCols: g.GRID_COLS,
            tiers: g.TIERS.map((t) => ({
              id: t.id,
              emoji: t.emoji,
              name: t.name,
              mult: t.mult,
              probabilityPct: Number(((t.ppm / (g.PPM_SCALE || 1_000_000)) * 100).toFixed(4)),
              multiplierExempt: Boolean(t.multiplierExempt),
            })),
            multipliers: g.MULTIPLIERS.map((m) => ({ mult: m.mult, weightPct: m.weight })),
          }
        : {}),
    }));

    const wheelCfg = this.config.GAMES.cark;
    return {
      ok: true,
      general: {
        betRule: 'balance',
        minBet: generalMinBet,
        payoutCap: globalPayoutCap,
        cooldownSec: this.config.GENERAL.COOLDOWN_SEC,
        maxConcurrentPerGame: this.config.GENERAL.MAX_CONCURRENT_PER_GAME,
        maxConcurrentTotal: this.config.GENERAL.MAX_CONCURRENT_TOTAL,
      },
      payoutCap: globalPayoutCap,
      minBet: String(generalMinBet),
      bankrupt,
      selfLimit,
      wheel: {
        sliceCount: wheelCfg.SLICE_COUNT,
        layout: wheelCfg.LAYOUT,
        version: wheelCfg.LAYOUT_VERSION,
        free: {
          sliceCount: wheelCfg.FREE_SLICE_COUNT,
          layout: wheelCfg.FREE_LAYOUT,
          version: wheelCfg.FREE_LAYOUT_VERSION,
        },
      },
      games,
      canPlay: canPlay
        ? {
            ok: canPlay.ok,
            reason: canPlay.reason,
          }
        : null,
      activeSessions,
      disclaimers: {
        tr: this.config.DISCLAIMERS.TR,
        en: this.config.DISCLAIMERS.EN,
      },
    };
  }

  /**
   * Kimliksiz 7 günlük ve toplam oyun istatistikleri + hedef RTP sapma uyarıları (/ekonomi durum için).
   */
  getAdminGamesStats({ now = this.now() } = {}) {
    this.init();
    const tz = this.economy.config.TIMEZONE;
    const minRounds = Number(this.config.GENERAL.STATS_DEVIATION_MIN_ROUNDS || 200);
    const devThreshold = Number(this.config.GENERAL.STATS_DEVIATION_PCT || 5.0);

    // Son 7 günün Istanbul takvim gün anahtarları
    const recent7Days = new Set();
    for (let i = 0; i < 7; i += 1) {
      recent7Days.add(getIstanbulDay(now - i * 86400_000, tz));
    }

    const rows = [];
    const deviationWarnings = [];

    for (const [gid, gCfg] of Object.entries(this.config.GAMES)) {
      const st = this.stats[gid] || { totalRounds: 0, totalBet: 0n, totalWin: 0n, daily: {} };
      let r7 = 0;
      let bet7 = 0n;
      let win7 = 0n;
      for (const [dk, dv] of Object.entries(st.daily || {})) {
        if (recent7Days.has(dk)) {
          r7 += dv.rounds;
          bet7 += dv.bet;
          win7 += dv.win;
        }
      }

      const rtp7Pct = bet7 > 0n ? Number(((Number(win7) / Number(bet7)) * 100).toFixed(2)) : null;
      const targetRtp = Number(gCfg.TARGET_RTP || 95);
      const houseNet = st.totalBet - st.totalWin;
      const rtpDeviation = rtp7Pct !== null && r7 >= minRounds && Math.abs(rtp7Pct - targetRtp) > devThreshold;

      if (rtpDeviation) {
        deviationWarnings.push(`RTP_DEVIATION:${gid}(${rtp7Pct}%_vs_${targetRtp}%)`);
      }

      rows.push({
        id: gid,
        emoji: gCfg.emoji,
        name: gCfg.name,
        totalRounds: st.totalRounds,
        totalBet: toAmountString(st.totalBet),
        totalWin: toAmountString(st.totalWin),
        houseNet: toAmountString(houseNet),
        rounds7d: r7,
        realizedRtp7dPct: rtp7Pct,
        targetRtpPct: targetRtp,
        deviationWarning: rtpDeviation,
      });
    }

    return {
      rows,
      activeSessionsCount: this.sessions.size,
      pendingDuelsCount: this._countPendingDuels(),
      escrowBalance: toAmountString(this.economy.store.escrow || 0n),
      deviationWarnings,
    };
  }

  async _resolvePublicDisplayName(acct, guild = this._guild) {
    const parsed = parseAcct(acct);
    if (!parsed) return 'Üye';
    if (parsed.kind === 'discord') {
      const m = await this.economy._resolveDiscordMember(parsed.id, { guild });
      if (m?.displayName) return m.displayName;
      const reg = this.economy.db?.getRegistrationByDiscordId?.(parsed.id);
      if (reg?.displayName) return reg.displayName;
      return `Üye-${parsed.id.slice(-4)}`;
    }
    return `Site-${parsed.id.slice(-4)}`;
  }

  async _announceInCommandChannel(guild, content) {
    const targetGuild = guild || this._guild;
    const chId = this.economy.config.COMMAND_CHANNEL_IDS?.[0];
    if (!targetGuild || !chId || !content) return false;
    let ch = targetGuild.channels?.cache?.get?.(String(chId)) || null;
    if (!ch && typeof targetGuild.channels?.fetch === 'function') {
      ch = await targetGuild.channels.fetch(String(chId)).catch(() => null);
    }
    if (!ch || typeof ch.send !== 'function') return false;
    try {
      await ch.send({ content: String(content).slice(0, 1950), allowedMentions: { parse: [] } });
      return true;
    } catch {
      return false;
    }
  }
}

const gamesService = new GamesService();

function createGamesService(opts = {}) {
  return new GamesService(opts);
}

module.exports = {
  GamesService,
  gamesService,
  createGamesService,
  computeNextLotteryDrawMs,
};
