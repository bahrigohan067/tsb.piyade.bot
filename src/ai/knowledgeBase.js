/**
 * Piyade AI Bilgi Tabanı (RAG-lite) Yükleyici ve BM25/TF-IDF Erişim Motoru
 *
 * - knowledge/manual/*.md ve knowledge/generated/*.md dosyalarını açılışta belleğe yükler.
 * - Başlıklara (##) göre parçalara (chunk) böler ve frontmatter içindeki audience
 *   ('public' | 'registered' | 'unregistered' | 'staff' | 'management' | 'developer')
 *   alanını ZORUNLU süzgeç olarak uygular (fail-closed: yetki verilmezse yalnızca public).
 * - {{SITE}} ve {{GUILD}} yer tutucularını çalışma zamanındaki SITE_BASE_URL ve GUILD_ID
 *   değerleriyle anlık olarak değiştirir.
 * - /ai bilgi-yenile komutu ile bot yeniden başlatılmadan anında yenilenebilir.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const config = require('../../config');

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
  'nasil', 'nedir', 'neler', 'nerede', 'kim', 'kime', 'hangi', 'kac', 'var', 'yok', 'miyim',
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
  warning: ['uyari', 'ceza', 'kural', 'puan'],
  warnings: ['uyari', 'ceza', 'kural', 'puan'],
  uyari: ['warning', 'warnings', 'puan', 'ceza'],
  rule: ['kural', 'kurallar'],
  rules: ['kural', 'kurallar'],
  kural: ['rule', 'rules'],
  kurallar: ['rule', 'rules'],
  amnesty: ['af', 'otomatik', 'sifirlanir'],
  af: ['amnesty', '30', 'ay'],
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
  color: ['renk', 'rengi', 'rol'],
  renk: ['color', 'rengi', 'rol'],
  rengi: ['renk', 'color', 'rol', 'istek'],
  reng: ['renk', 'color', 'rol', 'istek'],
  website: ['site', 'web', 'anasayfa', 'kurallar', 'profil', 'sohbet'],
  site: ['website', 'web', 'sayfa'],
  link: ['links', 'baglanti', 'adres'],
  links: ['link', 'baglanti', 'adres', 'site'],
  suspended: ['aski', 'askida'],
  aski: ['suspended'],
  shop: ['magaza', 'shopier', 'satis'],
  store: ['magaza', 'shopier', 'satis'],
  magaza: ['shop', 'store', 'shopier'],
  satis: ['sales', 'robux', 'grup'],
  sales: ['satis', 'robux'],
  mobile: ['mobil', 'telefon'],
  mobil: ['mobile', 'oyun'],
  delete: ['silme', 'silinir'],
  silme: ['delete'],
  consent: ['onay', 'riza'],
  privacy: ['gizlilik', 'kvkk'],
  gizlilik: ['privacy', 'kvkk'],
  feedback: ['geri', 'bildirim', 'oneri', 'etiket'],
  oneri: ['feedback', 'geri', 'bildirim'],
  duyuru: ['announcement', 'announcements', 'etkinlik'],
  announcement: ['duyuru', 'etkinlik'],
  announcements: ['duyuru', 'etkinlik'],
  medya: ['media', 'fotograf', 'video'],
  media: ['medya', 'photo', 'video'],
  komut: ['command', 'commands', 'slash'],
  command: ['komut', 'slash'],
  commands: ['komut', 'slash'],
  sayi: ['counting', 'sayma'],
  counting: ['sayi', 'say'],
  onsoz: ['intro', 'introduction', 'tanitim'],
  intro: ['onsoz', 'tanitim'],
  introduction: ['onsoz', 'tanitim'],
  yetkili: ['staff', 'alim'],
  staff: ['yetkili'],
  timeout: ['zaman', 'asimi', 'susturma'],
  ban: ['yasak', 'kalici', 'permanent'],
  yasakli: ['restricted', 'yasak'],
  puan: ['point', 'points', 'kademe'],
  point: ['puan', 'kademe'],
  points: ['puan', 'kademe'],
  reklam: ['advertising', 'm2'],
  advertising: ['reklam', 'm2'],
  taciz: ['harassment', 'm4'],
  harassment: ['taciz', 'm4'],
  irkcilik: ['racism', 'm11'],
  racism: ['irkcilik', 'm11'],
  hile: ['cheat', 'yazilim', 'm13'],
  cheat: ['hile', 'm13'],
  spam: ['d2', 'd3'],
  channel: ['kanal', 'kanallar'],
  channels: ['kanal', 'kanallar'],
  kanal: ['channel', 'channels'],
  borsa: ['market', 'exchange', 'hisse', 'pi_coin', 'ekonomi'],
  market: ['borsa', 'exchange', 'stock', 'pi_coin', 'economy'],
  exchange: ['borsa', 'market', 'stock', 'pi_coin'],
  hisse: ['stock', 'stocks', 'borsa', 'varlik', 'tavsiye'],
  stock: ['hisse', 'borsa', 'market', 'advice'],
  ekonomi: ['economy', 'pi_coin', 'cuzdan', 'borsa'],
  economy: ['ekonomi', 'pi_coin', 'wallet', 'market'],
  cuzdan: ['wallet', 'bakiye', 'pi_coin'],
  wallet: ['cuzdan', 'balance', 'pi_coin'],
  gunluk: ['daily', 'odul', 'seri'],
  daily: ['gunluk', 'reward', 'streak'],
  sans: ['games', 'slot', 'blackjack', 'roket', 'mayin', 'cark', 'piyango', 'duello', 'kazikazan', 'rtp'],
  kazikazan: ['scratch', 'bilet', 'carpan', 'sans', 'kazi'],
  kazi: ['kazikazan', 'scratch', 'bilet', 'sans'],
  scratch: ['kazikazan', 'ticket', 'multiplier', 'games'],
  roket: ['rocket', 'crash', 'sans'],
  rocket: ['roket', 'crash', 'games'],
  mayin: ['mines', 'sans'],
  mines: ['mayin', 'games'],
  cark: ['wheel', 'bedava', 'dilim', 'sans'],
  wheel: ['cark', 'free', 'slice', 'games'],
  dilim: ['slice', 'cark', 'wheel'],
  slice: ['dilim', 'wheel', 'cark'],
  piyango: ['lottery', 'bilet', 'rollover'],
  lottery: ['piyango', 'ticket', 'rollover'],
  duello: ['duel', 'bildirim', 'sans'],
  duel: ['duello', 'notification', 'games'],
  bildirim: ['notification', 'duello', 'transfer', 'piyango'],
  notification: ['bildirim', 'duel', 'transfer', 'lottery'],
  zarar: ['pnl', 'bakiye', 'transferler', 'ekonomi'],
  pnl: ['zarar', 'bakiye', 'balance', 'economy'],
  iflas: ['bankrupt', 'bankruptcy', 'kurtarma', 'yardim', 'gunluk'],
  bankrupt: ['iflas', 'bankruptcy', 'recovery', 'help', 'daily'],
  bankruptcy: ['iflas', 'bankrupt', 'recovery'],
  tavan: ['cap', 'payout', '5000000', 'odeme'],
  cap: ['tavan', 'payout', 'limit'],
  bahis: ['bet', 'cuzdan', 'hepsi', 'sans'],
  bet: ['bahis', 'wallet', 'all', 'games'],
  temettu: ['dividend', 'pazar', 'borsa'],
  dividend: ['temettu', 'sunday', 'market'],
  dogrula: ['verify', 'proof', 'hmac', 'kanitlanabilir'],
  verify: ['dogrula', 'proof', 'hmac', 'provably'],
  tavsiye: ['advice', 'hisse', 'borsa', 'rastgele'],
  advice: ['tavsiye', 'stock', 'market', 'random'],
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
  const trSuffixes = ['larinin', 'lerinin', 'lardan', 'lerden', 'larin', 'lerin', 'larda', 'lerde', 'lara', 'lere', 'lari', 'leri', 'ndan', 'nden', 'sindan', 'sinden', 'daki', 'deki', 'taki', 'teki', 'dan', 'den', 'tan', 'ten', 'nin', 'nun', 'dir', 'tir', 'lar', 'ler', 'lik', 'luk', 'im', 'in', 'um', 'un'];
  for (const suf of trSuffixes) {
    if (t.length - suf.length >= 3 && t.endsWith(suf)) {
      t = t.slice(0, -suf.length);
      break;
    }
  }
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
 * Audience erişim denetimi (fail-closed: viewerAccess yoksa yalnızca herkese açık parçalar).
 */
function isChunkAudiencePermitted(audience, viewerAccess = null) {
  const aud = String(audience || 'public').trim().toLowerCase();
  if (aud === 'public' || aud === 'registered' || aud === 'unregistered') {
    return true;
  }
  if (!viewerAccess) return false;
  if (aud === 'staff') {
    return Boolean(viewerAccess.isStaff || viewerAccess.isManagement || viewerAccess.isDeveloper);
  }
  if (aud === 'management') {
    return Boolean(viewerAccess.isManagement || viewerAccess.isDeveloper);
  }
  if (aud === 'developer') {
    return Boolean(viewerAccess.isDeveloper);
  }
  return false;
}

function resolveKbPlaceholders(text, { siteBaseUrl = null, guildId = null, managementGuildId = null } = {}) {
  const base = String(
    siteBaseUrl ||
      config.AI?.SITE_BASE_URL ||
      process.env.SITE_BASE_URL ||
      process.env.AI_SITE_URL ||
      process.env.SITE_URL ||
      'https://piyade-team-tsb.up.railway.app'
  )
    .trim()
    .replace(/\/+$/, '');
  const gid = String(guildId || config.GUILD_ID || '1559313292651008040').trim();
  const mgmtGid = String(managementGuildId || config.MANAGEMENT_GUILD_ID || '1581738878061256948').trim();
  return String(text || '')
    .replace(/\{\{SITE\}\}/g, base)
    .replace(/\{\{GUILD\}\}/g, gid)
    .replace(/\{\{MGMT_GUILD\}\}/g, mgmtGid);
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
    } else if (key === 'audience') {
      meta.audience = val.toLowerCase();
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
  const audience = String(meta.audience || 'public').toLowerCase();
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
    const rawFullText = `### ${sec.heading}\n${sec.text}`;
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
      order: idx + 1,
      file: fileRelPath,
      title,
      heading: sec.heading,
      tags,
      lang,
      audience,
      updated,
      isCore,
      rawText: rawFullText,
      text: resolveKbPlaceholders(rawFullText),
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
    this.getSiteBaseUrl = options.getSiteBaseUrl || null;
    this.getGuildId = options.getGuildId || null;
    this.getManagementGuildId = options.getManagementGuildId || null;
    this.chunks = [];
    this.coreChunks = [];
    this.searchableChunks = [];
    this.docFreq = new Map();
    this.avgDocLen = 1;
    this.version = '00000000';
    this.loadedAt = null;
    this.roleDescriptionMap = new Map();
  }

  _placeholderOpts(override = {}) {
    return {
      siteBaseUrl: override.siteBaseUrl || (this.getSiteBaseUrl ? this.getSiteBaseUrl() : null),
      guildId: override.guildId || (this.getGuildId ? this.getGuildId() : null),
      managementGuildId:
        override.managementGuildId || (this.getManagementGuildId ? this.getManagementGuildId() : null),
    };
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
    this.coreChunks = allChunks.filter((c) => c.isCore && c.audience === 'public');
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
    for (const [k, v] of this.roleDescriptionMap.entries()) {
      if (k.includes(key) || key.includes(k)) {
        return lang === 'en' ? v.en || v.tr : v.tr || v.en;
      }
    }
    return null;
  }

  getAudienceStats() {
    const byAudience = { public: 0, staff: 0, management: 0, developer: 0 };
    for (const c of this.chunks) {
      const aud = c.audience || 'public';
      if (aud === 'staff') byAudience.staff += 1;
      else if (aud === 'management') byAudience.management += 1;
      else if (aud === 'developer') byAudience.developer += 1;
      else byAudience.public += 1;
    }
    return {
      total: this.chunks.length,
      byAudience,
    };
  }

  getSummary() {
    const aud = this.getAudienceStats();
    return {
      version: this.version,
      chunkCount: this.chunks.length,
      coreCount: this.coreChunks.length,
      searchableCount: this.searchableChunks.length,
      byAudience: aud.byAudience,
      loadedAt: this.loadedAt,
    };
  }

  /**
   * Her zaman dahil edilen kısa çekirdek topluluk tanıtım metnini döndürür ({{SITE}}/{{GUILD}} çözümlü).
   */
  getCoreContext(maxChars = 1400, opts = {}) {
    if (this.coreChunks.length === 0) return '';
    const ph = this._placeholderOpts(opts);
    const joined = this.coreChunks.map((c) => resolveKbPlaceholders(c.rawText, ph)).join('\n\n');
    return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
  }

  /**
   * "Tüm kuralları listele" sorularında kurallar dosyasının tamamını sırasıyla döndürür.
   */
  getFullRulesChunks({ lang = 'tr', maxChars = 6500, siteBaseUrl = null, guildId = null, managementGuildId = null } = {}) {
    if (this.chunks.length === 0) {
      this.load();
    }
    const targetSuffix = lang === 'en' ? 'manual/rules.en.md' : 'manual/rules.tr.md';
    let ruleChunks = this.searchableChunks
      .filter((c) => c.file.endsWith(targetSuffix))
      .sort((a, b) => a.order - b.order);

    if (ruleChunks.length === 0) {
      ruleChunks = this.searchableChunks
        .filter((c) => c.file.endsWith('manual/rules.tr.md'))
        .sort((a, b) => a.order - b.order);
    }

    const ph = this._placeholderOpts({ siteBaseUrl, guildId, managementGuildId });
    const selected = [];
    let totalChars = 0;

    for (const chunk of ruleChunks) {
      const rendered = resolveKbPlaceholders(chunk.rawText, ph);
      if (totalChars + rendered.length > maxChars && selected.length > 0) {
        const remaining = maxChars - totalChars;
        if (remaining > 200) {
          selected.push({ ...chunk, text: `${rendered.slice(0, remaining - 1)}…`, score: 100 });
          totalChars = maxChars;
        }
        break;
      }
      selected.push({ ...chunk, text: rendered, score: 100 });
      totalChars += rendered.length;
    }

    return {
      chunks: selected,
      totalChars,
      topScore: selected.length > 0 ? 100 : 0,
      hasRelevantChunks: selected.length > 0,
    };
  }

  /**
   * BM25 benzeri skorlama ile soruya en ilgili en çok topK parçayı seçer.
   * Audience süzgeci ZORUNLUDUR: viewerAccess verilmezse yalnızca public/registered/unregistered parçalar aranır.
   */
  search(
    query,
    {
      topK = 4,
      maxChars = 6000,
      minScore = 1.6,
      viewerAccess = null,
      preferRules = false,
      includeFullRules = false,
      lang = null,
      siteBaseUrl = null,
      guildId = null,
      managementGuildId = null,
    } = {}
  ) {
    if (this.chunks.length === 0) {
      this.load();
    }

    const ph = this._placeholderOpts({ siteBaseUrl, guildId, managementGuildId });

    // "Tüm kuralları listele" özel modu -> tam kurallar tablosunu getir
    if (includeFullRules) {
      return this.getFullRulesChunks({
        lang: lang || 'tr',
        maxChars,
        siteBaseUrl: ph.siteBaseUrl,
        guildId: ph.guildId,
        managementGuildId: ph.managementGuildId,
      });
    }

    const qTokens = tokenizeForSearch(query, { expandSynonyms: true });
    const rawQueryNorm = normalizeText(query);
    if (qTokens.length === 0) {
      return { chunks: [], totalChars: 0, topScore: 0, hasRelevantChunks: false };
    }

    // Sorgu dilini kaba hatlarıyla belirle (tercih bonusu için, diğer dili dışlamaz)
    const inferredLang =
      lang ||
      (/[çğıöşüÇĞİÖŞÜ]/.test(String(query || ''))
        ? 'tr'
        : /\b(what|where|how|which|rules?|warnings?|channels?|website|points?|staff|private)\b/i.test(
              String(query || '')
            )
          ? 'en'
          : 'tr');

    const uniqueQueryTerms = [...new Set(qTokens)];
    const eligibleChunks = this.searchableChunks.filter((c) =>
      isChunkAudiencePermitted(c.audience, viewerAccess)
    );
    const N = Math.max(1, eligibleChunks.length);
    const k1 = 1.4;
    const b = 0.65;

    // Sorgudaki açık kural kodları (m1..m13, d1..d3, y1..y5)
    const ruleCodes = (rawQueryNorm.match(/\b(?:m1[0-3]|m[1-9]|d[1-3]|y[1-5])\b/g) || []);
    // Tam komut adı eşleşmesi (ör. "/oyun", "/aktivitem", "/dil", "/profilim")
    const slashCmds = rawQueryNorm.match(/\/[a-z0-9_-]+/g) || [];

    const scored = [];
    for (const chunk of eligibleChunks) {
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

      for (const cmd of slashCmds) {
        if (chunk.normalizedText.includes(cmd)) {
          score += 3.5;
        }
      }

      // Açık kural kodu (M5, M13, D2, Y1 vb.) geçen parçalara güçlü eşleşme bonusu
      for (const code of ruleCodes) {
        const reCode = new RegExp(`\\b${code}\\b`, 'i');
        if (reCode.test(chunk.normalizedText)) {
          score += chunk.file.includes('manual/rules.') || chunk.file.includes('manual/staff.') ? 5.0 : 3.0;
        }
      }

      // Özel sayılı kısa ifadeler ("salon 1", "salon 2", "1 ay", "10 puan", "15 puan", "uyari 1..5")
      const numberedPhrases =
        rawQueryNorm.match(/\b(?:salon\s+[12]|1\s+ay|10\s+puan|15\s+puan|uyari\s+[1-5]|minecraft\s+[12])\b/g) || [];
      for (const phrase of numberedPhrases) {
        if (chunk.normalizedText.includes(phrase)) {
          score += 5.5;
        }
      }

      // Çoklu anahtar kelime kapsama bonusu
      if (matchedTerms >= 2) {
        score += Math.min(2.5, matchedTerms * 0.45);
      }

      // Kural/uyarı sorularında kaynak kurallar dosyasına öncelik ver
      if (preferRules && (chunk.file.includes('manual/rules.') || chunk.file.includes('warnings-and-rules.md'))) {
        score += chunk.file.includes('manual/rules.') ? 3.2 : 0.6;
      }

      // Dil eşleşmesi önceliği: tek dilli .tr.md / .en.md belgelerde kullanıcının dilini öne çıkar
      if (score >= minScore) {
        if (chunk.lang === inferredLang) {
          score *= 1.28;
        } else if ((chunk.lang === 'tr' || chunk.lang === 'en') && chunk.lang !== inferredLang) {
          score *= 0.78;
        }
        scored.push({ chunk, score });
      }
    }

    scored.sort((a, bItem) => bItem.score - a.score || a.chunk.id.localeCompare(bItem.chunk.id));

    const selected = [];
    let totalChars = 0;
    for (const item of scored) {
      if (selected.length >= topK) break;
      const renderedText = resolveKbPlaceholders(item.chunk.rawText, ph);
      const chunkLen = renderedText.length;
      if (totalChars + chunkLen > maxChars) {
        if (selected.length === 0 && maxChars > 200) {
          selected.push({
            ...item.chunk,
            text: `${renderedText.slice(0, maxChars - 1)}…`,
            score: Number(item.score.toFixed(3)),
          });
          totalChars = maxChars;
        }
        continue;
      }
      selected.push({
        ...item.chunk,
        text: renderedText,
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
module.exports.isChunkAudiencePermitted = isChunkAudiencePermitted;
module.exports.resolveKbPlaceholders = resolveKbPlaceholders;
