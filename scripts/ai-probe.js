/**
 * Piyade AI Canlı Sağlayıcı Ölçüm Betiği (npm run ai:probe)
 *
 * - Yalnızca elle çalıştırılır; 'npm test' kapsamına DAHİL DEĞİLDİR.
 * - Gerçek API anahtarı (AI_CHAT_API_KEY veya GEMINI_API_KEY) yoksa net bir mesajla çıkar.
 * - Yapılandırılmış/keşfedilmiş her model için 12 küçük Türkçe soruyla:
 *     * akışlı (streaming) + akışsız (generate)
 *     * düşünme kapalı ('off') vs varsayılan ('default')
 *   ölçümlerini yapar; başarı/UNAVAILABLE/429/TIMEOUT/diğer sayıları ile
 *   ilk-token ve toplam süre p50/p95 tablosunu üretir.
 * - Çıktıda API anahtarı, kullanıcı kimliği ve soru/cevap içeriği ASLA yazılmaz.
 */

require('dotenv').config();
const config = require('../config');
const { createProvider } = require('../src/ai/providers');
const { classifyProviderError, AI_ERROR_CLASSES } = require('../src/ai/errors');
const { rankDiscoveredModels, parseModelChainEnv } = require('../src/ai/modelChain');

// Kısa, kimliksiz Türkçe ölçüm soruları (içerik konsola yazılmaz)
const PROBE_PROMPTS = Object.freeze([
  'Merhaba, kendini bir cümleyle tanıt.',
  'Türkiye\'nin başkenti neresidir? Sadece tek cümle.',
  '12 ile 8 sayısının çarpımı kaçtır? Kısa yaz.',
  'JavaScript\'te const ile let arasındaki farkı tek cümlede özetle.',
  'Python\'da liste nasıl oluşturulur? Kısa bir örnek ver.',
  'Discord\'da özel alt başlık ne işe yarar? Tek cümle.',
  'İngilizce "iyi oyunlar" nasıl denir? Kısa yaz.',
  'Dünya\'nın uydusunun adı nedir?',
  'HTTP 503 hatası kısaca ne anlama gelir?',
  'Bir haftada kaç saat vardır? Kısa hesapla.',
  'HTML\'de başlık etiketi hangisidir? Tek cümle.',
  'İki cümlede düzenli uyku neden önemlidir?',
]);

/**
 * Sayı dizisinde p50/p95 gibi yüzdelik değerini hesaplar (en yakın sıra yöntemi).
 * @param {number[]} values
 * @param {number} percentile 0-100 arası
 * @returns {number|null}
 */
function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function fmtMs(val) {
  return val === null || val === undefined ? '-' : `${val}ms`;
}

function classifyBucket(err) {
  const cls = classifyProviderError(err);
  if (cls === AI_ERROR_CLASSES.OVERLOADED) return 'unavailable';
  if (cls === AI_ERROR_CLASSES.RATE_LIMITED) return 'rate429';
  if (
    cls === AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN ||
    cls === AI_ERROR_CLASSES.TIMEOUT_TOTAL ||
    cls === AI_ERROR_CLASSES.STALLED_STREAM
  ) {
    return 'timeout';
  }
  return 'other';
}

async function probeSingleModel(provider, model, { thinkingMode = 'off', mode = 'stream', prompts = PROBE_PROMPTS } = {}) {
  const stats = {
    model,
    mode,
    thinkingMode,
    total: prompts.length,
    ok: 0,
    unavailable: 0,
    rate429: 0,
    timeout: 0,
    other: 0,
    ttftSamples: [],
    totalSamples: [],
  };

  for (const prompt of prompts) {
    const start = Date.now();
    let firstTokenMs = null;

    try {
      const req = {
        model,
        systemPrompt: 'Kısa ve öz Türkçe yanıt ver.',
        messages: [{ role: 'user', text: prompt }],
        maxOutputTokens: 120,
        timeoutMs: 20000,
        firstTokenTimeoutMs: 12000,
        interChunkStallMs: 12000,
        thinkingMode,
      };

      if (mode === 'stream') {
        await provider.stream(req, () => {
          if (firstTokenMs === null) {
            firstTokenMs = Date.now() - start;
          }
        });
      } else {
        await provider.generate(req);
        firstTokenMs = Date.now() - start;
      }

      const elapsed = Date.now() - start;
      stats.ok += 1;
      stats.totalSamples.push(elapsed);
      if (firstTokenMs !== null) {
        stats.ttftSamples.push(firstTokenMs);
      }
    } catch (err) {
      const bucket = classifyBucket(err);
      stats[bucket] += 1;
    }
  }

  return {
    ...stats,
    ttftP50: computePercentile(stats.ttftSamples, 50),
    ttftP95: computePercentile(stats.ttftSamples, 95),
    totalP50: computePercentile(stats.totalSamples, 50),
    totalP95: computePercentile(stats.totalSamples, 95),
  };
}

function formatProbeReport(rows) {
  const header = [
    'Model'.padEnd(32),
    'Mod'.padEnd(8),
    'Think'.padEnd(8),
    'OK'.padStart(4),
    '503'.padStart(4),
    '429'.padStart(4),
    'T/O'.padStart(4),
    'Diğ'.padStart(4),
    'TTFT p50'.padStart(10),
    'TTFT p95'.padStart(10),
    'Top p50'.padStart(10),
    'Top p95'.padStart(10),
  ].join(' | ');
  const sep = '-'.repeat(header.length);
  const lines = [header, sep];

  for (const r of rows) {
    lines.push(
      [
        String(r.model).slice(0, 32).padEnd(32),
        String(r.mode).padEnd(8),
        String(r.thinkingMode).padEnd(8),
        String(r.ok).padStart(4),
        String(r.unavailable).padStart(4),
        String(r.rate429).padStart(4),
        String(r.timeout).padStart(4),
        String(r.other).padStart(4),
        fmtMs(r.ttftP50).padStart(10),
        fmtMs(r.ttftP95).padStart(10),
        fmtMs(r.totalP50).padStart(10),
        fmtMs(r.totalP95).padStart(10),
      ].join(' | ')
    );
  }
  return lines.join('\n');
}

async function runProbe() {
  const keyInfo = config.resolveAiChatApiKey(process.env);
  if (!keyInfo.apiKey) {
    console.log(
      '[AI PROBE] Atlandı: AI_CHAT_API_KEY veya GEMINI_API_KEY tanımlı değil. Gerçek ölçüm için anahtar tanımlayıp tekrar çalıştırın.'
    );
    process.exit(0);
  }

  const sepStatus = config.getAiKeySeparationStatus(process.env);
  console.log(`[AI PROBE] Anahtar kaynağı: ${keyInfo.source} (değer gizli).`);
  if (sepStatus.sharedWithProfanity) {
    console.log(`[AI PROBE] ${sepStatus.warningTr}`);
  }

  const provider = createProvider({
    providerName: 'gemini',
    apiKey: keyInfo.apiKey,
    timeoutMs: 25000,
  });

  // Yapılandırılmış modelleri belirle; mümkünse listModels ile doğrula
  const aiCfg = config.AI || {};
  const envChain = parseModelChainEnv(process.env.AI_MODEL_CHAIN);
  const configuredSet = new Set(
    [...envChain, aiCfg.CHAT_MODEL, aiCfg.FALLBACK_MODEL].filter(Boolean)
  );

  let targetModels = Array.from(configuredSet);
  try {
    const discovered = await provider.listModels({ timeoutMs: 12000, includeMetadata: true });
    const ranked = rankDiscoveredModels(discovered, {
      explicitChain: envChain,
      primaryModel: aiCfg.CHAT_MODEL,
      primaryIsExplicit: Boolean((process.env.AI_CHAT_MODEL || '').trim()),
      fallbackModel: aiCfg.FALLBACK_MODEL,
      allowRegex: aiCfg.MODEL_ALLOW_REGEX,
      previewLast: aiCfg.PREVIEW_LAST !== false,
    });
    if (ranked.length > 0) {
      // Yapılandırılmış + keşfedilen ilk 4 modeli ölç (makul süre için)
      const merged = new Set([...targetModels.filter((m) => ranked.includes(m)), ...ranked.slice(0, 4)]);
      targetModels = Array.from(merged).slice(0, 4);
    }
  } catch (err) {
    console.log(`[AI PROBE] Model keşfi alınamadı (${err?.code || err?.status || 'ERR'}); yapılandırılmış modeller deneniyor.`);
  }

  console.log(`[AI PROBE] Ölçülecek modeller (${targetModels.length}): ${targetModels.join(', ')}`);
  console.log(`[AI PROBE] Her model için 12 kısa istek (akışlı think=off, akışlı think=default, akışsız think=off) çalıştırılıyor (içerik loglanmaz)...`);

  const rows = [];
  for (const model of targetModels) {
    // 1) Akışlı + thinking off (12 istek)
    rows.push(await probeSingleModel(provider, model, { thinkingMode: 'off', mode: 'stream', prompts: PROBE_PROMPTS }));
    // 2) Akışlı + thinking default karşılaştırması (6 istek)
    rows.push(await probeSingleModel(provider, model, { thinkingMode: 'default', mode: 'stream', prompts: PROBE_PROMPTS.slice(0, 6) }));
    // 3) Akışsız + thinking off karşılaştırması (6 istek)
    rows.push(await probeSingleModel(provider, model, { thinkingMode: 'off', mode: 'generate', prompts: PROBE_PROMPTS.slice(0, 6) }));
  }

  console.log('\n[AI PROBE SONUÇ TABLOSU — KİMLİKSİZ]');
  console.log(formatProbeReport(rows));
  process.exit(0);
}

if (require.main === module) {
  runProbe().catch((err) => {
    console.error(`[AI PROBE HATA] (${err?.code || err?.status || 'ERR'})`);
    process.exit(1);
  });
}

module.exports = {
  PROBE_PROMPTS,
  computePercentile,
  formatProbeReport,
  probeSingleModel,
  runProbe,
};
