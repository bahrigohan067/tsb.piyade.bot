/**
 * Piyade AI Kimliksiz Bellek İçi Ölçüm ve Telemetri (src/ai/metrics.js)
 *
 * - Hiçbir kullanıcı kimliği (userId), threadId veya mesaj içeriği SAKLAMAZ ve LOGLAMAZ.
 * - Son 1 saatlik kayan pencere ile istek, başarı oranı, failover, hedge,
 *   otomatik yeniden deneme, hata sınıfı, model başına ok/503/timeout sayıları,
 *   dakikalık 429 sayacı ve son 200 istekte p50/p95 gecikme hesabını tutar.
 * - Kullanıcıya görünen son 10 başarısızlık için tek satır kimliksiz kayıt saklar.
 */

const { AI_ERROR_CLASSES } = require('./errors');

const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_LATENCY_SAMPLES = 200;
const MAX_RECENT_FAILURES = 10;
const MAX_ROLLING_EVENTS = 10000;

/**
 * Sayı dizisinden p50/p95 yüzdelik değeri hesaplar (en yakın sıra yöntemi).
 * @param {number[]} values
 * @param {number} percentile
 * @returns {number|null}
 */
function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx]);
}

class AiMetrics {
  constructor(options = {}) {
    this.now = options.nowFn || (() => Date.now());

    // Kayan 1 saatlik kimliksiz olay listeleri
    this.requestEvents = [];      // [{ at, ok, userVisibleError, errorClass }]
    this.attemptEvents = [];      // [{ at, model, ok, errorClass }]
    this.failoverEvents = [];     // [at]
    this.hedgeEvents = [];        // [{ at, backupWon }]
    this.autoRetryEvents = [];    // [{ at, ok }]
    this.rateLimitMinutes = new Map(); // Map<minuteEpoch, count>

    // Son 200 başarılı/ölçülen istek gecikmeleri
    this.ttftSamples = [];
    this.totalLatencySamples = [];

    // Aktif arka plan otomatik yeniden deneme sayısı (anlık gösterge)
    this.activeAutoRetries = 0;

    // Kullanıcıya görünen son 10 kimliksiz hata satırı
    this.recentUserFailures = []; // [{ at, errorClass, chainSummary }]

    // Discord etkileşim hataları (10062, 40060, 10008) — saatlik kimliksiz sayaç
    this.interactionErrors = {
      10062: 0,
      40060: 0,
      10008: 0,
      other: 0,
      lastHourReportedAt: 0,
    };

    // Developer yapılandırma uyarısı saatlik hız sınırı
    this.lastDevAlertByKey = new Map();

    // Bilgi tabanı, kayıt defteri ve görünürlük kimliksiz sayaçları
    this.channelCardUses = 0;
    this.linksRemovedByValidation = 0;
    this.unauthorizedStaffBlocks = 0;
    this.ruleAnswers = 0;
  }

  _prune(nowMs = this.now()) {
    const cutoff = nowMs - ONE_HOUR_MS;
    const pruneList = (arr) => {
      while (arr.length > 0 && (typeof arr[0] === 'number' ? arr[0] : arr[0].at) < cutoff) {
        arr.shift();
      }
      if (arr.length > MAX_ROLLING_EVENTS) {
        arr.splice(0, arr.length - MAX_ROLLING_EVENTS);
      }
    };
    pruneList(this.requestEvents);
    pruneList(this.attemptEvents);
    pruneList(this.failoverEvents);
    pruneList(this.hedgeEvents);
    pruneList(this.autoRetryEvents);

    // Dakikalık 429 sayacında 60 dakikadan eskileri temizle
    const minCutoff = Math.floor(cutoff / 60000);
    for (const key of this.rateLimitMinutes.keys()) {
      if (key < minCutoff) this.rateLimitMinutes.delete(key);
    }
  }

  recordAttempt({ model, ok, errorClass = null, at = this.now() }) {
    this._prune(at);
    this.attemptEvents.push({
      at,
      model: String(model || 'unknown'),
      ok: Boolean(ok),
      errorClass: ok ? null : String(errorClass || AI_ERROR_CLASSES.UNKNOWN),
    });
    if (!ok && errorClass === AI_ERROR_CLASSES.RATE_LIMITED) {
      const minuteKey = Math.floor(at / 60000);
      this.rateLimitMinutes.set(minuteKey, (this.rateLimitMinutes.get(minuteKey) || 0) + 1);
    }
  }

  recordFailover(at = this.now()) {
    this._prune(at);
    this.failoverEvents.push(at);
  }

  recordHedge({ backupWon = false, at = this.now() } = {}) {
    this._prune(at);
    this.hedgeEvents.push({ at, backupWon: Boolean(backupWon) });
  }

  recordAutoRetryResult({ ok, at = this.now() }) {
    this._prune(at);
    this.autoRetryEvents.push({ at, ok: Boolean(ok) });
  }

  incActiveAutoRetries() {
    this.activeAutoRetries += 1;
  }

  decActiveAutoRetries() {
    this.activeAutoRetries = Math.max(0, this.activeAutoRetries - 1);
  }

  recordLatency({ ttftMs = null, totalMs = null } = {}) {
    if (typeof ttftMs === 'number' && Number.isFinite(ttftMs) && ttftMs >= 0) {
      this.ttftSamples.push(Math.round(ttftMs));
      if (this.ttftSamples.length > MAX_LATENCY_SAMPLES) this.ttftSamples.shift();
    }
    if (typeof totalMs === 'number' && Number.isFinite(totalMs) && totalMs >= 0) {
      this.totalLatencySamples.push(Math.round(totalMs));
      if (this.totalLatencySamples.length > MAX_LATENCY_SAMPLES) this.totalLatencySamples.shift();
    }
  }

  recordRequestOutcome({
    ok,
    userVisibleError = false,
    errorClass = null,
    chainSummary = '',
    ttftMs = null,
    totalMs = null,
    at = this.now(),
  }) {
    this._prune(at);
    this.requestEvents.push({
      at,
      ok: Boolean(ok),
      userVisibleError: Boolean(userVisibleError),
      errorClass: ok ? null : String(errorClass || AI_ERROR_CLASSES.UNKNOWN),
    });

    if (ok) {
      this.recordLatency({ ttftMs, totalMs });
    }

    if (userVisibleError) {
      const iso = new Date(at).toISOString().slice(11, 19); // HH:MM:SS UTC
      const cleanSummary = String(chainSummary || 'zincir tükendi').slice(0, 140);
      this.recentUserFailures.push({
        at,
        timeLabel: iso,
        errorClass: String(errorClass || AI_ERROR_CLASSES.UNKNOWN),
        chainSummary: cleanSummary,
      });
      if (this.recentUserFailures.length > MAX_RECENT_FAILURES) {
        this.recentUserFailures.shift();
      }
    }
  }

  recordInteractionError(code) {
    const num = Number(code);
    if (num === 10062 || num === 40060 || num === 10008) {
      this.interactionErrors[num] += 1;
    } else {
      this.interactionErrors.other += 1;
    }
  }

  recordChannelCardUse(count = 1) {
    this.channelCardUses += Math.max(0, Number(count) || 0);
  }

  recordLinkValidationRemoved(count = 1) {
    this.linksRemovedByValidation += Math.max(0, Number(count) || 0);
  }

  recordUnauthorizedStaffBlock(count = 1) {
    this.unauthorizedStaffBlocks += Math.max(0, Number(count) || 0);
  }

  recordRuleAnswer(count = 1) {
    this.ruleAnswers += Math.max(0, Number(count) || 0);
  }

  /**
   * Aynı uyarı anahtarı için saatte en çok 1 kez Developer/konsol uyarısı izni verir.
   */
  shouldEmitHourlyAlert(key, nowMs = this.now()) {
    const last = this.lastDevAlertByKey.get(key) || 0;
    if (nowMs - last < ONE_HOUR_MS) return false;
    this.lastDevAlertByKey.set(key, nowMs);
    return true;
  }

  getRateLimitedLastMinute(nowMs = this.now()) {
    const curMin = Math.floor(nowMs / 60000);
    return (this.rateLimitMinutes.get(curMin) || 0) + (this.rateLimitMinutes.get(curMin - 1) || 0);
  }

  getSnapshot(nowMs = this.now()) {
    this._prune(nowMs);
    const totalRequests = this.requestEvents.length;
    const okRequests = this.requestEvents.filter((e) => e.ok).length;
    const userVisibleFailures = this.requestEvents.filter((e) => e.userVisibleError).length;
    const successRatePct = totalRequests > 0 ? Math.round((okRequests / totalRequests) * 100) : 100;

    const failovers = this.failoverEvents.length;
    const hedges = this.hedgeEvents.length;
    const hedgeBackupWins = this.hedgeEvents.filter((e) => e.backupWon).length;
    const autoRetries = this.autoRetryEvents.length;
    const autoRetrySuccesses = this.autoRetryEvents.filter((e) => e.ok).length;

    // Model başına ok / 503 / timeout / 429 / diğer dökümü
    const perModel = {};
    const errorClassCounts = {};

    for (const a of this.attemptEvents) {
      if (!perModel[a.model]) {
        perModel[a.model] = { ok: 0, overloaded503: 0, timeout: 0, rate429: 0, other: 0 };
      }
      if (a.ok) {
        perModel[a.model].ok += 1;
      } else {
        const cls = a.errorClass || AI_ERROR_CLASSES.UNKNOWN;
        errorClassCounts[cls] = (errorClassCounts[cls] || 0) + 1;
        if (cls === AI_ERROR_CLASSES.OVERLOADED) {
          perModel[a.model].overloaded503 += 1;
        } else if (
          cls === AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN ||
          cls === AI_ERROR_CLASSES.TIMEOUT_TOTAL ||
          cls === AI_ERROR_CLASSES.STALLED_STREAM
        ) {
          perModel[a.model].timeout += 1;
        } else if (cls === AI_ERROR_CLASSES.RATE_LIMITED) {
          perModel[a.model].rate429 += 1;
        } else {
          perModel[a.model].other += 1;
        }
      }
    }

    let topErrorClass = null;
    let topErrorCount = 0;
    for (const [cls, cnt] of Object.entries(errorClassCounts)) {
      if (cnt > topErrorCount) {
        topErrorCount = cnt;
        topErrorClass = cls;
      }
    }

    const ttftP50 = computePercentile(this.ttftSamples, 50);
    const ttftP95 = computePercentile(this.ttftSamples, 95);
    const totalP50 = computePercentile(this.totalLatencySamples, 50);
    const totalP95 = computePercentile(this.totalLatencySamples, 95);

    return {
      totalRequests,
      okRequests,
      successRatePct,
      userVisibleFailures,
      failovers,
      hedges,
      hedgeBackupWins,
      autoRetries,
      autoRetrySuccesses,
      activeAutoRetries: this.activeAutoRetries,
      ttftP50,
      ttftP95,
      totalP50,
      totalP95,
      perModel,
      errorClassCounts,
      topErrorClass,
      topErrorCount,
      rateLimitedLastMin: this.getRateLimitedLastMinute(nowMs),
      recentUserFailures: [...this.recentUserFailures],
      interactionErrors: {
        10062: this.interactionErrors[10062],
        40060: this.interactionErrors[40060],
        10008: this.interactionErrors[10008],
        other: this.interactionErrors.other,
      },
      channelCardUses: this.channelCardUses,
      linksRemovedByValidation: this.linksRemovedByValidation,
      unauthorizedStaffBlocks: this.unauthorizedStaffBlocks,
      ruleAnswers: this.ruleAnswers,
    };
  }

  /**
   * Saatlik tek satır kimliksiz konsol özetini biçimlendirir.
   */
  formatHourlySummary(nowMs = this.now()) {
    const s = this.getSnapshot(nowMs);
    const p50Str = s.ttftP50 !== null ? `${s.ttftP50}ms` : s.totalP50 !== null ? `${s.totalP50}ms` : '-';
    const p95Str = s.ttftP95 !== null ? `${s.ttftP95}ms` : s.totalP95 !== null ? `${s.totalP95}ms` : '-';

    const modelEntries = Object.entries(s.perModel).map(
      ([name, m]) => `${name}: ok=${m.ok} 503=${m.overloaded503} timeout=${m.timeout}`
    );
    const modelsStr = modelEntries.length > 0 ? modelEntries.join(', ') : 'yok';

    return (
      `[PİYADE AI] son 1 saat: istek=${s.totalRequests} başarı=${s.successRatePct}% ` +
      `failover=${s.failovers} hedge=${s.hedges}(kazanan: yedek ${s.hedgeBackupWins}) ` +
      `otoRetry=${s.autoRetries}(başarı ${s.autoRetrySuccesses}) ` +
      `kullanıcıya-görünen-hata=${s.userVisibleFailures} | ` +
      `p50=${p50Str} p95=${p95Str} | modeller: ${modelsStr}`
    );
  }

  /**
   * Etkileşim hataları (10062/40060/10008) biriktiyse saatte bir kimliksiz özet satırı üretir ve sıfırlar.
   */
  consumeHourlyInteractionSummary(nowMs = this.now()) {
    const ie = this.interactionErrors;
    const total = ie[10062] + ie[40060] + ie[10008] + ie.other;
    if (total === 0) return null;
    if (nowMs - ie.lastHourReportedAt < ONE_HOUR_MS && ie.lastHourReportedAt > 0) return null;
    const line = `[PİYADE AI ETKİLEŞİM] son 1 saat yutulan hata sayısı: 10062=${ie[10062]} 40060=${ie[40060]} 10008=${ie[10008]} diğer=${ie.other}`;
    ie[10062] = 0;
    ie[40060] = 0;
    ie[10008] = 0;
    ie.other = 0;
    ie.lastHourReportedAt = nowMs;
    return line;
  }
}

module.exports = {
  AiMetrics,
  computePercentile,
};
