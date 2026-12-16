/**
 * Piyade AI Hata Sınıflandırıcı ve Dürüst Kullanıcı Mesajları (src/ai/errors.js)
 *
 * - Sağlayıcıdan (Gemini vb.) gelen tüm hataları tek bir standart sınıfa indirger.
 * - Her sınıf için yeniden deneme politikası, sıradaki modele geçiş stratejisi,
 *   model sağlığına etkisi, Developer uyarısı gerekliliği ve iki dilli (TR/EN)
 *   dürüst kullanıcı mesajlarını üretir.
 * - KURAL: AUTH_OR_CONFIG ve BAD_REQUEST hatalarında kullanıcıya ASLA "yoğunluk"
 *   mesajı gösterilmez.
 */

const AI_ERROR_CLASSES = Object.freeze({
  OVERLOADED: 'OVERLOADED',
  RATE_LIMITED: 'RATE_LIMITED',
  TIMEOUT_FIRST_TOKEN: 'TIMEOUT_FIRST_TOKEN',
  TIMEOUT_TOTAL: 'TIMEOUT_TOTAL',
  STALLED_STREAM: 'STALLED_STREAM',
  SAFETY_BLOCK: 'SAFETY_BLOCK',
  BAD_REQUEST: 'BAD_REQUEST',
  AUTH_OR_CONFIG: 'AUTH_OR_CONFIG',
  NETWORK: 'NETWORK',
  ABORTED: 'ABORTED',
  UNKNOWN: 'UNKNOWN',
});

const THINKING_ERROR_PATTERN = /thinking|thinkingConfig|thinking_config|thinkingBudget|thinking_budget|thinkingLevel|thinking_level/i;
const MODEL_NOT_FOUND_PATTERN = /not\s+found|not\s+supported\s+for\s+generateContent|model.*does\s+not\s+exist|NOT_FOUND/i;
const NETWORK_CODE_SET = new Set([
  'NETWORK_ERROR',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'FETCH_FAILED',
]);

/**
 * Bir hatanın düşünme (thinkingConfig) alanı desteklenmediği için oluşan HTTP 400 hatası olup olmadığını saptar.
 * @param {any} err
 * @returns {boolean}
 */
function isThinkingUnsupportedError(err) {
  if (!err) return false;
  const status = Number(err.status || 0);
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '');
  if (status !== 400 && code !== 'INVALID_ARGUMENT' && code !== 'HTTP_400') return false;
  return THINKING_ERROR_PATTERN.test(msg);
}

/**
 * Bir hatanın model bulunamadı / generateContent desteklemiyor (404 / NOT_FOUND) hatası olup olmadığını saptar.
 * @param {any} err
 * @returns {boolean}
 */
function isModelNotFoundError(err) {
  if (!err) return false;
  const status = Number(err.status || 0);
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '');
  if (status === 404 || code === 'NOT_FOUND' || code === 'HTTP_404') return true;
  return MODEL_NOT_FOUND_PATTERN.test(msg);
}

/**
 * Hata nesnesinden (varsa) Retry-After milisaniye değerini çıkarır.
 * @param {any} err
 * @returns {number|null}
 */
function extractRetryAfterMs(err) {
  if (!err) return null;
  if (typeof err.retryAfterMs === 'number' && Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0) {
    return Math.round(err.retryAfterMs);
  }
  if (typeof err.retryAfter === 'number' && Number.isFinite(err.retryAfter) && err.retryAfter > 0) {
    return err.retryAfter < 1000 ? Math.round(err.retryAfter * 1000) : Math.round(err.retryAfter);
  }
  return null;
}

/**
 * Sağlayıcı hatasını tek standart sınıfa çevirir.
 * @param {any} err
 * @returns {string} AI_ERROR_CLASSES değerlerinden biri
 */
function classifyProviderError(err) {
  if (!err) return AI_ERROR_CLASSES.UNKNOWN;

  // Önceden sınıflandırılmışsa doğrudan kullan
  if (err.errorClass && Object.prototype.hasOwnProperty.call(AI_ERROR_CLASSES, err.errorClass)) {
    return err.errorClass;
  }

  const code = String(err.code || '').toUpperCase();
  const status = Number(err.status || 0);
  const msg = String(err.message || '');
  const causeCode = String(err.cause?.code || '').toUpperCase();

  // Kullanıcı/sistem iptali (Yeni Konu, Bitir, hedge kaybedeni vb.)
  if (
    code === 'ABORTED' ||
    code === 'USER_CANCELLED' ||
    code === 'HEDGE_CANCELLED' ||
    (err.name === 'AbortError' && !/TIMEOUT|STALL/i.test(msg))
  ) {
    return AI_ERROR_CLASSES.ABORTED;
  }

  // Güvenlik engeli
  if (code === 'SAFETY_BLOCK' || err.blocked === true) {
    return AI_ERROR_CLASSES.SAFETY_BLOCK;
  }

  // Özel zaman aşımı ve akış duraksaması kodları
  if (code === 'TIMEOUT_FIRST_TOKEN') return AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN;
  if (code === 'STALLED_STREAM') return AI_ERROR_CLASSES.STALLED_STREAM;
  if (code === 'TIMEOUT_TOTAL' || code === 'TIMEOUT' || status === 504) {
    return AI_ERROR_CLASSES.TIMEOUT_TOTAL;
  }

  // Kota / hız sınırı (429)
  if (
    status === 429 ||
    code === 'RESOURCE_EXHAUSTED' ||
    code === 'HTTP_429' ||
    /rate\s*limit|quota\s*exceeded|RESOURCE_EXHAUSTED/i.test(msg)
  ) {
    return AI_ERROR_CLASSES.RATE_LIMITED;
  }

  // Yetki, anahtar veya model yapılandırma hatası (401/403/404)
  if (
    status === 401 ||
    status === 403 ||
    status === 404 ||
    code === 'MISSING_API_KEY' ||
    code === 'NO_PROVIDER' ||
    code === 'UNAUTHENTICATED' ||
    code === 'PERMISSION_DENIED' ||
    code === 'NOT_FOUND' ||
    code === 'HTTP_401' ||
    code === 'HTTP_403' ||
    code === 'HTTP_404' ||
    MODEL_NOT_FOUND_PATTERN.test(msg) ||
    /api\s*key.*invalid|permission\s*denied/i.test(msg)
  ) {
    return AI_ERROR_CLASSES.AUTH_OR_CONFIG;
  }

  // Geçersiz istek (400)
  if (status === 400 || code === 'INVALID_ARGUMENT' || code === 'HTTP_400') {
    return AI_ERROR_CLASSES.BAD_REQUEST;
  }

  // Sunucu aşırı yükü / geçici kesinti (500/502/503)
  if (
    status === 503 ||
    status === 502 ||
    status === 500 ||
    code === 'UNAVAILABLE' ||
    code === 'OVERLOADED' ||
    code === 'INTERNAL' ||
    code === 'HTTP_503' ||
    code === 'HTTP_502' ||
    code === 'HTTP_500' ||
    /overloaded|service\s*unavailable|high\s*demand/i.test(msg)
  ) {
    return AI_ERROR_CLASSES.OVERLOADED;
  }

  // Ağ / bağlantı kopmaları
  if (
    NETWORK_CODE_SET.has(code) ||
    NETWORK_CODE_SET.has(causeCode) ||
    /fetch\s*failed|network|socket|econnreset|enotfound|econnrefused|etimedout/i.test(msg)
  ) {
    return AI_ERROR_CLASSES.NETWORK;
  }

  return AI_ERROR_CLASSES.UNKNOWN;
}

/**
 * Her hata sınıfı için standart politika döner:
 * - retryable: zincirde veya tur içinde tekrar denenebilir mi
 * - nextModelAction: 'immediate_next' | 'retry_after_or_skip' | 'drop_model_and_next' | 'stop'
 * - affectsModelHealth: modelin sağlık puanına yazılır mı
 * - countsForBreaker: model devre kesicisinin ardışık hata sayacına girer mi
 * - needsDeveloperAlert: Developer'a saatlik kimliksiz uyarı gerekir mi
 */
function getErrorPolicy(errClass, err = null) {
  switch (errClass) {
    case AI_ERROR_CLASSES.OVERLOADED:
      return {
        errorClass: errClass,
        retryable: true,
        nextModelAction: 'immediate_next',
        affectsModelHealth: true,
        countsForBreaker: true,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN:
      return {
        errorClass: errClass,
        retryable: true,
        nextModelAction: 'immediate_next',
        affectsModelHealth: true,
        countsForBreaker: true,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.STALLED_STREAM:
      return {
        errorClass: errClass,
        retryable: true,
        nextModelAction: 'immediate_next',
        affectsModelHealth: true,
        countsForBreaker: true,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.TIMEOUT_TOTAL:
      return {
        errorClass: errClass,
        retryable: true,
        nextModelAction: 'immediate_next',
        affectsModelHealth: true,
        countsForBreaker: true,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.NETWORK:
      return {
        errorClass: errClass,
        retryable: true,
        nextModelAction: 'immediate_next',
        affectsModelHealth: true,
        countsForBreaker: false,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.RATE_LIMITED:
      return {
        errorClass: errClass,
        retryable: true,
        nextModelAction: 'retry_after_or_skip',
        affectsModelHealth: true,
        countsForBreaker: false,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.AUTH_OR_CONFIG: {
      const modelMissing = isModelNotFoundError(err);
      return {
        errorClass: errClass,
        retryable: modelMissing,
        nextModelAction: modelMissing ? 'drop_model_and_next' : 'stop',
        affectsModelHealth: true,
        countsForBreaker: false,
        // 404 (model yok) sessizce zincirden çıkarılır; yalnızca anahtar/yetki (401/403) sorunlarında uyarı gerekir
        needsDeveloperAlert: !modelMissing,
      };
    }
    case AI_ERROR_CLASSES.BAD_REQUEST:
      return {
        errorClass: errClass,
        retryable: false,
        nextModelAction: 'stop',
        affectsModelHealth: false,
        countsForBreaker: false,
        needsDeveloperAlert: true,
      };
    case AI_ERROR_CLASSES.SAFETY_BLOCK:
      return {
        errorClass: errClass,
        retryable: false,
        nextModelAction: 'stop',
        affectsModelHealth: false,
        countsForBreaker: false,
        needsDeveloperAlert: false,
      };
    case AI_ERROR_CLASSES.ABORTED:
      return {
        errorClass: errClass,
        retryable: false,
        nextModelAction: 'stop',
        affectsModelHealth: false,
        countsForBreaker: false,
        needsDeveloperAlert: false,
      };
    default:
      return {
        errorClass: AI_ERROR_CLASSES.UNKNOWN,
        retryable: true,
        nextModelAction: 'immediate_next',
        affectsModelHealth: true,
        countsForBreaker: false,
        needsDeveloperAlert: false,
      };
  }
}

/**
 * Kullanıcıya gösterilecek dürüst, iki dilli (TR/EN) hata metnini üretir.
 * - AUTH_OR_CONFIG ve BAD_REQUEST ASLA "yoğunluk" veya geçici servis hatası gibi gösterilmez.
 * - Hiçbir mesajda sunucu yoğunluğu ima eden "yoğunluk" kelimesi kullanılmaz.
 */
function getUserMessageForError(errClass, { lang = 'tr', retryAfterMs = null, withRetryHint = false } = {}) {
  const isEn = lang === 'en';

  if (errClass === AI_ERROR_CLASSES.AUTH_OR_CONFIG || errClass === AI_ERROR_CLASSES.BAD_REQUEST) {
    return isEn
      ? '⚠️ Piyade AI is currently experiencing a configuration issue, staff have been notified.'
      : '⚠️ Piyade AI şu an yapılandırma sorunu yaşıyor, yetkililere haber verildi.';
  }

  if (errClass === AI_ERROR_CLASSES.SAFETY_BLOCK) {
    return isEn
      ? '🛡️ I cannot respond to this request due to safety guidelines.'
      : '🛡️ Güvenlik kuralları gereği bu isteğe yanıt veremiyorum.';
  }

  if (errClass === AI_ERROR_CLASSES.RATE_LIMITED) {
    const mins = Math.max(1, Math.ceil(Number(retryAfterMs || 60000) / 60000));
    if (withRetryHint) {
      return isEn
        ? `⏳ Rate limit reached, try again in ${mins} min. Your message is saved; you can click **Tekrar Dene / Try Again** shortly.`
        : `⏳ Kullanım sınırına ulaşıldı, ${mins} dk sonra tekrar dene. Mesajın duruyor; biraz sonra **Tekrar Dene** düğmesine basabilirsin.`;
    }
    return isEn
      ? `⏳ Rate limit reached, please try again in ${mins} min.`
      : `⏳ Kullanım sınırına ulaşıldı, ${mins} dk sonra tekrar dene.`;
  }

  if (withRetryHint) {
    return isEn
      ? '😕 I couldn\'t get a response right now — Google\'s AI service is currently not responding. Your message is still here; you can click **Try Again** shortly.'
      : '😕 Şu an yanıt alamadım — Google\'ın yapay zeka servisi şu an yanıt vermiyor. Mesajın duruyor; biraz sonra **Tekrar Dene** düğmesine basabilirsin.';
  }

  return isEn
    ? '⏳ Google\'s AI service is currently not responding. Please try again shortly.'
    : '⏳ Google\'ın yapay zeka servisi şu an yanıt vermiyor. Lütfen biraz sonra tekrar dene.';
}

/**
 * Arka planda otomatik yeniden deneme yapılırken gösterilen dürüst durum mesajı.
 */
function getAutoRetryProgressMessage(round, totalRounds, lang = 'tr') {
  const isEn = lang === 'en';
  if (isEn) {
    return `⏳ Google's AI service is responding slowly, automatically retrying… (${round}/${totalRounds})`;
  }
  return `⏳ Google'ın yapay zeka servisi yavaş yanıt veriyor, otomatik olarak yeniden deniyorum… (${round}/${totalRounds})`;
}

/**
 * Akış ortasında duraksama sonrası baştan üretim göstergesi.
 */
function getRegeneratingMessage(lang = 'tr') {
  return lang === 'en'
    ? '🔄 Response stalled, regenerating from scratch…'
    : '🔄 Yanıt duraksadı, baştan yeniden üretiliyor…';
}

module.exports = {
  AI_ERROR_CLASSES,
  classifyProviderError,
  getErrorPolicy,
  getUserMessageForError,
  getAutoRetryProgressMessage,
  getRegeneratingMessage,
  isThinkingUnsupportedError,
  isModelNotFoundError,
  extractRetryAfterMs,
};
