/**
 * Piyade AI Bilgi Tabanı (RAG-lite) Yükleyici ve BM25/TF-IDF Erişim Motoru
 *
 * - knowledge/manual/*.md ve knowledge/generated/*.md dosyalarını açılışta belleğe yükler.
 * - Başlıklara (##) göre parçalara (chunk) böler.
 * - Türkçe/İngilizce karakter katlama, noktalama temizliği ve iki dilli eşanlamlı genişletme
 *   ile en ilgili en çok 4 parçayı (toplam <= 6000 karakter) seçer.
 * - /ai bilgi-yenile komutu ile bot yeniden başlatılmadan anında yenilenebilir.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_KNOWLEDGE_DIR = path.join(__dirname, '..', '..', 'knowledge');

const TR_CHAR_MAP = {
  ç: 'c', Ç: 'c',
  ğ: 'g', Ğ: 'g',
  ı: 'i', İ: 'i', I: 'i',
  ö: 'o', Ö: 'o',
  ş: 's', Ş: 's',
  ü: 'u', Ü: 'u',
};

// Sık kullanılan TR/EN durma kelimeleri (skor gürültüsünü azaltır)
const STOP_WORDS = new Set([
  've', 'veya', 'ile', 'icin', 'bir', 'bu', 'su', 'o', 'da', 'de', 'mi', 'mu', 'ne',
  'nasil', 'nedir', 'neler', 'nerede', 'kim', 'kime', 'hangi', 'var', 'yok', 'miyim',
  'ben', 'sen', 'biz', 'siz', 'onlar', 'bana', 'sana', 'olarak', 'gibi', 'ama', 'fakat',
  'the', 'and', 'or', 'for', 'to', 'of', 'in', 'on', 'at', 'is', 'are', 'am', 'be',
  'a', 'an', 'how', 'what', 'where', 'who', 'which', 'can', 'do', 'does', 'my', 'i',
  'you', 'we', 'they', 'it', 'this', 'that', 'with', 'from', 'about', 'me',
]);

// İki dilli sorgu genişletme sözlüğü (TR <-> EN çapraz sorgu isabetini artırır)
const BILINGUAL_SYNONYMS = {
  register: ['kayit', 'basvuru'],
  registration: ['kayit', 'basvuru'],
  kayit: ['register', 'registration', 'basvuru'],
  role: ['rol', 'roller'],
  roles: ['rol', 'roller'],
  rol: ['role', 'roles'],
  roller: ['role', 'roles'],
  voice: ['ses', 'kanal'],
  ses: ['voice'],
  room: ['oda', 'ozel'],
  rooms: ['oda', 'ozel'],
  private: ['ozel', 'gizli'],
  oda: ['room', 'rooms'],
  warning: ['uyari', 'ceza', 'kural'],
  warnings: ['uyari', 'ceza', 'kural'],
  uyari: ['warning', 'warnings', 'puan'],
  rule: ['kural', 'kurallar'],
  rules: ['kural', 'kurallar'],
  kural: ['rule', 'rules'],
  amnesty: ['af', 'otomatik'],
  af: ['amnesty', '30'],
  chat: ['sohbet'],
  sohbet: ['chat'],
  profile: ['profil', 'profilim'],
  profil: ['profile', 'profilim'],
  activity: ['aktivite', 'aktivitem'],
  aktivite: ['activity', 'aktivitem'],
  game: ['oyun'],
  games: ['oyun', 'oyunlar'],
  oyun: ['game', 'games'],
  language: ['dil'],
  dil: ['language'],
  legal: ['yasal', 'kvkk'],
  yasal: ['legal', 'kvkk'],
  report: ['bildir', 'ihlal'],
  bildir: ['report', 'ihlal'],
  memories: ['anilar', 'anilarimiz', 'galeri'],
  anilar: ['memories', 'galeri'],
  servers: ['sunucular', 'sunucularimiz'],
  sunucular: ['servers'],
  lounge: ['salon'],
  salon: ['lounge'],
  color: ['renk'],
  renk: ['color'],
  suspended: ['aski', 'askida'],
  aski: ['suspended'],
  shop: ['magaza', 'shopier'],
  store: ['magaza', 'shopier'],
  magaza: ['shop', 'store', 'shopier'],
  mobile: ['mobil', 'telefon'],
  mobil: ['mobile', 'oyun'],
  delete: ['silme', 'silinir'],
  silme: ['delete'],
  consent: ['onay', 'riza'],
  privacy: ['gizlilik', 'kvkk'],
  gizlilik: ['privacy', 'kvkk'],
};

/**
 * Türkçe/İngilizce arama metnini normalize eder.
 */
function normalizeText(raw) {
  return String(raw || '')
    .replace(/[çÇğĞıİIöÖşŞüÜ]/g, (ch) => TR_CHAR_MAP[ch] || ch)
    .toLowerCase()
    .replace(/[`*_~>#[\]()]/g, ' ')
    .replace(/[^a-z0-9/:\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Basit Türkçe/İngilizce ek soyucu (yalnızca arama eşleşmesi için).
 */
function lightStem(token) {
  let t = token;
  if (t.length <= 3) return t;
  // Basit Türkçe çoğul/hal ekleri
  const trSuffixes = ['larinin', 'lerinin', 'lardan', 'lerden', 'larin', 'lerin', 'larda', 'lerde', 'lara', 'lere', 'lari', 'leri', 'ndan', 'nden', 'sindan', 'sinden', 'daki', 'deki', 'taki', 'teki', 'dan', 'den', 'tan', 'ten', 'nin', 'nun', 'dir', 'tir', 'lar', 'ler', 'lik', 'luk', 'im', 'in', 'um', 'un'];
  for (const suf of trSuffixes) {
    if (t.length - suf.length >= 3 && t.endsWith(suf)) {
      t = t.slice(0, -suf.length);
      break;
    }
  }
  // Basit İngilizce çoğul/süreklilik ekleri
  if (t.length > 5 && t.endsWith('ing')) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith('es')) t = t.slice(0, -2);
  else if (t.length > 4 && t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
  return t;
}

/**
 * Metni arama token dizisine dönüştürür.
 */
function tokenizeForSearch(raw, { expandSynonyms = false } = {}) {
  const norm = normalizeText(raw);
  if (!norm) return [];
  const rawTokens = norm
    .split(/[\s-]+/)
    .map((tok) => tok.replace(/^\/+/, ''))
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));

  const out = [];
  for (const tok of rawTokens) {
    out.push(tok);
    const stem = lightStem(tok);
    if (stem && stem !== tok && stem.length >= 2) {
      out.push(stem);
    }
    if (expandSynonyms) {
      const syns = BILINGUAL_SYNONYMS[tok] || BILINGUAL_SYNONYMS[stem];
      if (Array.isArray(syns)) {
        for (const s of syns) out.push(s);
      }
    }
  }
  return out;
}

/**
 * Markdown dosyasındaki YAML benzeri üst bilgiyi (frontmatter) ayrıştırır.
 */
function parseFrontmatter(rawContent) {
  const text = String(rawContent || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: text };
  }
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === 'tags') {
      meta.tags = val
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
    } else if (key === 'core') {
      meta.core = val.toLowerCase() === 'true';
    } else {
      meta[key] = val;
    }
  }
  return { meta, body: match[2] };
}

/**
 * Tek bir markdown gövdesini '## ' başlıklarına göre parçalara (chunk) böler.
 */
function splitMarkdownToChunks(fileRelPath, rawContent) {
  const { meta, body } = parseFrontmatter(rawContent);
  const title = meta.title || path.basename(fileRelPath, '.md');
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  const lang = meta.lang || 'tr,en';
  const updated = meta.updated || null;
  const isCore = Boolean(meta.core);

  const lines = body.split(/\r?\n/);
  const sections = [];
  let currentHeading = title;
  let currentLines = [];

  for (const line of lines) {
    const hMatch = line.match(/^##\s+(.+)$/);
    if (hMatch) {
      if (currentLines.join('\n').trim()) {
        sections.push({ heading: currentHeading, text: currentLines.join('\n').trim() });
      }
      currentHeading = hMatch[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.join('\n').trim()) {
    sections.push({ heading: currentHeading, text: currentLines.join('\n').trim() });
  }

  return sections.map((sec, idx) => {
    const chunkId = `${fileRelPath}#${idx + 1}`;
    const fullText = `### ${sec.heading}\n${sec.text}`;
    const bodyTokens = tokenizeForSearch(sec.text);
    const headingTokens = tokenizeForSearch(`${title} ${sec.heading} ${tags.join(' ')}`);
    const termFreq = new Map();
    for (const tok of bodyTokens) {
      termFreq.set(tok, (termFreq.get(tok) || 0) + 1);
    }
    const headingTermSet = new Set(headingTokens);
    for (const tok of headingTokens) {
      termFreq.set(tok, (termFreq.get(tok) || 0) + 2);
    }

    return {
      id: chunkId,
      file: fileRelPath,
      title,
      heading: sec.heading,
      tags,
      lang,
      updated,
      isCore,
      text: fullText,
      normalizedText: normalizeText(`${title} ${sec.heading} ${tags.join(' ')} ${sec.text}`),
      tokenLength: Math.max(1, bodyTokens.length + headingTokens.length),
      termFreq,
      headingTermSet,
    };
  });
}

function listMarkdownFilesRecursive(dirPath, baseDir = dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFilesRecursive(full, baseDir));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push({
        fullPath: full,
        relPath: path.relative(baseDir, full).replace(/\\/g, '/'),
      });
    }
  }
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

class KnowledgeBase {
  constructor(options = {}) {
    this.knowledgeDir = options.knowledgeDir || DEFAULT_KNOWLEDGE_DIR;
    this.chunks = [];
    this.coreChunks = [];
    this.searchableChunks = [];
    this.docFreq = new Map();
    this.avgDocLen = 1;
    this.version = '00000000';
    this.loadedAt = null;
    this.roleDescriptionMap = new Map();
  }

  /**
   * knowledge/manual ve knowledge/generated altındaki tüm markdown dosyalarını belleğe yükler.
   */
  load() {
    const files = listMarkdownFilesRecursive(this.knowledgeDir);
    const hash = crypto.createHash('sha256');
    const allChunks = [];

    for (const f of files) {
      const content = fs.readFileSync(f.fullPath, 'utf8');
      hash.update(f.relPath);
      hash.update('\n');
      hash.update(content);
      allChunks.push(...splitMarkdownToChunks(f.relPath, content));
    }

    this.chunks = allChunks;
    this.coreChunks = allChunks.filter((c) => c.isCore);
    this.searchableChunks = allChunks.filter((c) => !c.isCore);

    // IDF (ters belge sıklığı) ve ortalama belge uzunluğu hesabı
    const df = new Map();
    let totalLen = 0;
    for (const chunk of this.searchableChunks) {
      totalLen += chunk.tokenLength;
      for (const term of chunk.termFreq.keys()) {
        df.set(term, (df.get(term) || 0) + 1);
      }
    }
    this.docFreq = df;
    this.avgDocLen =
      this.searchableChunks.length > 0 ? totalLen / this.searchableChunks.length : 1;
    this.version = hash.digest('hex').slice(0, 10);
    this.loadedAt = Date.now();
    this._extractRoleDescriptions();

    return this.getSummary();
  }

  /**
   * roles.md içindeki rol açıklamalarını roleReader için haritaya çıkarır.
   */
  _extractRoleDescriptions() {
    const map = new Map();
    for (const chunk of this.chunks) {
      if (!chunk.file.includes('roles.md')) continue;
      // Sadece Türkçe ana bölümü öncele, İngilizceyi ayrı sakla
      const isEnHeading = /\(EN\)/i.test(chunk.heading);
      for (const line of chunk.text.split(/\r?\n/)) {
        const m = line.match(/^-\s+\*\*(.+?)\*\*:\s+(.+)$/);
        if (!m) continue;
        const roleName = m[1].trim();
        const desc = m[2].trim();
        const normKey = normalizeText(roleName);
        const existing = map.get(normKey) || { name: roleName, tr: '', en: '' };
        if (isEnHeading) existing.en = desc;
        else existing.tr = desc;
        map.set(normKey, existing);
      }
    }
    this.roleDescriptionMap = map;
  }

  getRoleDescription(roleName, lang = 'tr') {
    const key = normalizeText(roleName);
    const exact = this.roleDescriptionMap.get(key);
    if (exact) {
      return lang === 'en' ? exact.en || exact.tr : exact.tr || exact.en;
    }
    // Kısmi isim eşleşmesi (ör. "Roblox" -> "Roblox Oyun Rolü")
    for (const [k, v] of this.roleDescriptionMap.entries()) {
      if (k.includes(key) || key.includes(k)) {
        return lang === 'en' ? v.en || v.tr : v.tr || v.en;
      }
    }
    return null;
  }

  getSummary() {
    return {
      version: this.version,
      chunkCount: this.chunks.length,
      coreCount: this.coreChunks.length,
      searchableCount: this.searchableChunks.length,
      loadedAt: this.loadedAt,
    };
  }

  /**
   * Her zaman dahil edilen kısa çekirdek topluluk tanıtım metnini döndürür.
   */
  getCoreContext(maxChars = 1400) {
    if (this.coreChunks.length === 0) return '';
    const joined = this.coreChunks.map((c) => c.text).join('\n\n');
    return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
  }

  /**
   * BM25 benzeri skorlama ile soruya en ilgili en çok topK (varsayılan 4) parçayı seçer.
   * Toplam uzunluk maxChars (6000) sınırını aşmaz. Skor minScore altındaysa parça dönmez.
   */
  search(query, { topK = 4, maxChars = 6000, minScore = 1.6 } = {}) {
    if (this.chunks.length === 0) {
      this.load();
    }

    const qTokens = tokenizeForSearch(query, { expandSynonyms: true });
    const rawQueryNorm = normalizeText(query);
    if (qTokens.length === 0) {
      return { chunks: [], totalChars: 0, topScore: 0, hasRelevantChunks: false };
    }

    const uniqueQueryTerms = [...new Set(qTokens)];
    const N = Math.max(1, this.searchableChunks.length);
    const k1 = 1.4;
    const b = 0.65;

    const scored = [];
    for (const chunk of this.searchableChunks) {
      let score = 0;
      let matchedTerms = 0;

      for (const term of uniqueQueryTerms) {
        const tf = chunk.termFreq.get(term) || 0;
        if (tf === 0) continue;
        matchedTerms += 1;
        const df = this.docFreq.get(term) || 1;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5)) + 0.35;
        const denom = tf + k1 * (1 - b + b * (chunk.tokenLength / this.avgDocLen));
        let termScore = idf * ((tf * (k1 + 1)) / denom);
        if (chunk.headingTermSet.has(term)) {
          termScore *= 1.45;
        }
        score += termScore;
      }

      // Tam komut adı eşleşmesi (ör. "/oyun", "/aktivitem", "/dil", "/profilim")
      const slashCmds = rawQueryNorm.match(/\/[a-z0-9_-]+/g) || [];
      for (const cmd of slashCmds) {
        if (chunk.normalizedText.includes(cmd)) {
          score += 3.5;
        }
      }

      // Çoklu anahtar kelime kapsama bonusu
      if (matchedTerms >= 2) {
        score += Math.min(2.5, matchedTerms * 0.45);
      }

      if (score >= minScore) {
        scored.push({ chunk, score });
      }
    }

    scored.sort((a, bItem) => bItem.score - a.score || a.chunk.id.localeCompare(bItem.chunk.id));

    const selected = [];
    let totalChars = 0;
    for (const item of scored) {
      if (selected.length >= topK) break;
      const chunkLen = item.chunk.text.length;
      if (totalChars + chunkLen > maxChars) {
        if (selected.length === 0 && maxChars > 200) {
          selected.push({
            ...item.chunk,
            text: `${item.chunk.text.slice(0, maxChars - 1)}…`,
            score: Number(item.score.toFixed(3)),
          });
          totalChars = maxChars;
        }
        continue;
      }
      selected.push({
        ...item.chunk,
        score: Number(item.score.toFixed(3)),
      });
      totalChars += chunkLen;
    }

    return {
      chunks: selected,
      totalChars,
      topScore: scored.length > 0 ? Number(scored[0].score.toFixed(3)) : 0,
      hasRelevantChunks: selected.length > 0,
    };
  }
}

const knowledgeBase = new KnowledgeBase();
module.exports = knowledgeBase;
module.exports.KnowledgeBase = KnowledgeBase;
module.exports.normalizeText = normalizeText;
module.exports.tokenizeForSearch = tokenizeForSearch;
