/**
 * Piyade AI Bilgi Tabanı Gizli Bilgi ve Kişisel Veri Tarayıcısı (scripts/scan-knowledge.js)
 *
 * knowledge/ altındaki tüm .md ve registry/*.json dosyalarını şu sızıntılara karşı tarar:
 * - Ortam değişkenlerindeki (env) canlı gizli anahtar değerleri
 * - Discord bot token biçimleri, Google AIza..., sk-..., Bearer ... anahtarları
 * - URL içinde gömülü kullanıcı adı:parola
 * - E-posta adresleri, 11 haneli T.C. kimlik numarası biçimleri
 * - Rol etiketleri (<@&...>) ve kullanıcı etiketleri (<@...>) — bilgi tabanında YASAK
 * - Rol kimlikleri (config.js / activity.config.js) ve bilinmeyen/kullanıcı 17-20 haneli ID'leri
 *
 * İZİNLİDİR: Kayıt defterindeki (channels.json + activity.config.js oyun ses kanalları)
 * kanal kimlikleri ve Discord kanal URL'si / registry JSON içindeki sunucu kimliği (GUILD_ID).
 */

const fs = require('fs');
const path = require('path');

const config = require('../config');
const activityConfig = require('../activity.config');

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
    name: 'DISCORD_ROLE_MENTION',
    regex: /<@&\d+>/g,
  },
  {
    name: 'DISCORD_USER_MENTION',
    regex: /<@!?\d+>/g,
  },
];

const SNOWFLAKE_REGEX = /\b\d{17,20}\b/g;

/**
 * Kayıt defterindeki izinli kanal kimliklerini (channels.json + activity.config.js oyun sesleri) toplar.
 */
function buildAllowedChannelIdSet(knowledgeDir = path.join(__dirname, '..', 'knowledge')) {
  const allowed = new Set();

  const channelsJsonPath = path.join(knowledgeDir, 'registry', 'channels.json');
  if (fs.existsSync(channelsJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(channelsJsonPath, 'utf8'));
      for (const ch of parsed?.channels || []) {
        if (ch?.id && /^\d{17,20}$/.test(String(ch.id))) {
          allowed.add(String(ch.id));
        }
      }
    } catch {
      // Bozuk JSON başka testte yakalanır
    }
  }

  for (const game of activityConfig?.GAMES || []) {
    for (const cid of game?.voiceChannelIds || []) {
      if (cid && /^\d{17,20}$/.test(String(cid))) allowed.add(String(cid));
    }
  }
  for (const cid of activityConfig?.ROBLOX_UNKNOWN?.voiceChannelIds || []) {
    if (cid && /^\d{17,20}$/.test(String(cid))) allowed.add(String(cid));
  }

  return allowed;
}

/**
 * Bilgi tabanında ASLA geçmemesi gereken bilinen rol kimliklerini toplar.
 */
function buildForbiddenRoleIdSet() {
  const forbidden = new Set();
  const addId = (val) => {
    const s = String(val || '').trim();
    if (/^\d{17,20}$/.test(s)) forbidden.add(s);
  };

  for (const val of Object.values(config.ROLES || {})) addId(val);
  for (const r of config.SERVER_ROLES || []) addId(r?.id);
  for (const val of Object.values(config.COLOR_ROLES || {})) addId(val);
  for (const val of config.WARNING_AUTHORITIES || []) addId(val);
  for (const val of config.AI?.STAFF_ROLE_IDS || []) addId(val);
  for (const val of config.AI?.MANAGEMENT_ROLE_IDS || []) addId(val);
  for (const val of config.AI?.DEVELOPER_ROLE_IDS || []) addId(val);
  for (const fam of Object.values(activityConfig?.FAMILIES || {})) addId(fam?.roleId);

  return forbidden;
}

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

function collectKnowledgeFiles(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const results = [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectKnowledgeFiles(full));
    } else if (
      entry.isFile() &&
      (entry.name.toLowerCase().endsWith('.md') || entry.name.toLowerCase().endsWith('.json'))
    ) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Verilen metni gizli bilgi desenlerine, yasaklı rol kimliklerine ve canlı env sırlarına karşı tarar.
 */
function scanTextForSecrets(
  text,
  {
    envObj = process.env,
    fileLabel = '<memory>',
    allowedChannelIds = null,
    forbiddenRoleIds = null,
    allowedGuildId = String(config.GUILD_ID || '1559313292651008040'),
    allowedManagementGuildId = String(config.MANAGEMENT_GUILD_ID || '1581738878061256948'),
  } = {}
) {
  const findings = [];
  const str = String(text || '');
  const lines = str.split(/\r?\n/);

  const chanAllow = allowedChannelIds || buildAllowedChannelIdSet();
  const roleDeny = forbiddenRoleIds || buildForbiddenRoleIdSet();
  const isRegistryJson = /(^|\/)registry\/[^/]+\.json$/i.test(String(fileLabel || ''));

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

  // 2. Satır satır desen ve snowflake taraması
  lines.forEach((line, idx) => {
    for (const pat of PATTERNS) {
      pat.regex.lastIndex = 0;
      let match;
      while ((match = pat.regex.exec(line)) !== null) {
        findings.push({
          file: fileLabel,
          line: idx + 1,
          rule: pat.name,
          snippet: `${match[0].slice(0, 4)}***${match[0].slice(-2)}`,
        });
      }
    }

    // 17-20 haneli Discord kimlikleri: kayıtlı kanal ID'leri izinli; rol ID ve bilinmeyen/kullanıcı ID YASAK!
    SNOWFLAKE_REGEX.lastIndex = 0;
    let idMatch;
    while ((idMatch = SNOWFLAKE_REGEX.exec(line)) !== null) {
      const idStr = idMatch[0];

      // Bilinen rol kimliği her koşulda YASAK
      if (roleDeny.has(idStr)) {
        findings.push({
          file: fileLabel,
          line: idx + 1,
          rule: 'FORBIDDEN_ROLE_ID',
          snippet: `${idStr.slice(0, 4)}***${idStr.slice(-2)}`,
        });
        continue;
      }

      // Kayıt defterindeki kanal kimlikleri İZİNLİ
      if (chanAllow.has(idStr)) {
        continue;
      }

      // Sunucu kimliği (GUILD_ID veya MANAGEMENT_GUILD_ID) yalnızca Discord kanal URL'si veya registry JSON içinde izinli
      if (idStr === allowedGuildId || idStr === allowedManagementGuildId) {
        const before = line.slice(Math.max(0, idMatch.index - 32), idMatch.index);
        const insideChannelUrl = /discord\.com\/channels\/$/i.test(before);
        if (insideChannelUrl || isRegistryJson) {
          continue;
        }
      }

      findings.push({
        file: fileLabel,
        line: idx + 1,
        rule: 'RAW_SNOWFLAKE_ID',
        snippet: `${idStr.slice(0, 4)}***${idStr.slice(-2)}`,
      });
    }
  });

  return findings;
}

/**
 * Bilgi tabanı klasöründeki tüm .md ve registry/*.json dosyalarını tarar.
 */
function scanKnowledgeDir(knowledgeDir = path.join(__dirname, '..', 'knowledge'), { envObj = process.env } = {}) {
  const files = collectKnowledgeFiles(knowledgeDir);
  const allowedChannelIds = buildAllowedChannelIdSet(knowledgeDir);
  const forbiddenRoleIds = buildForbiddenRoleIdSet();
  const findings = [];

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    const rel = path.relative(knowledgeDir, filePath).replace(/\\/g, '/');
    findings.push(
      ...scanTextForSecrets(content, {
        envObj,
        fileLabel: rel,
        allowedChannelIds,
        forbiddenRoleIds,
      })
    );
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
  console.log(`[BİLGİ TABANI TARAMA TEMİZ] ${res.filesScanned} dosya tarandı, gizli bilgi veya yasaklı kimlik bulunmadı.`);
}

module.exports = {
  scanTextForSecrets,
  scanKnowledgeDir,
  collectMarkdownFiles,
  collectKnowledgeFiles,
  buildAllowedChannelIdSet,
  buildForbiddenRoleIdSet,
  SECRET_ENV_KEYS,
};
