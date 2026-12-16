/**
 * Piyade AI Dayanıklı Üretim Motoru (src/ai/generate.js)
 *
 * - Akışlı üretim (SSE) üzerinde hızlı model geçişi (failover), 4 sn paralel yedek istek (hedging),
 *   ilk-token ve parça-arası duraksama (STALLED_STREAM) zaman aşımları, çok turlu üstel geri çekilme
 *   ve tek uçuş (single-flight) güvenlik garantileri sağlar.
 * - Her deneme kendi AbortController'ı ile iptal edilir; kazanan parça gelince kaybeden anında iptal olur.
 * - Kullanıcıya failover ve hedging sessizce uygulanır; yalnızca tüm zincir ilk turda başarısızsa
 *   dürüst ilerleme bildirimi yapılır.
 * - SAFETY_BLOCK model sağlığına sayılmaz ve yeniden denenmez.
 * - AUTH_OR_CONFIG (404) durumunda sorunlu model zincirden anında çıkarılır ve sıradakiyle devam edilir.
 */

const {
  AI_ERROR_CLASSES,
  classifyProviderError,
  getErrorPolicy,
  extractRetryAfterMs,
  isModelNotFoundError,
} = require('./errors');

const ONE_HOUR_MS = 60 * 60 * 1000;
const ROUND_BACKOFF_BASE_MS = [1500, 3000, 6000];

/**
 * Tek bir denemeyi zaman aşımları (firstTokenTimeoutMs, interChunkStallMs, attemptTimeoutMs)
 * ve dış AbortSignal ile sararak çalıştırır.
 * Mock sağlayıcılar kendi içinde zaman aşımı uygulamasa bile bu sarmalayıcı zaman aşımlarını kesin uygular!
 */
function runProviderAttempt({
  provider,
  request,
  onFirstContent,
  onChunk,
  externalSignal,
  firstTokenTimeoutMs,
  interChunkStallMs,
  attemptTimeoutMs,
  setTimeoutFn,
  clearTimeoutFn,
  nowFn,
}) {
  const controller = new AbortController();
  let abortCode = null;
  let settled = false;
  let gotFirstContent = false;
  let firstTokenAt = null;
  const startedAt = nowFn();

  let firstTokenTimer = null;
  let stallTimer = null;
  let totalTimer = null;

  const clearAllTimers = () => {
    if (firstTokenTimer) {
      clearTimeoutFn(firstTokenTimer);
      firstTokenTimer = null;
    }
    if (stallTimer) {
      clearTimeoutFn(stallTimer);
      stallTimer = null;
    }
    if (totalTimer) {
      clearTimeoutFn(totalTimer);
      totalTimer = null;
    }
  };

  let rejectAttempt = null;

  const abortWith = (code) => {
    if (!abortCode) abortCode = code;
    if (!controller.signal.aborted) {
      try {
        controller.abort(new Error(code));
      } catch {
        controller.abort();
      }
    }
    if (!settled && rejectAttempt) {
      settled = true;
      clearAllTimers();
      const err = new Error(`Deneme durduruldu (${code})`);
      err.code = code;
      err.status = code === 'ABORTED' || code === 'HEDGE_CANCELLED' ? 0 : 504;
      err.hadPartialContent = gotFirstContent;
      rejectAttempt(err);
    }
  };

  const onExtAbort = () => abortWith('ABORTED');
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortWith('ABORTED');
    } else {
      externalSignal.addEventListener('abort', onExtAbort, { once: true });
    }
  }

  const resetStallTimer = () => {
    if (stallTimer) {
      clearTimeoutFn(stallTimer);
      stallTimer = null;
    }
    if (interChunkStallMs > 0 && gotFirstContent && !settled) {
      stallTimer = setTimeoutFn(() => abortWith('STALLED_STREAM'), interChunkStallMs);
      stallTimer?.unref?.();
    }
  };

  const promise = new Promise((resolve, reject) => {
    rejectAttempt = reject;

    if (controller.signal.aborted) {
      const code = abortCode || 'ABORTED';
      settled = true;
      const err = new Error(`Deneme iptal edildi (${code})`);
      err.code = code;
      err.hadPartialContent = false;
      reject(err);
      return;
    }

    if (firstTokenTimeoutMs > 0) {
      firstTokenTimer = setTimeoutFn(() => abortWith('TIMEOUT_FIRST_TOKEN'), firstTokenTimeoutMs);
      firstTokenTimer?.unref?.();
    }
    if (attemptTimeoutMs > 0) {
      totalTimer = setTimeoutFn(() => abortWith('TIMEOUT_TOTAL'), attemptTimeoutMs);
      totalTimer?.unref?.();
    }

    const wrappedOnChunk = async (delta, accumulated) => {
      if (settled || controller.signal.aborted) return;
      if (!gotFirstContent && (delta || accumulated)) {
        gotFirstContent = true;
        firstTokenAt = nowFn();
        if (firstTokenTimer) {
          clearTimeoutFn(firstTokenTimer);
          firstTokenTimer = null;
        }
        if (typeof onFirstContent === 'function') {
          onFirstContent({ ttftMs: Math.max(0, firstTokenAt - startedAt) });
        }
      }
      resetStallTimer();
      if (typeof onChunk === 'function') {
        await onChunk(delta, accumulated);
      }
    };

    const providerReq = {
      ...request,
      timeoutMs: attemptTimeoutMs,
      firstTokenTimeoutMs,
      interChunkStallMs,
      signal: controller.signal,
    };

    Promise.resolve()
      .then(() => provider.stream(providerReq, wrappedOnChunk))
      .then((result) => {
        if (settled) return;
        settled = true;
        clearAllTimers();
        if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
        const endAt = nowFn();
        const ttftMs =
          firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : Math.max(0, endAt - startedAt);
        resolve({
          result,
          ttftMs,
          totalMs: Math.max(0, endAt - startedAt),
          hadPartialContent: gotFirstContent,
        });
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearAllTimers();
        if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
        if (abortCode && (!err?.code || err.name === 'AbortError')) {
          err.code = abortCode;
        }
        if (err && typeof err === 'object') {
          err.hadPartialContent = gotFirstContent;
        }
        reject(err);
      });
  });

  // Kaybeden/iptal edilen denemede unhandledRejection riskini sıfırla
  promise.catch(() => {});

  return {
    model: request.model,
    controller,
    promise,
    abort: (code = 'ABORTED') => {
      if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
      abortWith(code);
    },
    hasFirstContent: () => gotFirstContent,
  };
}

class ResilientGenerator {
  constructor(options = {}) {
    this.modelChain = options.modelChain;
    this.metrics = options.metrics || null;
    this.getConfig = options.getConfig || (() => options.config || {});
    this.isProfanityBusyFn = options.isProfanityBusyFn || (() => false);
    this.now = options.nowFn || (() => Date.now());
    this._setTimeout = options.setTimeoutFn || setTimeout;
    this._clearTimeout = options.clearTimeoutFn || clearTimeout;
    this.sleepFn =
      options.sleepFn ||
      ((ms, signal) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) {
            const e = new Error('ABORTED');
            e.code = 'ABORTED';
            reject(e);
            return;
          }
          const onAbort = () => {
            this._clearTimeout(t);
            const e = new Error('ABORTED');
            e.code = 'ABORTED';
            reject(e);
          };
          const t = this._setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
          }, Math.max(0, ms));
          t?.unref?.();
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
        }));
    this.randomFn = options.randomFn || Math.random;
    this.logger = options.logger || console;

    // Saatlik global hedging bütçesi (kayan 1 saatlik zaman damgaları)
    this.hedgeTimestamps = [];
  }

  _canUseHedgeBudget(cfg) {
    const maxPerHour = Math.max(0, Number(cfg.HEDGE_MAX_PER_HOUR ?? 120));
    if (maxPerHour <= 0) return false;
    const cutoff = this.now() - ONE_HOUR_MS;
    while (this.hedgeTimestamps.length > 0 && this.hedgeTimestamps[0] < cutoff) {
      this.hedgeTimestamps.shift();
    }
    return this.hedgeTimestamps.length < maxPerHour;
  }

  _consumeHedgeBudget() {
    this.hedgeTimestamps.push(this.now());
  }

  getRemainingHedgeBudget(cfg = this.getConfig()) {
    const maxPerHour = Math.max(0, Number(cfg.HEDGE_MAX_PER_HOUR ?? 120));
    const cutoff = this.now() - ONE_HOUR_MS;
    while (this.hedgeTimestamps.length > 0 && this.hedgeTimestamps[0] < cutoff) {
      this.hedgeTimestamps.shift();
    }
    return Math.max(0, maxPerHour - this.hedgeTimestamps.length);
  }

  /**
   * Tek bir kullanıcı isteğini model zinciri, hızlı geçiş, 4 sn paralel hedging,
   * parça-arası duraksama kurtarma ve çok turlu otomatik yeniden deneme ile üretir.
   */
  async generate({
    provider,
    systemPrompt,
    messages,
    maxOutputTokens,
    tools = [],
    thinkingMode = undefined,
    onChunk = null,
    onRestartAttempt = null,
    onRoundProgress = null,
    onDeveloperAlert = null,
    signal = null,
    maxRounds = undefined,
    totalTimeoutMs = undefined,
  }) {
    if (!provider) {
      const err = new Error('Yapay zeka sağlayıcısı hazır değil.');
      err.code = 'NO_PROVIDER';
      err.errorClass = AI_ERROR_CLASSES.AUTH_OR_CONFIG;
      throw err;
    }

    const cfg = this.getConfig() || {};
    const firstTokenTimeoutMs = Math.max(500, Number(cfg.FIRST_TOKEN_TIMEOUT_MS ?? 9000));
    const interChunkStallMs = Math.max(500, Number(cfg.INTER_CHUNK_STALL_MS ?? 12000));
    const budgetMs = Math.max(2000, Number(totalTimeoutMs ?? cfg.TOTAL_TIMEOUT_MS ?? 60000));
    const hedgeAfterMs = Math.max(0, Number(cfg.HEDGE_AFTER_MS ?? 4000));
    const totalRounds = Math.max(1, Number(maxRounds ?? cfg.MAX_ROUNDS ?? 3));
    const effectiveThinking = thinkingMode !== undefined ? thinkingMode : cfg.THINKING || 'off';

    const requestStart = this.now();
    const deadlineAt = requestStart + budgetMs;
    const chainTrace = [];

    let lastErr = null;
    let lastErrorClass = AI_ERROR_CLASSES.UNKNOWN;
    let lastRetryAfterMs = null;
    let enteredAutoRetry = false;
    let autoRetryCounterIncremented = false;
    let attemptCounter = 0;

    const remainingBudgetMs = () => Math.max(0, deadlineAt - this.now());

    try {
      for (let round = 1; round <= totalRounds; round++) {
        if (signal?.aborted) {
          const abortErr = new Error('ABORTED');
          abortErr.code = 'ABORTED';
          abortErr.errorClass = AI_ERROR_CLASSES.ABORTED;
          throw abortErr;
        }

        if (remainingBudgetMs() <= 0) {
          break;
        }

        // Tur 2 ve sonrası: dürüst otomatik yeniden deneme bildirimi + üstel geri çekilme (+ jitter)
        if (round > 1) {
          if (!enteredAutoRetry) {
            enteredAutoRetry = true;
            this.metrics?.incActiveAutoRetries?.();
            autoRetryCounterIncremented = true;
          }

          if (typeof onRoundProgress === 'function') {
            await onRoundProgress({
              round,
              totalRounds,
              lastErrorClass,
            });
          }

          const baseBackoff =
            ROUND_BACKOFF_BASE_MS[Math.min(round - 2, ROUND_BACKOFF_BASE_MS.length - 1)] || 6000;
          const jitter = Math.floor(this.randomFn() * 350);
          // Küfür filtresi aktifse geri çekilmeyi biraz uzatarak filtreye öncelik tanı
          const profanityExtra = this.isProfanityBusyFn() ? 1000 : 0;
          const sleepDuration = Math.min(remainingBudgetMs(), baseBackoff + jitter + profanityExtra);

          if (sleepDuration > 0) {
            await this.sleepFn(sleepDuration, signal);
          }

          if (remainingBudgetMs() <= 0) break;
        }

        const triedInRound = new Set();
        let failedAnyInRound = false;

        while (true) {
          if (signal?.aborted) {
            const abortErr = new Error('ABORTED');
            abortErr.code = 'ABORTED';
            abortErr.errorClass = AI_ERROR_CLASSES.ABORTED;
            throw abortErr;
          }

          const remMs = remainingBudgetMs();
          if (remMs <= 0) break;

          const candidates = this.modelChain.getOrderedCandidates({ exclude: triedInRound });
          if (candidates.length === 0) break;

          const primaryModel = candidates[0];
          triedInRound.add(primaryModel);

          const primaryWasHalfOpen = this.modelChain.getBreakerState(primaryModel) === 'HALF_OPEN';
          if (primaryWasHalfOpen) {
            this.modelChain.markHalfOpenTrial(primaryModel, true);
          }

          // Tek model veya hedging yarışını çalıştır
          const raceOutcome = await this._runSingleOrHedgedSlot({
            provider,
            primaryModel,
            triedInRound,
            cfg,
            requestBase: {
              systemPrompt,
              messages,
              maxOutputTokens,
              tools,
              thinkingMode: effectiveThinking,
            },
            onChunk,
            signal,
            firstTokenTimeoutMs: Math.min(firstTokenTimeoutMs, remMs),
            interChunkStallMs: Math.min(interChunkStallMs, remMs),
            attemptTimeoutMs: remMs,
            hedgeAfterMs,
            nextAttemptId: () => ++attemptCounter,
          });

          if (primaryWasHalfOpen) {
            this.modelChain.markHalfOpenTrial(primaryModel, false);
          }

          // Tüm alt deneme sonuçlarını zincir izine + telemetriye kaydet
          for (const ev of raceOutcome.events) {
            chainTrace.push(`${ev.model}:${ev.ok ? 'OK' : ev.errorClass}`);
            if (ev.ok) {
              this.modelChain.recordSuccess(ev.model, { ttftMs: ev.ttftMs });
              this.metrics?.recordAttempt?.({ model: ev.model, ok: true });
            } else if (ev.errorClass !== AI_ERROR_CLASSES.ABORTED) {
              const policy = getErrorPolicy(ev.errorClass, ev.err);
              this.modelChain.recordFailure(ev.model, ev.errorClass, {
                retryAfterMs: ev.retryAfterMs,
              });
              this.metrics?.recordAttempt?.({
                model: ev.model,
                ok: false,
                errorClass: ev.errorClass,
              });

              if (policy.needsDeveloperAlert && typeof onDeveloperAlert === 'function') {
                await onDeveloperAlert({
                  model: ev.model,
                  errorClass: ev.errorClass,
                  status: ev.err?.status || 0,
                  code: ev.err?.code || ev.errorClass,
                });
              }

              // 404 / bulunamayan model -> zincirden derhal çıkar
              if (ev.errorClass === AI_ERROR_CLASSES.AUTH_OR_CONFIG && isModelNotFoundError(ev.err)) {
                this.modelChain.removeModel(ev.model, 'AUTH_OR_CONFIG_404');
              }
            }
          }

          if (raceOutcome.hedged) {
            this.metrics?.recordHedge?.({ backupWon: raceOutcome.backupWon });
          }

          // KAZANAN VAR!
          if (raceOutcome.winner) {
            if (enteredAutoRetry) {
              this.metrics?.recordAutoRetryResult?.({ ok: true });
            }
            const totalElapsed = Math.max(0, this.now() - requestStart);
            return {
              ...raceOutcome.winner.result,
              model: raceOutcome.winner.model,
              ttftMs: raceOutcome.winner.ttftMs,
              totalMs: totalElapsed,
              round,
              hedged: raceOutcome.hedged,
              backupWon: raceOutcome.backupWon,
              failoverOccurred: failedAnyInRound || round > 1 || raceOutcome.backupWon,
              chainSummary: chainTrace.join(' -> '),
            };
          }

          // Başarısız slot -> hata politikasını uygula
          const slotErr = raceOutcome.lastErr;
          const slotClass = raceOutcome.lastErrorClass || classifyProviderError(slotErr);
          lastErr = slotErr;
          lastErrorClass = slotClass;
          lastRetryAfterMs = extractRetryAfterMs(slotErr) || lastRetryAfterMs;

          if (slotClass === AI_ERROR_CLASSES.ABORTED) {
            throw slotErr;
          }

          // SAFETY_BLOCK: model hatası değil, yeniden denenmez
          if (slotClass === AI_ERROR_CLASSES.SAFETY_BLOCK) {
            return {
              text: '',
              blocked: true,
              blockReason: slotErr?.blockReason || 'SAFETY',
              finishReason: 'SAFETY',
              usage: null,
              toolCalls: [],
              model: primaryModel,
              ttftMs: Math.max(0, this.now() - requestStart),
              totalMs: Math.max(0, this.now() - requestStart),
              round,
              chainSummary: chainTrace.join(' -> '),
            };
          }

          const policy = getErrorPolicy(slotClass, slotErr);

          // 401/403 (geçersiz anahtar/yetki) veya 400 BAD_REQUEST -> başka modelleri zorlamadan hemen çık
          if (!policy.retryable) {
            const fatalErr = slotErr || new Error(`Sağlayıcı hatası (${slotClass})`);
            fatalErr.errorClass = slotClass;
            fatalErr.retryAfterMs = lastRetryAfterMs;
            fatalErr.chainSummary = chainTrace.join(' -> ');
            throw fatalErr;
          }

          // Kısa Retry-After (<= 1000 ms) için aynı modelde 1 kez kısa bekle + tekrar dene
          if (
            slotClass === AI_ERROR_CLASSES.RATE_LIMITED &&
            raceOutcome.shortRetryAfterMs &&
            raceOutcome.shortRetryAfterMs <= 1000 &&
            !raceOutcome.retriedShort429 &&
            !this.isProfanityBusyFn() &&
            remainingBudgetMs() > raceOutcome.shortRetryAfterMs + 500
          ) {
            await this.sleepFn(raceOutcome.shortRetryAfterMs, signal);
            // Kısa beklemeden sonra aynı modeli tek seferlik yeniden dene
            const retrySlot = await this._runSingleOrHedgedSlot({
              provider,
              primaryModel,
              triedInRound,
              cfg,
              requestBase: {
                systemPrompt,
                messages,
                maxOutputTokens,
                tools,
                thinkingMode: effectiveThinking,
              },
              onChunk,
              signal,
              firstTokenTimeoutMs: Math.min(firstTokenTimeoutMs, remainingBudgetMs()),
              interChunkStallMs: Math.min(interChunkStallMs, remainingBudgetMs()),
              attemptTimeoutMs: remainingBudgetMs(),
              hedgeAfterMs: 0, // Kısa 429 tekrarında ekstra hedge açma
              nextAttemptId: () => ++attemptCounter,
            });

            for (const ev of retrySlot.events) {
              chainTrace.push(`${ev.model}:${ev.ok ? 'OK' : ev.errorClass}`);
              if (ev.ok) {
                this.modelChain.recordSuccess(ev.model, { ttftMs: ev.ttftMs });
                this.metrics?.recordAttempt?.({ model: ev.model, ok: true });
              } else if (ev.errorClass !== AI_ERROR_CLASSES.ABORTED) {
                this.modelChain.recordFailure(ev.model, ev.errorClass, {
                  retryAfterMs: ev.retryAfterMs,
                });
                this.metrics?.recordAttempt?.({
                  model: ev.model,
                  ok: false,
                  errorClass: ev.errorClass,
                });
              }
            }

            if (retrySlot.winner) {
              if (enteredAutoRetry) {
                this.metrics?.recordAutoRetryResult?.({ ok: true });
              }
              return {
                ...retrySlot.winner.result,
                model: retrySlot.winner.model,
                ttftMs: retrySlot.winner.ttftMs,
                totalMs: Math.max(0, this.now() - requestStart),
                round,
                hedged: false,
                backupWon: false,
                failoverOccurred: true,
                chainSummary: chainTrace.join(' -> '),
              };
            }
            lastErr = retrySlot.lastErr || lastErr;
            lastErrorClass = retrySlot.lastErrorClass || lastErrorClass;
            lastRetryAfterMs = extractRetryAfterMs(lastErr) || lastRetryAfterMs;
          }

          // Yarım akış sonrası duraksama (STALLED_STREAM) olduysa çağıranı uyar (temiz baştan üretim!)
          const nextCandidates = this.modelChain.getOrderedCandidates({ exclude: triedInRound });
          if (raceOutcome.hadPartialStream && typeof onRestartAttempt === 'function') {
            await onRestartAttempt({
              reason: slotClass,
              fromModel: raceOutcome.streamedModel || primaryModel,
              toModel: nextCandidates[0] || null,
            });
          }

          if (nextCandidates.length > 0) {
            failedAnyInRound = true;
            this.metrics?.recordFailover?.();
          }
        }
      }

      if (enteredAutoRetry) {
        this.metrics?.recordAutoRetryResult?.({ ok: false });
      }

      const finalErr = lastErr || new Error('Tüm modeller tükendi.');
      finalErr.errorClass =
        remainingBudgetMs() <= 0 && lastErrorClass === AI_ERROR_CLASSES.UNKNOWN
          ? AI_ERROR_CLASSES.TIMEOUT_TOTAL
          : lastErrorClass;
      finalErr.retryAfterMs = lastRetryAfterMs;
      // Zincirde hiç kullanılabilir model kalmadıysa bu bir yapılandırma sorunudur (tek saatlik uyarı tetiklenir)
      if (this.modelChain.getChain().length === 0) {
        finalErr.errorClass = AI_ERROR_CLASSES.AUTH_OR_CONFIG;
        finalErr.code = finalErr.code || 'NO_MODEL_AVAILABLE';
      }
      finalErr.chainSummary = chainTrace.join(' -> ') || 'model yok';
      throw finalErr;
    } finally {
      if (autoRetryCounterIncremented) {
        this.metrics?.decActiveAutoRetries?.();
      }
    }
  }

  /**
   * Birincil model + gerekirse HEDGE_AFTER_MS (4 sn) sonra paralel 2. sağlıklı model yarışını yürütür.
   * Aynı anda en çok 2 paralel istek çalışır; ilk token gelen kazanır ve diğeri iptal edilir.
   */
  async _runSingleOrHedgedSlot({
    provider,
    primaryModel,
    triedInRound,
    cfg,
    requestBase,
    onChunk,
    signal,
    firstTokenTimeoutMs,
    interChunkStallMs,
    attemptTimeoutMs,
    hedgeAfterMs,
    nextAttemptId,
  }) {
    const events = [];
    let winnerAttemptId = null;
    let streamedModel = null;
    let hadPartialStream = false;
    let hedged = false;
    let backupWon = false;
    let lastErr = null;
    let lastErrorClass = null;
    let shortRetryAfterMs = null;

    let primaryAttempt = null;
    let backupAttempt = null;
    let hedgeTimer = null;

    const clearHedgeTimer = () => {
      if (hedgeTimer) {
        this._clearTimeout(hedgeTimer);
        hedgeTimer = null;
      }
    };

    const activePromises = new Map(); // id -> { attempt, model, isBackup }

    const launchAttempt = (model, isBackup) => {
      const id = nextAttemptId();
      const attempt = runProviderAttempt({
        provider,
        request: { ...requestBase, model },
        externalSignal: signal,
        firstTokenTimeoutMs,
        interChunkStallMs,
        attemptTimeoutMs,
        setTimeoutFn: this._setTimeout,
        clearTimeoutFn: this._clearTimeout,
        nowFn: this.now,
        onFirstContent: () => {
          if (winnerAttemptId === null) {
            winnerAttemptId = id;
            streamedModel = model;
            clearHedgeTimer();
            // Kazanan ilk tokenı aldı -> diğer paralel denemeyi derhal iptal et!
            if (isBackup && primaryAttempt) {
              backupWon = true;
              primaryAttempt.abort('HEDGE_CANCELLED');
            } else if (!isBackup && backupAttempt) {
              backupAttempt.abort('HEDGE_CANCELLED');
            }
          }
        },
        onChunk: async (delta, accumulated) => {
          // Yalnızca kazanan denemenin parçaları kullanıcıya akar (karışma sıfır!)
          if (winnerAttemptId !== id) return;
          hadPartialStream = true;
          if (typeof onChunk === 'function') {
            await onChunk(delta, accumulated, { attemptId: id, model });
          }
        },
      });

      const entry = { id, attempt, model, isBackup };
      activePromises.set(id, entry);
      return entry;
    };

    return new Promise((resolve) => {
      let resolved = false;
      const finish = (payload) => {
        if (resolved) return;
        resolved = true;
        clearHedgeTimer();
        resolve(payload);
      };

      const checkDone = () => {
        if (resolved) return;
        if (activePromises.size === 0 && !hedgeTimer) {
          finish({
            winner: null,
            events,
            hedged,
            backupWon,
            hadPartialStream,
            streamedModel,
            lastErr,
            lastErrorClass,
            shortRetryAfterMs,
          });
        }
      };

      const attachHandlers = (entry) => {
        entry.attempt.promise.then(
          (res) => {
            activePromises.delete(entry.id);
            if (resolved) return;

            // İlk yanıt veren (parçasız/tek seferde dönen veya blocked) kazanır
            if (winnerAttemptId === null) {
              winnerAttemptId = entry.id;
              clearHedgeTimer();
              if (entry.isBackup && primaryAttempt) {
                backupWon = true;
                primaryAttempt.abort('HEDGE_CANCELLED');
              } else if (!entry.isBackup && backupAttempt) {
                backupAttempt.abort('HEDGE_CANCELLED');
              }
            }

            if (winnerAttemptId !== entry.id) {
              checkDone();
              return;
            }

            // SAFETY_BLOCK sonucu: sağlık kaydına başarı/hata olarak yansıtmadan doğrudan dön
            if (res.result?.blocked) {
              finish({
                winner: {
                  model: entry.model,
                  result: res.result,
                  ttftMs: res.ttftMs,
                  totalMs: res.totalMs,
                },
                events,
                hedged,
                backupWon,
                hadPartialStream,
                streamedModel,
                lastErr: null,
                lastErrorClass: null,
                shortRetryAfterMs: null,
              });
              return;
            }

            events.push({
              model: entry.model,
              ok: true,
              ttftMs: res.ttftMs,
              errorClass: null,
              retryAfterMs: null,
              err: null,
            });

            finish({
              winner: {
                model: entry.model,
                result: res.result,
                ttftMs: res.ttftMs,
                totalMs: res.totalMs,
              },
              events,
              hedged,
              backupWon,
              hadPartialStream,
              streamedModel,
              lastErr: null,
              lastErrorClass: null,
              shortRetryAfterMs: null,
            });
          },
          (err) => {
            activePromises.delete(entry.id);
            if (resolved) return;

            const errClass = classifyProviderError(err);
            const retryAfterMs = extractRetryAfterMs(err);

            if (err?.hadPartialContent && winnerAttemptId === entry.id) {
              hadPartialStream = true;
              streamedModel = entry.model;
            }

            // Kaybeden hedge iptalini hata sayma
            if (err?.code === 'HEDGE_CANCELLED') {
              checkDone();
              return;
            }

            events.push({
              model: entry.model,
              ok: false,
              ttftMs: null,
              errorClass: errClass,
              retryAfterMs,
              err,
            });

            lastErr = err;
            lastErrorClass = errClass;
            if (errClass === AI_ERROR_CLASSES.RATE_LIMITED && retryAfterMs && retryAfterMs <= 1000) {
              shortRetryAfterMs = retryAfterMs;
            }

            // Dış iptal -> tüm çalışanları iptal et ve hemen bitir
            if (errClass === AI_ERROR_CLASSES.ABORTED) {
              clearHedgeTimer();
              if (primaryAttempt) primaryAttempt.abort('ABORTED');
              if (backupAttempt) backupAttempt.abort('ABORTED');
              finish({
                winner: null,
                events,
                hedged,
                backupWon,
                hadPartialStream,
                streamedModel,
                lastErr,
                lastErrorClass,
                shortRetryAfterMs,
              });
              return;
            }

            // Birincil başarısız oldu ve henüz hedge başlamadıysa -> 4 sn bekleme! Hemen hızlı geçişe dön
            if (!entry.isBackup && !backupAttempt) {
              clearHedgeTimer();
            }

            // Kazanan akış ortasında duraksadıysa diğer deneme zaten iptaldi -> slotu bitir
            if (winnerAttemptId === entry.id) {
              clearHedgeTimer();
            }

            checkDone();
          }
        );
      };

      // 1. Birincil denemeyi başlat
      const primaryEntry = launchAttempt(primaryModel, false);
      primaryAttempt = primaryEntry.attempt;
      attachHandlers(primaryEntry);

      // 2. Koşullar uygunsa HEDGE_AFTER_MS (4 sn) zamanlayıcısını kur
      if (hedgeAfterMs > 0 && hedgeAfterMs < firstTokenTimeoutMs) {
        hedgeTimer = this._setTimeout(() => {
          hedgeTimer = null;
          if (resolved || winnerAttemptId !== null || signal?.aborted) {
            checkDone();
            return;
          }
          // Küfür filtresi aktifse veya saatlik hedge bütçesi dolduysa hedge açma (hızlı geçiş aynen sürer)
          if (this.isProfanityBusyFn() || !this._canUseHedgeBudget(cfg)) {
            checkDone();
            return;
          }
          const backupModel = this.modelChain.getNextHealthyForHedge(triedInRound);
          if (!backupModel) {
            checkDone();
            return;
          }

          triedInRound.add(backupModel);
          this._consumeHedgeBudget();
          hedged = true;

          const backupEntry = launchAttempt(backupModel, true);
          backupAttempt = backupEntry.attempt;
          attachHandlers(backupEntry);
        }, hedgeAfterMs);
        hedgeTimer?.unref?.();
      }
    });
  }
}

module.exports = {
  ResilientGenerator,
  runProviderAttempt,
  ROUND_BACKOFF_BASE_MS,
};
