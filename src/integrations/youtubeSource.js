'use strict';
/**
 * YouTube son videoları: önce resmi API (anahtar varsa), olmazsa kanal RSS, olmazsa yükleme listesi RSS.
 * Çıktı her kaynakta aynı biçimdedir: [{ videoId, title, publishedAt, description }] (yeniden eskiye)
 */
const UA = 'Mozilla/5.0 (compatible; PiyadeBot/1.0; +https://piyade-team-tsb.up.railway.app)';

async function getText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/atom+xml, application/xml, text/xml, application/json, */*', 'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8' },
    signal: AbortSignal.timeout(12000),
    redirect: 'follow',
  });
  if (!res.ok) {
    const e = new Error('HTTP_' + res.status);
    e.status = res.status;
    throw e;
  }
  return res.text();
}

const decode = (s) =>
  String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

function parseRss(xml) {
  const out = [];
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
  for (const e of entries) {
    const id = (/<yt:videoId>([^<]+)<\/yt:videoId>/.exec(e) || [])[1];
    if (!id) continue;
    out.push({
      videoId: id.trim(),
      title: decode((/<title>([\s\S]*?)<\/title>/.exec(e) || [])[1]).trim(),
      publishedAt: (/<published>([^<]+)<\/published>/.exec(e) || [])[1] || null,
      description: decode((/<media:description>([\s\S]*?)<\/media:description>/.exec(e) || [])[1]).trim(),
    });
  }
  return out;
}

async function fromApi(channelId, apiKey) {
  const uploads = 'UU' + channelId.slice(2);
  const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&playlistId=${uploads}&maxResults=10&key=${encodeURIComponent(apiKey)}`;
  const body = JSON.parse(await getText(url));
  return (body.items || [])
    .filter((i) => i.contentDetails && i.contentDetails.videoId && !/^(Private|Deleted) video$/i.test((i.snippet && i.snippet.title) || ''))
    .map((i) => ({
      videoId: i.contentDetails.videoId,
      title: (i.snippet && i.snippet.title) || '',
      publishedAt: i.contentDetails.videoPublishedAt || (i.snippet && i.snippet.publishedAt) || null,
      description: (i.snippet && i.snippet.description) || '',
    }))
    .sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));
}

/** Başarılı ilk kaynağı kullanır. Dönüş: { source, items } ; hepsi başarısızsa Error fırlatır (message: kaynak=hata,...) */
async function fetchLatestVideos(channelId, opts) {
  const apiKey = opts && opts.apiKey;
  const sources = [];
  if (apiKey) sources.push(['api', () => fromApi(channelId, apiKey)]);
  sources.push(['channel-rss', async () => parseRss(await getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`))]);
  sources.push(['playlist-rss', async () => parseRss(await getText(`https://www.youtube.com/feeds/videos.xml?playlist_id=UU${channelId.slice(2)}`))]);
  const errs = [];
  for (const [name, fn] of sources) {
    try {
      const items = await fn();
      if (Array.isArray(items)) return { source: name, items };
    } catch (e) {
      errs.push(`${name}=${e.status ? 'HTTP_' + e.status : e.message || 'hata'}`);
    }
  }
  const err = new Error(errs.join(','));
  err.sources = errs;
  throw err;
}

module.exports = { fetchLatestVideos, _parseRss: parseRss };
