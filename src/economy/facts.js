/**
 * Pi_COİN Bilgi Kartları Yükleyici (src/economy/facts.js)
 *
 * knowledge/lore/facts.json dosyasındaki onaylı 10 bilgi kartını yükler.
 * Yalnızca dosyadaki gerçek bilgileri kullanır, ek bilgi uydurmaz.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_FACTS_PATH = path.join(__dirname, '..', '..', 'knowledge', 'lore', 'facts.json');

let cachedFacts = null;

/**
 * Bilgi kartlarını diskten okur ve doğrular.
 */
function loadFacts(factsPath = DEFAULT_FACTS_PATH) {
  if (factsPath === DEFAULT_FACTS_PATH && Array.isArray(cachedFacts)) {
    return cachedFacts;
  }

  try {
    const raw = fs.readFileSync(factsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cleaned = parsed
      .filter((item) => item && typeof item === 'object' && item.id && item.tr && item.en)
      .map((item) => ({
        id: String(item.id),
        rarity: String(item.rarity || 'common'),
        tr: String(item.tr),
        en: String(item.en),
      }));

    if (factsPath === DEFAULT_FACTS_PATH) {
      cachedFacts = cleaned;
    }
    return cleaned;
  } catch {
    return [];
  }
}

/**
 * Rastgele bir bilgi kartı döndürür (lang: 'tr' | 'en').
 */
function getRandomFact(lang = 'tr', { excludeId = null, factsPath = DEFAULT_FACTS_PATH, rng = Math.random } = {}) {
  const list = loadFacts(factsPath);
  if (list.length === 0) return null;

  const pool = excludeId && list.length > 1 ? list.filter((f) => f.id !== excludeId) : list;
  const idx = Math.floor(Math.max(0, Math.min(0.999999999, rng())) * pool.length);
  const picked = pool[idx] || list[0];

  return {
    id: picked.id,
    rarity: picked.rarity,
    text: lang === 'en' ? picked.en : picked.tr,
    tr: picked.tr,
    en: picked.en,
  };
}

/**
 * Kayıtlı bilgi kartı sayısını döndürür.
 */
function getFactsCount(factsPath = DEFAULT_FACTS_PATH) {
  return loadFacts(factsPath).length;
}

/**
 * Önbelleği sıfırlar (testler için).
 */
function resetFactsCache() {
  cachedFacts = null;
}

module.exports = {
  DEFAULT_FACTS_PATH,
  loadFacts,
  getRandomFact,
  getFactsCount,
  resetFactsCache,
};
