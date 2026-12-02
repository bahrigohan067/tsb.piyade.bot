/**
 * Piyade AI Bilgi Tabanı Gizli Bilgi ve Kişisel Veri Tarayıcısı (scripts/scan-knowledge.js)
 *
 * knowledge/ altındaki tüm .md dosyalarını şu sızıntılara karşı tarar:
 * - Ortam değişkenlerindeki (env) canlı gizli anahtar değerleri
 * - Discord bot token biçimleri, Google AIza..., sk-..., Bearer ... anahtarları
 * - URL içinde gömülü kullanıcı adı:parola
 * - E-posta adresleri, 11 haneli T.C. kimlik numarası biçimleri
 * - 17-20 haneli ham Discord kimlikleri (rol/kanal/kullanıcı ID'leri bilgi tabanına yazılmamalıdır)
 */

const fs = require('fs');
const path = require('path');

const SECRET_ENV_KEYS = [
  'DISCORD_TOKEN',
  'TSB_TOKEN',
  'API_SECRET',
  'GEMINI_API_KEY',
  'AI_CHAT_API_KEY',
  'SESSION_SECRET',
  'DISCORD_CLIENT_SECRET',
  'GOOGLE_CLIENT_SECRET',
];

const PATTERNS = [
  {
    name: 'DISCORD_TOKEN',
    regex: /\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,}\b/g,
  },
  {
    name: 'GOOGLE_API_KEY',
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  },
  {
    name: 'SK_API_KEY',
    regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    name: 'BEARER_SECRET',
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b/gi,
  },
  {
    name: 'URL_EMBEDDED_PASSWORD',
    regex: /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/gi,
  },
  {
    name: 'EMAIL_ADDRESS',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    name: 'TURKISH_NATIONAL_ID',
    regex: /\b[1-9]\d{10}\b/g,
  },
  {
    name: 'RAW_SNOWFLAKE_ID',
    regex: /\b\d{17,20}\b/g,
  },
];

function collectMarkdownFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Verilen metni gizli bilgi desenlerine ve canlı env sırlarına karşı tarar.
 */
function scanTextForSecrets(text, { envObj = process.env, fileLabel = '<memory>' } = {}) {
  const findings = [];
  const str = String(text || '');
  const lines = str.split(/\r?\n/);

  // 1. Canlı env değerleri kontrolü (en az 8 karakterli tanımlı gizli değerler)
  for (const key of SECRET_ENV_KEYS) {
    const val = String(envObj?.[key] || '').trim();
    if (val.length >= 8 && str.includes(val)) {
      findings.push({
        file: fileLabel,
        line: 0,
        rule: `ENV_VALUE_LEAK:${key}`,
        snippet: `[ENV:${key} değeri tespit edildi]`,
      });
    }
  }

  // 2. Satır satır desen taraması
  lines.forEach((line, idx) => {
    for (const pat of PATTERNS) {
      pat.regex.lastIndex = 0;
      let match;
      while ((match = pat.regex.exec(line)) !== null) {
        findings.push({
          file: fileLabel,
          line: idx + 1,
          rule: pat.name,
          // Gizli değeri loglara açık basmamak için maskele
          snippet: `${match[0].slice(0, 4)}***${match[0].slice(-2)}`,
        });
      }
    }
  });

  return findings;
}

/**
 * Bilgi tabanı klasöründeki tüm .md dosyalarını tarar.
 */
function scanKnowledgeDir(knowledgeDir = path.join(__dirname, '..', 'knowledge'), { envObj = process.env } = {}) {
  const files = collectMarkdownFiles(knowledgeDir);
  const findings = [];
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    const rel = path.relative(knowledgeDir, filePath).replace(/\\/g, '/');
    findings.push(...scanTextForSecrets(content, { envObj, fileLabel: rel }));
  }
  return {
    ok: findings.length === 0,
    filesScanned: files.length,
    findings,
  };
}

if (require.main === module) {
  require('dotenv').config();
  const res = scanKnowledgeDir();
  if (!res.ok) {
    console.error(`[BİLGİ TABANI GÜVENLİK HATASI] ${res.findings.length} olası gizli bilgi/kimlik sızıntısı bulundu:`);
    for (const f of res.findings) {
      console.error(`  - ${f.file}:${f.line} [${f.rule}] (${f.snippet})`);
    }
    process.exit(1);
  }
  console.log(`[BİLGİ TABANI TARAMA TEMİZ] ${res.filesScanned} dosya tarandı, gizli bilgi veya ham kimlik bulunmadı.`);
}

module.exports = {
  scanTextForSecrets,
  scanKnowledgeDir,
  collectMarkdownFiles,
  SECRET_ENV_KEYS,
};
