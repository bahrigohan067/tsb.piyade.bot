/**
 * Piyade AI Model Zinciri, Otomatik Keşif ve Model Başına Sağlık/Devre Kesici (src/ai/modelChain.js)
 *
 * - Hardcode edilmiş model adlarına güvenmez; tüm adlar config/env ve listModels keşfinden gelir.
 * - Keşifte generateContent desteklemeyen, kapatılmış/deprecated ve AI_MODEL_ALLOW_REGEX dışındaki
 *   (pahalı/ağır/görsel/ses) modeller elenir.
 * - Sıralama: (1) kullanıcının birincil seçimi (erişilebilirse), (2) kararlı (GA) en yeni Flash,
 *   (3) kararlı Flash-Lite, (4) kalan izinli modeller; AI_PREVIEW_LAST true ise önizleme modelleri sona yakın.
 * - Devre kesici YALNIZCA MODEL BAŞINA çalışır (eski global devre kesici kaldırıldı).
 * - Hiçbir model sağlıklı görünmese bile istek ASLA önceden reddedilmez; en az yakın zamanda hata alan denenir.
 */

const { AI_ERROR_CLASSES, getErrorPolicy } = require('./errors');

const DEFAULT_ALLOW_REGEX_STR = '^gemini-[0-9.]+-flash(-lite)?(-[a-z0-9-]+)?$';
const NON_CHAT_MODEL_RE = /(image|imagen|tts|audio|embedding|veo|lyria|aqa|robotics|computer-use|deep-research|live)/i;
const PREVIEW_OR_UNSTABLE_RE = /(preview|exp|experimental|latest)/i;
const DEPRECATED_TEXT_RE = /\b(deprecated|discontinued|retired|shut\s*down|legacy\s*model)\b/i;

/**
 * Virgülle ayrılmış model zinciri ortam değişkenini temiz diziye çevirir.
 * @param {string|string[]} raw
 * @returns {string[]}
 */
function parseModelChainEnv(raw) {
  if (Array.isArray(raw)) {
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      const clean = String(item || '').trim().replace(/^models\//, '');
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }
  const str = String(raw || '').trim();
  if (!str) return [];
  return parseModelChainEnv(str.split(','));
}

/**
 * Model adından sürüm sayılarını çıkarır (örn. gemini-3.8-flash -> [3, 8], gemini-2.5-flash-lite -> [2, 5]).
 */
function extractVersionTuple(modelName) {
  const m = String(modelName || '').match(/gemini-(\d+)(?:\.(\d+))?/i);
  if (!m) return [0, 0];
  return [Number(m[1]) || 0, Number(m[2]) || 0];
}

function compareVersionsDesc(a, b) {
  const va = extractVersionTuple(a);
  const vb = extractVersionTuple(b);
  if (vb[0] !== va[0]) return vb[0] - va[0];
  if (vb[1] !== va[1]) return vb[1] - va[1];
  return String(a).localeCompare(String(b));
}

function isPreviewModel(modelName) {
  return PREVIEW_OR_UNSTABLE_RE.test(String(modelName || ''));
}

function isFlashLiteModel(modelName) {
  return /-lite\b/i.test(String(modelName || ''));
}

function isNonChatModel(modelName) {
  return NON_CHAT_MODEL_RE.test(String(modelName || ''));
}

/**
 * listModels çıktısındaki her öğeyi (string veya metadata nesnesi) normalize eder.
 */
function normalizeDiscoveredEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const name = entry.trim().replace(/^models\//, '');
    if (!name) return null;
    return {
      name,
      supportedGenerationMethods: ['generateContent'],
      deprecated: false,
      description: '',
    };
  }
  if (typeof entry === 'object') {
    const name = String(entry.name || '').trim().replace(/^models\//, '');
    if (!name) return null;
    const methods = Array.isArray(entry.supportedGenerationMethods)
      ? entry.supportedGenerationMethods.map(String)
      : null;
    const desc = String(entry.description || '');
    const state = String(entry.state || entry.deprecationStatus || '').toUpperCase();
    const deprecated = Boolean(
      entry.deprecated === true ||
        entry.isDeprecated === true ||
        state === 'DEPRECATED' ||
        state === 'DISCONTINUED' ||
        (entry.deprecationDate && Date.parse(entry.deprecationDate) <= Date.now()) ||
        DEPRECATED_TEXT_RE.test(desc)
    );
    return {
      name,
      supportedGenerationMethods: methods,
      deprecated,
      description: desc,
    };
  }
  return null;
}

function compileAllowRegex(allowRegex) {
  if (allowRegex instanceof RegExp) return allowRegex;
  const src = String(allowRegex || DEFAULT_ALLOW_REGEX_STR).trim() || DEFAULT_ALLOW_REGEX_STR;
  try {
    return new RegExp(src, 'i');
  } catch {
    return new RegExp(DEFAULT_ALLOW_REGEX_STR, 'i');
  }
}

/**
 * listModels sonucunu Piyade AI kurallarına göre filtreler ve sıralar.
 */
function rankDiscoveredModels(
  rawModels = [],
  {
    explicitChain = [],
    primaryModel = null,
    primaryIsExplicit = true,
    fallbackModel = null,
    allowRegex = DEFAULT_ALLOW_REGEX_STR,
    previewLast = true,
    removedModels = new Set(),
  } = {}
) {
  const regex = compileAllowRegex(allowRegex);
  const cleanExplicitChain = parseModelChainEnv(explicitChain);
  const cleanPrimary = primaryModel ? String(primaryModel).trim().replace(/^models\//, '') : null;
  const cleanFallback = fallbackModel ? String(fallbackModel).trim().replace(/^models\//, '') : null;

  // 1. Kullanılabilir (generateContent destekleyen ve deprecated olmayan) modelleri topla
  const availableMap = new Map();
  for (const raw of Array.isArray(rawModels) ? rawModels : []) {
    const norm = normalizeDiscoveredEntry(raw);
    if (!norm) continue;
    if (removedModels.has(norm.name)) continue;
    if (norm.deprecated) continue;
    if (
      Array.isArray(norm.supportedGenerationMethods) &&
      !norm.supportedGenerationMethods.includes('generateContent')
    ) {
      continue;
    }
    if (!availableMap.has(norm.name)) {
      availableMap.set(norm.name, norm);
    }
  }

  // 2. AI_MODEL_CHAIN tanımlıysa önceliklidir (erişilebilir olanları sırasıyla al)
  if (cleanExplicitChain.length > 0) {
    const explicitAvailable = cleanExplicitChain.filter(
      (m) => availableMap.has(m) && !removedModels.has(m)
    );
    if (explicitAvailable.length > 0) {
      return explicitAvailable;
    }
  }

  // 3. İzinli (allowRegex + sohbet modeli) aday havuzunu oluştur
  const allowedPool = [];
  for (const name of availableMap.keys()) {
    if (isNonChatModel(name)) continue;
    if (regex.test(name)) {
      allowedPool.push(name);
    }
  }

  const ordered = [];
  const added = new Set();
  const pushUnique = (name) => {
    if (!name || added.has(name) || removedModels.has(name)) return;
    added.add(name);
    ordered.push(name);
  };

  // (1) Kullanıcının birincil seçimi (erişilebilirse ve açıkça seçilmişse veya önizleme değilse)
  if (cleanPrimary && availableMap.has(cleanPrimary) && !isNonChatModel(cleanPrimary)) {
    const primaryAllowed = regex.test(cleanPrimary) || primaryIsExplicit;
    if (primaryAllowed && (primaryIsExplicit || !previewLast || !isPreviewModel(cleanPrimary))) {
      pushUnique(cleanPrimary);
    }
  }

  // Havuzu kararlı (GA) vs önizleme olarak ayır
  const gaFlash = [];
  const gaFlashLite = [];
  const gaOther = [];
  const previewFlash = [];
  const previewFlashLite = [];
  const previewOther = [];

  for (const name of allowedPool) {
    if (added.has(name)) continue;
    const preview = isPreviewModel(name);
    const lite = isFlashLiteModel(name);
    const isFlash = /-flash\b|-flash-/i.test(name);

    if (preview) {
      if (lite) previewFlashLite.push(name);
      else if (isFlash) previewFlash.push(name);
      else previewOther.push(name);
    } else {
      if (lite) gaFlashLite.push(name);
      else if (isFlash) gaFlash.push(name);
      else gaOther.push(name);
    }
  }

  gaFlash.sort(compareVersionsDesc);
  gaFlashLite.sort(compareVersionsDesc);
  gaOther.sort(compareVersionsDesc);
  previewFlash.sort(compareVersionsDesc);
  previewFlashLite.sort(compareVersionsDesc);
  previewOther.sort(compareVersionsDesc);

  if (previewLast) {
    // (2) Kararlı (GA) en yeni Flash
    for (const m of gaFlash) pushUnique(m);
    // (3) Kararlı Flash-Lite
    for (const m of gaFlashLite) pushUnique(m);
    // (4) Kalan kararlı izinli modeller
    for (const m of gaOther) pushUnique(m);
    // Önizleme modelleri zincirin sonuna yakın (kullanıcı yedek seçtiyse diğer önizlemelerin önünde)
    if (cleanFallback && availableMap.has(cleanFallback) && !added.has(cleanFallback) && !isNonChatModel(cleanFallback) && regex.test(cleanFallback)) {
      pushUnique(cleanFallback);
    }
    for (const m of previewFlash) pushUnique(m);
    for (const m of previewFlashLite) pushUnique(m);
    for (const m of previewOther) pushUnique(m);
  } else {
    // AI_PREVIEW_LAST=false -> Flash (en yeni önce), ardından Flash-Lite, ardından diğerleri
    const allFlash = [...gaFlash, ...previewFlash].sort(compareVersionsDesc);
    const allLite = [...gaFlashLite, ...previewFlashLite].sort(compareVersionsDesc);
    const allOther = [...gaOther, ...previewOther].sort(compareVersionsDesc);
    for (const m of allFlash) pushUnique(m);
    for (const m of allLite) pushUnique(m);
    for (const m of allOther) pushUnique(m);
  }

  return ordered;
}

class ModelChainManager {
  constructor(options = {}) {
    this.now = options.nowFn || (() => Date.now());
    this.db = options.db || null;
    this.logger = options.logger || console;
    this.getConfig = options.getConfig || (() => options.config || {});

    this.chain = [];
    this.removedModels = new Set(); // 404 / model yok yüzünden zincirden çıkarılanlar
    this.removedAt = new Map();     // model -> çıkarılma zamanı (yaklaşık 6 saat sonra tekrar denenir)
    this.lastMissingLogKey = '';    // "Google'da yok" bilgi logunu tekrarlamamak için
    this.health = new Map();        // Map<modelName, HealthRecord>
    this.lastDiscoveryAt = null;
    this.lastDiscoveryOk = false;
    this.lastDiscoveryError = null;
    this.discoverySource = 'init';

    this._seedInitialChain();
  }

  _getCfg() {
    return this.getConfig() || {};
  }

  _getBreakerThreshold() {
    return Math.max(1, Number(this._getCfg().MODEL_BREAKER_THRESHOLD ?? 3));
  }

  _getBreakerOpenMs() {
    return Math.max(1000, Number(this._getCfg().MODEL_BREAKER_OPEN_MS ?? 20000));
  }

  _seedInitialChain() {
    const cfg = this._getCfg();
    const explicitChain = parseModelChainEnv(cfg.MODEL_CHAIN);
    if (explicitChain.length > 0) {
      this.chain = [...explicitChain];
      this.discoverySource = 'config_chain';
      this._ensureHealthRecords();
      return;
    }

    // Kalıcı önbellekten son bilinen kimliksiz model listesi varsa onu da değerlendir
    const cached = this.db?.getAiModelChainCache?.();
    const cachedModels = Array.isArray(cached?.models) ? parseModelChainEnv(cached.models) : [];

    const configured = parseModelChainEnv([cfg.CHAT_MODEL, cfg.FALLBACK_MODEL].filter(Boolean));
    const merged = [];
    const seen = new Set();
    for (const m of [...configured, ...cachedModels]) {
      if (!seen.has(m)) {
        seen.add(m);
        merged.push(m);
      }
    }

    this.chain = merged;
    this.discoverySource = cachedModels.length > 0 ? 'cache+config' : 'config';
    this._ensureHealthRecords();
  }

  _ensureHealthRecord(modelName) {
    const key = String(modelName || '').trim();
    if (!key) return null;
    if (!this.health.has(key)) {
      this.health.set(key, {
        model: key,
        attempts: [], // Son 20 deneme: { ok, errorClass, ttftMs, at }
        lastErrorClass: null,
        lastSuccessAt: null,
        lastFailureAt: 0,
        consecutiveBreakerErrors: 0,
        breakerOpenUntil: 0,
        halfOpenInFlight: false,
        rateLimitSkipUntil: 0,
      });
    }
    return this.health.get(key);
  }

  _ensureHealthRecords() {
    for (const m of this.chain) {
      this._ensureHealthRecord(m);
    }
  }

  /**
   * Sağlayıcının listModels çağrısıyla model zincirini günceller.
   * Başarısız olursa son bilinen zinciri (bellek veya DB önbelleği) korur.
   */
  async discover(provider) {
    const cfg = this._getCfg();
    const explicitChain = parseModelChainEnv(cfg.MODEL_CHAIN);

    if (!provider || typeof provider.listModels !== 'function') {
      this._seedInitialChain();
      return {
        ok: false,
        chain: [...this.chain],
        source: this.discoverySource,
        warning: this.chain.length < 2 ? 'Model zincirinde 2\'den az model var.' : null,
      };
    }

    try {
      // 404 nedeniyle çıkarılan modeller yaklaşık 6 saat sonra (bir sonraki keşifte) yeniden denenir
      this._pruneRemovedModels();
      const rawList = await provider.listModels({ timeoutMs: 12000, includeMetadata: true });
      const ranked = rankDiscoveredModels(rawList, {
        explicitChain,
        primaryModel: cfg.CHAT_MODEL || null,
        primaryIsExplicit: cfg.CHAT_MODEL_EXPLICIT !== false,
        fallbackModel: cfg.FALLBACK_MODEL || null,
        allowRegex: cfg.MODEL_ALLOW_REGEX || DEFAULT_ALLOW_REGEX_STR,
        previewLast: cfg.PREVIEW_LAST !== false,
        removedModels: this.removedModels,
      });

      if (ranked.length > 0) {
        this._logMissingConfiguredModels(rawList, cfg, explicitChain);
        this.chain = ranked;
        this.lastDiscoveryAt = this.now();
        this.lastDiscoveryOk = true;
        this.lastDiscoveryError = null;
        this.discoverySource = explicitChain.length > 0 ? 'explicit+listModels' : 'listModels';
        this._ensureHealthRecords();

        // Kimliksiz model listesini kalıcı önbelleğe yaz
        this.db?.setAiModelChainCache?.(this.chain, {
          updatedAt: this.lastDiscoveryAt,
          immediate: false,
        });

        let warning = null;
        if (this.chain.length < 2) {
          warning = `Model zincirinde yalnızca ${this.chain.length} kullanılabilir model var (${this.chain[0]}); tek modelle devam ediliyor.`;
          this.logger.warn(`[PİYADE AI MODEL UYARI] ${warning}`);
        }

        return { ok: true, chain: [...this.chain], source: this.discoverySource, warning };
      }

      // Keşif boş liste döndürdü -> mevcut/önbellekteki zinciri koru
      if (this.chain.length === 0) {
        this._seedInitialChain();
      }
      this.lastDiscoveryAt = this.now();
      this.lastDiscoveryOk = false;
      this.lastDiscoveryError = 'EMPTY_DISCOVERY';
      const warning = `Model keşfi uygun sohbet modeli döndürmedi; son bilinen zincir korunuyor (${this.chain.join(', ') || 'boş'}).`;
      this.logger.warn(`[PİYADE AI MODEL UYARI] ${warning}`);
      return { ok: false, chain: [...this.chain], source: this.discoverySource, warning };
    } catch (err) {
      // Keşif hatası -> son bilinen zinciri koru (asla çökme)
      if (this.chain.length === 0) {
        this._seedInitialChain();
      }
      this.lastDiscoveryAt = this.now();
      this.lastDiscoveryOk = false;
      this.lastDiscoveryError = err?.code || String(err?.status || 'DISCOVERY_ERROR');
      const warning = `Model keşfi başarısız (${this.lastDiscoveryError}); son bilinen zincir korunuyor (${this.chain.join(', ') || 'boş'}).`;
      this.logger.warn(`[PİYADE AI MODEL UYARI] ${warning}`);
      return { ok: false, chain: [...this.chain], source: this.discoverySource, warning };
    }
  }

  /**
   * 404 nedeniyle çıkarılan modelleri 5,5 saat sonra listeden siler (keşif 6 saatte bir çalışır).
   */
  _pruneRemovedModels() {
    const ttlMs = 5.5 * 60 * 60 * 1000;
    const now = this.now();
    for (const [name, at] of this.removedAt) {
      if (now - at >= ttlMs) {
        this.removedAt.delete(name);
        this.removedModels.delete(name);
      }
    }
  }

  /**
   * Yapılandırmada (env/önbellek/mevcut zincir) geçen ama Google'ın model listesinde olmayan modelleri
   * zincirden SESSİZCE çıkarır; yalnızca tek satır bilgi logu yazar (Discord uyarısı YOK).
   */
  _logMissingConfiguredModels(rawList, cfg, explicitChain) {
    const available = new Set();
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      const n = normalizeDiscoveredEntry(raw);
      if (n) available.add(n.name);
    }
    const configured = parseModelChainEnv([
      ...explicitChain,
      cfg.CHAT_MODEL,
      cfg.FALLBACK_MODEL,
      ...this.chain,
    ].filter(Boolean));
    const missing = configured.filter((m) => !available.has(m));
    const key = missing.join(',');
    if (missing.length > 0 && key !== this.lastMissingLogKey) {
      this.logger.info?.(`[PİYADE AI] Zincirden çıkarıldı (Google'da yok): ${missing.join(', ')}`);
    }
    this.lastMissingLogKey = key;
  }

  getChain() {
    return [...this.chain];
  }

  /**
   * 404 / bulunamayan modeli zincirden derhal çıkarır (yaklaşık 6 saat sonra keşifte tekrar denenir; uyarı YOK).
   */
  removeModel(modelName, reason = 'AUTH_OR_CONFIG') {
    const clean = String(modelName || '').trim().replace(/^models\//, '');
    if (!clean) return false;
    this.removedModels.add(clean);
    this.removedAt.set(clean, this.now());
    const before = this.chain.length;
    this.chain = this.chain.filter((m) => m !== clean);
    if (this.chain.length !== before) {
      this.logger.info?.(`[PİYADE AI] '${clean}' zincirden çıkarıldı (${reason}).`);
      this.db?.setAiModelChainCache?.(this.chain, { updatedAt: this.now(), immediate: false });
      return true;
    }
    return false;
  }

  /**
   * Model için başarı kaydı tutar; devre kesiciyi ve 429 atlama süresini kapatır.
   */
  recordSuccess(modelName, { ttftMs = null } = {}) {
    const rec = this._ensureHealthRecord(modelName);
    if (!rec) return;
    const now = this.now();
    rec.attempts.push({
      ok: true,
      errorClass: null,
      ttftMs: typeof ttftMs === 'number' && Number.isFinite(ttftMs) && ttftMs >= 0 ? Math.round(ttftMs) : null,
      at: now,
    });
    if (rec.attempts.length > 20) rec.attempts.shift();
    rec.lastSuccessAt = now;
    rec.consecutiveBreakerErrors = 0;
    rec.breakerOpenUntil = 0;
    rec.halfOpenInFlight = false;
    rec.rateLimitSkipUntil = 0;
  }

  /**
   * Model için hata kaydı tutar.
   * SAFETY_BLOCK ve ABORTED model sağlığına ve devre kesiciye SAYILMAZ!
   */
  recordFailure(modelName, errorClass, { retryAfterMs = null } = {}) {
    const rec = this._ensureHealthRecord(modelName);
    if (!rec) return;
    const policy = getErrorPolicy(errorClass);
    if (!policy.affectsModelHealth) {
      rec.halfOpenInFlight = false;
      return;
    }

    const now = this.now();
    rec.attempts.push({
      ok: false,
      errorClass,
      ttftMs: null,
      at: now,
    });
    if (rec.attempts.length > 20) rec.attempts.shift();
    rec.lastErrorClass = errorClass;
    rec.lastFailureAt = now;
    rec.halfOpenInFlight = false;

    if (policy.countsForBreaker) {
      rec.consecutiveBreakerErrors += 1;
      if (rec.consecutiveBreakerErrors >= this._getBreakerThreshold()) {
        rec.breakerOpenUntil = now + this._getBreakerOpenMs();
      }
    }

    if (errorClass === AI_ERROR_CLASSES.RATE_LIMITED) {
      const skipMs = retryAfterMs && retryAfterMs > 1000
        ? Math.min(60000, retryAfterMs)
        : 15000;
      rec.rateLimitSkipUntil = Math.max(rec.rateLimitSkipUntil, now + skipMs);
    }
  }

  /**
   * Modelin devre kesici durumunu döndürür: 'CLOSED' | 'HALF_OPEN' | 'OPEN' | 'RATE_LIMITED'
   */
  getBreakerState(modelName, nowMs = this.now()) {
    const rec = this._ensureHealthRecord(modelName);
    if (!rec) return 'CLOSED';
    if (rec.breakerOpenUntil > nowMs) return 'OPEN';
    if (rec.breakerOpenUntil > 0 && rec.breakerOpenUntil <= nowMs) return 'HALF_OPEN';
    if (rec.rateLimitSkipUntil > nowMs) return 'RATE_LIMITED';
    return 'CLOSED';
  }

  markHalfOpenTrial(modelName, active) {
    const rec = this._ensureHealthRecord(modelName);
    if (rec) rec.halfOpenInFlight = Boolean(active);
  }

  /**
   * İstek için denenebilecek modelleri sağlık ve devre kesici durumuna göre sıralar.
   * ÖNEMLİ: Hiçbir model sağlıklı görünmese bile ASLA boş dönüp ön ret yapmaz;
   * tüm modeller açık/atlamada ise en az yakın zamanda hata alan modeli başa koyar.
   */
  getOrderedCandidates({ exclude = null } = {}) {
    const now = this.now();
    const excludeSet = exclude instanceof Set ? exclude : new Set(Array.isArray(exclude) ? exclude : []);
    const activeChain = this.chain.filter((m) => !excludeSet.has(m));
    if (activeChain.length === 0) return [];

    const healthy = [];
    const halfOpen = [];
    const degraded = [];

    for (const model of activeChain) {
      const rec = this._ensureHealthRecord(model);
      const state = this.getBreakerState(model, now);
      if (state === 'CLOSED') {
        healthy.push(model);
      } else if (state === 'HALF_OPEN' && !rec.halfOpenInFlight) {
        halfOpen.push(model);
      } else {
        degraded.push({
          model,
          lastFailureAt: rec?.lastFailureAt || 0,
          breakerOpenUntil: rec?.breakerOpenUntil || 0,
        });
      }
    }

    // Sağlıksızlar arasında en az yakın zamanda hata alan öne gelir (yarım-açık veya acil yedek denemesi)
    degraded.sort((a, b) => {
      if (a.lastFailureAt !== b.lastFailureAt) return a.lastFailureAt - b.lastFailureAt;
      return a.breakerOpenUntil - b.breakerOpenUntil;
    });

    return [...healthy, ...halfOpen, ...degraded.map((d) => d.model)];
  }

  /**
   * Hedging için sıradaki sağlıklı (CLOSED veya HALF_OPEN) yedek modeli seçer.
   */
  getNextHealthyForHedge(exclude = new Set()) {
    const now = this.now();
    const excludeSet = exclude instanceof Set ? exclude : new Set(Array.isArray(exclude) ? exclude : []);
    for (const model of this.chain) {
      if (excludeSet.has(model)) continue;
      const rec = this._ensureHealthRecord(model);
      const state = this.getBreakerState(model, now);
      if (state === 'CLOSED' || (state === 'HALF_OPEN' && !rec.halfOpenInFlight)) {
        return model;
      }
    }
    return null;
  }

  /**
   * 60 sn'de bir hafif 1-token yoklama yapılacak YALNIZCA sağlıksız (devre kesicisi açık) modelleri döndürür.
   * Sağlıklı modellere ASLA ping atılmaz.
   */
  getUnhealthyModels(nowMs = this.now()) {
    const out = [];
    for (const model of this.chain) {
      const state = this.getBreakerState(model, nowMs);
      if (state === 'OPEN' || state === 'HALF_OPEN') {
        out.push(model);
      }
    }
    return out;
  }

  /**
   * Yalnızca sağlıksız (devre kesicisi açık/yarım-açık) modellere 1 token'lık hafif sağlık yoklaması yapar.
   */
  async probeUnhealthyModels(provider) {
    if (!provider) return { probed: [], recovered: [] };
    const unhealthy = this.getUnhealthyModels();
    if (unhealthy.length === 0) return { probed: [], recovered: [] };

    const probed = [];
    const recovered = [];

    for (const model of unhealthy) {
      probed.push(model);
      const start = this.now();
      try {
        if (typeof provider.probeModel === 'function') {
          await provider.probeModel(model, { timeoutMs: 6000 });
        } else if (typeof provider.generate === 'function') {
          await provider.generate({
            model,
            messages: [{ role: 'user', text: 'ok' }],
            maxOutputTokens: 1,
            timeoutMs: 6000,
            thinkingMode: 'off',
          });
        } else {
          continue;
        }
        this.recordSuccess(model, { ttftMs: Math.max(0, this.now() - start) });
        recovered.push(model);
      } catch {
        // Hâlâ sağlıksız: devre kesici süresini gereksiz uzatma, bir sonraki yoklamaya bırak
      }
    }

    return { probed, recovered };
  }

  /**
   * /ai durum ve saatlik özet için her modelin sağlık puanı + devre kesici özetini döndürür.
   */
  getHealthSnapshot(nowMs = this.now()) {
    return this.chain.map((model) => {
      const rec = this._ensureHealthRecord(model);
      const total = rec.attempts.length;
      const successes = rec.attempts.filter((a) => a.ok).length;
      const successRate = total > 0 ? Math.round((successes / total) * 100) : 100;
      const ttftVals = rec.attempts.filter((a) => typeof a.ttftMs === 'number').map((a) => a.ttftMs);
      const avgTtftMs =
        ttftVals.length > 0
          ? Math.round(ttftVals.reduce((s, v) => s + v, 0) / ttftVals.length)
          : null;
      const breakerState = this.getBreakerState(model, nowMs);
      const breakerRemainingSec =
        rec.breakerOpenUntil > nowMs ? Math.ceil((rec.breakerOpenUntil - nowMs) / 1000) : 0;

      return {
        model,
        attempts: total,
        successRate,
        lastErrorClass: rec.lastErrorClass,
        lastSuccessAt: rec.lastSuccessAt,
        avgTtftMs,
        breakerState,
        breakerRemainingSec,
      };
    });
  }
}

module.exports = {
  ModelChainManager,
  rankDiscoveredModels,
  parseModelChainEnv,
  extractVersionTuple,
  isPreviewModel,
  isFlashLiteModel,
  isNonChatModel,
  DEFAULT_ALLOW_REGEX_STR,
};
