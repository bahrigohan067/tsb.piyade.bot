/**
 * YouTube RSS Okuma ve Küçük XML Ayrıştırıcı (src/integrations/youtube/rss.js)
 *
 * - Ağır XML kütüphanesi KULLANILMAZ; RSS biçimi sınırlı olduğundan güvenli, küçük bir ayrıştırıcı yazıldı.
 * - Tüm metinler güvenilmezdir: bu dosya yalnızca ayrıştırır; kaçış/temizlik format.js içinde yapılır.
 * - Video bağlantısı yayından ALINMAZ; videoId doğrulanıp bağlantı bizim tarafımızdan üretilir.
 */

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const MAX_FEED_BYTES = 2 * 1024 * 1024; // 2 MB üstü yanıt reddedilir
const MAX_ENTRIES = 50;

class YoutubeHttpError extends Error {
  constructor(code, message, { status = null, retryAfterMs = null } = {}) {
    super(message || code);
    this.name = 'YoutubeHttpError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * XML varlık (entity) çözümü: tek geçişte yapılır ki "&amp;lt;" -> "&lt;" doğru çıksın.
 */
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, ent) => {
    switch (ent) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
        // Geçersiz, sıfır ve vekil (surrogate) aralığındaki kod noktalarını at
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
        return String.fromCodePoint(code);
      }
    }
  });
}

/**
 * CDATA bölümlerini olduğu gibi korur (içindeki varlıklar çözülmez), geri kalanı çözer.
 */
function decodeXmlText(raw) {
  const text = String(raw ?? '');
  const parts = [];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    parts.push(decodeEntities(text.slice(last, m.index)));
    parts.push(m[1]);
    last = m.index + m[0].length;
  }
  parts.push(decodeEntities(text.slice(last)));
  return parts.join('');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&');
}

function getTag(block, name) {
  const esc = escapeRegExp(name);
  const m = new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc}>`).exec(block);
  return m ? decodeXmlText(m[1]).trim() : null;
}

function getAttr(block, tag, attr) {
  const t = escapeRegExp(tag);
  const a = escapeRegExp(attr);
  const m = new RegExp(`<${t}\\s[^>]*?${a}="([^"]*)"`).exec(block);
  return m ? decodeEntities(m[1]) : null;
}

/**
 * Kanal kimliğini "UC" önekli biçime getirir (RSS başlığı öneksiz verebilir).
 */
function normalizeChannelId(raw) {
  const s = String(raw || '').trim();
  if (CHANNEL_ID_RE.test(s)) return s;
  if (/^[A-Za-z0-9_-]{22}$/.test(s)) return `UC${s}`;
  return null;
}

/**
 * RSS metnini ayrıştırır. Bozuk/boş yanıtta RSS_INVALID fırlatır; boş (girişsiz) beslemeyi geçerli sayar.
 * Dönen girişler yayın zamanına göre YENİDEN ESKİYE sıralıdır.
 */
function parseFeed(xml) {
  const text = String(xml ?? '');
  if (!text.trim() || !/<feed[\s>]/.test(text)) {
    throw new YoutubeHttpError('RSS_INVALID', 'RSS yanıtı geçerli bir Atom beslemesi değil.');
  }

  const firstEntryIdx = text.search(/<entry(?:\s[^>]*)?>/);
  const header = firstEntryIdx === -1 ? text : text.slice(0, firstEntryIdx);

  const channelName = getTag(header.replace(/<author>[\s\S]*?<\/author>/g, ''), 'title');
  const headerChannelId = normalizeChannelId(getTag(header, 'yt:channelId'));

  const entries = [];
  const re = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(text)) && entries.length < MAX_ENTRIES) {
    const block = m[1];
    const videoId = getTag(block, 'yt:videoId');
    if (!videoId || !VIDEO_ID_RE.test(videoId)) continue;

    const published = Date.parse(getTag(block, 'published') || '');
    const title = getTag(block, 'media:title') || getTag(block.replace(/<author>[\s\S]*?<\/author>/g, ''), 'title') || '';
    entries.push({
      videoId,
      channelId: normalizeChannelId(getTag(block, 'yt:channelId')) || headerChannelId,
      title,
      description: getTag(block, 'media:description') || '',
      publishedAt: Number.isFinite(published) ? published : null,
      thumbnail: getAttr(block, 'media:thumbnail', 'url'),
      url: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }

  entries.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  const channelId = headerChannelId || entries.find((e) => e.channelId)?.channelId || null;

  return { channelName: channelName || null, channelId, entries };
}

/**
 * Zaman aşımlı fetch (AbortController). İstek gövdesi/başlıkları çağıran belirler.
 */
async function httpFetch(url, { method = 'GET', headers = {}, redirect = 'follow', timeoutMs = 10_000, fetchImpl = null } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await doFetch(url, { method, headers, redirect, signal: ctrl.signal });
  } catch (err) {
    const code = err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
    throw new YoutubeHttpError(code, code);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * RSS beslemesini çeker ve ayrıştırır.
 */
async function fetchFeed(channelId, { feedBase = 'https://www.youtube.com/feeds/videos.xml', timeoutMs = 10_000, fetchImpl = null } = {}) {
  const url = `${feedBase}?channel_id=${encodeURIComponent(channelId)}`;
  const res = await httpFetch(url, {
    timeoutMs,
    fetchImpl,
    headers: { 'User-Agent': 'PiyadeBot/1.0 (+rss)', Accept: 'application/atom+xml, application/xml, text/xml' },
  });

  if (res.status === 429) {
    const ra = Number(res.headers?.get?.('retry-after'));
    throw new YoutubeHttpError('HTTP_429', 'Hız sınırı', {
      status: 429,
      retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 15 * 60 * 1000) : null,
    });
  }
  if (res.status >= 500) throw new YoutubeHttpError(`HTTP_${res.status}`, 'Sunucu hatası', { status: res.status });
  if (!res.ok) throw new YoutubeHttpError(`HTTP_${res.status}`, 'İstek reddedildi', { status: res.status });

  const body = await res.text();
  if (body.length > MAX_FEED_BYTES) throw new YoutubeHttpError('RSS_TOO_LARGE', 'RSS yanıtı çok büyük.');
  return parseFeed(body);
}

/**
 * @handle sayfasının HTML'inden canonical kanal kimliğini okur (bulunamazsa null).
 */
function parseChannelIdFromPage(html) {
  const text = String(html || '');
  const patterns = [
    /<link[^>]+rel="canonical"[^>]+href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/,
    /<meta[^>]+itemprop="(?:identifier|channelId)"[^>]+content="(UC[A-Za-z0-9_-]{22})"/,
    /"externalId":"(UC[A-Za-z0-9_-]{22})"/,
    /channel_id=(UC[A-Za-z0-9_-]{22})/,
    /"channelId":"(UC[A-Za-z0-9_-]{22})"/,
  ];
  for (const p of patterns) {
    const m = p.exec(text);
    if (m) return m[1];
  }
  return null;
}

async function fetchChannelIdFromHandle(channelUrl, { timeoutMs = 10_000, fetchImpl = null } = {}) {
  const res = await httpFetch(channelUrl, {
    timeoutMs,
    fetchImpl,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PiyadeBot/1.0)', 'Accept-Language': 'en' },
  });
  if (!res.ok) throw new YoutubeHttpError(`HTTP_${res.status}`, 'Kanal sayfası okunamadı', { status: res.status });
  const html = await res.text();
  return parseChannelIdFromPage(html.slice(0, 2 * 1024 * 1024));
}

/**
 * Shorts ayrımı: /shorts/<id> adresine HEAD (yönlendirme izleme KAPALI).
 * 200 -> Short, 3xx -> normal video, ağ hatası/başka -> video kabul edilir.
 */
async function detectShort(videoId, { timeoutMs = 10_000, fetchImpl = null } = {}) {
  try {
    const res = await httpFetch(`https://www.youtube.com/shorts/${videoId}`, {
      method: 'HEAD',
      redirect: 'manual',
      timeoutMs,
      fetchImpl,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PiyadeBot/1.0)' },
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * En iyi küçük resmi seçer: önce maxresdefault HEAD ile kontrol edilir, olmazsa hqdefault.
 */
async function pickThumbnail(videoId, { timeoutMs = 10_000, fetchImpl = null } = {}) {
  const max = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
  const hq = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  try {
    const res = await httpFetch(max, { method: 'HEAD', timeoutMs, fetchImpl });
    return res.status === 200 ? max : hq;
  } catch {
    return hq;
  }
}

/**
 * ISO-8601 süreyi (PT1H2M3S) saniyeye çevirir.
 */
function parseIsoDuration(iso) {
  const m = /^P(?:\d+D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(iso || ''));
  if (!m) return null;
  const sec = (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
  return sec > 0 ? sec : null;
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const h = Math.floor(sec / 3600);
  const mi = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(mi)}:${pad(s)}` : `${mi}:${pad(s)}`;
}

/**
 * İsteğe bağlı YouTube Data API: süre ve canlı yayın durumu. Hata/kota/yanlış anahtarda null döner (RSS'e dönülür).
 * ANAHTAR ASLA loglanmaz veya hata mesajına konmaz.
 */
async function fetchVideoDetails(videoId, apiKey, { timeoutMs = 10_000, fetchImpl = null } = {}) {
  if (!apiKey) return null;
  try {
    const url =
      'https://www.googleapis.com/youtube/v3/videos?part=contentDetails,snippet&id=' +
      encodeURIComponent(videoId) +
      '&key=' +
      encodeURIComponent(apiKey);
    const res = await httpFetch(url, { timeoutMs, fetchImpl });
    if (!res.ok) return null;
    const json = await res.json();
    const item = json?.items?.[0];
    if (!item) return null;
    const live = item.snippet?.liveBroadcastContent; // 'live' | 'upcoming' | 'none'
    return {
      live: live === 'live' ? 'live' : live === 'upcoming' ? 'upcoming' : 'none',
      durationSec: parseIsoDuration(item.contentDetails?.duration),
    };
  } catch {
    return null;
  }
}

module.exports = {
  YoutubeHttpError,
  VIDEO_ID_RE,
  CHANNEL_ID_RE,
  decodeXmlText,
  parseFeed,
  fetchFeed,
  parseChannelIdFromPage,
  fetchChannelIdFromHandle,
  detectShort,
  pickThumbnail,
  parseIsoDuration,
  formatDuration,
  fetchVideoDetails,
  httpFetch,
  normalizeChannelId,
};
